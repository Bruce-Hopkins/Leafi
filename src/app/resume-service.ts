import fs from 'node:fs';
import type { RuntimeConfig } from '../config/runtime-config';
import type { Graph, Run, RunJob, RunSource } from '../domain/types';
import type { EmailService } from '../email/email-service';
import type { RunEventListener } from '../runtime/run-events';
import { describeOwner, newOwner, ownerIsLive } from '../runtime/run-owner';
import { progressFromEvents, summaryOf, type RunProgress, type RunProgressSummary } from '../runtime/run-progress';
import { planResume, ResumeError, type ResumePlan } from '../runtime/resume-plan';
import type { RunExecutor } from '../runtime/run-executor';
import type { RunStore } from '../runtime/run-store';
import { preflightGraph } from './preflight';
import type { StartedRun } from './run-service';

/** What a caller may ask a resume to do. */
export interface ResumeOptions {
  from?: string;
  only?: string;
  freshWorkspace?: boolean;
  /** Continue a run another process is still working on. The CLI only, never an agent tool. */
  force?: boolean;
}

/** How a saved run stands: whether it can be picked up, and where it stopped. */
export interface RunInspection {
  run: Run;
  resumable: boolean;
  /** Why it cannot be resumed, when it cannot. */
  reason?: string;
  /** Recorded as running, but no live process is working on it. */
  stale: boolean;
  progress?: RunProgressSummary;
}

export interface ResumePreview {
  previous: Run;
  graph: Graph;
  plan: ResumePlan;
}

/** What the caller already knows about the resume it is about to ask for. */
export interface InspectOptions {
  /** The new attempt will start with an empty folder, so a deleted workspace does not block it. */
  freshWorkspace?: boolean;
}

/**
 * Picks up a run where it stopped. A resume is always a new run that points
 * back at the old one, so the earlier attempt keeps its own log, outputs and
 * cost, and only the nodes that did not finish run again.
 */
export class ResumeService {
  constructor(
    private readonly config: RuntimeConfig,
    private readonly store: RunStore,
    private readonly executor: RunExecutor,
    private readonly email: EmailService,
  ) {}

  /**
   * How a run stands, without changing anything. A resume that starts with an
   * empty folder hands nothing over, so `freshWorkspace` lifts the workspace
   * requirement: a run whose folder was deleted is still resumable that way.
   */
  async inspect(runId: string, options: InspectOptions = {}): Promise<RunInspection | null> {
    const run = await this.store.readRun(runId);
    if (!run) {
      return null;
    }
    const owner = await this.store.readOwner(runId);
    const stale = run.status === 'running' && !(owner !== null && ownerIsLive(owner));
    const graph = await this.store.readFlow(runId);
    const progress = await this.savedProgress(run, graph);
    const workspace = fs.existsSync(this.config.workspaceFor(await this.workspaceOwner(run)));

    const reason =
      graph === null
        ? `Run ${runId} has no saved copy of its flow, so there is nothing to resume. Start a new run with the flow you have.`
        : progress === null
          ? `Run ${runId} has no record of how far it got, so there is nothing to resume.`
          : !workspace && options.freshWorkspace !== true
            ? `The workspace of run ${runId} was deleted, so its files cannot be handed to a new attempt. ` +
              'Pass --fresh-workspace (freshWorkspace in resume_run) to start the new attempt with an empty folder instead.'
            : undefined;

    return {
      run,
      resumable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      stale,
      ...(graph !== null && progress !== null ? { progress: summaryOf(graph, progress) } : {}),
    };
  }

  /**
   * What a resume of this run would do, before any token is spent. Throws a
   * `ResumeError` when the run cannot be picked up, when another process holds
   * it, or when there is nothing left to run.
   */
  async preview(runId: string, options: ResumeOptions = {}): Promise<ResumePreview> {
    const inspection = await this.inspect(runId, { freshWorkspace: options.freshWorkspace });
    if (!inspection) {
      throw new ResumeError(`No run with id "${runId}". Only a saved run can be resumed.`);
    }
    if (!inspection.resumable) {
      throw new ResumeError(inspection.reason ?? `Run ${runId} cannot be resumed.`);
    }

    const owner = await this.store.readOwner(runId);
    if (owner && ownerIsLive(owner) && !options.force) {
      throw new ResumeError(
        `Run ${runId} is still being worked on by ${describeOwner(owner)}. ` +
          'Stop that attempt first — cancel that run id, or Ctrl-C where it is running — ' +
          'or pass --force to continue anyway, which may spend twice.',
      );
    }

    const graph = (await this.store.readFlow(runId)) as Graph;
    const progress = (await this.savedProgress(inspection.run, graph)) as RunProgress;
    const plan = planResume(graph, progress, { from: options.from, only: options.only });
    if (plan.rerun.length === 0) {
      throw new ResumeError(
        `Run ${runId} has nothing left to run: every node finished. ` +
          'Name a node to run again — fromNodeId in the tool, --from in the CLI — and it runs with everything after it.',
        0,
      );
    }
    return { previous: inspection.run, graph, plan };
  }

