import type { AppliedRunLimits, Graph, RunLimits } from './types';

/** The settings a run falls back on: MAX_RUN_TOKENS and MAX_RUN_COST_USD. */
export interface LimitDefaults {
  maxRunTokens: number;
  maxRunCostUsd: number;
}

/**
 * The limits a run runs under. The run's own options win, then the flow's
 * `limits`, then the settings, separately for tokens and for dollars, so a flow
 * may set one and leave the other to the settings.
 */
export function resolveRunLimits(defaults: LimitDefaults, graph: Graph, run?: RunLimits): AppliedRunLimits {
  const tokens = pick(run?.maxTokens, graph.limits?.maxTokens, defaults.maxRunTokens);
  const cost = pick(run?.maxCostUsd, graph.limits?.maxCostUsd, defaults.maxRunCostUsd);
  return {
    maxTokens: tokens.value,
    maxCostUsd: cost.value,
    source: { maxTokens: tokens.source, maxCostUsd: cost.source },
  };
}

function pick(
  run: number | undefined,
  flow: number | undefined,
  setting: number,
): { value: number; source: AppliedRunLimits['source']['maxTokens'] } {
  if (run !== undefined) {
    return { value: run, source: 'run' };
  }
  if (flow !== undefined) {
    return { value: flow, source: 'flow' };
  }
  return { value: setting, source: 'settings' };
}

/** How the limit that stopped a run can be raised, by where it came from. */
export function raiseHint(limit: 'maxTokens' | 'maxCostUsd', source: AppliedRunLimits['source']['maxTokens']): string {
  const setting = limit === 'maxTokens' ? 'MAX_RUN_TOKENS' : 'MAX_RUN_COST_USD';
  const flag = limit === 'maxTokens' ? '--max-tokens' : '--max-cost';
  switch (source) {
    case 'run':
      return `It was set for this run (${flag}, or ${limit} on start_run); pass a higher one.`;
    case 'flow':
      return `It was set by the flow's limits.${limit}; raise it there, or pass ${flag} (${limit} on start_run) for one run.`;
    default:
      return `It is the ${setting} setting; set limits.${limit} in the flow, or pass ${flag} (${limit} on start_run) for one run.`;
  }
}
