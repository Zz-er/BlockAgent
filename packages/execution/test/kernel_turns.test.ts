import { describe, expect, it } from 'vitest';

import { ExecutionKernel } from '../src/kernel.js';
import { ADMISSION, READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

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
      'generate:run-4:turn-1', 'describe:call-1', 'authorize:call-1', 'execute:call-1',
      'receipt:call-1', 'observation:call-1', 'generate:run-4:turn-2',
    ]);
    expect(context.journal.events.map((event) => event.payload.type)).toEqual([
      'objective.admitted', 'run.started',
      'turn.started', 'turn.context_committed', 'turn.outcome_committed',
      'command.prepared', 'command.authorized', 'command.dispatched',
      'command.receipt_committed', 'observation.receipt_committed',
      'turn.finished', 'turn.progress_finished',
      'completion.blockers_projected',
      'turn.started', 'turn.context_committed', 'turn.outcome_committed',
      'turn.finished', 'turn.progress_finished',
      'completion.blockers_projected',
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

  it('keeps an approval-paused Run paused when a newer accepted trigger arrives', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.authorization = { kind: 'approval_required', approval_id: 'approval-1' };
    const driver = kernel(context);
    await driver.execute_admission(context.admission_id, port);
    const newer = await context.journal.admit({
      ...ADMISSION, delivery_dedupe_key: 'delivery-after-approval', source_revision: 2,
    });
    const approvalEvents = () => context.journal.events
      .filter((event) => event.payload.type === 'approval.requested').length;
    const pauseControls = () => Object.values(context.journal.state.kernel_controls_by_request_id)
      .filter((control) => control.action === 'pause').length;

    const result = await driver.execute_admission(newer.admission_id, port);

    const run = Object.values(context.journal.state.runs)[0]!;
    expect(result.stop_reason).toBe('approval_required');
    expect(run.state).toBe('paused');
    expect(approvalEvents()).toBe(1);
    expect(pauseControls()).toBe(1);
    expect(port.calls.filter((entry) => entry === 'authorize:call-1')).toHaveLength(1);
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
      kind: 'allowed', grant: { call_id: 'call-1', policy_epoch: 'policy-2', deadline_at: '2026-07-14T00:01:00.000Z', token: 'grant-2' },
    };

    await driver.resolve_approval({
      version: 1, run_id: runId, request_id: 'approval-resolution-1',
      approval_id: 'approval-1', resolution: 'approved', reason: 'operator approved',
    });
    const resolutionEvents = () => context.journal.events
      .filter((event) => event.payload.type === 'approval.resolved').length;
    expect((context.journal.state.kernel_approvals_by_id['approval-1'] as unknown as {
      resolution_request_id?: string;
    }).resolution_request_id).toBe('approval-resolution-1');
    const count = resolutionEvents();
    await driver.resolve_approval({
      version: 1, run_id: runId, request_id: 'approval-resolution-1',
      approval_id: 'approval-1', resolution: 'approved', reason: 'operator approved',
    });
    expect(resolutionEvents()).toBe(count);
    await expect(driver.resolve_approval({
      version: 1, run_id: runId, request_id: 'approval-resolution-2',
      approval_id: 'approval-1', resolution: 'approved', reason: 'operator approved',
    })).rejects.toThrow('approval resolution request conflicts with durable resolution');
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
    expect(context.journal.state.runs[runId]?.state).toBe('blocked');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('blocked');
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
    expect(context.journal.state.runs[runId]?.state).toBe('blocked');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('blocked');
    gate.resolve();
    const result = await execution;
    expect(result.stop_reason).toBe('authorization_revoked');
    expect(port.calls).not.toContain('execute:call-1');
    expect(context.journal.state.runs[runId]?.state).toBe('blocked');
  });

  it('runs the final epoch fence after before_command_send and cancel prevents execute', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    let driver!: ExecutionKernel;
    let cancelIssued = false;
    driver = kernel(context, async (point) => {
      if (point !== 'before_command_send' || cancelIssued) return;
      cancelIssued = true;
      const runId = Object.values(context.journal.state.runs)[0]!.run_id;
      await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-pre-send', reason: 'stop before send' });
    });

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('cancelled');
    expect(port.calls).not.toContain('execute:call-1');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.state).toBe('skipped');
  });

  it.each([
    ['pause', 'yielded', 'paused'],
    ['revoke', 'authorization_revoked', 'blocked'],
  ] as const)('%s at the final send fence prevents execute', async (action, stopReason, runState) => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    let driver!: ExecutionKernel;
    let issued = false;
    driver = kernel(context, async (point) => {
      if (point !== 'before_command_send' || issued) return;
      issued = true;
      const request = {
        version: 1 as const, run_id: Object.values(context.journal.state.runs)[0]!.run_id,
        request_id: `${action}-pre-send`, reason: `${action} before send`,
      };
      if (action === 'pause') await driver.pause(request);
      else await driver.revoke_authorization(request);
    });

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe(stopReason);
    expect(port.calls).not.toContain('execute:call-1');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe(runState);
  });

  it('persists a deadline control and epoch bump before deadline terminalization', async () => {
    const context = await fixture(READ);
    let now = '2026-07-14T00:00:00.000Z';
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    port.on_generation_started = () => { now = '2026-07-14T00:02:00.000Z'; };
    const driver = kernel(context, undefined, () => now);

    const result = await driver.execute_admission(context.admission_id, port);
    const run = Object.values(context.journal.state.runs)[0]!;
    const deadline = Object.values(context.journal.state.kernel_controls_by_request_id)
      .find((control) => control.action === 'deadline');

    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(deadline?.authorization_epoch).toBe(1);
    expect(run.authorization_epoch).toBe(1);
  });

  it('completes task mode when the Completion Gate is satisfied', async () => {
    const context = await fixture(READ);
    satisfyGate(context, 'task');
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'final_candidate', turn_id: 'ignored', text: 'task complete', telemetry: TELEMETRY }],
    });

    const result = await kernel(context).execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('completed');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('completed');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('completed');
  });

  it('keeps reply mode behind the Task 9 delivery seam even when other completion checks pass', async () => {
    const context = await fixture(READ);
    satisfyGate(context, 'reply');
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'final_candidate', turn_id: 'ignored', text: 'reply candidate', telemetry: TELEMETRY }],
    });

    const result = await kernel(context).execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('yielded');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('paused');
  });

  it('cancels a paused final-candidate Run and Objective in the cancel API call', async () => {
    const context = await fixture(READ);
    satisfyGate(context, 'reply');
    const driver = kernel(context);
    await driver.execute_admission(context.admission_id, new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'final_candidate', turn_id: 'ignored', text: 'reply candidate', telemetry: TELEMETRY }],
    }));
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;

    await driver.cancel({
      version: 1, run_id: runId, request_id: 'cancel-paused-final', reason: 'operator cancel',
    });

    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('cancelled');
  });

  it('stores authorization proof without persisting the secret grant token', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
      progress_tracker: context.progress, completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 1, max_commands: 2, deadline_ms: 60_000 },
    }).execute_admission(context.admission_id, port);

    const serialized = JSON.stringify(context.journal.events);
    const durableCall = context.journal.state.kernel_calls_by_call_id['call-1'] as unknown as {
      grant?: unknown; grant_proof?: { token_sha256: string; policy_epoch: string; deadline_at: string };
    };
    expect(serialized).not.toContain('grant-1');
    expect(durableCall.grant).toBeUndefined();
    expect(durableCall.grant_proof).toMatchObject({
      token_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      policy_epoch: 'policy-1', deadline_at: '2026-07-14T00:01:00.000Z',
    });
  });

  it.each([
    ['call binding', { call_id: 'wrong-call', policy_epoch: 'policy-1', deadline_at: '2026-07-14T00:01:00.000Z', token: 'secret' }],
    ['policy epoch', { call_id: 'call-1', policy_epoch: '', deadline_at: '2026-07-14T00:01:00.000Z', token: 'secret' }],
    ['deadline', { call_id: 'call-1', policy_epoch: 'policy-1', deadline_at: '2026-07-14T00:02:00.000Z', token: 'secret' }],
    ['token', { call_id: 'call-1', policy_epoch: 'policy-1', deadline_at: '2026-07-14T00:01:00.000Z', token: '' }],
  ] as const)('rejects an authorization grant with invalid %s', async (_field, grant) => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.authorize_command = async () => ({ kind: 'allowed', grant });

    await expect(kernel(context).execute_admission(context.admission_id, port))
      .rejects.toThrow(/authorization grant/);
    expect(port.calls).not.toContain('execute:call-1');
  });

  it('projects blockers only from the active Objective and Run', async () => {
    const context = await fixture(READ);
    const foreignAdmission = await context.journal.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-foreign',
      canonical_subject: { ...ADMISSION.canonical_subject, object_id: 'task-foreign' },
    });
    const foreignTrigger = context.journal.state.triggers[foreignAdmission.admission_id]!;
    const foreignRunId = 'foreign-run';
    const foreignTurnId = `${foreignRunId}:turn-1`;
    await context.journal.commitKernelEvent(context.outcome, 'outcome', {
      event_id: context.next('event'), aggregate_id: foreignTrigger.objective_id,
      causation_id: foreignTrigger.trigger_id,
      payload: { type: 'run.started', run: {
        run_id: foreignRunId, objective_id: foreignTrigger.objective_id,
        trigger_id: foreignTrigger.trigger_id, state: 'running', authorization_epoch: 0,
        turn_count: 0, command_count: 0, started_at: '2026-07-14T00:00:00.000Z',
        deadline_at: '2026-07-14T00:01:00.000Z', recovery_cursor: 0,
      } },
    });
    await context.journal.commitKernelEvent(context.outcome, 'outcome', {
      event_id: context.next('event'), aggregate_id: foreignTrigger.objective_id,
      causation_id: foreignRunId,
      payload: { type: 'turn.started', turn: {
        version: 1, objective_id: foreignTrigger.objective_id, run_id: foreignRunId,
        turn_id: foreignTurnId, turn_index: 1, state: 'started',
      } },
    });
    await context.journal.commitKernelEvent(context.outcome, 'outcome', {
      event_id: context.next('event'), aggregate_id: foreignTrigger.objective_id,
      causation_id: foreignTurnId,
      payload: { type: 'turn.context_committed', context: {
        version: 1, objective_id: foreignTrigger.objective_id, run_id: foreignRunId,
        turn_id: foreignTurnId, content_sha256: 'a'.repeat(64), content_bytes: 1,
        projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1',
      } },
    });
    await context.journal.commitKernelEvent(context.outcome, 'outcome', {
      event_id: context.next('event'), aggregate_id: foreignTrigger.objective_id,
      causation_id: foreignTurnId,
      payload: { type: 'turn.outcome_committed', turn: {
        version: 1, objective_id: foreignTrigger.objective_id, run_id: foreignRunId,
        turn_id: foreignTurnId, turn_index: 1, state: 'outcome_committed',
        outcome: { kind: 'calls', turn_id: foreignTurnId, calls: [call('foreign-call')], telemetry: TELEMETRY },
      } },
    });
    await context.journal.commitKernelEvent(context.command, 'command', {
      event_id: context.next('event'), aggregate_id: foreignTrigger.objective_id,
      causation_id: 'foreign-call',
      payload: { type: 'command.prepared', call: {
        version: 1, objective_id: foreignTrigger.objective_id, run_id: foreignRunId,
        turn_id: foreignTurnId, call_id: 'foreign-call', ordinal: 0, call: call('foreign-call'),
        declaration: READ, envelope: {
          version: 1, objective_id: foreignTrigger.objective_id, run_id: foreignRunId,
          turn_id: foreignTurnId, call_id: 'foreign-call', attempt: 1,
          idempotency_key: 'foreign-run:foreign-call', deadline_at: '2026-07-14T00:01:00.000Z',
          fence_token: 'foreign-run:0:foreign-call',
        }, state: 'prepared', attempt: 1, authorization_epoch: 0,
      } },
    });
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    await new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
      progress_tracker: context.progress, completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 1, max_commands: 2, deadline_ms: 60_000 },
    }).execute_admission(context.admission_id, port);

    expect(context.journal.state.completion_blockers_by_objective_id['objective-1'])
      .toMatchObject({ pending_ids: [], uncertain_ids: [], approval_required_ids: [] });
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function satisfyGate(
  context: Awaited<ReturnType<typeof fixture>>,
  mode: 'reply' | 'task',
): void {
  Object.defineProperty(context.gate, 'evaluate', {
    configurable: true,
    value: () => ({
      version: 1, satisfied: true, mode, missing_requirement_ids: [], blocked_by: [],
      evaluated_journal_seq: context.journal.state.seq,
      evaluated_journal_hash: context.journal.state.hash!,
      contract_fingerprint_sha256: 'f'.repeat(64),
    }),
  });
}

function kernel(
  context: Awaited<ReturnType<typeof fixture>>,
  fault_hook?: ConstructorParameters<typeof ExecutionKernel>[0]['fault_hook'],
  now: () => string = () => '2026-07-14T00:00:00.000Z',
): ExecutionKernel {
  return new ExecutionKernel({
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn,
    blocker_handle: context.blocker, progress_tracker: context.progress,
    completion_gate: context.gate, create_id: context.next,
    now,
    limits: { max_turns: 4, max_commands: 4, deadline_ms: 60_000 },
    ...(fault_hook === undefined ? {} : { fault_hook }),
  });
}
