import { z } from 'zod';
import { lintParallelLimit } from '../../domain/flow-lint';
import type { McpContext } from '../context';
import { requestPermissions } from '../permission-request';
import type { ToolCall, ToolDefinition } from './types';

const inputSchema = z.object({
  runId: z.string().min(1).describe('The run to continue. It must be a saved run.'),
  fromNodeId: z
    .string()
    .min(1)
    .optional()
    .describe('Run this node and everything after it again. Absent: continue from the first unfinished node.'),
  onlyNodeId: z
    .string()
    .min(1)
    .optional()
    .describe('Run this node again and stop. The nodes after it do not run, so there may be no personOutput.'),
  freshWorkspace: z
    .boolean()
    .optional()
    .describe('Start the new attempt with an empty workspace instead of the earlier one.'),
});

export const resumeRunTool: ToolDefinition<z.infer<typeof inputSchema>> = {
  name: 'resume_run',
  description:
    'Continue a saved run where it stopped, as a new run that points back at the old one ("resumedFrom"). ' +
    'Only the nodes that did not finish run again and cost money; finished work is kept, including what earlier nodes downloaded or wrote. ' +
    'The flow comes from the copy saved with the run, so there is no flow argument. ' +
    'The result is what start_run returns plus resumedFrom: follow "delivery" the same way. ' +
    'Offer this after a run fails or is cancelled, and only once the person agrees: say which node stopped, what going on would re-run and cost. ' +
    'It refuses while another process is still running the run (cancel it with cancel_run first).',
  inputSchema,
  async handle(input, context: McpContext, call: ToolCall) {
    const inspection = await context.resumes.inspect(input.runId);
    if (!inspection) {
      return context.results.error(`No run with id "${input.runId}". Only a saved run can be resumed.`);
    }
    if (!inspection.resumable) {
      return context.results.error(inspection.reason ?? `Run ${input.runId} cannot be resumed.`);
    }
    if (input.fromNodeId !== undefined && input.onlyNodeId !== undefined) {
      return context.results.error('fromNodeId and onlyNodeId cannot be combined.');
    }

    const preview = await context.resumes.preview(input.runId, {
      from: input.fromNodeId,
      only: input.onlyNodeId,
      freshWorkspace: input.freshWorkspace,
    });
    // A grant from the earlier attempt is not inherited: the person is asked again.
    const granted = await requestPermissions(preview.graph, context, call.ask);
    const run = await context.runManager.resume(
      input.runId,
      { from: input.fromNodeId, only: input.onlyNodeId, freshWorkspace: input.freshWorkspace },
      granted,
    );
    const warnings = lintParallelLimit(preview.graph, context.config.maxParallelNodes).map(
      ({ message, hint }) => `${message} ${hint}`,
    );
    return context.results.json({
      ...run,
      resumedFrom: run.resumedFrom,
      delivery: call.pluginDelivery ? 'plugin' : 'wait',
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  },
};
