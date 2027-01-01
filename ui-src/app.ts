import { accessLabel, sessionPanel, type Session } from './session-panel';
import { settingsPanel, type SettingsSnapshot } from './settings-panel';
import {
  App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { mentionSpans } from '../scripts/lib/board.mjs';

type Swarm = { relays?: { name: string; threadId: string; role: string }[]; swarmId: string; title: string; status: string; goal: string; workspace: string };
type Diff = {
  statText?: string; diffText?: string; untrackedFiles?: string[]; filesChanged?: number; truncated?: boolean;
};
type Worker = {
  threadId?: string; turnId?: string; session?: Pick<Session, 'control' | 'question' | 'sandbox' | 'usage'>;
  name: string; status: string; role?: string; mode?: string; model?: string; effort?: string;
  currentStep?: string; lastActivity?: string; cwd?: string; error?: string; warning?: string;
  worktree?: { branchName: string; worktreeRoot: string } | null;
  killed?: boolean; worktreeRemoved?: boolean;
  diffStat?: string; tokenUsage?: { total?: { totalTokens: number }; totalTokens?: number };
  handoff?: { status: string; summary: string };
};
type Message = { meta?: { relayTo?: string[] }; seq: number; from: string; time: string; text: string; kind: string };
type Edge = { from: string; to: string; count: number };
type WorkerEvent = {
  time: string; method: string;
  params?: {
    item?: { command?: string; tool?: string; type?: string }; turn?: { status: string };
    error?: { message: string }; delta?: string;
  };
};
type DashboardView = 'projects' | 'swarms';
type Snapshot = {
  dashboardView?: DashboardView;
  hostConversationId?: string; scopeFromSwarm?: boolean;
  archiveCount?: number; archiveWarning?: string;
  newSessionSpeed?: { fast: boolean; token: string };
  desktop?: { sidecarReady: boolean; sessions: Session[] };
  managedSessions?: Session[];
  sessionWarning?: string; sessionPage?: number; sessionPages?: number; sessionCount?: number;
  swarms?: Swarm[]; swarm?: Swarm | null; workers?: Worker[]; board?: { messages: Message[] };
  graph?: { edges: Edge[] }; truncated?: boolean;
};
type Detail = {
  worker: Worker; handoff?: unknown; summary?: string; finalMessage?: string;
  logTail?: string; events?: WorkerEvent[]; diff?: Diff; truncated?: boolean;
};

const app = new App({ name: 'codex-swarm', version: '0.1.0' }, {}, { autoResize: false });
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const all = (selector: string) => document.querySelectorAll<HTMLElement>(selector);
const selector = el<HTMLSelectElement>('swarm');
const filter = el<HTMLSelectElement>('filter');
const messageBox = document.querySelector<HTMLTextAreaElement>('#post textarea')!;
const guidance = document.querySelector<HTMLInputElement>('#steer input')!;
const steerActive = el<HTMLInputElement>('steer-active');
const main = document.querySelector('main')!;
const settingsButton = el<HTMLButtonElement>('open-settings');
const refreshButton = el<HTMLButtonElement>('refresh-board');
const dialog = el<HTMLDialogElement>('confirm-kill');
const number = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const html = (value: unknown) => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const icon = (id: string) => `<svg class="icon" aria-hidden="true"><use href="#${id}"/></svg>`;
const shorten = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
const running = (w: Worker) => ['starting', 'working'].includes(w.status);
const status = (w: Worker) => w.killed ? 'killed' : w.status === 'waiting' && w.handoff?.status ? w.handoff.status : w.status;
const done = (w: Worker) => ['done', 'completed', 'finished'].includes(status(w));
const tokens = (w: Worker) => w.tokenUsage?.total?.totalTokens ?? w.tokenUsage?.totalTokens ?? 0;
const simpleName = (name: string) => name.replace(/^@/, '').toLowerCase();
const atBottom = (node: HTMLElement) => node.scrollHeight - node.scrollTop - node.clientHeight < 30;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

let dashboardView: DashboardView = 'projects';
let tab = 'overview';
let projectPosition = { page: 0, scroll: 0, archived: false };
let restoreScroll: number | undefined;
let legacyTools = false;
let view = 'summary';
let swarmId = '';
let hostConversationId: string | undefined;
let scopeFromSwarm = false;
let entryReceived = false;
let opening: { swarm: string; host?: string } | undefined;
let sessionPage = 0;
let selected = '';
let snapshot: Snapshot = {};
let workers: Worker[] = [];
let messages: Message[] = [];
let detail: Detail | undefined;
let connected = false;
let busy = false;
let lastRead = 0;
let graphSelection = '';
let firstFeed = true;
let firstDetail = true;
let noticeTimer: number;

// Keep inputs, scroll containers and unchanged nodes alive across polls.
const previous = new Map<string, string>();
function update(id: string, markup: string) {
  if (previous.get(id) === markup) return;
  const node = el(id);
  const active = document.activeElement as HTMLElement;
  const focus = node.contains(active) && node !== active ? active.dataset.key : undefined;
  const scroll = node.scrollTop;
  const left = node.scrollLeft;
  node.innerHTML = markup;
  previous.set(id, markup);
  node.scrollTop = scroll;
  node.scrollLeft = left;
  if (focus) Array.from(node.querySelectorAll<HTMLElement>('[data-key]'))
    .find(item => item.dataset.key === focus)?.focus({ preventScroll: true });
}

function notify(text: string, error = false, persist = false) {
  clearTimeout(noticeTimer);
  el('notice').hidden = !text;
  el('notice').classList.toggle('error', error);
  el('notice').querySelector('span')!.textContent = text;
  if (!persist && text) noticeTimer = window.setTimeout(() => notify(''), error ? 9500 : 4000);
}

function tone(status: string) {
  if (['working', 'starting', 'brief', 'review'].includes(status)) return 'info';
  if (['completed', 'done', 'finished', 'report', 'active'].includes(status)) return 'success';
  if (['blocked', 'failed', 'error', 'blocker', 'killed'].includes(status)) return 'error';
  if (['waiting', 'paused', 'interrupted', 'needs_review'].includes(status)) return 'warning';
  return '';
}

function badge(w: Worker) {
  return `<span class="badge ${tone(status(w))}" title="Thread · ${html(w.status)}"><i class="dot ${running(w) ? 'pulse' : ''}"></i>${html(status(w).replace('_', ' '))}</span>`;
}

function initials(name: string) {
  const [first, second] = simpleName(name).split(/[-_ ]+/);
  return ((first[0] ?? '') + (second?.[0] ?? first[1] ?? '')).toUpperCase();
}

function avatar(name: string) {
  const index = workers.findIndex(w => w.name === simpleName(name));
  const color = ['info', 'violet', 'success', 'cyan', 'warning'][Math.max(index, 0) % 5];
  const glyph = simpleName(name) === 'coordinator' ? '<svg width="23" height="23"><use href="#hub"/></svg>' : html(initials(name));
  return `<span class="avatar ${color}" aria-hidden="true">${glyph}</span>`;
}

function identity(w: Worker) {
  return `${avatar(w.name)}<div class="identity"><h3 class="truncate" title="${html(w.name)}">${html(w.name)}</h3>
    <p class="truncate" title="${html(w.role)}">${html(w.role || 'Codex worker')}</p></div>${badge(w)}`;
}

function labels(w: Worker) {
  const model = [w.model, w.effort].filter(Boolean).join(' · ');
  const session = snapshot.managedSessions?.find(s => s.threadId === w.threadId);
  const access = accessLabel(session?.sandbox);
  return `<div class="tags row">${w.mode ? `<span class="tag ${w.mode === 'worktree' ? 'violet' : 'cyan'}">${html(w.mode)}</span>` : ''}
    ${access ? `<span class="tag">${access}</span>` : ''}
    ${model ? `<span class="tag">${html(model)}</span>` : ''}${session ? speedSwitch(session) : ''}</div>`;
}

function gitInfo(w: Worker) {
  const branch = w.worktree?.branchName;
  const stat = w.diffStat || '';
  if (!branch && !stat) return '';
  const added = stat.match(/(\d+) insertions?\(\+\)/)?.[1];
  const removed = stat.match(/(\d+) deletions?\(-\)/)?.[1];
  const delta = added || removed
    ? `<span class="added">+${added || 0}</span> <span class="removed">−${removed || 0}</span>`
    : html(stat.trim().split('\n').at(-1));
  return `<div class="git row">${icon('branch')}<span class="truncate" title="${html(branch)}">${html(branch || 'Changes')}</span>
    <span class="delta" title="${html(stat)}">${delta}</span></div>`;
}

function actionButton(action: string, label: string, name: string, extra = '') {
  return `<button type="button" class="${extra}" data-action="${action}" data-name="${html(name)}"
    data-key="${action}-${html(name)}" aria-label="${label} ${html(name)}">${label}</button>`;
}

function card(w: Worker) {
  const activity = w.error || w.handoff?.summary || w.currentStep || w.status;
  const session = snapshot.managedSessions?.find(s => s.threadId === w.threadId);
  const question = session?.question;
  const chatLabel = question?.answerIn === 'antigravity' ? 'Answer question'
    : question ? 'Answer submitted' : 'Conversation';
  return `<article class="card">
    <div class="row">${identity(w)}</div>${labels(w)}
    <div class="row activity">${icon('terminal')}<p title="${html(activity)}">${html(activity)}</p></div>
    ${gitInfo(w)}
    ${session ? `<div class="worker-session" data-thread="${html(session.threadId)}">
      ${session.taskSummary && session.taskSummary !== activity ? `<p class="truncate" title="${html(session.taskSummary)}">${html(session.taskSummary)}</p>` : ''}
      <div class="row small">${sessionTiming(session, session.status)}
        <button type="button" data-action="chat" data-name="${html(w.name)}" data-key="chat-${html(session.threadId)}"
          class="${question ? 'primary' : ''}" ${session.control?.token ? '' : 'disabled'}>${icon('chat')}${chatLabel}</button>
      </div></div>` : ''}
    <div class="row footer">
      <span class="row small" title="${tokens(w).toLocaleString()} tokens">${icon('tokens')}${number.format(tokens(w))}</span>
      ${archiveAction(session)}
      ${actionButton('inspect', 'Inspect', w.name, 'inspect')}
      ${question ? '' : actionButton('guide', 'Steer', w.name)}
      ${running(w) ? actionButton('cancel', 'Cancel', w.name, 'danger') : ''}
    </div></article>`;
}

function metric(title: string, value: string | number, symbol: string, color: string) {
  return `<div class="metric ${color}"><span class="row">${icon(symbol)}${title}</span><strong>${value}</strong></div>`;
}

function blank(title: string, hint: string) {
  return `<div class="blank"><h2>${title}</h2><p>${hint}</p></div>`;
}

function overview(swarm: Swarm, total: number) {
  update('goal', `<h1>${html(swarm.goal || swarm.title)}</h1>
    <div class="row">${icon('folder')}<code class="truncate" title="${html(swarm.workspace)}">${html(swarm.workspace)}</code></div>
    ${swarm.relays?.length ? '<p class="small">Bot relay only · ' + html(swarm.relays.map(r => '@' + r.name).join(', ')) + '</p>' : ''}`);
  update('stats', metric('Working', workers.filter(running).length, 'pulse', 'info')
    + metric('Waiting', workers.filter(w => w.status === 'waiting' && !done(w)).length, 'clock', 'warning')
    + metric('Done', workers.filter(done).length, 'check', 'success')
    + metric('Tokens', number.format(total), 'tokens', 'violet'));
  const hidden = new Set(snapshot.managedSessions?.filter(s => s.control?.archived).map(s => s.threadId));
  const cards = workers.filter(w => !w.threadId || !hidden.has(w.threadId));
  el('worker-count').textContent = String(cards.length);
  update('worker-archive-tools', el('desktop').hidden ? archiveControls() : '');
  update('cards', cards.map(card).join('') ||
    (workers.length ? blank('All workers archived', 'Restore a card from Archived or start a new turn.') : blank('No workers yet', 'Start a worker or add an idle session to this swarm.')));
}

function participants(): Worker[] {
  return [...workers, ...(snapshot.swarm?.relays ?? []).map(r => ({ ...r, status: 'relay' }))];
}

function renderMessage(msg: Message) {
  const time = new Date(msg.time);
  const stamp = Number.isNaN(+time) ? '' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let text = '';
  let cursor = 0;
  for (const { start, end } of mentionSpans(msg.text, participants())) {
    text += html(msg.text.slice(cursor, start)) + '<mark>' + html(msg.text.slice(start, end)) + '</mark>';
    cursor = end;
  }
  text += html(msg.text.slice(cursor));
  return `<article class="message">${avatar(msg.from)}
    <div class="body"><div class="row"><strong class="truncate">${html(msg.from)}</strong>
    <span class="tag ${tone(msg.kind)}">${html(msg.kind)}</span>
    <time title="${html(msg.time)}">${stamp} · #${html(msg.seq)}</time></div><p>${text}</p>
      ${msg.meta?.relayTo?.length ? '<p class="small">Bot relay needed · ' + html(msg.meta.relayTo.map(name => '@' + name).join(', ')) + '</p>' : ''}
    </div></article>`;
}

function board() {
  const names = new Set(['coordinator', ...workers.map(w => w.name), ...messages.map(m => simpleName(m.from))]);
  const current = filter.value;
  update('filter', '<option value="">All senders</option>' + Array.from(names, name =>
    `<option value="${html(name)}">${name === 'coordinator' ? 'Coordinator' : '@' + html(name)}</option>`).join(''));
  filter.value = names.has(current) ? current : '';
  const visible = messages.filter(m => !filter.value || simpleName(m.from) === filter.value);
  const feed = el('feed');
  const follow = firstFeed || atBottom(feed);
  update('feed', visible.map(renderMessage).join('') ||
    blank('No messages yet', filter.value ? 'Choose another sender to see their posts.' : 'Mention a worker to start a conversation.'));
  if (follow) feed.scrollTop = feed.scrollHeight;
  firstFeed = false;
  el('message-count').textContent = String(visible.length);
  lastRead = messages.at(-1)?.seq ?? 0;
}

function section(title: string, value: unknown): string {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return '';
  let body: string;
  if (Array.isArray(value)) {
    body = '<ul>' + value.map(item =>
      `<li>${html(typeof item === 'object' ? JSON.stringify(item) : item)}</li>`).join('') + '</ul>';
  } else if (typeof value === 'object') {
    body = Object.entries(value).map(([key, field]) =>
      section(key.replaceAll('_', ' ').replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase()), field)).join('');
  } else {
    body = `<p>${html(value)}</p>`;
  }
  return body ? `<h3>${html(title)}</h3>${body}` : '';
}

