import { describe, expect, it } from 'vitest';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import { ExecutionJournal } from '../src/journal.js';
import {
  EXECUTION_FORMAT_VERSION,
  createExecutionState,
  reduceExecutionEvent,
  upcastExecutionEventEnvelopeAfterHashVerification,
} from '../src/model.js';
import type {
  ExecutionEventEnvelopeV1,
  ExecutionEventV1,
  ExecutionState,
  RunRecord,
  RunState,
  StopReason,
} from '../src/model.js';

const ADMISSION: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'delivery-1',
  canonical_subject: {
    authority: 'organization-node',
    organization_id: 'org-1',
    object_type: 'task',
    object_id: 'task-1',
  },
  source_revision: 1,
  completion_contract: {
    version: 1,
    mode: 'task',
    requirements: [],
  },
};

function journal(): ExecutionJournal {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return new ExecutionJournal({
    journal_id: 'journal-1',
    create_id: (kind) => `${kind}-${++counters[kind]}`,
    hash_event: (event) => `hash-${event.seq}`,
  });
}

function envelope(
  state: ExecutionState,
  payload: ExecutionEventV1,
  aggregate_id: string,
  causation_id: string,
): ExecutionEventEnvelopeV1 {
  const seq = state.seq + 1;
  return {
    format_version: EXECUTION_FORMAT_VERSION,
    journal_id: state.journal_id ?? 'journal-1',
    seq,
    event_id: `manual-event-${seq}`,
    aggregate_id,
    causation_id,
    payload,
    previous_hash: state.hash,
    hash: `manual-hash-${seq}`,
  };
}

function run(run_id = 'run-1'): RunRecord {
  return {
    run_id,
    objective_id: 'objective-1',
    trigger_id: 'trigger-1',
    state: 'running',
    authorization_epoch: 0,
    turn_count: 0,
    command_count: 0,
    started_at: '2026-07-14T00:00:00.000Z',
    deadline_at: '2026-07-15T00:00:00.000Z',
    recovery_cursor: 0,
  };
}

async function admittedState(): Promise<ExecutionState> {
  const executionJournal = journal();
  await executionJournal.admit(ADMISSION);
  return executionJournal.state;
}

