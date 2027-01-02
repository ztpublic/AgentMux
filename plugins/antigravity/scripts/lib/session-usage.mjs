import { readRecords, rolloutFiles, sessionsRoot } from './desktop-sessions.mjs';

const windowMs = 30_000;
const rate = (tokens, ms) => Math.round(tokens * 10_000 / ms) / 10;
const validCount = n => Number.isSafeInteger(n) && n >= 0;

// The app-server notifications are thread-wide and may repeat the last
// response. Rollouts give us a cumulative counter scoped to this exact turn.
function record(state, row, cutoff) {
  const p = row.payload;
  if (row.type === 'session_meta') {
    if (p?.id !== state.threadId) throw new Error('Rollout identity changed');
    state.verified = true;
    return;
  }
  if (p?.turn_id !== state.turnId) return;
  const at = Date.parse(row.timestamp);
  if (row.type === 'event_msg') {
    if (p.type === 'task_started') state.start = at;
    if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      state.end = at;
      state.duration = p.duration_ms;
    }
    return;
  }
  if (row.type !== 'token_usage_record' || p.thread_id !== state.threadId) return;
  const { input_tokens: input, output_tokens: output } = p.turn_token_usage ?? {};
  if (!validCount(input) || !validCount(output) || !Number.isFinite(at)) return;
  if (output < (state.output ?? 0) || input < (state.input ?? 0)) return;
  const delta = output - (state.output ?? 0);
  if (delta && at > cutoff) state.samples.push({ at, delta });
  state.input = input;
  state.output = output;
  const total = p.thread_token_usage;
  if (validCount(total?.input_tokens) && validCount(total?.output_tokens)) {
    state.sessionInputTokens = total.input_tokens;
    state.sessionOutputTokens = total.output_tokens;
  }
}

function measure(state, session, now) {
  const cutoff = now - windowMs;
  // Filter before parsing so chat text and tool output never enter the cache.
  readRecords(state.file, state, row => record(state, row, cutoff), Infinity, line =>
    line.includes('"session_meta"') || (line.includes(state.turnId) &&
      (line.includes('"token_usage_record"') || line.includes('"task_started"') ||
       line.includes('"task_complete"') || line.includes('"turn_aborted"'))));
  if (!state.verified || state.output == null) return;
  const live = session.status === 'working' && state.end == null;
  const start = state.start ?? Date.parse(session.runStartedAt);
  const end = live ? now : state.end ?? Date.parse(session.runEndedAt);
  const duration = state.duration ?? (end - start);
  if (!Number.isFinite(duration) || duration <= 0) return;
  const usage = { inputTokens: state.input, outputTokens: state.output, averageTps: rate(state.output, duration) };
  if (state.sessionInputTokens != null) {
    usage.sessionInputTokens = state.sessionInputTokens;
    usage.sessionOutputTokens = state.sessionOutputTokens;
  }
  if (live) {
    state.samples = state.samples.filter(sample => sample.at > cutoff);
    const recent = state.samples.reduce((sum, sample) => sum + sample.delta, 0);
    usage.recentTps = rate(recent, Math.min(duration, windowMs));
  }
  return usage;
}

// This cache belongs to the dashboard MCP process, independent of the daemon
// running the jobs. Retain only numeric samples and a checked rollout cursor.
export class SessionUsage {
  constructor(root = sessionsRoot()) {
    this.root = root;
    this.entries = new Map();
  }

  decorate(snapshot, now = Date.now()) {
    const rows = [...(snapshot.desktop?.sessions ?? []), ...(snapshot.managedSessions ?? [])]
      .filter(row => !row.provider || row.provider === 'codex');
    const missing = new Set();
    for (const row of rows) {
      delete row.usage;
      const { threadId, turnId } = row;
      if (!threadId || !turnId) continue;
      const entry = this.entries.get(threadId);
      if (entry?.turnId !== turnId || (!entry.pages.length && now >= entry.retryAt)) missing.add(threadId);
    }
    let files;
    if (missing.size) {
      try { files = rolloutFiles(missing, this.root); }
      catch { files = new Map(); }
    }
    for (const row of rows) {
      const { threadId, turnId } = row;
      if (!threadId || !turnId) continue;
      let entry = this.entries.get(threadId);
      this.entries.delete(threadId);
      if (missing.has(threadId)) {
        const pages = (files.get(threadId) ?? []).map(file => ({ threadId, turnId, file, offset: 0, samples: [] }));
        entry = { turnId, pages, retryAt: now + 10_000 };
      }
      // A paginated thread can span several files. The first matching
      // cumulative counter already covers the turn, so never sum pages.
      for (const page of entry.pages) {
        try {
          const usage = measure(page, row, now);
          if (usage) {
            row.usage = usage;
            break;
          }
        } catch {
          // Re-discover a rotated file without interrupting other cards.
          entry.retryAt = now + 10_000;
          entry.pages = entry.pages.filter(candidate => candidate !== page);
        }
      }
      this.entries.set(threadId, entry);
    }
    // Evict only after visiting all the entries used to plan this refresh.
    while (this.entries.size > 256) this.entries.delete(this.entries.keys().next().value);
  }
}
