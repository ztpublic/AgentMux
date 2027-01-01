// Use the same ranges for board delivery, graph edges and UI highlighting.
export function* mentionSpans(text, knownWorkers = []) {
  const known = new Map(knownWorkers.map(worker => {
    const name = typeof worker === 'string' ? worker : worker.name;
    return [name.toLowerCase(), name];
  }));
  known.set('all', 'all');
  known.set('coordinator', 'coordinator');
  let fence;
  let offset = 0;
  for (const line of String(text ?? '').split('\n')) {
    const base = offset;
    offset += line.length + 1;
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (/^(?: {4}|\t)/.test(line)) continue;
    const prose = line.replace(/(`+).*?\1/g, code => ' '.repeat(code.length));
    for (const match of prose.matchAll(/(?<![\w@])@([a-zA-Z0-9_-]+)/g)) {
      const name = known.get(match[1].toLowerCase());
      if (name) yield { name, start: base + match.index, end: base + match.index + match[0].length };
    }
  }
}

export function parseMentions(text, knownWorkers = []) {
  const found = new Set();
  for (const span of mentionSpans(text, knownWorkers)) found.add(span.name);
  const mentions = [...found];
  return {
    mentions,
    addressesAll: found.has('all'),
    addressesCoordinator: found.has('coordinator'),
    workerTargets: mentions.filter(name => name !== 'all' && name !== 'coordinator'),
  };
}

export function buildMentionGraph(messages, workers) {
  const roster = Array.isArray(workers) ? workers : Object.entries(workers).map(([name, w]) => ({ name, ...w }));
  const nodes = [
    { id: 'coordinator', role: 'coordinator', status: 'active', effort: null, mode: null },
    ...roster.map(({ name, role, status, effort, mode }) => ({ id: name, role, status, effort, mode })),
  ];
  const ids = new Map(nodes.map(({ id }) => [id.toLowerCase(), id]));
  const edges = new Map();
  for (const { from, to, text, seq } of messages) {
    const sender = ids.get(from.replace(/^@/, '').toLowerCase());
    if (!sender) continue;
    const targets = new Set(parseMentions(text, roster).mentions);
    for (const dest of [to ?? []].flat()) targets.add(dest.replace(/^@/, '').toLowerCase());
    if (targets.has('all')) for (const worker of roster) targets.add(worker.name);
    for (const target of new Set([...targets].map(t => ids.get(t.toLowerCase())))) {
      if (!target || target === sender) continue;
      const key = sender + ':' + target;
      const edge = edges.get(key) ?? { from: sender, to: target, count: 0, lastSeq: 0 };
      edge.count++;
      edge.lastSeq = Math.max(edge.lastSeq, seq);
      edges.set(key, edge);
    }
  }
  return { nodes, edges: [...edges.values()] };
}

export function formatMessagesForWorker(messages) {
  if (!messages.length) return '';
  const rows = messages.map(({ seq, from, kind, text }) => `#${seq} @${from} [${kind || 'message'}] ${text.trim()}`);
  return ['Unread swarm board messages. Stay within your assigned scope.', ...rows].join('\n');
}
