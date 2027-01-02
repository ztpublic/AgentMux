import * as grok from './grok.mjs';
import { Combine } from './combine.mjs';
import { sandboxToTurnPolicy } from './config.mjs';
import { serviceTier } from './session-speed.mjs';

const string = { type: 'string' };
const properties = {
  summary: string, approach: string, verification: string,
  filesChanged: { type: 'array', items: string }, caveats: string,
};
const outputSchema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };

// Adapt the shared app-server connection to Combine's one-promise-per-worker interface.
export class CombineManager extends Combine {
  constructor(controller) {
    super({
      host: 'antigravity', settings: controller.settings, dataDir: controller.store.dataDir, worktreeOperations: controller.worktreeOperations,
      prepare: (options, provider) => provider === 'codex'
        ? controller.resolveCodexModelAndEffort(options.model, options.effort) : options,
      runAgent: options => options.provider === 'grok' ? grok.runAgent(options) : this.#run(options),
    });
    this.c = controller;
    this.threads = new Map();
  }

  async #run({ workspace: cwd, task, instructions, mode, model, effort, signal }) {
    const client = await this.c.ensureClient();
    signal.throwIfAborted();
    const { defaultApprovalPolicy: approvalPolicy, defaultWriteSandbox } = this.c.config;
    const sandbox = mode === 'readonly' ? 'read-only' : defaultWriteSandbox;
    const options = { cwd, model, effort, approvalPolicy, serviceTier: serviceTier(this.c.speed.forNewSession(model)) };
    const { thread } = await client.threadStart({
      ...options, sandbox, developerInstructions: instructions,
      extraConfig: { 'agents.enabled': false, 'features.multi_agent_v2': false },
    });
    signal.throwIfAborted();
    const threadId = thread?.id;
    if (!threadId) throw new Error('Codex did not return a thread ID.');
    // Notifications can precede the turn/start reply. Buffer until its ID is known.
    const run = { early: [], streamed: '' };
    this.threads.set(threadId, run);
    const abort = () => run.reject(signal.reason);
    try {
      const { turn } = await client.turnStart({
        ...options, threadId, input: task, outputSchema, sandboxPolicy: sandboxToTurnPolicy(sandbox, cwd),
      });
      const turnId = run.turnId = turn?.id;
      if (!turnId) throw new Error('Codex did not return a turn ID.');
      const message = new Promise((resolve, reject) => Object.assign(run, { resolve, reject }));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      const early = run.early;
      run.early = null;
      for (const [method, params] of early) this.onNotification(method, params);
      if (turn.status && turn.status !== 'inProgress') this.onNotification('turn/completed', { threadId, turn });
      return { threadId, turnId, model, text: await message };
    } finally {
      signal.removeEventListener('abort', abort);
      this.threads.delete(threadId);
      if (signal.aborted && run.turnId) await client.turnInterrupt({ threadId, turnId: run.turnId }).catch(() => {});
    }
  }

  onNotification(method, params) {
    const run = this.threads.get(params?.threadId);
    if (!run) return false;
    if (run.early) {
      run.early.push([method, params]);
      return true;
    }
    const { item, delta, turn } = params;
    const turnId = params.turnId ?? turn?.id;
    if (turnId && turnId !== run.turnId) return true;
    if (method === 'item/agentMessage/delta' && typeof delta === 'string') run.streamed += delta;
    if (method === 'item/completed' && item?.type === 'agentMessage') {
      run.finalMessage = item.text;
      run.streamed = '';
    }
    if (method === 'error' && !params.willRetry) run.lastError = params.error?.message;
    if (method === 'turn/completed') {
      if (turn?.status === 'completed') {
        const final = turn.items?.findLast(i => i.type === 'agentMessage');
        run.resolve(final?.text || run.streamed || run.finalMessage || '');
      } else {
        run.reject(new Error(turn?.error?.message || run.lastError || 'Codex turn ' + (turn?.status || 'failed')));
      }
    }
    return true;
  }

  onClientExit(error) {
    for (const run of this.threads.values()) run.reject?.(error || new Error('Codex app-server exited.'));
  }
}