describe('execution event compatibility and envelope validation', () => {
  it('purely upcasts the supported 1.0 minor envelope to the current format', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const current = executionJournal.events[0]!;
    const legacy = {
      ...current,
      format_version: { major: 1, minor: 0 },
    };

    const upcast = upcastExecutionEventEnvelopeAfterHashVerification(legacy);

    expect(upcast).not.toBe(legacy);
    expect(upcast.format_version).toEqual(EXECUTION_FORMAT_VERSION);
    expect(upcast.hash).toBe('hash-1');
    expect(reduceExecutionEvent(createExecutionState(), legacy)).toMatchObject({
      seq: 1,
      hash: 'hash-1',
    });
  });

  it('backfills the 4e40afb 1.7 cancellation trigger from its signed admission without accepting tampering', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    await executionJournal.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-cancel',
      source_revision: 2,
      termination_intent: 'cancel',
    });
    const current = executionJournal.events[1]!;
    const payload = structuredClone(current.payload) as unknown as { trigger: Record<string, unknown> };
    delete payload.trigger['termination_intent'];
    const legacy = { ...current, format_version: { major: 1, minor: 7 }, payload };

    const upcast = upcastExecutionEventEnvelopeAfterHashVerification(legacy);
    expect(upcast.payload).toMatchObject({ trigger: { termination_intent: 'cancel' } });
    expect(reduceExecutionEvent(reduceExecutionEvent(createExecutionState(), executionJournal.events[0]!), legacy)
      .triggers['trigger-2']!.termination_intent).toBe('cancel');

    const tampered = structuredClone(legacy) as { payload: { trigger: Record<string, unknown> } };
    tampered.payload.trigger['termination_intent'] = 'revoke';
    expect(() => reduceExecutionEvent(reduceExecutionEvent(createExecutionState(), executionJournal.events[0]!), tampered))
      .toThrow('trigger.accepted payload does not match its admission');
  });

  it.each([
    ['1.6', { major: 1, minor: 6 }],
    ['current', EXECUTION_FORMAT_VERSION],
  ])('does not infer a missing cancellation trigger field for %s envelopes', async (_name, format_version) => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    await executionJournal.admit({
      ...ADMISSION,
      delivery_dedupe_key: `delivery-cancel-${_name}`,
      source_revision: 2,
      termination_intent: 'cancel',
    });
    const current = executionJournal.events[1]!;
    const payload = structuredClone(current.payload) as unknown as { trigger: Record<string, unknown> };
    delete payload.trigger['termination_intent'];

    expect(() => reduceExecutionEvent(
      reduceExecutionEvent(createExecutionState(), executionJournal.events[0]!),
      { ...current, format_version, payload },
    )).toThrow('trigger.accepted payload does not match its admission');
  });

  it.each([
    ['unknown major', { major: 2, minor: 0 }],
    ['unsupported future minor', { major: 1, minor: 9 }],
    ['malformed minor', { major: 1, minor: null }],
  ])('fails closed for an %s format', async (_name, format_version) => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const incompatible = { ...executionJournal.events[0], format_version };

    expect(() => reduceExecutionEvent(createExecutionState(), incompatible)).toThrow(
      'unsupported execution event format',
    );
  });

  it('fails closed for an unknown event type', async () => {
    const state = await admittedState();
    const unknown = envelope(
      state,
      { type: 'objective.reopened' } as unknown as ExecutionEventV1,
      'objective-1',
      'manual-cause',
    );

    expect(() => reduceExecutionEvent(state, unknown)).toThrow(
      'unsupported execution event type objective.reopened',
    );
  });

  it('rejects unknown envelope and format keys instead of retaining them during upcast', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const current = executionJournal.events[0]!;

    expect(() => upcastExecutionEventEnvelopeAfterHashVerification({
      ...current,
      injected: true,
    })).toThrow('execution event envelope has unknown key injected');
    expect(() => upcastExecutionEventEnvelopeAfterHashVerification({
      ...current,
      format_version: { major: 1, minor: 0, injected: true },
    })).toThrow('format_version has unknown key injected');
  });

  it('returns an unvalidated payload from the hash-verification-only upcast boundary', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const upcast = upcastExecutionEventEnvelopeAfterHashVerification({
      ...executionJournal.events[0],
      format_version: { major: 1, minor: 0 },
    });

    const payload: unknown = upcast.payload;
    expect(payload).toMatchObject({ type: 'objective.admitted' });
  });

  it('explicitly migrates each unchanged 1.0 event family', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    await executionJournal.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-2',
      source_revision: 2,
    });
    const state = executionJournal.state;
    const currentEvents = [
      executionJournal.events[0]!,
      executionJournal.events[1]!,
      envelope(state, { type: 'run.started', run: run() }, 'objective-1', 'trigger-1'),
      envelope(
        state,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'completed' },
        'objective-1',
        'run-1',
      ),
    ];

    for (const current of currentEvents) {
      const legacy = { ...current, format_version: { major: 1, minor: 0 } };
      const upcast = upcastExecutionEventEnvelopeAfterHashVerification(legacy);

      expect(upcast.format_version).toEqual(EXECUTION_FORMAT_VERSION);
      expect(upcast.payload).toEqual(current.payload);
      expect(upcast.payload).not.toBe(current.payload);
    }
  });

  it('rejects historical run.terminal because 1.0 cannot supply objective disposition', () => {
    const legacy = {
      ...envelope(
        createExecutionState(),
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'failed',
          stop_reason: 'internal_error',
        } as unknown as ExecutionEventV1,
        'objective-1',
        'run-1',
      ),
      format_version: { major: 1, minor: 0 },
    };

    expect(() => upcastExecutionEventEnvelopeAfterHashVerification(legacy)).toThrow(
      'run.terminal format 1.0 cannot be upcast without objective_disposition',
    );
  });

  it('rejects unknown 1.0 event families instead of blindly stamping the current minor', () => {
    const legacy = {
      ...envelope(
        createExecutionState(),
        { type: 'objective.reopened' } as unknown as ExecutionEventV1,
        'objective-1',
        'cause-1',
      ),
      format_version: { major: 1, minor: 0 },
    };

    expect(() => upcastExecutionEventEnvelopeAfterHashVerification(legacy)).toThrow(
      'unsupported execution event type objective.reopened for format 1.0',
    );
  });

  it.each([
    ['sequence gap', { seq: 3 }],
    ['fractional sequence', { seq: 1.5 }],
    ['wrong previous hash', { previous_hash: 'wrong-hash' }],
    ['empty hash', { hash: '' }],
    ['empty event ID', { event_id: '' }],
    ['empty aggregate ID', { aggregate_id: '' }],
    ['empty causation ID', { causation_id: '' }],
    ['different journal', { journal_id: 'journal-2' }],
  ])('rejects %s without mutating replay state', async (_name, override) => {
    const state = await admittedState();
    const candidate = {
      ...envelope(
        state,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
      ...override,
    };

    expect(() => reduceExecutionEvent(state, candidate)).toThrow();
    expect(state).toMatchObject({ seq: 1, hash: 'hash-1' });
  });

  it('rejects a duplicate event_id even when sequence and hash linkage advance', async () => {
    const state = await admittedState();
    const duplicateId = {
      ...envelope(
        state,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
      event_id: 'event-1',
    };

    expect(() => reduceExecutionEvent(state, duplicateId)).toThrow(
      'event_id event-1 already exists',
    );
  });

  it('treats prototype-named event IDs as ordinary own keys', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const first = structuredClone(executionJournal.events[0]!);
    first.event_id = 'toString';

    const state = reduceExecutionEvent(createExecutionState(), first);

    expect(Object.prototype.hasOwnProperty.call(state.event_ids, 'toString')).toBe(true);
    expect(state.event_ids.toString).toBe(true);
  });

  it.each([
    ['envelope', (event: Record<string, unknown>) => { event.injected = true; }],
    ['objective.admitted payload', (event: Record<string, unknown>) => {
      (event.payload as Record<string, unknown>).injected = true;
    }],
    ['Objective record', (event: Record<string, unknown>) => {
      const payload = event.payload as { objective: Record<string, unknown> };
      payload.objective.injected = true;
    }],
    ['Trigger record', (event: Record<string, unknown>) => {
      const payload = event.payload as { trigger: Record<string, unknown> };
      payload.trigger.injected = true;
    }],
  ])('rejects an unknown key in the %s', async (_name, attack) => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const attacked = structuredClone(executionJournal.events[0]) as unknown as Record<string, unknown>;
    attack(attacked);

    expect(() => reduceExecutionEvent(createExecutionState(), attacked)).toThrow('unknown key');
  });

  it.each([
    ['trigger.accepted payload', (event: Record<string, unknown>) => {
      (event.payload as Record<string, unknown>).injected = true;
    }],
    ['accepted Trigger record', (event: Record<string, unknown>) => {
      const payload = event.payload as { trigger: Record<string, unknown> };
      payload.trigger.injected = true;
    }],
  ])('rejects an unknown key in the %s', async (_name, attack) => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    await executionJournal.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-2',
      source_revision: 2,
    });
    const attacked = structuredClone(executionJournal.events[1]) as unknown as Record<string, unknown>;
    attack(attacked);

    expect(() => reduceExecutionEvent(executionJournal.events.slice(0, 1).reduce(
      (state, event) => reduceExecutionEvent(state, event),
      createExecutionState(),
    ), attacked)).toThrow('unknown key');
  });
});

