import path from 'node:path';

// The execution directory may belong to a plugin-created Git worktree.
// Recover the original checkout (including a subdirectory) for older records
// without migrating the worker or changing the cwd of a live turn.
export function projectWorkspace(worker) {
  if (worker.projectWorkspace) return worker.projectWorkspace;
  const { repoRoot, worktreeRoot } = worker.worktree || {};
  if (repoRoot && worktreeRoot && worker.cwd) {
    const relative = path.relative(worktreeRoot, worker.cwd);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      return path.resolve(repoRoot, relative);
    }
  }
  return worker.cwd;
}

// A checkout may also be a secondary root of an unrelated multi-root project.
// Only use an unambiguous exact match. Project support is optional on older
// app servers. Failure here must never cause a duplicate thread/start.
export async function resolveProjectId(client, workspace) {
  const matches = [];
  let cursor;
  try {
    for (let page = 0; page < 10; page++) {
      const result = await client.request('project/list', { limit: 100, cursor }, 2500);
      for (const project of result.data) {
        if (project.roots.some(root => path.isAbsolute(root.path) && path.resolve(root.path) === workspace)) {
          matches.push(project);
        }
      }
      cursor = result.nextCursor;
      if (!cursor) {
        const single = matches.filter(p => p.roots.length === 1);
        const best = single.length ? single : matches;
        return best.length === 1 ? best[0].id : undefined;
      }
    }
  } catch { /* Keep the logical workspace when native projects are unavailable. */ }
}

// Desktop groups local chats by their persisted cwd. Codex 0.180 supports
// selecting a different local environment for shell, patches and tools.
// Unknown servers must keep the checkout as cwd: older builds can silently
// ignore environments and would otherwise edit the original checkout.
export function sessionDirectories(worker, userAgent) {
  const cwd = projectWorkspace(worker);
  const version = /\/(\d+)\.(\d+)\.\d+/.exec(userAgent || '');
  if (!version || (+version[1] === 0 && +version[2] < 180) ||
      !cwd || cwd === worker.cwd || !path.isAbsolute(worker.cwd)) return { cwd: worker.cwd };
  const runtimeWorkspaceRoots = [worker.cwd];
  return { cwd, runtimeWorkspaceRoots, environments: [
    { environmentId: 'local', cwd: worker.cwd, runtimeWorkspaceRoots },
  ] };
}
