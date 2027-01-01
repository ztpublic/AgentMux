import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { searchWorkspace } from '../scripts/lib/workspace-files.mjs';

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(tmpdir(), 'mux-fixture-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'workspace');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const write = (rel, data = 'match') => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  return { root, write, git };
}

test('lists relative paths in a Git subdirectory and searches literal lines with stable pagination', async t => {
  const { root, write, git } = fixture(t);
  git('init', '--quiet');
  write('outside.txt', 'x.*');
  write('src/lib/a.txt', 'x.*\r\nxab\nx.* two\n');
  git('add', 'src/lib/a.txt');
  write('src/lib/b.txt', 'before x.* after');
  write('src/c.txt', 'x.*');
  const workspace = path.join(root, 'src');
  assert.deepEqual((await searchWorkspace(workspace)).matches, [
    { path: 'c.txt' }, { path: 'lib/a.txt' }, { path: 'lib/b.txt' },
  ]);
  const options = { query: 'x.*', pathFilter: 'lib/', limit: 2 };
  const first = await searchWorkspace(workspace, options);
  assert.deepEqual(first, { matches: [
    { path: 'lib/a.txt', line: 1, text: 'x.*' }, { path: 'lib/a.txt', line: 3, text: 'x.* two' },
  ], nextOffset: 2, truncated: true });
  assert.deepEqual(await searchWorkspace(workspace, { ...options, offset: first.nextOffset }), {
    matches: [{ path: 'lib/b.txt', line: 1, text: 'before x.* after' }], truncated: false,
  });
  assert.deepEqual((await searchWorkspace(workspace, { pathFilter: '../' })).matches, []);
});

test('skips ignored, deleted and symlinked files even when they remain in the Git index', async t => {
  const { root, write, git } = fixture(t);
  git('init', '--quiet');
  write('src/file');
  write('deleted');
  write('tracked.tmp');
  git('add', 'src', 'deleted', 'tracked.tmp');
  fs.rmSync(path.join(root, 'deleted'));
  fs.rmSync(path.join(root, 'src'), { recursive: true });
  write('.gitignore', '*.tmp');
  write('.git/info/exclude', 'excluded');
  write('excluded');
  write('other.tmp');
  const outside = write('../elsewhere/file');
  fs.symlinkSync(path.dirname(outside), path.join(root, 'src'));
  fs.symlinkSync(outside, path.join(root, 'linked'));
  fs.symlinkSync(write('real'), path.join(root, 'alias'));
  assert.deepEqual((await searchWorkspace(root)).matches, [{ path: '.gitignore' }, { path: 'real' }]);
  assert.deepEqual((await searchWorkspace(root, { query: 'match' })).matches, [{ path: 'real', line: 1, text: 'match' }]);
});

test('plain directories honor nested ignores, omit dependencies and private files, and skip binary or oversized contents', async t => {
  const { root, write } = fixture(t);
  for (const file of ['dist/bundle.js', 'node_modules/a.js', 'nested/build/app', '.env.local', 'credentials.json',
    '.ssh/key', 'server.PEM', 'rsa.key', '.npmrc', 'nested/hide.log']) write(file);
  write('nested/.gitignore', '*.log');
  write('visible');
  write('too-large', 'match'.repeat(110000));
  write('binary', Buffer.from('match\0match'));
  assert.deepEqual((await searchWorkspace(root)).matches.map(item => item.path), ['binary', 'nested/.gitignore', 'too-large', 'visible']);
  assert.deepEqual((await searchWorkspace(root, { query: 'match' })).matches, [{ path: 'visible', line: 1, text: 'match' }]);
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
});

test('bounds response bytes, retains the hit on long lines and validates limits', async t => {
  const { root, write } = fixture(t);
  write('long.txt', ('x'.repeat(500) + 'hit' + 'y'.repeat(400) + '\n').repeat(200));
  const result = await searchWorkspace(root, { query: 'hit', limit: 200 });
  assert.ok(result.matches.length > 0 && result.matches.length < 200);
  assert.ok(result.matches.every(row => row.text.includes('hit') && row.text.length <= 400));
  assert.equal(result.nextOffset, result.matches.length);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 50000);
  for (const args of [{ query: '' }, { query: 'a\nb' }, { limit: 0 }, { limit: 201 }, { offset: -1 }]) {
    await assert.rejects(searchWorkspace(root, args), /Expected/);
  }
});

test('without Git the bounded walk refuses to guess ignore rules', async t => {
  const { root, write } = fixture(t);
  const originalPath = process.env.PATH;
  process.env.PATH = '';
  t.after(() => { process.env.PATH = originalPath; });
  write('nested/file.js');
  write('node_modules/ignored');
  assert.deepEqual((await searchWorkspace(root)).matches, [{ path: 'nested/file.js' }]);
  write('.gitignore', '*.js');
  await assert.rejects(searchWorkspace(root), /Git is needed/);
});