  /** Starts the new attempt. The earlier run is claimed so two resumes cannot collide. */
  async resume(
    runId: string,
    options: ResumeOptions & { source: RunSource; onEvent?: RunEventListener; signal?: AbortSignal },
  ): Promise<StartedRun> {
    const preview = await this.preview(runId, options);
    await preflightGraph(preview.graph, this.config, this.email);
    await this.store.ensureLayout();

    const claim = newOwner('resume');
    await this.claim(runId, claim, options.force === true);

    const previous = preview.previous;
    const run = this.store.createRun(preview.graph, previous.input, options.source);
    run.resumedFrom = previous.id;
    const scope = {
      ...(options.from ? { fromNodeId: options.from } : {}),
      ...(options.only ? { onlyNodeId: options.only } : {}),
      ...(options.freshWorkspace ? { freshWorkspace: true } : {}),
    };
    if (Object.keys(scope).length > 0) {
      run.resume = scope;
    }
    if (preview.plan.stopAfter !== undefined) {
      run.stoppedAfterNodeId = preview.plan.stopAfter;
    }
    // The folder to keep working in: the chain's first attempt, unless a resume started a fresh one.
    const workspaceFrom = await this.workspaceOwner(previous);
    const stopped = stoppedJobs(previous.jobs ?? []);
    if (stopped.length > 0) {
      run.jobs = stopped;
      // A job belongs to the node that started it, so the nodes after it are told how it stands.
      for (const job of stopped) {
        const held = preview.plan.seed.state.jobs[job.nodeId] ?? [];
        preview.plan.seed.state.jobs[job.nodeId] = [...new Set([...held, job.id])];
      }
    }

    let claimHeld = true;
    const release = async (): Promise<void> => {
      if (!claimHeld) {
        return;
      }
      claimHeld = false;
      // Only while the note is still this resume's. On the --force path the process we
      // overrode keeps writing its own note, and deleting that would make the run look
      // stale to a third process — the double spend the note exists to prevent.
      const current = await this.store.readOwner(previous.id).catch(() => null);
      if (current?.pid === claim.pid && current.kind === claim.kind && current.runId === run.id) {
        await this.store.clearOwner(previous.id).catch(() => undefined);
      }
    };

    try {
      await this.store.writeOwner(previous.id, { ...claim, runId: run.id });
      await this.store.writeRun(run);
    } catch (error) {
      await release();
      throw error;
    }

    const done = this.executor
      .execute(preview.graph, run, previous.input, {
        save: true,
        onEvent: options.onEvent,
        signal: options.signal,
        ...(options.freshWorkspace ? {} : { reuseWorkspaceFrom: workspaceFrom }),
        resume: preview.plan.seed,
        ...(preview.plan.stopAfter !== undefined ? { stopAfter: [preview.plan.stopAfter] } : {}),
        ...(stopped.length > 0 ? { restoredJobs: stopped } : {}),
      })
      .then(() => run)
      .finally(release);

    return { run, done };
  }

  /**
   * The run whose folder holds the workspace a resume continues in. A chain of
   * resumes all share the first attempt's files, until one asks for a fresh
   * folder, which then becomes the chain's workspace in its turn.
   */
  private async workspaceOwner(run: Run): Promise<string> {
    let current = run;
    const seen = new Set<string>([run.id]);
    while (current.resumedFrom !== undefined && current.resume?.freshWorkspace !== true) {
      const previous = await this.store.readRun(current.resumedFrom);
      if (!previous || seen.has(previous.id)) {
        break;
      }
      seen.add(previous.id);
      current = previous;
    }
    return current.id;
  }

  /** Takes the earlier run, failing rather than replacing another process's claim. */
  private async claim(runId: string, claim: ReturnType<typeof newOwner>, force: boolean): Promise<void> {
    const existing = await this.store.readOwner(runId);
    if (existing && ownerIsLive(existing)) {
      if (!force) {
        throw new ResumeError(`Run ${runId} is still being worked on by ${describeOwner(existing)}.`);
      }
      await this.store.clearOwner(runId);
    } else if (existing) {
      await this.store.clearOwner(runId);
    }
    try {
      await this.store.writeOwner(runId, claim, { exclusive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new ResumeError(`Another process started resuming run ${runId} at the same moment. Nothing was run.`);
      }
      throw error;
    }
  }

  /** The saved to-do list, rebuilt from the event log when the file is missing. */
  private async savedProgress(run: Run, graph: Graph | null): Promise<RunProgress | null> {
    const saved = await this.store.readProgress(run.id);
    if (saved) {
      return saved;
    }
    if (!graph) {
      return null;
    }
    const events = await this.store.readEvents(run.id);
    return events.length === 0 ? null : progressFromEvents(graph, run, events);
  }

}

/** Jobs an interrupted attempt left running, reported stopped rather than reattached. */
function stoppedJobs(jobs: readonly RunJob[]): RunJob[] {
  const endedAt = new Date().toISOString();
  return jobs
    .filter((job) => job.status === 'running')
    .map((job) => ({ ...job, status: 'stopped' as const, endedAt, reason: 'the run that started it stopped' }));
}
