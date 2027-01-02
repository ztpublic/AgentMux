import { randomUUID } from 'node:crypto';
import { isFast, supportsFast } from './provider-catalog.mjs';

// Omitted inherits Codex's setting. Explicit null clears even a priority default.
export const serviceTier = fast => fast === undefined ? undefined : fast ? 'priority' : null;
export { isFast };

// The plugin default is sampled once at creation from SettingsStore. A session's
// own preference lives with its worker so membership changes and daemon restarts preserve it.
export class SessionSpeed {
  constructor(settings, model) {
    this.settings = settings;
    this.model = model;
    this.token = randomUUID();
  }

  get fast() {
    const value = this.settings.get('codex.fastMode');
    return typeof value === 'boolean' ? value : undefined;
  }

  get inherited() {
    return this.runtime().inherited;
  }

  // Read the catalog only for the dashboard. Do not block a dispatch on it,
  // or expose the rest of the user's Codex config in a snapshot.
  async refresh(connect, { force = false } = {}) {
    if (this.loading) return this.loading;
    if (!force && Date.now() < this.retryAt) return;
    this.loading = this.#read(connect).then(() => {
      this.error = undefined;
      this.retryAt = Date.now() + 300_000;
    }, error => {
      this.error = error;
      this.models = this.codexData = undefined;
      this.retryAt = Date.now() + 30_000;
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  async #read(connect) {
    const client = await connect();
    const [{ config }, { data }] = await Promise.all([
      client.request('config/read', { includeLayers: false }, 3000),
      client.request('model/list', { limit: 100 }, 3000),
    ]);
    if (!data.length) throw new Error('Empty Codex model catalog.');
    this.models = new Map(data.map(m => [m.model, m]));
    this.codexData = { config, data };
  }

  effectiveModel(model) {
    return model || this.settings.get('codex.model') || this.model;
  }

  supports(model) {
    return supportsFast(this.models?.get(this.effectiveModel(model)));
  }

  forNewSession(model) {
    // A saved choice remains usable on daemon startup before the dashboard
    // has refreshed the catalog. Never force it onto an unknown custom model.
    const effective = this.effectiveModel(model);
    return (this.models ? this.supports(effective) : effective === this.effectiveModel()) ? this.fast : undefined;
  }

  defaults() {
    const info = this.runtime(this.fast);
    if (info.supported) return { fast: info.value, token: this.token };
  }

  runtime(storedFast, model) {
    const effective = this.effectiveModel(model);
    const config = this.codexData?.config;
    const tier = config?.models?.new_thread?.service_tier ?? config?.service_tier;
    const inherited = this.models ? isFast(tier ?? this.models.get(effective)?.defaultServiceTier ?? null) : undefined;
    const supported = this.models ? this.supports(effective) : undefined;
    const value = supported === false ? false
      : typeof storedFast === 'boolean' ? storedFast : inherited;
    const source = supported === false ? 'unavailable'
      : typeof storedFast === 'boolean' ? 'plugin'
      : typeof inherited === 'boolean' ? 'codex' : 'unknown';
    return {
      value,
      source,
      inherited,
      supported,
      model: effective,
      ...(supported === false && { disabledReason: `Fast mode is not supported by ${effective}.` }),
    };
  }

  setDefault({ fast, token, threadId }) {
    if (!this.supports() || token !== this.token || threadId != null || typeof fast !== 'boolean') {
      throw new Error('Refresh the dashboard before changing the default speed.');
    }
    this.settings.setSystem('codex.fastMode', fast);
    return { fast, appliesTo: 'newSessions' };
  }
}
