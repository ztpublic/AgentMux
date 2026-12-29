import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CodexAppServerClient } from './codex-protocol.mjs';
import { checkId, isAnswer } from './desktop-sessions.mjs';

const run = promisify(execFile);

// thread/read and thread/loaded/list only know about their own app server.
// On macOS the Desktop server holds the rollout open even between turns.
// Neither an error nor a timeout is evidence that ownership is available.
export async function ownerState(file) {
  if (process.platform !== 'darwin') return 'unknown';
  try {
    const { stdout } = await run('/usr/sbin/lsof', ['-Fpa', '--', file], { timeout: 3000 });
    return stdout.trim() ? 'open' : 'unknown';
  } catch (e) {
    return e.code === 1 && !e.stderr && !e.stdout && !e.signal ? 'free' : 'unknown';
  }
}

const ended = status => status === 'ended' || status === 'aborted';
const receipt = w => ({ threadId: w.threadId, status: w.dispatch.queueId ? 'queued' : 'unconfirmed', ...w.dispatch });

// A durable reservation spans the asynchronous calls without holding the Sidecar's
// cursor lock. Only enqueue once. A resume drains that same Codex queue entry.
export class DesktopRunner {
  constructor(bridge, { client = () => new CodexAppServerClient(bridge.store.config), owner = ownerState,
    graceMs = 800 } = {}) {
    this.bridge = bridge;
    this.client = client;
    this.owner = owner;
    this.graceMs = graceMs;
    this.runs = new Map();
    // A queue writer is not a turn owner. Only a turn/started notification
    // on our retained connection grants a live control handle.
    this.active = new Map();
    this.awaiting = new Map();
    this.nextCheck = new Map();
  }

  // A queue receipt is not an indefinite lock. Only retire a confirmed
  // submission after an ended turn AND a complete, empty native queue page.
  // Keep requestIds for idempotency. Never replay, cancel, or assume success.
  async reconcile(hostConversationId, threadId, polling = false) {
    const bridge = this.bridge;
    const eligible = w => w && (!hostConversationId || w.hostConversationId === hostConversationId) &&
      (!threadId || w.threadId === threadId) && !w.issue && !this.runs.has(w.threadId) &&
      ended(w.status) && w.dispatch?.phase === 'queued' && w.dispatch.queueId &&
      !w.dispatch.turnId && Date.now() - w.dispatch.createdAt > 5000;
    const candidates = Object.values(bridge.read().watches).filter(w => eligible(w) &&
      (!polling || !(this.nextCheck.get(w.threadId) > Date.now())));
    if (!candidates.length) return;
    const client = this.client();
    try {
      await client.start();
      for (const before of candidates) {
        const id = before.threadId;
        this.nextCheck.set(id, Date.now() + 15000);
        const page = await client.request('thread/queue/list', { threadId: id, limit: 2 }, 5000);
        if (!Array.isArray(page?.data) || page.data.length || page.nextCursor) continue;
        bridge.change(state => {
          const w = state.watches[id];
          if (!eligible(w) || w.dispatch.requestId !== before.dispatch.requestId ||
              w.dispatch.queueId !== before.dispatch.queueId || w.turnId !== before.turnId ||
              w.hostConversationId !== before.hostConversationId || w.bindingId !== before.bindingId) return false;
          bridge.refresh(state, w, Infinity);
          if (!eligible(w) || w.turnId !== before.turnId) return;
          w.retiredDispatch = { ...w.dispatch, phase: 'not-queued', checkedAt: Date.now() };
          w.requestIds = [...new Set([...(w.requestIds || []), w.dispatch.requestId])].slice(-64);
          delete w.dispatch;
          if (w.lastTask?.requestId === w.retiredDispatch.requestId && w.lastTask.offset == null) delete w.lastTask;
        });
      }
    } catch { /* A failed probe cannot establish an empty queue. Keep the reservation. */ }
    finally { client.close(); }
  }