function fileButton(path: string) {
  return `<button class="file" data-file="${html(path)}" data-key="file-${html(path)}">${icon('open')}${html(path)}</button>`;
}

function diffPath(header: string) {
  const quoted = header.match(/ "b\/(.+)"$/);
  if (!quoted) return header.match(/ b\/(.+)$/)?.[1] ?? '';
  // Git quotes non-ASCII paths as runs of octal UTF-8 bytes.
  return quoted[1].replace(/(?:\\[0-7]{3})+|\\["\\tnr]/g, part => {
    if (!/^\\[0-7]/.test(part)) return JSON.parse('"' + part + '"');
    const bytes = part.slice(1).split('\\').map(oct => parseInt(oct, 8));
    return new TextDecoder().decode(new Uint8Array(bytes));
  });
}

function renderDiff(diff?: Diff) {
  if (!diff?.diffText && !diff?.statText && !diff?.untrackedFiles?.length) {
    return blank('No patch available', 'Tracked worktree edits will appear here.');
  }
  const sections = diff.diffText?.split(/^diff --git /m).slice(1) ?? [];
  const shown = new Set<string>();
  const patches = sections.map(chunk => {
    const [header, ...lines] = chunk.split('\n');
    const path = diffPath(header);
    if (path) shown.add(path);
    const body = lines.map(line => {
      const color = line.startsWith('+') ? 'success' : line.startsWith('-') ? 'error' : line.startsWith('@@') ? 'info' : '';
      return `<span class="${color}">${html(line) || ' '}</span>`;
    }).join('');
    return `${path ? fileButton(path) : html(header)}<pre class="patch">${body}</pre>`;
  }).join('');
  return (diff.truncated ? '<p>Showing a partial diff.</p>' : '')
    + (diff.statText ? `<pre>${html(diff.statText)}</pre>` : '')
    + (patches || (diff.diffText ? `<pre>${html(diff.diffText)}</pre>` : ''))
    + (diff.untrackedFiles ?? []).filter(file => !shown.has(file)).map(fileButton).join('<br>');
}

