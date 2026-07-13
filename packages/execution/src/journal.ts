import type {
  ObjectiveAdmissionReceipt,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';

import {
  EXECUTION_FORMAT_VERSION,
  admissionFingerprint,
  assertCompatibleDeliveryBinding,
  canonicalObjectiveKey,
  createExecutionState,
  immutableClone,
  normalizeAdmission,
  reduceExecutionEvent,
  unionCompletionContracts,
} from './model.js';
import type {
  ExecutionEventEnvelopeV1,
  ExecutionState,
  ObjectiveRecord,
  TriggerRecord,
  UnhashedExecutionEventEnvelopeV1,
} from './model.js';

export type ExecutionIdKind = 'objective' | 'trigger' | 'event';

export interface ExecutionJournalOptions {
  journal_id: string;
  create_id: (kind: ExecutionIdKind) => string;
  hash_event: (event: UnhashedExecutionEventEnvelopeV1) => string;
}

export class ExecutionJournal {
  #events: readonly ExecutionEventEnvelopeV1[] = Object.freeze([]);
  #state: ExecutionState = createExecutionState();
  #admissionQueue: Promise<void> = Promise.resolve();
  readonly #options: ExecutionJournalOptions;

  constructor(options: ExecutionJournalOptions) {
    assertNonEmpty(options.journal_id, 'journal_id');
    this.#options = Object.freeze({ ...options });
  }

  get events(): readonly ExecutionEventEnvelopeV1[] {
    return this.#events;
  }

  get state(): ExecutionState {
    return this.#state;
  }

  admit(admission: ObjectiveAdmissionV1): Promise<ObjectiveAdmissionReceipt> {
    let admissionSnapshot: ObjectiveAdmissionV1;
    try {
      admissionSnapshot = immutableClone(admission);
    } catch (error) {
      return Promise.reject(error);
    }
    const result = this.#admissionQueue.then(() => this.admitSerialized(admissionSnapshot));
    this.#admissionQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private admitSerialized(admissionInput: ObjectiveAdmissionV1): ObjectiveAdmissionReceipt {
    const admission = normalizeAdmission(admissionInput);
    const existingTriggerId = ownRecordValue(
      this.state.trigger_ids_by_delivery_dedupe_key,
      admission.delivery_dedupe_key,
    );
    if (existingTriggerId !== undefined) {
      const existingFingerprint = ownRecordValue(
        this.state.admission_fingerprints_by_delivery_dedupe_key,
        admission.delivery_dedupe_key,
      );
      if (existingFingerprint !== admissionFingerprint(admission)) {
        throw new Error('delivery_dedupe_key already identifies a different admission');
      }
      return { admission_id: existingTriggerId };
    }

    const canonicalKey = canonicalObjectiveKey(admission.canonical_subject);
    const existingObjectiveId = ownRecordValue(
      this.state.objective_ids_by_canonical_key,
      canonicalKey,
    );
    if (existingObjectiveId !== undefined) {
      return this.admitTrigger(admission, existingObjectiveId);
    }

    const objective_id = this.createId('objective', 'objective_id');
    const trigger_id = this.#options.create_id('trigger');
    assertNonEmpty(trigger_id, 'trigger_id');
    const objective: ObjectiveRecord = {
      objective_id,
      canonical_key: canonicalKey,
      subject: admission.canonical_subject,
      admitted_source_revision: admission.source_revision,
      completion: admission.completion_contract,
      state: 'accepted',
    };
    const trigger: TriggerRecord = {
      trigger_id,
      delivery_dedupe_key: admission.delivery_dedupe_key,
      objective_id,
      source_revision: admission.source_revision,
      status: 'accepted',
      ...(admission.delivery_binding_ref === undefined
        ? {}
        : { delivery_binding_ref: admission.delivery_binding_ref }),
    };
    const unhashed: UnhashedExecutionEventEnvelopeV1 = {
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: this.#options.journal_id,
      seq: this.state.seq + 1,
      event_id: this.createId('event', 'event_id'),
      aggregate_id: objective_id,
      causation_id: trigger_id,
      payload: { type: 'objective.admitted', objective, trigger, admission },
      previous_hash: this.state.hash,
    };
    this.append(unhashed);
    return { admission_id: trigger_id };
  }

  private admitTrigger(
    admission: ObjectiveAdmissionV1,
    objective_id: string,
  ): ObjectiveAdmissionReceipt {
    const objective = ownRecordValue(this.state.objectives, objective_id);
    if (objective === undefined) throw new Error('canonical Objective index is corrupt');
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(objective.state)) {
      throw new Error('terminal Objective cannot accept another Trigger');
    }
    if (objective.terminal_run_id !== undefined) {
      throw new Error('Objective is sealed for terminal publication');
    }
    const status = admission.source_revision > objective.admitted_source_revision
      ? 'accepted'
      : 'stale';
    const completion = status === 'accepted'
      ? unionCompletionContracts(objective.completion, admission.completion_contract)
      : objective.completion;
    if (status === 'stale') {
      assertCompatibleDeliveryBinding(objective.completion, admission.completion_contract);
    }
    const trigger_id = this.createId('trigger', 'trigger_id');
    const trigger: TriggerRecord = {
      trigger_id,
      delivery_dedupe_key: admission.delivery_dedupe_key,
      objective_id,
      source_revision: admission.source_revision,
      status,
      ...(admission.delivery_binding_ref === undefined
        ? {}
        : { delivery_binding_ref: admission.delivery_binding_ref }),
    };
    const unhashed: UnhashedExecutionEventEnvelopeV1 = {
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: this.#options.journal_id,
      seq: this.state.seq + 1,
      event_id: this.createId('event', 'event_id'),
      aggregate_id: objective_id,
      causation_id: trigger_id,
      payload: { type: 'trigger.accepted', trigger, admission, completion },
      previous_hash: this.state.hash,
    };
    this.append(unhashed);
    return { admission_id: trigger_id };
  }

  private createId(kind: ExecutionIdKind, field: string): string {
    const id = this.#options.create_id(kind);
    assertNonEmpty(id, field);
    return id;
  }

  private append(unhashed: UnhashedExecutionEventEnvelopeV1): void {
    const unpublished = immutableClone(unhashed);
    const hash = this.#options.hash_event(unpublished);
    assertNonEmpty(hash, 'hash');
    const event = immutableClone<ExecutionEventEnvelopeV1>({ ...unpublished, hash });
    const nextState = reduceExecutionEvent(this.state, event);
    this.#events = Object.freeze([...this.#events, event]);
    this.#state = nextState;
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}

function ownRecordValue<T>(
  records: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(records, key) ? records[key] : undefined;
}
