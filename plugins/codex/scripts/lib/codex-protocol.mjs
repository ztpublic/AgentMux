import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { getConfig } from './config.mjs';

function readLines(stream, consume) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) consume(line);
  });
  stream.on('end', () => {
    if (buffer.trim()) consume(buffer);
  });
}

function userInput(input) {
  return typeof input === 'string' ? [{ type: 'text', text: input, text_elements: [] }] : input;
}

export class CodexAppServerClient extends EventEmitter {
  constructor(config = getConfig()) {
    super();
    this.cfg = config;
    this.pending = new Map();
    this.nextId = 1;
    this.stderrLines = [];
    this.serverRequestHandler = null;
    this.child = null;
    this.starting = null;
  }

  start() {
    this.starting ??= this.#start();
    return this.starting;
  }

  async #start() {
    const { codexBin, respectSystemProxy } = this.cfg;
    const child = spawn(codexBin, [
      ...(respectSystemProxy ? ['--enable', 'respect_system_proxy'] : []), 'app-server', '--stdio',
    ], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    this.child = child;
    const fail = error => {
      if (this.child !== child) return;
      this.child = null;
      const detail = [error.message, ...this.stderrLines].join('\n');
      const failure = new Error(detail, { cause: error });
      this.#rejectAll(failure);
      if (child.exitCode === null && !child.killed) child.kill();
      this.emit('exit', failure);
    };
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    child.once('close', (code, signal) => fail(new Error(`codex app-server exited (${signal ?? code})`)));
    readLines(child.stderr, line => {
      const clean = stripVTControlCharacters(line).trim();
      if (clean) this.stderrLines.push(clean);
      if (this.stderrLines.length > 50) this.stderrLines.shift();
    });
    readLines(child.stdout, line => {
      if (this.child !== child) return;
      try {
        this.#route(JSON.parse(line));
      } catch (error) {
        this.emit('diagnostic', error.message);
      }
    });

    try {
      const { userAgent, codexHome } = await this.request('initialize', {
        clientInfo: { name: 'agent_mux', title: 'AgentMux', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      this.notify('initialized');
      let respectSystemProxyActive = false;
      try {
        let cursor;
        do {
          const page = await this.request('experimentalFeature/list', cursor ? { cursor } : {}, 3000);
          const feature = page.data.find(f => f.name === 'respect_system_proxy');
          if (feature) {
            respectSystemProxyActive = feature.enabled;
            break;
          }
          cursor = page.nextCursor;
        } while (cursor);
      } catch (error) {
        this.emit('diagnostic', error.message);
      }
      if (!this.child) throw new Error('codex app-server closed during initialization');
      return { userAgent, codexHome, respectSystemProxyActive };
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #write(message) {
    if (!this.child?.stdin.writable) throw new Error('codex app-server is not connected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  #route(message) {
    const { id, method, params, result, error } = message;
    if (!Object.hasOwn(message, 'id')) {
      if (method) this.emit('notification', method, params);
      return;
    }
    // Server requests use an independent id space, including ids we have in flight.
    if (Object.hasOwn(message, 'method')) {
      this.#respond(method, params, id).catch(err => this.emit('diagnostic', err.message));
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(Object.assign(new Error(error.message), { code: error.code, data: error.data }));
    else pending.resolve(result);
  }

  async #respond(method, params, id) {
    try {
      if (!this.serverRequestHandler) throw Object.assign(new Error(`Unsupported request: ${method}`), { code: -32601 });
      const result = await this.serverRequestHandler(method, params, id);
      this.#write({ id, result: result ?? null });
    } catch (error) {
      const code = Number.isInteger(error.code) ? error.code : -32603;
      this.#write({ id, error: { code, message: error.message } });
    }
  }

  request(method, params, timeoutMs = 60000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params) {
    this.#write({ method, params });
  }

  #rejectAll(error) {
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  threadStart({ cwd, runtimeWorkspaceRoots, environments, projectId, model, serviceTier, effort, approvalPolicy, sandbox, ephemeral = false, dynamicTools, developerInstructions, extraConfig }) {
    return this.request('thread/start', {
      cwd, runtimeWorkspaceRoots, environments, projectId, model, serviceTier, config: { model_reasoning_effort: effort, ...extraConfig }, approvalPolicy, sandbox, ephemeral,
      ...(dynamicTools?.length ? { dynamicTools } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
    });
  }

  threadResume({ threadId, runtimeWorkspaceRoots, model, serviceTier, effort, sandbox, approvalPolicy, cwd, developerInstructions, extraConfig }) {
    return this.request('thread/resume', {
      threadId, runtimeWorkspaceRoots, model, serviceTier, sandbox, approvalPolicy, cwd, developerInstructions,
      config: { model_reasoning_effort: effort, ...extraConfig },
    });
  }

  threadFork({ threadId, runtimeWorkspaceRoots, ephemeral = false, lastTurnId, beforeTurnId, cwd, model, serviceTier, effort,
    approvalPolicy, sandbox, developerInstructions, extraConfig }) {
    if (lastTurnId && beforeTurnId) throw new Error('Specify only one of lastTurnId and beforeTurnId');
    return this.request('thread/fork', {
      threadId, runtimeWorkspaceRoots, ephemeral, lastTurnId, beforeTurnId, cwd, model, serviceTier, approvalPolicy, sandbox, developerInstructions,
      ...(effort || extraConfig ? { config: { model_reasoning_effort: effort, ...extraConfig } } : {}),
    });
  }

  threadList({ cwd, limit, cursor, searchTerm }) {
    return this.request('thread/list', {
      cwd, limit, cursor, searchTerm, archived: false, sortKey: 'updated_at',
      currentAccountOnly: true, modelProviders: [], useStateDbOnly: true,
    }, 10000);
  }

  threadRead({ threadId, includeTurns = true }) {
    return this.request('thread/read', { threadId, includeTurns });
  }

  threadCompact({ threadId }) {
    return this.request('thread/compact/start', { threadId });
  }

  threadArchive({ threadId }) {
    return this.request('thread/archive', { threadId });
  }

  turnStart({ threadId, input, runtimeWorkspaceRoots, environments, model, serviceTier, effort, approvalPolicy, sandboxPolicy, cwd, outputSchema }) {
    return this.request('turn/start', {
      threadId, input: userInput(input), runtimeWorkspaceRoots, environments, model, serviceTier, effort, approvalPolicy, sandboxPolicy, cwd, outputSchema,
    });
  }

  turnSteer({ threadId, expectedTurnId, input }) {
    return this.request('turn/steer', { threadId, expectedTurnId, input: userInput(input) });
  }

  turnInterrupt({ threadId, turnId }) {
    return this.request('turn/interrupt', { threadId, turnId });
  }

  reviewStart({ threadId, target, delivery }) {
    return this.request('review/start', { threadId, target, delivery });
  }

  close() {
    const child = this.child;
    this.child = null;
    this.#rejectAll(new Error('codex app-server closed'));
    if (child) {
      child.stdin.end();
      child.kill();
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
      kill.unref();
      child.once('close', () => clearTimeout(kill));
    }
  }
}
