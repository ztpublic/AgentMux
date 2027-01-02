export const string = { type: 'string' };
const strings = { type: 'array', items: string };
export const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, inputSchema) => ({ type: 'function', name, description, inputSchema });

export const dynamicTools = [
  tool('board_post', 'Post a concise message to the board. Address peers by @name or alert @coordinator.', object({
    text: string, kind: { type: 'string', enum: ['message', 'report', 'blocker', 'review'] },
  }, ['text'])),
  tool('board_read', 'Read new board messages and advance your read cursor.', object({
    since_seq: { type: 'number', minimum: 0 },
  })),
  tool('worker_report', 'Report results and evidence to @coordinator before finishing the turn.', object({
    summary: string, status: { type: 'string', enum: ['done', 'blocked', 'needs_review'] },
    files_changed: strings, verification: string, blockers: strings,
  }, ['summary'])),
  tool('worker_status', 'List the workers in this swarm and their current tasks.', object({})),
];
