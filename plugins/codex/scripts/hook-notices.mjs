import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, resolveDataDir } from './lib/config.mjs';

// Some Codex clients forward slash-prefixed prompts as ordinary text.
// Only emit a known skill name. Never echo the user's text or worker content.
function notices({ session_id: id, agent_id: agent, prompt }) {
  if (agent) return;
  const skill = /^\s*\/(mux-(?:bot|swarm|delegate|arena|review))(?=\s|$)/.exec(prompt)?.[1];
  if (skill) console.log('The user explicitly invoked $agent-mux:' + skill + '. Read that skill and follow its workflow with the rest of the prompt.');
  if (!/^[a-f0-9-]{32,36}$/i.test(id)) return;
  const dir = resolveDataDir();
  const root = path.join(dir, 'sessions');
  if (!fs.existsSync(root)) return;
  const file = path.join(dir, 'notices-' + id + '.json');
  const seen = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const changes = [];
  for (const name of fs.readdirSync(root)) {
    if (!name.endsWith('.json')) continue;
    const s = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    if (s.hostConversationId !== id || !['completed', 'failed', 'activity', 'question', 'interrupted'].includes(s.status)) continue;
    if (seen[s.threadId] === s.turnId || !/^[a-z0-9_-]{1,128}$/i.test(s.threadId)) continue;
    changes.push(s.threadId + ' ' + s.status);
    seen[s.threadId] = s.turnId;
    if (changes.length === 20) break;
  }
  if (!changes.length) return;
  console.log('AgentMux updates. Check session_status for current details. External activity does not establish completion.\n' + changes.join('\n'));
  atomicWrite(file, JSON.stringify(seen));
}

try {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  notices(JSON.parse(input));
} catch { /* An unavailable notice must never block a Codex prompt. */ }
