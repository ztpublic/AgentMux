import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { checkId, isAnswer, taskSummary } from './desktop-sessions.mjs';
import { requireSidecar } from './session-bridge.mjs';

const busy = w => ['starting', 'working'].includes(w.status);
const terminal = d => !d || ['ended', 'aborted'].includes(d.phase);
const changed = () => new Error('The active turn changed. Refresh the session before taking another action.');
function messageText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Error('Supply 1–16000 characters.');
  return text;
}

// A thread is the unit of control. Worker names are only a routing detail for
// the swarm adapter. Never derive authority from a saved "running" flag.
export class SessionManager {
  constructor(controller) {
    this.c = controller;
    this.bridge = controller.bridge;
    this.tokens = new Map();
    this.pending = new Set();
    this.bridge.questions.manager = this;
  }

  *workers(hostConversationId, swarms = this.c.store.listSwarms({ hostConversationId })) {
    for (const swarm of swarms) {
      if (swarm.status === 'closed') continue;
      for (const worker of Object.values(this.c.store.getWorkers(swarm.swarmId))) {
        if (!worker.threadId || worker.killed || worker.worktreeRemoved) continue;
        yield { worker, swarm, threadId: worker.threadId, hostConversationId: swarm.hostConversationId };
      }
    }
  }

  resolve({ threadId, hostConversationId }, ui = false) {
    if (!ui && !hostConversationId) throw new Error('A conversation ID is required.');
    const watch = this.bridge.read().watches[threadId];
    if (watch && (hostConversationId === undefined || hostConversationId === watch.hostConversationId)) {
      return { watch, threadId, hostConversationId: watch.hostConversationId };
    }
    for (const entry of this.workers(hostConversationId)) if (entry.threadId === threadId) return entry;
    throw new Error('No matching session in this conversation. Refresh the session list.');
  }

  // App-only snapshots grant short-lived-in-process access to a specific
  // attachment or swarm without giving the global pane a bot routing ID.
  token(entry, scope) {
    const key = JSON.stringify([scope, entry.hostConversationId, entry.threadId,
      entry.swarm?.swarmId ?? entry.watch.bindingId ?? entry.watch.ino]);
    if (!this.tokens.has(key)) this.tokens.set(key, randomUUID());
    return this.tokens.get(key);
  }

  handle({ threadId, watch, hostConversationId, worker }) {
    if (watch) {
      const handle = this.bridge.runner.active.get(threadId);
      return handle?.hostConversationId === hostConversationId && handle?.turnId === watch.turnId &&
        this.bridge.runner.runs.get(threadId) === handle?.client ? handle : undefined;
    }
    const run = this.c.threads.get(threadId);
    if (!run || run.ending || run.cancelled || run.worker.swarmId !== worker.swarmId ||
        !run.worker.turnId || run.worker.turnId !== worker.turnId) return;
    return { client: this.c.client, turnId: worker.turnId, run };
  }

  describe(entry, base, options = {}) {
    const { watch, worker, swarm, threadId } = entry;
    const live = this.handle(entry);
    const active = !!live || busy(watch || worker);
    const owner = live ? 'plugin' : !active ? 'idle' :
      watch && !watch.issue && !watch.dispatch?.managed ? 'desktop' : 'unknown';
    const control = !!live && (!watch || (watch.allowQueue && !watch.issue));
    const canSend = watch ? watch.allowQueue && !watch.issue && this.bridge.ready() &&
      !this.bridge.runner.runs.has(threadId) && terminal(watch.dispatch)
      : !active;
    const item = watch ? { ...base, source: 'desktop' } : {
      threadId, source: 'worker', title: worker.sessionTitle || '@' + worker.name + ' · ' + swarm.title,
      swarmId: swarm.swarmId, name: worker.name, workspace: worker.cwd, status: worker.status,
      turnId: worker.turnId, lastActivity: worker.lastActivity, runStartedAt: worker.startedAt,
      runEndedAt: worker.completedAt, issue: worker.error || undefined,
      ...(options.app && { taskSummary: taskSummary(worker.lastBrief || worker.brief) }),
    };
    const question = this.bridge.questions.list(entry.hostConversationId).find(q => q.threadId === threadId);
    const prompt = question || (watch ? this.bridge.questions.describe(watch) : this.bridge.questions.workerView(worker));
    if (prompt) item.question = prompt;
    else delete item.question;
    item.control = { owner, canSend: !!canSend && !prompt, canSteer: control && !prompt, canInterrupt: control,
      canOpen: !!watch && !this.bridge.runner.active.has(threadId) };
    if (options.app) item.control.token = this.token(entry, options.scope);
    return item;
  }

