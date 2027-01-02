import { PROVIDERS } from './settings.mjs';

const labels = new Map(Object.entries({
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High',
  xhigh: 'Extra High', max: 'Max', ultra: 'Ultra', persistent: 'Persistent',
}));
const fallbackEfforts = {
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  antigravity: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  grok: ['low', 'medium', 'high', 'xhigh', 'max'],
};

function effortOptions(items) {
  if (!Array.isArray(items)) return [];
  const options = new Map();
  for (const item of items) {
    if (!item) continue;
    const value = typeof item === 'string' ? item : item.reasoningEffort ?? item.value;
    if (!value || typeof value !== 'string') continue;
    options.set(value, { value, label: labels.get(value) || item.name || value,
      ...(item.description && { description: item.description }) });
  }
  return [...options.values()];
}

function catalog(modelsById, inheritedModel, inheritedEffort) {
  const options = [];
  for (const { value, label, description, hidden } of modelsById.values()) {
    if (!hidden || value === inheritedModel) options.push({ value, label, ...(description && { description }) });
  }
  return { available: true, modelsById, options, inheritedModel, inheritedEffort };
}

export const isFast = tier => tier === 'priority' || tier === 'fast' ? true
  : tier === null || tier === 'default' || tier === 'standard' ? false : undefined;

export function supportsFast(model) {
  return Boolean([...(model?.serviceTiers ?? []), ...(model?.additionalSpeedTiers ?? [])]
    .some(tier => isFast(tier?.id ?? tier)));
}

export function parseCodexCatalog(config, modelsData) {
  const settings = config?.config ?? config ?? {};
  const data = modelsData?.data ?? modelsData ?? [];
  const modelsById = new Map();
  for (const item of data) {
    const { model: value, displayName, description, hidden, defaultReasoningEffort, defaultServiceTier } = item;
    if (!value) continue;
    const efforts = effortOptions(item.supportedReasoningEfforts);
    modelsById.set(value, { value, label: displayName || value, description, hidden,
      efforts, supportsEffort: efforts.length > 0, defaultEffort: defaultReasoningEffort,
      supportsFast: supportsFast(item), defaultServiceTier });
  }
  const model = settings.model || data.find(item => item.isDefault)?.model;
  const entry = modelsById.get(model);
  const effort = entry?.efforts.some(o => o.value === settings.model_reasoning_effort)
    ? settings.model_reasoning_effort : entry?.defaultEffort;
  return { ...catalog(modelsById, model, effort),
    serviceTier: settings.models?.new_thread?.service_tier ?? settings.service_tier,
    configuredEffort: settings.model_reasoning_effort };
}

const variant = /-(none|low|medium|high|xhigh|max)$/;
export const agyFamily = id => id?.replace(variant, '');
export const agyEffort = id => id?.match(variant)?.[1];
export const thoughtLevel = options => options?.find(o => o.id === 'thought_level' || o.category === 'thought_level')?.currentValue;

export function defaultAgyEffort(levels, preferred) {
  return [preferred, 'high', 'medium'].find(level => levels.includes(level)) ?? levels[0];
}

export function parseAgyCatalog({ models, configOptions }) {
  const model = configOptions?.find(o => o.id === 'model');
  const selected = models?.currentModelId || model?.currentValue;
  const current = agyFamily(selected);
  const inherited = agyEffort(selected) ?? thoughtLevel(configOptions);
  const names = new Map(model?.options?.map(o => [agyFamily(o.value), o.name]));
  const modelsById = new Map();
  for (const { modelId, name } of models?.availableModels ?? []) {
    const value = agyFamily(modelId);
    if (!value) continue;
    const level = agyEffort(modelId);
    if (!modelsById.has(value)) {
      const label = names.get(value) || name?.replace(/[\s-]+[·(]?\s*(?:none|low|medium|high|xhigh|extra high|max)\)?$/i, '') || value;
      modelsById.set(value, { value, label, efforts: [], supportsEffort: false });
    }
    if (level) modelsById.get(value).efforts.push(level);
  }
  for (const entry of modelsById.values()) {
    entry.defaultEffort = defaultAgyEffort(entry.efforts, inherited);
    entry.efforts = effortOptions(entry.efforts);
    entry.supportsEffort = entry.efforts.length > 0;
  }
  return catalog(modelsById, current, modelsById.get(current)?.defaultEffort);
}

