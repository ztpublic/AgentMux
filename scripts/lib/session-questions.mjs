import { randomUUID } from 'node:crypto';
import { questionItemId, readQuestion } from './desktop-sessions.mjs';

export const questionId = q => q.turnId + '-' + q.offset;

function publicQuestions(questions) {
  if (questions.some(q => q.isSecret)) throw new Error('Secret input cannot be relayed. Use Codex directly.');
  return questions.map(q => ({
    title: q.title ?? q.question,
    options: q.options?.map(o => typeof o === 'string' ? o : o.label) ?? [],
  }));
}

function validateAnswers(answers, questions) {
  if (!Array.isArray(answers) || answers.length !== questions.length ||
      answers.some(s => typeof s !== 'string' || !s.trim() || s.length > 4000)) {
    throw new Error('Supply one explicit user answer per question, in order.');
  }
}

// The live JSON-RPC responder must stay in the daemon. Persist only opaque routing
// metadata in the Sidecar outbox. Never infer answers from a question or a result.
export class SessionQuestions {
  constructor(bridge) {
    this.bridge = bridge;
    this.live = new Map();
  }

  ask(client, rpcId, hostConversationId, params) {
    const { threadId, turnId, questions } = params;
    if (!questions?.length) throw new Error('No questions provided');
    const id = randomUUID();
    const route = { threadId, turnId, hostConversationId, questionId: id };
    const key = 'question/' + id;
    const secret = questions.some(q => q.isSecret);
    this.bridge.notice({ ...route, key, kind: secret ? 'secret' : 'live' });
    if (secret) throw new Error('Secret input is unavailable in the background.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.finish(id), 30 * 60 * 1000);
      timer.unref();
      this.live.set(id, { ...route, key, rpcId, client, questions, timer, resolve, reject });
    });
  }

  finish(id, answers) {
    const item = this.live.get(id);
    if (!item) return;
    this.live.delete(id);
    clearTimeout(item.timer);
    if (answers) item.resolve({ answers });
    else item.reject(new Error('Question expired or was closed by Codex'));
    this.bridge.dropNotice(item.key);
  }

  cancel(client, rpcId, threadId) {
    for (const item of this.live.values()) {
      if ((!client || client === item.client) && (rpcId == null || item.rpcId === rpcId) &&
          (!threadId || item.threadId === threadId)) this.finish(item.questionId);
    }
  }

  blocking(threadId) {
    return [...this.live.values()].some(q => q.threadId === threadId);
  }

  list(hostConversationId) {
    return [...this.live.values()].filter(q => q.hostConversationId === hostConversationId)
      .map(({ questionId, threadId, turnId }) => ({ questionId, threadId, turnId, kind: 'live', answerIn: 'antigravity' }));
  }

  // Queue access alone never grants access to a running Desktop turn.
  describe(watch) {
    const q = watch.question;
    if (!q) return;
    const active = this.bridge.runner.active.get(watch.threadId) ||
      (watch.status === 'ended' && this.bridge.runner.awaiting.get(watch.threadId));
    const owned = q.kind === 'async' && q.callId && watch.allowQueue && !watch.issue &&
      this.bridge.ready() && this.manager && active && active.turnId === q.turnId &&
      active.hostConversationId === watch.hostConversationId &&
      this.bridge.runner.runs.get(watch.threadId) === active.client;
    return { kind: q.kind, turnId: q.turnId, questionId: questionId(q),
      answerIn: q.submitted && owned ? 'pending' : owned ? 'antigravity' : 'desktop' };
  }

  workerView(w) {
    const q = w.asyncQuestion;
    if (!q || q.turnId !== w.turnId) return;
    return { kind: 'async', turnId: q.turnId, questionId: q.questionId,
      answerIn: q.submitted ? 'pending' : 'antigravity' };
  }

  #lookup(args) {
    const { questionId: id, hostConversationId, threadId, turnId } = args;
    const item = this.live.get(id);
    if (item && item.hostConversationId === hostConversationId && item.threadId === threadId && item.turnId === turnId) {
      return { kind: 'live', answerIn: 'antigravity', questions: publicQuestions(item.questions) };
    }
    if (typeof id === 'string' && id.startsWith('worker-') && this.manager) {
      const { worker } = this.manager.resolve(args);
      const view = worker && this.workerView(worker);
      if (!view || view.questionId !== id || turnId !== view.turnId) throw new Error('No matching current question');
      const q = worker.asyncQuestion;
      return { ...view, questions: publicQuestions(q.questions), callId: q.callId };
    }
    const watch = this.bridge.change(state => {
      const w = this.bridge.owned(state, args);
      this.bridge.refresh(state, w, Infinity);
      return w;
    });
    const q = watch.question;
    if (watch.issue || !q || questionId(q) !== id || q.turnId !== turnId || watch.turnId !== turnId) {
      throw new Error('No matching current question');
    }
    return { ...this.describe(watch), questions: publicQuestions(readQuestion(watch)), callId: q.callId };
  }

  get(args) {
    const { kind, answerIn, questions } = this.#lookup(args);
    return { kind, answerIn, questions };
  }

  answer(args) {
    const { kind, questions, callId, answerIn } = this.#lookup(args);
    const { answers, questionId: id } = args;
    validateAnswers(answers, questions);
    if (answerIn === 'desktop') throw new Error('Answer in Codex Desktop on the original question card. No message queued.');
    if (answerIn !== 'antigravity') throw new Error('Answer already submitted. Check the conversation. Do not resend.');
    if (kind === 'live') {
      const item = this.live.get(id);
      this.finish(id, Object.fromEntries(item.questions.map((q, i) => [q.id, { answers: [answers[i]] }])));
      return { status: 'answered', questionId: id };
    }
    // This is Desktop's async question protocol. A plain answer (even when
    // steered successfully) does not resolve the matching Answer Question card.
    if (!callId || kind !== 'async') throw new Error('Missing Codex question identity.');
    const replies = questions.map(({ title }, i) => ({
      questionItemId: questionItemId(callId, i), question: title, answer: answers[i],
    }));
    const input = '<send_user_message_question_reply>\n' + JSON.stringify(replies) + '\n</send_user_message_question_reply>';
    return this.manager.answerAsync(args, input);
  }
}
