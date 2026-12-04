import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FlowService } from '../src/app/flow-service';
import { ResumeService } from '../src/app/resume-service';
import { RunService } from '../src/app/run-service';
import { RuntimeConfig } from '../src/config/runtime-config';
import type { AgentNode, Graph, Run } from '../src/domain/types';
import { EmailService } from '../src/email/email-service';
import type { ModelFactory } from '../src/providers/model-factory';
import { ResumeError } from '../src/runtime/resume-plan';
import { RunExecutor } from '../src/runtime/run-executor';
import { newProgress } from '../src/runtime/run-progress';
import { RunStore } from '../src/runtime/run-store';

const tempDirs: string[] = [];
const API_KEY = 'sk-test-not-used';
const previousKey = process.env.OPENAI_API_KEY;

process.env.OPENAI_API_KEY = API_KEY;

test.after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (previousKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = previousKey;
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A run and its resume path, wired to a fake model so no provider is needed. */
interface Harness {
  config: RuntimeConfig;
  store: RunStore;
  runs: RunService;
  resumes: ResumeService;
  calls: { nodeId: string; input: string }[];
}

/** What the fake agent answers on its nth call to that node, within one model factory. */
type Responder = (node: AgentNode, attempt: number) => { output?: string; next?: string };

function harness(respond?: Responder): Harness {
  const config = new RuntimeConfig({ dataDir: makeTempDir('leafi-resume-') });
  const store = new RunStore(config);
  const email = new EmailService(config);
  const calls: { nodeId: string; input: string }[] = [];
  const attempts = new Map<string, number>();
  const models = {
    create: (node: AgentNode) => ({
      bindTools: () => ({
        invoke: async (messages: { content: unknown }[]) => {
          calls.push({ nodeId: node.id, input: messages.map((message) => String(message.content)).join('\n') });
          const attempt = (attempts.get(node.id) ?? 0) + 1;
          attempts.set(node.id, attempt);
          const answer = respond?.(node, attempt) ?? {};
          return {
            content: '',
            tool_calls: [
              {
                name: 'complete_task',
                args: { output: answer.output ?? `${node.id} says done`, ...(answer.next ? { next: answer.next } : {}) },
                id: `call-${node.id}`,
              },
            ],
            usage_metadata: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          };
        },
      }),
    }),
  } as unknown as ModelFactory;
  const executor = new RunExecutor(config, store, models, email);
  return {
    config,
    store,
    runs: new RunService(config, store, executor, email),
    resumes: new ResumeService(config, store, executor, email),
    calls,
  };
}

/** a → b → c, where c is the node a person reads. */
function threeNodes(): Graph {
  return new FlowService().loadPayload({
    name: 'three',
    nodes: [
      { id: 'a', label: 'Search', provider: 'openai', model: 'gpt-4o-mini', prompt: 'search' },
      { id: 'b', label: 'Summarise', provider: 'openai', model: 'gpt-4o-mini', prompt: 'summarise' },
      { id: 'c', label: 'Brief', provider: 'openai', model: 'gpt-4o-mini', prompt: 'brief', audience: 'person' },
    ],
    edges: [
      { id: 'e-ab', source: 'a', target: 'b' },
      { id: 'e-bc', source: 'b', target: 'c' },
    ],
  });
}

function ranFor(calls: { nodeId: string }[], nodeId: string): number {
  return calls.filter((call) => call.nodeId === nodeId).length;
}

test('the to-do list round-trips through progress.json exactly', async () => {
  const { store } = harness();
  const graph = threeNodes();
  const progress = newProgress('run-1', graph, 'the input');
  progress.nodes.a = 'done';
  progress.state.outputs.a = 'a says done';
  progress.state.passes.a = 1;
  progress.edges['e-ab'] = 'taken';
  progress.lastNodeId = 'a';

  await store.writeProgress(progress);

  assert.deepEqual(await store.readProgress('run-1'), progress);
});

test('an interrupted run continues with the finished node untouched', async () => {
  const { runs, resumes, calls } = harness();
  const graph = threeNodes();
  const controller = new AbortController();

  const started = await runs.start(graph, 'input', {
    save: true,
    source: 'cli',
    signal: controller.signal,
    onEvent: (event) => {
      if (event.type === 'node_completed' && event.nodeId === 'a') {
        controller.abort();
      }
    },
  });
  const interrupted = await started.done;

  assert.equal(interrupted.status, 'cancelled');
  assert.equal(interrupted.outputs.a, 'a says done');
  assert.equal(ranFor(calls, 'a'), 1);

  const resumed = await resumes.resume(interrupted.id, { source: 'cli' });
  const finished = await resumed.done;

  assert.equal(finished.status, 'completed');
  assert.equal(finished.resumedFrom, interrupted.id);
  assert.equal(finished.resume, undefined, 'a resume with no scope records no scope');
  assert.equal(ranFor(calls, 'a'), 1, 'the finished node must not run again');
  assert.equal(ranFor(calls, 'b'), 1);
  assert.equal(ranFor(calls, 'c'), 1);
  // The node after the interrupted one receives its handoff, not the old one.
  const briefInput = calls.find((call) => call.nodeId === 'c')?.input ?? '';
  assert.match(briefInput, /b says done/);
  assert.deepEqual(finished.personOutput, { nodeId: 'c', output: 'c says done' });
});

test('--from runs that node and everything after it, and leaves the old run alone', async () => {
  const { store, runs, resumes, calls } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;
  const before = await store.readRun(first.id);

  const resumed = await resumes.resume(first.id, { from: 'b', source: 'cli' });
  const second = await resumed.done;

  assert.equal(second.status, 'completed');
  assert.deepEqual(second.resume, { fromNodeId: 'b' });
  assert.equal(ranFor(calls, 'a'), 1, 'nothing before the named node runs again');
  assert.equal(ranFor(calls, 'b'), 2);
  assert.equal(ranFor(calls, 'c'), 2);
  assert.deepEqual(await store.readRun(first.id), before, 'the earlier attempt is unchanged');
  assert.deepEqual(second.personOutput, { nodeId: 'c', output: 'c says done' });
});

test('--only runs one node and stops, leaving the rest undone', async () => {
  const { runs, resumes, calls } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;

  const resumed = await resumes.resume(first.id, { only: 'b', source: 'cli' });
  const second = await resumed.done;

  assert.equal(second.status, 'completed');
  assert.equal(second.stoppedAfterNodeId, 'b');
  assert.equal(second.personOutput, undefined, 'the nodes after it never ran');
  assert.equal(ranFor(calls, 'a'), 1);
  assert.equal(ranFor(calls, 'b'), 2);
  assert.equal(ranFor(calls, 'c'), 1, 'the node after the named one does not run');

  const inspection = await resumes.inspect(second.id);
  assert.deepEqual(inspection?.progress?.pending, ['c']);
  assert.ok(inspection?.progress?.settled.includes('a'));
});

test('resuming a finished run with no node named says there is nothing to do', async () => {
  const { runs, resumes } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;

  await assert.rejects(resumes.resume(first.id, { source: 'cli' }), (error: unknown) => {
    assert.ok(error instanceof ResumeError);
    assert.equal(error.exitCode, 0);
    assert.match(error.message, /nothing left to run/);
    return true;
  });
});

test('a job left running is reported stopped, and its log is still readable', async () => {
  const { config, store, resumes, calls } = harness();
  const graph = threeNodes();
  const previousId = 'previous-run';
  const now = new Date().toISOString();

  const previous: Run = {
    id: previousId,
    graphId: graph.id,
    graphName: graph.name,
    input: 'input',
    status: 'failed',
    source: 'cli',
    outputs: { a: 'a says done' },
    startedAt: now,
    finishedAt: now,
    error: 'the process stopped',
    jobs: [
      {
        id: 'job-1',
        command: 'sleep 600',
        nodeId: 'a',
        startedAt: now,
        deadline: now,
        status: 'running',
        log: '.jobs/job-1.log',
      },
    ],
  };
  await store.writeRun(previous);
  await store.writeFlow(previousId, graph);
  const progress = newProgress(previousId, graph, 'input');
  progress.nodes.a = 'done';
  progress.state.outputs.a = 'a says done';
  progress.edges['e-ab'] = 'taken';
  progress.lastNodeId = 'a';
  await store.writeProgress(progress);

  const workspace = config.workspaceFor(previousId);
  fs.mkdirSync(path.join(workspace, '.jobs'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.jobs', 'job-1.log'), 'first line\nsecond line\n');

  const resumed = await resumes.resume(previousId, { source: 'cli' });
  const finished = await resumed.done;

  assert.equal(finished.status, 'completed');
  const stopped = finished.jobs?.find((job) => job.id === 'job-1');
  assert.equal(stopped?.status, 'stopped');
  assert.match(stopped?.reason ?? '', /the run that started it stopped/);
  // The node that receives the handoff is told how the job stands, and where its output is.
  const summariseInput = calls.find((call) => call.nodeId === 'b')?.input ?? '';
  assert.match(summariseInput, /job-1/);
  assert.match(summariseInput, /stopped/);
  assert.match(summariseInput, /\.jobs\/job-1\.log/);
});

test('a resume keeps the earlier workspace, and --fresh-workspace starts an empty one', async () => {
  const { config, runs, resumes, calls } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  const leftover = path.join(config.workspaceFor(first.id), 'leftover.txt');
  fs.writeFileSync(leftover, 'half-written by the interrupted attempt');

  const shared = await (await resumes.resume(first.id, { from: 'b', source: 'cli' })).done;
  assert.ok(calls.at(-1)?.input.includes(config.workspaceFor(first.id)), 'the earlier folder is handed on');
  assert.ok(fs.existsSync(leftover), 'what earlier nodes wrote is still there');

  const fresh = await (await resumes.resume(first.id, { from: 'b', freshWorkspace: true, source: 'cli' })).done;
  const freshWorkspace = config.workspaceFor(fresh.id);
  assert.notEqual(freshWorkspace, config.workspaceFor(first.id));
  assert.equal(fs.existsSync(path.join(freshWorkspace, 'leftover.txt')), false);
  assert.ok(calls.at(-1)?.input.includes(freshWorkspace), 'the node is told about the empty folder');
  assert.equal(shared.resume?.freshWorkspace, undefined);
  assert.equal(fresh.resume?.freshWorkspace, true);
});

test('resuming a run scoped with --only continues at the node after it', async () => {
  const { runs, resumes, calls } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  const scoped = await (await resumes.resume(first.id, { only: 'b', source: 'cli' })).done;
  assert.equal(scoped.personOutput, undefined, 'the nodes after it have not run yet');

  const again = await (await resumes.resume(scoped.id, { source: 'cli' })).done;

  assert.equal(again.status, 'completed');
  assert.equal(ranFor(calls, 'c'), 2, 'the node after the scoped one runs on the next resume');
  assert.deepEqual(again.personOutput, { nodeId: 'c', output: 'c says done' });
});

test('a resumed run records what it inherited before any node starts', async () => {
  const { config, runs, resumes } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;

  let seen: { nodes: Record<string, string> } | null = null;
  const resumed = await resumes.resume(first.id, {
    from: 'c',
    source: 'cli',
    onEvent: (event) => {
      if (event.type !== 'run_resumed') {
        return;
      }
      const file = path.join(config.runsDir, event.runId, 'progress.json');
      seen = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: Record<string, string> }) : null;
    },
  });
  await resumed.done;

  assert.ok(seen, 'the to-do list exists from the first moment of the resumed run');
  assert.equal((seen as unknown as { nodes: Record<string, string> }).nodes.a, 'done', 'the kept node is recorded as settled');
  assert.equal((seen as unknown as { nodes: Record<string, string> }).nodes.c, 'pending', 'the node this attempt runs is pending');
});

test('a re-run node is given the new handoff, not the earlier attempt\'s text', async () => {
  const { runs, resumes, calls } = harness((node, attempt) => ({ output: `${node.id} attempt ${attempt}` }));
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  await (await resumes.resume(first.id, { from: 'a', source: 'cli' })).done;

  const bInputs = calls.filter((call) => call.nodeId === 'b').map((call) => call.input);
  assert.equal(bInputs.length, 2);
  assert.match(bInputs[1] ?? '', /a attempt 2/, 'the second attempt of b sees what a said this time');
  assert.doesNotMatch(bInputs[1] ?? '', /a attempt 1/, 'and not what it said last time');
});

test('a chain of resumes keeps working in the first attempt\'s folder', async () => {
  const { config, runs, resumes, calls } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  const marker = path.join(config.workspaceFor(first.id), 'leftover.txt');
  fs.writeFileSync(marker, 'written by the first attempt');

  const second = await (await resumes.resume(first.id, { from: 'b', source: 'cli' })).done;
  const third = await (await resumes.resume(second.id, { from: 'c', source: 'cli' })).done;

  assert.equal(third.resumedFrom, second.id);
  assert.deepEqual(third.resume, { fromNodeId: 'c' });
  assert.equal(fs.existsSync(config.workspaceFor(second.id)), false, 'a resume does not make a folder of its own');
  assert.ok(calls.at(-1)?.input.includes(config.workspaceFor(first.id)), 'the first attempt\'s folder is still the one in use');
  assert.ok(fs.existsSync(marker));

  const inspection = await resumes.inspect(third.id);
  assert.equal(inspection?.resumable, true, 'a resumed run can itself be resumed');
});

test('a run another live process holds is refused, and --force overrides it', async () => {
  const { store, runs, resumes } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;
  await store.writeOwner(first.id, {
    pid: process.pid,
    hostname: os.hostname(),
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    kind: 'run',
  });

  await assert.rejects(resumes.preview(first.id, { from: 'c' }), /still being worked on/);

  const forced = await resumes.resume(first.id, { from: 'c', force: true, source: 'cli' });
  assert.equal((await forced.done).status, 'completed');
});

test('a to-do list missing from disk is rebuilt from the event log', async () => {
  const { config, runs, resumes, calls } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;
  fs.rmSync(path.join(config.runsDir, first.id, 'progress.json'));

  const resumed = await resumes.resume(first.id, { from: 'c', source: 'cli' });
  const second = await resumed.done;

  assert.equal(second.status, 'completed');
  assert.equal(ranFor(calls, 'a'), 1);
  assert.equal(ranFor(calls, 'b'), 1);
  assert.equal(ranFor(calls, 'c'), 2);
});

test('a run whose workspace was deleted is marked not resumable, with the reason', async () => {
  const { config, runs, resumes } = harness();
  const graph = threeNodes();
  const started = await runs.start(graph, 'input', { save: true, source: 'cli' });
  const first = await started.done;
  fs.rmSync(config.workspaceFor(first.id), { recursive: true, force: true });

  const inspection = await resumes.inspect(first.id);
  assert.equal(inspection?.resumable, false);
  assert.match(inspection?.reason ?? '', /workspace .* was deleted/);
});

test('a run whose workspace was deleted resumes with --fresh-workspace', async () => {
  const { config, runs, resumes } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  fs.rmSync(config.workspaceFor(first.id), { recursive: true, force: true });

  await assert.rejects(resumes.resume(first.id, { source: 'cli' }), /--fresh-workspace/);

  const resumed = await resumes.resume(first.id, { from: 'b', freshWorkspace: true, source: 'cli' });
  const second = await resumed.done;

  assert.equal(second.status, 'completed');
  assert.deepEqual(second.personOutput, { nodeId: 'c', output: 'c says done' });
  assert.ok(fs.existsSync(config.workspaceFor(second.id)), 'the new attempt gets its own empty folder');
});

test('a resume clears the earlier run\'s claim while it still holds it', async () => {
  const { store, runs, resumes } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;

  await (await resumes.resume(first.id, { from: 'b', source: 'cli' })).done;

  assert.equal(await store.readOwner(first.id), null, 'the claim is released when the resume ends');
});

test('a resume leaves a claim that another process has taken over', async () => {
  const { config, store, runs, resumes } = harness();
  const graph = threeNodes();
  const first = await (await runs.start(graph, 'input', { save: true, source: 'cli' })).done;
  const now = new Date().toISOString();

  const resumed = await resumes.resume(first.id, {
    from: 'b',
    source: 'cli',
    onEvent: (event) => {
      if (event.type !== 'run_completed') {
        return;
      }
      // Another process claimed the earlier run while this one was finishing.
      fs.writeFileSync(
        path.join(config.runsDir, first.id, 'owner.json'),
        JSON.stringify({ pid: 1, hostname: 'elsewhere', startedAt: now, updatedAt: now, kind: 'resume', runId: 'other-run' }),
      );
    },
  });
  await resumed.done;

  const owner = await store.readOwner(first.id);
  assert.equal(owner?.runId, 'other-run', 'a note written by another process is not deleted');
});

test('a run left running by a dead process is stale and resumable', async () => {
  const { config, store, resumes } = harness();
  const graph = threeNodes();
  const previousId = 'orphan-run';
  const now = new Date().toISOString();
  await store.writeRun({
    id: previousId,
    graphId: graph.id,
    graphName: graph.name,
    input: 'input',
    status: 'running',
    source: 'cli',
    outputs: {},
    startedAt: now,
  });
  await store.writeFlow(previousId, graph);
  await store.writeProgress(newProgress(previousId, graph, 'input'));
  fs.mkdirSync(path.join(config.workspacesDir, previousId), { recursive: true });

  const inspection = await resumes.inspect(previousId);
  assert.equal(inspection?.stale, true);
  assert.equal(inspection?.resumable, true);
});

test('a looping flow interrupted mid-loop continues without re-running what came before it', async () => {
  const { runs, resumes, calls } = harness((node, attempt) => (node.id === 'b' && attempt === 1 ? { next: 'revise' } : node.id === 'b' ? { next: 'done' } : {}));
  const graph = new FlowService().loadPayload({
    name: 'loop',
    nodes: [
      { id: 'start', label: 'Start', provider: 'openai', model: 'gpt-4o-mini', prompt: 'start' },
      { id: 'a', label: 'Draft', provider: 'openai', model: 'gpt-4o-mini', prompt: 'draft' },
      { id: 'b', label: 'Review', provider: 'openai', model: 'gpt-4o-mini', prompt: 'review' },
      { id: 'd', label: 'Brief', provider: 'openai', model: 'gpt-4o-mini', prompt: 'brief', audience: 'person' },
    ],
    edges: [
      { id: 'e-sa', source: 'start', target: 'a' },
      { id: 'e-ab', source: 'a', target: 'b' },
      { id: 'e-ba', source: 'b', target: 'a', branch: 'revise', condition: 'the draft needs work', maxTraversals: 1 },
      { id: 'e-bd', source: 'b', target: 'd', branch: 'done', condition: 'the draft is good' },
    ],
  });

  const controller = new AbortController();
  const started = await runs.start(graph, 'input', {
    save: true,
    source: 'cli',
    signal: controller.signal,
    onEvent: (event) => {
      // Stop once the loop has gone round once: the second pass of "a" is where the process dies.
      if (event.type === 'node_started' && event.nodeId === 'a' && event.payload.pass === 2) {
        controller.abort();
      }
    },
  });
  const interrupted = await started.done;
  assert.equal(interrupted.status, 'cancelled');
  assert.equal(ranFor(calls, 'start'), 1);
  assert.equal(ranFor(calls, 'a'), 1, 'the aborted pass never reached the model');

  const resumed = await resumes.resume(interrupted.id, { source: 'cli' });
  const finished = await resumed.done;

  assert.equal(finished.status, 'completed');
  assert.equal(ranFor(calls, 'start'), 1, 'work before the loop is kept');
  assert.deepEqual(finished.personOutput, { nodeId: 'd', output: 'd says done' });
});

test('the CLI reports a run that cannot be resumed and exits 1', () => {
  const dataDir = makeTempDir('leafi-resume-cli-');
  const runId = 'no-flow-copy';
  const dir = path.join(dataDir, 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ id: runId, graphId: 'g', graphName: 'g', input: '', status: 'failed', outputs: {}, startedAt: new Date().toISOString() }),
  );

  const result = spawnSync(process.execPath, [path.resolve('dist/main.js'), 'resume', runId, '--data-dir', dataDir], {
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /no saved copy of its flow/);
});

