import { z } from 'zod';
import type { McpContext } from '../context';
import type { ToolDefinition } from './types';

const inputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional(),
});

export const listRunsTool: ToolDefinition<z.infer<typeof inputSchema>> = {
  name: 'list_runs',
  description:
    'List recent runs, newest first. Each says whether it can be resumed ("resumable"), and a run left "running" by a process that stopped ' +
    'is marked "stale": it will never finish, and resume_run takes it over.',
  inputSchema,
  annotations: { readOnlyHint: true },
  async handle(input, context: McpContext) {
    const runs = await context.runManager.list(input.limit ?? 20);
    const rows = [];
    for (const run of runs) {
      const inspection = await context.resumes.inspect(run.id);
      rows.push({
        ...run,
        resumable: inspection?.resumable ?? false,
        ...(inspection?.reason !== undefined ? { resumableReason: inspection.reason } : {}),
        ...(inspection?.stale ? { stale: true } : {}),
      });
    }
    return context.results.json(rows);
  },
};
