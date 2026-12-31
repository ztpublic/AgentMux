import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DesktopRunner } from './desktop-runner.mjs';
import { dispatchPolicy } from './dispatch-policy.mjs';
import { questionId, SessionQuestions } from './session-questions.mjs';
import { atomicWrite } from './config.mjs';
import { checkId, observe, readResult, readTaskSummary, recoverCardMetadata, recoverQuestion, scan, taskSummary, withSessionTitles } from './desktop-sessions.mjs';

const run = promisify(execFile);
const desktopKey = (threadId, turnId) => threadId + '/' + turnId;
const heartbeat = store => path.join(store.dataDir, 'sidecar.heartbeat');

export function sidecarReady(store) {
  const stat = fs.statSync(heartbeat(store), { throwIfNoEntry: false });
  return !!stat && Date.now() - stat.mtimeMs < 30000;
}

export function requireSidecar(store, hostConversationId) {
  checkId(hostConversationId, 'Antigravity conversation');
  if (!sidecarReady(store)) throw new Error('No active Antigravity Desktop sidecar. Enable the global plugin first.');
}

function view(watch, questions) {
  const { threadId, workspace, status, turnId, lastActivity, allowQueue, issue } = watch;
  const stale = status === 'working' && !(Date.parse(lastActivity) > Date.now() - 15 * 60000);
  return { threadId, workspace, status: issue || stale ? 'unknown' : status, turnId, lastActivity, allowQueue, issue,
    parentThreadId: watch.parentThreadId, agentName: watch.agentName,
    dispatch: watch.dispatch,
    question: questions.describe(watch) };
}

function enqueue(state, event) {
  if (state.pending.some(e => e.key === event.key) || state.deliveries.some(e => e.key === event.key)) return;
  state.pending.push({ ...event, attempts: 0, next: 0 });
}

// The MCP daemon registers subscriptions. Only the host-launched Sidecar can call agentapi.
// Store each rollout cursor and its pending notices in the same atomic replacement.
export class SessionBridge {
  constructor(store, root) {
    this.store = store;
    this.root = root;
    this.runner = new DesktopRunner(this);
    this.questions = new SessionQuestions(this);
    this.cards = new Map();
    this.file = path.join(store.dataDir, 'session-bridge.json');
  }

  ready() { return sidecarReady(this.store); }

  notice(event) { this.change(state => enqueue(state, event)); }

  dropNotice(key) {
    this.change(state => {
      if (!state.pending.some(e => e.key === key)) return false;
      state.pending = state.pending.filter(e => e.key !== key);
    });
  }

