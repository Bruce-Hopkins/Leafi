import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeConfig } from '../config/runtime-config';
import { childPath } from '../domain/paths';
import type { Graph, Run, RunEvent, RunSource } from '../domain/types';
import type { RunOwner } from './run-owner';
import type { RunProgress } from './run-progress';

/** The text one node was given on one pass, as it was saved. */
export interface SavedNodeInput {
  pass: number;
  text: string;
}

/** Run records hold inputs, outputs, tool calls and email excerpts: owner-only. */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Run artifacts under the configured data directory. A run is never loaded from
 * outside this directory, and no process marks another process's run as failed:
 * two CLI invocations may legitimately be running at the same time.
 */
export class RunStore {
  constructor(private readonly config: RuntimeConfig) {}

  async ensureLayout(): Promise<void> {
    for (const dir of [this.config.dataDir, this.config.runsDir, this.config.workspacesDir]) {
      await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
      // `mode` only applies to directories mkdir creates; tighten ones from older releases too.
      // A directory owned by someone else cannot be changed, and is left as it is.
      await fs.chmod(dir, PRIVATE_DIR_MODE).catch(() => undefined);
    }
  }

  createRun(graph: Graph, input: string, source: RunSource): Run {
    return {
      id: randomUUID(),
      graphId: graph.id,
      graphName: graph.name,
      input,
      source,
      status: 'running',
      outputs: {},
      startedAt: new Date().toISOString(),
    };
  }

  async createRunWorkspace(runId: string): Promise<string> {
    const workspace = this.requireContained(this.config.workspacesDir, runId);
    await fs.mkdir(workspace, { recursive: true, mode: PRIVATE_DIR_MODE });
    return workspace;
  }

  async writeRun(run: Run): Promise<void> {
    await this.writeJson(this.runFile(run.id), run);
  }

  /**
   * The flow exactly as it ran, written when the run starts. Editing your own
   * flow later cannot change what a resume runs.
   */
  async writeFlow(runId: string, graph: Graph): Promise<void> {
    await this.writeJson(path.join(this.runDir(runId), 'flow.json'), graph);
  }

  async readFlow(runId: string): Promise<Graph | null> {
    const stored = await this.readJson<Graph>(path.join(this.runDir(runId), 'flow.json'));
    return stored && Array.isArray(stored.nodes) && Array.isArray(stored.edges) ? stored : null;
  }

  /** The run's to-do list, rewritten safely after every change. */
  async writeProgress(progress: RunProgress): Promise<void> {
    await this.writeJson(path.join(this.runDir(progress.runId), 'progress.json'), progress);
  }

  async readProgress(runId: string): Promise<RunProgress | null> {
    return this.readJson<RunProgress>(path.join(this.runDir(runId), 'progress.json'));
  }

  /** The exact text a node was given, saved when it starts so a resume can give it the same. */
  async writeNodeInput(runId: string, nodeId: string, pass: number, text: string): Promise<void> {
    const file = this.nodeInputFile(runId, nodeId);
    await this.writeJson(file, { nodeId, pass, savedAt: new Date().toISOString(), text });
  }

  /** Every saved node input of a run, keyed by node id: what a resume hands back. */
  async readNodeInputs(runId: string): Promise<Record<string, SavedNodeInput>> {
    const dir = path.join(this.runDir(runId), 'inputs');
    const inputs: Record<string, SavedNodeInput> = {};
    for (const entry of await this.readdir(dir)) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      const saved = await this.readJson<{ nodeId?: unknown; pass?: unknown; text?: unknown }>(path.join(dir, entry));
      if (typeof saved?.text !== 'string' || typeof saved.nodeId !== 'string') {
        continue;
      }
      inputs[saved.nodeId] = { pass: typeof saved.pass === 'number' ? saved.pass : 1, text: saved.text };
    }
    return inputs;
  }

  private nodeInputFile(runId: string, nodeId: string): string {
    const file = childPath(path.join(this.runDir(runId), 'inputs'), `${nodeId}.json`);
    if (!file) {
      throw new Error(`Invalid node id "${nodeId}".`);
    }
    return file;
  }

  async readOwner(runId: string): Promise<RunOwner | null> {
    const owner = await this.readJson<RunOwner>(path.join(this.runDir(runId), 'owner.json'));
    return owner && typeof owner.pid === 'number' ? owner : null;
  }

  /**
   * Records who is working on a run. `exclusive` is how a resume claims an
   * earlier run: the write fails rather than replacing another claim.
   */
  async writeOwner(runId: string, owner: RunOwner, options: { exclusive?: boolean } = {}): Promise<void> {
    const file = path.join(this.runDir(runId), 'owner.json');
    const text = `${JSON.stringify(owner, null, 2)}\n`;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    if (!options.exclusive) {
      await this.writeJson(file, owner);
      return;
    }
    await fs.writeFile(file, text, { encoding: 'utf8', mode: PRIVATE_FILE_MODE, flag: 'wx' });
  }

  async clearOwner(runId: string): Promise<void> {
    await fs.rm(path.join(this.runDir(runId), 'owner.json'), { force: true });
  }

  async readRun(id: string): Promise<Run | null> {
    const dir = childPath(this.config.runsDir, id);
    return dir ? this.readJson<Run>(path.join(dir, 'meta.json')) : null;
  }

  async requireRun(id: string): Promise<Run> {
    const run = await this.readRun(id);
    if (!run) {
      throw new Error(`No run with id "${id}".`);
    }
    return run;
  }

  async listRuns(): Promise<Run[]> {
    const entries = await this.readdir(this.config.runsDir);
    const runs: Run[] = [];
    for (const entry of entries) {
      const run = await this.readRun(entry);
      if (run) {
        runs.push(run);
      }
    }
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async readEvents(runId: string): Promise<RunEvent[]> {
    const dir = childPath(this.config.runsDir, runId);
    const raw = dir ? await this.readText(path.join(dir, 'events.jsonl')) : null;
    if (!raw) {
      return [];
    }
    return raw
      .split('\n')
      .flatMap((line) => (line.trim() ? [parseEvent(line)] : []))
      .filter((event): event is RunEvent => event !== null)
      .sort((a, b) => a.seq - b.seq);
  }

  eventsFile(runId: string): string {
    return path.join(this.requireContained(this.config.runsDir, runId), 'events.jsonl');
  }

  private runFile(id: string): string {
    return path.join(this.runDir(id), 'meta.json');
  }

  private runDir(id: string): string {
    return this.requireContained(this.config.runsDir, id);
  }

  /** A run id names a directory below `root`; anything that resolves elsewhere is not a run. */
  private requireContained(root: string, id: string): string {
    const resolved = childPath(root, id);
    if (!resolved) {
      throw new Error(`Invalid run id "${id}".`);
    }
    return resolved;
  }

  private async readdir(dir: string): Promise<string[]> {
    try {
      return await fs.readdir(dir);
    } catch {
      return [];
    }
  }

  private async readText(file: string): Promise<string | null> {
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }
  }

  private async readJson<T>(file: string): Promise<T | null> {
    const raw = await this.readText(file);
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    await fs.rename(temporary, file);
  }
}

function parseEvent(line: string): RunEvent | null {
  try {
    return JSON.parse(line) as RunEvent;
  } catch {
    return null;
  }
}
