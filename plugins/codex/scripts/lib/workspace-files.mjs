import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, opendir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const maxEntries = 20_000;
const maxFile = 512 * 1024;
const maxScan = 32 * 1024 * 1024;
const maxOutput = 48 * 1024;
const skip = new Set([
  '.git', '.hg', '.svn', '.cache', '.next', '.nuxt', '.svelte-kit', '.gradle', '.terraform',
  'node_modules', 'bower_components', 'vendor', 'target', 'dist', 'build', 'out', 'coverage', 'venv', '.venv', 'env', '__pycache__',
  '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.config', '.npmrc', '.pypirc', '.netrc',
  'authorized_keys', 'known_hosts', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'auth.json', 'token.json', 'tokens.json',
]);
const keySuffixes = ['.env', '.pem', '.key', '.der', '.p12', '.pfx', '.jks', '.kdbx', '.keystore', '.ppk', '.tfvars', '.tfstate'];
const privateNames = ['.env.', 'credential', 'secret', 'password', 'service-account', 'service_account',
  'private-key', 'private_key', 'api-key', 'api_key', 'access-token', 'access_token'];

function allowed(name) {
  const lower = name.toLowerCase();
  return name && name !== '.' && name !== '..' && !name.includes('\\') && !skip.has(lower)
    && !lower.startsWith('.env') && !keySuffixes.some(ext => lower.endsWith(ext))
    && !privateNames.some(word => lower.includes(word));
}

// No Git executable. Refuse to guess at ignore rules in a repository or
// directory containing its own exclusions. Never descend into symlinks.
async function walk(root) {
  const files = [], dirs = [''];
  let visited = 0;
  for (const dir of dirs) {
    const full = path.join(root, dir);
    if (await realpath(full) !== full) continue;
    for await (const item of await opendir(full)) {
      if (++visited > maxEntries) throw new Error('Too many entries. Use a smaller workspace.');
      if (item.name === '.git' || item.name === '.gitignore') throw new Error('Git is needed to honor repository exclusions.');
      if (!allowed(item.name)) continue;
      const rel = dir ? dir + '/' + item.name : item.name;
      if (item.isDirectory()) dirs.push(rel);
      else if (item.isFile()) files.push(rel);
    }
  }
  return files;
}

async function inventory(root) {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = async (...args) => {
    const { stdout } = await run('git', ['-c', 'core.fsmonitor=false', ...args],
      { cwd: root, env, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split('\0').filter(Boolean);
  };
  const args = ['ls-files', '-z', '--exclude-standard', '--others', ...[...skip].map(name => '--exclude=' + name)];
  try {
    const files = await git(...args, '--cached');
    const ignored = new Set(await git('ls-files', '-z', '--exclude-standard', '--cached', '--ignored'));
    return files.filter(file => !ignored.has(file));
  } catch (error) {
    if (error.code === 'ENOENT') return walk(root);
    if (error.code !== 128 || !error.stderr?.includes('not a git repository')) throw error;
    // Use Git's own ignore parser for plain directories, including nested
    // .gitignore files. The temporary Git metadata stays outside the project.
    const temp = await mkdtemp(path.join(tmpdir(), 'mux-search-'));
    try {
      await git('init', '--bare', '--quiet', '--template=', temp);
      return await git('--git-dir=' + temp, '--work-tree=' + root, ...args);
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
}

async function readText(file, stat) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) return;
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(stat.size) });
    const bytes = buffer.subarray(0, bytesRead);
    if (!bytes.includes(0)) return bytes.toString('utf8');
  } finally { await handle.close(); }
}

export async function searchWorkspace(workspace, { pathFilter = '', query, offset = 0, limit = 50 } = {}) {
  if (!path.isAbsolute(workspace) || !(await lstat(workspace)).isDirectory()) throw new Error('Expected an absolute workspace directory.');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('Expected a nonnegative offset and a limit between 1 and 200.');
  }
  if (typeof pathFilter !== 'string' || pathFilter.length > 1024 || query !== undefined &&
    (typeof query !== 'string' || !query || query.length > 256 || query.includes('\n'))) {
    throw new Error('Expected a literal path filter and an optional single-line query of 1–256 characters.');
  }
  const root = await realpath(workspace);
  const files = [...new Set(await inventory(root))].sort();
  const matches = [];
  let count = 0, bytes = 0, scanned = 0, visited = 0, truncated = false;
  const add = match => {
    if (count++ < offset) return true;
    bytes += Buffer.byteLength(JSON.stringify(match)) + 1;
    if (bytes > maxOutput || matches.length >= limit) return false;
    matches.push(match);
    return true;
  };
  const page = () => ({ matches, nextOffset: offset + matches.length, truncated: true });
  for (const rel of files) {
    if (!rel.includes(pathFilter) || rel.length > 1024 || !rel.split('/').every(allowed)) continue;
    if (++visited > maxEntries) { truncated = true; break; }
    const file = path.join(root, rel);
    try {
      // An indexed path may now be deleted, a symlink, or under a directory
      // replaced by a symlink. Validate disk state, not just the Git index.
      if (await realpath(file) !== file) continue;
      const stat = await lstat(file);
      if (!stat.isFile()) continue;
      if (query === undefined) {
        if (!add({ path: rel })) return page();
        continue;
      }
      if (!stat.size || stat.size > maxFile) continue;
      if ((scanned += stat.size) > maxScan) { truncated = true; break; }
      const text = await readText(file, stat);
      if (!text?.includes(query)) continue;
      let line = 0;
      for (const raw of text.split('\n')) {
        line++;
        const value = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const hit = value.indexOf(query);
        if (hit < 0) continue;
        const start = Math.max(0, hit - 80);
        if (!add({ path: rel, line, text: value.slice(start, start + 400) })) return page();
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return { matches, truncated };
}
