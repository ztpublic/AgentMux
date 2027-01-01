import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const asyncLocks = new Set();

export function validateSwarmId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid swarm ID');
  return id;
}

export function sanitizeName(name) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(name)) {
    throw new Error('Invalid worker name. Use 1–32 letters, digits, underscores or hyphens.');
  }
  const normalized = name.toLowerCase();
  if (['all', 'coordinator'].includes(normalized)) throw new Error(`Reserved worker name: ${normalized}`);
  return normalized;
}

// Only the daemon writes sessions, swarms and boards. Its startup and the
// separate MCP clients writing project notes need cross-process locks.
export class StateStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    for (const dir of ['', 'locks', 'sessions', 'swarms', 'combine']) {
      fs.mkdirSync(path.join(this.dataDir, dir), { recursive: true, mode: 0o700 });
    }
  }

  file(kind, id) {
    return path.join(this.dataDir, kind, validateSwarmId(id) + '.json');
  }

  load(kind) {
    return fs.readdirSync(path.join(this.dataDir, kind)).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(fs.readFileSync(path.join(this.dataDir, kind, name), 'utf8')));
  }

  save(kind, id, value) {
    atomicWrite(this.file(kind, id), JSON.stringify(value) + '\n');
  }

  withLock(lockName, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(lockName)) throw new Error('Invalid lock name');
    const dir = path.join(this.dataDir, 'locks', lockName + '.lock');
    const deadline = Date.now() + timeoutMs;
    // A local async owner needs the event loop to run its finally handler.
    if (asyncLocks.has(dir)) {
      if (timeoutMs <= 0) throw new Error(`Timed out acquiring lock: ${lockName}`);
      return new Promise(resolve => setTimeout(resolve, Math.min(10, timeoutMs))).then(() =>
        this.withLock(lockName, fn, { timeoutMs: deadline - Date.now(), staleMs }));
    }
    const stat = () => fs.statSync(dir, { throwIfNoEntry: false });
    for (;;) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = stat();
        if (existing && Date.now() - existing.mtimeMs > staleMs && stat()?.ino === existing.ino) {
          fs.rmSync(dir, { recursive: true, force: true });
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`Timed out acquiring lock: ${lockName}`);
        Atomics.wait(sleeper, 0, 0, Math.min(15, remaining));
      }
    }
    const owner = stat();
    const release = () => {
      asyncLocks.delete(dir);
      if (owner && stat()?.ino === owner.ino) fs.rmSync(dir, { recursive: true, force: true });
    };
    let deferred = false;
    try {
      const result = fn();
      if (typeof result?.then === 'function') {
        deferred = true;
        asyncLocks.add(dir);
        return Promise.resolve(result).finally(release);
      }
      return result;
    } finally {
      if (!deferred) release();
    }
  }
}
