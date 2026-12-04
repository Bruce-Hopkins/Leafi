import { findNode, outgoingEdges } from '../domain/graph-utils';
import type { Graph } from '../domain/types';
import type { ResumeSeed } from '../graph/graph-compiler';
import type { ProgressStatus, RunProgress } from './run-progress';

/** A resume that cannot be planned, with the exit code the CLI should use. */
export class ResumeError extends Error {
  constructor(
    message: string,
    readonly exitCode: 0 | 1 | 2 | 3 = 1,
  ) {
    super(message);
    this.name = 'ResumeError';
  }
}

export interface ResumeRequest {
  /** Re-run this node and everything after it. */
  from?: string;
  /** Re-run this node and nothing after it. */
  only?: string;
}

export interface ResumePlan {
  /** Where the scheduler starts. */
  seed: ResumeSeed;
  /** Nodes this attempt runs again, in graph order. */
  rerun: string[];
  /** A `--only` resume ends here, leaving the nodes after it undone. */
  stopAfter?: string;
  /** The node the earlier attempt reached last. */
  stoppedAt?: string;
}

/**
 * Decides what a resume runs. Nothing here touches the disk: the plan is a pure
 * function of the saved flow, the saved to-do list and what the person asked
 * for, which is what makes it testable.
 *
 * A node that is re-run is cleared together with everything reachable from it,
 * because their inputs would otherwise come from work that no longer stands.
 * Nodes that stay settled keep their outputs and their edge resolutions.
 */
export function planResume(graph: Graph, progress: RunProgress, request: ResumeRequest): ResumePlan {
  if (request.from !== undefined && request.only !== undefined) {
    throw new ResumeError('--from and --only cannot be combined.', 3);
  }

  const named = request.from ?? request.only;
  if (named !== undefined && !findNode(graph, named)) {
    throw new ResumeError(
      `The flow has no node "${named}". Its nodes are: ${graph.nodes.map((node) => node.id).join(', ')}.`,
      3,
    );
  }

  const reset = new Set<string>();
  if (request.only !== undefined) {
    reset.add(request.only);
  } else if (request.from !== undefined) {
    addWithDescendants(graph, reset, [request.from]);
  } else {
    const unfinished = graph.nodes
      .filter((node) => !isSettled(progress.nodes[node.id] ?? 'pending'))
      .map((node) => node.id);
    addWithDescendants(graph, reset, unfinished);
  }

  /**
   * A resume scoped to one node stops there, so the nodes after it are left
   * undone: what the earlier attempt produced there no longer stands on the new
   * output, and must not be reported as this run's work.
   */
  const undone = new Set<string>();
  if (request.only !== undefined) {
    addWithDescendants(graph, undone, outgoingEdges(graph, request.only).map((edge) => edge.target));
  }

  const seed: ResumeSeed = {
    state: structuredClone(progress.state),
    settled: {},
    edges: {},
    forceRun: named !== undefined ? [named] : [],
    nodes: {},
    ...(progress.lastNodeId !== undefined ? { lastNodeId: progress.lastNodeId } : {}),
  };
  seed.state.input = progress.state.input;

  for (const node of graph.nodes) {
    const status = progress.nodes[node.id] ?? 'pending';
    if (reset.has(node.id)) {
      seed.nodes[node.id] = 'pending';
      clearNode(seed, node.id);
      continue;
    }
    if (undone.has(node.id)) {
      seed.nodes[node.id] = 'pending';
      seed.settled[node.id] = 'held';
      clearNode(seed, node.id);
      continue;
    }
    seed.nodes[node.id] = status;
    seed.settled[node.id] = settledStatus(status);
  }

  for (const edge of graph.edges) {
    if (reset.has(edge.source) || undone.has(edge.source)) {
      // The source decides again, so its loop count starts over with it.
      delete seed.state.edgeCounts[edge.id];
      continue;
    }
    const resolved = progress.edges[edge.id];
    if (resolved) {
      seed.edges[edge.id] = resolved;
    }
  }

  return {
    seed,
    rerun: graph.nodes.filter((node) => reset.has(node.id)).map((node) => node.id),
    ...(request.only !== undefined ? { stopAfter: request.only } : {}),
    ...(progress.lastNodeId !== undefined ? { stoppedAt: progress.lastNodeId } : {}),
  };
}

/** A node that ran, or was skipped because no handoff reached it: its work is done. */
function isSettled(status: ProgressStatus): boolean {
  return status === 'done' || status === 'skipped';
}

/** How the scheduler treats a node the plan is not re-running. */
function settledStatus(status: ProgressStatus): 'done' | 'skipped' | 'held' {
  if (status === 'done') {
    return 'done';
  }
  return status === 'skipped' ? 'skipped' : 'held';
}

function clearNode(seed: ResumeSeed, nodeId: string): void {
  delete seed.state.outputs[nodeId];
  delete seed.state.branches[nodeId];
  delete seed.state.stoppedEarly[nodeId];
  delete seed.state.skipped[nodeId];
  delete seed.state.passes[nodeId];
}

/** Adds each start and every node reachable from it, following edges forward. */
function addWithDescendants(graph: Graph, into: Set<string>, starts: readonly string[]): void {
  const queue = [...starts];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || into.has(current)) {
      continue;
    }
    into.add(current);
    for (const edge of outgoingEdges(graph, current)) {
      queue.push(edge.target);
    }
  }
}
