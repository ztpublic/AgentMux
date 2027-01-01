import { waitingCombineId } from './lib/combine-guard.mjs';
import { readFileSync } from 'node:fs';
import { resolveDataDir } from './lib/config.mjs';
import { StateStore } from './lib/state-store.mjs';
import { sidecarReady } from './lib/session-bridge.mjs';

async function stop(payload) {
  if (payload.continuationActive === true) return;
  const conversation = payload.rootConversationId || payload.conversationId;
  if (!conversation) return;
  const dataDir = resolveDataDir([]);
  // Combine subagents wake their coordinator when they finish. A foreground
  // swarm must not redirect that pause into unrelated work.
  if (waitingCombineId(dataDir, conversation)) return;
  const store = new StateStore(dataDir);
  const active = await store.getConversationActive(conversation);
  // Background swarms have no foreground pointer. If the Sidecar goes
  // offline they still need the original wait-for-workers fallback.
  const ids = new Set(active ? [active.swarmId] : []);
  for (const swarm of store.listSwarms({ hostConversationId: conversation, status: 'active' })) {
    ids.add(swarm.swarmId);
  }
  const running = [];
  for (const id of ids) {
    if (store.getSwarm(id)?.background && sidecarReady(store)) continue;
    const workers = Object.values(store.getWorkers(id)).filter(w => w.status === 'working' || w.status === 'starting');
    if (workers.length) running.push(`${id} (${workers.map(w => w.name).join(', ')})`);
  }
  const independent = sidecarReady(store) ? [] : store.listSessions({ hostConversationId: conversation, swarmId: null })
    .filter(s => ['starting', 'working'].includes(s.status));
  if (!running.length && !independent.length) return;
  process.stdout.write(JSON.stringify({
    decision: 'continue',
    reason: independent.length
      ? 'The Sidecar is offline. Check session_status and wait for running sessions before finishing.' +
        (running.length ? ' Also use worker_wait for ' + running.join(', ') + '.' : '')
      : `AgentMux workers are still running in ${running.join(', ')}. Call worker_wait on agent-mux_hub to collect their results (or worker_cancel to stop them) before finishing.`,
  }));
}

try {
  await stop(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  // Without reliable state, allow the conversation to finish.
}
