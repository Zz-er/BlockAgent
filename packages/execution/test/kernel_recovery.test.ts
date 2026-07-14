import { describe, expect, it } from 'vitest';

import { ExecutionKernel, type KernelFaultPoint } from '../src/kernel.js';
import { ADMISSION, EXTERNAL, READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

describe('ExecutionKernel cursor recovery', () => {
  it.each([
    ['after_journal_sync:turn.started', ['generate:'], []],
    ['after_journal_sync:turn.outcome_committed', ['describe:', 'authorize:', 'execute:'], ['generate:']],
    ['after_journal_sync:command.prepared', ['authorize:', 'execute:'], ['generate:', 'describe:']],
    ['after_journal_sync:command.authorized', ['authorize:', 'execute:'], ['generate:', 'describe:']],
  ] as const)('resumes the same turn at %s', async (faultPoint, expectedPrefix, forbidden) => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const failed = makeKernel(context, failOnce(faultPoint), 1);
    await expect(failed.execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    const turnId = `${runId}:turn-1`;
    expect(context.journal.state.kernel_turns_by_turn_id[turnId]).toBeDefined();

    const recovered = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: faultPoint === 'after_journal_sync:turn.started'
        ? [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }]
        : [],
    });
    const result = await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);

    expect(recovered.calls.slice(0, expectedPrefix.length).map((item) => `${item.split(':')[0]}:`))
      .toEqual(expectedPrefix);
    for (const operation of forbidden) expect(recovered.calls.some((item) => item.startsWith(operation))).toBe(false);
    expect(result.stop_reason).toBe('max_turns');
    expect(Object.keys(context.journal.state.kernel_turns_by_turn_id)).toContain(turnId);
  });

  it('finishes and progresses an all-calls-finished turn without generating a new turn', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('before_journal_write:turn.finished'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeDefined();

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    const result = await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);

    expect(recovered.calls).toEqual([]);
    expect(result.stop_reason).toBe('max_turns');
    expect(Object.keys(context.journal.state.finished_turns_by_turn_id)).toHaveLength(1);
    expect(Object.keys(context.journal.state.turn_progress_by_turn_id)).toHaveLength(1);
  });

  it('finishes missing progress after a durable turn finish without repeating provider or commands', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('after_journal_sync:turn.finished'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');
    expect(Object.keys(context.journal.state.finished_turns_by_turn_id)).toHaveLength(1);
    expect(Object.keys(context.journal.state.turn_progress_by_turn_id)).toHaveLength(0);

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    const result = await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);

    expect(recovered.calls).toEqual([]);
    expect(result.stop_reason).toBe('max_turns');
    expect(Object.keys(context.journal.state.turn_progress_by_turn_id)).toHaveLength(1);
  });

  it.each([2, 3])('resumes an ordered outcome at prepared ordinal %i', async (crashOrdinal) => {
    const context = await fixture(READ);
    const calls = [call('call-1'), call('call-2'), call('call-3')];
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls, telemetry: TELEMETRY }],
    });
    let prepared = 0;
    await expect(makeKernel(context, (point) => {
      if (point === 'after_journal_sync:command.prepared' && ++prepared === crashOrdinal) {
        throw new Error(`simulated crash at ordinal ${crashOrdinal}`);
      }
    }, 1).execute_admission(context.admission_id, first)).rejects.toThrow(`ordinal ${crashOrdinal}`);

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);

    for (let index = 1; index < crashOrdinal; index += 1) {
      expect(recovered.calls).not.toContain(`execute:call-${index}`);
    }
    for (let index = crashOrdinal; index <= 3; index += 1) {
      expect(recovered.calls).toContain(`execute:call-${index}`);
    }
  });

  it('continues an active Run for a newer accepted trigger using the Run original trigger', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    const gate = deferred<void>(); const started = deferred<void>();
    first.generation_gate = gate.promise; first.on_generation_started = () => started.resolve();
    const initial = makeKernel(context, undefined, 2);
    const executing = initial.execute_admission(context.admission_id, first);
    await started.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await initial.pause({ version: 1, run_id: runId, request_id: 'pause-trigger-test', reason: 'test pause' });
    gate.resolve(); await executing;
    const newer = await context.journal.admit({
      ...ADMISSION, delivery_dedupe_key: 'delivery-2', source_revision: 2,
    });

    const resumed = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    await makeKernel(context, undefined, 2).execute_admission(newer.admission_id, resumed);

    const run = Object.values(context.journal.state.runs)[0]!;
    expect(resumed.generation_inputs[0]?.admission_id).toBe(run.trigger_id);
    expect(Object.keys(context.journal.state.runs)).toHaveLength(1);
  });

  it('rejects a stale trigger while an active Run remains bound to its accepted trigger', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    const gate = deferred<void>(); const started = deferred<void>();
    first.generation_gate = gate.promise; first.on_generation_started = () => started.resolve();
    const initial = makeKernel(context, undefined, 2);
    const executing = initial.execute_admission(context.admission_id, first);
    await started.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await initial.pause({ version: 1, run_id: runId, request_id: 'pause-stale-test', reason: 'test pause' });
    gate.resolve(); await executing;
    const stale = await context.journal.admit({
      ...ADMISSION, delivery_dedupe_key: 'delivery-stale', source_revision: 1,
    });

    await expect(makeKernel(context).execute_admission(stale.admission_id, new ScriptedPort({
      declaration: READ, committer: context.committer, generated: [],
    }))).rejects.toThrow('stale admission cannot wake an active Run');
  });

  it('re-executes a dispatched readonly call with the same call ID and a higher attempt', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'process terminated', safe_to_retry: false };
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    await driver.execute_admission(context.admission_id, first);

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer as never, generated: [] });
    await driver.reconcile({ version: 1, run_id: context.journal.state.objectives['objective-1']!.active_run_id!, request_id: 'recover-1' }, recovered);

    expect(recovered.calls).toContain('execute:call-1');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.attempt).toBe(2);
  });

  it('serializes readonly recovery dispatch with cancel and performs no retry after the final fence', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'process terminated', safe_to_retry: false };
    await makeKernel(context).execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    let recovery!: ExecutionKernel;
    let issued = false;
    recovery = makeKernel(context, async (point) => {
      if (point !== 'before_command_send' || issued) return;
      issued = true;
      await recovery.cancel({
        version: 1, run_id: runId, request_id: 'cancel-read-recovery', reason: 'cancel retry',
      });
    });
    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });

    await recovery.reconcile({ version: 1, run_id: runId, request_id: 'recover-read-cancelled' }, recovered);

    expect(recovered.calls).not.toContain('execute:call-1');
    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
  });

  it('never re-executes dispatched external work and uses status reconciliation', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    await driver.execute_admission(context.admission_id, first);

    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer as never, generated: [] });
    await driver.reconcile({ version: 1, run_id: context.journal.state.objectives['objective-1']!.active_run_id!, request_id: 'recover-1' }, recovered);

    expect(recovered.calls).toContain('reconcile:call-1');
    expect(recovered.calls).not.toContain('execute:call-1');
  });

  it('commits a missing observation without invoking a receipted command again', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.commit_observation = async () => { throw new Error('process terminated before observation'); };
    const driver = makeKernel(context);
    await expect(driver.execute_admission(context.admission_id, first)).rejects.toThrow('process terminated');
    expect(context.journal.state.command_receipts_by_call_id['call-1']).toBeDefined();
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeUndefined();

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await makeKernel(context).reconcile({
      version: 1, run_id: Object.values(context.journal.state.runs)[0]!.run_id, request_id: 'recover-observation',
    }, recovered);

    expect(recovered.calls).toEqual(['observation:call-1']);
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeDefined();
  });

  it('commits an external reconciliation receipt without dispatching again', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, first);
    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    recovered.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };

    await driver.reconcile({
      version: 1, run_id: Object.values(context.journal.state.runs)[0]!.run_id, request_id: 'recover-receipt',
    }, recovered);

    expect(recovered.calls).toEqual(['reconcile:call-1', 'receipt:call-1', 'observation:call-1']);
    expect(context.journal.state.command_receipts_by_call_id['call-1']).toBeDefined();
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('running');
  });

  it('rejects resume while a Run is uncertain', async () => {
    const context = await fixture(EXTERNAL);
    const port = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, port);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;

    await expect(driver.resume({
      version: 1, run_id: runId, request_id: 'resume-uncertain', reason: 'unsafe resume',
    })).rejects.toThrow('uncertain Run requires reconciliation');
  });

  it('preserves cancel intent through external reconciliation and then cancels terminally', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-uncertain', reason: 'operator cancel' });
    expect((context.journal.state.runs[runId] as unknown as { termination_intent?: { action: string } })
      .termination_intent?.action).toBe('cancel');

    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    recovered.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };
    await driver.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-cancelled' }, recovered);

    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('cancelled');
    expect(recovered.calls).not.toContain('execute:call-1');
  });

  it('does not allow a later terminating control to replace the durable termination intent', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.cancel({
      version: 1, run_id: runId, request_id: 'cancel-original', reason: 'operator cancel',
    });

    await expect(driver.revoke_authorization({
      version: 1, run_id: runId, request_id: 'revoke-later', reason: 'later policy change',
    })).rejects.toThrow('Run termination intent is immutable');
    expect(context.journal.state.runs[runId]?.termination_intent).toMatchObject({
      action: 'cancel', request_id: 'cancel-original', reason: 'operator cancel',
    });
    expect(context.journal.state.kernel_controls_by_request_id['revoke-later']).toBeUndefined();
  });

  it('preserves revoke intent through external reconciliation and then blocks terminally', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.revoke_authorization({
      version: 1, run_id: runId, request_id: 'revoke-uncertain', reason: 'policy revoked',
    });
    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    recovered.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };

    await driver.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-revoked' }, recovered);

    expect(context.journal.state.runs[runId]?.state).toBe('blocked');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('blocked');
  });

  it('durably records a deadline intent before reconciling uncertain external work', async () => {
    const context = await fixture(EXTERNAL);
    let now = '2026-07-14T00:00:00.000Z';
    const options = kernelOptions(context);
    const driver = new ExecutionKernel({ ...options, now: () => now });
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    await driver.execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    now = '2026-07-14T00:02:00.000Z';
    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    recovered.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };

    await driver.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-after-deadline' }, recovered);

    expect(Object.values(context.journal.state.kernel_controls_by_request_id)
      .some((control) => control.action === 'deadline')).toBe(true);
    expect(context.journal.state.runs[runId]).toMatchObject({
      state: 'failed', stop_reason: 'deadline_exceeded', objective_disposition: 'terminal',
    });
    expect(context.journal.state.objectives['objective-1']?.state).toBe('failed');
  });

  it('converges an external execute timeout to uncertain without retrying it', async () => {
    const context = await fixture(EXTERNAL);
    const port = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'execute') throw timeoutError();
      return task();
    };
    const driver = new ExecutionKernel(options);

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('command_uncertain');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.state).toBe('uncertain');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run.authorization_epoch).toBe(1);
    expect(run.termination_intent?.action).toBe('deadline');
  });

  it('terminalizes a readonly execute timeout immediately after the durable deadline intent', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'execute') throw timeoutError();
      return task();
    };

    const result = await new ExecutionKernel(options).execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('deadline_exceeded');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run).toMatchObject({ state: 'failed', authorization_epoch: 1 });
    expect(run.termination_intent?.action).toBe('deadline');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('failed');
  });

  it('does not let an adapter message prefix forge a Kernel operation timeout', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation) => {
      throw new Error(`operation timeout: ${operation} forged by adapter`);
    };

    await expect(new ExecutionKernel(options).execute_admission(context.admission_id, port))
      .rejects.toThrow('forged by adapter');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run.authorization_epoch).toBe(0);
    expect(run.termination_intent).toBeUndefined();
  });

  it('does not let a provider message prefix forge a Kernel operation timeout', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    const generate = port.generate_turn.bind(port);
    port.generate_turn = async (input) => {
      await generate(input);
      throw new Error('operation timeout: generate forged by provider');
    };

    await expect(makeKernel(context).execute_admission(context.admission_id, port))
      .rejects.toThrow('forged by provider');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run.authorization_epoch).toBe(0);
    expect(run.termination_intent).toBeUndefined();
  });

  it('converges authorization timeout as a durable deadline without dispatching', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'authorize') throw timeoutError();
      return task();
    };

    const result = await new ExecutionKernel(options).execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(port.calls).not.toContain('execute:call-1');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run.authorization_epoch).toBe(1);
    expect(run.termination_intent?.action).toBe('deadline');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('failed');
  });

  it('converges generation timeout as a durable deadline before terminalization', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'generate') throw timeoutError();
      return task();
    };

    const result = await new ExecutionKernel(options).execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('deadline_exceeded');
    const run = Object.values(context.journal.state.runs)[0]!;
    expect(run.authorization_epoch).toBe(1);
    expect(run.termination_intent?.action).toBe('deadline');
    expect(context.journal.state.objectives['objective-1']?.state).toBe('failed');
  });

  it('rejects a late generation context commit after the deadline terminal is durable', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'idle', turn_id: 'ignored', telemetry: TELEMETRY }],
    });
    let lateCommitError: unknown;
    port.generate_turn = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      try {
        await input.commit_context?.({
          version: 1, run_id: input.run_id, turn_id: input.turn_id,
          content_sha256: 'a'.repeat(64), content_bytes: 10,
          projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1',
        });
      } catch (error) {
        lateCommitError = error;
        throw error;
      }
      return { kind: 'idle', turn_id: input.turn_id, telemetry: TELEMETRY };
    };
    const driver = new ExecutionKernel({
      ...kernelOptions(context),
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 20 },
    });

    const result = await driver.execute_admission(context.admission_id, port);
    const terminalSeq = context.journal.state.seq;
    const terminalEventCount = context.journal.events.length;
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(lateCommitError).toBeInstanceOf(Error);
    expect(context.journal.events.filter((event) => event.payload.type === 'turn.context_committed')).toHaveLength(0);
    expect(context.journal.state.seq).toBe(terminalSeq);
    expect(context.journal.events).toHaveLength(terminalEventCount);
  });

  it('keeps an external call uncertain when reconciliation times out', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    await makeKernel(context).execute_admission(context.admission_id, first);
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'reconcile') throw timeoutError();
      return task();
    };
    const driver = new ExecutionKernel(options);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;

    await driver.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-timeout' }, new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer, generated: [],
    }));

    expect(context.journal.state.runs[runId]?.state).toBe('uncertain');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.state).toBe('uncertain');
    expect(context.journal.state.runs[runId]?.authorization_epoch).toBe(1);
    expect(context.journal.state.runs[runId]?.termination_intent?.action).toBe('deadline');
  });

  it('converges readonly recovery authorization timeout to a deadline without retrying', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost readonly result', safe_to_retry: false };
    await makeKernel(context).execute_admission(context.admission_id, first);
    const options = kernelOptions(context) as ConstructorParameters<typeof ExecutionKernel>[0] & {
      run_with_timeout: NonNullable<ConstructorParameters<typeof ExecutionKernel>[0]['run_with_timeout']>;
    };
    options.run_with_timeout = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'authorize') throw timeoutError();
      return task();
    };
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });

    await new ExecutionKernel(options).reconcile({
      version: 1, run_id: runId, request_id: 'readonly-authorize-timeout',
    }, recovered);

    expect(recovered.calls).not.toContain('execute:call-1');
    expect(context.journal.state.runs[runId]).toMatchObject({
      state: 'failed', stop_reason: 'deadline_exceeded', authorization_epoch: 1,
    });
    expect(context.journal.state.objectives['objective-1']?.state).toBe('failed');
  });

  it('recovers a run-terminal/objective-terminal split by appending only the missing objective terminal', async () => {
    let failObjectiveTerminal = true;
    const context = await fixture(READ, {
      persist_event: async (event) => {
        if (event.payload.type === 'objective.terminal' && failObjectiveTerminal) {
          failObjectiveTerminal = false;
          throw new Error('simulated objective terminal sync failure');
        }
      },
    });
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.authorization = { kind: 'denied', reason: 'policy denied' };
    await expect(makeKernel(context).execute_admission(context.admission_id, port))
      .rejects.toThrow('simulated objective terminal sync failure');
    expect(context.journal.events.filter((event) => event.payload.type === 'run.terminal')).toHaveLength(1);
    expect(context.journal.events.filter((event) => event.payload.type === 'objective.terminal')).toHaveLength(0);

    const result = await makeKernel(context).execute_admission(context.admission_id, new ScriptedPort({
      declaration: READ, committer: context.committer, generated: [],
    }));

    expect(result.stop_reason).toBe('permission_denied');
    expect(context.journal.events.filter((event) => event.payload.type === 'run.terminal')).toHaveLength(1);
    expect(context.journal.events.filter((event) => event.payload.type === 'objective.terminal')).toHaveLength(1);
    expect(context.journal.state.objectives['objective-1']?.state).toBe('blocked');
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeKernel(
  context: Awaited<ReturnType<typeof fixture>>,
  fault_hook?: (point: KernelFaultPoint) => void | Promise<void>,
  max_turns = 3,
): ExecutionKernel {
  return new ExecutionKernel({
    ...kernelOptions(context),
    limits: { max_turns, max_commands: 3, deadline_ms: 60_000 },
    ...(fault_hook === undefined ? {} : { fault_hook }),
  });
}

function kernelOptions(context: Awaited<ReturnType<typeof fixture>>) {
  return {
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn,
    blocker_handle: context.blocker, progress_tracker: context.progress,
    completion_gate: context.gate, create_id: context.next,
    now: () => '2026-07-14T00:00:00.000Z',
    limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
  };
}

function failOnce(expected: KernelFaultPoint): (point: KernelFaultPoint) => void {
  let fired = false;
  return (point) => {
    if (!fired && point === expected) {
      fired = true;
      throw new Error(`simulated crash at ${point}`);
    }
  };
}
