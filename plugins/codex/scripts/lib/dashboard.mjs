import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { validateTool } from './mcp-tools.mjs';

// Scope each local link to the sessions it can display. No state or token
// appears in external requests. Only the coordinator can post via this link.
export class Dashboard {
  constructor(controller) {
    this.controller = controller;
    this.links = new Map();
    this.server = http.createServer((req, res) => this.handle(req, res).catch(error => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }));
  }

  async open({ hostConversationId, swarmId }) {
    if (swarmId) {
      const swarm = this.controller.swarm(swarmId);
      if (hostConversationId && hostConversationId !== swarm.hostConversationId) throw new Error('Swarm belongs to another conversation.');
      hostConversationId = swarm.hostConversationId;
    }
    if (!this.ready) {
      this.ready = new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(0, '127.0.0.1', resolve);
      });
    }
    await this.ready;
    const key = randomBytes(24).toString('hex');
    this.links.set(key, { hostConversationId, swarmId: hostConversationId ? undefined : swarmId });
    if (this.links.size > 128) this.links.delete(this.links.keys().next().value);
    this.origin = 'http://127.0.0.1:' + this.server.address().port;
    return { url: this.origin + '/' + key + '/' + (swarmId ? '#swarm=' + encodeURIComponent(swarmId) : ''),
      note: 'Private local dashboard. Anyone with this link can read these sessions and post to their boards.' };
  }

  async handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const [, token, route] = req.url.match(/^\/([a-f0-9]{48})\/(.*)$/) || [];
    const scope = this.links.get(token);
    if (!scope || 'http://' + req.headers.host !== this.origin ||
        (req.headers.origin && req.headers.origin !== this.origin)) {
      res.writeHead(403).end();
      return;
    }
    if (route === '' && req.method === 'GET') {
      const html = await readFile(new URL('../../ui/board.html', import.meta.url));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    const snapshot = this.controller.uiSnapshot(scope);
    let result;
    if (route === 'api/snapshot' && req.method === 'GET') {
      result = snapshot;
    } else if (route === 'api/tool' && req.method === 'POST' && req.headers.origin === this.origin &&
        req.headers['content-type']?.split(';')[0] === 'application/json') {
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        if (body.length > 65536) throw new Error('Request is too large.');
      }
      const { name, arguments: args } = JSON.parse(body);
      const method = validateTool(name, args);
      if (['board_post', 'board_read', 'worker_result'].includes(name)) {
        if (!snapshot.swarms.some(s => s.swarmId === args.swarmId)) throw new Error('Unknown swarm.');
      } else if (['session_result', 'session_history'].includes(name)) {
        if (!snapshot.sessions.some(s => s.threadId === args.threadId)) throw new Error('Unknown session.');
      } else throw new Error('Unsupported dashboard operation.');
      result = await this.controller[method](args);
    } else {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  }

  close() { this.server.close(); }
}
