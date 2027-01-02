import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, getConfig, resolveDataDir } from './lib/config.mjs';
import { daemonFingerprint } from './lib/daemon-client.mjs';
import { StateStore } from './lib/state-store.mjs';
import { SwarmController } from './lib/controller.mjs';

const dataDir = path.resolve(resolveDataDir());
const config = getConfig();
const fingerprint = daemonFingerprint(fileURLToPath(import.meta.url));
const socketPath = path.join(dataDir, 'daemon.sock');
const pidPath = path.join(dataDir, 'daemon.pid');
const store = new StateStore(dataDir, config);
const methods = new Set([
  'health', 'workerTool', 'drainIfIdle', 'swarmCreate', 'swarmStatus', 'workerSpawn', 'workerWait', 'workerSteer',
  'workerFork', 'workerResult', 'workerCancel', 'workerWorktree', 'boardPost', 'boardRead',
  'codeReview', 'uiSnapshot', 'uiOpenSession', 'uiSettings', 'uiWorkerDetail',
  'swarmAddSession', 'swarmRemoveSession', 'sessionWorktree',
  'sessionCreate', 'sessionSetAccess', 'sessionFork', 'sessionSteer', 'sessionInterrupt', 'sessionHistory', 'uiSession',
  'sessionList', 'sessionRead', 'sessionAttach', 'sessionDetach', 'sessionStatus', 'sessionResult', 'sessionQueue', 'sessionQuestion', 'sessionAnswer',
  'combineStart', 'combineClaimWorktree', 'combineSubmit', 'combineWait', 'combineLand', 'combineCleanup',
]);

function readPid() {
  try {
    return Number(fs.readFileSync(pidPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Probe the existing listener directly. Using DaemonClient here would spawn
// another daemon while the startup lock is held.
function probe() {
  return new Promise(resolve => {
    const socket = net.createConnection(socketPath);
    const finish = healthy => {
      resolve(healthy);
      socket.destroy();
    };
    let data = '';
    socket.setTimeout(1000, () => finish(false));
    socket.setEncoding('utf8');
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.once('connect', () => socket.write('{"id":1,"method":"health","params":{}}\n'));
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      try {
        finish(JSON.parse(data.split('\n')[0]).result?.ok === true);
      } catch {
        finish(false);
      }
    });
  });
}

const clients = new Set();
let controller;
let timer;
let lastActivity = Date.now();
let inFlight = 0;
let stopping = false;

async function dispatch(line, signal) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return { id: null, error: { code: -32700, message: 'Parse error' } };
  }
  const { id, method, params = {} } = request ?? {};
  if (id === undefined || typeof method !== 'string') {
    return { id: id ?? null, error: { code: -32600, message: 'Invalid request' } };
  }
  if (!methods.has(method)) return { id, error: { code: -32601, message: `Unknown method: ${method}` } };
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { id, error: { code: -32602, message: 'Invalid params' } };
  }
  inFlight++;
  lastActivity = Date.now();
  try {
    if (method === 'health') return { id, result: { ...controller.health(), fingerprint } };
    if (method === 'drainIfIdle') {
      const status = controller.health();
      const idle = !stopping && inFlight === 1 && !status.activeWorkers && !controller.waiters.size && !controller.combine.waiters.size;
      if (idle) setImmediate(shutdown);
      return { id, result: { draining: idle, pid: process.pid, activeWorkers: status.activeWorkers } };
    }
    const owner = method.startsWith('combine') ? controller.combine : controller;
    return { id, result: await (method === 'combineWait' ? owner.combineWait(params, signal) : owner[method](params)) };
  } catch (error) {
    return { id, error: { code: error.code ?? -32000, message: error.message } };
  } finally {
    inFlight--;
    lastActivity = Date.now();
  }
}

const server = net.createServer(socket => {
  clients.add(socket);
  socket.setEncoding('utf8');
  socket.on('error', () => socket.destroy());
  const connection = new AbortController();
  socket.once('close', () => {
    connection.abort();
    clients.delete(socket);
  });
  let buffer = '';
  socket.on('data', chunk => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      // A workerWait on this connection must not block a subsequent steer.
      dispatch(line, connection.signal).then(response => {
        if (socket.writable) socket.write(JSON.stringify(response) + '\n');
      }).catch(error => socket.destroy(error));
    }
  });
});

function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  if (server.listening) server.close();
  for (const client of clients) client.destroy();
  try {
    controller?.close();
  } finally {
    if (readPid() === process.pid) {
      fs.rmSync(socketPath, { force: true });
      fs.rmSync(pidPath, { force: true });
    }
  }
}

async function start() {
  const previous = readPid();
  const socket = fs.lstatSync(socketPath, { throwIfNoEntry: false });
  if (socket && !socket.isSocket()) throw new Error(`Expected a Unix socket at ${socketPath}`);
  if (socket && await probe()) return;
  if (alive(previous)) throw new Error(`Daemon PID ${previous} is alive but did not answer health.`);
  if (socket) fs.unlinkSync(socketPath);
  controller = new SwarmController({ dataDir, config });
  atomicWrite(pidPath, String(process.pid) + '\n');
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    fs.chmodSync(socketPath, 0o600);
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    server.on('error', error => {
      console.error(error);
      process.exitCode = 1;
      shutdown();
    });
    timer = setInterval(() => {
      if (inFlight || controller.health().activeWorkers) lastActivity = Date.now();
      else if (Date.now() - lastActivity > config.idleShutdownMs) shutdown();
    }, 60000);
  } catch (error) {
    shutdown();
    throw error;
  }
}

await store.withLock('daemon-start', start);
