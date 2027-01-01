import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeName, validateSwarmId } from './state-store.mjs';

const run = promisify(execFile);
const defaultIdentity = ['-c', 'user.name=Codex Swarm', '-c', 'user.email=codex-swarm@local'];
const statusArgs = ['status', '--short', '--untracked-files=all'];

async function git(cwd, ...args) {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 30000 });
  return stdout.replace(/\n$/, '');
}

async function gitWithEnv(cwd, extraEnv, ...args) {
  const { stdout } = await run('git', args, {
    cwd, env: { ...process.env, ...extraEnv }, maxBuffer: 10 * 1024 * 1024, timeout: 30000,
  });
  return stdout.replace(/\n$/, '');
}

async function gitRaw(cwd, ...args) {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 30000 });
  return stdout;
}

async function optionalRef(cwd, ...args) {
  try {
    return await git(cwd, ...args);
  } catch (error) {
    if (error.code === 1) return null;
    throw error;
  }
}

export async function inspectGitWorkspace(workspaceDir) {
  let repoRoot;
  try {
    repoRoot = await git(workspaceDir, 'rev-parse', '--show-toplevel');
  } catch (error) {
    if (error.code !== 128 || !/not a git repository|must be run in a work tree/i.test(error.stderr)) throw error;
    return {
      isGitRepo: false, repoRoot: null, relativeSubdir: '', headCommit: null,
      headBranch: null, isDirty: false, dirtyCount: 0, dirtySummary: '',
    };
  }
  const relativeSubdir = path.relative(fs.realpathSync(repoRoot), fs.realpathSync(workspaceDir));
  const [headCommit, headBranch, dirtySummary] = await Promise.all([
    optionalRef(repoRoot, 'rev-parse', '--verify', '--quiet', 'HEAD'),
    optionalRef(repoRoot, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    git(repoRoot, ...statusArgs),
  ]);
  const dirtyCount = dirtySummary ? dirtySummary.split('\n').length : 0;
  return { isGitRepo: true, repoRoot, relativeSubdir, headCommit, headBranch, isDirty: dirtyCount > 0, dirtyCount, dirtySummary };
}

export async function createWorkerWorktree({ dataDir, swarmId, workerName, workspaceDir }) {
  const source = await inspectGitWorkspace(workspaceDir);
  if (!source.isGitRepo) {
    throw Object.assign(new Error(`Not a Git repository: ${workspaceDir}`), { code: 'NOT_GIT_REPO' });
  }
  if (!source.headCommit) throw new Error('Worktree isolation requires a repository with an initial commit.');
  const { repoRoot, relativeSubdir, headCommit: baseCommit } = source;
  workerName = sanitizeName(workerName);
  const parent = path.join(dataDir, 'worktrees', validateSwarmId(swarmId));
  const worktreeRoot = path.join(parent, workerName);
  const branchName = `codex-swarm/${swarmId.slice(0, 8)}/${workerName}`;
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  // Pin the observed HEAD even if the source branch moves while we create the checkout.
  await git(repoRoot, 'worktree', 'add', '-b', branchName, '--', worktreeRoot, baseCommit);
  const workerCwd = relativeSubdir ? path.join(worktreeRoot, relativeSubdir) : worktreeRoot;
  const dirtySourceWarning = source.isDirty
    ? `Source has ${source.dirtyCount} uncommitted path(s). This worktree starts at HEAD and excludes those changes.`
    : null;
  return { repoRoot, worktreeRoot, workerCwd, branchName, baseCommit, dirtySourceWarning };
}

function checkRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) throw new Error('Invalid Git reference');
  return ref;
}

async function boundedDiff(cwd, base, limit, untrackedFile) {
  if (limit <= 0) return { diffText: '', truncated: false };
  let output;
  let truncated = false;
  try {
    output = untrackedFile
      ? await git(cwd, 'diff', '--no-ext-diff', '--no-index', '--', '/dev/null', untrackedFile)
      : await git(cwd, 'diff', '--no-ext-diff', base, '--');
  } catch (error) {
    // --no-index implies --exit-code. A difference is a successful patch.
    if (untrackedFile && error.code === 1) output = error.stdout.replace(/\n$/, '');
    else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      output = error.stdout;
      truncated = true;
    } else throw error;
  }
  const bytes = Buffer.from(output);
  let end = Math.max(0, Math.floor(limit));
  if (bytes.length > end) {
    truncated = true;
    while (end && (bytes[end] & 0xc0) === 0x80) end--;
    output = bytes.subarray(0, end).toString('utf8');
  }
  return { diffText: output, truncated };
}