async function openFile(path: string) {
  const root = detail?.worker.worktree?.worktreeRoot || detail?.worker.cwd || snapshot.swarm?.workspace;
  if (!root || path.startsWith('/') || path.split(/[\\/]/).includes('..')) return notify(path, false, true);
  const absolute = root.replace(/[\\/]$/, '') + '/' + path;
  const uri = 'file://' + absolute.replaceAll('\\', '/').replace(/^([A-Za-z]:)/, '/$1')
    .split('/').map(part => /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join('/');
  try {
    // The host extension isn't part of the SDK request union. Its response has open-link semantics.
    const result = await app.request({
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri },
    } as unknown as Parameters<typeof app.request>[0], McpUiOpenLinkResultSchema, { timeout: 5000 });
    if (!result.isError) return;
  } catch {
    // Global views and other MCP hosts may have no auxiliary pane.
  }
  notify(`Open this path in your editor — ${absolute}`, false, true);
}

function eventLine({ time, method, params }: WorkerEvent) {
  const item = params?.item;
  const context = item?.command || item?.tool || item?.type || params?.turn?.status ||
    params?.error?.message || params?.delta;
  const stamp = new Date(time);
  return [Number.isNaN(+stamp) ? '' : stamp.toLocaleTimeString(), method,
    context && shorten(String(context).trim(), 200)].filter(Boolean).join('  ');
}

