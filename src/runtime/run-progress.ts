import type { Graph, Run, RunEvent } from '../domain/types';
import { emptyRunState, type RunState } from '../graph/run-state';

/** How far one node got, as the run's own to-do list records it. */
export type ProgressStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

/**
 * The run's to-do list, written after every change so a later attempt knows
 * where to start. `state` is the scheduler's own state — outputs, branch
 * choices, loop counts, passes — and `edges` is how it resolved each unlimited
 * edge. Together they are enough to continue without re-running settled work.
 */
export interface RunProgress {
  runId: string;
  updatedAt: string;
  state: RunState;
  nodes: Record<string, ProgressStatus>;
  edges: Record<string, 'taken' | 'dead'>;
  /** The node the run reached last, for "where it stopped". */
  lastNodeId?: string;
}

/** What the scheduler hands over after each change, before it is written. */
export interface ProgressSnapshot {
  state: RunState;
  nodes: Record<string, ProgressStatus>;
  edges: Record<string, 'taken' | 'dead'>;
  lastNodeId?: string;
}

export function newProgress(runId: string, graph: Graph, input: string): RunProgress {
  const nodes: Record<string, ProgressStatus> = {};
  for (const node of graph.nodes) {
    nodes[node.id] = 'pending';
  }
  return { runId, updatedAt: new Date().toISOString(), state: emptyRunState(input), nodes, edges: {} };
}

export function toProgress(runId: string, snapshot: ProgressSnapshot): RunProgress {
  return {
    runId,
    updatedAt: new Date().toISOString(),
    state: snapshot.state,
    nodes: snapshot.nodes,
    edges: snapshot.edges,
    ...(snapshot.lastNodeId !== undefined ? { lastNodeId: snapshot.lastNodeId } : {}),
  };
}

/**
 * Rebuilds the to-do list from a run's event log. A process that was killed
 * between two writes still leaves a log, so this is the fallback when
 * `progress.json` is missing or unreadable.
 */
export function progressFromEvents(graph: Graph, run: Run, events: readonly RunEvent[]): RunProgress {
  const progress = newProgress(run.id, graph, run.input);
  const taken = new Set<string>();

  for (const event of events) {
    const nodeId = event.nodeId;
    switch (event.type) {
      case 'node_started': {
        if (!nodeId) {
          break;
        }
        progress.nodes[nodeId] = 'running';
        progress.lastNodeId = nodeId;
        const pass = event.payload.pass;
        if (typeof pass === 'number') {
          progress.state.passes[nodeId] = pass;
        }
        break;
      }
      case 'node_completed': {
        if (!nodeId) {
          break;
        }
        progress.nodes[nodeId] = 'done';
        progress.lastNodeId = nodeId;
        const output = event.payload.output;
        if (typeof output === 'string') {
          progress.state.outputs[nodeId] = output;
        }
        const next = event.payload.next;
        if (typeof next === 'string' && next.length > 0) {
          progress.state.branches[nodeId] = next;
        }
        if (event.payload.stoppedEarly) {
          progress.state.stoppedEarly[nodeId] = true;
        }
        const jobs = event.payload.jobs;
        if (Array.isArray(jobs) && jobs.length > 0) {
          progress.state.jobs[nodeId] = jobs.map(String);
        }
        break;
      }
      case 'node_skipped': {
        if (nodeId) {
          progress.nodes[nodeId] = 'skipped';
          progress.state.skipped[nodeId] = true;
        }
        break;
      }
      case 'node_failed': {
        if (nodeId) {
          progress.nodes[nodeId] = 'failed';
          progress.lastNodeId = nodeId;
        }
        break;
      }
      case 'edge_taken': {
        const sourceId = String(event.payload.sourceId ?? '');
        const targetId = String(event.payload.targetId ?? '');
        const branch = typeof event.payload.branch === 'string' ? event.payload.branch : undefined;
        const edge = graph.edges.find(
          (candidate) =>
            candidate.source === sourceId &&
            candidate.target === targetId &&
            (branch === undefined || candidate.branch === branch),
        );
        if (!edge) {
          break;
        }
        if (typeof event.payload.count === 'number') {
          progress.state.edgeCounts[edge.id] = event.payload.count;
        } else {
          taken.add(edge.id);
        }
        break;
      }
      default:
        break;
    }
  }

  // A node that finished resolved every outgoing edge it holds; the log only names the ones taken.
  for (const node of graph.nodes) {
    if (progress.nodes[node.id] !== 'done') {
      continue;
    }
    for (const edge of graph.edges) {
      if (edge.source !== node.id || edge.maxTraversals !== undefined) {
        continue;
      }
      progress.edges[edge.id] = taken.has(edge.id) ? 'taken' : 'dead';
    }
  }

  return progress;
}

/** Where a run stopped, in the terms a person reads: the last node, and what is settled or still to do. */
export interface RunProgressSummary {
  lastNodeId?: string;
  settled: string[];
  pending: string[];
}

export function summaryOf(graph: Graph, progress: RunProgress): RunProgressSummary {
  const settled: string[] = [];
  const pending: string[] = [];
  for (const node of graph.nodes) {
    const status = progress.nodes[node.id] ?? 'pending';
    if (status === 'done' || status === 'skipped') {
      settled.push(node.id);
    } else {
      pending.push(node.id);
    }
  }
  const lastNodeId =
    progress.lastNodeId ??
    [...graph.nodes].reverse().find((node) => (progress.nodes[node.id] ?? 'pending') !== 'pending')?.id;
  return { ...(lastNodeId !== undefined ? { lastNodeId } : {}), settled, pending };
}