export async function getWorktreeDiff({ worktreeRoot, baseCommit, maxBytes = 150000 }) {
  checkRef(baseCommit);
  const [statusShort, stat, paths, untracked, diff] = await Promise.all([
    git(worktreeRoot, ...statusArgs),
    git(worktreeRoot, 'diff', '--stat', baseCommit, '--'),
    git(worktreeRoot, 'diff', '--name-only', '-z', baseCommit, '--'),
    git(worktreeRoot, 'ls-files', '--others', '--exclude-standard', '-z'),
    boundedDiff(worktreeRoot, baseCommit, maxBytes),
  ]);
  const untrackedFiles = untracked.split('\0').filter(Boolean);
  if (maxBytes <= 0 && paths) diff.truncated = true;
  // Expose new files to reviewers without staging them in the worker's index.
  let remaining = maxBytes - Buffer.byteLength(diff.diffText);
  for (const file of untrackedFiles) {
    const separator = diff.diffText ? '\n' : '';
    if (diff.truncated || remaining <= separator.length) {
      diff.truncated = true;
      break;
    }
    const stat = fs.lstatSync(path.join(worktreeRoot, file), { throwIfNoEntry: false });
    if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
    const patch = await boundedDiff(worktreeRoot, baseCommit, remaining - separator.length, file);
    diff.diffText += separator + patch.diffText;
    diff.truncated = patch.truncated;
    remaining -= separator.length + Buffer.byteLength(patch.diffText);
  }
  const changedFiles = [...new Set([...paths.split('\0').filter(Boolean), ...untrackedFiles])];
  const filesChanged = changedFiles.length;
  const listing = untrackedFiles.length ? 'Untracked files:\n' + untrackedFiles.map(f => '  ' + f).join('\n') : '';
  const statText = [stat, listing].filter(Boolean).join('\n');
  return { hasChanges: filesChanged > 0 || !!statusShort, filesChanged, changedFiles, statusShort, statText, untrackedFiles, ...diff };
}

function safeRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath || path.isAbsolute(relPath)) {
    throw new Error(`Invalid relative path in worktree snapshot: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.some(seg => seg === '' || seg === '.' || seg === '..' || seg === '.git')) {
    throw new Error(`Unsafe path in worktree snapshot: ${relPath}`);
  }
  return relPath;
}

function pruneEmptyParents(dir, stopAt) {
  let current = dir;
  while (current !== stopAt && current.startsWith(stopAt + path.sep)) {
    try {
      fs.rmdirSync(current);
    } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) break;
      throw error;
    }
    current = path.dirname(current);
  }
}

export async function createWorktreeAt({ repoRoot, worktreeRoot, branchName, baseCommit, relativeSubdir = '' }) {
  checkRef(branchName);
  checkRef(baseCommit);
  fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true, mode: 0o700 });
  await git(repoRoot, 'worktree', 'add', '-b', branchName, '--', worktreeRoot, baseCommit);
  const workerCwd = relativeSubdir ? path.join(worktreeRoot, relativeSubdir) : worktreeRoot;
  return { repoRoot, worktreeRoot, workerCwd, branchName, baseCommit };
}

export async function snapshotWorktreeChanges({
  sourceDir,
  targetWorktreeRoot,
  baseCommit,
  commitMessage,
  commitDate,
  authorName = 'Arena Candidate',
  authorEmail = 'candidate@local',
}) {
  checkRef(baseCommit);
  const sourceTop = await git(sourceDir, 'rev-parse', '--show-toplevel');
  await git(sourceTop, 'rev-parse', '--verify', `${baseCommit}^{commit}`);
  const [rawNameStatus, rawUntracked] = await Promise.all([
    gitRaw(sourceTop, 'diff', '--no-renames', '--name-status', '-z', baseCommit, '--'),
    gitRaw(sourceTop, 'ls-files', '--others', '--exclude-standard', '-z'),
  ]);

  const deletions = new Set();
  const copies = new Set();
  if (rawNameStatus) {
    const tokens = rawNameStatus.split('\0');
    if (tokens.at(-1) === '') tokens.pop();
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i];
      const rel = safeRelPath(tokens[i + 1]);
      if (status.startsWith('D')) deletions.add(rel);
      else copies.add(rel);
    }
  }
  if (rawUntracked) {
    for (const rel of rawUntracked.split('\0')) {
      if (rel) copies.add(safeRelPath(rel));
    }
  }

  const sourceReal = fs.realpathSync(sourceTop);
  const targetReal = fs.realpathSync(targetWorktreeRoot);
  const resolveInside = (root, rel) => {
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) throw new Error(`Path escapes worktree root: ${rel}`);
    return full;
  };

  for (const rel of deletions) {
    const dest = resolveInside(targetReal, rel);
    fs.rmSync(dest, { recursive: true, force: true });
    pruneEmptyParents(path.dirname(dest), targetReal);
  }
  for (const rel of copies) {
    const src = resolveInside(sourceReal, rel);
    const dest = resolveInside(targetReal, rel);
    const stat = fs.lstatSync(src, { throwIfNoEntry: false });
    fs.rmSync(dest, { recursive: true, force: true });
    if (!stat) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(src), dest);
    } else if (stat.isFile()) {
      fs.copyFileSync(src, dest);
      fs.chmodSync(dest, stat.mode & 0o777);
    }
  }

  const dirty = await git(targetReal, ...statusArgs);
  if (!dirty) return { hasChanges: false, commitSha: null };
  if (!commitMessage) return { hasChanges: true, commitSha: null };

  await git(targetReal, 'add', '-A', '--', '.');
  const commitEnv = commitDate ? { GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate } : {};
  await gitWithEnv(
    targetReal,
    commitEnv,
    '-c', `user.name=${authorName}`,
    '-c', `user.email=${authorEmail}`,
    '-c', 'commit.gpgsign=false',
    '-c', `core.hooksPath=${os.devNull}`,
    'commit', '-m', commitMessage,
  );
  const commitSha = await git(targetReal, 'rev-parse', 'HEAD');
  return { hasChanges: true, commitSha };
}

export async function mergeWorktree({
  repoRoot, worktreeRoot, branchName, baseCommit, workerName, strategy = 'squash',
  authorName, authorEmail, commitMessage, mergeMessage,
}) {
  if (!['squash', 'merge', 'cherry-pick'].includes(strategy)) throw new Error(`Unsupported merge strategy: ${strategy}`);
  checkRef(branchName);
  checkRef(baseCommit);
  const identity = authorName && authorEmail
    ? ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`]
    : defaultIdentity;
  if (await git(worktreeRoot, 'branch', '--show-current') !== branchName) {
    throw new Error(`Expected worker branch ${branchName}. Check the worktree before merging.`);
  }
  const checkSource = async () => {
    const dirty = await git(repoRoot, ...statusArgs);
    if (dirty) throw new Error(`Source repository is dirty. Commit or stash these changes before merging:\n${dirty}`);
  };
  await checkSource();
  if (await git(worktreeRoot, ...statusArgs)) {
    await git(worktreeRoot, 'add', '-A', '--', '.');
    await git(worktreeRoot, ...identity, '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${os.devNull}`,
      'commit', '-m', commitMessage || `codex-swarm(${workerName}): worktree changes`);
    await checkSource();
  }
  const statText = await git(repoRoot, 'diff', '--stat', baseCommit, branchName, '--');
  let note;
  if (strategy === 'squash') {
    await git(repoRoot, ...identity, 'merge', '--squash', branchName);
    note = 'Review the staged changes and commit them in the source repository.';
  } else if (strategy === 'merge') {
    await git(repoRoot, ...identity, 'merge', '--no-ff', branchName, '-m', mergeMessage || `Merge codex-swarm worker ${workerName}`);
    note = 'Merged the worker branch into the current branch.';
  } else if (await git(repoRoot, 'rev-list', '-1', `${baseCommit}..${branchName}`)) {
    await git(repoRoot, ...identity, 'cherry-pick', `${baseCommit}..${branchName}`);
    note = 'Cherry-picked the worker commits onto the current branch.';
  } else {
    note = 'No worker commits to cherry-pick.';
  }
  return { merged: true, strategy, branchName, statText, note };
}

export async function cleanupWorktree({ repoRoot, worktreeRoot, branchName, deleteBranch = true, bestEffort = false }) {
  if (deleteBranch) checkRef(branchName);
  try {
    await git(repoRoot, 'worktree', 'remove', '--force', '--', worktreeRoot);
  } catch (error) {
    if (!bestEffort) throw error;
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
    await git(repoRoot, 'worktree', 'prune').catch(() => {});
  }
  let branchDeleted = false;
  if (deleteBranch) {
    try {
      await git(repoRoot, 'branch', '-D', '--', branchName);
      branchDeleted = true;
    } catch (error) {
      if (!bestEffort) throw error;
    }
  }
  try {
    fs.rmdirSync(path.dirname(worktreeRoot));
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
  return { removed: true, branchName, branchDeleted };
}
