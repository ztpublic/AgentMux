import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveDataDir } from './config.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fingerprintCache = new Map();

export function daemonFingerprint(daemonScriptPath) {
  const resolved = path.resolve(daemonScriptPath);
  if (fingerprintCache.has(resolved)) return fingerprintCache.get(resolved);
  const hash = createHash('sha256');
  const addFile = file => {
    hash.update(path.relative(path.dirname(resolved), file));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  };
  addFile(resolved);
  const libDir = path.join(path.dirname(resolved), 'lib');
  if (fs.statSync(libDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of fs.readdirSync(libDir).filter(f => f.endsWith('.mjs')).sort()) {
      addFile(path.join(libDir, name));
    }
  }
  const digest = hash.digest('hex').slice(0, 16);
  fingerprintCache.set(resolved, digest);
  return digest;
}

function readDaemonPid(dataDir) {
  try {
    const pid = Number(fs.readFileSync(path.join(dataDir, 'daemon.pid'), 'utf8'));
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export class DaemonClient {
  constructor({ dataDir = resolveDataDir(), daemonScriptPath } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.socketPath = path.join(this.dataDir, 'daemon.sock');
    this.daemonScriptPath = daemonScriptPath ?? decodeURIComponent(new URL('../daemon.mjs', import.meta.url).pathname);
    this.fingerprint = daemonFingerprint(this.daemonScriptPath);
    this.nextId = 1;
    this.pending = new Map();
    this.socket = null;
    this.connecting = null;
    this.closed = false;
  }

  #spawnDaemon() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const log = fs.openSync(path.join(this.dataDir, 'daemon.log'), 'a', 0o600);
    try {
      const child = spawn(process.execPath, [this.daemonScriptPath, `--data-dir=${this.dataDir}`], {
        detached: true, stdio: ['ignore', log, log],
      });
      child.once('error', error => { this.launchError = error; });
      child.unref();
    } finally {
      fs.closeSync(log);
    }
  }

  #connect(remaining) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const timer = setTimeout(() => socket.destroy(new Error('Daemon connection timed out')), remaining);
      let buffer = '';
      let connected = false;
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        clearTimeout(timer);
        if (this.closed) return socket.destroy(new Error('Daemon client closed'));
        connected = true;
        this.socket = socket;
        resolve(socket);
      });
      socket.on('data', chunk => {
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let response;
          try {
            response = JSON.parse(line);
          } catch {
            socket.destroy(new Error('Invalid JSON from swarm daemon'));
            return;
          }
          const call = this.pending.get(response?.id);
          if (call?.socket !== socket) continue;
          this.pending.delete(response.id);
          clearTimeout(call.timer);
          if (response.error) {
            call.reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
          } else {
            call.resolve(response.result);
          }
        }
        if (!this.pending.size) socket.unref();
      });
      const disconnect = error => {
        clearTimeout(timer);
        if (!connected) reject(error);
        if (this.socket === socket) this.socket = null;
        // A mutating request might already have executed. Never replay it blindly.
        for (const [id, call] of this.pending) {
          if (call.socket !== socket) continue;
          this.pending.delete(id);
          clearTimeout(call.timer);
          call.reject(error);
        }
      };
      socket.on('error', disconnect);
      socket.once('close', () => disconnect(new Error('Swarm daemon disconnected')));
    });
  }

  #sendOnSocket(socket, method, params, timeoutMs) {
    const id = this.nextId++;
    const line = JSON.stringify({ id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      if (this.closed || !socket.writable) return reject(new Error('Swarm daemon disconnected'));
      const timer = method === 'combineWait' ? null : setTimeout(() => {
        this.pending.delete(id);
        if (!this.pending.size) socket.unref();
        reject(new Error(`Daemon RPC timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { socket, resolve, reject, timer });
      socket.ref();
      socket.write(line);
    });
  }

  async #maybeUpgradeStaleDaemon(socket, deadline) {
    let health;
    try {
      health = await this.#sendOnSocket(socket, 'health', {}, Math.min(1500, Math.max(200, deadline - Date.now())));
    } catch {
      return false;
    }
    if (!health?.ok || health.fingerprint === this.fingerprint) return false;
    if (health.activeWorkers > 0) return false;
    let stopping = false;
    try {
      const res = await this.#sendOnSocket(socket, 'drainIfIdle', {}, Math.min(1500, Math.max(200, deadline - Date.now())));
      stopping = Boolean(res?.draining);
    } catch (error) {
      // Older daemons do not implement drainIfIdle; safely SIGTERM only if idle and still owning daemon.pid.
      if (error.code === -32601 && Number.isSafeInteger(health.pid) && health.pid > 1 &&
          readDaemonPid(this.dataDir) === health.pid) {
        try {
          process.kill(health.pid, 'SIGTERM');
          stopping = true;
        } catch (killErr) {
          if (killErr.code === 'ESRCH') stopping = true;
        }
      }
    }
    if (!stopping) return false;
    if (this.socket === socket) this.socket = null;
    socket.destroy();
    const waitUntil = Math.min(deadline, Date.now() + 3000);
    while (!this.closed && Date.now() < waitUntil) {
      const socketExists = fs.lstatSync(this.socketPath, { throwIfNoEntry: false });
      const stillAlive = Number.isSafeInteger(health.pid) && health.pid > 1 && pidAlive(health.pid);
      if (!socketExists && !stillAlive) break;
      await sleep(Math.min(40, Math.max(1, waitUntil - Date.now())));
    }
    return true;
  }

  async #ensureRunning() {
    const deadline = Date.now() + 6000;
    let delay = 25;
    let spawned = false;
    let upgraded = false;
    while (!this.closed && Date.now() < deadline) {
      if (this.launchError) throw this.launchError;
      try {
        const socket = await this.#connect(deadline - Date.now());
        if (!spawned && !upgraded && await this.#maybeUpgradeStaleDaemon(socket, deadline)) {
          upgraded = true;
          delay = 25;
          continue;
        }
        return socket;
      } catch (error) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
        if (!spawned && !this.closed) {
          this.#spawnDaemon();
          spawned = true;
        }
        await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
        delay = Math.min(delay * 2, 400);
      }
    }
    if (this.closed) throw new Error('Daemon client closed');
    throw new Error(`Swarm daemon did not start within 6s. See ${path.join(this.dataDir, 'daemon.log')}`);
  }

  async call(method, params = {}, { timeoutMs = 310000 } = {}) {
    if (this.closed) throw new Error('Daemon client closed');
    let socket = this.socket;
    if (!socket?.writable || socket.readableEnded) {
      if (!this.connecting) {
        this.launchError = null;
        this.connecting = this.#ensureRunning().finally(() => { this.connecting = null; });
      }
      socket = await this.connecting;
    }
    try {
      return await this.#sendOnSocket(socket, method, params, timeoutMs);
    } catch (error) {
      if (error.code === -32601 && !this.closed && this.socket === socket) {
        if (await this.#maybeUpgradeStaleDaemon(socket, Date.now() + 6000)) {
          if (!this.connecting) {
            this.launchError = null;
            this.connecting = this.#ensureRunning().finally(() => { this.connecting = null; });
          }
          const next = await this.connecting;
          return this.#sendOnSocket(next, method, params, timeoutMs);
        }
      }
      throw error;
    }
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
  }
}
