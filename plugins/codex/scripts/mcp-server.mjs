import { CombineWaitClients } from './lib/combine-mcp.mjs';
import { createInterface } from 'node:readline';
import { DaemonClient } from './lib/daemon-client.mjs';
import { TOOLS, WORKER_TOOLS, callTool } from './lib/mcp-tools.mjs';

const scoped = process.argv.includes('--worker');
const token = scoped && process.env.AGENT_MUX_WORKER_TOKEN;
if (scoped && !token) throw new Error('Missing worker token.');
const daemon = new DaemonClient();
const waits = new CombineWaitClients();

async function dispatch({ id, method, params = {} }) {
  switch (method) {
    case 'initialize':
      return { protocolVersion: params.protocolVersion ?? '2025-06-18',
        serverInfo: { name: scoped ? 'agent_mux_board' : 'agent-mux', version: '0.1.0' },
        capabilities: { tools: {} } };
    case 'ping': return {};
    case 'tools/list': return { tools: scoped ? WORKER_TOOLS : TOOLS };
    case 'tools/call': {
      const call = client => callTool(client, params.name, params.arguments, token);
      return !scoped && params.name === 'combine_wait' ? waits.run(id, daemon, call) : call(daemon);
    }
    default: throw Object.assign(new Error('Unknown method'), { code: -32601 });
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => waits.close());
input.on('line', async line => {
  const reply = { jsonrpc: '2.0', id: null };
  try {
    const request = JSON.parse(line);
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      throw Object.assign(new Error('Invalid request'), { code: -32600 });
    }
    if (request.id === undefined) {
      if (request.method === 'notifications/cancelled') waits.cancel(request.params?.requestId);
      return;
    }
    reply.id = request.id;
    reply.result = await dispatch(request);
  } catch (error) {
    reply.error = { code: error.code ?? (error instanceof SyntaxError ? -32700 : -32603), message: error.message };
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
});
