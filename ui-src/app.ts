import { sessionPanel, type Session } from './session-panel';
import {
  App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { mentionSpans } from '../scripts/lib/board.mjs';

type Swarm = { swarmId: string; title: string; status: string; goal: string; workspace: string };
type Diff = {
  statText?: string; diffText?: string; untrackedFiles?: string[]; filesChanged?: number; truncated?: boolean;
};
type Worker = {
  threadId?: string; turnId?: string; session?: Pick<Session, 'control' | 'question'>;
  name: string; status: string; role?: string; mode?: string; model?: string; effort?: string;
  currentStep?: string; lastActivity?: string; cwd?: string; error?: string; warning?: string;
  worktree?: { branchName: string; worktreeRoot: string } | null;
  killed?: boolean; worktreeRemoved?: boolean;
  diffStat?: string; tokenUsage?: { total?: { totalTokens: number }; totalTokens?: number };
  handoff?: { status: string; summary: string };
};
type Message = { seq: number; from: string; time: string; text: string; kind: string };
type Edge = { from: string; to: string; count: number };
type WorkerEvent = {
  time: string; method: string;
  params?: {
    item?: { command?: string; tool?: string; type?: string }; turn?: { status: string };
    error?: { message: string }; delta?: string;
  };
};
type Snapshot = {
  hostConversationId?: string; scopeFromSwarm?: boolean;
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

let tab = 'overview';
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
  return `<div class="tags row">${w.mode ? `<span class="tag ${w.mode === 'worktree' ? 'violet' : 'cyan'}">${html(w.mode)}</span>` : ''}
    ${model ? `<span class="tag">${html(model)}</span>` : ''}</div>`;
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
    <div class="row">${icon('folder')}<code class="truncate" title="${html(swarm.workspace)}">${html(swarm.workspace)}</code></div>`);
  update('stats', metric('Working', workers.filter(running).length, 'pulse', 'info')
    + metric('Waiting', workers.filter(w => w.status === 'waiting' && !done(w)).length, 'clock', 'warning')
    + metric('Done', workers.filter(done).length, 'check', 'success')
    + metric('Tokens', number.format(total), 'tokens', 'violet'));
  el('worker-count').textContent = String(workers.length);
  update('cards', workers.map(card).join('') ||
    blank('No workers yet', 'Workers appear here when the coordinator starts them with <code>worker_spawn</code>.'));
}

function renderMessage(msg: Message) {
  const time = new Date(msg.time);
  const stamp = Number.isNaN(+time) ? '' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let text = '';
  let cursor = 0;
  for (const { start, end } of mentionSpans(msg.text, workers)) {
    text += html(msg.text.slice(cursor, start)) + '<mark>' + html(msg.text.slice(start, end)) + '</mark>';
    cursor = end;
  }
  text += html(msg.text.slice(cursor));
  return `<article class="message">${avatar(msg.from)}
    <div class="body"><div class="row"><strong class="truncate">${html(msg.from)}</strong>
    <span class="tag ${tone(msg.kind)}">${html(msg.kind)}</span>
    <time title="${html(msg.time)}">${stamp} · #${html(msg.seq)}</time></div><p>${text}</p></div></article>`;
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
  const n = workers.length;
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
  workers.forEach((w, index) => {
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
  const w = workers.find(w => w.name === graphSelection);
  update('legend', w ? `<strong class="truncate">${html(w.name)}</strong>${badge(w)}${actionButton('inspect', 'Inspect', w.name)}`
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
      <div><div class="row">${icon('pulse')}Last active</div><time title="${html(s.lastActivity)}">${html(lastText)}</time></div>`;
}

function desktopCard(s: Session, online: boolean) {
  const c = s.control;
  const plugin = s.source === 'worker' || c?.owner === 'plugin';
  const state = online || plugin ? s.status : 'unknown';
  const route = plugin ? 'Plugin' : c?.owner === 'desktop' ? 'Codex Desktop' : s.allowQueue ? 'Desktop · Queue enabled' : 'Desktop · Read only';
  const openLabel = c?.canOpen ? 'Open in Codex Desktop' : 'View conversation';
  const title = s.title || s.threadId;
  const dispatch = s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase) ? s.dispatch : undefined;
  const question = s.question?.answerIn === 'desktop' ? 'Answer in Codex Desktop'
    : s.question?.answerIn === 'pending' ? 'Answer submitted' : 'Question received';
  return `<article class="card session-card" data-thread="${html(s.threadId)}">
    <div class="row"><div class="identity"><h3>
      <button type="button" class="session-link" data-key="open-${html(s.threadId)}"
        title="${openLabel} · ${html(title)}" aria-label="${openLabel} · ${html(title)}">
        <span class="truncate">${html(title)}</span>${icon(c?.canOpen ? 'open' : 'chat')}</button></h3>
      <p class="small">${s.parentThreadId ? 'Subagent · ' : ''}${route}
        · <code title="${html(s.threadId)}">${html(s.threadId.slice(-8))}</code></p></div>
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
      <button type="button" class="chat-button" data-chat data-key="chat-${html(s.threadId)}" ${c?.token ? '' : 'disabled'}>
        ${icon('chat')}${s.question?.answerIn === 'antigravity' ? 'View question' : c?.canSteer ? 'Chat & steer' : 'Conversation'}</button>
      ${c?.canInterrupt ? '<button type="button" data-stop class="danger">Interrupt</button>' : ''}
    </div></article>`;
}

function desktopSessions() {
  // Selected workers keep their original card, including the new chat
  // action. Only attached and independent sessions need a separate grid.
  const roster = new Set(workers.map(w => w.threadId));
  const desktop = { sessions: sessionRows().filter(s => !roster.has(s.threadId)),
    sidecarReady: snapshot.desktop?.sidecarReady ?? true };
  const warning = el('session-warning');
  warning.textContent = snapshot.sessionWarning || '';
  warning.hidden = !snapshot.sessionWarning || tab !== 'overview';
  const show = tab === 'overview' && !!desktop.sessions.length;
  el('desktop').hidden = !show;
  if (!show) {
    if (!desktop?.sessions.length) update('desktop', '');
    return;
  }
  // Group by full path. Different checkouts may share the same folder name.
  const groups = new Map<string, Session[]>();
  for (const session of desktop.sessions) {
    const group = groups.get(session.workspace) ?? [];
    group.push(session);
    groups.set(session.workspace, group);
  }
  const sections = Array.from(groups, ([path, sessions]) => {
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
  update('desktop', `<div class="section-title row"><h2>Sessions</h2><span>${snapshot.sessionCount ?? desktop.sessions.length}</span>
    <span>${hostConversationId ? 'This bot' : 'All bots'}</span>
    <span>${!snapshot.desktop ? 'Plugin' : desktop.sidecarReady ? 'Watching' : 'Sidecar offline'}</span></div>${pager}${sections.join('')}`);
  updateTimers();
}

function render() {
  const swarm = snapshot.swarm;
  const choices = [...(snapshot.swarms ?? [])];
  if (swarm && !choices.some(item => item.swarmId === swarm.swarmId)) choices.unshift(swarm);
  update('swarm', choices.map(item =>
    `<option value="${html(item.swarmId)}">${html(item.title)}${item.status === 'closed' ? ' · Closed' : ''}</option>`
  ).join('') || '<option value="">No swarms</option>');
  selector.value = swarmId;
  selector.disabled = !choices.length;
  selector.hidden = el('usage').hidden = !choices.length && !!sessionRows().length;
  selector.title = swarm?.title || 'Select swarm';
  const total = workers.reduce((sum, w) => sum + tokens(w), 0);
  el('count').textContent = number.format(total);
  el('usage').title = `${total.toLocaleString()} tokens`;
  const closed = swarm?.status === 'closed';
  const live = workers.some(running) || sessionRows().some(s => s.status === 'working' && (s.source === 'worker' || snapshot.desktop?.sidecarReady));
  const failed = !el('connection').hidden;
  el('live').className = 'badge ' + (failed ? 'error' : live ? 'success' : '');
  update('live', `<i class="dot ${live && !failed ? 'pulse' : ''}"></i>${failed ? 'Offline' : live ? 'Live' : closed ? 'Closed' : 'Idle'}`);
  for (const button of all('[data-tab]')) {
    if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const noWorkers = tab === 'workers' && !selected;
  desktopSessions();
  chat.sync(sessionRows());
  el('empty').hidden = (!!swarm && !noWorkers) || !el('desktop').hidden;
  for (const pane of all('main > section:not(#empty)')) pane.hidden = !swarm || pane.id !== tab || noWorkers;
  if (!swarm || noWorkers) {
    const overview = tab === 'overview' && !swarm;
    el('empty').querySelector('h2')!.textContent = overview ? 'No sessions yet' : !swarm ? 'No swarm selected' : 'No workers yet';
    el('empty').querySelector('p')!.textContent = overview
      ? `Sessions attached by ${hostConversationId ? 'this bot' : 'any bot'} appear here automatically. You can also start a swarm with /codex-swarm.`
      : !swarm
      ? 'Start a swarm with /codex-swarm in an Antigravity conversation. This view refreshes automatically.'
      : 'Workers appear here as soon as the coordinator starts them.';
  } else {
    if (tab === 'overview') overview(swarm, total);
    if (tab === 'board') board();
    if (tab === 'workers') inspector();
    if (tab === 'graph') graph();
  }
  el('unread').hidden = (messages.at(-1)?.seq ?? 0) <= lastRead;
  controls();
}

function controls() {
  const locked = busy || !connected || !snapshot.swarm || snapshot.swarm.status === 'closed';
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
  snapshot = { swarms: snapshot.swarms };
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

function accept(data: Snapshot) {
  resetSwarm(data.swarm?.swarmId ?? '');
  // Large snapshots share the original worker fields with the chat panel.
  for (const w of data.workers ?? []) {
    if (w.session && w.threadId) {
      (data.managedSessions ??= []).push({ ...w.session, source: 'worker', name: w.name,
        threadId: w.threadId, turnId: w.turnId, status: w.status, lastActivity: w.lastActivity,
        title: '@' + w.name, workspace: w.cwd || data.swarm?.workspace || '' });
    }
  }
  snapshot = data;
  sessionPage = data.sessionPage ?? 0;
  workers = data.workers ?? [];
  messages = data.board?.messages ?? [];
  if (!workers.some(w => w.name === selected)) selectWorker(workers[0]?.name ?? '');
  el('connection').hidden = true;
  render();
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
    const data = await call<Snapshot>('ui_snapshot', {
      swarmId: swarmId || undefined, hostConversationId, scopeFromSwarm, sessionPage,
    });
    if (generation !== revision) return;
    if (scopeFromSwarm && data.hostConversationId) {
      hostConversationId = data.hostConversationId;
      scopeFromSwarm = false;
    }
    accept(data);
    if (!document.hidden && tab === 'workers' && selected) {
      const name = selected;
      const info = await call<Detail>('ui_worker_detail', { swarmId, name, tailLines: 100 });
      if (generation !== revision || tab !== 'workers' || name !== selected) return;
      detail = info;
      inspector();
    }
  } catch (error) {
    if (generation === revision) showError(error);
  } finally {
    polling = false;
    refreshButton.setAttribute('aria-busy', 'false');
    const active = workers.some(running) || sessionRows().some(s => s.status === 'working' ||
      (s.dispatch && !['ended', 'aborted'].includes(s.dispatch.phase)));
    if (!document.hidden) timer = window.setTimeout(refresh, queued ? 0 : active ? 1500 : 2500);
    queued = false;
  }
}

function switchTab(next: string) {
  if (tab !== next) main.scrollTop = 0;
  tab = next;
  render();
  if (next === 'workers') void refresh();
}

async function perform(name: string, payload: Record<string, unknown>, feedback: string) {
  if (busy || !connected || !swarmId || snapshot.swarm?.status === 'closed') return;
  const id = swarmId;
  busy = true;
  controls();
  try {
    await call(name, { swarmId: id, ...payload });
    if (id !== swarmId) return;
    if (name === 'ui_post_board') {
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
  ++revision;
  resetSwarm(selector.value);
  render();
  void refresh();
};
filter.onchange = () => {
  firstFeed = true;
  board();
};
refreshButton.onclick = () => void refresh();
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

el('desktop').addEventListener('click', event => {
  const target = event.target as Element;
  const page = target.closest<HTMLButtonElement>('[data-page]')?.dataset.page;
  if (page !== undefined) {
    ++revision;
    sessionPage = Number(page);
    main.scrollTop = 0;
    void refresh();
    return;
  }
  const threadId = target.closest<HTMLElement>('[data-thread]')?.dataset.thread;
  if (!threadId || event.detail > 1) return;
  // Keep selecting text in the task summary possible without switching apps.
  const selection = window.getSelection();
  if (!target.closest('button') && selection && !selection.isCollapsed && selection.containsNode(target, true)) return;
  const row = sessionRows().find(s => s.threadId === threadId);
  if (!row) return;
  if (target.closest('[data-stop]')) { chat.open(row); el<HTMLButtonElement>('chat-interrupt').click(); }
  else if (target.closest('[data-chat]') || !row.control?.canOpen) chat.open(row);
  else void openSession(threadId);
});

document.addEventListener('click', event => {
  const target = (event.target as Element).closest<HTMLElement>('button, [data-node]');
  if (!target) return;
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
  entryReceived = true;
  sessionPage = 0;
  const nextHost = typeof args?.hostConversationId === 'string' ? args.hostConversationId : undefined;
  const nextSwarm = typeof args?.swarmId === 'string' ? args.swarmId : '';
  opening = { swarm: nextSwarm, host: nextHost };
  scopeFromSwarm = !!nextSwarm && nextHost === undefined;
  if (scopeFromSwarm || nextHost !== hostConversationId) {
    snapshot = {};
    workers = [];
    messages = [];
    selectWorker('');
    tab = 'overview';
  }
  hostConversationId = nextHost;
  resetSwarm(nextSwarm);
  if (connected) {
    render();
    void refresh();
  }
};
app.ontoolresult = result => {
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
  if (!document.hidden) void refresh();
});

async function connect() {
  try {
    await app.connect();
    applyContext(app.getHostContext());
    connected = true;
    refreshButton.disabled = false;
    void refresh();
  } catch (error) {
    showError(error);
  }
}
void connect();

