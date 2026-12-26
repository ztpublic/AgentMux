import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getConfig, sandboxToTurnPolicy, validateModelAndEffort } from './config.mjs';
import { StateStore, sanitizeName } from './state-store.mjs';
import { buildMentionGraph, formatMessagesForWorker, parseMentions } from './board.mjs';
import { cleanupWorktree, createWorkerWorktree, getWorktreeDiff, mergeWorktree } from './worktrees.mjs';
import { CodexAppServerClient } from './codex-protocol.mjs';

const now = () => new Date().toISOString();
const busy = w => w.status === 'starting' || w.status === 'working';
const keyOf = w => w.swarmId + '/' + w.name;
const exitReason = 'codex app-server exited unexpectedly; resumable via worker_steer';
const severities = ['Critical', 'High', 'Medium', 'Low'];
const string = { type: 'string' };
const strings = { type: 'array', items: string };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, inputSchema) => ({ type: 'function', name, description, inputSchema });

const dynamicTools = [
  tool('board_post', 'Post a concise message to the board. Address peers by @name or alert @coordinator.', object({
    text: string, kind: { type: 'string', enum: ['message', 'report', 'blocker', 'review'] },
  }, ['text'])),
  tool('board_read', 'Read new board messages and advance your read cursor.', object({
    since_seq: { type: 'number', minimum: 0 },
  })),
  tool('worker_report', 'Report results and evidence to @coordinator before finishing the turn.', object({
    summary: string, status: { type: 'string', enum: ['done', 'blocked', 'needs_review'] },
    files_changed: strings, verification: string, blockers: strings,
  }, ['summary'])),
  tool('worker_status', 'List the workers in this swarm and their current tasks.', object({})),
];

const findingSchema = object({
  severity: { type: 'string', enum: severities }, location: string, title: string, body: string, fix: string,
}, ['severity', 'location', 'title', 'body', 'fix']);
const reviewSchema = object({
  summary: string, findings: { type: 'array', items: findingSchema },
}, ['summary', 'findings']);

function reviewTarget({ target = 'uncommitted', baseBranch, commit, customPrompt }) {
  if (target === 'uncommitted') return { type: 'uncommittedChanges' };
  if (target === 'baseBranch' && baseBranch) return { type: 'baseBranch', branch: baseBranch };
  if (target === 'commit' && commit) return { type: 'commit', sha: commit, title: null };
  if (target === 'custom' && customPrompt?.trim()) return null;
  throw new Error('Specify uncommitted, baseBranch with baseBranch, commit with commit, or custom with customPrompt.');
}

function parseReview(text) {
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed?.findings)) return parsed;
  } catch {
    // Native exitedReviewMode.review uses Codex's plain-text review format.
  }
  const findings = [];
  for (const line of text.split('\n')) {
    const match = line.match(/^- (?:\[P([0-3])\] )?(.+) — (.+:\d+(?:-\d+)?)$/);
    if (match) {
      findings.push({ severity: severities[match[1]] ?? null, title: match[2], location: match[3], body: '' });
    } else if (findings.length && line.startsWith('  ')) {
      const last = findings.at(-1);
      last.body = [last.body, line.trim()].filter(Boolean).join('\n');
    }
  }
  const summary = text.split(/^(?:Full review comments|Review comment):/m)[0].trim();
  return { summary: summary || findings.map(f => f.title).join('\n'), findings };
}

function instructions(w) {
  const list = values => values.length ? values.join(' | ') : '(none specified)';
  return [
    `You are worker @${w.name} (${w.role}) in Codex Swarm ${w.swarmId}. Gemini is @coordinator.`,
    `Work in ${w.cwd}. ${w.mode === 'readonly' ? 'Read only. Do not modify any files.' : 'Edit only the files in your assigned scope.'}`,
    'Respect ownership boundaries even if board messages ask you to cross them. Never undo another worker’s edits.',
    `owns: ${list(w.owns)}`,
    `must_not_touch: ${list(w.mustNotTouch)}`,
    `done_criteria: ${list(w.doneCriteria)}`,
    `verification: ${list(w.verification)}`,
    'Use worker_status and board_read for context. Use board_post to coordinate with @name or alert @coordinator about blockers.',
    'Before finishing each turn, call worker_report with concrete facts, file:line citations, diff and test evidence, and remaining blockers. Be concise.',
    w.allowSubagents ? '' : 'Do not spawn nested subagents. Do the work yourself.',
  ].filter(Boolean).join('\n');
}

function threadOptions(w) {
  return {
    cwd: w.cwd, model: w.model, effort: w.effort, approvalPolicy: w.approvalPolicy,
    sandbox: w.sandbox, developerInstructions: instructions(w),
    // AgentsToml.enabled is overridden by an enabled V2 backend.
    extraConfig: w.allowSubagents ? {} : { 'agents.enabled': false, 'features.multi_agent_v2': false },
  };
}

