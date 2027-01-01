import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function resolveDataDir(argv = process.argv.slice(2)) {
  const flag = argv.find(arg => arg.startsWith('--data-dir='));
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.resolve(flag?.slice(11) || process.env.AGENT_MUX_DATA_DIR || path.join(home, 'agent-mux'));
}

export function getConfig() {
  return { idleShutdownMs: Number(process.env.AGENT_MUX_IDLE_MS) || 3600000 };
}

export function atomicWrite(target, data) {
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