describe('execution lifecycle reducer', () => {
  it('rejects objective.admitted with an initial terminal Run ID', async () => {
    const executionJournal = journal();
    await executionJournal.admit(ADMISSION);
    const attacked = structuredClone(executionJournal.events[0]!);
    if (attacked.payload.type !== 'objective.admitted') {
      throw new Error('expected objective.admitted fixture');
    }
    attacked.payload.objective.terminal_run_id = 'run-forged';

    expect(() => reduceExecutionEvent(createExecutionState(), attacked)).toThrow(
      'objective.admitted Objective cannot have terminal_run_id',
    );
  });

  it('starts a Run from an accepted Trigger and marks its Objective running', async () => {
    const state = await admittedState();

    const next = reduceExecutionEvent(
      state,
      envelope(
        state,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );

    expect(next.runs['run-1']).toEqual(run());
    expect(next.objectives['objective-1']).toMatchObject({
      state: 'running',
      active_run_id: 'run-1',
    });
  });

  it.each([
    ['authorization epoch', { authorization_epoch: 1 }],
    ['turn count', { turn_count: 1 }],
    ['command count', { command_count: 1 }],
    ['recovery cursor', { recovery_cursor: 1 }],
    ['invalid start timestamp', { started_at: 'not-a-date' }],
    ['noncanonical start timestamp', { started_at: '2026-07-14T00:00:00Z' }],
    ['invalid deadline timestamp', { deadline_at: 'tomorrow' }],
    ['equal deadline', { deadline_at: '2026-07-14T00:00:00.000Z' }],
    ['earlier deadline', { deadline_at: '2026-07-13T23:59:59.999Z' }],
  ])('rejects run.started with malformed %s', async (_name, override) => {
    const state = await admittedState();

    expect(() => reduceExecutionEvent(
      state,
      envelope(
        state,
        { type: 'run.started', run: { ...run(), ...override } },
        'objective-1',
        'trigger-1',
      ),
    )).toThrow();
  });

  it.each([
    ['run.started payload', { type: 'run.started', run: run(), injected: true }],
    ['Run record', { type: 'run.started', run: { ...run(), injected: true } }],
  ])('rejects an unknown key in the %s', async (_name, payload) => {
    const state = await admittedState();

    expect(() => reduceExecutionEvent(
      state,
      envelope(
        state,
        payload as unknown as ExecutionEventV1,
        'objective-1',
        'trigger-1',
      ),
    )).toThrow('unknown key');
  });

  it('rejects a second active Run for the same Objective', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );

    expect(() => reduceExecutionEvent(
      running,
      envelope(
        running,
        { type: 'run.started', run: run('run-2') },
        'objective-1',
        'trigger-1',
      ),
    )).toThrow('Objective already has an active Run');
  });

  it('rejects starting from a stale Trigger', async () => {
    const executionJournal = journal();
    await executionJournal.admit({ ...ADMISSION, source_revision: 2 });
    await executionJournal.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-2',
      source_revision: 1,
    });
    const state = executionJournal.state;

    expect(() => reduceExecutionEvent(
      state,
      envelope(
        state,
        { type: 'run.started', run: { ...run(), trigger_id: 'trigger-2' } },
        'objective-1',
        'trigger-2',
      ),
    )).toThrow('stale Trigger cannot start a Run');
  });

  it('requires a Run terminal before its Objective can become terminal', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );

    expect(() => reduceExecutionEvent(
      running,
      envelope(
        running,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'completed' },
        'objective-1',
        'run-1',
      ),
    )).toThrow('Objective cannot become terminal while a Run is active');

    const runTerminal = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'completed',
          stop_reason: 'completed',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    );
    const objectiveTerminal = reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'completed' },
        'objective-1',
        'run-1',
      ),
    );

    expect(objectiveTerminal.runs['run-1']).toMatchObject({
      state: 'completed',
      stop_reason: 'completed',
    });
    expect(objectiveTerminal.objectives['objective-1']).toMatchObject({
      state: 'completed',
    });
    expect(objectiveTerminal.objectives['objective-1']).not.toHaveProperty('active_run_id');
  });

  it('keeps Run and Objective terminals immutable', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );
    const runTerminal = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'failed',
          stop_reason: 'internal_error',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    );

    expect(() => reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'completed',
          stop_reason: 'completed',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    )).toThrow('terminal Run is immutable');

    const objectiveTerminal = reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'failed' },
        'objective-1',
        'run-1',
      ),
    );
    expect(() => reduceExecutionEvent(
      objectiveTerminal,
      envelope(
        objectiveTerminal,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'completed' },
        'objective-1',
        'run-1',
      ),
    )).toThrow('terminal Objective is immutable');
  });

  it('rejects a terminal event for a Run that never started', async () => {
    const state = await admittedState();

    expect(() => reduceExecutionEvent(
      state,
      envelope(
        state,
        {
          type: 'run.terminal',
          run_id: 'run-missing',
          state: 'failed',
          stop_reason: 'internal_error',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-missing',
      ),
    )).toThrow('run.terminal references an unknown Run');
  });

  const terminalStates: Array<Extract<RunState, 'completed' | 'failed' | 'blocked' | 'cancelled'>> = [
    'completed',
    'failed',
    'blocked',
    'cancelled',
  ];
  const stopReasons: StopReason[] = [
    'completed',
    'yielded',
    'max_turns',
    'max_commands',
    'deadline_exceeded',
    'no_progress',
    'approval_required',
    'command_uncertain',
    'delivery_failed',
    'provider_failed',
    'permission_denied',
    'authorization_revoked',
    'recovery_failed',
    'internal_error',
    'cancelled',
  ];
  const allowed: Record<(typeof terminalStates)[number], readonly StopReason[]> = {
    completed: ['completed'],
    failed: [
      'max_turns',
      'max_commands',
      'deadline_exceeded',
      'no_progress',
      'delivery_failed',
      'provider_failed',
      'recovery_failed',
      'internal_error',
    ],
    blocked: [
      'permission_denied',
      'authorization_revoked',
    ],
    cancelled: ['cancelled'],
  };
  const terminalMatrix = terminalStates.flatMap((state) => stopReasons.map((stopReason) => [
    state,
    stopReason,
    allowed[state].includes(stopReason),
  ] as const));

  it.each(terminalMatrix)(
    'enforces terminal matrix %s/%s (allowed=%s)',
    async (terminalState, stopReason, isAllowed) => {
      const admitted = await admittedState();
      const running = reduceExecutionEvent(
        admitted,
        envelope(
          admitted,
          { type: 'run.started', run: run() },
          'objective-1',
          'trigger-1',
        ),
      );
      const transition = () => reduceExecutionEvent(
        running,
        envelope(
          running,
          {
            type: 'run.terminal',
            run_id: 'run-1',
            state: terminalState,
            stop_reason: stopReason,
            objective_disposition: 'terminal',
          },
          'objective-1',
          'run-1',
        ),
      );

      if (isAllowed) {
        expect(transition).not.toThrow();
      } else {
        expect(transition).toThrow('invalid Run terminal state/stop_reason combination');
      }
    },
  );

  it('requires objective.terminal causation and state to match its sealed terminal Run', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );
    const runTerminal = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'completed',
          stop_reason: 'completed',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    );

    expect(() => reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'completed' },
        'objective-1',
        'run-other',
      ),
    )).toThrow('objective.terminal causation must identify its sealed terminal Run');
    expect(() => reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'failed' },
        'objective-1',
        'run-1',
      ),
    )).toThrow('Objective terminal state must agree with its terminal Run');
  });

  it('seals the run-terminal/objective-terminal gap against new Triggers and Runs', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );
    const sealed = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'failed',
          stop_reason: 'internal_error',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    );
    const laterAdmission: ObjectiveAdmissionV1 = {
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-2',
      source_revision: 2,
    };

    expect(() => reduceExecutionEvent(
      sealed,
      envelope(
        sealed,
        {
          type: 'trigger.accepted',
          admission: laterAdmission,
          completion: ADMISSION.completion_contract,
          trigger: {
            trigger_id: 'trigger-2',
            delivery_dedupe_key: 'delivery-2',
            objective_id: 'objective-1',
            source_revision: 2,
            status: 'accepted',
          },
        },
        'objective-1',
        'trigger-2',
      ),
    )).toThrow('Objective is sealed for terminal publication');
    expect(() => reduceExecutionEvent(
      sealed,
      envelope(
        sealed,
        { type: 'run.started', run: run('run-2') },
        'objective-1',
        'trigger-1',
      ),
    )).toThrow('Objective is sealed for terminal publication');
  });

  it('allows a new Run only when retry disposition was explicitly committed', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );
    const retryable = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'failed',
          stop_reason: 'provider_failed',
          objective_disposition: 'retryable',
        },
        'objective-1',
        'run-1',
      ),
    );

    expect(retryable.objectives['objective-1']).toMatchObject({ state: 'accepted' });
    expect(retryable.objectives['objective-1']).not.toHaveProperty('terminal_run_id');
    expect(() => reduceExecutionEvent(
      retryable,
      envelope(
        retryable,
        { type: 'run.started', run: run('run-2') },
        'objective-1',
        'trigger-1',
      ),
    )).not.toThrow();
    expect(() => reduceExecutionEvent(
      retryable,
      envelope(
        retryable,
        { type: 'objective.terminal', objective_id: 'objective-1', state: 'failed' },
        'objective-1',
        'run-1',
      ),
    )).toThrow('objective.terminal causation must identify its sealed terminal Run');
  });

  it('rejects unknown keys in run.terminal and objective.terminal payloads', async () => {
    const admitted = await admittedState();
    const running = reduceExecutionEvent(
      admitted,
      envelope(
        admitted,
        { type: 'run.started', run: run() },
        'objective-1',
        'trigger-1',
      ),
    );
    const terminalPayload = {
      type: 'run.terminal',
      run_id: 'run-1',
      state: 'failed',
      stop_reason: 'internal_error',
      objective_disposition: 'terminal',
      injected: true,
    };
    expect(() => reduceExecutionEvent(
      running,
      envelope(
        running,
        terminalPayload as unknown as ExecutionEventV1,
        'objective-1',
        'run-1',
      ),
    )).toThrow('unknown key');

    const runTerminal = reduceExecutionEvent(
      running,
      envelope(
        running,
        {
          type: 'run.terminal',
          run_id: 'run-1',
          state: 'failed',
          stop_reason: 'internal_error',
          objective_disposition: 'terminal',
        },
        'objective-1',
        'run-1',
      ),
    );
    expect(() => reduceExecutionEvent(
      runTerminal,
      envelope(
        runTerminal,
        {
          type: 'objective.terminal',
          objective_id: 'objective-1',
          state: 'failed',
          injected: true,
        } as unknown as ExecutionEventV1,
        'objective-1',
        'run-1',
      ),
    )).toThrow('unknown key');
  });
});
