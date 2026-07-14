import { describe, expect, it } from 'vitest';

import type {
  CompletionRequirementV1,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';
import { ExecutionJournal } from '../src/journal.js';
import type { ExecutionJournalOptions } from '../src/journal.js';
import { createExecutionState } from '../src/model.js';

const SUBJECT = {
  authority: 'organization-node',
  organization_id: 'org-1',
  object_type: 'task',
  object_id: 'task-1',
} as const;

function requirement(
  requirement_id: string,
  expected_state = 'completed',
): CompletionRequirementV1 {
  return {
    requirement_id,
    kind: 'task_terminal',
    subject: SUBJECT,
    minimum_source_revision: 1,
    trusted_issuers: ['organization-node'],
    expected_state,
  };
}

function admission(options: {
  dedupe?: string;
  revision?: number;
  requirements?: readonly CompletionRequirementV1[];
  delivery?: string;
  object_id?: string;
  termination_intent?: 'cancel';
} = {}): ObjectiveAdmissionV1 {
  return {
    version: 1,
    delivery_dedupe_key: options.dedupe ?? 'delivery-1',
    canonical_subject: {
      ...SUBJECT,
      object_id: options.object_id ?? SUBJECT.object_id,
    },
    source_revision: options.revision ?? 3,
    completion_contract: {
      version: 1,
      mode: 'task',
      requirements: options.requirements ?? [],
      ...(options.delivery === undefined ? {} : { delivery_binding_ref: options.delivery }),
    },
    ...(options.delivery === undefined ? {} : { delivery_binding_ref: options.delivery }),
    ...(options.termination_intent === undefined ? {} : { termination_intent: options.termination_intent }),
  };
}

function deterministicJournal(): ExecutionJournal {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return new ExecutionJournal({
    journal_id: 'journal-1',
    create_id: (kind) => `${kind}-${++counters[kind]}`,
    hash_event: (event) => `hash-${event.seq}`,
  });
}

describe('ExecutionJournal admission', () => {
  it('derives replay authority from events even when an untyped caller supplies forged state', async () => {
    const source = deterministicJournal();
    await source.admit(admission());
    const forgedState = {
      ...createExecutionState(),
      journal_id: 'journal-1',
      seq: 1,
      hash: 'hash-1',
    };
    const options: ExecutionJournalOptions = {
      journal_id: 'journal-1',
      create_id: () => 'unused',
      hash_event: (event) => `hash-${event.seq}`,
      initial_events: source.events,
      // @ts-expect-error Published replay authority cannot be supplied by callers.
      initial_state: forgedState,
    };

    const replayed = new ExecutionJournal(options);

    expect(Object.keys(replayed.state.objectives)).toEqual(['objective-1']);
    expect(Object.keys(replayed.state.triggers)).toEqual(['trigger-1']);
  });

  it('atomically creates the first Objective and Trigger in one objective.admitted event', async () => {
    const journal = deterministicJournal();

    await expect(journal.admit(admission())).resolves.toEqual({ admission_id: 'trigger-1' });

    expect(journal.events).toHaveLength(1);
    expect(journal.events[0]).toMatchObject({
      journal_id: 'journal-1',
      seq: 1,
      event_id: 'event-1',
      aggregate_id: 'objective-1',
      causation_id: 'trigger-1',
      previous_hash: null,
      hash: 'hash-1',
      payload: { type: 'objective.admitted' },
    });
    expect(Object.values(journal.state.objectives)).toEqual([
      expect.objectContaining({
        objective_id: 'objective-1',
        admitted_source_revision: 3,
        state: 'accepted',
      }),
    ]);
    expect(Object.values(journal.state.triggers)).toEqual([
      expect.objectContaining({
        trigger_id: 'trigger-1',
        delivery_dedupe_key: 'delivery-1',
        objective_id: 'objective-1',
        source_revision: 3,
      }),
    ]);
  });

  it('links a later trigger to the existing Objective and advances the hash chain', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());

    await expect(journal.admit(admission({ dedupe: 'delivery-2', revision: 4 })))
      .resolves.toEqual({ admission_id: 'trigger-2' });

    expect(journal.events).toHaveLength(2);
    expect(journal.events[1]).toMatchObject({
      seq: 2,
      aggregate_id: 'objective-1',
      causation_id: 'trigger-2',
      previous_hash: 'hash-1',
      hash: 'hash-2',
      payload: {
        type: 'trigger.accepted',
        trigger: {
          trigger_id: 'trigger-2',
          objective_id: 'objective-1',
          status: 'accepted',
        },
      },
    });
    expect(Object.keys(journal.state.objectives)).toEqual(['objective-1']);
    expect(journal.state.objectives['objective-1']?.admitted_source_revision).toBe(4);
    expect(Object.keys(journal.state.triggers)).toEqual(['trigger-1', 'trigger-2']);
  });

  it('dedupes exact transport redelivery without allocating IDs or appending an event', async () => {
    const journal = deterministicJournal();
    const first = await journal.admit(admission({ requirements: [requirement('terminal')] }));

    const duplicate = await journal.admit(
      admission({ requirements: [requirement('terminal')] }),
    );

    expect(duplicate).toEqual(first);
    expect(journal.events).toHaveLength(1);
  });

  it('rejects reuse of a delivery dedupe key for different admission content', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());

    await expect(journal.admit(admission({ revision: 4 }))).rejects.toThrow(
      'delivery_dedupe_key already identifies a different admission',
    );
    expect(journal.events).toHaveLength(1);
  });

  it('unions compatible requirements while preserving their first-seen order', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({ requirements: [requirement('terminal')] }));

    await journal.admit(admission({
      dedupe: 'delivery-2',
      revision: 4,
      requirements: [requirement('terminal'), requirement('verified')],
    }));

    expect(journal.state.objectives['objective-1']?.completion.requirements).toEqual([
      requirement('terminal'),
      requirement('verified'),
    ]);
  });

  it('rejects conflicting content for an existing requirement ID', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({ requirements: [requirement('terminal')] }));

    await expect(journal.admit(admission({
      dedupe: 'delivery-2',
      revision: 4,
      requirements: [requirement('terminal', 'failed')],
    }))).rejects.toThrow('requirement terminal conflicts with the existing contract');
    expect(journal.events).toHaveLength(1);
  });

  it('records a higher-revision cancellation control without mutating the canonical completion contract', async () => {
    const journal = deterministicJournal();
    const completion = [requirement('terminal', 'complete')];
    await journal.admit(admission({ requirements: completion, revision: 7 }));

    await expect(journal.admit(admission({
      dedupe: 'delivery-cancel', revision: 8,
      requirements: [requirement('terminal', 'cancel')],
      termination_intent: 'cancel',
    }))).resolves.toEqual({ admission_id: 'trigger-2' });

    expect(Object.keys(journal.state.objectives)).toEqual(['objective-1']);
    expect(journal.state.objectives['objective-1']).toMatchObject({
      state: 'accepted',
      admitted_source_revision: 8,
      completion: { requirements: completion },
    });
    expect(journal.state.triggers['trigger-2']).toMatchObject({ objective_id: 'objective-1', status: 'accepted', termination_intent: 'cancel' });
  });

  it('rejects a later trigger that changes the Objective delivery binding', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({ delivery: 'im-thread-1' }));

    await expect(journal.admit(admission({
      dedupe: 'delivery-2',
      revision: 4,
      delivery: 'im-thread-2',
    }))).rejects.toThrow('delivery binding conflicts with the existing Objective');
    expect(journal.events).toHaveLength(1);
  });

  it('records an older revision as stale without moving the Objective revision backward', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({ revision: 5 }));

    const receipt = await journal.admit(admission({ dedupe: 'delivery-2', revision: 4 }));

    expect(receipt).toEqual({ admission_id: 'trigger-2' });
    expect(journal.state.triggers['trigger-2']).toMatchObject({ status: 'stale' });
    expect(journal.state.objectives['objective-1']?.admitted_source_revision).toBe(5);
  });

  it.each([
    ['empty delivery dedupe key', { delivery_dedupe_key: ' ' }],
    ['negative revision', { source_revision: -1 }],
    ['fractional revision', { source_revision: 1.5 }],
    ['unsafe revision', { source_revision: Number.MAX_SAFE_INTEGER + 1 }],
    ['empty authority', { canonical_subject: { ...SUBJECT, authority: '' } }],
    ['empty object type', { canonical_subject: { ...SUBJECT, object_type: '' } }],
    ['empty object ID', { canonical_subject: { ...SUBJECT, object_id: '' } }],
    ['empty organization ID', { canonical_subject: { ...SUBJECT, organization_id: '' } }],
  ])('rejects %s before appending', async (_name, override) => {
    const journal = deterministicJournal();
    const invalid = { ...admission(), ...override } as ObjectiveAdmissionV1;

    await expect(journal.admit(invalid)).rejects.toThrow();
    expect(journal.events).toHaveLength(0);
  });

  it('rejects empty IDs returned by an injected factory before publication', async () => {
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: () => '',
      hash_event: () => 'hash-1',
    });

    await expect(journal.admit(admission())).rejects.toThrow('objective_id must be non-empty');
    expect(journal.events).toHaveLength(0);
    expect(journal.state.seq).toBe(0);
  });

  it('treats prototype-named IDs and delivery dedupe keys as ordinary own keys', async () => {
    const counters = { objective: 0, trigger: 0, event: 0 };
    const ids = {
      objective: ['constructor'],
      trigger: ['toString', 'trigger-2'],
      event: ['hasOwnProperty', 'event-2'],
    } as const;
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: (kind) => ids[kind][counters[kind]++]!,
      hash_event: (event) => `hash-${event.seq}`,
    });

    const first = await journal.admit(admission({ dedupe: 'toString' }));
    const duplicate = await journal.admit(admission({ dedupe: 'toString' }));
    const second = await journal.admit(admission({ dedupe: 'constructor', revision: 4 }));

    expect(first).toEqual({ admission_id: 'toString' });
    expect(duplicate).toEqual(first);
    expect(second).toEqual({ admission_id: 'trigger-2' });
    expect(journal.events).toHaveLength(2);
    expect(Object.prototype.hasOwnProperty.call(journal.state.objectives, 'constructor')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(journal.state.triggers, 'toString')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(journal.state.event_ids, 'hasOwnProperty')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(
      journal.state.trigger_ids_by_delivery_dedupe_key,
      'constructor',
    )).toBe(true);
  });

  it('is failure-atomic when an ID factory throws and accepts the next admission', async () => {
    let fail = true;
    const counters = { objective: 0, trigger: 0, event: 0 };
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: (kind) => {
        if (fail) {
          fail = false;
          throw new Error('injected ID failure');
        }
        return `${kind}-${++counters[kind]}`;
      },
      hash_event: (event) => `hash-${event.seq}`,
    });

    await expect(journal.admit(admission())).rejects.toThrow('injected ID failure');
    expect(journal.events).toHaveLength(0);
    expect(journal.state).toMatchObject({ seq: 0, hash: null });

    await expect(journal.admit(admission())).resolves.toEqual({ admission_id: 'trigger-1' });
    expect(journal.events).toHaveLength(1);
    expect(journal.state.seq).toBe(1);
  });

  it('is failure-atomic when a hash factory throws and accepts the next admission', async () => {
    let fail = true;
    const counters = { objective: 0, trigger: 0, event: 0 };
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: (kind) => `${kind}-${++counters[kind]}`,
      hash_event: (event) => {
        if (fail) {
          fail = false;
          throw new Error('injected hash failure');
        }
        return `hash-${event.seq}`;
      },
    });

    await expect(journal.admit(admission())).rejects.toThrow('injected hash failure');
    expect(journal.events).toHaveLength(0);
    expect(journal.state).toMatchObject({ seq: 0, hash: null });

    await expect(journal.admit(admission())).resolves.toEqual({ admission_id: 'trigger-2' });
    expect(journal.events).toHaveLength(1);
    expect(journal.state.seq).toBe(1);
  });

  it('prevents hash callback mutation atomically and accepts the next admission', async () => {
    let attack = true;
    const counters = { objective: 0, trigger: 0, event: 0 };
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: (kind) => `${kind}-${++counters[kind]}`,
      hash_event: (event) => {
        if (attack) {
          attack = false;
          (event as { seq: number }).seq = 999;
        }
        return `hash-${event.seq}`;
      },
    });

    await expect(journal.admit(admission())).rejects.toThrow(TypeError);
    expect(journal.events).toHaveLength(0);
    expect(journal.state).toMatchObject({ seq: 0, hash: null });

    await expect(journal.admit(admission())).resolves.toEqual({ admission_id: 'trigger-2' });
    expect(journal.events[0]).toMatchObject({ seq: 1, hash: 'hash-1' });
    expect(journal.state.seq).toBe(1);
  });

  it('does not publish reducer rejection and accepts a later admission', async () => {
    const counters = { objective: 0, trigger: 0, event: 0 };
    const eventIds = ['event-1', 'event-1', 'event-2'];
    const journal = new ExecutionJournal({
      journal_id: 'journal-1',
      create_id: (kind) => kind === 'event'
        ? eventIds[counters.event++]!
        : `${kind}-${++counters[kind]}`,
      hash_event: (event) => `hash-${event.seq}`,
    });
    await journal.admit(admission());
    const stateBeforeFailure = journal.state;
    const eventsBeforeFailure = journal.events;

    await expect(journal.admit(admission({ dedupe: 'delivery-2', revision: 4 }))).rejects.toThrow(
      'event_id event-1 already exists',
    );
    expect(journal.state).toBe(stateBeforeFailure);
    expect(journal.events).toBe(eventsBeforeFailure);
    expect(journal.state.objectives['objective-1']?.admitted_source_revision).toBe(3);

    await expect(journal.admit(admission({ dedupe: 'delivery-3', revision: 5 }))).resolves.toEqual({
      admission_id: 'trigger-3',
    });
    expect(journal.events.map((event) => event.event_id)).toEqual(['event-1', 'event-2']);
    expect(journal.state).toMatchObject({ seq: 2, hash: 'hash-2' });
  });

  it('serializes concurrent admissions so the canonical Objective is created once', async () => {
    const journal = deterministicJournal();

    const receipts = await Promise.all([
      journal.admit(admission({ dedupe: 'delivery-1', revision: 3 })),
      journal.admit(admission({ dedupe: 'delivery-2', revision: 4 })),
    ]);

    expect(receipts).toEqual([
      { admission_id: 'trigger-1' },
      { admission_id: 'trigger-2' },
    ]);
    expect(Object.keys(journal.state.objectives)).toEqual(['objective-1']);
    expect(journal.events.map((event) => event.payload.type)).toEqual([
      'objective.admitted',
      'trigger.accepted',
    ]);
  });

  it('snapshots admission input before queued processing can observe caller mutation', async () => {
    const journal = deterministicJournal();
    const input = admission({ requirements: [requirement('terminal')] });
    const pending = journal.admit(input);
    const mutableSubject = input.canonical_subject as { object_id: string };
    const mutableRequirements = input.completion_contract.requirements as CompletionRequirementV1[];

    mutableSubject.object_id = 'mutated-task';
    mutableRequirements.push(requirement('injected'));
    await pending;

    expect(journal.state.objectives['objective-1']?.subject.object_id).toBe('task-1');
    expect(journal.state.objectives['objective-1']?.completion.requirements).toEqual([
      requirement('terminal'),
    ]);
  });

  it('publishes deeply frozen state records that cannot mutate authority', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({ requirements: [requirement('terminal')] }));
    const objective = journal.state.objectives['objective-1']!;

    expect(Object.isFrozen(journal.state)).toBe(true);
    expect(Object.isFrozen(objective)).toBe(true);
    expect(Object.isFrozen(objective.completion.requirements)).toBe(true);
    expect(() => {
      (objective as { state: string }).state = 'failed';
    }).toThrow(TypeError);

    expect(journal.state.objectives['objective-1']?.state).toBe('accepted');
    expect(journal.state.seq).toBe(1);
  });

  it('publishes deeply frozen event payloads that cannot mutate authority', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());
    const event = journal.events[0]!;

    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.payload)).toBe(true);
    expect(() => {
      if (event.payload.type === 'objective.admitted') {
        (event.payload.objective as { state: string }).state = 'failed';
      }
    }).toThrow(TypeError);

    expect(journal.state.objectives['objective-1']?.state).toBe('accepted');
    expect(journal.events[0]?.hash).toBe('hash-1');
  });

  it('exposes a frozen readonly event list that cannot accept forged events', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());

    expect(Object.isFrozen(journal.events)).toBe(true);
    expect(() => {
      (journal.events as unknown[]).push({ forged: true });
    }).toThrow(TypeError);

    expect(journal.events).toHaveLength(1);
    expect(journal.state.seq).toBe(1);
  });

  it('keeps authoritative storage private from property injection attacks', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());
    const attacked = journal as unknown as Record<string, unknown>;

    attacked._state = { forged: true };
    attacked._events = [];
    attacked.options = {
      journal_id: 'forged-journal',
      create_id: () => 'forged-id',
      hash_event: () => 'forged-hash',
    };
    attacked.admissionQueue = Promise.resolve();

    await journal.admit(admission({ dedupe: 'delivery-2', revision: 4 }));

    expect(journal.state).toMatchObject({ seq: 2, hash: 'hash-2' });
    expect(journal.events).toHaveLength(2);
    expect(journal.events[1]).toMatchObject({
      journal_id: 'journal-1',
      event_id: 'event-2',
      causation_id: 'trigger-2',
    });
  });

  it('rejects a CompletionRequirement for a different canonical subject', async () => {
    const journal = deterministicJournal();
    const crossSubject = {
      ...requirement('terminal'),
      subject: { ...SUBJECT, object_id: 'task-2' },
    };

    await expect(journal.admit(admission({ requirements: [crossSubject] }))).rejects.toThrow(
      'completion requirement subject must equal canonical_subject',
    );
    expect(journal.events).toHaveLength(0);
  });

  it.each([
    ['older', 4],
    ['equal', 5],
  ])('records a %s revision stale without merging new or conflicting requirements', async (
    _name,
    revision,
  ) => {
    const journal = deterministicJournal();
    await journal.admit(admission({
      revision: 5,
      requirements: [requirement('terminal')],
    }));

    await expect(journal.admit(admission({
      dedupe: `delivery-${revision}`,
      revision,
      requirements: [
        requirement('terminal', 'failed'),
        requirement('must-not-merge'),
      ],
    }))).resolves.toEqual({ admission_id: 'trigger-2' });

    expect(journal.state.triggers['trigger-2']?.status).toBe('stale');
    expect(journal.state.objectives['objective-1']?.admitted_source_revision).toBe(5);
    expect(journal.state.objectives['objective-1']?.completion.requirements).toEqual([
      requirement('terminal'),
    ]);
  });

  it('lets a no-delivery scan merge requirements while preserving the Objective binding', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission({
      delivery: 'im-thread-1',
      requirements: [requirement('terminal')],
    }));

    await journal.admit(admission({
      dedupe: 'scan-1',
      revision: 4,
      requirements: [requirement('terminal'), requirement('verified')],
    }));

    expect(journal.state.objectives['objective-1']?.completion).toMatchObject({
      delivery_binding_ref: 'im-thread-1',
      requirements: [requirement('terminal'), requirement('verified')],
    });
    expect(journal.state.triggers['trigger-2']).not.toHaveProperty('delivery_binding_ref');
  });

  it('lets the first non-empty delivery establish an unbound Objective binding', async () => {
    const journal = deterministicJournal();
    await journal.admit(admission());

    await journal.admit(admission({
      dedupe: 'delivery-2',
      revision: 4,
      delivery: 'im-thread-1',
    }));

    expect(journal.state.objectives['objective-1']?.completion.delivery_binding_ref).toBe(
      'im-thread-1',
    );
    expect(journal.state.triggers['trigger-1']).not.toHaveProperty('delivery_binding_ref');
    expect(journal.state.triggers['trigger-2']?.delivery_binding_ref).toBe('im-thread-1');
  });
});