function inspector() {
  update('roster', workers.map(w =>
    `<button data-action="inspect" data-name="${html(w.name)}" data-key="select-${html(w.name)}" aria-pressed="${selected === w.name}">
      <i class="dot ${tone(status(w))} ${running(w) ? 'pulse' : ''}"></i><span class="truncate">${html(w.name)}</span>
    </button>`).join(''));
  const w = workers.find(worker => worker.name === selected);
  el('roster').hidden = !w;
  el('inspector').hidden = !w;
  if (!w) return;
  update('identity', identity(w));
  all('[data-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.view === view)));
  const area = el('detail');
  const follow = firstDetail || atBottom(area);
  let body = '<p>Loading worker details…</p>';
  if (detail) {
    const full = { ...w, ...detail.worker };
    if (view === 'logs') {
      const events = (detail.events ?? []).map(eventLine).join('\n');
      body = (events ? `<h3>Recent events</h3><pre>${html(events)}</pre>` : '')
        + (detail.logTail ? `<h3>Live logs</h3><pre>${html(detail.logTail)}</pre>` : '');
      body ||= blank('Waiting for output', 'Events and log lines will appear here as the worker runs.');
    } else if (view === 'diff') {
      body = renderDiff(detail.diff);
    } else {
      body = labels(full) + section('Error', full.error) + section('Warning', full.warning)
        + section('Activity', full.currentStep) + section('Handoff', detail.handoff || full.handoff)
        + section('Final message', detail.finalMessage || (full.handoff ? undefined : detail.summary))
        + section('Branch', full.worktree?.branchName) + section('Worktree', full.worktree?.worktreeRoot)
        + section('Working directory', full.cwd)
        + section('Tokens', tokens(full).toLocaleString());
    }
    if (detail.truncated) body = '<p>Showing a shortened result.</p>' + body;
  }
  update('detail', body);
  if (firstDetail) area.scrollTop = 0;
  if (follow && view === 'logs') area.scrollTop = area.scrollHeight;
  if (detail) firstDetail = false;
}

type Point = { x: number; y: number };
function arrow(edge: Edge, points: Map<string, Point>) {
  const a = points.get(edge.from);
  const b = points.get(edge.to);
  if (!a || !b || a === b) return '';
  const dx = b.x - a.x, dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  const center = points.get('coordinator')!;
  const midpoint = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const distance = Math.hypot(midpoint.x - center.x, midpoint.y - center.y);
  // Route chords between opposite workers around the coordinator.
  const bend = a !== center && b !== center && distance < 52 ? 125 + distance * 2 : Math.min(55, length * .22);
  const mid = { x: midpoint.x - dy / length * bend, y: midpoint.y + dx / length * bend };
  function inset(p: Point, r: number) {
    const ratio = (r + (p === center ? 22 : 0)) / Math.hypot(mid.x - p.x, mid.y - p.y);
    return `${p.x + (mid.x - p.x) * ratio} ${p.y + (mid.y - p.y) * ratio}`;
  }
  const width = Math.min(6, 1.2 + Math.log2(1 + edge.count));
  return `<path class="link" data-from="${html(edge.from)}" data-to="${html(edge.to)}" stroke-width="${width}"
    d="M${inset(a, 26)} Q${mid.x} ${mid.y} ${inset(b, 29)}" marker-end="url(#tip)">
    <title>${html(edge.from)} → ${html(edge.to)} · ${Number(edge.count)} mentions</title></path>`;
}

function graphNode(name: string, point: Point, status: string, above: boolean) {
  return `<g class="node ${tone(status)}" transform="translate(${point.x} ${point.y})"
    tabindex="0" role="button" data-node="${html(name)}" data-key="node-${html(name)}" aria-label="${html(name)}, ${html(status)}">
    <title>${html(name)} · ${html(status)}</title>
    <circle class="ring" r="21"/>
    <text class="glyph" y="4">${html(initials(name))}</text>
    <text class="label" y="${above ? -32 : 40}">${html(shorten(name, 14))}</text></g>`;
}

function highlight(name: string) {
  for (const node of all('#topology [data-node]')) {
    node.classList.toggle('highlight', name === node.dataset.node);
  }
  for (const link of all('#topology .link')) {
    link.classList.toggle('dim', !!name && link.dataset.from !== name && link.dataset.to !== name);
  }
}

function graph() {
  const edges = snapshot.graph?.edges ?? [];
  const members = participants();
  const n = members.length;
  const box = el('topology');
  const radius = Math.max(108, n * 21, Math.min(230, (Math.min(box.clientWidth, box.clientHeight) - 140) / 2));
  const width = radius * 2 + 144, height = radius * 2 + 116;
  const center = { x: width / 2, y: height / 2 - 10 };
  const points = new Map([['coordinator', center]]);
  let spokes = '';
  let nodes = `<g transform="translate(${center.x} ${center.y})" aria-label="Gemini Coordinator">
    <circle r="43" fill="var(--bg)" stroke="url(#ocean)" stroke-width="2.5"/>
    <use href="#hub" x="-13" y="-32" width="26" height="26"/>
    <text y="9" fill="var(--text)" font-weight="650">Gemini</text>
    <text y="23" fill="var(--muted)" font-size="11">Coordinator</text></g>`;
  members.forEach((w, index) => {
    const angle = 2 * Math.PI * index / n - (n === 2 ? 0 : Math.PI / 2 - Math.PI / n);
    const point = { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
    points.set(w.name, point);
    spokes += `<line class="spoke" x1="${center.x}" y1="${center.y}" x2="${point.x}" y2="${point.y}"/>`;
    nodes += graphNode(w.name, point, status(w), point.y < center.y - 1);
  });
  const scale = Math.max(.78, Math.min(1, box.clientWidth / width, box.clientHeight / height));
  update('topology', `<svg width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}" text-anchor="middle" aria-label="Swarm topology">
    <defs><marker id="tip" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M0 0L10 5L0 10Z" fill="var(--blue)"/></marker></defs>
    ${spokes}${edges.map(edge => arrow(edge, points)).join('')}${nodes}</svg>`);
  el('edge-count').textContent = `${edges.reduce((sum, edge) => sum + edge.count, 0)} mentions`;
  const w = members.find(w => w.name === graphSelection);
  update('legend', w?.status === 'relay' ? `<strong class="truncate">@${html(w.name)}</strong> Bot relay · No automatic delivery`
    : w ? `<strong class="truncate">${html(w.name)}</strong>${badge(w)}${actionButton('inspect', 'Inspect', w.name)}`
    : '<span>Arrows point to mentioned workers. Thicker lines show more mentions.</span>');
  highlight(graphSelection);
}

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return (hours ? hours + 'h ' : '') + (minutes ? minutes % 60 + 'm ' : '') + seconds % 60 + 's';
}

function updateTimers() {
  if (document.hidden || tab !== 'overview') return;
  for (const timer of all('main [data-start]')) {
    timer.textContent = elapsed(Date.now() - Number(timer.dataset.start));
  }
}
window.setInterval(updateTimers, 1000);

const sessionRows = () => [...(snapshot.desktop?.sessions ?? []), ...(snapshot.managedSessions ?? [])]
  .sort((a, b) => (Date.parse(b.lastActivity || '') || 0) - (Date.parse(a.lastActivity || '') || 0));
const chat = sessionPanel(args => call('ui_session', { ...args, hostConversationId }), () => void refresh(), openSession);
const settings = settingsPanel(args => call<SettingsSnapshot>('ui_settings', args), () => {
  ++revision;
  void refresh();
});

let openingSession = false;
async function openSession(threadId: string) {
  if (openingSession || !snapshot.desktop?.sessions.some(s => s.threadId === threadId)) return;
  openingSession = true;
  try {
    const { openInHost } = await call<{ openInHost?: string }>('ui_open_session', { threadId, hostConversationId });
    if (openInHost) {
      const result = await app.openLink({ url: openInHost }, { timeout: 5000 }).catch(() => ({ isError: true }));
      if (result.isError) notify('Could not open Codex Desktop. Thread link — ' + openInHost, true, true);
    }
  } catch (error) {
    notify(errorText(error), true, true);
  } finally {
    openingSession = false;
  }
}

const archiveLimit = 100;
let archived = false;
let selecting = false;
let archiving = false;
const selection = new Map<string, string>();

function clearSelection() {
  selecting = false;
  selection.clear();
}

// Preserve the scope of unbound Swarm links even on the Projects tab.
// A selection in the global sidebar never changes the bot scope.
function dashboardArgs() {
  return { hostConversationId, scopeFromSwarm, sessionPage,
    swarmId: dashboardView === 'swarms' || scopeFromSwarm ? swarmId || undefined : undefined,
    ...(!legacyTools && { dashboardView }) };
}

function archiveCandidates() {
  return sessionRows().filter(s => s.control?.canArchive && s.control.token && s.turnId &&
    !!s.control.archived === archived);
}

function archiveControls() {
  const rows = archiveCandidates();
  for (const [id, turn] of selection) {
    if (!rows.some(s => s.threadId === id && s.turnId === turn)) selection.delete(id);
  }
  const count = snapshot.archiveCount ?? 0;
  const verb = archived ? 'Restore' : 'Archive';
  if (selecting && !rows.length) clearSelection();
  if (selecting) return `<div class="archive-actions row">
    <button data-batch="all">${selection.size === Math.min(rows.length, archiveLimit) ? 'Clear' : rows.length > archiveLimit ? 'Select first 100' : 'Select all'}</button>
    <button data-batch="apply" class="primary" ${!selection.size || archiving ? 'disabled' : ''}>${verb} (${selection.size})</button>
    <button data-batch="cancel">Cancel</button></div>`;
  return `<div class="archive-actions row">
    ${rows.length ? '<button data-batch="select">Select</button>' : ''}
    ${count || archived ? `<button data-batch="view">${icon(archived ? 'restore' : 'archive')}${archived ? 'Back to sessions' : 'Archived (' + count + ')'}</button>` : ''}
  </div>`;
}

function archiveAction(s?: Session) {
  if (!s?.control?.canArchive || !s.control.token || !s.turnId) return '';
  const checked = selection.get(s.threadId) === s.turnId;
  const action = selecting ? checked ? 'Selected' : 'Select' : archived ? 'Restore' : 'Archive';
  const hint = selecting ? action : archived ? 'Restore to the dashboard' : 'Hide from this dashboard until the next turn. Keep chat, worktree and notifications.';
  return `<button class="archive-action" type="button" data-archive="${html(s.threadId)}" data-key="archive-${html(s.threadId)}"
    title="${hint}" aria-label="${action} ${html(s.title || s.name)}" ${selecting ? `aria-pressed="${checked}"` : ''} ${archiving ? 'disabled' : ''}>
    ${selecting ? '<i aria-hidden="true">' + (checked ? '✓' : '') + '</i>' : icon(archived ? 'restore' : 'archive')}${action}</button>`;
}

async function saveArchive(rows: Session[]) {
  if (archiving || !rows.length) return;
  const archive = !archived;
  const items = rows.map(s => ({ threadId: s.threadId, turnId: s.turnId, token: s.control?.token }));
  archiving = true;
  render();
  try {
    const result = await call<{ count: number }>('ui_archive', { ...dashboardArgs(), archive, items });
    notify(`${archive ? 'Archived' : 'Restored'} ${result.count} session${result.count === 1 ? '' : 's'}.`);
    clearSelection();
    if (!archive && result.count === snapshot.archiveCount) { archived = false; sessionPage = 0; reorderSessions = true; }
  } catch (error) { notify(errorText(error), true); }
  finally {
    archiving = false;
    ++revision;
    void refresh();
  }
}

function archiveClick(target: HTMLElement) {
  if (archiving) return;
  const rows = archiveCandidates();
  const action = target.dataset.batch;
  if (action === 'view') {
    clearSelection();
    archived = !archived;
    sessionPage = 0;
    main.scrollTop = 0;
    return reloadSessions();
  }
  if (action === 'select') selecting = true;
  else if (action === 'cancel') clearSelection();
  else if (action === 'all') {
    const clear = selection.size === Math.min(rows.length, archiveLimit);
    selection.clear();
    if (!clear) for (const s of rows.slice(0, archiveLimit)) selection.set(s.threadId, s.turnId!);
  } else if (action === 'apply') {
    return void saveArchive(rows.filter(s => selection.get(s.threadId) === s.turnId));
  } else {
    const s = rows.find(row => row.threadId === target.dataset.archive);
    if (!s) return;
    if (!selecting) return void saveArchive([s]);
    if (!selection.delete(s.threadId)) {
      if (selection.size >= archiveLimit) return notify('Select up to 100 sessions at a time.', true);
      selection.set(s.threadId, s.turnId!);
    }
  }
  render();
}

const savingSpeed = new Set<string>();

function speedSwitch(session?: Session) {
  if (session?.source === 'desktop') {
    return '<span class="desktop-speed" title="Change speed in Codex Desktop">Speed in Desktop</span>';
  }
  const fast = session ? session.control?.nextFast : snapshot.newSessionSpeed?.fast;
  if (fast == null) return '';
  const id = session?.threadId ?? '';
  const saving = savingSpeed.has(id);
  const pending = session?.control?.speedPending;
  const scope = session ? 'from the next turn of this session' : 'for new plugin sessions across all bots';
  const hint = 'Use ' + (fast ? 'Standard' : 'Fast') + ' ' + scope + '. Fast uses more credits.';
  const disabled = session && (!session.turnId || session.status === 'starting');
  return `<button type="button" role="switch" class="speed" data-speed="${html(id)}" data-key="speed-${html(id)}"
    aria-label="Fast ${scope}" aria-checked="${fast}" aria-busy="${saving}" ${disabled ? 'disabled' : ''}
    title="${disabled ? 'Wait for this turn to start.' : hint}">
    ${pending ? '<span>Next</span>' : ''}${icon('bolt')}${fast ? 'Fast' : 'Standard'}<i aria-hidden="true"></i></button>`;
}

async function changeSpeed(threadId: string) {
  if (savingSpeed.has(threadId)) return;
  const session = threadId ? snapshot.managedSessions?.find(s => s.threadId === threadId) : undefined;
  const item = threadId ? session?.control : snapshot.newSessionSpeed;
  const fast = threadId ? session?.control?.nextFast : snapshot.newSessionSpeed?.fast;
  if (!item?.token || fast == null) return;
  const args = session ? { action: 'speed', threadId, expectedTurnId: session.turnId, hostConversationId }
    : { action: 'defaultSpeed' };
  savingSpeed.add(threadId);
  render();
  try {
    await call('ui_session', { ...args, token: item.token, fast: !fast });
    ++revision;
    const label = fast ? 'Standard' : 'Fast';
    notify(session ? label + ' starting next turn.' : label + ' for new sessions across all bots.');
    if (!session) settings.refresh();
  } catch (error) {
    notify(errorText(error), true);
  } finally {
    savingSpeed.delete(threadId);
    await refresh();
  }
}

function sessionRate(s: Session) {
  const usage = s.usage;
  const live = usage ? usage.recentTps != null : s.status === 'working';
  const label = live ? 'TPS' : 'Avg TPS';
  const rate = usage?.recentTps ?? usage?.averageTps;
  const value = rate?.toFixed(1) ?? '—';
  const details = usage ? [
    ...(live ? [['Last 30 seconds', value + ' TPS']] : []),
    ['Turn average', usage.averageTps.toFixed(1) + ' TPS'],
    ['Turn input', usage.inputTokens.toLocaleString()],
    ['Turn output', usage.outputTokens.toLocaleString()],
    ...(usage.sessionInputTokens != null && usage.sessionOutputTokens != null ? [
      ['Session input', usage.sessionInputTokens.toLocaleString()],
      ['Session output', usage.sessionOutputTokens.toLocaleString()],
    ] : []),
  ] : [];
  const description = usage ? details.map(pair => pair.join(' ')).join(', ') : 'Turn usage unavailable';
  return `<div class="session-rate" tabindex="0" role="group" data-key="rate-${html(s.threadId)}"
      aria-label="${html(description)}">
    <div class="row">${icon('tokens')}${label}</div>
    <strong>${html(value)}</strong>
    <div class="rate-detail" aria-hidden="true">${details.length
      ? details.map(([title, text]) => `<span>${title}</span><b>${html(text)}</b>`).join('')
      : '<span>Turn usage unavailable</span>'}</div>
  </div>`;
}

function sessionTiming(s: Session, state: string) {
  const started = Date.parse(s.runStartedAt || '');
  const ended = Date.parse(s.runEndedAt || '');
  const live = Number.isFinite(started) && state === 'working' && !s.runEndedAt;
  const duration = Number.isFinite(ended - started) ? elapsed(ended - started) : '—';
  const last = new Date(s.lastActivity || '');
  const lastText = Number.isFinite(last.getTime()) ? last.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }) : '—';
  return `<div><div class="row">${icon('clock')}Run time</div><time${live ? ' data-start="' + started + '"' : ''}>${duration}</time></div>
      ${sessionRate(s)}
      <div><div class="row">${icon('pulse')}Last active</div><time title="${html(s.lastActivity)}">${html(lastText)}</time></div>`;
}

