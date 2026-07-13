import { describe, expect, it } from 'vitest';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import { ExecutionJournal } from '../src/journal.js';
import {
  EXECUTION_FORMAT_VERSION,
  createExecutionState,
  reduceExecutionEvent,
  upcastExecutionEventEnvelope,
} from '../src/model.js';
import type {
  ExecutionEventEnvelopeV1,
  ExecutionEventV1,
  ExecutionState,
  RunRecord,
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

    const upcast = upcastExecutionEventEnvelope(legacy);

    expect(upcast).not.toBe(legacy);
    expect(upcast.format_version).toEqual(EXECUTION_FORMAT_VERSION);
    expect(reduceExecutionEvent(createExecutionState(), legacy)).toMatchObject({
      seq: 1,
      hash: 'hash-1',
    });
  });

  it.each([
    ['unknown major', { major: 2, minor: 0 }],
    ['unsupported future minor', { major: 1, minor: 2 }],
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
});

describe('execution lifecycle reducer', () => {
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
        },
        'objective-1',
        'run-missing',
      ),
    )).toThrow('run.terminal references an unknown Run');
  });
});
