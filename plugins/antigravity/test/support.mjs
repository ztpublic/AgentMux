import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const script = name => fileURLToPath(new URL('../scripts/' + name, import.meta.url));
export const model = 'gpt-6.3-astra';
export const conversation = 'test-conversation';
export const boardUri = 'ui://agent-mux/board.html';

export function fixture() {
  // Keep the Unix socket path short even on macOS and canonicalize /var, /tmp.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-')));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const env = { ...process.env, HOME: home, CODEX_HOME: path.join(home, '.codex'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
  for (const key of Object.keys(env)) {
    if (/^AGENT_MUX_|^CODEX_(THREAD|SESSION|TOOL_CALL)_ID$|^PLUGIN_DATA$|^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|CONFIG_COUNT)$/.test(key)) {
      delete env[key];
    }
  }
  fs.mkdirSync(env.CODEX_HOME, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspace);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env, encoding: 'utf8' }).trim();
  function initRepo() {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Swarm Test');
    git('config', 'user.email', 'test@localhost');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', os.devNull);
    fs.writeFileSync(path.join(workspace, 'seed.txt'), 'seed\n');
    git('add', 'seed.txt');
    git('commit', '-qm', 'seed');
  }
  return { root, dataDir, workspace, env, git, initRepo,
    remove: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }) };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
    return false;
  }
}

export async function stopDaemon(dataDir) {
  const pidFile = path.join(dataDir, 'daemon.pid');
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  if (alive(pid)) process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 200 && alive(pid); i++) await sleep(50);
  if (alive(pid)) {
    process.kill(pid, 'SIGKILL');
    assert.fail('Daemon did not exit on SIGTERM');
  }
  assert.ok(!fs.existsSync(pidFile), 'daemon.pid left behind');
  assert.ok(!fs.existsSync(path.join(dataDir, 'daemon.sock')), 'daemon.sock left behind');
}

export function startMcp({ workspace, dataDir, env }) {
  const child = spawn(process.execPath, [script('mcp-server.mjs'), '--data-dir=' + dataDir],
    { cwd: workspace, env, stdio: 'pipe' });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const fail = error => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    fail(new Error('MCP server closed (' + (signal ?? code) + ') ' + stderr));
    resolve(code);
  }));
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line);
      assert.equal(msg.jsonrpc, '2.0');
      assert.ok(pending.has(msg.id), 'unexpected MCP response id ' + msg.id);
      const call = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) call.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else call.resolve(msg.result);
    } catch (error) {
      fail(error);
    }
  });
  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  function rpc(method, params = {}) {
    const id = nextId++;
    const label = params.name ?? method;
    const timeout = ['worker_wait', 'combine_wait', 'code_review'].includes(label) ? 335000 : 130000;
    const timer = setTimeout(() => pending.get(id)?.reject(new Error(label + ' timed out. ' + stderr)), timeout);
    const request = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
    request.cancel = () => send({ method: 'notifications/cancelled', params: { requestId: id } });
    return request;
  }
  const raw = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  async function tool(name, args) {
    const response = await raw(name, args);
    assert.equal(response.content[0].type, 'text');
    assert.ok(!response.isError, name + ' failed. ' + response.content[0].text);
    assert.ok(response.structuredContent && typeof response.structuredContent === 'object');
    return response.structuredContent;
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      assert.equal(await closed, 0, stderr);
    } finally {
      clearTimeout(timer);
      await stopDaemon(dataDir);
    }
  }
  return { rpc, raw, tool, send, close };
}