function desktopCard(s: Session, online: boolean) {
  const c = s.control;
  const plugin = s.source === 'worker' || c?.owner === 'plugin';
  const state = online || plugin ? s.status : 'unknown';
  const live = state === 'working' || state === 'starting';
  const route = plugin ? 'Plugin' : c?.owner === 'desktop' ? 'Codex Desktop' : s.allowQueue ? 'Desktop · Queue enabled' : 'Desktop · Read only';
  const openLabel = c?.canOpen ? 'Open in Codex Desktop' : 'View conversation';
  const group = dashboardView === 'projects' && s.swarmId
    ? snapshot.swarms?.find(swarm => swarm.swarmId === s.swarmId) : undefined;
  const title = group && s.name && s.title === `@${s.name} · ${group.title}` ? '@' + s.name : s.title || s.threadId;
  const dispatch = s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase) ? s.dispatch : undefined;
  const question = s.question?.answerIn === 'desktop' ? 'Answer in Codex Desktop'
    : s.question?.answerIn === 'pending' ? 'Answer submitted' : 'Question received';
  return `<article class="card session-card" data-thread="${html(s.threadId)}">
    <div class="row"><div class="identity"><h3>
      <button type="button" class="session-link" data-key="open-${html(s.threadId)}"
        title="${openLabel} · ${html(title)}" aria-label="${openLabel} · ${html(title)}">
        <span class="truncate">${html(title)}</span>${icon(c?.canOpen ? 'open' : 'chat')}</button></h3>
      <p class="small">${s.parentThreadId ? 'Subagent · ' : ''}${route}
        ${accessLabel(s.sandbox) ? ' · ' + accessLabel(s.sandbox) : ''}
        ${s.board === 'relay' ? ' · @' + html(s.name) + ' · Bot relay' : ''}
        · <code title="${html(s.threadId)}">${html(s.threadId.slice(-8))}</code> ${speedSwitch(s)}</p>
      ${group ? `<button class="swarm-link" data-swarm="${html(group.swarmId)}" data-key="group-${html(s.threadId)}"
        title="Open Swarm · ${html(group.title)}">${icon('team')}<span class="truncate">${html(group.title)}</span>${icon('open')}</button>` : ''}</div>
      <span class="badge ${state === 'working' ? 'info' : state === 'unknown' ? 'warning' : ''}">
        <i class="dot ${live ? 'pulse' : ''}"></i>${html(state)}</span></div>
    <div class="task-summary"><span class="small">Latest task</span>
      <p title="${html(s.taskSummary)}">${html(s.taskSummary || (s.dispatch ? 'Summary unavailable' : 'No task dispatched'))}</p></div>
    ${s.question ? '<p>' + question + '</p>' : ''}
    ${dispatch ? '<p class="small">Dispatch · ' + html(dispatch.phase) + (dispatch.resume ? ' · ' + html(dispatch.resume) : '') + '</p>' : ''}
    ${s.issue ? '<p>' + html(s.issue) + '</p>' : ''}
    <div class="footer row">
      ${sessionTiming(s, state)}
    </div>
    <div class="session-actions row">
      ${archiveAction(s)}
      <button type="button" class="chat-button" data-chat data-key="chat-${html(s.threadId)}" ${c?.token ? '' : 'disabled'}>
        ${icon('chat')}${s.question?.answerIn === 'antigravity' ? 'View question' : c?.canSteer ? 'Chat & steer' : 'Conversation'}</button>
      ${c?.canInterrupt ? '<button type="button" data-stop class="danger">Interrupt</button>' : ''}
    </div></article>`;
}

