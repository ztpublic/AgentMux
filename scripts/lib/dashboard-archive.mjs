import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';
import { StateStore } from './state-store.mjs';

// A board preference for an exact turn, never a Codex thread/archive request.
// A new turn, pending delivery, or open question always takes precedence.
function eligible(row) {
  return !!row.threadId && !!row.turnId && !row.question &&
    !row.control?.canInterrupt && !row.control?.hasQueuedMentions &&
    ['waiting', 'cancelled', 'failed', 'ended', 'aborted', 'completed'].includes(row.status) &&
    (!row.dispatch || ['ended', 'aborted'].includes(row.dispatch.phase)) &&
    (row.source !== 'desktop' || !row.issue);
}

function read(file) {
  try {
    const marks = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!marks || typeof marks !== 'object' || Array.isArray(marks) ||
        Object.values(marks).some(turn => typeof turn !== 'string')) throw new Error('Invalid archive.');
    return marks;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot read dashboard archive. No sessions were changed.');
  }
}

const archiveFile = dataDir => path.join(dataDir, 'dashboard-archive.json');

export function markArchived(dataDir, rows) {
  let marks;
  try { marks = read(archiveFile(dataDir)); }
  catch (error) { return { archiveCount: 0, archiveWarning: error.message }; }
  let archiveCount = 0;
  for (const row of rows) {
    if (!row.control || !eligible(row)) continue;
    row.control.canArchive = true;
    if (marks[row.threadId] === row.turnId) {
      row.control.archived = true;
      archiveCount++;
    }
  }
  return { archiveCount };
}

// Allow a newly loaded board to work with a still-busy pre-archive daemon.
// That daemon only sends the current page. Never restart it to change a view.
export function archivePage(dataDir, snapshot, archived) {
  if (snapshot.archiveCount !== undefined || !dataDir || snapshot.sessionWarning) return;
  const desktop = snapshot.desktop?.sessions ?? [];
  const managed = snapshot.managedSessions ?? [];
  Object.assign(snapshot, markArchived(dataDir, [...desktop, ...managed]));
  const selected = row => !!row.control?.archived === !!archived;
  const member = row => row.board === 'native' && row.swarmId === snapshot.swarm?.swarmId;
  if (snapshot.desktop) snapshot.desktop.sessions = desktop.filter(selected);
  snapshot.managedSessions = managed.filter(row => member(row) || selected(row));
  snapshot.sessionCount = desktop.filter(selected).length + managed.filter(row => !member(row) && selected(row)).length;
}

export async function changeArchive(client, args) {
  const { items, archive, ...scope } = args;
  if (!items.length || items.length > 100 || new Set(items.map(item => item.threadId)).size !== items.length) {
    throw new Error('Select 1–100 different sessions.');
  }
  const snapshot = await client.call('uiSnapshot', { ...scope, archived: !archive });
  archivePage(client.dataDir, snapshot, !archive);
  const rows = [...(snapshot.managedSessions ?? []), ...(snapshot.desktop?.sessions ?? [])];
  const store = new StateStore(client.dataDir);
  return store.withLock('dashboard-archive', () => {
    const file = archiveFile(store.dataDir);
    const marks = read(file);
    for (const { threadId, turnId, token } of items) {
      const row = rows.find(r => r.threadId === threadId && r.control?.token === token);
      if (!token || !row || !eligible(row) || row.turnId !== turnId || (marks[threadId] === turnId) === archive) {
        throw new Error('A session changed or is busy. Refresh and select it again.');
      }
      if (archive) marks[threadId] = turnId;
      else delete marks[threadId];
    }
    atomicWrite(file, JSON.stringify(marks));
    return { count: items.length, archived: archive };
  });
}
