import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, sandboxToTurnPolicy, validateModelAndEffort } from './config.mjs';
import { serviceTier } from './session-speed.mjs';
import { validateSwarmId } from './state-store.mjs';
import {
  cleanupWorktree, createWorktreeAt, getWorktreeDiff, inspectGitWorkspace, mergeWorktree, snapshotWorktreeChanges,
} from './worktrees.mjs';

const now = () => new Date().toISOString();
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const OUTCOMES = ['pick_a', 'pick_b', 'base_a_supplement_b', 'base_b_supplement_a', 'combine', 'neither'];
const string = { type: 'string' };
const strings = { type: 'array', items: string };

export const arenaReportSchema = {
  type: 'object',
  properties: {
    summary: string,
    approach: string,
    verification: string,
    filesChanged: strings,
    caveats: string,
  },
  required: ['summary', 'approach', 'verification', 'filesChanged', 'caveats'],
  additionalProperties: false,
};

function isTerminal(status) {
  return TERMINAL.has(status);
}

function textValue(value, maxLen = 32000) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) + '…' : trimmed;
}

function normalizeStringList(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function normalizeArenaReport(report) {
  if (!report || typeof report !== 'object') {
    return { summary: '', approach: '', verification: '', filesChanged: [], caveats: '' };
  }
  return {
    summary: textValue(report.summary, 16000),
    approach: textValue(report.approach, 16000),
    verification: textValue(report.verification, 16000),
    filesChanged: normalizeStringList(report.filesChanged ?? report.files_changed),
    caveats: textValue(report.caveats, 8000),
  };
}

export function parseArenaReport(text) {
  if (typeof text !== 'string' || !text.trim()) return normalizeArenaReport(null);
  let candidate = text.trim();
  const fenced = candidate.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) candidate = fenced[1].trim();
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.summary === 'string') {
      return normalizeArenaReport(parsed);
    }
  } catch {
    // Fall back to plain prose if a model/server returns unstructured text.
  }
  return normalizeArenaReport({ summary: text.trim() });
}

export function scrubBlindText(text, secrets = []) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  const replacements = secrets
    .filter(entry => entry && typeof entry.value === 'string' && entry.value.length > 0)
    .sort((a, b) => b.value.length - a.value.length);
  for (const { value, replacement } of replacements) {
    out = out.replaceAll(value, replacement);
  }
  return out;
}

function scrubReport(report, secrets) {
  const norm = normalizeArenaReport(report);
  return {
    summary: scrubBlindText(norm.summary, secrets),
    approach: scrubBlindText(norm.approach, secrets),
    verification: scrubBlindText(norm.verification, secrets),
    filesChanged: norm.filesChanged.map(file => scrubBlindText(file, secrets)),
    caveats: scrubBlindText(norm.caveats, secrets),
  };
}

function buildNeutralityBlock(mode) {
  return [
    mode === 'readonly'
      ? 'Mode: READ-ONLY analysis/design. Do NOT create, edit, or delete any files.'
      : 'Mode: ISOLATED WORKTREE implementation. Make all edits strictly inside your isolated checkout, run relevant build/test verification, and never modify the parent repository or push to any remote.',
    'Blind-evaluation rule: Your work will be compared blindly against another independent solution. Do NOT mention your model name, provider, agent platform, or harness (e.g., Gemini, GPT, Codex, OpenAI, Google, Antigravity) anywhere in code, comments, commit messages, test names, or your final report.',
    'Do not spawn nested subagents; complete the task independently.',
    'Provide structured report fields: summary, approach (key design choices and trade-offs), verification (exact commands run and observed results), filesChanged (relative paths), and caveats (edge cases or remaining risks).',
  ].join('\n');
}

function buildCodexInstructions({ mode, cwd }) {
  return [
    `Working directory: ${cwd}`,
    buildNeutralityBlock(mode),
    'Return your final message as a JSON object matching the required output schema.',
  ].join('\n');
}

function buildNativeContestantPrompt({ arenaId, nativeToken, task, mode, workspace, baseCommit }) {
  const isolationSteps = mode === 'worktree'
    ? [
        `1. Verify workspace isolation: confirm your current checkout root is NOT the original repository (${workspace}).`,
        `   - If your current working directory IS inside ${workspace} (not isolated), call call_mcp_tool(ServerName="codex-swarm_hub", ToolName="arena_claim_worktree", Arguments={"arenaId":${JSON.stringify(arenaId)},"token":${JSON.stringify(nativeToken)}}) first, and perform ALL file reads, edits, and commands strictly inside the returned worktreePath.`,
        `   - Base commit for this run: ${baseCommit}`,
      ].join('\n')
    : '1. Work strictly in read-only mode without modifying any files.';

  const submitArgs = mode === 'worktree'
    ? '{"arenaId":..., "token":..., "workspacePath":"<your isolated checkout root>", "summary":..., "approach":..., "verification":..., "filesChanged":[...], "caveats":...}'
    : '{"arenaId":..., "token":..., "summary":..., "approach":..., "verification":..., "filesChanged":[], "caveats":...}';

  return [
    'You are an independent contestant in a blind side-by-side engineering evaluation.',
    '',
    '## Task',
    task,
    '',
    '## Rules & Protocol',
    buildNeutralityBlock(mode),
    '',
    '## Submission Steps',
    isolationSteps,
    '2. Complete the task thoroughly and run appropriate verification.',
    `3. Submit your completed work by calling call_mcp_tool(ServerName="codex-swarm_hub", ToolName="arena_submit", Arguments=${submitArgs}) using arenaId=${JSON.stringify(arenaId)} and token=${JSON.stringify(nativeToken)}. If you cannot complete the task, call arena_submit with status="failed" and a concise error.`,
    '4. CRITICAL FOR BLIND EVALUATION: After arena_submit succeeds, reply to the parent orchestrator with ONLY the exact word SUBMITTED (or FAILED if you submitted status="failed"). Do NOT include any summary, filenames, code snippets, test results, or reasoning in your reply — all details must go solely into arena_submit.',
  ].join('\n');
}