// Map#set updates a live row without changing its position. The input is already
// newest first, so new projects and new threads append in activity order.
const projectGroups = new Map<string, Map<string, Session>>();
function groupSessions(rows: Session[], projects: boolean) {
  const groups = projects ? projectGroups : new Map<string, Map<string, Session>>();
  for (const row of rows) {
    const path = row.projectWorkspace || row.workspace;
    const group = groups.get(path) ?? new Map<string, Session>();
    group.set(row.threadId, row);
    groups.set(path, group);
  }
  // Prune after inserting so a project retains its slot even if all its cards changed.
  const current = new Set(rows);
  for (const [path, group] of groups) {
    for (const [id, row] of group) if (!current.has(row)) group.delete(id);
    if (!group.size) groups.delete(path);
  }
  return groups;
}

let listPress: { pointerId: number; row?: Session } | undefined;
let pressTimer: number;
let listDeferred = false;
function releaseList() {
  if (!listPress) return;
  clearTimeout(pressTimer);
  listPress = undefined;
  if (listDeferred) {
    listDeferred = false;
    render();
  }
}

function desktopSessions() {
  // Only defer this subtree. The snapshot and open conversation stay live.
  if (listPress) { listDeferred = true; return; }
  const projects = dashboardView === 'projects';
  // Native members use the worker cards on their Swarm's Overview.
  const desktop = { sessions: sessionRows().filter(s => archived ? s.control?.archived :
      !s.control?.archived && (projects || s.board === 'relay')),
    sidecarReady: snapshot.desktop?.sidecarReady ?? true };
  const warning = el('session-warning');
  warning.textContent = snapshot.sessionWarning || snapshot.archiveWarning || '';
  warning.hidden = !warning.textContent || (!projects && tab !== 'overview');
  const show = (projects || tab === 'overview') && (!!desktop.sessions.length || archived ||
    !!snapshot.archiveCount && projects || (snapshot.sessionPages ?? 1) > 1);
  const groups = groupSessions(desktop.sessions, projects);
  el('desktop').hidden = !show;
  if (!show) {
    if (!desktop?.sessions.length) update('desktop', '');
    return;
  }
  const sections = Array.from(groups, ([path, group]) => {
    const sessions = Array.from(group.values());
    const folder = path.split('/').filter(Boolean).at(-1) || path;
    return `<div class="workspace-group">
      <div class="workspace-heading row" title="${html(path)}">${icon('folder')}
        <strong class="truncate">${html(folder)}</strong><span class="small">${sessions.length}</span>
        <span class="small truncate">${html(path)}</span></div>
      <div class="card-grid">${sessions.map(s => desktopCard(s, desktop.sidecarReady)).join('')}</div></div>`;
  });
  const pages = snapshot.sessionPages ?? 1;
  const pager = pages > 1 ? `<div class="row session-pages">
    <button data-page="${sessionPage - 1}" ${!sessionPage ? 'disabled' : ''}>Previous</button>
    <span class="small">Page ${sessionPage + 1} of ${pages}</span>
    <button data-page="${sessionPage + 1}" ${sessionPage + 1 >= pages ? 'disabled' : ''}>Next</button></div>` : '';
  const heading = archived ? 'Archived' : projects ? 'Sessions' : 'Relay sessions';
  update('desktop', `<div class="section-title row"><h2>${heading}</h2><span>${archived ? snapshot.archiveCount : snapshot.sessionCount ?? desktop.sessions.length}</span>
    ${snapshot.desktop && !desktop.sidecarReady ? '<span>Sidecar offline</span>' : ''}${archiveControls()}</div>${pager}
    ${sections.join('') || blank(archived ? 'No archived sessions' : 'No active cards', archived ? 'New turns return to Sessions automatically.' : 'Open Archived to restore sessions.')}`);
  updateTimers();
}

