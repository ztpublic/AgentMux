import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../scripts/lib/daemon-client.mjs';

// Test the same plugin copy and MCP configuration a local Codex install uses.
// Isolate both Codex config and the daemon. No Codex turn or API key is needed.
export async function inCodex(test, { live = false } = {}) {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const home = mkdtempSync(path.join(tmpdir(), 'mux-'));
  const dataDir = path.join(home, 'data');
  const env = { ...process.env, CODEX_HOME: home, AGENT_MUX_DATA_DIR: dataDir };
  if (!live) {
    env.AGENT_MUX_BIN = fileURLToPath(new URL('./mock-agy.mjs', import.meta.url));
    delete env.AGENT_MUX_MODEL;
    delete env.AGENT_MUX_DEFAULT_EFFORT;
  }
  const config = { cwd: home, env };
  let child;
  try {
    execFileSync('codex', ['plugin', 'marketplace', 'add', root, '--json'], config);
    const installed = JSON.parse(execFileSync('codex', ['plugin', 'add', 'mux@agent-mux-local', '--json'], config));
    child = spawn('codex', ['app-server', '--stdio'], { ...config, stdio: ['pipe', 'pipe', 'inherit'] });
    const pending = new Map();
    let seq = 0;
    const send = body => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(new Error('Timed out on ' + method)), 120000);
      pending.set(id, ({ result, error }) => {
        pending.delete(id);
        clearTimeout(timer);
        if (error) reject(new Error(error.message));
        else resolve(result);
      });
      send({ id, method, params });
    });
    createInterface({ input: child.stdout }).on('line', line => {
      const reply = JSON.parse(line);
      if (!reply.method) pending.get(reply.id)?.(reply);
    });
    child.once('close', () => {
      for (const callback of pending.values()) callback({ error: { message: 'Codex app-server exited' } });
    });
    await rpc('initialize', { clientInfo: { name: 'agent_mux_validation', version: '0.2.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized', params: {} });
    const skills = (await rpc('skills/list', { cwds: [home] })).data[0].skills.filter(s => s.name.startsWith('mux:'));
    const { data } = await rpc('mcpServerStatus/list', {});
    const server = data.find(s => s.pluginId === installed.pluginId && s.name === 'hub');
    assert.ok(server?.serverInfo, server?.toolsError || 'Codex could not load AgentMux');
    const { data: hooks } = await rpc('hooks/list', { cwds: [home] });
    for (const event of ['userPromptSubmit', 'preToolUse', 'stop']) {
      assert.ok(hooks[0].hooks.some(h => h.pluginId === installed.pluginId && h.eventName === event), event);
    }
    const { thread } = await rpc('thread/start', { cwd: home, ephemeral: true });
    const call = async (tool, args) => {
      const result = await rpc('mcpServer/tool/call', { threadId: thread.id, server: server.name, tool, arguments: args });
      assert.ok(!result.isError, result.content[0]?.text);
      return result.structuredContent;
    };
    const readResource = uri => rpc('mcpServer/resource/read', { threadId: thread.id, server: server.name, uri });
    return await test({ home, installed, skills, server, call, readResource, hostConversationId: thread.id });
  } finally {
    if (child?.exitCode === null) {
      const exited = once(child, 'close');
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      await exited;
      clearTimeout(timer);
    }
    const daemon = new DaemonClient({ dataDir });
    if (existsSync(daemon.socketPath)) {
      const { draining } = await daemon.call('drainIfIdle');
      daemon.close();
      if (!draining) throw new Error('Test worker still active. Temporary state retained in ' + home);
    }
    rmSync(home, { recursive: true, force: true });
  }
}
