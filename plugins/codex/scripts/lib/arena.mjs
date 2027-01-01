import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';
import { setWaiting } from './arena-guard.mjs';
import {
  cleanupWorktree, createWorktreeAt, getWorktreeDiff, inspectGitWorkspace, mergeWorktree, snapshotWorktreeChanges,
} from './worktrees.mjs';

// Both plugins ship this module so each can be installed on its own.
const providers = ['codex', 'antigravity'];
const done = slot => ['completed', 'failed', 'cancelled'].includes(slot.status);
const closed = arena => ['cleaned', 'cancelled'].includes(arena.status);
const text = value => typeof value === 'string' ? value.trim() : '';

export function normalizeArenaReport(input) {
  const files = input?.filesChanged ?? input?.files_changed;
  return {
    summary: text(input?.summary), approach: text(input?.approach), verification: text(input?.verification),
    filesChanged: [...new Set(Array.isArray(files) ? files.map(text).filter(Boolean) : [])],
    caveats: text(input?.caveats),
  };
}

export function parseArenaReport(output) {
  const raw = text(output);
  const json = raw.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i)?.[1] ?? raw;
  try {
    const input = JSON.parse(json);
    if (typeof input?.summary === 'string') return normalizeArenaReport(input);
  } catch { /* A plain text answer is still usable. */ }
  return normalizeArenaReport({ summary: raw });
}

function instructions(mode) {
  return [
    mode === 'readonly'
      ? 'Read-only analysis. Do not create, edit or delete files.'
      : 'Work only in your assigned isolated checkout. Leave changes there. Never push or edit the source checkout.',
    'Work independently without delegating. Do not inspect other workers or private plugin state.',
    'Give your answer in summary, including important supporting evidence. Use approach, verification, filesChanged (relative paths) and caveats for relevant details.',
  ].join('\n');
}

function workerPrompt(arena) {
  const ids = JSON.stringify({ arenaId: arena.arenaId, token: arena.nativeToken });
  const edit = arena.mode === 'worktree';
  const hub = arena.host === 'codex' ? 'AgentMux hub' : 'call_mcp_tool on agent-mux_hub';
  return [
    arena.task, '', instructions(arena.mode),
    'Use ' + hub + ' for the following protocol. Keep the token private.',
    edit
      ? 'Before working, call arena_claim_worktree with ' + ids + '. Use only its worktreePath at ' + arena.baseCommit + '.'
      : 'Workspace: ' + arena.workspace,
    'Call arena_submit with ' + ids + ' and your report fields' + (edit ? ' plus workspacePath set to worktreePath.' : '.'),
    'On failure submit status="failed" and a brief error. End with only SUBMITTED or FAILED.',
  ].join('\n');
}

function checkNative(arena, token) {
  const expected = Buffer.from(arena.nativeToken);
  const provided = Buffer.from(typeof token === 'string' ? token : '');
  if (!provided.length || expected.length !== provided.length || !timingSafeEqual(expected, provided)) throw new Error('Invalid arena token.');
  if (closed(arena) || done(arena[arena.host])) throw new Error('Native submissions are closed.');
}

function redact(arena, value) {
  const secrets = [arena.nativeToken, ...providers.flatMap(p => [arena[p].threadId, arena[p].turnId])].filter(Boolean);
  const clean = str => {
    for (const secret of secrets) str = str.replaceAll(secret, '<redacted>');
    for (const p of arena.paths) str = str.replaceAll(p, '<worktree>');
    return str;
  };
  if (typeof value === 'string') return clean(value);
  const report = normalizeArenaReport(value);
  for (const [key, field] of Object.entries(report)) report[key] = Array.isArray(field) ? field.map(clean) : clean(field);
  return report;
}

// Keep earlier runs reviewable and their worktrees reachable for cleanup.
function readLegacyArena(arena) {
  arena.host = arena.native ? 'antigravity' : 'codex';
  const mapping = arena.secret?.mapping ?? arena.mapping;
  if (arena.native) {
    const { claimedWorktree: worktree, ...native } = arena.native;
    arena.antigravity = { ...native, worktree };
    arena.nativeToken = arena.secret.nativeToken;
    arena.mapping = mapping;
    arena.paths = arena.secret.scrubPaths ?? [];
    delete arena.native;
    delete arena.secret;
  } else if (arena.antigravity.selectedModel) {
    arena.antigravity.model = arena.antigravity.selectedModel;
  }
  if (arena.candidates) {
    arena.snapshots = {};
    for (const [label, snapshot] of Object.entries(arena.candidates)) {
      arena.snapshots[mapping[label] === 'native' ? 'antigravity' : mapping[label]] = snapshot;
    }
    delete arena.candidates;
    if (!closed(arena)) arena.status = arena.landed ? 'landed' : 'ready';
  }
  return arena;
}

