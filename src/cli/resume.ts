import { validateFlow } from '../app/flow-validation';
import { renderFlow } from '../app/flow-renderer';
import { PreflightError } from '../app/preflight';
import type { Graph } from '../domain/types';
import { ResumeError, type ResumePlan } from '../runtime/resume-plan';
import {
  assertFlags,
  EXIT,
  GLOBAL_FLAGS,
  readBooleanFlag,
  readOptionalFlag,
  UsageError,
  type ExitCode,
  type ParsedArgs,
} from './args';
import type { CommandContext } from './context';
import { emitEvent, emitResult, readEventMode, shouldDrawDiagram } from './run';

/** Continues a saved run where it stopped, as a new run that points back at it. */
export async function runResume(parsed: ParsedArgs, context: CommandContext): Promise<ExitCode> {
  assertFlags(parsed, [
    'from',
    'only',
    'fresh-workspace',
    'force',
    'json',
    'events',
    'diagram',
    'no-diagram',
    ...GLOBAL_FLAGS,
  ]);

  const [runId, ...extra] = parsed.positionals;
  if (!runId) {
    throw new UsageError('"leafi resume" needs a run id.');
  }
  if (extra.length > 0) {
    throw new UsageError(`Unexpected argument "${extra[0]}".`);
  }

  const options = {
    from: readOptionalFlag(parsed, 'from'),
    only: readOptionalFlag(parsed, 'only'),
    freshWorkspace: readBooleanFlag(parsed, 'fresh-workspace'),
    force: readBooleanFlag(parsed, 'force'),
  };
  const machineReadable = readBooleanFlag(parsed, 'json') || !process.stdout.isTTY;
  const eventMode = readEventMode(parsed);

  let preview;
  try {
    preview = await context.resumes.preview(runId, options);
  } catch (error) {
    if (error instanceof ResumeError) {
      process.stderr.write(`${error.message}\n`);
      return error.exitCode === 0 ? EXIT.success : error.exitCode === 3 ? EXIT.usage : EXIT.runFailed;
    }
    throw error;
  }

  const { graph, plan, previous } = preview;
  const validation = validateFlow(graph, context.config);
  if (!validation.ok) {
    process.stderr.write(`${JSON.stringify({ ok: false, issues: validation.issues })}\n`);
    return EXIT.invalidInput;
  }
  for (const warning of validation.warnings.filter((entry) => entry.code === 'parallel-limit-one')) {
    process.stderr.write(`Warning: ${warning.message} ${warning.hint}\n`);
  }

  if (shouldDrawDiagram(parsed, eventMode)) {
    process.stderr.write(`${renderFlow(graph, 'ascii')}\n\n`);
  }
  announce(previous.id, graph, plan, validation.minimum?.totalTokens);

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
  try {
    const started = await context.resumes.resume(runId, {
      ...options,
      source: 'cli',
      signal: controller.signal,
      onEvent: (event) => emitEvent(event, eventMode, labels),
    });

    const finished = await started.done;
    emitResult(finished, machineReadable, validation.minimum);
    return finished.status === 'completed' ? EXIT.success : EXIT.runFailed;
  } catch (error) {
    if (error instanceof PreflightError) {
      process.stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    if (error instanceof ResumeError) {
      process.stderr.write(`${error.message}\n`);
      return error.exitCode === 0 ? EXIT.success : error.exitCode === 3 ? EXIT.usage : EXIT.runFailed;
    }
    throw error;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

/** What will run, and the one-pass lower bound, before any token is spent. */
function announce(previousRunId: string, graph: Graph, plan: ResumePlan, minimumTokens: number | undefined): void {
  const labelOf = (id: string): string => graph.nodes.find((node) => node.id === id)?.label ?? id;
  const rerun = graph.nodes.filter((node) => plan.rerun.includes(node.id));
  const kept = graph.nodes.filter((node) => !plan.rerun.includes(node.id));
  const scope =
    plan.stopAfter !== undefined
      ? `only "${labelOf(plan.stopAfter)}", then stop`
      : plan.stoppedAt !== undefined
        ? `continuing run ${previousRunId}, which stopped at "${labelOf(plan.stoppedAt)}"`
        : `continuing run ${previousRunId}`;
  const lines = [
    `Resuming: ${scope}.`,
    `Runs again: ${rerun.map((node) => `${node.label} (${node.model})`).join(', ')}.`,
    `Kept as it is: ${kept.map((node) => node.label).join(', ') || 'nothing'}.`,
  ];
  if (minimumTokens !== undefined) {
    lines.push(
      `Minimum ${minimumTokens} tokens for one pass of each node: a lower bound, not a forecast. ` +
        'Only the nodes listed above cost anything.',
    );
  }
  process.stderr.write(`${lines.join('\n')}\n\n`);
}
