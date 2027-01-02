// Minimal stdio endpoint. ACP workers never receive the host tool catalog.
import { createInterface } from 'node:readline';
import { DaemonClient } from './lib/daemon-client.mjs';
import { dynamicTools, object, string } from './lib/worker-tools.mjs';

const daemon = new DaemonClient();
const token = process.env.AGENT_MUX_WORKER_TOKEN;
if (!token) throw new Error('Missing worker token.');
const tools = [...dynamicTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  { name: 'workspace_search', description: 'List paths or search workspace files for literal text.',
    inputSchema: object({ query: string, pathFilter: string, offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 200 } }) }];
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('close', () => daemon.close());
lines.on('line', async line => {
  const reply = { jsonrpc: '2.0', id: null };
  try {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    reply.id = id;
    if (method === 'initialize') reply.result = { protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'agent_mux_board', version: '1.0.0' } };
    else if (method === 'tools/list') reply.result = { tools };
    else if (method === 'ping') reply.result = {};
    else if (method === 'tools/call' && tools.some(t => t.name === params.name)) {
      const data = await daemon.call('workerTool', { token, name: params.name, args: params.arguments ?? {} });
      reply.result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } else reply.error = { code: -32601, message: 'Unknown worker method or tool.' };
  } catch (error) {
    reply.error = { code: -32000, message: error.message };
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
});
