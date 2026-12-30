import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function checkId(value, label) {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('Invalid ' + label + ' UUID');
  return value;
}

export const sessionsRoot = () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');

function label(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 256) : '';
}

// Codex appends renames to this index. Read it once per response so existing
// attachments reflect renames without saving titles or prompts in bridge state.
export function withSessionTitles(sessions, root = sessionsRoot()) {
  if (!sessions.length) return [];
  const names = new Map();
  if (sessions.some(s => !s.title)) readIndex(path.join(path.dirname(root), 'session_index.jsonl'), names);
  return sessions.map(session => {
    const { title: nativeTitle, ...metadata } = session;
    const { threadId, parentThreadId, agentName } = metadata;
    const name = label(nativeTitle) || names.get(threadId);
    const parent = names.get(parentThreadId);
    const suffix = threadId.slice(-8);
    const fallback = (agentName || (parentThreadId ? 'Subagent' : 'Untitled')) + ' · ' + suffix;
    const title = name || (parent ? parent + ' › ' + (agentName || 'Subagent ' + suffix) : fallback);
    return { title, titleSource: name ? 'codex' : parent ? 'parent' : 'fallback', ...metadata };
  });
}

function readIndex(file, names) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    for (const line of fs.readFileSync(fd, 'utf8').split('\n')) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); }
      catch { continue; } // A concurrent append may leave a partial final record.
      if (uuid.test(row?.id) && typeof row.thread_name === 'string') names.set(row.id, label(row.thread_name));
    }
  } catch {
    // A missing index must not prevent local session discovery.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Paginated rollouts can have a second UUID after the thread ID.
function rolloutId(file) {
  return /^rollout-.*-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?\.jsonl$/i.exec(path.basename(file))?.[1];
}

// Only walk real date directories. Never accept a rollout path from a tool caller.
function* rollouts(root, depth = 0) {
  if (!fs.existsSync(root)) return;
  const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    const file = path.join(root, entry.name);
    if (depth < 3 && entry.isDirectory() && (depth ? /^\d\d$/ : /^\d{4}$/).test(entry.name)) {
      yield* rollouts(file, depth + 1);
    } else if (depth === 3 && entry.isFile() && rolloutId(entry.name)) {
      yield file;
    }
  }
}

// One directory walk for the visible threads, newest pages first.
export function rolloutFiles(ids, root = sessionsRoot()) {
  const files = new Map();
  for (const file of rollouts(root)) {
    const id = rolloutId(file);
    if (!ids.has(id)) continue;
    if (!files.has(id)) files.set(id, []);
    files.get(id).push(file);
  }
  return files;
}

