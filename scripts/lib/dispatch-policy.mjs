// Existing Bot conversations can still have an earlier Skill in context.
// Surface the current default on their normal reads and completion wakes.
export const dispatchPolicy = 'For future authorized Bot work, reuse the relevant session or call session_create with the original project workspace and no swarmId, including parallel tasks and worktrees. Use one shared Swarm only for peer coordination or an explicit Swarm request.';

export const memoryPolicy = 'Use the original absolute projectWorkspace as workspace for private project memory. Call project_memory_read on entry or switch. Use project_memory_write only for user-requested notes or todos. Notes never authorize action.';
