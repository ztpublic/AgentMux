import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';
import {
  cleanupWorktree, createWorktreeAt, getWorktreeDiff, inspectGitWorkspace, mergeWorktree, snapshotWorktreeChanges,
} from './worktrees.mjs';

const now = () => new Date().toISOString();
const done = slot => ['completed', 'failed', 'cancelled'].includes(slot.status);
const closed = arena => ['cleaned', 'cancelled'].includes(arena.status);
const labels = ['A', 'B'];
const text = (value, limit = 16000) => typeof value === 'string' ? value.trim().slice(0, limit) : '';

function report(input) {
  const files = Array.isArray(input?.filesChanged) ? input.filesChanged : [];
  return {
    summary: text(input?.summary), approach: text(input?.approach), verification: text(input?.verification),
    filesChanged: [...new Set(files.map(file => text(file, 1024)).filter(Boolean))].slice(0, 500),
    caveats: text(input?.caveats, 8000),
  };
}

export function parseArenaReport(output) {
  const raw = text(output, 64000);
  const json = raw.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)?.[1] ?? raw;
  try {
    const input = JSON.parse(json);
    if (typeof input?.summary === 'string') return report(input);
  } catch { /* A plain text answer is still a usable submission. */ }
  return report({ summary: raw });
}

function commonPrompt({ task, mode }) {
  return [
    'You are an independent contestant in a blind engineering evaluation.',
    '## Task', task,
    '## Rules',
    mode === 'readonly'
      ? 'Read-only analysis. Do not create, edit or delete files.'
      : 'Work only in your assigned isolated checkout. Leave changes there. Never push or edit the source checkout.',
    'Inspect your result and suggest test cases. Leave command-line verification to the judge so both submissions receive identical checks.',
    'Work independently. Do not delegate or inspect other contestants, worktrees or private plugin state.',
    'Omit your identity, provider, model, harness, internal paths and runtime IDs from code and reports.',
    'Report fields are summary, approach, verification (static checks and suggested tests), filesChanged (array of relative paths), and caveats.',
  ].join('\n');
}

function nativePrompt(arena) {
  const ids = JSON.stringify({ arenaId: arena.arenaId, token: arena.nativeToken });
  return [
    commonPrompt(arena),
    '## Protocol',
    arena.mode === 'worktree'
      ? `Before any work, call AgentMux hub tool arena_claim_worktree with ${ids}. Use only the returned worktreePath at ${arena.baseCommit} for every command and edit. If inaccessible, submit failure.`
      : `Read only this workspace: ${arena.workspace}`,
    `Call AgentMux hub tool arena_submit with ${ids} plus the report fields` +
      (arena.mode === 'worktree' ? ' and workspacePath equal to the claimed worktreePath.' : '.'),
    'On failure submit status="failed" with a concise error. Never print the token.',
    'After submission reply to your parent with only SUBMITTED or FAILED. No implementation details or progress messages.',
  ].join('\n');
}

function checkNative(arena, token) {
  const expected = Buffer.from(arena.nativeToken);
  const provided = Buffer.from(typeof token === 'string' ? token : '');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) throw new Error('Invalid arena token.');
  if (closed(arena) || arena.candidates || done(arena.codex)) throw new Error('Native submissions are closed.');
}

function matchesCheckout(checkout, submittedPath) {
  if (!checkout) return false;
  if (!submittedPath) return true;
  const allowed = [checkout.workerCwd, checkout.worktreeRoot];
  if (allowed.includes(path.resolve(submittedPath))) return true;
  if (!fs.existsSync(submittedPath)) return false;
  const actual = fs.realpathSync(submittedPath);
  return allowed.some(p => fs.existsSync(p) && fs.realpathSync(p) === actual);
}

function reveal(arena) {
  const providers = {};
  for (const label of labels) {
    const provider = arena.mapping[label];
    providers[label] = { provider, label: provider === 'codex' ? 'OpenAI Codex' : 'Antigravity' };
    if (arena[provider].selectedModel) providers[label].model = arena[provider].selectedModel;
    if (arena[provider].error) providers[label].error = arena[provider].error;
  }
  return providers;
}