// Serialize mutations, never waits. A native submission, cancellation or worker
// failure must be able to wake every waiter, including a reconnected MCP client.
export class Arena {
  constructor({ dataDir, runAgent, host = 'codex', worktreeOperations = new Map(), prepare = opts => opts }) {
    this.root = path.join(dataDir, 'arenas');
    this.host = host;
    this.external = host === 'codex' ? 'antigravity' : 'codex';
    this.prepare = prepare;
    this.runAgent = runAgent;
    this.worktreeOperations = worktreeOperations;
    this.runs = new Map();
    this.active = new Set();
    this.locks = new Map();
    this.waiters = new Set();
  }

  // Keep the daemon and its hook guard alive if the native worker finishes last.
  activeCount() { return this.active.size; }

  async close() {
    for (const notify of this.waiters) notify(null);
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
    if (!fs.existsSync(file)) throw new Error('Unknown arena: ' + id);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const arena = stored.host ? stored : readLegacyArena(stored);
    if (arena.host !== this.host) throw new Error('Arena belongs to a different host or plugin version.');
    if (arena.status === 'running' && !done(arena[this.external]) && !this.runs.has(id)) {
      arena[this.external].status = 'failed';
      arena[this.external].error = 'Daemon restarted before the worker finished.';
      this.#save(arena);
    } else if (arena.status === 'running' && !this.active.has(id)) {
      this.#track(arena, true);
    }
    return arena;
  }