function render() {
  const projects = dashboardView === 'projects';
  const swarm = snapshot.swarm;
  const choices = [...(snapshot.swarms ?? [])];
  if (swarm && !choices.some(item => item.swarmId === swarm.swarmId)) choices.unshift(swarm);
  for (const button of all('[data-panel]')) {
    if (button.dataset.panel === dashboardView) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  el('scope').textContent = hostConversationId ? 'This bot' : scopeFromSwarm ? 'This swarm' : 'All bots';
  el('swarm-tools').hidden = projects || !choices.length;
  update('swarm', choices.map(item =>
    `<option value="${html(item.swarmId)}">${html(item.title)}${item.status === 'closed' ? ' · Closed' : ''}</option>`
  ).join('') || '<option value="">No swarms</option>');
  selector.value = swarmId;
  selector.disabled = !choices.length || archiving;
  const context = el('swarm-context');
  context.textContent = swarm ? [swarm.workspace.split('/').filter(Boolean).at(-1), workers.length + (workers.length === 1 ? ' worker' : ' workers')].join(' · ') : '';
  context.title = swarm?.workspace || '';
  el('new-speed').hidden = snapshot.newSessionSpeed?.fast == null;
  update('new-speed', snapshot.newSessionSpeed ? '<span>New sessions</span>' + speedSwitch() : '');
  el('usage').hidden = !swarm;
  selector.title = swarm?.title || 'Select swarm';
  const total = workers.reduce((sum, w) => sum + tokens(w), 0);
  el('count').textContent = number.format(total);
  el('usage').title = `${total.toLocaleString()} tokens`;
  const closed = swarm?.status === 'closed';
  const live = workers.some(running) || sessionRows().some(s => ['starting', 'working'].includes(s.status) && (s.source === 'worker' || snapshot.desktop?.sidecarReady));
  const failed = !el('connection').hidden;
  el('live').className = 'badge ' + (failed ? 'error' : live ? 'success' : '');
  update('live', `<i class="dot ${live && !failed ? 'pulse' : ''}"></i>${failed ? 'Offline' : live ? 'Live' : closed ? 'Closed' : 'Idle'}`);
  for (const button of all('[data-tab]')) {
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const noWorkers = !projects && tab === 'workers' && !selected;
  desktopSessions();
  chat.sync(sessionRows());
  for (const pane of all('main > section:not(#empty)')) pane.hidden = projects || !swarm || pane.id !== tab || noWorkers || (archived && tab === 'overview');
  const empty = el('empty');
  empty.hidden = (!projects && !!swarm && !noWorkers) || !el('desktop').hidden;
  if (!empty.hidden) {
    const loading = !snapshot.swarms || (!projects && !swarm && !!choices.length);
    empty.querySelector('h2')!.textContent = loading ? 'Loading…' : projects ? 'No sessions yet' : !swarm ? 'No swarms yet' : 'No workers yet';
    empty.querySelector('p')!.textContent = loading ? '' : projects
      ? 'Start a session or attach a Codex Desktop thread to see it here.'
      : !swarm ? 'Start a swarm with /codex-swarm in an Antigravity conversation.'
      : 'Workers appear here as soon as the coordinator starts them.';
  }
  if (!projects && swarm && !noWorkers) {
    if (tab === 'overview') overview(swarm, total);
    if (tab === 'board') board();
    if (tab === 'workers') inspector();
    if (tab === 'graph') graph();
  }
  el('unread').hidden = (messages.at(-1)?.seq ?? 0) <= lastRead;
  controls();
}

function controls() {
  const locked = dashboardView !== 'swarms' || busy || !connected || !snapshot.swarm || snapshot.swarm.status === 'closed';
  const stopped = (w?: Worker) => !w || w.killed || w.worktreeRemoved;
  for (const button of document.querySelectorAll<HTMLButtonElement>('.composer button, [data-action="cancel"], [data-action="kill"], [data-action="guide"]')) {
    const worker = workers.find(w => w.name === (button.dataset.name || selected));
    button.disabled = locked || (!button.closest('#post') && (stopped(worker) ||
      (button.dataset.action === 'cancel' && !running(worker!))));
  }
  messageBox.disabled = steerActive.disabled = locked;
  guidance.disabled = locked || !!stopped(workers.find(w => w.name === selected));
}

function selectWorker(name: string) {
  if (selected === name) return;
  selected = name;
  guidance.value = '';
  firstDetail = true;
  detail = undefined;
}

function resetSwarm(id: string) {
  if (swarmId === id) return;
  swarmId = id;
  snapshot = { swarms: snapshot.swarms, newSessionSpeed: snapshot.newSessionSpeed };
  workers = [];
  messages = [];
  selectWorker('');
  filter.value = messageBox.value = graphSelection = '';
  firstFeed = true;
  steerActive.checked = false;
  lastRead = 0;
  main.scrollTop = 0;
  notify('');
}

// open_board and a still-running previous daemon return the combined layout.
// Keep hidden sessions out of batch selection until the server is upgraded.
function splitLegacySnapshot(data: Snapshot) {
  const current = data.swarm?.swarmId;
  if (dashboardView === 'projects') {
    const roster = data.managedSessions?.filter(s => current && s.swarmId === current &&
      s.board === 'native' && !!s.control?.archived === archived) ?? [];
    if (data.sessionCount != null) data.sessionCount += roster.length;
    data.swarm = null;
    data.workers = [];
    data.board = undefined;
    return;
  }
  const member = (s: Session) => !!current && s.swarmId === current;
  if (data.desktop) data.desktop.sessions = data.desktop.sessions.filter(member);
  data.managedSessions = data.managedSessions?.filter(member);
  const members = [...(data.desktop?.sessions ?? []), ...(data.managedSessions ?? [])];
  data.archiveCount = members.filter(s => s.control?.archived).length;
  data.sessionCount = members.filter(s => s.board === 'relay').length;
  data.sessionPage = 0;
  data.sessionPages = 1;
}

let reorderSessions = false;
function reloadSessions() {
  ++revision;
  reorderSessions = true;
  void refresh();
}

function accept(data: Snapshot) {
  // Large snapshots share the original worker fields with the chat panel.
  for (const w of data.workers ?? []) {
    if (w.session && w.threadId) {
      (data.managedSessions ??= []).push({ ...w.session, source: 'worker', name: w.name,
        threadId: w.threadId, turnId: w.turnId, status: w.status, lastActivity: w.lastActivity,
        board: 'native', swarmId: data.swarm?.swarmId, title: '@' + w.name, workspace: w.cwd || data.swarm?.workspace || '' });
    }
  }
  if (!data.dashboardView) splitLegacySnapshot(data);
  if (dashboardView === 'swarms') resetSwarm(data.swarm?.swarmId ?? '');
  if (reorderSessions || (snapshot.sessionPage ?? 0) !== (data.sessionPage ?? 0)) projectGroups.clear();
  reorderSessions = false;
  snapshot = data;
  sessionPage = data.sessionPage ?? 0;
  workers = data.workers ?? [];
  messages = data.board?.messages ?? [];
  if (dashboardView === 'swarms' && !workers.some(w => w.name === selected)) selectWorker(workers[0]?.name ?? '');
  el('connection').hidden = true;
  render();
  if (restoreScroll != null) {
    main.scrollTop = restoreScroll;
    restoreScroll = undefined;
  }
  if (dashboardView === 'swarms' && !swarmId && data.swarms?.length) {
    resetSwarm(data.swarms.find(s => s.status === 'active')?.swarmId ?? data.swarms[0].swarmId);
    void refresh();
  }
}

function showError(error: unknown) {
  el('connection').textContent = errorText(error);
  el('connection').hidden = false;
  render();
}

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const result = await app.callServerTool({ name, arguments: args }, { timeout: 30000 });
  if (result.isError || !result.structuredContent) {
    const text = result.content?.find(block => block.type === 'text');
    throw new Error(text?.text || `${name} failed`);
  }
  return result.structuredContent as T;
}

// At most one refresh cycle runs. A selection change supersedes pending results,
// and multiple requests while busy coalesce into one immediate refresh.
let revision = 0;
let polling = false;
let queued = false;
let timer: number;
async function refresh() {
  clearTimeout(timer);
  if (!connected || document.hidden || (!entryReceived && app.getHostContext()?.toolInfo)) return;
  if (polling) {
    queued = true;
    return;
  }
  polling = true;
  refreshButton.setAttribute('aria-busy', 'true');
  const generation = revision;
  try {
    const data = await call<Snapshot>('ui_snapshot', { ...dashboardArgs(), ...(archived && { archived }) });
    if (generation !== revision) return;
    if (scopeFromSwarm && data.hostConversationId) {
      hostConversationId = data.hostConversationId;
      scopeFromSwarm = false;
    }
    accept(data);
    if (!document.hidden && dashboardView === 'swarms' && tab === 'workers' && selected) {
      const name = selected;
      const info = await call<Detail>('ui_worker_detail', { swarmId, name, tailLines: 100 });
      if (generation !== revision || tab !== 'workers' || name !== selected) return;
      detail = info;
      inspector();
    }
  } catch (error) {
    if (!legacyTools && errorText(error).includes('Unexpected argument: dashboardView')) {
      // The installed HTML can be refreshed before an older MCP process exits.
      legacyTools = true;
      queued = true;
    } else if (generation === revision) showError(error);
  } finally {
    polling = false;
    refreshButton.setAttribute('aria-busy', 'false');
    const active = workers.some(running) || sessionRows().some(s => s.status === 'working' ||
      (s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase)));
    if (!document.hidden) timer = window.setTimeout(refresh, queued ? 0 : active ? 1500 : 2500);
    queued = false;
  }
}

function switchPanel(next: DashboardView, target?: string) {
  if (archiving || (dashboardView === next && !target)) return;
  projectGroups.clear();
  if (dashboardView === 'projects') projectPosition = { page: sessionPage, scroll: main.scrollTop, archived };
  ++revision;
  opening = undefined;
  clearSelection();
  dashboardView = next;
  const projects = next === 'projects';
  archived = projects && projectPosition.archived;
  sessionPage = projects ? projectPosition.page : 0;
  restoreScroll = projects ? projectPosition.scroll : undefined;
  main.scrollTop = 0;
  notify('');
  if (target) {
    tab = 'overview';
    resetSwarm(target);
  }
  snapshot = { swarms: snapshot.swarms, newSessionSpeed: snapshot.newSessionSpeed };
  workers = [];
  messages = [];
  render();
  void refresh();
}

function switchTab(next: string) {
  if (tab !== next) main.scrollTop = 0;
  tab = next;
  render();
  if (next === 'workers') void refresh();
}

async function perform(name: string, payload: Record<string, unknown>, feedback: string) {
  if (busy || !connected || dashboardView !== 'swarms' || !snapshot.swarm || snapshot.swarm.status === 'closed') return;
  const id = swarmId;
  busy = true;
  controls();
  try {
    const result = await call<{ relayTo?: string[] }>(name, { swarmId: id, ...payload });
    if (id !== swarmId || dashboardView !== 'swarms') return;
    if (name === 'ui_post_board') {
      if (result.relayTo?.length) feedback += ' · Bot relay needed for ' + result.relayTo.map(n => '@' + n).join(', ');
      messageBox.value = '';
      firstFeed = true;
      filter.value = '';
    }
    if (name === 'ui_steer' && selected === payload.name) guidance.value = '';
    notify(feedback);
    void refresh();
  } catch (error) {
    if (id === swarmId) notify(errorText(error), true);
  } finally {
    busy = false;
    controls();
  }
}