function snapshot(arena, timedOut = false) {
  return {
    arenaId: arena.arenaId, status: arena.status, antigravityStatus: arena.antigravity.status,
    nativeStatus: arena.codex.status, readyForBlindReview: done(arena.antigravity) && done(arena.codex),
    timedOut,
  };
}

function scrubReport(arena, input) {
  const secrets = [
    ...arena.paths.map(value => [value, '<worktree>']),
    [arena.nativeToken, '<redacted>'], [arena.antigravity.threadId, '<redacted>'],
  ].filter(([value]) => value).sort(([a], [b]) => b.length - a.length);
  const scrub = value => {
    for (const [key, replacement] of secrets) value = value.replaceAll(key, replacement);
    return value;
  };
  const fields = report(input);
  for (const [key, value] of Object.entries(fields)) fields[key] = Array.isArray(value) ? value.map(scrub) : scrub(value);
  return fields;
}

// All MCP clients (including a fresh Codex contestant) share one daemon.
// Serialize changes to an arena, but never hold the lock while waiting for a turn.
export class Arena {
  constructor({ dataDir, runAgent, worktreeOperations = new Map() }) {
    this.root = path.join(dataDir, 'arenas');
    this.runAgent = runAgent;
    this.worktreeOperations = worktreeOperations;
    this.runs = new Map();
    this.locks = new Map();
    this.waiters = new Set();
  }

  activeCount() { return this.runs.size; }

  async close() {
    const runs = [...this.runs.values()];
    for (const run of runs) run.controller.abort();
    await Promise.allSettled(runs.map(run => run.result));
    await Promise.allSettled(this.locks.values());
  }