  read() {
    try {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!state?.watches || typeof state.watches !== 'object' || Array.isArray(state.watches) ||
          !Array.isArray(state.pending) || !Array.isArray(state.deliveries)) {
        throw new Error('Invalid session bridge state');
      }
      return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { watches: {}, pending: [], deliveries: [] };
    }
  }

  change(fn) {
    return this.store.withLock('session-bridge', () => {
      const state = this.read();
      const result = fn(state);
      if (result !== false) atomicWrite(this.file, JSON.stringify(state));
      return result;
    });
  }

  attach({ threadId, hostConversationId, allowQueue = false }, nativeThread) {
    requireSidecar(this.store, hostConversationId);
    checkId(threadId, 'thread');
    const initial = this.read().watches[threadId] ? null : observe(threadId, this.root, nativeThread);
    const session = this.change(state => {
      let w = state.watches[threadId];
      if (w && w.hostConversationId !== hostConversationId) throw new Error('Session already attached elsewhere');
      if (w && nativeThread && w.file !== nativeThread.path) throw new Error('Rollout changed. Detach and reattach to follow the current file.');
      if (!w && !initial) throw new Error('Attachment changed. Try again.');
      w ??= state.watches[threadId] = { ...initial, hostConversationId };
      w.bindingId ??= randomUUID();
      w.allowQueue = allowQueue === true;
      return view(w, this.questions);
    });
    return withSessionTitles([{ ...session, title: nativeThread?.name }], this.root)[0];
  }

  owned(state, { threadId, hostConversationId }) {
    checkId(threadId, 'thread');
    checkId(hostConversationId, 'Antigravity conversation');
    const watch = state.watches[threadId];
    if (!watch || hostConversationId !== watch.hostConversationId) throw new Error('Session not attached to this conversation');
    return watch;
  }

  detach(args) {
    return this.change(state => {
      const { threadId } = this.owned(state, args);
      if (!this.questions.manager?.pending.has(threadId)) this.runner.awaiting.get(threadId)?.release();
      if (this.runner.runs.has(threadId)) throw new Error('A dispatch or resumed turn is still active. Wait for it to end.');
      delete state.watches[threadId];
      this.cards.delete(threadId);
      state.pending = state.pending.filter(e => e.threadId !== threadId);
      return { threadId, status: 'detached' };
    });
  }

  rememberTask(threadId, requestId, message) {
    this.cards.set(threadId, { requestId, summary: taskSummary(message) });
  }

  dashboardCard(w, includeSummary) {
    const session = view(w, this.questions);
    const d = w.dispatch;
    if (includeSummary && w.lastTask && !w.issue) {
      const { requestId, offset } = w.lastTask;
      const cached = this.cards.get(w.threadId);
      if (cached?.requestId === requestId) session.taskSummary = cached.summary;
      else if (offset != null) {
        try {
          session.taskSummary = readTaskSummary(w);
          this.cards.set(w.threadId, { requestId, summary: session.taskSummary });
        } catch { /* A missing or rotated record must not hide the rest of the dashboard. */ }
      }
    }
    if (w.turnStartedAt && (w.status === 'working' || !d || ['ended', 'aborted'].includes(d.phase))) {
      session.runStartedAt = w.turnStartedAt;
      if (w.status === 'ended' || w.status === 'aborted') session.runEndedAt = w.lastActivity;
    }
    if (d?.createdAt && !(Date.parse(w.lastActivity) >= d.createdAt)) {
      session.lastActivity = new Date(d.createdAt).toISOString();
    }
    return session;
  }

  dashboard(hostConversationId, includeSummary = true) {
    const sessions = Object.values(this.read().watches)
      .filter(w => hostConversationId === undefined || w.hostConversationId === hostConversationId)
      .map(w => this.dashboardCard(w, includeSummary))
      .sort((a, b) => (Date.parse(b.lastActivity) || 0) - (Date.parse(a.lastActivity) || 0));
    if (sessions.length) return { sidecarReady: sidecarReady(this.store), sessions: withSessionTitles(sessions, this.root) };
  }

  async openSession({ threadId, hostConversationId }, launch = run, platform = process.platform) {
    checkId(threadId, 'thread');
    const watch = this.read().watches[threadId];
    if (!watch || (hostConversationId !== undefined && watch.hostConversationId !== hostConversationId)) {
      throw new Error('Session no longer attached to this board. Refresh and try again.');
    }
    if (this.runner.awaiting.has(threadId)) {
      if (this.questions.manager?.pending.has(threadId)) throw new Error('Answer submission in progress.');
      this.runner.awaiting.get(threadId).release();
    }
    // Only open the verified local thread. Never pass prompts, paths or caller-supplied URLs.
    const url = 'codex://threads/' + threadId;
    if (platform !== 'darwin') return { openInHost: url };
    try {
      await launch('/usr/bin/open', ['-b', 'com.openai.codex', url], { timeout: 5000 });
    } catch {
      throw new Error('Could not open Codex Desktop. Thread link — ' + url);
    }
    return { threadId };
  }

  status({ hostConversationId }) {
    checkId(hostConversationId, 'Antigravity conversation');
    const state = this.read();
    const here = entry => entry.hostConversationId === hostConversationId;
    return { sidecarReady: sidecarReady(this.store),
      sessions: withSessionTitles(Object.values(state.watches).filter(here).map(w => view(w, this.questions)), this.root),
      questions: this.questions.list(hostConversationId),
      pending: state.pending.filter(here).map(({ key, attempts, next }) => ({ key, attempts, next })),
      deliveries: state.deliveries.filter(here).slice(-10) };
  }

  result(args) {
    return readResult(this.owned(this.read(), args), args.turnId);
  }

  queue(args) {
    requireSidecar(this.store, args.hostConversationId);
    return this.runner.queue(args);
  }

  close() {
    this.questions.cancel();
    this.runner.close();
  }

  workerEnded(swarm, worker) {
    // A Bot session keeps its thread-based return address even if the role
    // is removed between completion and Sidecar delivery.
    if (worker.keepSession || !swarm) {
      const { hostConversationId, threadId, turnId, startedAt, status, sessionId } = worker;
      if (threadId) this.notice({ key: [sessionId, turnId ?? startedAt].join('/'),
        hostConversationId, threadId, turnId, status, plugin: true,
        ...(swarm ? { swarmId: swarm.swarmId, name: worker.name } : { standalone: true }) });
      return;
    }
    if (!swarm.background) return;
    const { name, status, turnId, startedAt } = worker;
    this.change(state => enqueue(state, { key: [swarm.swarmId, name, turnId ?? startedAt].join('/'),
      hostConversationId: swarm.hostConversationId, swarmId: swarm.swarmId, name, turnId, status,
      ...(worker.standalone && worker.threadId && { threadId: worker.threadId, standalone: true }) }));
  }

  refresh(state, w, budget) {
    const before = w.offset;
    let recovered = false;
    try { recovered = recoverCardMetadata(w); }
    catch { /* Historical card metadata is optional. Keep following live events. */ }
    try {
      recovered = recoverQuestion(w) || recovered;
      scan(w, ({ turnId, status }) => enqueue(state, { key: desktopKey(w.threadId, turnId),
        hostConversationId: w.hostConversationId, threadId: w.threadId, turnId, status }), budget,
        q => enqueue(state, { key: w.threadId + '/question/' + questionId(q), questionId: questionId(q),
          threadId: w.threadId, turnId: q.turnId, hostConversationId: w.hostConversationId, kind: q.kind }));
      state.pending = state.pending.filter(e => e.threadId !== w.threadId || !['desktop', 'async'].includes(e.kind) ||
        (w.question && questionId(w.question) === e.questionId));
      if (w.issue) { delete w.issue; return true; }
    } catch {
      if (!w.issue) {
        w.issue = 'Cannot follow rollout. Check the session file or detach and reattach.';
        return true;
      }
    }
    return recovered || before !== w.offset;
  }

  poll() {
    return this.change(state => {
      let changed = false;
      for (const w of Object.values(state.watches)) {
        if (this.refresh(state, w)) changed = true;
      }
      const event = state.pending.find(e => e.next <= Date.now());
      if (!event) return changed ? null : false;
      event.attempts++;
      event.next = Date.now() + 60000; // Reclaim an in-flight notice if the process exits.
      return event;
    });
  }

  async tick(send = sendNotice) {
    atomicWrite(heartbeat(this.store), String(process.pid));
    const event = this.poll();
    if (!event) return;
    let sent = false;
    try {
      await send(event);
      sent = true;
    } finally {
      this.change(state => {
        const index = state.pending.findIndex(e => e.key === event.key && e.attempts === event.attempts);
        if (index < 0) return false;
        if (sent) {
          state.pending.splice(index, 1);
          state.deliveries.push({ key: event.key, hostConversationId: event.hostConversationId, sentAt: Date.now() });
          state.deliveries = state.deliveries.slice(-100);
        } else {
          state.pending[index].next = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(event.attempts - 1, 6));
        }
      });
    }
  }
}

