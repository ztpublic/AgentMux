import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveDataDir } from './config.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class DaemonClient {
  constructor({ dataDir = resolveDataDir(), daemonScriptPath } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.socketPath = path.join(this.dataDir, 'daemon.sock');
    this.daemonScriptPath = daemonScriptPath ?? decodeURIComponent(new URL('../daemon.mjs', import.meta.url).pathname);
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

  async #ensureRunning() {
    const deadline = Date.now() + 6000;
    let delay = 25;
    let spawned = false;
    while (!this.closed && Date.now() < deadline) {
      if (this.launchError) throw this.launchError;
      try {
        return await this.#connect(deadline - Date.now());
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
    const id = this.nextId++;
    const line = JSON.stringify({ id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      if (this.closed || !socket.writable) return reject(new Error('Swarm daemon disconnected'));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (!this.pending.size) socket.unref();
        reject(new Error(`Daemon RPC timed out on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { socket, resolve, reject, timer });
      socket.ref();
      socket.write(line);
    });
  }

  close() {
    this.closed = true;
    this.socket?.destroy();
  }
}
