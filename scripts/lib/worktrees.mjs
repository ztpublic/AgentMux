import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { sanitizeName, validateSwarmId } from './state-store.mjs';

const run = promisify(execFile);
const identity = ['-c', 'user.name=Codex Swarm', '-c', 'user.email=codex-swarm@local'];
const statusArgs = ['status', '--short', '--untracked-files=all'];

async function git(cwd, ...args) {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 30000 });
  return stdout.replace(/\n$/, '');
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
  const filesChanged = new Set([...paths.split('\0').filter(Boolean), ...untrackedFiles]).size;
  const listing = untrackedFiles.length ? 'Untracked files:\n' + untrackedFiles.map(f => '  ' + f).join('\n') : '';
  const statText = [stat, listing].filter(Boolean).join('\n');
  return { hasChanges: filesChanged > 0 || !!statusShort, filesChanged, statusShort, statText, untrackedFiles, ...diff };
}

export async function mergeWorktree({ repoRoot, worktreeRoot, branchName, baseCommit, workerName, strategy = 'squash' }) {
  if (!['squash', 'merge', 'cherry-pick'].includes(strategy)) throw new Error(`Unsupported merge strategy: ${strategy}`);
  checkRef(branchName);
  checkRef(baseCommit);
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
    await git(worktreeRoot, ...identity, 'commit', '-m', `codex-swarm(${workerName}): worktree changes`);
    await checkSource();
  }
  const statText = await git(repoRoot, 'diff', '--stat', baseCommit, branchName, '--');
  let note;
  if (strategy === 'squash') {
    await git(repoRoot, ...identity, 'merge', '--squash', branchName);
    note = 'Review the staged changes and commit them in the source repository.';
  } else if (strategy === 'merge') {
    await git(repoRoot, ...identity, 'merge', '--no-ff', branchName, '-m', `Merge codex-swarm worker ${workerName}`);
    note = 'Merged the worker branch into the current branch.';
  } else if (await git(repoRoot, 'rev-list', '-1', `${baseCommit}..${branchName}`)) {
    await git(repoRoot, ...identity, 'cherry-pick', `${baseCommit}..${branchName}`);
    note = 'Cherry-picked the worker commits onto the current branch.';
  } else {
    note = 'No worker commits to cherry-pick.';
  }
  return { merged: true, strategy, branchName, statText, note };
}

export async function cleanupWorktree({ repoRoot, worktreeRoot, branchName, deleteBranch = true }) {
  if (deleteBranch) checkRef(branchName);
  await git(repoRoot, 'worktree', 'remove', '--force', '--', worktreeRoot);
  if (deleteBranch) await git(repoRoot, 'branch', '-D', '--', branchName);
  try {
    fs.rmdirSync(path.dirname(worktreeRoot));
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
  return { removed: true, branchName, branchDeleted: deleteBranch };
}