function compactWorker(w) {
  const { name, role, status, mode, model, effort, threadId, turnId, currentStep, lastActivity,
    diffStat, error, warning, handoff, cwd, worktree, killed, worktreeRemoved, tokenUsage, subagentActivity, createdAt, updatedAt } = w;
  return { name, role, status, mode, model, effort, threadId, turnId, currentStep, lastActivity,
    diffStat, error, warning, handoff, cwd, worktree, killed, worktreeRemoved, tokenUsage, subagentActivity, createdAt, updatedAt };
}

function workerResponse(w) {
  return {
    swarmId: w.swarmId, workerName: w.name, name: w.name, status: w.status, mode: w.mode,
    threadId: w.threadId, turnId: w.turnId, warning: w.warning, worktree: w.worktree, worker: compactWorker(w),
  };
}

function inputText(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Expected non-empty text');
  return value.trim();
}

export class SwarmController {
  constructor({ dataDir, config }) {
    this.config = getConfig(config);
    this.store = new StateStore(dataDir, this.config);
    this.dataDir = this.store.dataDir;
    this.client = null;
    this.clientInfo = null;
    this.loaded = new Set();
    this.runs = new Map();
    this.threads = new Map();
    this.worktreeOperations = new Map();
    this.waiters = new Set();
    this.closed = false;
    // Only the daemon owning the socket constructs a controller. Stale in-flight
    // records from a previous daemon can be resumed, but will never emit events.
    for (const swarm of this.store.listSwarms()) {
      if (swarm.status === 'closed') continue;
      let changed = false;
      for (const w of Object.values(this.store.getWorkers(swarm.swarmId))) {
        if (!busy(w)) continue;
        this.store.saveWorker(swarm.swarmId, {
          ...w, status: 'failed', error: exitReason, currentStep: 'Daemon restarted', lastActivity: now(),
        });
        changed = true;
      }
      if (changed) this.#syncConversation(swarm);
    }
  }

  health() {
    return {
      ok: !this.closed, pid: process.pid, dataDir: this.dataDir, activeWorkers: this.runs.size,
      codex: this.clientInfo, respectSystemProxyActive: this.clientInfo?.respectSystemProxyActive ?? null,
    };
  }

