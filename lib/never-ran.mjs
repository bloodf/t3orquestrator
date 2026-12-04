// A launch whose T3 thread was made but whose provider never ran wrote nothing: its model is no author of the unit.
// Only proof counts (launch-never-ran in the ledger); an unreadable thread or branch proves nothing.
import { spawnSync } from 'node:child_process';

const STOPPED = ['failed', 'cancelled', 'interrupted'];

export const SHOW_MESSAGES = 20; // a thread with more messages than this has run turns: never proof

// -> evidence, or null. shown: showThread's answer (SHOW_MESSAGES messages). Proof: the thread stopped, T3 made no
// worktree for it, it holds no message but the orders sent, it had no more runs than those orders (a thread that
// replied once and then failed is not idle), and no run T3 lists started or named the model it executed.
export function threadNeverRan(shown) {
  const { thread, messages, worktreeKnown, runs } = shown ?? {};
  if (!thread || !STOPPED.includes(thread.status) || !worktreeKnown || thread.worktreePath !== null) return null;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length >= SHOW_MESSAGES || messages.some((m) => m?.role !== 'user')) return null;
  if (!Number.isInteger(thread.runCount) || thread.runCount > messages.length) return null;
  if (Array.isArray(runs) && runs.some((r) => r?.startedAt || r?.executedModel)) return null;
  return {
    status: thread.status, worktreePath: null, messages: messages.length, runCount: thread.runCount, runs: Array.isArray(runs) ? runs.length : null,
  };
}

// The launch's branch is missing or still at the commit it started from: nothing was committed there.
// -> 'missing' | 'at start' | null (moved, or git could not tell).
export function branchUntouched(cwd, branch, start) {
  if (!branch || !start) return null;
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { cwd, encoding: 'utf8' });
  if (r.status === 1) return 'missing';
  return r.status === 0 && r.stdout.trim() === start ? 'at start' : null;
}

// Reads the thread and the branch of one launch. -> {evidence} | {why, unreadable?}. launch: {threadId, branch, start}.
export function proveNeverRan(t3, cwd, launch) {
  let shown;
  try {
    shown = t3.showThread(launch.threadId, { messages: SHOW_MESSAGES });
  } catch (e) {
    return { why: `T3 could not show thread ${launch.threadId} (${String(e.message).split('\n')[0]})`, unreadable: true };
  }
  const thread = threadNeverRan(shown);
  if (!thread) return { why: `thread ${launch.threadId} ran or may have run` };
  const branch = branchUntouched(cwd, launch.branch, launch.start);
  if (!branch) return { why: `branch ${launch.branch} moved past its start, or git could not read it` };
  return { evidence: { ...thread, branch } };
}
