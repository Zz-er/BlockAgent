import { describe, expect, it } from 'vitest';

import type {
  CompletionRequirementV1,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';
import { ExecutionJournal } from '../src/journal.js';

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
});