export async function checkDiscovery({ rpc, send }, efforts = ['xhigh', 'max', 'ultra']) {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.serverInfo.name, 'agent-mux');
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.ok(init.capabilities.tools && init.capabilities.resources);
  send({ method: 'notifications/initialized' });
  const { tools } = await rpc('tools/list');
  const expected = [
    'swarm_create', 'worker_spawn', 'worker_wait', 'worker_steer', 'worker_fork', 'worker_result',
    'worker_cancel', 'worker_worktree', 'board_post', 'board_read', 'swarm_status', 'code_review',
    'open_board', 'ui_snapshot', 'ui_archive', 'ui_open_session', 'ui_worker_detail', 'ui_steer', 'ui_cancel', 'ui_post_board',
    'session_list', 'session_read', 'session_attach', 'session_detach', 'session_status', 'session_result', 'session_queue', 'session_question', 'session_answer',
    'swarm_add_session', 'swarm_remove_session', 'session_worktree', 'session_send',
    'session_create', 'session_set_access', 'session_fork', 'session_steer', 'session_interrupt', 'session_history', 'ui_session', 'ui_settings',
    'project_memory_read', 'project_memory_write',
    'combine_start', 'combine_claim_worktree', 'combine_submit', 'combine_wait',
    'combine_land', 'combine_cleanup',
  ];
  assert.deepEqual(tools.map(t => t.name).sort(), expected.sort());
  for (const { name, inputSchema, _meta } of tools) {
    assert.ok(('mcp_agent-mux_hub_' + name).length <= 64, name);
    assert.equal(inputSchema.type, 'object');
    assert.equal(inputSchema.additionalProperties, false);
    if (name.startsWith('ui_')) assert.deepEqual(_meta.ui.visibility, ['app']);
    if (name === 'open_board') assert.equal(_meta.ui.resourceUri, boardUri);
    if (['worker_spawn', 'worker_fork', 'code_review', 'combine_start'].includes(name)) {
      assert.deepEqual(inputSchema.properties.effort.enum, efforts);
    }
  }
  const { resources } = await rpc('resources/list');
  assert.deepEqual(resources.map(r => r.uri), [boardUri]);
  const { contents: [page] } = await rpc('resources/read', { uri: boardUri });
  assert.equal(page.mimeType, 'text/html;profile=mcp-app');
  assert.equal(page.uri, boardUri);
  assert.equal(page.text, fs.readFileSync(new URL('../ui/board.html', import.meta.url), 'utf8'));
  assert.match(page.text, /<title>AgentMux<\/title>/);
  assert.ok(Buffer.byteLength(page.text) < 512000);
}

export function checkDashboard(data, names) {
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 512000);
  assert.deepEqual(data.workers.map(w => w.name).sort(), [...names].sort());
  assert.ok(data.board.messages.length && data.board.headSeq > 0);
  assert.deepEqual(data.graph.nodes.map(n => n.id).sort(), ['coordinator', ...names].sort());
  assert.ok(data.graph.edges.some(e => e.to === 'coordinator' && e.count > 0));
}

// A mention (including worker_report) wakes worker_wait before the turn ends.
// Advance the cursor on each wakeup and require a terminal event on the right turn.
export async function waitForWorker(tool, worker, boardSince = 0, timeoutSeconds = 180) {
  const { swarmId, name, threadId, turnId } = worker;
  const messages = [];
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    assert.ok(remaining > 0, name + ' never finished');
    const result = await tool('worker_wait', {
      swarmId, workers: [name], waitFor: 'all', timeoutSeconds: remaining, boardSince,
    });
    assert.equal(result.workers.length, 1);
    const [record] = result.workers;
    assert.equal(record.threadId, threadId);
    // A board-triggered turn can be reserved before turn/start returns its ID.
    if (worker.status !== 'starting') assert.equal(record.turnId, turnId);
    assert.equal(record.name, name);
    assert.equal(result.timedOut, false, name + ' timed out at ' + record.currentStep);
    messages.push(...result.board.messages);
    if (result.reason === 'board') {
      assert.ok(result.board.headSeq > boardSince);
      boardSince = result.board.headSeq;
      continue;
    }
    assert.equal(result.reason, 'completed', record.error || name + ' did not complete');
    assert.equal(record.status, 'waiting');
    assert.ok(record.turnId);
    return { worker: record, messages, headSeq: result.board.headSeq };
  }
}

export async function checkClosed(tool, swarmId, dataDir) {
  const closed = await tool('swarm_status', { swarmId, close: true });
  assert.equal(closed.swarm.status, 'closed');
  assert.deepEqual(closed.activeWorkers, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'active-conversations.json'), 'utf8')), {});
}
