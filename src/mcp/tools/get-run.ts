import { z } from 'zod';
import type { McpContext } from '../context';
import type { ToolDefinition } from './types';

const inputSchema = z.object({
  runId: z.string().min(1),
});

export const getRunTool: ToolDefinition<z.infer<typeof inputSchema>> = {
  name: 'get_run',
  description:
    'Get a run by id: status, outputs, personOutput (the person-facing deliverable), usage, cost, background jobs and any error. ' +
    'Also says whether the run can be resumed ("resumable", with "resumableReason" when not), which run it continued ("resumedFrom"), ' +
    'and where it stopped: "progress.lastNodeId" with the nodes settled and still pending.',
  inputSchema,
  annotations: { readOnlyHint: true },
  async handle(input, context: McpContext) {
    const run = await context.runManager.get(input.runId);
    if (!run) {
      return context.results.error(`No run with id "${input.runId}".`);
    }
    const inspection = await context.resumes.inspect(run.id);
    return context.results.json({
      ...run,
      resumable: inspection?.resumable ?? false,
      ...(inspection?.reason !== undefined ? { resumableReason: inspection.reason } : {}),
      ...(inspection?.stale ? { stale: true } : {}),
      ...(inspection?.progress !== undefined ? { progress: inspection.progress } : {}),
    });
  },
};
