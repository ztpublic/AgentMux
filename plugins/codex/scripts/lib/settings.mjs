import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';

export const SETTINGS_SCHEMA_VERSION = 1;
const MAX_SETTINGS_BYTES = 256 * 1024;
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const PROVIDERS = ['codex', 'antigravity', 'grok'];
const options = [
  { value: 'codex', label: 'GPT · Codex' },
  { value: 'antigravity', label: 'Gemini · Antigravity' },
  { value: 'grok', label: 'Grok' },
];

export function combineProviders(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > PROVIDERS.length ||
      new Set(value).size !== value.length || value.some(p => !PROVIDERS.includes(p))) {
    throw new Error('Choose two or three distinct Combine providers.');
  }
  return PROVIDERS.filter(provider => value.includes(provider));
}

export const SETTINGS_SECTIONS = Object.freeze([
  Object.freeze({
    id: 'providers',
    title: 'Subagents',
    description: 'Defaults apply to new assignments. Existing sessions keep their provider.',
  }),
  Object.freeze({
    id: 'codex',
    title: 'Codex',
    description: 'Defaults for new Codex sessions, forks, workers, and reviews started by this plugin.',
  }),
  Object.freeze({
    id: 'antigravity',
    title: 'Antigravity',
    description: 'Defaults for new Antigravity sessions, forks, workers, and reviews started by this plugin.',
  }),
  Object.freeze({
    id: 'grok',
    title: 'Grok',
    description: 'Defaults for new Grok sessions, workers, and reviews started by this plugin.',
  }),
]);

// Declarative schema registry. Add new sections and nested settings here so
// validation, patch merging, revision locking, and the Settings panel UI stay in sync.
export function providerFields(host) {
  const fallback = host === 'codex' ? 'antigravity' : 'codex';
  return [
    { key: 'providers.combine', section: 'providers', title: 'Combine',
      description: 'Choose two or three workers. Add a third before removing one.',
      type: 'stringList', ui: { control: 'multi' }, options, default: ['codex', 'antigravity'] },
    ...[
      ['swarm', 'Swarm', 'Default for each new team member.'],
      ['delegate', 'Delegate', 'Focused assignments from the coordinator.'],
      ['bot', 'Bot', 'Independent sessions and background tasks.'],
      ['review', 'Review', 'Read-only code reviews.'],
    ].map(([task, title, description]) => ({
      key: 'providers.' + task, section: 'providers', title, description, type: 'enum', options, default: fallback,
    })),
    ...SETTINGS_FIELDS,
  ];
}

export function chooseProvider(settings, task, override) {
  const provider = override ?? settings.get('providers.' + task);
  if (!PROVIDERS.includes(provider)) throw new Error('Unknown worker provider.');
  return provider;
}

// Effort belongs to a specific model. A per-call switch (including an agy
// variant ID) should use that model's own default unless effort is explicit.
export function providerOptions(settings, provider, { model, effort }, defaultModel) {
  const savedModel = settings?.get(provider + '.model');
  const inherit = model == null || model === (savedModel ?? defaultModel);
  return {
    model: model ?? savedModel ?? undefined,
    effort: effort ?? (inherit ? settings?.get(provider + '.effort') : undefined) ?? undefined,
  };
}

function modelFields(provider, name, effort, placeholder) {
  const inherit = provider === 'codex' ? 'Default' : name + ' default';
  const targets = provider === 'grok' ? 'sessions, workers, and reviews.' : 'sessions, forks, workers, and reviews.';
  return ['model', 'effort'].map(key => Object.freeze({
    key: provider + '.' + key, section: provider,
    title: key === 'model' ? 'Model' : 'Thinking effort',
    description: 'Default ' + name + ' ' + (key === 'model' ? key : effort) + ' for new plugin ' + targets,
    type: 'string', nullable: true, default: null, appliesTo: 'newSessions',
    constraints: Object.freeze({ minLength: 1, maxLength: key === 'model' ? 128 : 64, pattern: '^\\S+$' }),
    ui: Object.freeze({ control: 'select', ...(key === 'model' && { placeholder }), labels: Object.freeze({ inherit }) }),
  }));
}

