export type SettingSection = {
  id: string;
  title: string;
  description: string;
};

export type SettingOption = {
  value: string;
  label: string;
  description?: string;
};

export type SettingField = {
  key: string;
  section: string;
  title: string;
  description: string;
  hint?: string;
  type: 'boolean' | 'enum' | 'string' | 'number' | 'integer' | 'stringList' | 'object';
  nullable?: boolean;
  default: unknown;
  appliesTo?: 'newSessions' | 'immediate' | 'restart';
  options?: (string | SettingOption)[];
  constraints?: { min?: number; max?: number; step?: number; minLength?: number; maxLength?: number; maxItems?: number };
  ui?: {
    control?: 'segmented' | 'switch' | 'multi' | 'select' | 'text' | 'number' | 'list' | 'json';
    labels?: { inherit?: string; on?: string; off?: string };
    unit?: string;
    placeholder?: string;
  };
};

export type SettingEffective = {
  stored: unknown;
  customized?: boolean;
  value?: unknown;
  valueLabel?: string;
  source?: string;
  inherited?: unknown;
  inheritedLabel?: string;
  inheritLabel?: string;
  options?: (string | SettingOption)[];
  strictOptions?: boolean;
  warning?: string;
  providerStatus?: string;
  providerError?: string;
  supported?: boolean;
  model?: string;
  disabledReason?: string;
};

export type SettingsSnapshot = {
  schemaVersion: number;
  revision: string;
  token: string;
  filePath: string;
  exists: boolean;
  writable: boolean;
  updatedAt?: string | null;
  sections: SettingSection[];
  fields: SettingField[];
  values: Record<string, unknown>;
  effective: Record<string, SettingEffective>;
  warning?: string;
  readError?: string;
};

type Request = (args: Record<string, unknown>) => Promise<SettingsSnapshot>;

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const html = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function patchForKey(key: string, value: unknown): Record<string, unknown> {
  const parts = key.split('.');
  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {};
    cursor[parts[i]] = next;
    cursor = next;
  }
  cursor[parts.at(-1)!] = value;
  return root;
}

