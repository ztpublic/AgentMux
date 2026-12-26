import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-swarm');
export const POINTER_FILE = path.join(DEFAULT_DATA_DIR, '.data-dir');

export function resolveDataDir(argv = process.argv.slice(2)) {
  for (const [index, arg] of argv.entries()) {
    const value = arg === '--data-dir' ? argv[index + 1] : arg.startsWith('--data-dir=') ? arg.slice(11) : null;
    if (value && !value.startsWith('--')) return value;
  }
  const env = process.env.CODEX_SWARM_DATA_DIR || process.env.PLUGIN_DATA;
  if (env) return env;
  try {
    return fs.readFileSync(POINTER_FILE, 'utf8').trim() || DEFAULT_DATA_DIR;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return DEFAULT_DATA_DIR;
  }
}

export function atomicWrite(target, data) {
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function recordDataDirPointer(dataDir) {
  fs.mkdirSync(DEFAULT_DATA_DIR, { recursive: true, mode: 0o700 });
  atomicWrite(POINTER_FILE, path.resolve(dataDir));
}

export function getConfig(overrides = {}) {
  const env = process.env;
  const models = (env.CODEX_SWARM_ALLOWED_MODELS || 'gpt-6.3-astra').split(',').map(s => s.trim()).filter(Boolean);
  return {
    codexBin: env.CODEX_SWARM_BIN || 'codex',
    respectSystemProxy: env.CODEX_SWARM_RESPECT_SYSTEM_PROXY !== '0',
    defaultModel: env.CODEX_SWARM_MODEL || 'gpt-6.3-astra',
    allowedModels: models.includes('*') ? ['*'] : models,
    defaultEffort: env.CODEX_SWARM_DEFAULT_EFFORT || 'xhigh',
    allowedEfforts: env.CODEX_SWARM_ALLOW_ALL_EFFORTS === '1'
      ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] : ['xhigh', 'max', 'ultra'],
    defaultApprovalPolicy: env.CODEX_SWARM_APPROVAL_POLICY === 'granular'
      ? { granular: { sandbox_approval: true, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true } }
      : env.CODEX_SWARM_APPROVAL_POLICY || 'never',
    defaultWriteSandbox: env.CODEX_SWARM_WRITE_SANDBOX || 'danger-full-access',
    idleShutdownMs: Number(env.CODEX_SWARM_IDLE_MS || 3600000),
    maxTerminalSwarms: 50,
    maxWorkerLogBytes: 2 * 1024 * 1024,
    ...overrides,
  };
}

export function validateModelAndEffort(model, effort, cfg) {
  model ??= cfg.defaultModel;
  effort ??= cfg.defaultEffort;
  if (!cfg.allowedModels.includes('*') && !cfg.allowedModels.includes(model)) {
    throw new Error(`Model "${model}" is not allowed. Allowed models: ${cfg.allowedModels.join(', ')}`);
  }
  if (!cfg.allowedEfforts.includes(effort)) {
    throw new Error(`Effort "${effort}" is not allowed. Allowed efforts: ${cfg.allowedEfforts.join(', ')}`);
  }
  return { model, effort };
}

export function sandboxToTurnPolicy(sandbox, cwd) {
  switch (sandbox) {
    case 'read-only': return { type: 'readOnly', networkAccess: false };
    case 'workspace-write': return {
      type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true,
      excludeTmpdirEnvVar: false, excludeSlashTmp: false,
    };
    case 'danger-full-access': return { type: 'dangerFullAccess' };
    default: throw new Error(`Unknown sandbox: ${sandbox}`);
  }
}