export const SETTINGS_FIELDS = Object.freeze([
  ...modelFields('codex', 'Codex', 'reasoning effort', 'e.g. gpt-6.3-astra'),
  Object.freeze({
    key: 'codex.fastMode',
    section: 'codex',
    title: 'Fast mode',
    description: 'Use Codex priority service tier for new plugin sessions, forks, and workers.',
    hint: 'Fast mode can use more credits. Existing sessions keep their own speed.',
    type: 'boolean',
    nullable: true,
    default: null,
    appliesTo: 'newSessions',
    ui: Object.freeze({
      control: 'segmented',
      labels: Object.freeze({ inherit: 'Codex default', off: 'Standard', on: 'Fast' }),
    }),
  }),
  ...modelFields('antigravity', 'Antigravity', 'thinking level', 'e.g. gemini-4-neon'),
  ...modelFields('grok', 'Grok', 'reasoning effort', 'e.g. grok-4.7'),
]);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const clone = value => (value === undefined ? undefined : structuredClone(value));

function splitKey(key) {
  if (typeof key !== 'string' || !key) throw new Error('Invalid setting key.');
  const parts = key.split('.');
  for (const part of parts) {
    if (!part || BLOCKED_KEYS.has(part)) throw new Error(`Invalid setting key: ${key}`);
  }
  return parts;
}

export function getAtPath(root, key) {
  let cursor = root;
  for (const part of splitKey(key)) {
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

export function setAtPath(root, key, value) {
  const parts = splitKey(key);
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!Object.hasOwn(cursor, part) || !isPlainObject(cursor[part])) {
      cursor[part] = {};
    }
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = clone(value);
}

export function deleteAtPath(root, key) {
  const parts = splitKey(key);
  const trail = [];
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!isPlainObject(cursor) || !Object.hasOwn(cursor, part)) return;
    trail.push([cursor, part]);
    cursor = cursor[part];
  }
  if (!isPlainObject(cursor) || !Object.hasOwn(cursor, parts.at(-1))) return;
  delete cursor[parts.at(-1)];
  for (let i = trail.length - 1; i >= 0; i--) {
    const [parent, part] = trail[i];
    if (isPlainObject(parent[part]) && Object.keys(parent[part]).length === 0) {
      delete parent[part];
    }
  }
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function invalidOption(info, value) {
  return info?.strictOptions && Array.isArray(info.options) &&
    !info.options.some(opt => (typeof opt === 'object' ? opt.value : opt) === value);
}