// Commit only newline-terminated records. Byte offsets also handle a split UTF-8 character.
export function readRecords(file, cursor, visit, budget = Infinity, accept) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < cursor.offset || (cursor.ino != null && cursor.ino !== stat.ino)) {
      throw new Error('Rollout replaced or truncated. Reattach to establish a new baseline.');
    }
    cursor.ino = stat.ino;
    let position = cursor.offset;
    if (position === stat.size) return;
    const block = Buffer.alloc(65536);
    let chunks = [];
    while (position < stat.size && budget > 0) {
      const n = fs.readSync(fd, block, 0, Math.min(stat.size - position, block.length), position);
      if (!n) break;
      let start = 0;
      const bytesRead = block.subarray(0, n);
      for (let i = bytesRead.indexOf(10); i !== -1; i = bytesRead.indexOf(10, start)) {
        const previous = cursor.offset;
        cursor.offset = position + i + 1;
        const bytes = block.subarray(start, i);
        const line = chunks.length ? Buffer.concat([...chunks, bytes]) : bytes;
        chunks = [];
        start = i + 1;
        if (!line.length || (accept && !accept(line))) continue;
        let row;
        try { row = JSON.parse(line.toString('utf8')); }
        catch {
          cursor.offset = previous;
          throw new Error('Malformed Codex record at offset ' + previous);
        }
        if (visit(row, previous) === false || --budget === 0) return;
      }
      position += n;
      if (position - cursor.offset > 32 * 1024 * 1024) throw new Error('Oversized Codex record');
      if (start < n) chunks.push(Buffer.from(block.subarray(start, n)));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function header(file) {
  let meta;
  readRecords(file, { offset: 0 }, row => {
    if (row.type === 'session_meta' && uuid.test(row.payload?.id) && rolloutId(file) === row.payload.id) {
      const { id, cwd, timestamp, originator } = row.payload;
      if (typeof cwd === 'string' && originator === 'Codex Desktop') {
        meta = { threadId: id, workspace: cwd, createdAt: timestamp };
        const spawn = row.payload.source?.subagent?.thread_spawn;
        const parentId = row.payload.parent_thread_id ?? spawn?.parent_thread_id;
        if (uuid.test(parentId)) {
          meta.parentThreadId = parentId;
          const task = label(row.payload.agent_path ?? spawn?.agent_path).split('/').at(-1);
          const nickname = label(row.payload.agent_nickname ?? spawn?.agent_nickname);
          meta.agentName = task && task !== 'root' ? task : nickname || undefined;
        }
      }
    }
    return false;
  });
  return meta;
}

export function listSessions({ workspace, dirs, limit = 15 }, root = sessionsRoot()) {
  if (!path.isAbsolute(workspace) || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('Specify an absolute workspace and a limit of 1–50');
  }
  const paths = new Set(dirs ?? [path.resolve(workspace)]);
  const sessions = [];
  const seen = new Set();
  for (const file of rollouts(root)) {
    // Other rollouts can be mid-rotation or corrupt. Only an explicit attach
    // should fail because an individual session cannot be read.
    let meta;
    try { meta = header(file); }
    catch { continue; }
    if (!meta || seen.has(meta.threadId) || !paths.has(path.resolve(meta.workspace))) continue;
    seen.add(meta.threadId);
    sessions.push({ ...meta, hasLocalRollout: true });
    if (sessions.length === limit) break;
  }
  return { source: 'local', sessions: withSessionTitles(sessions, root), nextCursor: null };
}

function hasRollout(thread, root) {
  if (!thread.path || rolloutId(thread.path) !== thread.id) return false;
  const relative = path.relative(root, thread.path);
  if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(relative)) return false;
  try {
    return fs.realpathSync(thread.path) === path.join(fs.realpathSync(root), relative) &&
      fs.lstatSync(thread.path).isFile();
  }
  catch { return false; }
}

// App Server's preview is usually the first user prompt. Only project metadata
// fields explicitly needed by the bot. Its status is local to that server.
export function desktopMetadata(threads, root = sessionsRoot()) {
  const sessions = threads.filter(t => t.originator === 'Codex Desktop' && uuid.test(t.id)).map(t => ({
    title: t.name, threadId: t.id, workspace: t.cwd, ...(t.projectId && { projectId: t.projectId }),
    createdAt: new Date(t.createdAt * 1000).toISOString(),
    updatedAt: new Date(t.updatedAt * 1000).toISOString(),
    hasLocalRollout: hasRollout(t, root),
    ...(t.parentThreadId ? { parentThreadId: t.parentThreadId, agentName: label(t.agentNickname) } : {}),
  }));
  return withSessionTitles(sessions, root);
}

export function observe(threadId, root = sessionsRoot(), nativeThread) {
  checkId(threadId, 'thread');
  let file;
  if (nativeThread) {
    if (nativeThread.id !== threadId || !hasRollout(nativeThread, root)) {
      throw new Error('This Desktop thread has no accessible current local rollout.');
    }
    file = nativeThread.path;
  } else {
    for (const candidate of rollouts(root)) {
      if (rolloutId(candidate) !== threadId) continue;
      if (file) throw new Error('Multiple local rollouts. Codex thread/read is required to select the current file.');
      file = candidate;
    }
  }
  if (!file) throw new Error('Local Codex Desktop rollout not found');
  const meta = header(file);
  if (meta?.threadId !== threadId) throw new Error('Expected a matching local Codex Desktop rollout');
  const watch = { ...meta, file, offset: 0, status: 'unknown', ends: [] };
  // Establish the baseline without replaying past notifications.
  scan(watch, () => {}, Infinity);
  return watch;
}

