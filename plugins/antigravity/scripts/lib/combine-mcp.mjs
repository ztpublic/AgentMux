import { DaemonClient } from './daemon-client.mjs';

// Keep each page small enough to read in a single foreground tool response.
// The MCP envelope includes both a structured copy and an escaped text copy.
const pageBytes = 24000;
export function combinePage(data, page = 1) {
  if (!data.results || Buffer.byteLength(JSON.stringify(data)) <= pageBytes) {
    if (page !== 1) throw new Error('No such Combine page.');
    return data;
  }
  const pages = [[]];
  let bytes = 0;
  function append(field, value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) append(field + '.' + key, child);
      return;
    }
    const str = typeof value === 'string' ? value : JSON.stringify(value);
    let start = 0;
    do {
      // A UTF-16 code unit can take six JSON bytes when escaped.
      let end = Math.min(start + 3800, str.length);
      if (end < str.length && /[\uD800-\uDBFF]/.test(str[end - 1])) end--;
      const section = { field, offset: start, text: str.slice(start, end) };
      const size = Buffer.byteLength(JSON.stringify(section));
      if (bytes && bytes + size > pageBytes - 512) {
        pages.push([]);
        bytes = 0;
      }
      pages.at(-1).push(section);
      bytes += size;
      start = end;
    } while (start < str.length);
  }
  for (const [provider, result] of Object.entries(data.results)) append(provider, result);
  if (!pages[page - 1]) throw new Error('No such Combine page.');
  const { combineId, status, mode, baseCommit } = data;
  return { combineId, status, mode, baseCommit, page, totalPages: pages.length,
    nextPage: page < pages.length ? page + 1 : null, sections: pages[page - 1] };
}

// Give each indefinite wait its own socket. Cancelling an MCP request or
// losing stdin releases its listener without cancelling work or other calls.
export class CombineWaitClients {
  clients = new Map();

  async run(id, daemon, call) {
    const client = new DaemonClient({ dataDir: daemon.dataDir, daemonScriptPath: daemon.daemonScriptPath });
    this.clients.set(id, client);
    try {
      return await call(client);
    } finally {
      this.clients.delete(id);
      client.close();
    }
  }

  cancel(id) { this.clients.get(id)?.close(); }
  close() { for (const client of this.clients.values()) client.close(); }
}