function validateType(field, value) {
  if (value === null) {
    if (field.nullable) return null;
    throw new Error(`${field.key} cannot be null.`);
  }
  const c = field.constraints ?? {};
  switch (field.type) {
    case 'boolean':
      if (typeof value !== 'boolean') throw new Error(`${field.key} must be a boolean.`);
      return value;
    case 'enum': {
      const allowed = (field.options ?? []).map(opt => (typeof opt === 'object' ? opt.value : opt));
      if (!allowed.includes(value)) throw new Error(`${field.key} must be one of: ${allowed.join(', ')}.`);
      return value;
    }
    case 'string':
      if (typeof value !== 'string') throw new Error(`${field.key} must be a string.`);
      if (c.minLength != null && value.length < c.minLength) throw new Error(`${field.key} is too short.`);
      if (c.maxLength != null && value.length > c.maxLength) throw new Error(`${field.key} is too long.`);
      if (c.pattern && !new RegExp(c.pattern).test(value)) throw new Error(`${field.key} has an invalid format.`);
      return value;
    case 'integer':
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field.key} must be a number.`);
      if (field.type === 'integer' && !Number.isSafeInteger(value)) throw new Error(`${field.key} must be an integer.`);
      if (c.min != null && value < c.min) throw new Error(`${field.key} must be at least ${c.min}.`);
      if (c.max != null && value > c.max) throw new Error(`${field.key} must be at most ${c.max}.`);
      return value;
    case 'stringList':
      if (field.key === 'providers.combine') return combineProviders(value);
      if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
        throw new Error(`${field.key} must be an array of strings.`);
      }
      if (c.maxItems != null && value.length > c.maxItems) throw new Error(`${field.key} exceeds maximum length.`);
      return [...value];
    case 'object':
      if (!isPlainObject(value)) throw new Error(`${field.key} must be an object.`);
      assertSafeObject(value, field.key);
      return clone(value);
    default:
      throw new Error(`Unsupported setting type for ${field.key}.`);
  }
}

function assertSafeObject(obj, prefix = '') {
  for (const key of Object.keys(obj)) {
    if (BLOCKED_KEYS.has(key)) throw new Error(`Forbidden key: ${prefix ? `${prefix}.` : ''}${key}`);
    const value = obj[key];
    if (isPlainObject(value)) assertSafeObject(value, prefix ? `${prefix}.${key}` : key);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (isPlainObject(item)) assertSafeObject(item, prefix ? `${prefix}.${key}[]` : key);
      }
    }
  }
}

// Flatten a nested patch object (e.g. { codex: { fastMode: true } }) into known
// leaf setting keys while preserving object-typed settings as whole leaves.
function flattenPatch(patch, fieldMap, fields, prefix = '', entries = [], seen = new Set()) {
  if (!isPlainObject(patch)) throw new Error('Expected a settings patch object.');
  const keys = Object.keys(patch);
  if (!prefix && !keys.length) throw new Error('Provide at least one setting to update.');
  for (const key of keys) {
    if (BLOCKED_KEYS.has(key)) throw new Error(`Forbidden setting key: ${key}`);
    const full = prefix ? `${prefix}.${key}` : key;
    const value = patch[key];
    const field = fieldMap.get(full);
    if (field) {
      if (seen.has(field.key)) throw new Error(`Duplicate setting in patch: ${field.key}`);
      seen.add(field.key);
      entries.push([field, value]);
      continue;
    }
    if (isPlainObject(value)) {
      const hasDescendant = fields.some(f => f.key.startsWith(full + '.'));
      if (!hasDescendant) throw new Error(`Unknown setting: ${full}`);
      if (!Object.keys(value).length) throw new Error(`Empty settings group: ${full}`);
      flattenPatch(value, fieldMap, fields, full, entries, seen);
      continue;
    }
    throw new Error(`Unknown setting: ${full}`);
  }
  return entries;
}

function readRegularFile(filePath) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`${path.basename(filePath)} must be a regular file without symlinks.`);
  if (stat.size > MAX_SETTINGS_BYTES) throw new Error(`${path.basename(filePath)} exceeds ${MAX_SETTINGS_BYTES} bytes.`);
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const fstat = fs.fstatSync(fd);
    if (fstat.size > MAX_SETTINGS_BYTES) throw new Error(`${path.basename(filePath)} exceeds ${MAX_SETTINGS_BYTES} bytes.`);
    return { stat: fstat, bytes: fs.readFileSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

function parseLegacySpeed(filePath) {
  try {
    const file = readRegularFile(filePath);
    if (!file) return null;
    const parsed = JSON.parse(file.bytes.toString('utf8'));
    if (typeof parsed?.fast !== 'boolean') return null;
    return { fast: parsed.fast, revision: 'legacy:' + sha256(file.bytes) };
  } catch {
    return null;
  }
}

const MIGRATIONS = {
  0: doc => ({
    schemaVersion: 1,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    settings: isPlainObject(doc.settings) ? clone(doc.settings) : {},
  }),
};

function migrateDocument(doc) {
  if (!isPlainObject(doc)) throw new Error('settings.json must contain a JSON object.');
  let version = doc.schemaVersion ?? 0;
  if (!Number.isSafeInteger(version) || version < 0) throw new Error('Invalid schemaVersion in settings.json.');
  if (version > SETTINGS_SCHEMA_VERSION) {
    throw new Error(`settings.json uses newer schemaVersion ${version}; update this plugin before editing settings.`);
  }
  let current = {
    schemaVersion: version,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    settings: doc.settings,
  };
  if (current.settings !== undefined && !isPlainObject(current.settings)) {
    throw new Error('settings field in settings.json must be an object.');
  }
  current.settings = clone(current.settings ?? {});
  assertSafeObject(current.settings, 'settings');
  while (version < SETTINGS_SCHEMA_VERSION) {
    const migrate = MIGRATIONS[version];
    if (!migrate) throw new Error(`Missing migration from schemaVersion ${version}.`);
    current = migrate(current);
    version = current.schemaVersion;
  }
  assertSafeObject(current.settings, 'settings');
  return current;
}

function buildResolvedValues(storedSettings, fields) {
  const values = {};
  for (const field of fields) {
    const raw = getAtPath(storedSettings, field.key);
    let resolved = clone(field.default);
    if (raw !== undefined) {
      try {
        resolved = validateType(field, raw);
      } catch {
        // Keep safe default if a hand-edited field has an invalid value.
      }
    }
    setAtPath(values, field.key, resolved);
  }
  return values;
}

function serializeField(field) {
  return {
    key: field.key,
    section: field.section,
    title: field.title,
    description: field.description,
    ...(field.hint && { hint: field.hint }),
    type: field.type,
    nullable: !!field.nullable,
    default: clone(field.default),
    appliesTo: field.appliesTo,
    ...(field.options && { options: clone(field.options) }),
    ...(field.constraints && { constraints: clone(field.constraints) }),
    ...(field.ui && { ui: clone(field.ui) }),
  };
}

export class SettingsStore {
  constructor(store, { runtime = () => ({}), sections = SETTINGS_SECTIONS, fields = SETTINGS_FIELDS } = {}) {
    this.store = store;
    this.dataDir = store.dataDir;
    this.filePath = path.join(this.dataDir, 'settings.json');
    this.legacySpeedPath = path.join(this.dataDir, 'new-session-speed.json');
    this.runtimeProvider = runtime;
    this.sections = sections;
    this.fields = fields;
    this.fieldByKey = new Map(fields.map(field => [field.key, field]));
    this.sectionById = new Map(sections.map(section => [section.id, section]));
    this.token = randomUUID();
    this.cache = null;
  }

  #statKey(stat) {
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : 'missing';
  }

  #load() {
    const primaryStat = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
    const legacyStat = primaryStat ? null : fs.lstatSync(this.legacySpeedPath, { throwIfNoEntry: false });
    const key = primaryStat ? 'p:' + this.#statKey(primaryStat) : 'l:' + this.#statKey(legacyStat);
    if (this.cache?.key === key) return this.cache.state;

    let state;
    try {
      const file = readRegularFile(this.filePath);
      if (file) {
        const parsed = JSON.parse(file.bytes.toString('utf8'));
        const doc = migrateDocument(parsed);
        const warnings = [];
        for (const field of this.fields) {
          const raw = getAtPath(doc.settings, field.key);
          if (raw === undefined) continue;
          try {
            validateType(field, raw);
          } catch (error) {
            warnings.push(error.message);
          }
        }
        state = {
          exists: true,
          writable: true,
          revision: 'sha256:' + sha256(file.bytes),
          doc,
          values: buildResolvedValues(doc.settings, this.fields),
          warning: warnings.length ? `Ignored invalid saved values: ${warnings.join(' ')}` : undefined,
        };
      } else {
        const legacy = this.fieldByKey.has('codex.fastMode') ? parseLegacySpeed(this.legacySpeedPath) : null;
        const settings = {};
        if (legacy) setAtPath(settings, 'codex.fastMode', legacy.fast);
        state = {
          exists: false,
          writable: true,
          migratedFromLegacy: !!legacy,
          revision: legacy ? legacy.revision : 'missing',
          doc: { schemaVersion: SETTINGS_SCHEMA_VERSION, updatedAt: null, settings },
          values: buildResolvedValues(settings, this.fields),
        };
      }
    } catch (error) {
      const fallback = this.cache?.state;
      state = {
        exists: true,
        writable: false,
        revision: 'error',
        doc: fallback?.doc ?? { schemaVersion: SETTINGS_SCHEMA_VERSION, updatedAt: null, settings: {} },
        values: fallback?.values ?? buildResolvedValues({}, this.fields),
        error: `Unable to read settings.json: ${error.message}`,
      };
    }

    this.cache = { key, state };
    return state;
  }

  get(key) {
    if (!this.fieldByKey.has(key)) throw new Error(`Unknown setting: ${key}`);
    return clone(getAtPath(this.#load().values, key));
  }

  getAll() {
    return clone(this.#load().values);
  }

  snapshot() {
    const state = this.#load();
    const runtime = this.runtimeProvider(state.values) ?? {};
    const effective = {};
    for (const field of this.fields) {
      const stored = getAtPath(state.values, field.key);
      const info = runtime[field.key] ?? {};
      const customized = !sameValue(stored, field.default);
      effective[field.key] = {
        stored: clone(stored),
        customized,
        ...clone(info),
      };
    }
    return {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      revision: state.revision,
      token: this.token,
      filePath: this.filePath,
      exists: state.exists,
      writable: state.writable,
      updatedAt: state.doc.updatedAt,
      sections: this.sections.map(section => ({ ...section })),
      fields: this.fields.map(serializeField),
      values: clone(state.values),
      effective,
      ...(state.warning && { warning: state.warning }),
      ...(state.error && { readError: state.error }),
    };
  }

  #commit(mutator, { expectedRevision, checkRevision = true } = {}) {
    return this.store.withLock('settings', () => {
      this.cache = null;
      const current = this.#load();
      if (!current.writable) {
        throw new Error(current.error || 'settings.json cannot be updated until it is repaired.');
      }
      if (checkRevision && expectedRevision !== current.revision) {
        const message = `REVISION_CONFLICT. Refresh settings before saving (current revision ${current.revision}).`;
        throw Object.assign(new Error(message), { code: 'REVISION_CONFLICT', revision: current.revision });
      }
      const nextSettings = clone(current.doc.settings);
      const changed = mutator(nextSettings, current.values);
      if (changed || current.migratedFromLegacy) {
        const payload = {
          schemaVersion: SETTINGS_SCHEMA_VERSION,
          updatedAt: new Date().toISOString(),
          settings: nextSettings,
        };
        atomicWrite(this.filePath, JSON.stringify(payload, null, 2) + '\n');
        // Remove legacy preference file once settings.json is the persisted source of truth.
        try { fs.rmSync(this.legacySpeedPath, { force: true }); } catch { /* ignore */ }
        this.cache = null;
      }
      return this.snapshot();
    });
  }

  // Trusted internal write path (e.g. header quick toggle backed by its own token).
  setSystem(key, value) {
    const field = this.fieldByKey.get(key);
    if (!field) throw new Error(`Unknown setting: ${key}`);
    const validated = validateType(field, value);
    return this.#commit((nextSettings, currentValues) => {
      if (typeof field.validate === 'function') {
        field.validate(validated, { runtime: this.runtimeProvider(currentValues) ?? {}, values: currentValues });
      }
      if (sameValue(validated, field.default)) deleteAtPath(nextSettings, field.key);
      else setAtPath(nextSettings, field.key, validated);
      return true;
    }, { checkRevision: false });
  }

  #requireToken(token) {
    if (!token || token !== this.token) {
      throw new Error('Refresh settings before saving changes.');
    }
  }

  update({ token, expectedRevision, patch }) {
    this.#requireToken(token);
    if (!expectedRevision || typeof expectedRevision !== 'string') {
      throw new Error('Refresh settings before saving changes.');
    }
    const entries = flattenPatch(patch, this.fieldByKey, this.fields);
    return this.#commit((nextSettings, currentValues) => {
      const candidate = clone(currentValues);
      const validated = [];
      for (const [field, rawValue] of entries) {
        const value = validateType(field, rawValue);
        setAtPath(candidate, field.key, value);
        validated.push([field, value]);
      }
      // An effort or speed choice must be valid for the model being saved.
      const nextRuntime = this.runtimeProvider(candidate) ?? {};
      for (const [field, value] of validated) {
        const info = nextRuntime[field.key];
        if (!sameValue(value, field.default)) {
          if (info?.supported === false) {
            throw new Error(info.disabledReason || `${field.title} is not supported in the current configuration.`);
          }
          if (invalidOption(info, value)) {
            throw new Error(`${field.title} "${value}" is not supported by the selected configuration.`);
          }
        }
        if (typeof field.validate === 'function') field.validate(value, { runtime: nextRuntime, values: candidate });
      }
      let changed = false;
      for (const [field, value] of validated) {
        const prev = getAtPath(nextSettings, field.key);
        if (sameValue(value, field.default)) {
          if (prev !== undefined) {
            deleteAtPath(nextSettings, field.key);
            changed = true;
          }
        } else if (!sameValue(prev, value)) {
          setAtPath(nextSettings, field.key, value);
          changed = true;
        }
      }
      const keys = new Set(validated.map(([field]) => field.key));
      for (const provider of PROVIDERS) {
        if (!keys.has(provider + '.model')) continue;
        const dependent = provider === 'codex' ? ['codex.effort', 'codex.fastMode'] : [provider + '.effort'];
        for (const key of dependent) {
          if (keys.has(key)) continue;
          const saved = getAtPath(nextSettings, key);
          const info = nextRuntime[key];
          if (saved !== undefined && (info?.supported === false || invalidOption(info, saved))) {
            deleteAtPath(nextSettings, key);
            changed = true;
          }
        }
      }
      return changed;
    }, { expectedRevision, checkRevision: true });
  }

  reset({ token, expectedRevision, key, section }) {
    this.#requireToken(token);
    if (!expectedRevision || typeof expectedRevision !== 'string') {
      throw new Error('Refresh settings before resetting.');
    }
    if (key && section) throw new Error('Specify either key or section, not both.');
    let targets;
    if (key) {
      const field = this.fieldByKey.get(key);
      if (!field) throw new Error(`Unknown setting: ${key}`);
      if (PROVIDERS.some(p => key === p + '.model')) {
        return this.update({ token, expectedRevision, patch: { [key]: field.default } });
      }
      targets = [field];
    } else if (section) {
      if (!this.sectionById.has(section)) throw new Error(`Unknown settings section: ${section}`);
      targets = this.fields.filter(field => field.section === section);
    } else {
      targets = this.fields;
    }
    return this.#commit(nextSettings => {
      let changed = false;
      for (const field of targets) {
        if (getAtPath(nextSettings, field.key) !== undefined) {
          deleteAtPath(nextSettings, field.key);
          changed = true;
        }
      }
      return changed;
    }, { expectedRevision, checkRevision: true });
  }

  ui(args) {
    if (args.action === 'read') return this.snapshot();
    if (args.action === 'update') return this.update(args);
    if (args.action === 'reset') return this.reset(args);
    throw new Error('Unknown settings action.');
  }
}
