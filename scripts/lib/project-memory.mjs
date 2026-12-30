import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './config.mjs';
import { StateStore } from './state-store.mjs';

const limit = 16 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function memoryRevision(bytes) {
  return bytes == null ? 'missing' : 'sha256:' + sha256(bytes);
}

function location(dataDir, workspace) {
  if (!path.isAbsolute(dataDir) || !path.isAbsolute(workspace)) throw new Error('Expected absolute dataDir and workspace paths.');
  const canonical = fs.realpathSync(path.resolve(workspace));
  if (!fs.statSync(canonical).isDirectory()) throw new Error('Expected a project directory.');
  const slug = path.basename(canonical).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'project';
  const hash = sha256(canonical).slice(0, 16);
  const projects = path.join(dataDir, 'projects');
  const dir = path.join(projects, slug + '-' + hash);
  return { workspace: canonical, hash, projects, dir, filePath: path.join(dir, 'MEMORY.md') };
}

// Check each component before descending, including dangling symlinks.
function checkDirectories({ projects, dir }, create = false) {
  for (const entry of [projects, dir]) {
    if (create) fs.mkdirSync(entry, { mode: 0o700, recursive: true });
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error('Project memory requires real directories without symlinks.');
    if (create && (stat.mode & 0o777) !== 0o700) fs.chmodSync(entry, 0o700);
  }
  return true;
}

function checkSize(bytes, filePath) {
  if (bytes <= limit) return;
  const hint = filePath ? 'Shorten ' + filePath + ' manually before continuing.' : 'Shorten the proposed notes before writing.';
  throw new Error('Project memory exceeds 16 KiB. ' + hint);
}

function metadata(buffer, filePath) {
  const bytes = buffer?.length ?? 0;
  checkSize(bytes, filePath);
  return { revision: memoryRevision(buffer), bytes,
    ...(bytes > 8192 && { warning: 'Project memory exceeds 8 KiB. Condense the notes soon.' }) };
}

function readBytes(project) {
  if (!checkDirectories(project)) return null;
  const { filePath } = project;
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('MEMORY.md must be a regular file without symlinks.');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    checkSize(fs.fstatSync(fd).size, filePath);
    const buffer = fs.readFileSync(fd);
    if (!isUtf8(buffer)) throw new Error('Save MEMORY.md as UTF-8 before continuing.');
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

function snapshot(project) {
  const buffer = readBytes(project);
  return { workspace: project.workspace, exists: buffer !== null, ...metadata(buffer, project.filePath),
    content: buffer?.toString('utf8') ?? '', filePath: project.filePath };
}

export function readMemory(dataDir, workspace) {
  return snapshot(location(dataDir, workspace));
}

const secrets = [
  /PRIVATE\s+KEY/i,
  /\b(?:sk-|sk_live_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{6,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{12,}/,
  /\bAIza[\w-]{30,}/,
  /\bAuthorization\s*:\s*Bearer\s+\S+/i,
  /\b[a-z][a-z\d+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i,
];

export function writeMemory(dataDir, workspace, { mode, content, expectedRevision }) {
  if (!['append', 'replace'].includes(mode) || typeof content !== 'string') {
    throw new Error('Expected append or replace and string content.');
  }
  const project = location(dataDir, workspace);
  const store = new StateStore(dataDir);
  return store.withLock('project-memory-' + project.hash, () => {
    const current = snapshot(project);
    if (expectedRevision !== current.revision) {
      const message = 'REVISION_CONFLICT. Reread and merge project memory at revision ' + current.revision;
      throw Object.assign(new Error(message), { code: 'REVISION_CONFLICT', revision: current.revision });
    }
    if (mode === 'append' && current.content) {
      const separator = !content || current.content.endsWith('\n') || /^\r?\n/.test(content) ? '' : '\n';
      content = current.content + separator + content;
    }
    if (secrets.some(pattern => pattern.test(content))) {
      throw new Error('Possible secret detected. Remove sensitive information before writing project memory.');
    }
    const buffer = Buffer.from(content);
    const info = metadata(buffer);
    checkDirectories(project, true);
    atomicWrite(project.filePath, buffer);
    return { ok: true, workspace: project.workspace, filePath: project.filePath, ...info };
  });
}
