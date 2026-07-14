import { describe, expect, it } from 'vitest';

import { ExecutionKernel } from '../src/kernel.js';
import { READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

describe('ExecutionKernel durable turn order', () => {
  it('durably commits the outcome and each call cursor before the next turn', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ,
      committer: context.committer as never,
      generated: [
        { kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY },
        { kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY },
      ],
    });
    const driver = new ExecutionKernel({
      journal: context.journal,
      outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal,
      turn_handle: context.turn,
      blocker_handle: context.blocker,
      progress_tracker: context.progress,
      completion_gate: context.gate,
      create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 4, max_commands: 4, deadline_ms: 60_000 },
    });

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result).toMatchObject({ stop_reason: 'no_progress', turns: 2 });
    expect(port.calls).toEqual([
      'generate:turn-1', 'describe:call-1', 'authorize:call-1', 'execute:call-1',
      'receipt:call-1', 'observation:call-1', 'generate:turn-2',
    ]);
    expect(context.journal.events.map((event) => event.payload.type)).toEqual([
      'objective.admitted', 'run.started',
      'turn.started', 'turn.context_committed', 'turn.outcome_committed',
      'command.prepared', 'command.authorized', 'command.dispatched',
      'command.receipt_committed', 'observation.receipt_committed',
      'turn.finished', 'turn.progress_finished',
      'turn.started', 'turn.context_committed', 'turn.outcome_committed',
      'turn.finished', 'turn.progress_finished',
      'completion.blockers_projected', 'run.terminal',
    ]);
  });

  it('stops before dispatch when the command budget is exhausted and skips later calls', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call('call-1'), call('call-2')], telemetry: TELEMETRY }],
    });
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 2, max_commands: 1, deadline_ms: 60_000 },
    });

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('max_commands');
    expect(port.calls).not.toContain('execute:call-2');
    expect(context.journal.state.kernel_calls_by_call_id['call-2']?.state).toBe('skipped');
  });

  it('durably requests approval, skips later calls, and pauses without dispatch', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call('call-1'), call('call-2')], telemetry: TELEMETRY }],
    });
    port.authorization = { kind: 'approval_required', approval_id: 'approval-1' };
    const driver = kernel(context);

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('approval_required');
    expect(port.calls).not.toContain('execute:call-1');
    expect(context.journal.events.map((event) => event.payload.type)).toContain('approval.requested');
    expect(context.journal.state.kernel_calls_by_call_id['call-2']?.state).toBe('skipped');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('paused');
  });

  it('resolves approval before resume and dispatches only after recovery authorization', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.authorization = { kind: 'approval_required', approval_id: 'approval-1' };
    const driver = kernel(context);
    await driver.execute_admission(context.admission_id, port);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    port.authorization = {
      kind: 'allowed', grant: { call_id: 'call-1', policy_epoch: 'policy-2', deadline_at: '2026-07-15T00:00:00.000Z', token: 'grant-2' },
    };

    await driver.resolve_approval({
      version: 1, run_id: runId, request_id: 'approval-resolution-1',
      approval_id: 'approval-1', resolution: 'approved', reason: 'operator approved',
    });
    await driver.resume({ version: 1, run_id: runId, request_id: 'resume-1', reason: 'approval resolved' });
    await driver.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-approved' }, port);

    expect(port.calls).toContain('execute:call-1');
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeDefined();
  });

  it('durably rejects approval and never dispatches the denied call', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.authorization = { kind: 'approval_required', approval_id: 'approval-1' };
    const driver = kernel(context);
    await driver.execute_admission(context.admission_id, port);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;

    await driver.resolve_approval({
      version: 1, run_id: runId, request_id: 'approval-resolution-1',
      approval_id: 'approval-1', resolution: 'denied', reason: 'operator denied',
    });

    expect(context.journal.state.kernel_approvals_by_id['approval-1']?.state).toBe('denied');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.state).toBe('skipped');
    expect(port.calls).not.toContain('execute:call-1');
  });

  it('parks a final candidate at the explicit Task 9 delivery seam', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY }],
    });
    const driver = kernel(context);

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('yielded');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('paused');
    expect(context.journal.events.some((event) => event.payload.type === 'run.terminal')).toBe(false);
  });

  it('serializes cancellation with generation and never dispatches returned calls', async () => {
    const context = await fixture(READ);
    const gate = deferred();
    const started = deferred();
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.generation_gate = gate.promise;
    port.on_generation_started = started.resolve;
    const driver = kernel(context);
    const execution = driver.execute_admission(context.admission_id, port);
    await started.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;

    await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-1', reason: 'operator request' });
    await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-1', reason: 'operator request' });
    gate.resolve();
    const result = await execution;

    expect(result.stop_reason).toBe('cancelled');
    expect(port.calls).not.toContain('execute:call-1');
    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('cancelled');
    await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('terminal Objective');
  });

  it('honors pause and resume serialized while generation is in flight', async () => {
    const context = await fixture(READ);
    const gate = deferred(); const started = deferred();
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY },
        { kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    port.generation_gate = gate.promise; port.on_generation_started = started.resolve;
    const driver = kernel(context); const execution = driver.execute_admission(context.admission_id, port);
    await started.promise; const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.pause({ version: 1, run_id: runId, request_id: 'pause-1', reason: 'operator pause' });
    await driver.resume({ version: 1, run_id: runId, request_id: 'resume-1', reason: 'operator resume' });
    delete port.generation_gate; gate.resolve();
    await execution;
    expect(port.calls).toContain('execute:call-1');
    expect(context.journal.state.kernel_controls_by_request_id['pause-1']?.action).toBe('pause');
    expect(context.journal.state.kernel_controls_by_request_id['resume-1']?.action).toBe('resume');
  });

  it('checks the durable deadline again after provider generation', async () => {
    const context = await fixture(READ);
    let now = '2026-07-14T00:00:00.000Z';
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.on_generation_started = () => { now = '2026-07-14T00:02:00.000Z'; };
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
      progress_tracker: context.progress, completion_gate: context.gate, create_id: context.next,
      now: () => now, limits: { max_turns: 4, max_commands: 4, deadline_ms: 60_000 },
    });
    const result = await driver.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(port.calls).not.toContain('execute:call-1');
  });

  it('revokes the authorization epoch during generation and blocks the Objective', async () => {
    const context = await fixture(READ);
    const gate = deferred(); const started = deferred();
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.generation_gate = gate.promise; port.on_generation_started = started.resolve;
    const driver = kernel(context); const execution = driver.execute_admission(context.admission_id, port);
    await started.promise; const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.revoke_authorization({
      version: 1, run_id: runId, request_id: 'revoke-1', reason: 'policy epoch revoked',
    });
    gate.resolve();
    const result = await execution;
    expect(result.stop_reason).toBe('authorization_revoked');
    expect(port.calls).not.toContain('execute:call-1');
    expect(context.journal.state.runs[runId]?.state).toBe('blocked');
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function kernel(context: Awaited<ReturnType<typeof fixture>>): ExecutionKernel {
  return new ExecutionKernel({
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn,
    blocker_handle: context.blocker, progress_tracker: context.progress,
    completion_gate: context.gate, create_id: context.next,
    now: () => '2026-07-14T00:00:00.000Z',
    limits: { max_turns: 4, max_commands: 4, deadline_ms: 60_000 },
  });
}