function getAtPath(root: Record<string, unknown>, key: string): unknown {
  let cursor: unknown = root;
  for (const part of key.split('.')) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function scopeLabel(scope?: string) {
  if (scope === 'newSessions') return 'New sessions';
  if (scope === 'immediate') return 'Live';
  if (scope === 'restart') return 'Restart required';
  return '';
}

const providers = [
  ['codex', 'GPT · Codex'],
  ['antigravity', 'Gemini · Antigravity'],
  ['grok', 'Grok'],
];
const sourceNames: Record<string, string> = { codex: 'Codex', antigravity: 'Antigravity', grok: 'Grok', env: 'Env' };
const isProviderField = (field: SettingField) => field.key.endsWith('.model') || field.key.endsWith('.effort');
const displayValue = (info?: SettingEffective) => info?.valueLabel || info?.value || 'CLI default';

function statusPill(field: SettingField, info?: SettingEffective) {
  if (!info) return '';
  if (info.warning) return `<span class="tag warning" title="${html(info.warning)}">Check override</span>`;
  if (info.supported === false) {
    const status = isProviderField(field) ? 'Not configurable' : 'Unavailable';
    return `<span class="tag warning" title="${html(info.disabledReason || status)}">${status}</span>`;
  }
  if (info.customized) return '<span class="tag info">Saved override</span>';
  if (isProviderField(field)) {
    if (info.providerStatus === 'unavailable' && info.value == null) {
      return `<span class="tag warning" title="${html(info.providerError)}">Unavailable</span>`;
    }
    const source = sourceNames[info.source || ''] || 'Default';
    return `<span class="tag">${html(source)} · ${html(displayValue(info))}</span>`;
  }
  if (field.type === 'boolean' && info.source === 'codex' && typeof info.inherited === 'boolean') {
    const labels = field.ui?.labels;
    const inherited = info.inherited ? (labels?.on || 'Enabled') : (labels?.off || 'Disabled');
    return `<span class="tag">Codex · ${html(inherited)}</span>`;
  }
  if (info.source === 'codex') return '<span class="tag">Codex default</span>';
  return '<span class="tag">Default</span>';
}

function effectiveSummary(field: SettingField, info?: SettingEffective) {
  if (!info) return '';
  if (isProviderField(field)) {
    const value = displayValue(info);
    const source = info.source === 'env' ? 'the environment' : info.source === 'default' ? 'the plugin defaults'
      : 'your ' + (sourceNames[info.source || ''] || 'CLI') + ' configuration';
    const detail = info.warning || info.disabledReason ||
      (info.customized ? `New sessions use ${value}.` : `Inheriting ${value} from ${source}.`);
    return info.providerError ? detail + ' ' + info.providerError : detail;
  }
  if (info.disabledReason) return info.disabledReason;
  if (field.type === 'boolean' && field.nullable && info.stored === null) {
    const labels = field.ui?.labels;
    if (typeof info.inherited === 'boolean') {
      const state = info.inherited ? (labels?.on || 'Enabled') : (labels?.off || 'Disabled');
      return `Inheriting ${state} from your Codex configuration${info.model ? ` (${info.model})` : ''}.`;
    }
    return 'Inheriting your local Codex configuration.';
  }
  return '';
}

function providerSummary(state: SettingsSnapshot) {
  const cards = providers.map(([id, name]) => {
    const modelField = state.fields.find(f => f.key === id + '.model');
    const effortField = state.fields.find(f => f.key === id + '.effort');
    if (!modelField || !effortField) return '';
    const model = state.effective[modelField.key];
    const effort = state.effective[effortField.key];
    const warning = model?.warning || effort?.warning;
    const source = model?.source === 'env' || effort?.source === 'env' ? 'Env' : sourceNames[model?.source || ''] || 'Plugin';
    const badge = warning ? 'Check override' : model?.customized || effort?.customized ? 'Saved override'
      : model?.providerStatus === 'unavailable' && model.value == null ? 'Unavailable' : source + ' default';
    const tone = badge === 'Saved override' ? ' info' : badge === 'Check override' || badge === 'Unavailable' ? ' warning' : '';
    return `<div class="provider-card">
      <div class="provider-summary-head">
        <strong>${html(name)}</strong>
        <span class="tag${tone}" title="${html(warning || model?.providerError || badge)}">${html(badge)}</span>
        <button type="button" data-settings-section="${id}" aria-label="Configure ${html(name)}">Configure</button>
      </div>
      <dl class="provider-card-values">
        <div><dt>Model</dt><dd>${html(displayValue(model))}</dd></div>
        <div><dt>Thinking effort</dt><dd>${effort?.supported === false ? 'Not configurable' : html(displayValue(effort))}</dd></div>
      </dl>
    </div>`;
  }).join('');
  return cards ? `<div class="provider-summary"><h3>Subagent models &amp; thinking effort</h3>${cards}</div>` : '';
}

function renderControl(field: SettingField, value: unknown, info: SettingEffective | undefined, locked: boolean) {
  const control = field.ui?.control
    ?? (field.type === 'boolean' ? (field.nullable ? 'segmented' : 'switch')
      : field.type === 'enum' ? 'select'
      : field.type === 'number' || field.type === 'integer' ? 'number'
      : field.type === 'stringList' ? 'list'
      : field.type === 'object' ? 'json' : 'text');
  const unsupported = info?.supported === false;

  if (control === 'segmented' && field.type === 'boolean') {
    const labels = field.ui?.labels ?? {};
    const choices: { id: string; label: string; active: boolean; disabled: boolean }[] = [
      ...(field.nullable ? [{
        id: 'null',
        label: labels.inherit || 'Default',
        active: value === null,
        disabled: locked,
      }] : []),
      { id: 'false', label: labels.off || 'Off', active: value === false, disabled: locked || unsupported },
      { id: 'true', label: labels.on || 'On', active: value === true, disabled: locked || unsupported },
    ];
    return `<div class="segmented" role="radiogroup" aria-label="${html(field.title)}">${choices.map(c =>
      `<button type="button" role="radio" aria-checked="${c.active}" data-key="${html(field.key)}:${c.id}"
        data-setting-key="${html(field.key)}" data-setting-value="${c.id}" ${c.disabled ? 'disabled' : ''}>${html(c.label)}</button>`).join('')}</div>`;
  }

  if (control === 'switch' && field.type === 'boolean') {
    const checked = Boolean(value);
    const labels = field.ui?.labels ?? {};
    return `<button type="button" role="switch" class="speed setting-switch" aria-checked="${checked}"
      aria-label="${html(field.title)}" data-key="${html(field.key)}:switch" data-setting-key="${html(field.key)}"
      data-setting-value="${String(!checked)}" ${locked || unsupported ? 'disabled' : ''}>${html(checked ? (labels.on || 'On') : (labels.off || 'Off'))}<i aria-hidden="true"></i></button>`;
  }

  if (control === 'multi' && Array.isArray(value)) {
    return `<div class="provider-options" role="group" aria-label="${html(field.title)}">${(field.options || []).map(option => {
      const opt = typeof option === 'string' ? { value: option, label: option } : option;
      const selected = value.includes(opt.value);
      return `<button type="button" aria-pressed="${selected}" data-setting-toggle="${html(field.key)}"
        data-key="${html(field.key)}:${html(opt.value)}" data-provider="${html(opt.value)}"
        ${locked || (selected && value.length <= 2) ? 'disabled' : ''}>
        <span aria-hidden="true">${selected ? '✓' : '+'}</span>${html(opt.label)}</button>`;
    }).join('')}</div>`;
  }

  const rawOptions = info?.options ?? field.options;
  if (control === 'select' && (field.type === 'enum' || field.type === 'string') && rawOptions?.length) {
    const options = rawOptions.map(opt =>
      typeof opt === 'string' ? { value: opt, label: opt } : opt);
    if (typeof value === 'string' && !options.some(opt => opt.value === value)) {
      options.unshift({ value, label: value + (info?.warning ? ' (unsupported)' : ' (saved)') });
    }
    return `<select class="setting-select" aria-label="${html(field.title)}" data-setting-key="${html(field.key)}"
      data-key="${html(field.key)}" ${locked || unsupported ? 'disabled' : ''}>
      ${field.nullable ? `<option value="" ${value === null ? 'selected' : ''}>${html(info?.inheritLabel || field.ui?.labels?.inherit || 'Default')}</option>` : ''}
      ${options.map(opt => `<option value="${html(opt.value)}" ${value === opt.value ? 'selected' : ''}>${html(opt.label)}</option>`).join('')}
    </select>`;
  }

  if (control === 'select' && unsupported) {
    return `<span class="small">${value ? html(value) + ' (unsupported)' : 'Not configurable'}</span>`;
  }
  const inputType = control === 'number' ? 'number' : 'text';
  const multiline = control === 'list' || control === 'json';
  const formatted = control === 'list' && Array.isArray(value) ? value.join('\n')
    : control === 'json' ? (value == null ? '' : JSON.stringify(value, null, 2))
    : value == null ? '' : String(value);
  const c = field.constraints ?? {};
  const inputMarkup = multiline
    ? `<textarea class="setting-input${control === 'json' ? ' mono' : ''}" rows="4" data-setting-draft="${html(field.key)}"
        data-setting-control="${control}" aria-label="${html(field.title)}" placeholder="${html(field.ui?.placeholder || '')}"
        ${locked || unsupported ? 'disabled' : ''}>${html(formatted)}</textarea>`
    : `<input class="setting-input" type="${inputType}" value="${html(formatted)}" data-setting-draft="${html(field.key)}"
        data-setting-control="${control}" aria-label="${html(field.title)}" placeholder="${html(field.ui?.placeholder || '')}"
        ${c.min != null ? `min="${c.min}"` : ''} ${c.max != null ? `max="${c.max}"` : ''} ${c.step != null ? `step="${c.step}"` : ''}
        ${locked || unsupported ? 'disabled' : ''}>`;
  return `<div class="setting-editor">
    ${inputMarkup}
    <div class="row setting-editor-actions">
      <button type="button" class="primary" data-setting-save="${html(field.key)}" ${locked || unsupported ? 'disabled' : ''}>Save</button>
    </div>
  </div>`;
}

export function settingsPanel(request: Request, onChanged: () => void) {
  const dialog = get<HTMLDialogElement>('settings-dialog');
  const close = get<HTMLButtonElement>('settings-close');
  const refresh = get<HTMLButtonElement>('settings-refresh');
  const sectionsNav = get('settings-sections');
  const content = get('settings-content');
  const notice = get('settings-notice');
  const pathNode = get('settings-path');
  const resetSectionButton = get<HTMLButtonElement>('settings-reset-section');

  let state: SettingsSnapshot | undefined;
  let activeSection = '';
  let saving = false;
  let loading = false;
  let epoch = 0;

  function report(text: string, error = false) {
    notice.hidden = !text;
    notice.textContent = text;
    notice.classList.toggle('error', error);
  }

  function render() {
    if (refresh) refresh.disabled = loading || saving;
    if (!state) {
      sectionsNav.innerHTML = '';
      content.innerHTML = '<p class="small">Loading plugin settings…</p>';
      pathNode.textContent = '';
      resetSectionButton.disabled = true;
      return;
    }
    const sections = state.sections ?? [];
    if (!sections.some(s => s.id === activeSection)) activeSection = sections[0]?.id ?? '';
    sectionsNav.innerHTML = sections.map(section => {
      const customized = state!.fields.some(f => f.section === section.id && state!.effective[f.key]?.customized);
      return `<button type="button" data-settings-section="${html(section.id)}"
        aria-current="${section.id === activeSection ? 'page' : 'false'}">
        <span class="truncate">${html(section.title)}</span>${customized ? '<i class="dot info" aria-hidden="true"></i>' : ''}
      </button>`;
    }).join('');

    const section = sections.find(s => s.id === activeSection);
    const fields = state.fields.filter(f => f.section === activeSection);
    const locked = loading || saving || !state.writable;
    const banners = [
      state.readError ? `<div class="settings-banner error" role="alert">${html(state.readError)}</div>` : '',
      state.warning ? `<div class="settings-banner warning" role="status">${html(state.warning)}</div>` : '',
    ].filter(Boolean).join('');

    const rows = fields.map(field => {
      const value = getAtPath(state!.values, field.key);
      const info = state!.effective[field.key];
      const scope = scopeLabel(field.appliesTo);
      const detail = effectiveSummary(field, info);
      const customized = !!info?.customized;
      return `<div class="setting-row" data-field="${html(field.key)}">
        <div class="setting-meta">
          <div class="row setting-title-row">
            <strong>${html(field.title)}</strong>
            ${scope ? `<span class="tag">${html(scope)}</span>` : ''}
            ${statusPill(field, info)}
            ${customized && !locked ? `<button type="button" class="setting-reset" data-setting-reset="${html(field.key)}">Reset</button>` : ''}
          </div>
          <p class="small">${html(field.description)}</p>
          ${detail ? `<p class="small setting-status">${html(detail)}</p>` : ''}
          ${field.hint ? `<p class="small setting-hint">${html(field.hint)}</p>` : ''}
        </div>
        <div class="setting-control">${renderControl(field, value, info, locked)}</div>
      </div>`;
    }).join('');

    const active = document.activeElement as HTMLElement | null;
    const focusKey = active && content.contains?.(active) ? active.dataset?.key : undefined;
    content.innerHTML = `${banners}${section ? `<div class="settings-section-head">
      <h3>${html(section.title)}</h3><p class="small">${html(section.description)}</p></div>` : ''}
      ${activeSection === 'providers' ? providerSummary(state) : ''}${rows}`;
    if (focusKey) Array.from(content.querySelectorAll<HTMLElement>('[data-key]'))
      .find(item => item.dataset.key === focusKey)?.focus?.({ preventScroll: true });
    pathNode.textContent = state.filePath;
    pathNode.title = state.filePath;
    const sectionCustomized = fields.some(f => state!.effective[f.key]?.customized);
    resetSectionButton.disabled = locked || !sectionCustomized;
    resetSectionButton.hidden = !section;
  }

  async function load(preserveNotice = false, force = false) {
    if (loading || saving) return;
    const generation = epoch;
    loading = true;
    render();
    if (!preserveNotice) report('');
    try {
      const next = await request({ action: 'read', ...(force && { refresh: true }) });
      if (generation !== epoch) return;
      state = next;
    } catch (error) {
      if (generation !== epoch) return;
      const msg = errorText(error);
      report(msg.includes('Unknown tool')
        ? 'Restart the MCP server to enable plugin settings.'
        : msg.includes('Unknown method')
          ? 'An older AgentMux daemon is still running. Wait for active workers to finish or restart the daemon, then reopen settings.'
          : msg, true);
    } finally {
      if (generation === epoch) {
        loading = false;
        render();
      }
    }
  }

  async function mutate(args: Record<string, unknown>, feedback: string) {
    if (saving || loading || !state?.writable) return;
    const generation = epoch;
    saving = true;
    render();
    try {
      const next = await request({
        ...args,
        token: state.token,
        expectedRevision: state.revision,
      });
      if (generation !== epoch) return;
      for (const [id] of providers) {
        const model = id + '.model';
        if (state.effective[model]?.stored === next.effective[model]?.stored ||
            (args.action !== 'update' && args.key !== model)) continue;
        const resets = [];
        for (const key of [id + '.effort', ...(id === 'codex' ? ['codex.fastMode'] : [])]) {
          if (state.effective[key]?.stored != null && next.effective[key]?.stored === null) {
            resets.push(key === 'codex.fastMode' ? 'Fast mode' : 'Thinking effort');
          }
        }
        if (resets.length) feedback += ' ' + resets.join(' and ') + ' reset to default for this model.';
      }
      state = next;
      report(feedback);
      onChanged();
    } catch (error) {
      if (generation !== epoch) return;
      const msg = errorText(error);
      if (msg.includes('REVISION_CONFLICT')) {
        report('Settings changed elsewhere. Reloaded latest values.', true);
        saving = false;
        await load(true);
        return;
      }
      report(msg, true);
    } finally {
      if (generation === epoch) {
        saving = false;
        render();
      }
    }
  }

  function parseDraftValue(field: SettingField, input: HTMLInputElement | HTMLTextAreaElement): unknown {
    const raw = input.value;
    const trimmed = raw.trim();
    if (field.nullable && !trimmed) return null;
    if (field.type === 'integer' || field.type === 'number') {
      const num = Number(trimmed);
      if (!trimmed || !Number.isFinite(num)) throw new Error(`Enter a valid number for ${field.title}.`);
      return num;
    }
    if (field.type === 'stringList') {
      return raw.split('\n').map(line => line.trim()).filter(Boolean);
    }
    if (field.type === 'object') {
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`Enter valid JSON for ${field.title}.`);
      }
    }
    return raw;
  }

  function open() {
    ++epoch;
    loading = saving = false;
    if (!dialog.open) dialog.showModal();
    void load();
  }

  if (refresh) refresh.onclick = () => { void load(false, true); };
  close.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    ++epoch;
    loading = saving = false;
  };
  resetSectionButton.onclick = () => {
    if (!activeSection) return;
    void mutate({ action: 'reset', section: activeSection }, 'Reset section to defaults.');
  };

  function selectSection(event: Event) {
    const btn = (event.target as Element).closest<HTMLButtonElement>('[data-settings-section]');
    if (!btn?.dataset.settingsSection) return;
    activeSection = btn.dataset.settingsSection;
    content.scrollTop = 0;
    render();
  }

  sectionsNav.addEventListener('click', selectSection);

  content.addEventListener('click', event => {
    const target = event.target as Element;
    if (target.closest('[data-settings-section]')) return selectSection(event);
    const toggle = target.closest<HTMLButtonElement>('[data-setting-toggle]');
    if (toggle && !toggle.disabled && state) {
      const key = toggle.dataset.settingToggle!;
      const value = toggle.dataset.provider!;
      const current = getAtPath(state.values, key) as string[];
      const next = current.includes(value) ? current.filter(p => p !== value) : [...current, value];
      if (next.length >= 2) void mutate({ action: 'update', patch: patchForKey(key, next) }, 'Combine workers saved.');
      return;
    }
    const resetBtn = target.closest<HTMLButtonElement>('[data-setting-reset]');
    if (resetBtn?.dataset.settingReset) {
      const key = resetBtn.dataset.settingReset;
      const field = state?.fields.find(f => f.key === key);
      void mutate({ action: 'reset', key }, `${field?.title || key} reset to default.`);
      return;
    }
    const saveBtn = target.closest<HTMLButtonElement>('[data-setting-save]');
    if (saveBtn?.dataset.settingSave) {
      const key = saveBtn.dataset.settingSave;
      const field = state?.fields.find(f => f.key === key);
      const input = Array.from(content.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-setting-draft]'))
        .find(node => node.dataset.settingDraft === key);
      if (!field || !input) return;
      try {
        const value = parseDraftValue(field, input);
        void mutate({ action: 'update', patch: patchForKey(key, value) }, `${field.title} saved.`);
      } catch (error) {
        report(errorText(error), true);
      }
      return;
    }
    const choiceBtn = target.closest<HTMLButtonElement>('[data-setting-key][data-setting-value]');
    if (!choiceBtn || choiceBtn.disabled) return;
    const key = choiceBtn.dataset.settingKey!;
    const raw = choiceBtn.dataset.settingValue!;
    const field = state?.fields.find(f => f.key === key);
    if (!field) return;
    const value = raw === 'null' ? null : raw === 'true' ? true : raw === 'false' ? false : raw;
    if (state && getAtPath(state.values, key) === value) return;
    const labels = field.ui?.labels;
    const label = value === null ? (labels?.inherit || 'Default')
      : value === true ? (labels?.on || 'Enabled')
      : value === false ? (labels?.off || 'Disabled') : String(value);
    void mutate({ action: 'update', patch: patchForKey(key, value) }, `${field.title}: ${label}.`);
  });

  content.addEventListener('change', event => {
    const select = (event.target as Element).closest<HTMLSelectElement>('select[data-setting-key]');
    if (!select || select.disabled) return;
    const key = select.dataset.settingKey!;
    const field = state?.fields.find(f => f.key === key);
    if (!field) return;
    const value = field.nullable && select.value === '' ? null : select.value;
    void mutate({ action: 'update', patch: patchForKey(key, value) }, `${field.title} saved.`);
  });

  return {
    open,
    refresh: () => { if (dialog.open && !saving) void load(true); },
  };
}
