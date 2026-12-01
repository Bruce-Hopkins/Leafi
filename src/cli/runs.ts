import type { Run } from '../domain/types';
import {
  assertFlags,
  EXIT,
  GLOBAL_FLAGS,
  UsageError,
  type ExitCode,
  type ParsedArgs,
} from './args';
import type { CommandContext } from './context';

export async function runRuns(parsed: ParsedArgs, context: CommandContext): Promise<ExitCode> {
  assertFlags(parsed, [...GLOBAL_FLAGS]);

  const [action, id, ...extra] = parsed.positionals;
  if (extra.length > 0) {
    throw new UsageError(`Unexpected argument "${extra[0]}".`);
  }

  if (action === undefined || action === 'list') {
    const runs = await context.runs.listRuns();
    const rows: Record<string, unknown>[] = [];
    for (const run of runs) {
      rows.push(await withStanding(run, context));
    }
    writeJson(rows);
    return EXIT.success;
  }

  if (action === 'show') {
    if (!id) {
      throw new UsageError('"leafi runs show" needs a run id.');
    }
    const run = await context.runs.getRun(id);
    if (!run) {
      throw new UsageError(`No run with id "${id}".`);
    }
    const events = await context.store.readEvents(id);
    writeJson({ ...(await withStanding(run, context)), events });
    return EXIT.success;
  }

  throw new UsageError(`Unknown runs action "${action}". Use "runs" or "runs show <id>".`);
}

/** A run plus whether it can be picked up, and where it stopped. */
async function withStanding(run: Run, context: CommandContext): Promise<Record<string, unknown>> {
  const inspection = await context.resumes.inspect(run.id);
  return {
    ...run,
    resumable: inspection?.resumable ?? false,
    ...(inspection?.reason !== undefined ? { resumableReason: inspection.reason } : {}),
    ...(inspection?.stale ? { stale: true } : {}),
    ...(inspection?.progress !== undefined ? { progress: inspection.progress } : {}),
  };
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
