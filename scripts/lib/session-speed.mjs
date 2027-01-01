import { randomUUID } from 'node:crypto';

// Omitted inherits Codex's setting. Explicit null clears even a priority default.
export const serviceTier = fast => fast === undefined ? undefined : fast ? 'priority' : null;
export const isFast = tier => tier === 'priority' || tier === 'fast' ? true
  : tier === null || tier === 'default' || tier === 'standard' ? false : undefined;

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

  // Read the catalog only for the dashboard. Do not block a dispatch on it,
  // or expose the rest of the user's Codex config in a snapshot.
  async refresh(connect) {
    if (Date.now() < this.retryAt) return;
    this.loading ??= this.#read(connect).then(() => {
      this.retryAt = Date.now() + 300_000;
    }, () => {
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
    const models = new Map(data.map(m => [m.model, m]));
    const tier = config.models?.new_thread?.service_tier ?? config.service_tier;
    this.inherited = isFast(tier ?? models.get(this.model)?.defaultServiceTier ?? null);
    this.models = models;
  }

  supports(model) {
    const entry = this.models?.get(model || this.model);
    return entry?.serviceTiers?.some(t => isFast(t.id)) ?? entry?.additionalSpeedTiers?.some(isFast) ?? false;
  }

  forNewSession(model) {
    // A saved choice remains usable on daemon startup before the dashboard
    // has refreshed the catalog. Never force it onto an unknown custom model.
    return (this.models ? this.supports(model) : model === this.model) ? this.fast : undefined;
  }

  defaults() {
    if (!this.supports(this.model)) return;
    return { fast: this.fast ?? this.inherited, token: this.token };
  }

  runtime(storedFast) {
    const supported = this.models ? this.supports(this.model) : undefined;
    const value = supported === false ? false
      : typeof storedFast === 'boolean' ? storedFast : this.inherited;
    const source = supported === false ? 'unavailable'
      : typeof storedFast === 'boolean' ? 'plugin'
      : typeof this.inherited === 'boolean' ? 'codex' : 'unknown';
    return {
      value,
      source,
      inherited: this.inherited,
      supported,
      model: this.model,
      ...(supported === false && { disabledReason: `Fast mode is not supported by ${this.model}.` }),
    };
  }

  setDefault({ fast, token, threadId }) {
    if (!this.supports(this.model) || token !== this.token || threadId != null || typeof fast !== 'boolean') {
      throw new Error('Refresh the dashboard before changing the default speed.');
    }
    this.settings.setSystem('codex.fastMode', fast);
    return { fast, appliesTo: 'newSessions' };
  }
}
