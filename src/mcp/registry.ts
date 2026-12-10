import { cancelRunTool } from './tools/cancel-run';
import { getExampleFlowTool } from './tools/get-example-flow';
import { getFlowTool } from './tools/get-flow';
import { getFlowSchemaTool } from './tools/get-flow-schema';
import { getRunEventsTool } from './tools/get-run-events';
import { getRunTool } from './tools/get-run';
import { listFlowsTool } from './tools/list-flows';
import { listProvidersTool } from './tools/list-providers';
import { listRunsTool } from './tools/list-runs';
import { renderFlowTool } from './tools/render-flow';
import { resumeRunTool } from './tools/resume-run';
import { startRunTool } from './tools/start-run';
import { validateFlowTool } from './tools/validate-flow';
import { waitRunTool } from './tools/wait-run';

/** The one list. Adding a tool is one file and one line here. */
export const TOOLS = [
  getFlowSchemaTool,
  getExampleFlowTool,
  validateFlowTool,
  renderFlowTool,
  listProvidersTool,
  startRunTool,
  resumeRunTool,
  listFlowsTool,
  getFlowTool,
  getRunTool,
  waitRunTool,
  getRunEventsTool,
  cancelRunTool,
  listRunsTool,
] as const;
