import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';

// An inexpensive per-conversation marker keeps hooks out of report contents.
// Only the daemon writes markers. A dead daemon cannot keep a conversation locked.
function directory(root, conversation) {
  if (typeof conversation !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(conversation)) return null;
  return path.join(root, 'waiting', conversation);
}

export function setWaiting(root, conversation, combineId, waiting) {
  const dir = directory(root, conversation);
  if (!dir) return;
  const file = path.join(dir, combineId);
  if (waiting) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWrite(file, String(process.pid));
  } else {
    fs.rmSync(file, { force: true });
  }
}

export function waitingCombineId(dataDir, conversation) {
  const dir = directory(path.join(dataDir, 'combine'), conversation);
  if (!dir || !fs.existsSync(dir)) return;
  for (const id of fs.readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    try {
      const pid = Number(fs.readFileSync(path.join(dir, id), 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      process.kill(pid, 0);
      return id;
    } catch { /* Finished, or the daemon exited. */ }
  }
}