  collect(hostConversationId, desktop, app = false, swarms) {
    const options = { scope: hostConversationId, app };
    const watches = desktop?.length ? this.bridge.read().watches : {};
    const sessions = [];
    for (const s of desktop || []) {
      const watch = watches[s.threadId];
      if (!watch || (hostConversationId !== undefined && watch.hostConversationId !== hostConversationId)) continue;
      sessions.push(this.describe({ watch, threadId: s.threadId, hostConversationId: watch.hostConversationId }, s, options));
    }
    for (const entry of this.workers(hostConversationId, swarms)) sessions.push(this.describe(entry, null, options));
    return sessions.sort((a, b) => (Date.parse(b.lastActivity) || 0) - (Date.parse(a.lastActivity) || 0));
  }

  // Keep the selected roster available on every page. Other regular swarms
  // already have a selector and can contain years of worker history.
  dashboard(hostConversationId, swarm, groups, desktop, app, page) {
    const visible = swarm ? [swarm, ...groups] : groups;
    const rows = this.collect(hostConversationId, desktop?.sessions, app, visible);
    const roster = [], independent = [];
    for (const row of rows) {
      if (swarm && row.swarmId === swarm.swarmId) roster.push(row);
      else independent.push(row);
    }
    const limit = 40;
    const sessionPages = Math.max(1, Math.ceil(independent.length / limit));
    const sessionPage = Math.min(page, sessionPages - 1);
    const slice = independent.slice(sessionPage * limit, (sessionPage + 1) * limit);
    if (desktop) desktop.sessions = slice.filter(s => s.source === 'desktop');
    return { desktop, managedSessions: [...roster, ...slice.filter(s => s.source === 'worker')],
      sessionPage, sessionPages, sessionCount: independent.length };
  }

  status({ hostConversationId }) {
    const status = this.bridge.status({ hostConversationId });
    status.sessions = this.collect(hostConversationId, status.sessions);
    return status;
  }

  list({ hostConversationId, workspace, searchTerm, limit = 15, cursor }) {
    const all = this.status({ hostConversationId }).sessions.filter(s =>
      (!workspace || path.resolve(s.workspace) === path.resolve(workspace)) &&
      (!searchTerm || s.title.toLowerCase().includes(searchTerm.toLowerCase())));
    const start = cursor ? all.findIndex(s => s.threadId === cursor) + 1 : 0;
    if (cursor && !start) throw new Error('Session cursor expired. Restart the list.');
    const sessions = all.slice(start, start + limit);
    return { source: 'managed', sessions, nextCursor: start + limit < all.length ? sessions.at(-1)?.threadId : null };
  }

  async create(args, fork = false) {
    const { hostConversationId, message, mode = 'readonly', model, effort } = args;
    requireSidecar(this.c.store, hostConversationId);
    messageText(message);
    const source = fork ? this.resolve(args) : null;
    if (source?.watch && !source.watch.allowQueue) throw new Error('Cannot fork a read-only attachment.');
    const workspace = source?.worker?.cwd || source?.watch?.workspace || args.workspace;
    if (!workspace || !path.isAbsolute(workspace)) throw new Error('An absolute workspace is required.');
    const name = args.name || 'session-' + randomUUID().slice(0, 8);
    const title = args.title?.trim().slice(0, 120) || taskSummary(message) || name;
    let swarm;
    if (args.swarmId) {
      swarm = this.c.store.getSwarm(args.swarmId);
      if (!swarm || swarm.hostConversationId !== hostConversationId || swarm.status === 'closed') {
        throw new Error('No matching active swarm in this conversation.');
      }
    } else {
      // A private group supplies the existing worker lifecycle without changing
      // the bot's selected swarm or requiring a swarm in the public API.
      swarm = this.c.store.listSwarms({ hostConversationId, status: 'active' })
        .find(s => s.sessionGroup && s.workspace === path.resolve(workspace));
      swarm ??= this.c.swarmCreate({ title: 'Sessions', workspace, hostConversationId, sessionGroup: true, background: true });
    }
    const result = await this.c.workerSpawn({ swarmId: swarm.swarmId, workspace, name, mode, model, effort,
      brief: message, sessionTitle: title, forkThreadId: source?.threadId });
    return this.describe(this.resolve({ threadId: result.threadId, hostConversationId }));
  }