test('leafi runs marks a saved run resumable and names where it stopped', () => {
  const dataDir = makeTempDir('leafi-runs-cli-');
  const runId = 'shown-run';
  const graph = threeNodes();
  const dir = path.join(dataDir, 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      id: runId,
      graphId: graph.id,
      graphName: graph.name,
      input: '',
      status: 'running',
      outputs: { a: 'a says done' },
      startedAt: new Date().toISOString(),
    }),
  );
  fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify(graph));
  const progress = newProgress(runId, graph, '');
  progress.nodes.a = 'done';
  progress.nodes.b = 'failed';
  progress.state.outputs.a = 'a says done';
  progress.lastNodeId = 'b';
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify(progress));
  fs.mkdirSync(path.join(dataDir, 'workspaces', runId), { recursive: true });

  const result = spawnSync(process.execPath, [path.resolve('dist/main.js'), 'runs', 'show', runId, '--data-dir', dataDir], {
    encoding: 'utf8',
  });

  assert.equal(result.status, 0);
  const shown = JSON.parse(result.stdout) as {
    resumable: boolean;
    stale: boolean;
    progress: { lastNodeId?: string; settled: string[]; pending: string[] };
  };
  assert.equal(shown.resumable, true);
  assert.equal(shown.stale, true, 'recorded as running with no owner note');
  assert.equal(shown.progress.lastNodeId, 'b');
  assert.deepEqual(shown.progress.settled, ['a']);
  assert.deepEqual(shown.progress.pending, ['b', 'c']);
});