  async queue(args) {
    const { threadId, message, autoResume = true, expectedTurnId, requestId = randomUUID() } = args;
    checkId(requestId, 'request');
    if (typeof message !== 'string' || !message.trim() || message.length > 16000) {
      throw new Error('Provide a message of 1–16000 characters');
    }
    if (args.questionId || isAnswer(message)) throw new Error('Answers cannot be queued. Check session_question for answerIn.');
    const bridge = this.bridge;
    if (bridge.read().watches[threadId]?.dispatch?.phase === 'queued') await this.reconcile(args.hostConversationId, threadId);
    const initial = bridge.change(state => {
      const w = bridge.owned(state, args);
      bridge.refresh(state, w, Infinity);
      if (w.dispatch?.requestId === requestId) return { duplicate: true, ...receipt(w) };
      if (w.requestIds?.includes(requestId)) return { duplicate: true, threadId, requestId, status: 'already-submitted' };
      if (expectedTurnId && w.turnId !== expectedTurnId) return { stale: true };
      if (w.question) return { blocking: true };
      if (!w.allowQueue || w.issue || this.runs.has(threadId) ||
          (w.dispatch && !ended(w.dispatch.phase))) return { blocked: true, allowed: w.allowQueue,
            active: this.active.has(threadId) || w.dispatch?.phase === 'running' };
      const previous = w.dispatch;
      w.dispatch = { requestId, phase: 'preparing', previousTurnId: w.turnId, createdAt: Date.now() };
      return { workspace: w.workspace, turnId: w.turnId, file: w.file, idle: ended(w.status), previous };
    });
    if (initial.duplicate) return initial;
    if (initial.stale) throw new Error('Session changed. Check the latest turn before sending.');
    if (initial.blocking) throw new Error('Answer the outstanding question first. Check session_question for answerIn.');
    if (initial.active && initial.allowed) throw new Error('An active turn is outstanding. Check session_status for session_steer or use Codex Desktop.');
    if (initial.blocked) throw new Error(initial.allowed
      ? 'Session unavailable or a previous submission is outstanding. Check session_status. Do not resend.'
      : 'Read-only attachment. Explicit queue permission required.');
    const update = fn => bridge.change(state => {
      const w = bridge.owned(state, args);
      if (w.dispatch?.requestId !== requestId) throw new Error('Submission superseded');
      bridge.refresh(state, w, Infinity);
      return fn(w, w.dispatch);
    });
    const valid = w => w.allowQueue && !w.issue && w.workspace === initial.workspace &&
      w.turnId === initial.turnId && !this.closed && !w.dispatch.turnId && bridge.ready() && !w.question;
    const client = this.client();
    let submitting = false, retained = false, launchTimer, releaseTimer;
    const release = () => {
      if (this.runs.get(threadId) !== client) return;
      clearTimeout(launchTimer);
      clearTimeout(releaseTimer);
      this.runs.delete(threadId);
      this.active.delete(threadId);
      this.awaiting.delete(threadId);
      bridge.questions.cancel(client);
      client.close();
    };
    this.runs.set(threadId, client);
    const list = async () => (await client.request('thread/queue/list', { threadId, limit: 2 }, 10000)).data;
    try {
      await client.start();
      if ((await list()).length) throw new Error('Codex already has queued work. Check Desktop first.');
      const ready = update((w, d) => {
        if (!valid(w)) return false;
        d.phase = 'sending';
        return true;
      });
      if (!ready) throw new Error('Session changed before submission. Check its status.');
      submitting = true;
      const { queuedSubmission } = await client.request('thread/queue/add', {
        threadId, clientUserMessageId: requestId, input: [{ type: 'text', text: message, text_elements: [] }],
      }, 15000);
      if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== requestId) throw new Error('Invalid receipt');
      const queued = update((w, d) => {
        d.queueId = queuedSubmission.id;
        if (!d.turnId) d.phase = 'queued';
        if (w.lastTask?.requestId !== requestId) w.lastTask = { requestId };
        bridge.rememberTask(threadId, requestId, message);
        w.requestIds = [...(w.requestIds || []), requestId].slice(-64);
        return receipt(w);
      });
      if (!autoResume || !initial.idle || queued.turnId) return queued;
      const leaveQueued = reason => update((w, d) => {
        if (!d.turnId) d.resume = reason;
        return receipt(w);
      });
      const owner = await this.owner(initial.file);
      if (owner !== 'free') return leaveQueued(owner === 'open' ? 'owner-present' : 'owner-unknown');
      await sleep(this.graceMs);
      const pending = await list();
      if (pending.length !== 1 || pending[0].id !== queued.queueId ||
          pending[0].clientUserMessageId !== requestId) return leaveQueued('queue-changed');
      if (await this.owner(initial.file) !== 'free') return leaveQueued('owner-changed');
      // Re-check authorization, workspace, cursor and turn at the last synchronous boundary.
      const claimed = update((w, d) => {
        if (!valid(w) || !ended(w.status) || d.phase !== 'queued') return false;
        Object.assign(d, { phase: 'resuming', managed: true });
        return true;
      });
      if (!claimed) return leaveQueued('state-changed');
      client.serverRequestHandler = (method, params, id) => {
        if (method === 'item/tool/requestUserInput' && params.threadId === threadId) {
          return bridge.questions.ask(client, id, args.hostConversationId, params);
        }
        // The bridge has no authority to approve a command, file change or permission request.
        if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return { decision: 'decline' };
        if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
        throw new Error('Interactive tool unavailable in background');
      };
      let finished = false;
      const onExit = () => {
        if (finished) return release();
        finished = true;
        try {
          update((w, d) => { if (!ended(w.status) || !d.turnId) d.phase = 'uncertain'; });
        } catch { /* A detached thread no longer has a recipient. */ }
        release();
      };
      client.on('exit', onExit);
      client.on('notification', (method, p) => {
        if (p?.threadId !== threadId) return;
        if (method === 'serverRequest/resolved') bridge.questions.cancel(client, p.requestId);
        if (method === 'turn/started') {
          const retained = this.awaiting.get(threadId);
          this.awaiting.delete(threadId);
          if (retained?.answerStarted && p.turn?.id) {
            // The next turn belongs to the same task, including any new
            // blocking requests. Preserve the original request and summary.
            update((w, d) => {
              if (d.turnId === retained.turnId) Object.assign(d, { turnId: p.turn.id, phase: 'running' });
            });
          }
          if (p.turn?.id) this.active.set(threadId, { client, turnId: p.turn.id, hostConversationId: args.hostConversationId });
          finished = false;
          clearTimeout(launchTimer);
          clearTimeout(releaseTimer);
        }
        if (method === 'turn/completed') {
          const active = this.active.get(threadId);
          if (active && active.turnId !== p.turn?.id) return;
          this.active.delete(threadId);
          finished = true;
          clearTimeout(launchTimer);
          bridge.questions.cancel(client);
          // Only a connection which actually owned this completed turn can
          // continue it. Keep it briefly for a late answer, never reload a
          // Desktop-owned thread or put a reply in its queue.
          if (active && p.turn.status === 'completed') {
            this.awaiting.set(threadId, { ...active, release, async start(input) {
              clearTimeout(releaseTimer);
              this.answerStarted = true;
              launchTimer = setTimeout(onExit, 60000).unref();
              const { turn } = await client.turnStart({ threadId, input });
              if (!turn?.id) throw new Error('Missing answer turn');
              return turn;
            } });
          }
          releaseTimer = setTimeout(() => {
            try {
              if (this.awaiting.has(threadId) && update(w => w.allowQueue && !w.issue && w.status === 'ended' &&
                  w.turnId === active.turnId && w.question?.kind === 'async' && w.question.callId && !w.question.submitted)) {
                releaseTimer = setTimeout(release, 30 * 60 * 1000).unref();
                return;
              }
            } catch { /* Do not retain an unverified owner. */ }
            release();
          }, 500).unref();
        }
      });
      retained = true;
      launchTimer = setTimeout(onExit, 60000).unref();
      const result = await client.request('thread/resume', { threadId, cwd: initial.workspace, excludeTurns: true }, 30000);
      if (result.thread?.id !== threadId) throw new Error('Resume target mismatch');
      // Some builds leave the queue paused after an interrupted turn. Consume
      // exactly the acknowledged entry, never start a second copy of its text.
      if (result.thread.status?.type === 'idle' && !finished && !this.active.has(threadId)) {
        const remaining = await list();
        if (!finished && !this.active.has(threadId) && remaining.length === 1 &&
            remaining[0].id === queued.queueId && remaining[0].clientUserMessageId === requestId &&
            update((w, d) => valid(w) && d.phase === 'resuming')) {
          await client.request('thread/queue/start', { threadId, queuedSubmissionId: queued.queueId }, 15000);
        }
      }
      return update((w, d) => {
        if (d.phase === 'resuming') d.phase = 'resumed';
        d.resume = 'bridge';
        return receipt(w);
      });
    } catch (error) {
      update((w, d) => {
        if (!submitting) w.dispatch = initial.previous;
        else if (!d.turnId) d.phase = 'uncertain';
      });
      if (!submitting) throw error;
      throw new Error('Submission or resume unconfirmed. Check session_status and Desktop. Do not resend.');
    } finally {
      if (!retained) release();
    }
  }

  close() {
    this.closed = true;
    for (const client of this.runs.values()) client.close();
    this.runs.clear();
    this.active.clear();
    this.awaiting.clear();
  }
}