export function parseGrokCatalog({ models, configOptions }) {
  const model = configOptions?.find(o => o.id === 'model');
  const reasoning = configOptions?.find(o => o.id === 'reasoning_effort');
  const current = models?.currentModelId || model?.currentValue;
  const modelsById = new Map();
  for (const item of models?.availableModels ?? model?.options ?? []) {
    const value = item.modelId ?? item.value;
    if (!value) continue;
    const meta = item._meta;
    const efforts = meta && meta.supportsReasoningEffort !== true && !meta.reasoningEfforts?.length
      ? [] : effortOptions(meta?.reasoningEfforts ?? reasoning?.options);
    const defaultEffort = efforts.length
      ? [meta?.reasoningEffort, Array.isArray(meta?.reasoningEfforts) ? meta.reasoningEfforts.find(e => e?.default)?.value : undefined, reasoning?.currentValue]
          .find(v => v && efforts.some(o => o.value === v)) ?? efforts[0].value
      : undefined;
    modelsById.set(value, { value, label: item.name || value, description: item.description, efforts,
      supportsEffort: efforts.length > 0, defaultEffort });
  }
  const entry = modelsById.get(current);
  return catalog(modelsById, current, entry?.supportsEffort ? reasoning?.currentValue ?? entry.defaultEffort : undefined);
}

// Never relay CLI diagnostics. They may contain raw config, paths, or credentials.
function sanitizeError(error) {
  const text = error?.message ?? '';
  if (error?.name === 'TimeoutError' || /timed? ?out/i.test(text)) return 'Model discovery timed out.';
  if (error?.code === 'ENOENT' || /ENOENT|install .*CLI/i.test(text)) return 'CLI not found. Check the installation.';
  if (/cached_token|authentication required|sign in|login/i.test(text)) return 'Authentication required. Sign in to the CLI.';
  return 'Unable to read models from the CLI.';
}