export async function sendNotice(event) {
  const target = checkId(event.hostConversationId, 'Antigravity conversation');
  let notice = event.threadId
    ? (event.plugin || event.standalone ? 'Plugin thread ' : 'Desktop thread ') + event.threadId + ', turn ' + event.turnId + ' ' + event.status + '. If authorized, use session_result with this exact turnId.'
    : 'Swarm ' + event.swarmId + ', worker @' + event.name + ', turn ' + (event.turnId || 'unavailable') +
      ' stopped (' + event.status + '). Check worker_result and verify the turn ID.';
  if (event.questionId) {
    notice = 'Thread ' + event.threadId + ', turn ' + event.turnId + ', question ' + event.questionId + '. ' +
      (event.kind === 'secret' ? 'Secret input cannot be forwarded. Ask the user to continue securely in Codex.'
        : 'Check session_question with your root hostConversationId, threadId, turnId and questionId. ' +
          'For answerIn=desktop direct the user to the original Codex Desktop card. Only for answerIn=antigravity, ' +
          'ask the user by default and follow session_answer rules for explicit delegation. Never queue or steer answers yourself.');
  }
  if (!event.questionId) notice += ' ' + dispatchPolicy;
  const message = '[Codex Bot] ' + notice + ' Briefly update the user. An ended turn alone does not establish task success. Do not start new work.';
  const { stdout } = await run('agentapi', ['send-message', target, message], { timeout: 20000, maxBuffer: 65536 });
  if (JSON.parse(stdout).response?.sendMessage?.recipientId !== target) throw new Error('No matching agentapi receipt');
}