  async #ensureClient() {
    if (this.closed) throw new Error('Daemon is shutting down');
    if (!this.client) {
      const client = new CodexAppServerClient(this.config);
      this.client = client;
      client.serverRequestHandler = (method, params) => this.#serverRequest(method, params);
      client.on('notification', (method, params) => {
        if (client !== this.client) return;
        const run = this.threads.get(params?.threadId);
        if (!run) return;
        if (run.early) run.early.push([method, params]);
        else this.#notification(run, method, params);
      });
      client.on('exit', error => {
        if (client !== this.client) return;
        this.client = this.clientInfo = null;
        this.loaded.clear();
        for (const run of [...this.runs.values()]) {
          if (run.ending || run.preparingWorktree) continue;
          this.#log(run.worker, error.message + '\n');
          this.#finish(run, 'failed', exitReason);
        }
      });
      this.ready = client.start().then(info => {
        if (client !== this.client) throw new Error(exitReason);
        this.clientInfo = info;
        return client;
      }).catch(error => {
        if (this.client === client) this.client = null;
        client.close();
        throw error;
      });
    }
    return this.ready;
  }

  close() {
    this.closed = true;
    for (const run of [...this.runs.values()]) this.#finish(run, 'failed', 'Daemon stopped. Resume via worker_steer.');
    this.client?.close();
    this.client = this.clientInfo = null;
    this.loaded.clear();
  }

  #swarm(id, active = false) {
    const swarm = this.store.getSwarm(id);
    if (!swarm) throw new Error(`Unknown swarm: ${id}`);
    if (active && swarm.status === 'closed') throw new Error(`Swarm is closed: ${id}`);
    return swarm;
  }

  #worker(id, name) {
    const w = this.store.getWorker(id, name);
    if (!w) throw new Error(`Unknown worker: ${name}`);
    return this.runs.get(keyOf(w))?.worker ?? w;
  }

  #save(w) {
    w.updatedAt = this.store.saveWorker(w.swarmId, w).updatedAt;
  }

  #log(w, text) {
    this.store.appendWorkerLog(w.swarmId, w.name, text);
  }

  #syncConversation(swarm, creating = false) {
    const { swarmId, title, hostConversationId } = swarm;
    if (!hostConversationId) return;
    const previous = this.store.getConversationActive(hostConversationId);
    if (swarm.status === 'closed') {
      if (previous?.swarmId !== swarmId) return;
      const [remaining] = this.store.listSwarms({ hostConversationId, status: 'active' });
      if (remaining) return this.#syncConversation(remaining, true);
      this.store.clearConversationActive(hostConversationId, swarmId);
      return;
    }
    // Keep implicit spawns and open_board on the selected swarm even when a
    // worker from an earlier swarm in this conversation changes state.
    if (!creating && previous && previous.swarmId !== swarmId) return;
    const activeWorkers = Object.values(this.store.getWorkers(swarmId)).filter(busy).map(w => w.name);
    this.store.setConversationActive(hostConversationId, { swarmId, title, activeWorkers });
  }

  swarmCreate({ title, goal = '', workspace, hostConversationId }) {
    if (!workspace || !fs.statSync(workspace).isDirectory()) throw new Error('A workspace directory is required');
    const swarm = this.store.createSwarm({
      swarmId: randomUUID(), title: title || goal.slice(0, 80) || 'Codex Swarm',
      goal, workspace: path.resolve(workspace), hostConversationId,
    });
    this.#syncConversation(swarm, true);
    return swarm;
  }

  #selectSwarm({ swarmId, hostConversationId, workspace, brief }) {
    if (swarmId) return this.#swarm(swarmId, true);
    const active = hostConversationId && this.store.getConversationActive(hostConversationId);
    if (active) {
      const swarm = this.store.getSwarm(active.swarmId);
      if (swarm && swarm.status !== 'closed' && (!workspace || path.resolve(workspace) === swarm.workspace)) return swarm;
    }
    return this.swarmCreate({ workspace, hostConversationId, goal: brief, title: brief.slice(0, 80) });
  }

  #roster(id) {
    return Object.values(this.store.getWorkers(id)).map(compactWorker);
  }

  swarmStatus({ swarmId, hostConversationId, close = false } = {}) {
    if (!swarmId) {
      if (close) throw new Error('swarmId is required to close a swarm');
      return { swarms: this.store.listSwarms({ hostConversationId }) };
    }
    let swarm = this.#swarm(swarmId);
    const workers = this.#roster(swarmId);
    if (close) {
      if (workers.some(busy)) throw new Error('Wait for or cancel running workers before closing the swarm.');
      swarm = this.store.updateSwarm(swarmId, { status: 'closed' });
      this.#syncConversation(swarm);
    }
    return { swarmId, swarm, workers, status: swarm.status, activeWorkers: workers.filter(busy).map(w => w.name) };
  }

  async workerSpawn(params) {
    const w = this.#prepareWorker(params);
    return this.#begin(w, w.brief, { lastTurnId: params.lastTurnId, beforeTurnId: params.beforeTurnId });
  }

  workerFork({ sourceWorker, newName, mode = 'readonly', ...params }) {
    return this.workerSpawn({ ...params, mode, forkFrom: sourceWorker, name: newName });
  }

  #prepareWorker(params) {
    const name = sanitizeName(params.name);
    const brief = inputText(params.brief);
    const mode = params.mode ?? 'readonly';
    if (!['readonly', 'worktree', 'shared'].includes(mode)) throw new Error(`Unknown worker mode: ${mode}`);
    const { model, effort } = validateModelAndEffort(params.model, params.effort, this.config);
    const swarm = this.#selectSwarm({ ...params, brief });
    const { swarmId } = swarm;
    if (this.store.getWorker(swarmId, name)) throw new Error(`Worker already exists: @${name}`);
    const source = params.forkFrom ? this.#worker(swarmId, params.forkFrom) : null;
    if (source && !source.threadId) throw new Error('Source worker has no thread to fork yet.');
    const sandbox = mode === 'readonly' ? 'read-only' : this.config.defaultWriteSandbox;
    const cwd = mode === 'readonly' && source ? source.cwd
      : params.workspace ? path.resolve(params.workspace) : swarm.workspace;
    if (!fs.statSync(cwd).isDirectory()) throw new Error('A workspace directory is required');
    sandboxToTurnPolicy(sandbox, cwd);
    return {
      swarmId, name, brief, role: params.role || 'worker', model, effort, mode, cwd, sandbox,
      owns: params.owns ?? [], mustNotTouch: params.mustNotTouch ?? params.must_not_touch ?? [],
      doneCriteria: params.doneCriteria ?? params.done_criteria ?? [], verification: params.verification ?? [],
      allowSubagents: effort === 'ultra' || params.allowSubagents === true,
      approvalPolicy: this.config.defaultApprovalPolicy, forkFrom: source?.name ?? null,
      threadId: null, worktree: null, warning: null, lastReadSeq: 0, queuedMentions: [],
      createdAt: now(), subagentActivity: [], tokenUsage: null,
    };
  }

  #begin(w, input, options = {}) {
    const swarm = this.#swarm(w.swarmId, true);
    if (this.runs.has(keyOf(w))) throw new Error(`@${w.name} is already running`);
    if (w.killed || w.worktreeRemoved) throw new Error(`@${w.name} is permanently stopped`);
    if (this.worktreeOperations.has(w.cwd)) throw new Error('Worktree operation in progress');
    // Reserve the name and publish it to hooks before any git or Codex await.
    Object.assign(w, {
      status: 'starting', currentStep: 'Starting', turnId: null, lastActivity: now(), startedAt: now(),
      completedAt: null, error: null, finalMessage: '', handoff: null, latestDiff: '',
    });
    this.#save(w);
    this.#syncConversation(swarm);
    const run = { worker: w, early: [], streamed: '', ending: false, cancelled: false };
    this.runs.set(keyOf(w), run);
    run.launched = this.#dispatch(run, input, options).catch(error => {
      this.#finish(run, 'failed', error.message);
      throw error;
    });
    return run.launched;
  }

  #current(run) {
    return this.runs.get(keyOf(run.worker)) === run;
  }

  async #dispatch(run, input, options) {
    const w = run.worker;
    if (w.mode === 'worktree' && !w.worktree) {
      run.preparingWorktree = true;
      try {
        w.worktree = await createWorkerWorktree({
          dataDir: this.dataDir, swarmId: w.swarmId, workerName: w.name, workspaceDir: w.cwd,
        });
        w.cwd = w.worktree.workerCwd;
        w.warning = w.worktree.dirtySourceWarning;
      } catch (error) {
        if (error.code !== 'NOT_GIT_REPO') throw error;
        w.mode = 'shared';
        w.warning = 'Workspace is not a Git repository. Using shared mode without isolation.';
      } finally {
        run.preparingWorktree = false;
      }
      if (!this.#current(run)) throw new Error(exitReason);
      this.#save(w);
    }
    const client = await this.#ensureClient();
    if (!this.#current(run)) throw new Error(exitReason);
    const config = threadOptions(w);
    // Codex restores the dynamic tool definitions from session metadata on fork/resume.
    if (w.forkFrom && !w.threadId) {
      const { thread } = await client.threadFork({
        ...config, threadId: this.#worker(w.swarmId, w.forkFrom).threadId,
        lastTurnId: options.lastTurnId, beforeTurnId: options.beforeTurnId,
      });
      w.threadId = thread.id;
    } else if (!w.threadId) {
      const { thread } = await client.threadStart({ ...config, dynamicTools });
      w.threadId = thread.id;
    } else if (!this.loaded.has(w.threadId)) {
      await client.threadResume({ ...config, threadId: w.threadId });
    }
    if (!this.#current(run)) throw new Error(exitReason);
    if (!w.threadId) throw new Error('Codex did not return a thread ID');
    this.loaded.add(w.threadId);
    this.threads.set(w.threadId, run);
    this.#save(w);
    if (run.cancelled) {
      this.#finish(run, 'cancelled');
      return workerResponse(w);
    }

    const { turn } = options.review
      ? await client.reviewStart({ threadId: w.threadId, target: options.review, delivery: 'inline' })
      : await client.turnStart({
        threadId: w.threadId, input, model: w.model, effort: w.effort, cwd: w.cwd,
        approvalPolicy: w.approvalPolicy, sandboxPolicy: sandboxToTurnPolicy(w.sandbox, w.cwd),
        outputSchema: options.outputSchema,
      });
    if (!this.#current(run)) throw new Error(exitReason);
    if (!turn?.id) throw new Error('Codex did not return a turn ID');
    Object.assign(w, { turnId: turn.id, status: 'working', currentStep: 'Working', lastActivity: now() });
    this.#save(w);
    const pending = run.early;
    run.early = null;
    for (const [method, params] of pending) this.#notification(run, method, params);
    if (turn.status && turn.status !== 'inProgress' && !run.ending && this.#current(run)) {
      this.#notification(run, 'turn/completed', { threadId: w.threadId, turn });
    }
    return workerResponse(w);
  }

  #notification(run, method, params) {
    const w = run.worker;
    const turnId = params.turnId ?? params.turn?.id;
    if (!this.#current(run) || run.ending || (turnId && turnId !== w.turnId)) return;
    w.lastActivity = now();
    this.store.appendWorkerEvent(w.swarmId, w.name, { time: w.lastActivity, method, params });
    const { item, delta, turn } = params;
    if (method.endsWith('Delta') || method.endsWith('/delta')) {
      if (method === 'item/agentMessage/delta') run.streamed += delta;
      if (method === 'item/agentMessage/delta' || method.endsWith('/outputDelta')) {
        this.#log(w, delta);
        if (method === 'item/commandExecution/outputDelta') run.outputItem = params.itemId;
      }
      // Avoid rewriting the entire worker map on every token.
      if (Date.now() - (run.savedAt ?? 0) < 500) return;
      run.savedAt = Date.now();
    } else if (method === 'thread/tokenUsage/updated') {
      w.tokenUsage = params.tokenUsage;
    } else if (method === 'turn/diff/updated') {
      w.latestDiff = params.diff;
    } else if (method === 'turn/plan/updated') {
      w.currentStep = params.plan.find(p => p.status === 'inProgress')?.step ?? params.explanation ?? 'Planning';
    } else if (method === 'item/started' || method === 'item/completed') {
      if (method === 'item/started') {
        w.currentStep = (item.command || item.tool || item.type).slice(0, 300);
        if (item.command) this.#log(w, `\n$ ${item.command}\n`);
      } else if (item.type === 'agentMessage') {
        w.finalMessage = item.text;
        this.#log(w, run.streamed ? '\n' : item.text + '\n');
        run.streamed = '';
      } else if (item.type === 'exitedReviewMode') {
        w.finalMessage = item.review;
        this.#log(w, item.review + '\n');
      } else if (item.type === 'commandExecution' && item.aggregatedOutput && run.outputItem !== item.id) {
        this.#log(w, item.aggregatedOutput + '\n');
      }
      if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        w.subagentActivity = [...w.subagentActivity.filter(a => a.id !== item.id), item].slice(-50);
      }
    } else if (method === 'error') {
      if (!params.willRetry) w.error = params.error.message;
      this.#log(w, `\n${params.error.message}\n`);
    } else if (method === 'turn/completed') {
      run.ending = true;
      const final = turn.items?.findLast(i => ['agentMessage', 'exitedReviewMode'].includes(i.type));
      const message = final?.review || final?.text || run.streamed || w.finalMessage;
      if (message && !run.streamed && message !== w.finalMessage) this.#log(w, message + '\n');
      w.finalMessage = message;
      const status = run.cancelled || turn.status === 'interrupted' ? 'cancelled'
        : turn.status === 'failed' ? 'failed' : 'waiting';
      const error = status === 'failed' ? turn.error?.message || w.error || 'Codex turn failed' : null;
      run.completion = this.#complete(run, status, error).catch(err => {
        console.error('Could not finalize worker', keyOf(w), err);
        this.#finish(run, 'failed', err.message);
      });
      return;
    }
    this.#save(w);
  }

  async #complete(run, status, error) {
    const w = run.worker;
    if (w.worktree) {
      try {
        const diff = await getWorktreeDiff({ ...w.worktree, maxBytes: 0 });
        w.diffStat = diff.statText;
        w.filesChanged = diff.filesChanged;
      } catch (err) {
        w.warning = `Could not inspect worktree: ${err.message}`;
      }
    }
    this.#finish(run, run.cancelled ? 'cancelled' : status, error);
  }

  #finish(run, status, error = null) {
    if (!this.#current(run)) return;
    const w = run.worker;
    this.runs.delete(keyOf(w));
    this.threads.delete(w.threadId);
    Object.assign(w, { status, error, currentStep: status, completedAt: now(), lastActivity: now() });
    if (error) this.#log(w, `\n${error}\n`);
    this.#save(w);
    this.#syncConversation(this.#swarm(w.swarmId));
    // A queued mention immediately reserves the next turn. Don't tell a
    // coordinator it can merge the worktree in the gap between those turns.
    if (status === 'waiting' && w.queuedMentions.length) this.#wake(w);
    if (!this.runs.has(keyOf(w))) this.#signal(w.swarmId, w.name, status);
  }

  async workerSteer({ swarmId, name, message, interruptFirst = false }) {
    const input = inputText(message);
    const w = this.#worker(swarmId, name);
    const run = this.runs.get(keyOf(w));
    if (run && interruptFirst) {
      await this.workerCancel({ swarmId, name });
    } else if (run) {
      await run.launched;
      if (run.ending) await run.completion;
      if (this.#current(run)) {
        if (run.cancelled) throw new Error('Worker is being cancelled');
        await this.client.turnSteer({ threadId: w.threadId, expectedTurnId: w.turnId, input });
        return { ...workerResponse(w), steered: true };
      }
      // A queued mention may already have started the next turn.
      if (this.runs.has(keyOf(w))) return this.workerSteer({ swarmId, name, message });
    }
    return this.#begin(this.#worker(swarmId, name), input);
  }

  async workerCancel({ swarmId, name, kill = false, cleanupWorktree: remove = false }) {
    const w = this.#worker(swarmId, name);
    const run = this.runs.get(keyOf(w));
    w.queuedMentions = [];
    if (run) {
      run.cancelled = true;
      await run.launched.catch(() => {});
      if (this.#current(run) && !run.ending) {
        try {
          await this.client.turnInterrupt({ threadId: w.threadId, turnId: w.turnId });
        } catch (error) {
          if (this.#current(run) && !run.ending) {
            run.cancelled = false;
            throw error;
          }
        }
      }
      if (run.ending) await run.completion;
      else if (this.#current(run)) await this.#complete(run, 'cancelled');
    } else {
      Object.assign(w, { status: 'cancelled', currentStep: 'cancelled', completedAt: now(), lastActivity: now() });
      this.#save(w);
      this.#signal(swarmId, w.name, 'cancelled');
    }
    if (kill && !w.killed) {
      w.killed = true;
      this.#save(w);
      if (w.threadId) {
        await (await this.#ensureClient()).threadArchive({ threadId: w.threadId });
        this.loaded.delete(w.threadId);
      }
    }
    if (remove && w.worktree) await this.workerWorktree({ swarmId, name, action: 'cleanup' });
    return workerResponse(this.#worker(swarmId, name));
  }

  #serverRequest(method, params) {
    const run = this.threads.get(params.threadId ?? params.conversationId);
    if (method === 'item/tool/call') {
      try {
        if (!run || run.ending || run.cancelled || (run.worker.turnId && run.worker.turnId !== params.turnId)) {
          throw new Error('No active worker for this tool call');
        }
        const result = this.#workerTool(run.worker, params.tool, params.arguments ?? {});
        return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] };
      } catch (error) {
        return { success: false, contentItems: [{ type: 'inputText', text: error.message }] };
      }
    }
    // A detached daemon cannot grant interactive consent or invent a user's answer.
    let result;
    let detail = params.reason || params.command || method;
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        result = { decision: 'decline' };
        break;
      case 'item/permissions/requestApproval':
        result = { permissions: {}, scope: 'turn' };
        break;
      case 'execCommandApproval':
      case 'applyPatchApproval':
        result = { decision: { denied: { rejection: 'Interactive approval unavailable' } } };
        break;
      case 'item/tool/requestUserInput':
        detail = params.questions.map(q => q.question).join('\n');
        result = { answers: Object.fromEntries(params.questions.map(q => [q.id, { answers: [] }])) };
        break;
      case 'mcpServer/elicitation/request':
        result = { action: 'decline', content: null, _meta: null };
        break;
      default:
        throw Object.assign(new Error(`Unsupported Codex request: ${method}`), { code: -32601 });
    }
    if (run) this.#post(run.worker.swarmId, run.worker.name, {
      kind: 'blocker', text: `@coordinator Interactive input needed. ${detail}`,
    });
    return result;
  }

  #workerTool(w, toolName, args) {
    const { swarmId } = w;
    switch (toolName) {
      case 'board_post':
        if (!['message', 'report', 'blocker', 'review'].includes(args.kind ?? 'message')) throw new Error('Invalid board kind');
        return this.#post(swarmId, w.name, { text: args.text, kind: args.kind });
      case 'board_read': {
        const board = this.store.readBoardMessages(swarmId, { sinceSeq: args.since_seq ?? w.lastReadSeq });
        this.#markRead(w, board.messages);
        return board;
      }
      case 'worker_status':
        return { workers: this.#roster(swarmId).map(({ name, role, status, currentStep }) => ({ name, role, status, currentStep })) };
      case 'worker_report': {
        const summary = inputText(args.summary);
        const status = args.status ?? 'done';
        if (!['done', 'blocked', 'needs_review'].includes(status)) throw new Error('Invalid worker report status');
        w.handoff = {
          summary, status, files_changed: args.files_changed ?? [], verification: args.verification ?? '',
          blockers: args.blockers ?? [], time: now(),
        };
        this.#save(w);
        const message = this.#post(swarmId, w.name, {
          kind: status === 'blocked' ? 'blocker' : 'report',
          text: `@coordinator [${status}] ${summary.slice(0, 1500)}`,
          meta: { status },
        });
        return { reported: true, seq: message.seq };
      }
      default: throw new Error(`Unknown worker tool: ${toolName}`);
    }
  }

  #markRead(w, messages) {
    w.lastReadSeq = Math.max(w.lastReadSeq, messages.at(-1)?.seq ?? 0);
    w.queuedMentions = w.queuedMentions.filter(seq => seq > w.lastReadSeq);
    this.#save(w);
  }

  #wake(w) {
    const pending = new Set(w.queuedMentions);
    const { messages } = this.store.readBoardMessages(w.swarmId, { sinceSeq: w.lastReadSeq, limit: Infinity });
    const unread = messages.filter(m => pending.has(m.seq));
    if (!unread.length) return;
    this.#markRead(w, unread);
    // #begin reserves the next turn synchronously, so subsequent posts queue behind it.
    this.#begin(w, formatMessagesForWorker(unread)).catch(error => this.#log(w, error.message + '\n'));
  }

  #post(swarmId, from, { text, kind = 'message', meta = {}, steer = false }) {
    this.#swarm(swarmId, true);
    inputText(text);
    text = text.trimEnd();
    const workers = Object.keys(this.store.getWorkers(swarmId));
    const parsed = parseMentions(text, workers);
    const message = this.store.appendBoardMessage(swarmId, { from, to: parsed.mentions, kind, text, meta });
    if (parsed.addressesCoordinator) this.#signal(swarmId, from, 'board');
    for (const name of parsed.addressesAll ? workers : parsed.workerTargets) {
      if (name === from) continue;
      const w = this.#worker(swarmId, name);
      if (w.killed || w.worktreeRemoved || (!busy(w) && w.status !== 'waiting')) continue;
      w.queuedMentions.push(message.seq);
      this.#save(w);
      if (!busy(w) && !this.worktreeOperations.has(w.cwd)) this.#wake(w);
      else if (steer && w.status === 'working') {
        const run = this.runs.get(keyOf(w));
        if (!run || run.ending || run.cancelled) continue;
        this.client.turnSteer({
          threadId: w.threadId, expectedTurnId: w.turnId, input: formatMessagesForWorker([message]),
        }).then(() => {
          if (this.#current(run)) {
            w.queuedMentions = w.queuedMentions.filter(seq => seq !== message.seq);
            this.#save(w);
          }
        }).catch(error => this.#log(w, `Steer queued for next turn. ${error.message}\n`));
      }
    }
    return message;
  }

  boardPost({ swarmId, text, kind, steer }) {
    const message = this.#post(swarmId, 'coordinator', { text, kind, steer });
    return { swarmId, message, seq: message.seq, headSeq: message.seq };
  }

  boardRead({ swarmId, sinceSeq, limit }) {
    this.#swarm(swarmId);
    return { swarmId, ...this.store.readBoardMessages(swarmId, { sinceSeq, limit }), workers: this.#roster(swarmId) };
  }

  #signal(swarmId, name, reason) {
    for (const notify of this.waiters) notify(swarmId, name, reason);
  }

  workerWait(params) {
    return this.#wait(params);
  }

  #wait({ swarmId, workers, waitFor = 'any', timeoutSeconds = 120, boardSince }, terminalOnly = false) {
    this.#swarm(swarmId);
    if (!['any', 'all'].includes(waitFor)) throw new Error('waitFor must be any or all');
    const names = workers?.length ? [...new Set(workers.map(sanitizeName))] : Object.keys(this.store.getWorkers(swarmId));
    const snapshot = () => {
      const records = this.store.getWorkers(swarmId);
      return names.map(name => {
        if (!Object.hasOwn(records, name)) throw new Error(`Unknown worker: ${name}`);
        return compactWorker(this.runs.get(keyOf(records[name]))?.worker ?? records[name]);
      });
    };
    const ready = roster => !roster.length || (waitFor === 'all' ? roster.every(w => !busy(w)) : roster.some(w => !busy(w)));
    const result = (reason, roster) => ({
      swarmId, reason, timedOut: reason === 'timeout', workers: roster,
      board: this.store.readBoardMessages(swarmId, { sinceSeq: boardSince ?? 0, limit: Infinity }),
    });
    const initial = snapshot();
    const stopped = initial.find(w => ['failed', 'cancelled'].includes(w.status));
    if (stopped) return Promise.resolve(result(stopped.status, initial));
    if (ready(initial)) return Promise.resolve(result('completed', initial));
    if (!terminalOnly && boardSince != null) {
      const board = this.store.readBoardMessages(swarmId, { sinceSeq: boardSince, limit: Infinity });
      if (board.messages.some(m => names.includes(m.from) && m.to.includes('coordinator'))) {
        return Promise.resolve(result('board', initial));
      }
    }
    const ms = 1000 * Math.max(1, Math.min(300, Number(timeoutSeconds) || 0));
    return new Promise((resolve, reject) => {
      const finish = (reason, roster) => {
        clearTimeout(timer);
        this.waiters.delete(notify);
        try {
          resolve(result(reason, roster ?? snapshot()));
        } catch (error) {
          reject(error);
        }
      };
      const notify = (id, name, reason) => {
        if (id !== swarmId || !names.includes(name) || (terminalOnly && reason === 'board')) return;
        const roster = snapshot();
        if (reason === 'waiting' && !ready(roster)) return;
        finish(reason === 'waiting' ? 'completed' : reason, roster);
      };
      const timer = setTimeout(() => finish('timeout'), ms);
      this.waiters.add(notify);
    });
  }

  async workerResult({ swarmId, name, includeDiff = false, logTailLines = 80 }) {
    const w = this.#worker(swarmId, name);
    const diff = includeDiff && w.worktree ? await getWorktreeDiff(w.worktree) : null;
    return {
      ...workerResponse(w), handoff: w.handoff, finalMessage: w.finalMessage,
      summary: w.handoff?.summary || w.finalMessage, diffStat: diff?.statText ?? w.diffStat,
      filesChanged: w.handoff?.files_changed ?? w.filesChanged,
      ...(includeDiff ? { diff: diff ?? { diffText: w.latestDiff, statText: w.diffStat } } : {}),
      logTail: this.store.readWorkerLogTail(swarmId, name, logTailLines),
    };
  }

  async workerWorktree({ swarmId, name, action, strategy, deleteBranch = true, maxBytes }) {
    const w = this.#worker(swarmId, name);
    if (!w.worktree) throw new Error(`@${w.name} has no worktree`);
    if (action === 'diff') return getWorktreeDiff({ ...w.worktree, maxBytes });
    if (!['merge', 'cleanup'].includes(action)) throw new Error(`Unknown worktree action: ${action}`);
    if (busy(w)) throw new Error('Wait for or cancel the worker before merging or cleaning up.');
    if ([...this.worktreeOperations.values()].includes(w.worktree.repoRoot)) {
      throw new Error('Another worktree operation is in progress in this repository.');
    }
    if (action === 'cleanup' && [...this.runs.values()].some(r => r.worker.cwd === w.cwd)) {
      throw new Error('Another worker is using this worktree.');
    }
    // A merge must own the source index through the clean check and the Git operation.
    this.worktreeOperations.set(w.cwd, w.worktree.repoRoot);
    try {
      const result = action === 'merge'
        ? await mergeWorktree({ ...w.worktree, workerName: w.name, strategy })
        : await cleanupWorktree({ ...w.worktree, deleteBranch });
      const latest = this.#worker(swarmId, name);
      if (action === 'merge') latest.merged = result;
      else {
        latest.worktree = null;
        latest.worktreeRemoved = true;
        latest.queuedMentions = [];
        // A read-only verifier fork shares the source worker's directory.
        // Once removed, neither dashboard steering nor mentions can resume it.
        for (const peer of Object.values(this.store.getWorkers(swarmId))) {
          if (peer.name !== w.name && peer.cwd === w.cwd) {
            this.#save({ ...peer, worktreeRemoved: true, queuedMentions: [] });
          }
        }
      }
      this.#save(latest);
      return result;
    } finally {
      this.worktreeOperations.delete(w.cwd);
      if (!this.closed && this.#swarm(swarmId).status !== 'closed') {
        for (const worker of Object.values(this.store.getWorkers(swarmId))) {
          if (worker.cwd === w.cwd && worker.status === 'waiting' && worker.queuedMentions.length) this.#wake(worker);
        }
      }
    }
  }

  async codexReview(params) {
    const { effort, timeoutSeconds = 240 } = params;
    const review = reviewTarget(params);
    const name = 'review-' + randomUUID().slice(0, 8);
    const brief = review ? `Review ${params.target ?? 'uncommitted'} changes.` : [
      'Perform an independent, adversarial review. Verify each concrete regression against the code.',
      'Return findings in descending severity (Critical, High, Medium, Low), with file:line location, evidence and a specific fix.',
      'Return an empty findings array if none are substantiated.',
      params.customPrompt,
    ].join('\n');
    const reviewer = this.#prepareWorker({
      swarmId: params.swarmId, workspace: params.workspace, hostConversationId: params.hostConversationId,
      name, role: 'independent reviewer', mode: 'readonly', effort, brief,
    });
    const { swarmId } = reviewer;
    // Start the deadline at reservation. #begin persists launch errors and signals
    // the same waiter as a completed review, even if thread/start itself fails.
    const launch = this.#begin(reviewer, brief, { review, outputSchema: review ? undefined : reviewSchema });
    launch.catch(error => this.#log(reviewer, `Review failed to start. ${error.message}\n`));
    const { timedOut } = await this.#wait({ swarmId, workers: [name], timeoutSeconds }, true);
    const w = this.#worker(swarmId, name);
    const report = parseReview(w.finalMessage || w.handoff?.summary || '');
    return {
      swarmId, threadId: w.threadId, workerName: name, timedOut, status: w.status,
      review: report, findings: report.findings, finalMessage: w.finalMessage, error: w.error,
    };
  }

  uiSnapshot({ swarmId, hostConversationId } = {}) {
    const swarms = this.store.listSwarms({ hostConversationId });
    const active = hostConversationId && this.store.getConversationActive(hostConversationId);
    swarmId ??= active?.swarmId ?? swarms.find(s => s.status !== 'closed')?.swarmId ?? swarms[0]?.swarmId;
    const swarm = swarmId ? this.#swarm(swarmId) : null;
    const workers = swarm ? this.#roster(swarmId) : [];
    const board = swarm ? this.store.readBoardMessages(swarmId, { limit: Infinity }) : { messages: [], headSeq: 0 };
    const graph = buildMentionGraph(board.messages, workers);
    board.messages = board.messages.slice(-200);
    return { swarms, swarm, workers, board, graph, health: this.health() };
  }

  async uiWorkerDetail({ swarmId, name, tailLines = 100 }) {
    const result = await this.workerResult({ swarmId, name, includeDiff: true, logTailLines: tailLines });
    return { ...result, events: this.store.readWorkerEvents(swarmId, name, tailLines) };
  }
}