function buildReveal(arena) {
  const labelOf = provider => provider === 'codex'
    ? { provider: 'codex', label: `OpenAI Codex (${arena.codex.model}, ${arena.codex.effort})` }
    : { provider: 'native', label: 'Antigravity (Gemini — inherited model)' };
  return {
    A: labelOf(arena.secret.mapping.A),
    B: labelOf(arena.secret.mapping.B),
  };
}

function resolveOutcomeProviders(arena, outcome) {
  const { A, B } = arena.secret.mapping;
  switch (outcome) {
    case 'pick_a': return { winnerProvider: A, primaryProvider: A, supplementProvider: null };
    case 'pick_b': return { winnerProvider: B, primaryProvider: B, supplementProvider: null };
    case 'base_a_supplement_b': return { winnerProvider: 'hybrid', primaryProvider: A, supplementProvider: B };
    case 'base_b_supplement_a': return { winnerProvider: 'hybrid', primaryProvider: B, supplementProvider: A };
    case 'combine': return { winnerProvider: 'hybrid', primaryProvider: null, supplementProvider: null };
    case 'neither': return { winnerProvider: 'none', primaryProvider: null, supplementProvider: null };
    default: throw new Error(`Unsupported verdict outcome: ${outcome}`);
  }
}

function verifyToken(expected, provided) {
  if (typeof expected !== 'string' || typeof provided !== 'string' || !expected || !provided) {
    throw new Error('Invalid arena token.');
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('Invalid arena token.');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export class ArenaManager {
  constructor(controller) {
    this.c = controller;
    this.store = controller.store;
    this.runs = new Map();
    this.threads = new Map();
    this.waiters = new Set();
    this.sealing = new Map();
    this.claiming = new Map();
    this.submitting = new Set();
    this.#recoverInterrupted();
  }

  #recoverInterrupted() {
    const dir = path.join(this.store.dataDir, 'arenas');
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let arena;
      try {
        arena = readJson(path.join(dir, entry.name, 'arena.json'));
      } catch {
        continue;
      }
      if (!arena?.arenaId) continue;
      if (arena.codex && ['starting', 'working'].includes(arena.codex.status)) {
        arena.codex.status = 'failed';
        arena.codex.error = 'Daemon restarted while Codex contestant was running.';
        arena.codex.completedAt = now();
        if (isTerminal(arena.native?.status) && arena.status === 'running') arena.status = 'ready';
        this.#save(arena);
      }
    }
  }

  activeCount() {
    return this.runs.size;
  }

  hasThread(threadId) {
    return this.threads.has(threadId);
  }

  #file(arenaId) {
    return this.store.arenaPath(validateSwarmId(arenaId), 'arena.json');
  }

  #load(arenaId) {
    const arena = readJson(this.#file(arenaId));
    if (!arena) throw new Error(`Unknown arena: ${arenaId}`);
    return arena;
  }

  #save(arena) {
    arena.updatedAt = now();
    const file = this.#file(arena.arenaId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWrite(file, JSON.stringify(arena, null, 2) + '\n');
    return arena;
  }

  #signal(arenaId) {
    for (const notify of [...this.waiters]) notify(arenaId);
  }

  #waitSnapshot(arena, timedOut = false) {
    const codexStatus = arena.codex.status;
    const nativeStatus = arena.native.status;
    const readyForBlindReview = isTerminal(codexStatus) && isTerminal(nativeStatus);
    const errors = {};
    if (codexStatus === 'failed' && arena.codex.error) errors.codex = arena.codex.error;
    if (nativeStatus === 'failed' && arena.native.error) errors.native = arena.native.error;
    return {
      arenaId: arena.arenaId,
      status: arena.status,
      codexStatus,
      nativeStatus,
      readyForBlindReview,
      timedOut,
      ...(Object.keys(errors).length ? { errors } : {}),
    };
  }

  async start(params) {
    const { workspace, task, title, mode = 'worktree', hostConversationId, allowSubagents } = params;
    if (!workspace || !path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('An existing absolute workspace directory is required.');
    }
    const cleanTask = textValue(task, 32000);
    if (!cleanTask) throw new Error('Expected non-empty task text.');
    if (!['worktree', 'readonly'].includes(mode)) throw new Error('mode must be worktree or readonly.');
    const { model, effort } = validateModelAndEffort(params.model, params.effort, this.c.config);
    const resolvedWorkspace = path.resolve(workspace);
    const arenaId = randomUUID();
    const shortId = arenaId.slice(0, 8);
    const nativeToken = randomBytes(16).toString('hex');
    const codexIsA = randomInt(2) === 0;
    const mapping = codexIsA ? { A: 'codex', B: 'native' } : { A: 'native', B: 'codex' };
    const sandbox = mode === 'readonly' ? 'read-only' : this.c.config.defaultWriteSandbox;

    let repoRoot = null;
    let relativeSubdir = '';
    let baseCommit = null;
    let dirtySourceWarning = null;
    let codexWorktree = null;
    let codexCwd = resolvedWorkspace;

    if (mode === 'worktree') {
      const gitInfo = await inspectGitWorkspace(resolvedWorkspace);
      if (!gitInfo.isGitRepo) {
        throw new Error(`Arena worktree isolation requires a Git repository: ${resolvedWorkspace}. Use mode: "readonly" for non-Git analysis tasks.`);
      }
      if (!gitInfo.headCommit) {
        throw new Error('Arena worktree isolation requires a repository with at least one commit.');
      }
      repoRoot = gitInfo.repoRoot;
      relativeSubdir = gitInfo.relativeSubdir;
      baseCommit = gitInfo.headCommit;
      dirtySourceWarning = gitInfo.isDirty
        ? `Source has ${gitInfo.dirtyCount} uncommitted path(s). Arena worktrees start at HEAD (${baseCommit.slice(0, 8)}) and exclude those changes; merging also requires a clean source tree.`
        : null;
      const worktreeRoot = this.store.arenaPath(arenaId, 'raw', 'slot-1');
      const branchName = `arena/${shortId}/slot-1`;
      codexWorktree = await createWorktreeAt({ repoRoot, worktreeRoot, branchName, baseCommit, relativeSubdir });
      codexCwd = codexWorktree.workerCwd;
    }

    sandboxToTurnPolicy(sandbox, codexCwd);
    const cleanTitle = textValue(title || cleanTask.split('\n')[0], 120) || 'Blind Arena';
    const createdAt = now();
    const arena = {
      arenaId,
      title: cleanTitle,
      task: cleanTask,
      workspace: resolvedWorkspace,
      repoRoot,
      relativeSubdir,
      baseCommit,
      mode,
      hostConversationId: hostConversationId || null,
      status: 'running',
      dirtySourceWarning,
      sealed: false,
      sealedAt: null,
      revealed: false,
      revealedAt: null,
      createdAt,
      updatedAt: createdAt,
      secret: { nativeToken, mapping, scrubPaths: [] },
      codex: {
        status: 'starting',
        model,
        effort,
        sandbox,
        fast: this.c.speed.forNewSession(model),
        allowSubagents: effort === 'ultra' || allowSubagents === true,
        cwd: codexCwd,
        worktree: codexWorktree,
        threadId: null,
        turnId: null,
        finalMessage: '',
        report: null,
        error: null,
        startedAt: createdAt,
        completedAt: null,
      },
      native: {
        status: 'pending',
        claimedWorktree: null,
        submittedWorkspace: null,
        report: null,
        error: null,
        submittedAt: null,
      },
      candidates: null,
      verdict: null,
      landed: null,
    };

    this.#save(arena);
    if (arena.hostConversationId) this.store.setArenaActive(arena.hostConversationId, arenaId, cleanTitle);

    const run = { arenaId, threadId: null, turnId: null, early: [], streamed: '', ending: false, cancelled: false };
    this.runs.set(arenaId, run);

    try {
      await this.#launchCodex(arena, run);
    } catch (error) {
      this.runs.delete(arenaId);
      if (run.threadId) this.threads.delete(run.threadId);
      if (codexWorktree) {
        await cleanupWorktree({ ...codexWorktree, deleteBranch: true, bestEffort: true }).catch(() => {});
        arena.codex.worktree = null;
      }
      arena.codex.status = 'failed';
      arena.codex.error = error.message;
      arena.codex.completedAt = now();
      arena.status = 'cancelled';
      this.#save(arena);
      if (arena.hostConversationId) this.store.clearArenaActive(arena.hostConversationId, arenaId);
      throw error;
    }

    const latest = this.#load(arenaId);
    return {
      arenaId,
      title: cleanTitle,
      mode,
      baseCommit,
      status: latest.status,
      codexStatus: latest.codex.status,
      nativeStatus: latest.native.status,
      nativeToken,
      ...(dirtySourceWarning ? { dirtySourceWarning } : {}),
      contestantPrompt: buildNativeContestantPrompt({
        arenaId, nativeToken, task: cleanTask, mode, workspace: resolvedWorkspace, baseCommit,
      }),
      nextStep: mode === 'worktree'
        ? 'Invoke an Antigravity self subagent (Model: "inherit", Workspace: "share") with contestantPrompt, then call arena_wait.'
        : 'Invoke an Antigravity self subagent (Model: "inherit", Workspace: "inherit") with contestantPrompt, then call arena_wait.',
    };
  }

  async #launchCodex(arena, run) {
    const client = await this.c.ensureClient();
    const c = arena.codex;
    const tier = serviceTier(c.fast);
    const opened = await client.threadStart({
      cwd: c.cwd,
      model: c.model,
      effort: c.effort,
      serviceTier: tier,
      approvalPolicy: this.c.config.defaultApprovalPolicy,
      sandbox: c.sandbox,
      developerInstructions: buildCodexInstructions({ mode: arena.mode, cwd: c.cwd }),
      extraConfig: c.allowSubagents ? {} : { 'agents.enabled': false, 'features.multi_agent_v2': false },
    });
    if (this.runs.get(arena.arenaId) !== run || run.cancelled) return;
    const threadId = opened?.thread?.id;
    if (!threadId) throw new Error('Codex did not return a thread ID.');
    run.threadId = threadId;
    arena.codex.threadId = threadId;
    this.threads.set(threadId, run);
    this.#save(arena);

    const { turn } = await client.turnStart({
      threadId,
      input: arena.task,
      cwd: c.cwd,
      model: c.model,
      effort: c.effort,
      serviceTier: tier,
      approvalPolicy: this.c.config.defaultApprovalPolicy,
      sandboxPolicy: sandboxToTurnPolicy(c.sandbox, c.cwd),
      outputSchema: arenaReportSchema,
    });
    if (this.runs.get(arena.arenaId) !== run || run.cancelled) return;
    if (!turn?.id) throw new Error('Codex did not return a turn ID.');
    run.turnId = turn.id;
    arena.codex.turnId = turn.id;
    arena.codex.status = 'working';
    this.#save(arena);

    const pending = run.early;
    run.early = null;
    for (const [method, params] of pending) this.#handleNotification(run, method, params);
    if (turn.status && turn.status !== 'inProgress' && !run.ending && this.runs.get(arena.arenaId) === run) {
      this.#handleNotification(run, 'turn/completed', { threadId, turn });
    }
  }

  onNotification(method, params) {
    const run = this.threads.get(params?.threadId);
    if (!run) return false;
    if (run.early) run.early.push([method, params]);
    else this.#handleNotification(run, method, params);
    return true;
  }

  #handleNotification(run, method, params) {
    if (this.runs.get(run.arenaId) !== run || run.ending) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (turnId && run.turnId && turnId !== run.turnId) return;
    const { item, delta, turn } = params;

    if (method === 'item/agentMessage/delta' && typeof delta === 'string') {
      run.streamed += delta;
      return;
    }
    if (method === 'item/completed' && item?.type === 'agentMessage' && typeof item.text === 'string') {
      run.finalMessage = item.text;
      run.streamed = '';
      return;
    }
    if (method === 'error' && !params.willRetry) {
      run.lastError = params.error?.message || 'Codex turn error';
      return;
    }
    if (method === 'turn/completed') {
      run.ending = true;
      const final = turn?.items?.findLast(i => i.type === 'agentMessage');
      const message = final?.text || run.streamed || run.finalMessage || '';
      const status = run.cancelled || turn?.status === 'interrupted' ? 'cancelled'
        : turn?.status === 'failed' ? 'failed' : 'completed';
      const error = status === 'failed' ? (turn?.error?.message || run.lastError || 'Codex turn failed.') : null;
      this.#finishCodex(run, status, message, error);
    }
  }

  #finishCodex(run, status, message = '', error = null) {
    if (this.runs.get(run.arenaId) !== run) return;
    this.runs.delete(run.arenaId);
    if (run.threadId) this.threads.delete(run.threadId);
    const arena = this.#load(run.arenaId);
    arena.codex.status = run.cancelled ? 'cancelled' : status;
    arena.codex.finalMessage = message;
    arena.codex.report = arena.codex.status === 'completed' ? parseArenaReport(message) : null;
    arena.codex.error = error;
    arena.codex.completedAt = now();
    if (arena.status === 'running' && isTerminal(arena.native.status)) arena.status = 'ready';
    this.#save(arena);
    this.#signal(arena.arenaId);
  }

  onClientExit(error) {
    for (const run of [...this.runs.values()]) {
      if (run.ending) continue;
      this.#finishCodex(run, 'failed', '', error?.message || 'codex app-server exited unexpectedly.');
    }
  }

  close() {
    for (const run of [...this.runs.values()]) {
      this.#finishCodex(run, 'failed', '', 'Daemon stopped.');
    }
  }

  async claimWorktree({ arenaId, token }) {
    const arena = this.#load(arenaId);
    verifyToken(arena.secret.nativeToken, token);
    if (arena.mode !== 'worktree') throw new Error('Read-only arena does not allocate worktrees.');
    if (arena.sealed || ['cleaned', 'cancelled'].includes(arena.status)) {
      throw new Error(`Arena is already ${arena.status}; cannot claim a worktree.`);
    }
    if (this.claiming.has(arenaId)) return this.claiming.get(arenaId);
    const task = (async () => {
      const current = this.#load(arenaId);
      if (current.native.claimedWorktree) {
        const wt = current.native.claimedWorktree;
        return {
          arenaId, worktreeRoot: wt.worktreeRoot, worktreePath: wt.workerCwd,
          relativeSubdir: current.relativeSubdir, baseCommit: current.baseCommit,
        };
      }
      const shortId = arenaId.slice(0, 8);
      const worktreeRoot = this.store.arenaPath(arenaId, 'raw', 'slot-2');
      const branchName = `arena/${shortId}/slot-2`;
      const wt = await createWorktreeAt({
        repoRoot: current.repoRoot, worktreeRoot, branchName, baseCommit: current.baseCommit, relativeSubdir: current.relativeSubdir,
      });
      const fresh = this.#load(arenaId);
      fresh.native.claimedWorktree = wt;
      if (fresh.native.status === 'pending') fresh.native.status = 'working';
      this.#save(fresh);
      return {
        arenaId, worktreeRoot: wt.worktreeRoot, worktreePath: wt.workerCwd,
        relativeSubdir: fresh.relativeSubdir, baseCommit: fresh.baseCommit,
      };
    })().finally(() => this.claiming.delete(arenaId));
    this.claiming.set(arenaId, task);
    return task;
  }

  async submit(params) {
    const { arenaId, token, workspacePath, status = 'completed', error } = params;
    if (this.submitting.has(arenaId)) throw new Error('Submission already in progress for this arena.');
    const arena = this.#load(arenaId);
    verifyToken(arena.secret.nativeToken, token);
    if (arena.sealed || ['judging', 'decided', 'landed', 'cleaned', 'cancelled'].includes(arena.status)) {
      throw new Error(`Arena is already ${arena.status}; submissions are closed.`);
    }
    if (isTerminal(arena.native.status)) throw new Error('Native contestant has already submitted.');
    if (!['completed', 'failed'].includes(status)) throw new Error('status must be completed or failed.');

    this.submitting.add(arenaId);
    try {
      if (status === 'failed') {
        const latest = this.#load(arenaId);
        latest.native.status = 'failed';
        latest.native.error = textValue(error || 'Native contestant failed.', 2000);
        latest.native.submittedAt = now();
        if (latest.status === 'running' && isTerminal(latest.codex.status)) latest.status = 'ready';
        this.#save(latest);
        this.#signal(arenaId);
        return { arenaId, submitted: true, status: 'failed' };
      }

      const report = normalizeArenaReport(params);
      if (!report.summary) throw new Error('summary is required when submitting completed arena work.');

      let claimedWorktree = arena.native.claimedWorktree;
      let submittedWorkspace = null;

      if (arena.mode === 'worktree') {
        const sourceDir = workspacePath ? path.resolve(workspacePath) : claimedWorktree?.worktreeRoot;
        if (!sourceDir || !fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error('workspacePath (an isolated checkout directory) is required for worktree arenas.');
        }
        const sourceGit = await inspectGitWorkspace(sourceDir);
        if (!sourceGit.isGitRepo || !sourceGit.repoRoot) {
          throw new Error(`Submitted workspacePath is not a Git repository: ${sourceDir}`);
        }
        const sourceReal = fs.realpathSync(sourceGit.repoRoot);
        const mainReal = fs.realpathSync(arena.repoRoot);
        if (sourceReal === mainReal) {
          throw new Error('Submitted workspacePath must be an isolated worktree, not the main repository. Call arena_claim_worktree or use Workspace: "share".');
        }

        const claimedReal = claimedWorktree ? fs.realpathSync(claimedWorktree.worktreeRoot) : null;
        if (claimedReal && sourceReal === claimedReal) {
          // Already inside plugin-owned raw/slot-2 worktree.
        } else {
          // Snapshot immediately from Antigravity's share/branch checkout into plugin-owned raw/slot-2
          // so the submission survives even if the host cleans up the subagent's workspace.
          if (claimedWorktree) {
            await cleanupWorktree({ ...claimedWorktree, deleteBranch: true, bestEffort: true }).catch(() => {});
          }
          const shortId = arenaId.slice(0, 8);
          const worktreeRoot = this.store.arenaPath(arenaId, 'raw', 'slot-2');
          const branchName = `arena/${shortId}/slot-2`;
          const staging = await createWorktreeAt({
            repoRoot: arena.repoRoot, worktreeRoot, branchName, baseCommit: arena.baseCommit, relativeSubdir: arena.relativeSubdir,
          });
          try {
            await snapshotWorktreeChanges({
              sourceDir: sourceGit.repoRoot,
              targetWorktreeRoot: staging.worktreeRoot,
              baseCommit: arena.baseCommit,
            });
          } catch (snapError) {
            await cleanupWorktree({ ...staging, deleteBranch: true, bestEffort: true }).catch(() => {});
            throw snapError;
          }
          claimedWorktree = staging;
          submittedWorkspace = sourceGit.repoRoot;
        }
      }

      const latest = this.#load(arenaId);
      latest.native.status = 'completed';
      latest.native.claimedWorktree = claimedWorktree;
      latest.native.submittedWorkspace = submittedWorkspace;
      latest.native.report = report;
      latest.native.error = null;
      latest.native.submittedAt = now();
      if (latest.status === 'running' && isTerminal(latest.codex.status)) latest.status = 'ready';
      this.#save(latest);
      this.#signal(arenaId);
      return { arenaId, submitted: true, status: 'completed' };
    } finally {
      this.submitting.delete(arenaId);
    }
  }

  wait({ arenaId, waitFor = 'codex', timeoutSeconds = 120 }) {
    if (!['codex', 'both', 'any'].includes(waitFor)) throw new Error('waitFor must be codex, both, or any.');
    const arena = this.#load(arenaId);
    const ready = current => {
      const cDone = isTerminal(current.codex.status);
      const nDone = isTerminal(current.native.status);
      if (waitFor === 'codex') return cDone;
      if (waitFor === 'both') return cDone && nDone;
      return cDone || nDone;
    };
    if (ready(arena) || timeoutSeconds === 0) {
      return Promise.resolve(this.#waitSnapshot(arena, false));
    }
    const ms = 1000 * Math.max(1, Math.min(300, Number(timeoutSeconds) || 0));
    return new Promise((resolve, reject) => {
      const finish = timedOut => {
        clearTimeout(timer);
        this.waiters.delete(notify);
        try {
          resolve(this.#waitSnapshot(this.#load(arenaId), timedOut));
        } catch (error) {
          reject(error);
        }
      };
      const notify = id => {
        if (id !== arenaId) return;
        const current = this.#load(arenaId);
        if (ready(current)) finish(false);
      };
      const timer = setTimeout(() => finish(true), ms);
      this.waiters.add(notify);
    });
  }

  async #seal(arenaId) {
    const arena = this.#load(arenaId);
    if (arena.sealed) return arena;
    const sealedAt = now();
    const shortId = arenaId.slice(0, 8);
    const candidates = { A: null, B: null };

    if (arena.mode === 'worktree') {
      const created = [];
      try {
        for (const label of ['A', 'B']) {
          const provider = arena.secret.mapping[label];
          const slot = arena[provider];
          const rawWt = provider === 'codex' ? arena.codex.worktree : arena.native.claimedWorktree;
          const worktreeRoot = this.store.arenaPath(arenaId, 'candidates', `candidate-${label.toLowerCase()}`);
          const branchName = `arena/${shortId}/candidate-${label.toLowerCase()}`;
          const wt = await createWorktreeAt({
            repoRoot: arena.repoRoot, worktreeRoot, branchName, baseCommit: arena.baseCommit, relativeSubdir: arena.relativeSubdir,
          });
          created.push(wt);
          let hasChanges = false;
          if (slot.status === 'completed' && rawWt) {
            const snap = await snapshotWorktreeChanges({
              sourceDir: rawWt.worktreeRoot,
              targetWorktreeRoot: wt.worktreeRoot,
              baseCommit: arena.baseCommit,
              commitMessage: `arena(${shortId}): candidate ${label}`,
              commitDate: sealedAt,
              authorName: 'Arena Candidate',
              authorEmail: 'candidate@local',
            });
            hasChanges = snap.hasChanges;
          }
          const summaryDiff = await getWorktreeDiff({ worktreeRoot: wt.worktreeRoot, baseCommit: arena.baseCommit, maxBytes: 0 });
          candidates[label] = {
            worktree: wt,
            hasChanges: hasChanges || summaryDiff.hasChanges,
            filesChanged: summaryDiff.filesChanged,
            statText: summaryDiff.statText,
          };
        }
      } catch (error) {
        for (const wt of created) await cleanupWorktree({ ...wt, deleteBranch: true, bestEffort: true }).catch(() => {});
        throw error;
      }

      // Record all raw worktree paths (including canonical realpaths for macOS /var -> /private/var)
      // before removing the raw worktrees so packet scrubbing still catches them.
      const scrubPaths = new Set(arena.secret.scrubPaths ?? []);
      const recordPath = p => {
        if (!p || typeof p !== 'string') return;
        scrubPaths.add(p);
        try { scrubPaths.add(fs.realpathSync(p)); } catch { /* ignore */ }
      };
      recordPath(arena.codex.cwd);
      recordPath(arena.codex.worktree?.worktreeRoot);
      recordPath(arena.codex.worktree?.workerCwd);
      recordPath(arena.native.claimedWorktree?.worktreeRoot);
      recordPath(arena.native.claimedWorktree?.workerCwd);
      recordPath(arena.native.submittedWorkspace);
      arena.secret.scrubPaths = [...scrubPaths];

      // Immediately remove raw worktrees and raw branches so git branch / git worktree list
      // only show symmetric candidate-a and candidate-b during blind judging.
      for (const rawWt of [arena.codex.worktree, arena.native.claimedWorktree]) {
        if (rawWt) await cleanupWorktree({ ...rawWt, deleteBranch: true, bestEffort: true }).catch(() => {});
      }
      fs.rmSync(this.store.arenaPath(arenaId, 'raw'), { recursive: true, force: true });
      arena.codex.worktree = null;
      arena.native.claimedWorktree = null;
    } else {
      candidates.A = { worktree: null, hasChanges: false, filesChanged: 0, statText: '' };
      candidates.B = { worktree: null, hasChanges: false, filesChanged: 0, statText: '' };
    }

    arena.candidates = candidates;
    arena.sealed = true;
    arena.sealedAt = sealedAt;
    if (['running', 'ready'].includes(arena.status)) arena.status = 'judging';
    return this.#save(arena);
  }

  #scrubSecrets(arena) {
    const shortId = arena.arenaId.slice(0, 8);
    const items = [];
    const add = (value, replacement) => {
      if (typeof value === 'string' && value.length > 0) items.push({ value, replacement });
    };
    if (arena.mode === 'worktree') {
      for (const p of arena.secret.scrubPaths ?? []) add(p, '<worktree>');
      if (arena.codex.cwd !== arena.workspace) add(arena.codex.cwd, '<worktree>');
      add(arena.codex.worktree?.worktreeRoot, '<worktree>');
      add(arena.codex.worktree?.workerCwd, '<worktree>');
      add(arena.codex.worktree?.branchName, '<branch>');
      add(arena.native.claimedWorktree?.worktreeRoot, '<worktree>');
      add(arena.native.claimedWorktree?.workerCwd, '<worktree>');
      add(arena.native.claimedWorktree?.branchName, '<branch>');
      add(arena.native.submittedWorkspace, '<worktree>');
      add(this.store.arenaPath(arena.arenaId, 'raw', 'slot-1'), '<worktree>');
      add(this.store.arenaPath(arena.arenaId, 'raw', 'slot-2'), '<worktree>');
      add(`arena/${shortId}/slot-1`, '<branch>');
      add(`arena/${shortId}/slot-2`, '<branch>');
    }
    add(arena.codex.threadId, '<redacted>');
    add(arena.codex.turnId, '<redacted>');
    add(arena.secret.nativeToken, '<redacted>');
    return items;
  }

  async packet({ arenaId, maxDiffBytes = 100000, allowPartial = false }) {
    let arena = this.#load(arenaId);
    if (['cleaned', 'cancelled'].includes(arena.status)) {
      throw new Error(`Arena is already ${arena.status}.`);
    }
    const cDone = isTerminal(arena.codex.status);
    const nDone = isTerminal(arena.native.status);
    if (!arena.sealed) {
      if (this.runs.has(arenaId) || !cDone) {
        throw new Error(allowPartial
          ? 'Codex contestant is still running. Wait for it to finish (or cancel via arena_cleanup) before opening a partial packet.'
          : 'Wait for both contestants to finish before opening the blind evaluation packet.');
      }
      if (!nDone && !allowPartial) {
        throw new Error('Wait for both contestants to finish before opening the blind evaluation packet.');
      }
      if (!nDone && allowPartial) {
        if (this.submitting.has(arenaId)) throw new Error('Native submission is currently in progress. Retry in a moment.');
        arena.native.status = 'cancelled';
        this.#save(arena);
      }
      if (!this.sealing.has(arenaId)) {
        this.sealing.set(arenaId, this.#seal(arenaId).finally(() => this.sealing.delete(arenaId)));
      }
      arena = await this.sealing.get(arenaId);
    }

    const secrets = this.#scrubSecrets(arena);
    const limit = Math.max(0, Math.min(200000, Number(maxDiffBytes) || 100000));
    const candidates = {};
    for (const label of ['A', 'B']) {
      const provider = arena.secret.mapping[label];
      const slot = arena[provider];
      const cand = arena.candidates[label];
      let diff = null;
      let changedFiles = [];
      if (arena.mode === 'worktree' && cand?.worktree) {
        const d = await getWorktreeDiff({ worktreeRoot: cand.worktree.worktreeRoot, baseCommit: arena.baseCommit, maxBytes: limit });
        changedFiles = d.changedFiles ?? [];
        diff = {
          hasChanges: d.hasChanges,
          filesChanged: d.filesChanged,
          statText: d.statText,
          diffText: d.diffText,
          truncated: d.truncated,
        };
      }
      const report = scrubReport(slot.report, secrets);
      if (!report.filesChanged.length && changedFiles.length) {
        report.filesChanged = changedFiles;
      }
      candidates[label] = {
        label: `Candidate ${label}`,
        status: slot.status,
        ...(cand?.worktree ? {
          worktreeRoot: cand.worktree.worktreeRoot,
          worktreePath: cand.worktree.workerCwd,
          branchName: cand.worktree.branchName,
        } : {}),
        report,
        ...(slot.status === 'failed' && slot.error ? { error: scrubBlindText(slot.error, secrets) } : {}),
        ...(diff ? { diff } : {}),
      };
    }

    return {
      arenaId: arena.arenaId,
      title: arena.title,
      mode: arena.mode,
      baseCommit: arena.baseCommit,
      blinded: !arena.revealed,
      candidates,
      ...(arena.verdict ? { verdict: arena.verdict } : {}),
      ...(arena.revealed ? { reveal: buildReveal(arena) } : {}),
    };
  }

  verdict({ arenaId, outcome, rationale, strengthsA = '', strengthsB = '', combinationPlan = '' }) {
    const arena = this.#load(arenaId);
    if (!arena.sealed) {
      throw new Error('Open the blind packet (arena_packet) and inspect Candidate A and Candidate B before recording a verdict.');
    }
    if (arena.verdict) {
      throw new Error('Verdict has already been recorded for this arena.');
    }
    if (!OUTCOMES.includes(outcome)) {
      throw new Error(`outcome must be one of ${OUTCOMES.join(', ')}.`);
    }
    const cleanRationale = textValue(rationale, 8000);
    if (!cleanRationale) throw new Error('rationale is required.');

    arena.verdict = {
      outcome,
      rationale: cleanRationale,
      strengthsA: textValue(strengthsA, 4000),
      strengthsB: textValue(strengthsB, 4000),
      combinationPlan: textValue(combinationPlan, 4000),
      decidedAt: now(),
    };
    arena.revealed = true;
    arena.revealedAt = now();
    if (!['cleaned', 'cancelled'].includes(arena.status)) {
      arena.status = arena.landed ? 'landed' : 'decided';
    }
    this.#save(arena);
    if (arena.hostConversationId) this.store.clearArenaActive(arena.hostConversationId, arenaId);

    const reveal = buildReveal(arena);
    const providers = resolveOutcomeProviders(arena, outcome);
    return {
      arenaId,
      status: arena.status,
      verdict: arena.verdict,
      reveal,
      ...providers,
    };
  }

  async land({ arenaId, candidate, strategy = 'squash' }) {
    if (!['A', 'B'].includes(candidate)) throw new Error('candidate must be A or B.');
    if (!['squash', 'merge', 'cherry-pick'].includes(strategy)) throw new Error('strategy must be squash, merge, or cherry-pick.');
    const arena = this.#load(arenaId);
    if (arena.mode !== 'worktree') throw new Error('Read-only arena has no worktrees to land.');
    if (!arena.sealed) throw new Error('Open the blind packet (arena_packet) before landing a candidate.');
    if (['cleaned', 'cancelled'].includes(arena.status)) throw new Error(`Arena is already ${arena.status}.`);
    const cand = arena.candidates?.[candidate];
    if (!cand?.worktree) throw new Error(`Candidate ${candidate} has no worktree available.`);
    if (!cand.hasChanges) {
      return {
        arenaId, candidate, merged: false, strategy, statText: '',
        note: `Candidate ${candidate} made no file changes.`, blinded: !arena.revealed,
      };
    }

    if ([...this.c.worktreeOperations.values()].includes(arena.repoRoot)) {
      throw new Error('Another worktree operation is in progress in this repository.');
    }
    const opKey = cand.worktree.worktreeRoot;
    this.c.worktreeOperations.set(opKey, arena.repoRoot);
    try {
      const shortId = arenaId.slice(0, 8);
      const result = await mergeWorktree({
        ...cand.worktree,
        workerName: `candidate-${candidate.toLowerCase()}`,
        strategy,
        authorName: 'Arena Candidate',
        authorEmail: 'candidate@local',
        commitMessage: `arena(${shortId}): candidate ${candidate}`,
        mergeMessage: `Merge arena candidate ${candidate}`,
      });
      const latest = this.#load(arenaId);
      latest.landed = { candidate, strategy, statText: result.statText, landedAt: now() };
      if (latest.revealed && !['cleaned', 'cancelled'].includes(latest.status)) latest.status = 'landed';
      this.#save(latest);
      return {
        arenaId,
        candidate,
        ...result,
        blinded: !latest.revealed,
      };
    } finally {
      this.c.worktreeOperations.delete(opKey);
    }
  }

  async cleanup({ arenaId, cancel = false }) {
    const arena = this.#load(arenaId);
    const run = this.runs.get(arenaId);
    if (run) {
      if (!cancel) throw new Error('Codex contestant is still running. Wait for completion or pass cancel: true.');
      run.cancelled = true;
      if (run.threadId && run.turnId && this.c.client) {
        await this.c.client.turnInterrupt({ threadId: run.threadId, turnId: run.turnId }).catch(() => {});
      }
      this.#finishCodex(run, 'cancelled');
    }

    const latest = this.#load(arenaId);
    if (cancel && !isTerminal(latest.native.status)) {
      latest.native.status = 'cancelled';
    }
    const removedBranches = [];
    const targets = [
      latest.codex.worktree,
      latest.native.claimedWorktree,
      latest.candidates?.A?.worktree,
      latest.candidates?.B?.worktree,
    ].filter(Boolean);

    for (const wt of targets) {
      const res = await cleanupWorktree({ ...wt, deleteBranch: true, bestEffort: true }).catch(() => null);
      if (res?.branchDeleted) removedBranches.push(wt.branchName);
    }

    fs.rmSync(this.store.arenaPath(arenaId, 'raw'), { recursive: true, force: true });
    fs.rmSync(this.store.arenaPath(arenaId, 'candidates'), { recursive: true, force: true });
    latest.codex.worktree = null;
    latest.native.claimedWorktree = null;
    if (latest.candidates?.A) latest.candidates.A.worktree = null;
    if (latest.candidates?.B) latest.candidates.B.worktree = null;
    latest.status = cancel ? 'cancelled' : 'cleaned';
    latest.cleanedAt = now();
    this.#save(latest);
    if (latest.hostConversationId) this.store.clearArenaActive(latest.hostConversationId, arenaId);
    this.#signal(arenaId);

    return {
      arenaId,
      cleaned: true,
      status: latest.status,
      removedBranches,
      ...(latest.revealed ? { reveal: buildReveal(latest) } : {}),
    };
  }
}