export function scan(watch, onEnd, budget = 1000, onQuestion = () => {}) {
  readRecords(watch.file, watch, ({ type, payload, timestamp }, offset) => {
    if (type === 'turn_context' && typeof payload?.cwd === 'string' && path.isAbsolute(payload.cwd)
        && watch.workspace !== payload.cwd) {
      watch.workspace = payload.cwd;
      watch.allowQueue = false;
    }
    // Native blocking requests can only be answered on the owning RPC connection.
    // Desktop async questions are persisted separately as completed AgentMessages.
    const pending = watch.question;
    if (type === 'response_item' && watch.status === 'working') {
      if (payload?.type === 'function_call' && payload.name === 'request_user_input' &&
          payload.call_id && !(watch.dispatch?.managed && watch.dispatch.turnId === watch.turnId)) {
        watch.question = { turnId: watch.turnId, offset, kind: 'desktop', callId: payload.call_id };
        onQuestion(watch.question);
      } else if (payload?.type === 'function_call_output' && pending?.kind === 'desktop' &&
                 payload.call_id === pending.callId) {
        delete watch.question;
      }
    }
    if (type !== 'event_msg' || !payload) return;
    const { type: kind, turn_id: turnId } = payload;
    if (kind === 'task_started' && uuid.test(turnId)) {
      if (pending && pending.turnId !== turnId) delete watch.question;
      Object.assign(watch, { turnId, status: 'working', turnStartedAt: timestamp, lastActivity: timestamp });
    } else if (watch.status === 'working' && watch.turnId === turnId) {
      if (timestamp) watch.lastActivity = timestamp;
      const item = payload.item;
      if (kind === 'item_completed' && item?.type === 'UserMessage') {
        if (pending?.kind === 'async' && matchesReply(pending, item)) delete watch.question;
        if (watch.dispatch && item.client_id === watch.dispatch.requestId) {
          Object.assign(watch.dispatch, { phase: 'running', turnId });
          if (!watch.dispatch.answer && !isAnswer(messageText(item))) {
            watch.lastTask = { requestId: item.client_id, turnId, offset };
          }
        }
      }
      if (kind === 'item_completed' && item?.type === 'AgentMessage' && item.delivery === 'async' &&
          Array.isArray(item.questions) && item.questions.length) {
        watch.question = { turnId, offset, kind: 'async', callId: item.id ?? null, count: item.questions.length };
        onQuestion(watch.question);
      }
      if (kind !== 'task_complete' && kind !== 'turn_aborted') return;
      watch.status = kind === 'task_complete' ? 'ended' : 'aborted';
      if (watch.dispatch?.turnId === turnId) watch.dispatch.phase = watch.status;
      if (watch.question?.kind === 'desktop' || kind === 'turn_aborted') delete watch.question;
      if (watch.ends.some(end => end.turnId === turnId)) return;
      const end = { turnId, offset, status: watch.status };
      watch.ends.push(end);
      if (watch.ends.length > 32) watch.ends.shift();
      onEnd(end);
    }
  }, budget);
}

const messageText = item => Array.isArray(item.content) ? item.content.find(part => part?.type === 'text')?.text : undefined;
export const isAnswer = text => typeof text === 'string' && (text.startsWith('User response to your previous questions, in order:')
  || text.trimStart().startsWith('<send_user_message_question_reply>'));

export const questionItemId = (callId, index) => JSON.stringify(['request_user_input_async', callId, index]);

// A queue receipt, a legacy plain-text fallback and an unrelated user message
// are not answers. Desktop matches the structured reply by call and index.
export function matchesReply(question, item) {
  if (!question.callId || !question.count) return false;
  const match = /^\s*<send_user_message_question_reply>([\s\S]+)<\/send_user_message_question_reply>\s*$/.exec(messageText(item));
  if (!match) return false;
  try {
    const parsed = JSON.parse(match[1]);
    const replies = Array.isArray(parsed) ? parsed : [parsed];
    const remaining = new Set(Array.from({ length: question.count }, (_, i) => questionItemId(question.callId, i)));
    for (const reply of replies) {
      if (typeof reply?.answer !== 'string' || typeof reply.question !== 'string' ||
          typeof reply.questionItemId !== 'string') return false;
      remaining.delete(reply.questionItemId);
    }
    return !remaining.size;
  } catch { return false; }
}