  result(args) {
    const { worker } = this.resolve(args);
    if (!worker) return this.bridge.result(args);
    if (args.turnId && args.turnId !== worker.turnId) throw new Error('Requested turn is not the latest worker turn.');
    return { threadId: worker.threadId, turnId: worker.turnId, status: worker.status,
      finalMessage: worker.finalMessage || worker.handoff?.summary || '' };
  }

  async send(args, entry = this.resolve(args)) {
    const { worker, threadId } = entry;
    messageText(args.message);
    if (!worker) return this.bridge.queue(args);
    if (args.requestId) {
      checkId(args.requestId, 'request');
      if (worker.requestIds?.includes(args.requestId)) return { threadId, status: 'already-submitted', duplicate: true };
    }
    if (args.expectedTurnId && args.expectedTurnId !== worker.turnId) throw changed();
    if (worker.asyncQuestion || isAnswer(args.message)) throw new Error('Use session_question and session_answer for questions.');
    if (busy(worker) || this.c.threads.has(threadId)) throw new Error('Turn active. Use session_steer to insert a message.');
    if (args.autoResume === false) throw new Error('Queue-only mode is available for Desktop attachments.');
    return this.c.resumeSessionWorker(worker, args.message, args.requestId);
  }

  async answerAsync(args, input) {
    const { threadId, turnId, questionId } = args;
    const entry = this.resolve(args);
    const { worker, watch } = entry;
    if (this.pending.has(threadId)) throw new Error('A control request is still in progress.');
    if (this.bridge.questions.blocking(threadId)) {
      throw new Error('Answer the blocking request first.');
    }
    const handle = this.handle(entry);
    const retained = watch && this.bridge.runner.awaiting.get(threadId);
    if ((worker || watch).turnId !== turnId || (handle && handle.turnId !== turnId)) throw changed();
    if (worker) {
      const q = this.bridge.questions.workerView(worker);
      if (q?.questionId !== questionId || q.answerIn !== 'antigravity') throw changed();
      if (!handle && (worker.status !== 'waiting' || this.c.threads.has(threadId))) throw changed();
    } else {
      // Reserve this exact question, independently from the original task.
      // A timeout may mean the answer was already accepted. Do not replay.
      this.bridge.change(state => {
        const w = this.bridge.owned(state, args);
        this.bridge.refresh(state, w, Infinity);
        const q = this.bridge.questions.describe(w);
        if ((!handle && !retained) || q?.questionId !== questionId || q.answerIn !== 'antigravity' ||
            w.turnId !== turnId || w.bindingId !== watch.bindingId) throw changed();
        w.question.submitted = true;
      });
    }
    this.pending.add(threadId);
    try {
      if (handle) {
        if (worker) {
          handle.run.worker.asyncQuestion.submitted = true;
          this.c.store.saveWorker(worker.swarmId, handle.run.worker);
        }
        const ack = await handle.client.turnSteer({ threadId, expectedTurnId: turnId, input });
        if (ack.turnId !== turnId) throw changed();
        return { status: 'submitted', questionId, threadId, turnId };
      }
      // Only continue the same thread when the original turn already ended.
      if (retained) {
        const next = await retained.start(input);
        return { status: 'submitted', questionId, threadId, turnId: next.id };
      }
      const next = await this.c.resumeQuestion(worker, input);
      return { status: 'submitted', questionId, threadId, turnId: next.turnId };
    } catch (error) {
      // A definite RPC rejection can happen if the turn ends during the
      // click. Never auto-replay it as a follow-up or retry a timeout.
      if (handle && [-32600, -32601, -32602].includes(error.code)) {
        if (watch) {
          this.bridge.change(state => {
            const w = state.watches[threadId];
            if (w?.bindingId !== watch.bindingId || w?.hostConversationId !== entry.hostConversationId ||
                this.bridge.questions.describe(w)?.questionId !== questionId) return false;
            delete w.question.submitted;
          });
        } else {
          const current = handle.run.worker;
          if (current.asyncQuestion?.questionId === questionId && this.c.store.getWorker(worker.swarmId, worker.name)
              ?.asyncQuestion?.questionId === questionId) {
            delete current.asyncQuestion.submitted;
            this.c.store.saveWorker(worker.swarmId, current);
          }
        }
        throw new Error('Codex rejected the answer. Refresh the question and check its current route.', { cause: error });
      }
      throw new Error('Answer delivery unconfirmed. Check the original conversation. Do not resend.', { cause: error });
    } finally {
      this.pending.delete(threadId);
    }
  }