const sources = { default: 'Plugin', env: 'Env', codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok' };

function effective(stored, inherited, source, label, info) {
  const value = stored ?? inherited;
  const inheritedLabel = label(inherited);
  return { value, valueLabel: label(value), source: stored != null ? 'plugin' : source,
    inherited, inheritedLabel, inheritLabel: sources[source] + ' default' + (inheritedLabel ? ' (' + inheritedLabel + ')' : ''),
    supported: undefined, options: undefined, strictOptions: false, disabledReason: undefined, warning: undefined, ...info };
}

export class ProviderCatalog {
  constructor({ host, settings, config = {}, probes = {}, env = () => process.env }) {
    this.host = host;
    this.settings = settings;
    this.config = config;
    this.probes = probes;
    this.env = env;
    this.cache = new Map();
    this.pending = new Map();
  }

  async refresh(provider, { force = false } = {}) {
    if (this.pending.has(provider)) return this.pending.get(provider);
    const cached = this.cache.get(provider);
    if (!force && Date.now() < cached?.retryAt) return cached;
    const loading = this.#read(provider, force).then(result => {
      result.retryAt = Date.now() + (result.available ? 300_000 : 30_000);
      this.cache.set(provider, result);
      return result;
    }).finally(() => this.pending.delete(provider));
    this.pending.set(provider, loading);
    return loading;
  }

  refreshAll({ force = false } = {}) {
    return Promise.allSettled(PROVIDERS.map(provider => this.refresh(provider, { force })));
  }

  async #read(provider, force) {
    try {
      const signal = AbortSignal.timeout(provider === 'codex' ? 3500 : 6000);
      const timeout = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const raw = await Promise.race([this.probes[provider]?.(signal, { force }), timeout]);
      if (!raw) throw new Error('CLI unavailable');
      const result = provider === 'codex' ? parseCodexCatalog(raw.config, raw.data)
        : provider === 'antigravity' ? parseAgyCatalog(raw) : parseGrokCatalog(raw);
      if (!result.modelsById.size) throw new Error('Empty catalog');
      return result;
    } catch (error) {
      return { available: false, error: sanitizeError(error) };
    }
  }

  #defaults(provider, field) {
    const env = this.env();
    const model = field === 'model';
    const plugin = provider === 'codex' && this.host === 'antigravity';
    const generic = model ? env.AGENT_MUX_MODEL : env.AGENT_MUX_DEFAULT_EFFORT;
    const prefix = provider === 'antigravity' ? 'AGY' : provider.toUpperCase();
    const override = plugin ? generic : env['AGENT_MUX_' + prefix + '_' + field.toUpperCase()] ||
      (provider === 'antigravity' && this.host === 'codex' && generic);
    if (override) return [override, 'env'];
    if (plugin) return [model ? this.config.defaultModel ?? 'gpt-6.3-astra' : this.config.defaultEffort ?? 'xhigh', 'default'];
    const data = this.cache.get(provider);
    return [model ? data?.inheritedModel : data?.inheritedEffort, provider];
  }

  effectiveModel(provider, values = this.settings?.getAll()) {
    return values?.[provider]?.model ?? this.#defaults(provider, 'model')[0];
  }

  supportsCodexFast(model) {
    const data = this.cache.get('codex');
    return data?.modelsById?.get(model ?? this.effectiveModel('codex'))?.supportsFast;
  }

  runtime(values = this.settings?.getAll()) {
    const runtime = {};
    for (const provider of PROVIDERS) {
      const data = this.cache.get(provider);
      const live = data?.available;
      const status = { providerStatus: live ? 'available' : data ? 'unavailable' : 'unknown', providerError: data?.error };
      const saved = values?.[provider] ?? {};
      const [model, modelSource] = this.#defaults(provider, 'model');
      const selected = this.effectiveModel(provider, values);
      const family = id => provider === 'antigravity' ? agyFamily(id) : id;
      const entry = data?.modelsById?.get(family(selected));
      const modelLabel = id => data?.modelsById?.get(family(id))?.label || id;
      // A CLI or a previously saved override can name a concrete agy variant.
      // Keep it selectable only when the CLI actually advertised that suffix.
      const suffix = provider === 'antigravity' && agyEffort(selected);
      const variant = suffix && entry?.efforts.find(opt => opt.value === suffix);
      const modelOptions = variant ? [...data.options, { value: selected, label: entry.label + ' · ' + variant.label }] : data?.options;
      const modelInfo = effective(saved.model, model, modelSource, modelLabel, {
        ...status, options: modelOptions, strictOptions: !!modelOptions?.length, supported: live || undefined,
      });
      if (live && saved.model && (!entry || (suffix && !variant))) modelInfo.warning = 'The saved model is missing from the CLI catalog.';
      runtime[provider + '.model'] = modelInfo;

      let [effort, effortSource] = this.#defaults(provider, 'effort');
      if (effortSource === provider && entry) {
        if (provider === 'antigravity') effort = agyEffort(selected) ?? entry.defaultEffort;
        else if (selected !== data.inheritedModel) {
          effort = entry.efforts.some(o => o.value === data.configuredEffort) ? data.configuredEffort : entry.defaultEffort;
        }
        if (effort && entry.efforts.length && !entry.efforts.some(o => o.value === effort)) {
          effort = entry.defaultEffort;
        }
      }
      const options = live ? entry?.efforts ?? [] : effortOptions(fallbackEfforts[provider]);
      const supported = live ? !!entry?.supportsEffort : undefined;
      const effortInfo = effective(saved.effort, effort, effortSource, id => labels.get(id) || id, {
        ...status, model: selected, options, supported, strictOptions: !!live,
        disabledReason: supported === false ? 'Thinking effort is not configurable for ' + (modelLabel(selected) || 'this model') + '.' : undefined,
      });
      if (supported === false && saved.effort == null) {
        Object.assign(effortInfo, { value: undefined, valueLabel: undefined, source: 'unavailable' });
      }
      if (saved.effort && live && !options.some(o => o.value === saved.effort)) {
        effortInfo.warning = 'Saved thinking effort "' + saved.effort + '" is not supported by ' +
          (modelLabel(selected) || 'this model') + '. Reset it or choose a different model.';
      } else if (effortSource === 'env' && !saved.effort && live && effort && !options.some(o => o.value === effort)) {
        effortInfo.warning = 'The environment override for thinking effort "' + effort + '" is not supported by ' +
          (modelLabel(selected) || 'this model') + '. Change the environment setting or choose a different model.';
      }
      runtime[provider + '.effort'] = effortInfo;

      if (provider === 'codex') {
        const supported = entry?.supportsFast;
        const inherited = live ? isFast(data.serviceTier ?? entry?.defaultServiceTier ?? null) : undefined;
        const fast = effective(saved.fastMode, inherited, 'codex', value => value == null ? undefined : value ? 'Fast' : 'Standard',
          { ...status, model: selected, supported });
        if (supported === false) Object.assign(fast, { value: false, valueLabel: 'Standard', source: 'unavailable',
          disabledReason: 'Fast mode is not supported by ' + selected + '.' });
        runtime['codex.fastMode'] = fast;
      }
    }
    return runtime;
  }
}