  #track(arena, running) {
    setWaiting(this.root, arena.hostConversationId, arena.arenaId, running);
    if (running) this.active.add(arena.arenaId);
    else this.active.delete(arena.arenaId);
  }

  #save(arena) {
    if (arena.status === 'running' && providers.every(p => done(arena[p]))) arena.status = 'ready';
    const file = this.#file(arena.arenaId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(arena, null, 2) + '\n');
    this.#track(arena, arena.status === 'running');
    if (arena.status !== 'running') for (const notify of this.waiters) notify(arena.arenaId);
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

  #checkout(arena, group, provider) {
    return createWorktreeAt({
      repoRoot: arena.repoRoot, baseCommit: arena.baseCommit, relativeSubdir: arena.relativeSubdir,
      branchName: 'arena/' + arena.arenaId.slice(0, 8) + '/' + group + '-' + provider,
      worktreeRoot: path.join(this.root, arena.arenaId, group, provider),
    });
  }

  async arenaStart({ workspace, task, title, mode = 'worktree', model, effort, hostConversationId }) {
    if (!workspace || !path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('An existing absolute workspace directory is required.');
    }
    if (!text(task) || task.length > 32000) throw new Error('Task must contain 1–32000 characters.');
    if (!['worktree', 'readonly'].includes(mode)) throw new Error('Expected mode worktree or readonly.');
    if (hostConversationId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(hostConversationId)) {
      throw new Error('Invalid host conversation ID.');
    }
    const options = this.prepare({ model, effort });
    const arenaId = randomUUID();
    const arena = {
      arenaId, title: text(title || task.split('\n')[0]).slice(0, 120), task, workspace, hostConversationId,
      mode, status: 'running', baseCommit: null, createdAt: new Date().toISOString(), paths: [],
      host: this.host, nativeToken: randomBytes(16).toString('hex'),
      [this.external]: { status: 'working', ...options }, [this.host]: { status: 'pending' },
    };
    const external = arena[this.external];
    let dirtySourceWarning;
    if (mode === 'worktree') {
      const source = await inspectGitWorkspace(workspace);
      if (!source.headCommit) throw new Error('Arena requires a Git repository with an initial commit. Use readonly for analysis.');
      arena.repoRoot = source.repoRoot;
      arena.baseCommit = source.headCommit;
      arena.relativeSubdir = source.relativeSubdir;
      if (source.isDirty) dirtySourceWarning = 'Both workers start at HEAD and exclude uncommitted edits. Landing requires a clean source checkout.';
      external.worktree = await this.#checkout(arena, 'work', this.external);
    }

    try {
      this.#save(arena);
    } catch (error) {
      if (external.worktree) await cleanupWorktree(external.worktree);
      throw error;
    }

    const controller = new AbortController();
    const result = Promise.resolve().then(() => this.runAgent({
      workspace: external.worktree?.workerCwd ?? workspace, mode, ...options, signal: controller.signal,
      task, instructions: instructions(mode),
      message: [task, '', instructions(mode),
        'Use agent_mux_board workspace_search for file searches and native file tools for the rest. Never invoke a terminal. Return only one JSON object with the report fields.',
      ].join('\n'),
    })).then(({ text, threadId, turnId, model: selectedModel }) => {
      const report = parseArenaReport(text);
      if (!report.summary) throw new Error('Worker returned an empty report.');
      return { status: 'completed', threadId, turnId, model: selectedModel ?? options.model, report };
    }).catch(error => ({ status: 'failed', error: text(error?.message) || 'Worker failed.' }));
    this.runs.set(arenaId, { controller, result });
    result.then(completion => this.#locked(arenaId, current => {
      if (closed(current)) return;
      Object.assign(current[this.external], completion);
      this.#save(current);
    })).catch(error => {
      console.error('Arena completion could not be saved:', error.message);
      for (const notify of this.waiters) notify(arenaId, error);
      try { this.#track(arena, false); } catch { this.active.delete(arenaId); }
    }).finally(() => this.runs.delete(arenaId));

    return {
      arenaId, title: arena.title, mode, baseCommit: arena.baseCommit, nativeToken: arena.nativeToken,
      workerPrompt: workerPrompt(arena), ...(dirtySourceWarning && { dirtySourceWarning }),
      nextStep: 'Launch one fresh ' + this.host + ' subagent with workerPrompt. Wait in the foreground until both workers finish.',
    };
  }

  arenaClaimWorktree({ arenaId, token }) {
    return this.#locked(arenaId, async arena => {
      checkNative(arena, token);
      if (arena.mode === 'readonly') throw new Error('Read-only arena has no worktrees.');
      const native = arena[this.host];
      if (!native.worktree) {
        native.worktree = await this.#checkout(arena, 'work', this.host);
        native.status = 'working';
        this.#save(arena);
      }
      const { worktreeRoot, workerCwd, baseCommit } = native.worktree;
      return { arenaId, worktreeRoot, worktreePath: workerCwd, baseCommit, relativeSubdir: arena.relativeSubdir };
    });
  }

  async #captureNative(arena, workspacePath) {
    const native = arena[this.host];
    const claimed = native.worktree;
    if (claimed && (!workspacePath || workspacePath === claimed.workerCwd || workspacePath === claimed.worktreeRoot)) return;
    if (!workspacePath || !fs.statSync(workspacePath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Submit only the isolated checkout returned by arena_claim_worktree.');
    }
    const submitted = fs.realpathSync(workspacePath);
    if (claimed && [claimed.workerCwd, claimed.worktreeRoot].some(p => fs.existsSync(p) && fs.realpathSync(p) === submitted)) return;
    // Antigravity can provide a temporary isolated share/branch checkout.
    // Capture it before that subagent exits and the host removes its checkout.
    if (this.host !== 'antigravity' || claimed) throw new Error('Submit only the isolated checkout returned by arena_claim_worktree.');
    const source = await inspectGitWorkspace(submitted);
    if (!source.repoRoot || fs.realpathSync(source.repoRoot) === fs.realpathSync(arena.repoRoot)) {
      throw new Error('Submit an isolated worktree, not the main repository.');
    }
    const staging = await this.#checkout(arena, 'work', this.host);
    try {
      await snapshotWorktreeChanges({ sourceDir: source.repoRoot, targetWorktreeRoot: staging.worktreeRoot, baseCommit: arena.baseCommit });
      native.worktree = staging;
      arena.paths.push(source.repoRoot, workspacePath);
    } catch (error) {
      await cleanupWorktree(staging);
      throw error;
    }
  }

  arenaSubmit({ arenaId, token, workspacePath, status = 'completed', error, ...fields }) {
    return this.#locked(arenaId, async arena => {
      checkNative(arena, token);
      if (!['completed', 'failed'].includes(status)) throw new Error('Expected completed or failed status.');
      const native = arena[this.host];
      if (status === 'completed') {
        native.report = normalizeArenaReport(fields);
        if (!native.report.summary) throw new Error('A summary is required.');
        if (arena.mode === 'worktree') await this.#captureNative(arena, workspacePath);
      } else {
        native.error = text(error) || 'Native worker failed.';
      }
      native.status = status;
      this.#save(arena);
      return { arenaId, submitted: true, status };
    });
  }

  async arenaWait({ arenaId, maxDiffBytes = 24000 }, signal) {
    const arena = this.#load(arenaId);
    if (arena.status === 'running') {
      signal?.throwIfAborted();
      await new Promise((resolve, reject) => {
        const notify = (id, error) => {
          if (id !== null && id !== arenaId) return;
          this.waiters.delete(notify);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error);
          else if (id === null) reject(new Error('Arena wait interrupted.'));
          else resolve();
        };
        const abort = () => notify(null);
        this.waiters.add(notify);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    return this.#locked(arenaId, async current => {
      if (closed(current)) return { arenaId, status: current.status };
      if (!providers.every(p => done(current[p]))) throw new Error('Both workers must finish before review.');
      if (!current.snapshots) await this.#seal(current);
      await this.#remove(current, providers.map(p => current[p]));
      const results = {};
      for (const provider of providers) {
        const slot = current[provider];
        const result = results[provider] = { status: slot.status };
        if (slot.model) result.model = slot.model;
        if (slot.effort) result.effort = slot.effort;
        if (slot.error) result.error = redact(current, slot.error);
        if (slot.status !== 'completed') continue;
        result.report = redact(current, slot.report);
        const wt = current.snapshots[provider]?.worktree;
        if (!wt) continue;
        const { worktreeRoot, workerCwd, branchName, baseCommit } = wt;
        const diff = await getWorktreeDiff({ worktreeRoot, baseCommit, maxBytes: Math.min(200000, maxDiffBytes) });
        if (!result.report.filesChanged.length) result.report.filesChanged = diff.changedFiles;
        Object.assign(result, { worktreeRoot, worktreePath: fs.existsSync(workerCwd) ? workerCwd : worktreeRoot, branchName, diff });
      }
      return { arenaId, status: current.status, mode: current.mode, baseCommit: current.baseCommit, results };
    });
  }

  async #seal(arena) {
    const snapshots = {};
    try {
      for (const provider of providers) {
        const slot = arena[provider];
        if (!slot.worktree) continue;
        for (const p of [slot.worktree.workerCwd, slot.worktree.worktreeRoot]) {
          arena.paths.push(p);
          if (fs.existsSync(p)) arena.paths.push(fs.realpathSync(p));
        }
        arena.paths.push(slot.worktree.branchName);
        if (slot.status !== 'completed') continue;
        const worktree = await this.#checkout(arena, 'review', provider);
        const snapshot = snapshots[provider] = { worktree };
        const { commitSha } = await snapshotWorktreeChanges({
          sourceDir: slot.worktree.worktreeRoot, targetWorktreeRoot: worktree.worktreeRoot, baseCommit: arena.baseCommit,
          commitMessage: 'arena(' + arena.arenaId.slice(0, 8) + '): ' + provider, authorName: 'AgentMux', authorEmail: 'agent-mux@local',
        });
        snapshot.commit = commitSha;
      }
      arena.snapshots = snapshots;
      arena.paths = [...new Set(arena.paths)].sort((a, b) => b.length - a.length);
      this.#save(arena);
    } catch (error) {
      for (const snapshot of Object.values(snapshots)) {
        await cleanupWorktree({ ...snapshot.worktree, bestEffort: true });
      }
      throw error;
    }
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

  arenaLand({ arenaId, provider, strategy = 'squash' }) {
    return this.#locked(arenaId, async arena => {
      if (arena.mode !== 'worktree') throw new Error('Read-only arena has no worktrees to land.');
      if (!providers.includes(provider) || !arena.snapshots || closed(arena)) throw new Error('Call arena_wait and select a completed provider.');
      if (arena.landed) throw new Error('A base has already been landed.');
      const snapshot = arena.snapshots[provider];
      if (!snapshot?.worktree) throw new Error('Worker did not finish successfully.');
      const { worktree, commit } = snapshot;
      const result = { arenaId, provider, strategy };
      if (!commit && snapshot.hasChanges) throw new Error('Older checkout has no recorded commit. Inspect and integrate it manually.');
      if (!commit) return { ...result, merged: false, note: 'Worker made no changes.' };
      if ([...this.worktreeOperations.values()].includes(arena.repoRoot)) {
        throw new Error('Another worktree operation is in progress in this repository.');
      }
      this.worktreeOperations.set(worktree.worktreeRoot, arena.repoRoot);
      try {
        const current = await inspectGitWorkspace(worktree.worktreeRoot);
        if (current.isDirty || current.headCommit !== commit) throw new Error('Checkout changed since sealing. Inspect before landing.');
        const merge = await mergeWorktree({
          ...worktree, strategy, workerName: provider, mergeMessage: 'Merge Arena work from ' + provider,
        });
        arena.landed = { provider, strategy, landedAt: new Date().toISOString() };
        arena.status = 'landed';
        this.#save(arena);
        return { ...result, ...merge };
      } finally {
        this.worktreeOperations.delete(worktree.worktreeRoot);
      }
    });
  }

  arenaCleanup({ arenaId, cancel = false }) {
    return this.#locked(arenaId, async arena => {
      if (arena.status === 'running' && !cancel) {
        throw new Error('Workers still running. Wait or stop the native agent and pass cancel: true.');
      }
      const run = this.runs.get(arenaId);
      if (run && !done(arena[this.external])) {
        run.controller.abort();
        await run.result;
      }
      for (const provider of providers) if (!done(arena[provider])) arena[provider].status = 'cancelled';
      if (!closed(arena)) arena.status = cancel ? 'cancelled' : 'cleaned';
      this.#save(arena);
      const removedBranches = await this.#remove(arena, providers.flatMap(p => [arena[p], arena.snapshots?.[p]]));
      return { arenaId, cleaned: true, status: arena.status, removedBranches };
    });
  }
}
