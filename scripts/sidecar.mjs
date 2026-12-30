import { resolveDataDir } from './lib/config.mjs';
import { StateStore } from './lib/state-store.mjs';
import { SessionBridge } from './lib/session-bridge.mjs';

const bridge = new SessionBridge(new StateStore(resolveDataDir()));
async function poll() {
  try {
    await bridge.tick();
  } catch (error) {
    // Agent CLI error text may include the original arguments.
    console.error('Codex session monitor failed. Check session_status for pending notifications.', error.code || error.name);
  }
  setTimeout(poll, 2000);
}
await poll();
