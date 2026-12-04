import os from 'node:os';

/**
 * A note in a run's folder saying which program is working on it, so two
 * attempts cannot collide. `run` is the process running it; `resume` is the
 * process continuing it, recorded against the earlier run.
 */
export interface RunOwner {
  pid: number;
  hostname: string;
  startedAt: string;
  /** Refreshed as the run makes progress, so a note left by a dead process reads as old. */
  updatedAt: string;
  kind: 'run' | 'resume';
  /** For a resume: the new run doing the work. */
  runId?: string;
}

export function newOwner(kind: RunOwner['kind'], runId?: string): RunOwner {
  const now = new Date().toISOString();
  return { pid: process.pid, hostname: os.hostname(), startedAt: now, updatedAt: now, kind, ...(runId ? { runId } : {}) };
}

/**
 * Whether the process named by an owner note is still running. On another
 * machine that cannot be answered, so the note is taken at its word: refusing
 * is cheaper than spending twice.
 */
export function ownerIsLive(owner: RunOwner): boolean {
  if (owner.hostname !== os.hostname()) {
    return true;
  }
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * One line about who holds a run, for a refusal. A resume names the new run it
 * is working on, so the reader has an id they can cancel.
 */
export function describeOwner(owner: RunOwner): string {
  const who = owner.kind === 'resume' ? 'a resume' : 'a run';
  const working = owner.kind === 'resume' && owner.runId ? `, continuing it as run ${owner.runId}` : '';
  return `${who} started by process ${owner.pid} on ${owner.hostname} at ${owner.startedAt}${working}`;
}