  #file(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
      throw new Error('Invalid arena ID.');
    }
    return path.join(this.root, id, 'arena.json');
  }

  #load(id) {
    const file = this.#file(id);
    if (!fs.existsSync(file)) throw new Error(`Unknown arena: ${id}`);
    const arena = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!done(arena.antigravity) && !this.runs.has(id)) {
      arena.antigravity.status = 'failed';
      arena.antigravity.error = 'Daemon restarted before the contestant finished.';
      this.#save(arena);
    }
    return arena;
  }

  #save(arena) {
    if (arena.status === 'running' && done(arena.antigravity) && done(arena.codex)) arena.status = 'ready';
    const file = this.#file(arena.arenaId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(arena, null, 2) + '\n');
    for (const notify of this.waiters) notify(arena);
  }

  async #locked(id, operation) {
    const previous = this.locks.get(id);
    const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => operation(this.#load(id)));
    this.locks.set(id, result);
    try {
      return await result;
    } finally {
      if (this.locks.get(id) === result) this.locks.delete(id);
    }
  }

  #checkout(arena, group, name) {
    return createWorktreeAt({
      repoRoot: arena.repoRoot, baseCommit: arena.baseCommit, relativeSubdir: arena.relativeSubdir,
      branchName: `arena/${arena.arenaId.slice(0, 8)}/${name}`,
      worktreeRoot: path.join(this.root, arena.arenaId, group, name),
    });
  }

  async arenaStart({ workspace, task, title, mode = 'worktree', model, effort, hostConversationId }) {
    if (!workspace || !path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('An existing absolute workspace directory is required.');
    }
    if (!text(task) || task.length > 32000) throw new Error('Task must contain 1–32000 characters.');
    if (!['worktree', 'readonly'].includes(mode)) throw new Error('Expected mode worktree or readonly.');
    const arenaId = randomUUID();
    const arena = {
      arenaId, title: text(title || task.split('\n')[0], 120), task, workspace, hostConversationId,
      mode, status: 'running', baseCommit: null, createdAt: now(), paths: [],
      nativeToken: randomBytes(16).toString('hex'),
      mapping: randomInt(2) ? { A: 'antigravity', B: 'codex' } : { A: 'codex', B: 'antigravity' },
      antigravity: { status: 'working', model, effort }, codex: { status: 'pending' },
    };
    let dirtySourceWarning;
    if (mode === 'worktree') {
      const source = await inspectGitWorkspace(workspace);
      if (!source.headCommit) throw new Error('Arena requires a Git repository with an initial commit. Use readonly for analysis.');
      arena.repoRoot = source.repoRoot;
      arena.baseCommit = source.headCommit;
      arena.relativeSubdir = source.relativeSubdir;
      if (source.isDirty) dirtySourceWarning = 'Both contestants start at HEAD and exclude uncommitted edits. Landing requires a clean source checkout.';
      arena.antigravity.worktree = await this.#checkout(arena, 'raw', 'slot-1');
    }

    try {
      this.#save(arena);
    } catch (error) {
      if (arena.antigravity.worktree) await cleanupWorktree(arena.antigravity.worktree);
      throw error;
    }
    const controller = new AbortController();
    const result = Promise.resolve().then(() => this.runAgent({
      workspace: arena.antigravity.worktree?.workerCwd ?? workspace, mode, model, effort, signal: controller.signal,
      message: commonPrompt(arena) + '\nUse agent_mux_board workspace_search to list and search files, and native file tools for the rest. No other board tools are available. Never invoke run_command or a terminal. Return only one JSON object with the requested report fields.',
    })).then(({ text, threadId, model: selectedModel }) => {
      const report = parseArenaReport(text);
      if (!report.summary) throw new Error('Contestant returned an empty report.');
      return { status: 'completed', threadId, selectedModel, report };
    }).catch(error => ({ status: 'failed', error: text(error?.message, 2000) || 'Contestant failed.' }));
    this.runs.set(arenaId, { controller, result });
    result.then(completion => this.#locked(arenaId, current => {
      if (closed(current)) return;
      Object.assign(current.antigravity, completion);
      this.#save(current);
    })).catch(error => console.error('Arena completion could not be saved:', error.message))
      .finally(() => this.runs.delete(arenaId));

    return {
      ...snapshot(arena), title: arena.title, mode, baseCommit: arena.baseCommit,
      nativeToken: arena.nativeToken, contestantPrompt: nativePrompt(arena),
      ...(dirtySourceWarning && { dirtySourceWarning }),
      nextStep: 'Spawn a fresh Codex subagent with contestantPrompt verbatim, then call arena_wait.',
    };
  }

  arenaClaimWorktree({ arenaId, token }) {
    return this.#locked(arenaId, async arena => {
      checkNative(arena, token);
      if (arena.mode === 'readonly') throw new Error('Read-only arena has no worktrees.');
      if (!arena.codex.worktree) {
        arena.codex.worktree = await this.#checkout(arena, 'raw', 'slot-2');
        arena.codex.status = 'working';
        this.#save(arena);
      }
      const { worktreeRoot, workerCwd, baseCommit } = arena.codex.worktree;
      return { arenaId, worktreeRoot, worktreePath: workerCwd, baseCommit, relativeSubdir: arena.relativeSubdir };
    });
  }

  arenaSubmit({ arenaId, token, workspacePath, status = 'completed', error, ...fields }) {
    return this.#locked(arenaId, arena => {
      checkNative(arena, token);
      if (!['completed', 'failed'].includes(status)) throw new Error('Expected completed or failed status.');
      if (status === 'completed') {
        if (arena.mode === 'worktree' && !matchesCheckout(arena.codex.worktree, workspacePath)) {
          throw new Error('Submit only the isolated checkout returned by arena_claim_worktree.');
        }
        arena.codex.report = report(fields);
        if (!arena.codex.report.summary) throw new Error('A summary is required.');
      } else {
        arena.codex.error = text(error, 2000) || 'Native contestant failed.';
      }
      arena.codex.status = status;
      this.#save(arena);
      return { arenaId, submitted: true, status };
    });
  }

  async arenaWait({ arenaId, waitFor = 'antigravity', timeoutSeconds = 120 }) {
    if (!['antigravity', 'both', 'any'].includes(waitFor)) throw new Error('Expected antigravity, both or any.');
    const current = this.#load(arenaId);
    const ready = arena => {
      const external = done(arena.antigravity);
      const native = done(arena.codex);
      return waitFor === 'both' ? external && native : waitFor === 'any' ? external || native : external;
    };
    if (ready(current) || timeoutSeconds === 0) return snapshot(current);
    return new Promise((resolve, reject) => {
      const notify = arena => {
        if (arena.arenaId !== arenaId || !ready(arena)) return;
        clearTimeout(timer);
        this.waiters.delete(notify);
        resolve(snapshot(arena));
      };
      const timer = setTimeout(() => {
        this.waiters.delete(notify);
        try { resolve(snapshot(this.#load(arenaId), true)); } catch (error) { reject(error); }
      }, 1000 * Math.min(timeoutSeconds, 300));
      this.waiters.add(notify);
    });
  }

  async #seal(arena) {
    const candidates = {};
    const commitDate = now();
    try {
      for (const label of labels) {
        const slot = arena[arena.mapping[label]];
        const candidate = candidates[label] = {};
        if (!slot.worktree) continue;
        // A contestant may have deleted the original workspace subdirectory.
        for (const p of [slot.worktree.workerCwd, slot.worktree.worktreeRoot]) {
          arena.paths.push(p);
          if (fs.existsSync(p)) arena.paths.push(fs.realpathSync(p));
        }
        arena.paths.push(slot.worktree.branchName);
        if (slot.status !== 'completed') continue;
        const wt = candidate.worktree = await this.#checkout(arena, 'candidates', `candidate-${label.toLowerCase()}`);
        const snap = await snapshotWorktreeChanges({
          sourceDir: slot.worktree.worktreeRoot, targetWorktreeRoot: wt.worktreeRoot, baseCommit: arena.baseCommit,
          commitMessage: `arena(${arena.arenaId.slice(0, 8)}): candidate ${label}`, commitDate,
        });
        candidate.commit = snap.commitSha;
      }
    } catch (error) {
      for (const candidate of Object.values(candidates)) {
        if (candidate.worktree) await cleanupWorktree({ ...candidate.worktree, bestEffort: true });
      }
      throw error;
    }
    arena.candidates = candidates;
    arena.status = 'judging';
    this.#save(arena);
  }

  async #remove(arena, slots) {
    const removedBranches = [];
    for (const slot of slots) {
      if (!slot?.worktree) continue;
      const result = await cleanupWorktree({ ...slot.worktree, bestEffort: true });
      if (result.branchDeleted) removedBranches.push(result.branchName);
      slot.worktree = null;
      this.#save(arena);
    }
    return removedBranches;
  }

  arenaPacket({ arenaId, maxDiffBytes = 100000, allowPartial = false }) {
    return this.#locked(arenaId, async arena => {
      if (closed(arena)) throw new Error('Arena has already been cleaned up.');
      if (!done(arena.antigravity) || (!done(arena.codex) && !allowPartial)) {
        throw new Error('Wait for both contestants before opening the blind packet.');
      }
      if (!done(arena.codex)) arena.codex.status = 'cancelled';
      if (!arena.candidates) await this.#seal(arena);
      await this.#remove(arena, [arena.antigravity, arena.codex]);
      const candidates = {};
      for (const label of labels) {
        const slot = arena[arena.mapping[label]];
        const { worktree } = arena.candidates[label];
        const candidate = candidates[label] = {
          label: `Candidate ${label}`, status: slot.status, report: scrubReport(arena, slot.report),
        };
        if (!worktree) continue;
        const { worktreeRoot, workerCwd, branchName, baseCommit } = worktree;
        const diff = await getWorktreeDiff({ worktreeRoot, baseCommit, maxBytes: Math.min(200000, maxDiffBytes) });
        if (!candidate.report.filesChanged.length) candidate.report.filesChanged = diff.changedFiles;
        Object.assign(candidate, { worktreeRoot, worktreePath: fs.existsSync(workerCwd) ? workerCwd : worktreeRoot, branchName, diff });
      }
      return {
        arenaId, title: arena.title, mode: arena.mode, baseCommit: arena.baseCommit, candidates,
        blinded: !arena.verdict, ...(arena.verdict && { verdict: arena.verdict, reveal: reveal(arena) }),
      };
    });
  }

  arenaVerdict({ arenaId, outcome, rationale, strengthsA, strengthsB, combinationPlan }) {
    return this.#locked(arenaId, arena => {
      if (!arena.candidates || closed(arena)) throw new Error('Open the blind packet before deciding.');
      if (arena.verdict) throw new Error('Verdict has already been recorded.');
      if (!text(rationale)) throw new Error('A rationale is required.');
      const { A, B } = arena.mapping;
      const outcomes = {
        pick_a: [A, A], pick_b: [B, B], base_a_supplement_b: ['hybrid', A, B],
        base_b_supplement_a: ['hybrid', B, A], combine: ['hybrid'], neither: ['none'],
      };
      if (!Object.hasOwn(outcomes, outcome)) throw new Error('Unknown verdict outcome.');
      const [winnerProvider, primaryProvider = null, supplementProvider = null] = outcomes[outcome];
      arena.verdict = {
        outcome, rationale: text(rationale, 8000), strengthsA: text(strengthsA), strengthsB: text(strengthsB),
        combinationPlan: text(combinationPlan), decidedAt: now(),
      };
      arena.status = arena.landed ? 'landed' : 'decided';
      this.#save(arena);
      return {
        arenaId, status: arena.status, verdict: arena.verdict, reveal: reveal(arena),
        winnerProvider, primaryProvider, supplementProvider,
      };
    });
  }

  arenaLand({ arenaId, candidate, strategy = 'squash' }) {
    return this.#locked(arenaId, async arena => {
      if (arena.mode !== 'worktree') throw new Error('Read-only arena has no worktrees to land.');
      if (!labels.includes(candidate) || !arena.candidates || closed(arena)) throw new Error('Select A or B from an open packet.');
      if (arena.landed) throw new Error('A candidate has already been landed.');
      const { worktree, commit } = arena.candidates[candidate];
      if (!worktree) throw new Error('Candidate did not finish.');
      const result = { arenaId, candidate, strategy, blinded: !arena.verdict };
      if (!commit) return { ...result, merged: false, note: 'Candidate made no changes.' };
      if ([...this.worktreeOperations.values()].includes(arena.repoRoot)) {
        throw new Error('Another worktree operation is in progress in this repository.');
      }
      this.worktreeOperations.set(worktree.worktreeRoot, arena.repoRoot);
      try {
        const current = await inspectGitWorkspace(worktree.worktreeRoot);
        if (current.isDirty || current.headCommit !== commit) throw new Error('Candidate changed since sealing. Inspect the checkout before landing.');
        const merge = await mergeWorktree({
          ...worktree, strategy, workerName: `candidate-${candidate.toLowerCase()}`,
          authorName: 'Arena Candidate', authorEmail: 'candidate@local', mergeMessage: `Merge arena candidate ${candidate}`,
        });
        arena.landed = { candidate, strategy, landedAt: now() };
        if (arena.verdict) arena.status = 'landed';
        this.#save(arena);
        return { ...result, ...merge };
      } finally {
        this.worktreeOperations.delete(worktree.worktreeRoot);
      }
    });
  }

  arenaCleanup({ arenaId, cancel = false }) {
    return this.#locked(arenaId, async arena => {
      if ((!done(arena.antigravity) || !done(arena.codex)) && !cancel) {
        throw new Error('Contestants still running. Wait or stop the native agent and pass cancel: true.');
      }
      const run = this.runs.get(arenaId);
      if (run && !done(arena.antigravity)) {
        run.controller.abort();
        await run.result;
      }
      for (const slot of [arena.antigravity, arena.codex]) if (!done(slot)) slot.status = 'cancelled';
      arena.status = cancel ? 'cancelled' : 'cleaned';
      this.#save(arena);
      const removedBranches = await this.#remove(arena, [arena.antigravity, arena.codex, arena.candidates?.A, arena.candidates?.B]);
      return { arenaId, cleaned: true, status: arena.status, removedBranches, ...(arena.verdict && { reveal: reveal(arena) }) };
    });
  }
}
