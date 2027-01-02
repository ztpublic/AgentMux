import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Each process serves exactly one transaction. No worker can inherit another
// worker's MCP bindings, permission mode, cwd, unconsumed output or cancellation.
export async function withAcp({ launch, permission, label, workspace, signal, mode = 'readonly', onEvent = () => {} }, operation) {
  signal?.throwIfAborted();
  if (!path.isAbsolute(workspace)) throw new Error('Expected an absolute workspace.');
  const cwd = realpathSync(workspace);
  const child = launch(cwd, mode);
  const exited = new Promise(resolve => child.once('close', resolve));
  const client = { cwd, call, onUpdate() {} };
  let seq = 0, pending, failure, diagnostics = '';

  function send(frame) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  // ACP client requests are sequential. Agent requests (including approvals)
  // use an independent ID space and must still be answered while prompting.
  function call(method, params) {
    signal?.throwIfAborted();
    if (failure) throw failure;
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = method === 'session/prompt' ? null :
        setTimeout(() => fail(new Error(label + ' timed out on ' + method)), 45_000);
      pending = { id, resolve, reject, timer, method };
      send({ method, params, id });
    });
  }

  function fail(error) {
    failure ??= error;
    clearTimeout(pending?.timer);
    pending?.reject(failure);
    pending = null;
  }

  function abort() {
    if (pending?.method === 'session/prompt' && child.stdin.writable) {
      send({ method: 'session/cancel', params: { sessionId: client.sessionId } });
    }
    fail(signal.reason);
  }

  child.stderr.setEncoding('utf8').on('data', text => { diagnostics = (diagnostics + text).slice(-1000); });
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', fail);
  child.once('close', (code, reason) => fail(new Error(`${label} acp exited (${reason ?? code}). ${diagnostics.trim()}`)));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('error', fail).on('line', line => {
    if (!line.trim() || failure) return;
    try {
      const { id, method, params, error, result } = JSON.parse(line);
      if (method && id != null) {
        if (method === 'session/request_permission') {
          send({ id, result: permission(params, client.sessionId, client.boardEnabled, event => {
            if (event.status === 'denied') client.denied = event.name || 'tool';
            onEvent(event);
          }) });
        } else send({ id, error: { code: -32601, message: 'Unsupported ACP client request' } });
      } else if (method === 'session/update' && client.sessionId && params.sessionId === client.sessionId) {
        client.onUpdate(params.update);
      } else if (pending && pending.id === id && !method) {
        clearTimeout(pending.timer);
        if (error) pending.reject(new Error(`${label} ${pending.method}: ${error.message}`));
        else pending.resolve(result);
        pending = null;
      }
    } catch (error) { fail(error); }
  });

  signal?.addEventListener('abort', abort, { once: true });
  try {
    const init = await call('initialize', {
      protocolVersion: 1, clientInfo: { name: 'agent-mux', version: '0.2.0' }, clientCapabilities: {},
    });
    if (init?.protocolVersion !== 1) throw new Error('Expected ' + label + ' ACP protocol version 1.');
    return await operation(client, init);
  } finally {
    signal?.removeEventListener('abort', abort);
    child.stdin.end();
    const term = setTimeout(() => child.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(term);
    clearTimeout(kill);
  }
}