  async control(action, args, entry = this.resolve(args)) {
    const { threadId, expectedTurnId } = args;
    if (!expectedTurnId) throw changed();
    if (this.pending.has(threadId)) throw new Error('A control request is still in progress.');
    if (entry.watch) {
      entry.watch = this.bridge.change(state => {
        const w = this.bridge.owned(state, args);
        this.bridge.refresh(state, w, Infinity);
        return w;
      });
      if (!entry.watch.allowQueue || entry.watch.issue) throw new Error('Read-only or unavailable attachment. Open Codex Desktop.');
    }
    if ((entry.watch || entry.worker).turnId !== expectedTurnId) throw changed();
    const handle = this.handle(entry);
    if (!handle) throw new Error(entry.watch ? 'No live plugin connection for this turn. Open Codex Desktop.' : 'Worker turn ended or unavailable.');
    const { client, turnId } = handle;
    this.pending.add(threadId);
    try {
      if (action === 'steer') {
        if (entry.watch?.question || entry.worker?.asyncQuestion || isAnswer(args.message) ||
            this.bridge.questions.blocking(threadId)) {
          throw new Error('Answer the outstanding question first.');
        }
        const ack = await client.turnSteer({ threadId, expectedTurnId, input: messageText(args.message) });
        if (ack.turnId !== expectedTurnId) throw new Error('Steer receipt mismatch. Check the conversation before retrying.');
        return { threadId, turnId, steered: true };
      }
      // Interrupt exactly this turn. Do not archive, detach or fall through to
      // a new turn if the previous one finished while the action was in flight.
      await client.turnInterrupt({ threadId, turnId });
      return { threadId, turnId, status: 'interrupt-requested' };
    } finally {
      this.pending.delete(threadId);
    }
  }

  async history(args, entry = this.resolve(args)) {
    const { threadId, worker, watch } = entry;
    // Read existing messages without resuming a second copy. Never use a
    // different app server's persisted turn status as proof of ownership.
    let cursor = args.cursor;
    const messages = [];
    try {
      // Turn summaries omit messages inserted with Steer. Page by item and
      // skip pages of tool events without returning their contents to the UI.
      for (let n = 0; n < 4; n++) {
        const page = await this.c.turnPage(threadId, cursor);
        for (const { turnId, item } of page.data) {
          const user = item.type === 'userMessage';
          if (!user && item.type !== 'agentMessage') continue;
          const text = user ? item.content?.filter(p => p.type === 'text').map(p => p.text).join('\n') : item.text;
          if (!text || isAnswer(text)) continue;
          messages.push({ turnId, role: user ? 'user' : 'assistant',
            text: text.length > 12000 ? text.slice(0, 12000) + '…' : text });
        }
        cursor = page.nextCursor;
        if (messages.length || !cursor) break;
      }
    }
    catch (error) {
      if (!worker || args.cursor || error.code !== -32601) throw error;
      return { threadId, messages: [
        { role: 'user', text: worker.lastBrief || worker.brief },
        ...(worker.finalMessage ? [{ role: 'assistant', text: worker.finalMessage }] : []),
      ], nextCursor: null };
    }
    if (watch && this.bridge.read().watches[threadId]?.hostConversationId !== entry.hostConversationId) throw changed();
    return { threadId, messages: messages.reverse(), nextCursor: cursor ?? null };
  }

  async ui(args) {
    const entry = this.resolve(args, true);
    if (!args.token || args.token !== this.token(entry, args.hostConversationId)) throw changed();
    const scoped = { ...args, hostConversationId: entry.hostConversationId };
    if (args.action === 'history') return this.history(scoped, entry);
    if (args.action === 'question') return this.bridge.questions.get(scoped);
    if (args.action === 'answer') return this.bridge.questions.answer(scoped);
    if (((entry.watch || entry.worker).turnId ?? null) !== (args.expectedTurnId ?? null)) throw changed();
    if (args.action === 'send') return this.send(scoped, entry);
    if (args.action === 'steer' || args.action === 'interrupt') return this.control(args.action, scoped, entry);
    throw new Error('Unknown session action.');
  }
}