export function recoverQuestion(watch) {
  const q = watch.question;
  if (q?.kind !== 'async' || q.callId !== undefined) return false;
  readRecords(watch.file, { ino: watch.ino, offset: q.offset }, ({ type, payload }, offset) => {
    if (offset >= watch.offset) return false;
    if (type !== 'event_msg' || payload?.turn_id !== q.turnId || payload.type !== 'item_completed') return;
    const item = payload.item;
    if (offset === q.offset && item?.type === 'AgentMessage') {
      q.callId = item.id ?? null;
      q.count = item.questions?.length;
    } else if (item?.type === 'UserMessage' && matchesReply(q, item)) {
      delete watch.question;
      return false;
    }
  });
  return true;
}

// Only the dashboard uses this short excerpt. No messages go into the watch
// file. A question response is never a task, including on pre-upgrade watches.
export function taskSummary(text) {
  if (typeof text !== 'string' || isAnswer(text)) return;
  const paragraph = text.trim().split(/\n\s*\n/, 1)[0].replace(/\s+/g, ' ').trim();
  if (!paragraph) return;
  const chars = Array.from(paragraph);
  return chars.length > 120 ? chars.slice(0, 119).join('') + '…' : paragraph;
}

// One-time upgrade for watches made before we tracked turn starts and task
// offsets. An answer may already have replaced the dispatch for this turn.
// Never move the live cursor, emit notices, or infer a task from arbitrary text.
export function recoverCardMetadata(watch) {
  if (!watch.turnId || watch.turnStartedAt !== undefined) return false;
  const previous = watch.ends.filter(end => end.turnId !== watch.turnId);
  const cursor = { ino: watch.ino, offset: previous.at(-2)?.offset ?? 0 };
  const requests = new Set(watch.requestIds);
  let startedAt = null;
  let lastTask;
  readRecords(watch.file, cursor, ({ type, payload, timestamp }, position) => {
    if (position >= watch.offset) return false;
    if (type !== 'event_msg' || !payload) return;
    const { item, turn_id: turnId } = payload;
    if (payload.type === 'task_started' && turnId === watch.turnId) startedAt = timestamp ?? null;
    if (payload.type === 'item_completed' && item?.type === 'UserMessage' && requests.has(item.client_id)
        && !isAnswer(messageText(item))) {
      lastTask = { requestId: item.client_id, turnId, offset: position };
    }
  });
  watch.turnStartedAt = startedAt;
  if (lastTask && !watch.lastTask) watch.lastTask = lastTask;
  return true;
}

export function readTaskSummary(watch) {
  const { offset, turnId, requestId } = watch.lastTask;
  let summary;
  readRecords(watch.file, { ino: watch.ino, offset }, ({ type, payload }) => {
    const item = payload?.item;
    if (type === 'event_msg' && payload?.type === 'item_completed' && payload.turn_id === turnId
        && item?.type === 'UserMessage' && item.client_id === requestId) {
      summary = taskSummary(messageText(item));
    }
    return false;
  });
  return summary;
}

export function readQuestion(watch) {
  const question = watch.question;
  if (!question) throw new Error('No outstanding question');
  let questions;
  readRecords(watch.file, { ino: watch.ino, offset: question.offset }, ({ type, payload }) => {
    if (question.kind === 'async' && type === 'event_msg' && payload?.turn_id === question.turnId &&
        payload.item?.delivery === 'async' && (payload.item.id ?? null) === question.callId) questions = payload.item.questions;
    if (question.kind === 'desktop' && type === 'response_item' && payload?.call_id === question.callId) {
      questions = JSON.parse(payload.arguments).questions;
    }
    return false;
  });
  if (!Array.isArray(questions) || !questions.length) throw new Error('Question no longer available');
  return questions;
}

// Fetch final text only on demand. Do not copy transcripts into plugin state or wake messages.
export function readResult(watch, turnId) {
  const end = turnId === undefined ? watch.ends.at(-1) : watch.ends.find(e => e.turnId === turnId);
  if (!end) throw new Error('No matching recent turn end');
  let result;
  readRecords(watch.file, { ino: watch.ino, offset: end.offset }, ({ type, payload }) => {
    if (type === 'event_msg' && payload?.turn_id === end.turnId &&
        ['task_complete', 'turn_aborted'].includes(payload.type)) {
      const text = typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '';
      result = { threadId: watch.threadId, turnId: payload.turn_id, status: end.status,
        finalMessage: text.slice(0, 8000), truncated: text.length > 8000 };
    }
    return false;
  });
  if (!result) throw new Error('Turn end is no longer available');
  return result;
}