selector.onchange = () => {
  opening = undefined;
  archived = false;
  clearSelection();
  ++revision;
  sessionPage = 0;
  resetSwarm(selector.value);
  render();
  void refresh();
};
filter.onchange = () => {
  firstFeed = true;
  board();
};
settingsButton.onclick = () => settings.open();
refreshButton.onclick = reloadSessions;
el('notice').querySelector('button')!.onclick = () => notify('');
el('post').onsubmit = event => {
  event.preventDefault();
  const text = messageBox.value.trimEnd();
  if (text) void perform('ui_post_board', { text, steer: steerActive.checked }, 'Posted to the board');
};
messageBox.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    el<HTMLFormElement>('post').requestSubmit();
  }
};
el('steer').onsubmit = event => {
  event.preventDefault();
  const message = guidance.value.trim();
  if (message && selected) void perform('ui_steer', { name: selected, message }, `Guidance sent to @${selected}`);
};

el('desktop').addEventListener('pointerdown', event => {
  if (dashboardView !== 'projects' || !event.isPrimary || event.button !== 0) return;
  const id = (event.target as Element).closest<HTMLElement>('[data-thread]')?.dataset.thread;
  const row = id ? sessionRows().find(s => s.threadId === id) : undefined;
  clearTimeout(pressTimer);
  listPress = { pointerId: event.pointerId, row };
  pressTimer = window.setTimeout(releaseList, 10000);
});
// Let the delegated click handlers finish before replacing their target.
window.addEventListener('click', releaseList);
window.addEventListener('pointerup', event => {
  if (listPress?.pointerId !== event.pointerId) return;
  clearTimeout(pressTimer);
  pressTimer = window.setTimeout(releaseList, 400); // Drag/release outside with no click.
}, true);
window.addEventListener('pointercancel', event => {
  if (listPress?.pointerId === event.pointerId) releaseList();
}, true);
window.addEventListener('blur', releaseList);

el('desktop').addEventListener('click', event => {
  const target = event.target as Element;
  const threadId = target.closest<HTMLElement>('[data-thread]')?.dataset.thread;
  const row = threadId ? sessionRows().find(s => s.threadId === threadId) : undefined;
  // A delayed action must not transfer to a new binding or a different turn.
  const pressed = listPress?.row;
  if (pressed && (!row || threadId !== pressed.threadId || row.control?.token !== pressed.control?.token ||
      (target.closest('[data-archive], [data-speed], [data-stop]') && row.turnId !== pressed.turnId) ||
      (target.closest('[data-speed]') && row.control?.nextFast !== pressed.control?.nextFast))) {
    event.stopPropagation();
    releaseList();
    return;
  }
  const group = target.closest<HTMLButtonElement>('[data-swarm]')?.dataset.swarm;
  if (group) return switchPanel('swarms', group);
  if (target.closest('.session-rate, [data-speed], [data-archive], [data-batch]')) return;
  const page = target.closest<HTMLButtonElement>('[data-page]')?.dataset.page;
  if (page !== undefined) {
    clearSelection();
    sessionPage = Number(page);
    main.scrollTop = 0;
    reloadSessions();
    return;
  }
  if (!threadId || !row || event.detail > 1) return;
  // Keep selecting text in the task summary possible without switching apps.
  const selection = window.getSelection();
  if (!target.closest('button') && selection && !selection.isCollapsed && selection.containsNode(target, true)) return;
  if (target.closest('[data-stop]')) { chat.open(row); el<HTMLButtonElement>('chat-interrupt').click(); }
  else if (target.closest('[data-chat]') || !row.control?.canOpen) chat.open(row);
  else void openSession(threadId);
});

document.addEventListener('click', event => {
  const target = (event.target as Element).closest<HTMLElement>('button, [data-node]');
  if (!target) return;
  if (target.dataset.panel) return switchPanel(target.dataset.panel as DashboardView);
  if (target.dataset.archive || target.dataset.batch) return archiveClick(target);
  if (target.dataset.speed !== undefined) return void changeSpeed(target.dataset.speed);
  const { action, name = selected, tab: next, view: subview, node, file } = target.dataset;
  if (next) switchTab(next);
  if (subview) {
    view = subview;
    firstDetail = true;
    inspector();
  }
  if (action === 'chat') {
    const threadId = target.closest<HTMLElement>('[data-thread]')?.dataset.thread;
    const session = snapshot.managedSessions?.find(s => s.threadId === threadId);
    if (session) chat.open(session);
  }
  if (action === 'inspect' || action === 'guide') {
    selectWorker(name);
    if (tab !== 'workers') view = 'summary';
    switchTab('workers');
    if (action === 'guide') guidance.focus();
  }
  if (action === 'cancel') void perform('ui_cancel', { name, kill: false }, `Interrupted @${name}`);
  if (action === 'kill') {
    const id = swarmId;
    dialog.querySelector('p')!.textContent = `Permanently stop @${name} and archive its thread? You won't be able to steer it again.`;
    dialog.returnValue = '';
    dialog.onclose = () => {
      if (id === swarmId && dialog.returnValue === 'kill') void perform('ui_cancel', { name, kill: true }, `Stopped @${name}`);
    };
    dialog.showModal();
  }
  if (file) void openFile(file);
  if (node) {
    graphSelection = graphSelection === node ? '' : node;
    graph();
  }
});

const topology = el('topology');
topology.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  (event.target as Element).closest('[data-node]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
});
for (const type of ['pointerover', 'focusin']) topology.addEventListener(type, event => {
  const node = (event.target as Element).closest<HTMLElement>('[data-node]');
  if (node) highlight(node.dataset.node!);
});
for (const type of ['pointerout', 'focusout']) topology.addEventListener(type, () => highlight(graphSelection));
new ResizeObserver(() => { if (!el('graph').hidden) graph(); }).observe(topology);

function applyContext(context?: McpUiHostContext) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

app.ontoolinput = ({ arguments: args }) => {
  ++revision;
  projectGroups.clear();
  entryReceived = true;
  archived = false;
  clearSelection();
  sessionPage = 0;
  const nextHost = typeof args?.hostConversationId === 'string' ? args.hostConversationId : undefined;
  const nextSwarm = typeof args?.swarmId === 'string' ? args.swarmId : '';
  dashboardView = nextSwarm ? 'swarms' : 'projects';
  projectPosition = { page: 0, scroll: 0, archived: false };
  restoreScroll = undefined;
  tab = 'overview';
  main.scrollTop = 0;
  opening = { swarm: nextSwarm, host: nextHost };
  scopeFromSwarm = !!nextSwarm && nextHost === undefined;
  snapshot = {};
  workers = [];
  messages = [];
  selectWorker('');
  hostConversationId = nextHost;
  resetSwarm(nextSwarm);
  if (connected) {
    render();
    void refresh();
  }
};
app.ontoolresult = result => {
  if (entryReceived && !opening) return;
  if (result.isError) {
    const block = result.content?.find(item => item.type === 'text');
    showError(block?.text || 'Unable to open this swarm.');
    return;
  }
  if (!result.structuredContent) return;
  const data = result.structuredContent as Snapshot;
  // Discard late results from an earlier tool call in the same pane.
  if ((opening?.swarm && data.swarm?.swarmId !== opening.swarm) ||
      (opening?.host && data.hostConversationId !== opening.host)) return;
  opening = undefined;
  // A completed app-only refresh already has scoped chat controls that the
  // opening tool result lacks. Don't replace them with a late initial result.
  if (entryReceived && snapshot.swarms) return;
  entryReceived = true;
  ++revision;
  hostConversationId = data.hostConversationId;
  scopeFromSwarm = !!data.scopeFromSwarm;
  accept(data);
  if (connected) void refresh();
};
app.onhostcontextchanged = context => applyContext(context);

document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (document.hidden) releaseList();
  else void refresh();
});

async function connect() {
  try {
    await app.connect();
    applyContext(app.getHostContext());
    connected = true;
    settingsButton.disabled = false;
    refreshButton.disabled = false;
    void refresh();
  } catch (error) {
    showError(error);
  }
}
void connect();

