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
  progressEvidenceNoveltyKey,
  reduceExecutionEvent,
  unionCompletionContracts,
} from './model.js';
import {
  assertObservationEventMatchesAuthority,
  type ObservationAppendAuthority,
} from './observation_authority.js';
import {
  assertEvidenceEventMatchesAuthority,
  assertEvidenceEventMatchesVerifier,
  evidenceVerifierMatchesAuthority,
  isManagedEvidenceEvent,
  type EvidenceAttestationAuthority,
  type EvidenceVerifierHandle,
} from './evidence_authority.js';
import {
  assertKernelEventMatchesAuthority,
  isManagedKernelEvent,
  kernelHandleMatchesAuthority,
  kernelHandleScope,
  scopeForEvent,
  type KernelScopedHandle,
  type KernelHandleKind,
  type KernelBlockerProjectionHandle,
  type KernelExecutionAuthority,
  type KernelProgressFinalizerHandle,
  type KernelTurnFinishHandle,
} from './kernel_authority.js';
import type {
  AttestedEvidenceV1,
  ExecutionEventEnvelopeV1,
  ExecutionState,
  ObjectiveRecord,
  ProgressEvidenceV1,
  TurnProgressRecordV1,
  TriggerRecord,
  UnhashedExecutionEventEnvelopeV1,
  RunState,
  StopReason,
  ObjectiveState,
} from './model.js';

export type AuthoritativeEvidenceEventDraftV1 = {
  readonly event_id: string;
  readonly aggregate_id: string;
  readonly causation_id: string;
  readonly payload:
    | { readonly type: 'completion.evidence_attested'; readonly evidence: Omit<AttestedEvidenceV1, 'journal_seq'> }
    | { readonly type: 'progress.evidence_attested'; readonly evidence: Omit<ProgressEvidenceV1, 'journal_seq'> };
};

export type ExecutionIdKind = 'objective' | 'trigger' | 'event';

export interface KernelEventDraftV1 {
  readonly event_id: string;
  readonly aggregate_id: string;
  readonly causation_id: string;
  readonly payload: Record<string, unknown>;
}

export interface KernelTerminalCommitV1 {
  readonly event_id: string;
  readonly objective_event_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly run_state: Extract<RunState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
  readonly objective_state: Extract<ObjectiveState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
  readonly stop_reason: StopReason;
  readonly objective_disposition: 'terminal' | 'retryable';
  readonly expected_journal_seq: number;
  readonly expected_journal_hash: string;
}

export interface ExecutionJournalOptions {
  journal_id: string;
  create_id: (kind: ExecutionIdKind) => string;
  hash_event: (event: UnhashedExecutionEventEnvelopeV1) => string;
  initial_events?: readonly ExecutionEventEnvelopeV1[];
  persist_event?: (
    event: ExecutionEventEnvelopeV1,
    nextState: ExecutionState,
  ) => Promise<void>;
  observation_authority?: ObservationAppendAuthority;
  evidence_authority?: EvidenceAttestationAuthority;
  kernel_authority?: KernelExecutionAuthority;
}

export class ExecutionJournal {
  #events: readonly ExecutionEventEnvelopeV1[] = Object.freeze([]);
  #state: ExecutionState = createExecutionState();
  #operationQueue: Promise<void> = Promise.resolve();
  readonly #options: ExecutionJournalOptions;

  constructor(options: ExecutionJournalOptions) {
    assertNonEmpty(options.journal_id, 'journal_id');
    this.#options = Object.freeze({ ...options });
    const initialEvents = options.initial_events ?? [];
    for (const event of initialEvents) {
      const immutableEvent = immutableClone(event);
      assertObservationEventMatchesAuthority(immutableEvent, options.observation_authority);
      assertEvidenceEventMatchesAuthority(immutableEvent, options.evidence_authority, this.#state);
      assertKernelEventMatchesAuthority(immutableEvent, options.kernel_authority);
      this.#state = reduceExecutionEvent(this.#state, immutableEvent);
      this.#events = Object.freeze([...this.#events, immutableEvent]);
    }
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
    const result = this.#operationQueue.then(() => this.admitSerialized(admissionSnapshot));
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  appendEvent(
    event: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    let eventSnapshot: UnhashedExecutionEventEnvelopeV1;
    try {
      eventSnapshot = immutableClone(event);
    } catch (error) {
      return Promise.reject(error);
    }
    if (isManagedObservationEvent(eventSnapshot) || isManagedEvidenceEvent(eventSnapshot)
        || isManagedKernelEvent(eventSnapshot)) {
      return Promise.reject(new Error('managed events require an authoritative append capability'));
    }
    return this.enqueueSnapshot(eventSnapshot);
  }

  appendAuthoritativeEvent(
    authority: ObservationAppendAuthority,
    event: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    if (authority !== this.#options.observation_authority) {
      return Promise.reject(new Error('invalid authoritative append capability'));
    }
    let eventSnapshot: UnhashedExecutionEventEnvelopeV1;
    try {
      eventSnapshot = immutableClone(event);
    } catch (error) {
      return Promise.reject(error);
    }
    if (!isManagedObservationEvent(eventSnapshot)) {
      return Promise.reject(new Error('authoritative append lane only accepts managed observation events'));
    }
    try {
      assertObservationEventMatchesAuthority(eventSnapshot, authority);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueueSnapshot(eventSnapshot);
  }

  append_authoritative(
    authority: ObservationAppendAuthority,
    event: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    return this.appendAuthoritativeEvent(authority, event);
  }

  commitAuthoritativeEvidenceEvent(
    verifier: EvidenceVerifierHandle,
    draft: AuthoritativeEvidenceEventDraftV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    if (!evidenceVerifierMatchesAuthority(verifier, this.#options.evidence_authority)) {
      return Promise.reject(new Error('verifier handle does not belong to this Journal evidence authority'));
    }
    let snapshot: AuthoritativeEvidenceEventDraftV1;
    try {
      snapshot = immutableClone(draft);
    } catch (error) {
      return Promise.reject(error);
    }
    const result = this.#operationQueue.then(() => {
      const seq = this.state.seq + 1;
      const payload = {
        ...snapshot.payload,
        evidence: { ...snapshot.payload.evidence, journal_seq: seq },
      };
      const event = immutableClone<UnhashedExecutionEventEnvelopeV1>({
        format_version: EXECUTION_FORMAT_VERSION,
        journal_id: this.#options.journal_id,
        seq,
        event_id: snapshot.event_id,
        aggregate_id: snapshot.aggregate_id,
        causation_id: snapshot.causation_id,
        payload: payload as unknown as UnhashedExecutionEventEnvelopeV1['payload'],
        previous_hash: this.state.hash,
      });
      assertEvidenceEventMatchesVerifier(event, verifier, this.state);
      return this.append(event);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  commitKernelEvent(
    handle: KernelScopedHandle,
    expectedScope: KernelHandleKind,
    draft: KernelEventDraftV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    if (!kernelHandleMatchesAuthority(handle, this.#options.kernel_authority, expectedScope)) {
      return Promise.reject(new Error(`Kernel ${expectedScope} handle does not belong to this Journal authority`));
    }
    let snapshot: KernelEventDraftV1;
    try {
      assertExactDataObject(draft, ['event_id', 'aggregate_id', 'causation_id', 'payload'], 'Kernel event draft');
      assertNonEmpty(draft.event_id, 'Kernel event draft.event_id');
      assertNonEmpty(draft.aggregate_id, 'Kernel event draft.aggregate_id');
      assertNonEmpty(draft.causation_id, 'Kernel event draft.causation_id');
      if (typeof draft.payload !== 'object' || draft.payload === null || Array.isArray(draft.payload)) {
        throw new Error('Kernel event draft.payload must be an object');
      }
      if (typeof draft.payload.type !== 'string' || scopeForEvent(draft.payload.type) !== expectedScope) {
        throw new Error(`Kernel event does not belong to ${expectedScope} scope`);
      }
      snapshot = immutableClone(draft);
    } catch (error) { return Promise.reject(error); }
    const result = this.#operationQueue.then(() => {
      const seq = this.state.seq + 1;
      const fingerprint = kernelHandleScope(handle, expectedScope).authority_fingerprint_sha256;
      const payload = stampKernelPayload(snapshot.payload, fingerprint, seq);
      const event = immutableClone<UnhashedExecutionEventEnvelopeV1>({
        format_version: EXECUTION_FORMAT_VERSION,
        journal_id: this.#options.journal_id,
        seq,
        event_id: snapshot.event_id,
        aggregate_id: snapshot.aggregate_id,
        causation_id: snapshot.causation_id,
        payload: payload as unknown as UnhashedExecutionEventEnvelopeV1['payload'],
        previous_hash: this.state.hash,
      });
      assertKernelEventMatchesAuthority(event, this.#options.kernel_authority);
      return this.append(event);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  commitKernelTerminal(
    handle: KernelScopedHandle,
    input: KernelTerminalCommitV1,
  ): Promise<readonly ExecutionEventEnvelopeV1[]> {
    if (!kernelHandleMatchesAuthority(handle, this.#options.kernel_authority, 'terminal')) {
      return Promise.reject(new Error('Kernel terminal handle does not belong to this Journal authority'));
    }
    let snapshot: KernelTerminalCommitV1;
    try {
      assertExactDataObject(input, [
        'event_id', 'objective_event_id', 'objective_id', 'run_id', 'run_state',
        'objective_state', 'stop_reason', 'objective_disposition',
        'expected_journal_seq', 'expected_journal_hash',
      ], 'Kernel terminal commit');
      snapshot = immutableClone(input);
    } catch (error) { return Promise.reject(error); }
    const result = this.#operationQueue.then(async () => {
      if (this.state.seq !== snapshot.expected_journal_seq || this.state.hash !== snapshot.expected_journal_hash) {
        throw new Error('Kernel terminal cursor compare-and-swap failed');
      }
      const fingerprint = kernelHandleScope(handle, 'terminal').authority_fingerprint_sha256;
      const existingRun = this.state.runs[snapshot.run_id];
      const existingObjective = this.state.objectives[snapshot.objective_id];
      if (existingRun !== undefined && ['completed', 'failed', 'blocked', 'cancelled'].includes(existingRun.state)) {
        if (existingObjective?.terminal_run_id !== existingRun.run_id) {
          throw new Error('terminal recovery binding does not match the sealed Run');
        }
        const objectiveIsTerminal = ['completed', 'failed', 'blocked', 'cancelled']
          .includes(existingObjective.state);
        if (objectiveIsTerminal) {
          if (existingObjective.state !== existingRun.state) {
            throw new Error('terminal recovery binding does not match the sealed Run');
          }
          return Object.freeze([]);
        }
        if (existingRun.objective_disposition !== 'terminal'
            || existingRun.stop_reason !== snapshot.stop_reason
            || existingRun.state !== snapshot.run_state
            || snapshot.objective_disposition !== 'terminal'
            || snapshot.objective_state !== existingRun.state) {
          throw new Error('terminal recovery input conflicts with durable Run terminal');
        }
        const objectiveEvent = await this.append({
          format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
          seq: this.state.seq + 1, event_id: snapshot.objective_event_id,
          aggregate_id: snapshot.objective_id, causation_id: snapshot.run_id,
          payload: {
            type: 'objective.terminal', objective_id: snapshot.objective_id,
            state: snapshot.objective_state, authority_fingerprint_sha256: fingerprint,
          },
          previous_hash: this.state.hash,
        });
        return Object.freeze([objectiveEvent]);
      }
      const runEvent = await this.append({
        format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
        seq: this.state.seq + 1, event_id: snapshot.event_id,
        aggregate_id: snapshot.objective_id, causation_id: snapshot.run_id,
        payload: {
          type: 'run.terminal', run_id: snapshot.run_id, state: snapshot.run_state,
          stop_reason: snapshot.stop_reason, objective_disposition: snapshot.objective_disposition,
          authority_fingerprint_sha256: fingerprint,
        },
        previous_hash: this.state.hash,
      });
      if (snapshot.objective_disposition === 'retryable') return Object.freeze([runEvent]);
      const objectiveEvent = await this.append({
        format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
        seq: this.state.seq + 1, event_id: snapshot.objective_event_id,
        aggregate_id: snapshot.objective_id, causation_id: snapshot.run_id,
        payload: {
          type: 'objective.terminal', objective_id: snapshot.objective_id,
          state: snapshot.objective_state, authority_fingerprint_sha256: fingerprint,
        },
        previous_hash: this.state.hash,
      });
      return Object.freeze([runEvent, objectiveEvent]);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  commitTurnFinished(
    handle: KernelTurnFinishHandle,
    input: {
      readonly event_id: string;
      readonly objective_id: string;
      readonly run_id: string;
      readonly turn_id: string;
    },
  ): Promise<ExecutionEventEnvelopeV1> {
    if (!kernelHandleMatchesAuthority(handle, this.#options.kernel_authority, 'turn')) {
      return Promise.reject(new Error('turn handle does not belong to this Journal Kernel authority'));
    }
    const scope = kernelHandleScope(handle, 'turn');
    try {
      assertExactDataObject(input, ['event_id', 'objective_id', 'run_id', 'turn_id'], 'turn finish input');
      for (const field of ['event_id', 'objective_id', 'run_id', 'turn_id'] as const) {
        assertNonEmpty(input[field], `turn finish input.${field}`);
      }
    } catch (error) { return Promise.reject(error); }
    const snapshot = immutableClone(input);
    const result = this.#operationQueue.then(() => {
      const seq = this.state.seq + 1;
      const event: UnhashedExecutionEventEnvelopeV1 = {
        format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
        seq, event_id: snapshot.event_id, aggregate_id: snapshot.objective_id,
        causation_id: snapshot.turn_id,
        payload: { type: 'turn.finished', turn: {
          version: 1, objective_id: snapshot.objective_id, run_id: snapshot.run_id,
          turn_id: snapshot.turn_id, outcome: 'finished',
          authority_fingerprint_sha256: scope.authority_fingerprint_sha256,
          journal_seq: seq,
        } },
        previous_hash: this.state.hash,
      };
      assertKernelEventMatchesAuthority(event, this.#options.kernel_authority);
      return this.append(event);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  commitTurnProgressFinished(
    handle: KernelProgressFinalizerHandle,
    input: {
      readonly event_id: string;
      readonly objective_id: string;
      readonly run_id: string;
      readonly turn_id: string;
    },
  ): Promise<ExecutionEventEnvelopeV1> {
    if (!kernelHandleMatchesAuthority(handle, this.#options.kernel_authority, 'progress')) {
      return Promise.reject(new Error('progress finalizer handle does not belong to this Journal Kernel authority'));
    }
    const scope = kernelHandleScope(handle, 'progress');
    try {
      assertExactDataObject(input, ['event_id', 'objective_id', 'run_id', 'turn_id'], 'turn progress input');
      for (const field of ['event_id', 'objective_id', 'run_id', 'turn_id'] as const) {
        assertNonEmpty(input[field], `turn progress input.${field}`);
      }
    } catch (error) { return Promise.reject(error); }
    const snapshot = immutableClone(input);
    const result = this.#operationQueue.then(() => {
      const existing = this.state.turn_progress_by_turn_id[snapshot.turn_id];
      if (existing !== undefined) {
        if (existing.objective_id !== snapshot.objective_id || existing.run_id !== snapshot.run_id) {
          throw new Error('turn_id already identifies different progress input');
        }
        const event = this.#events[existing.journal_seq - 1];
        if (event === undefined || event.payload.type !== 'turn.progress_finished') {
          throw new Error('turn progress Journal index is corrupt');
        }
        return event;
      }
      const run = this.state.runs[snapshot.run_id];
      const finishedTurn = this.state.finished_turns_by_turn_id[snapshot.turn_id];
      if (run === undefined || run.objective_id !== snapshot.objective_id
          || finishedTurn === undefined || finishedTurn.objective_id !== snapshot.objective_id
          || finishedTurn.run_id !== snapshot.run_id) {
        throw new Error('turn progress requires matching durable turn.finished outcome');
      }
      const consumed = new Set(Object.values(this.state.turn_progress_by_turn_id)
        .filter((entry) => entry.objective_id === snapshot.objective_id && entry.run_id === snapshot.run_id)
        .flatMap((entry) => [...entry.evidence_ids]));
      const evidence = Object.values(this.state.progress_evidence_by_id)
        .filter((entry) => entry.objective_id === snapshot.objective_id
          && entry.run_id === snapshot.run_id && !consumed.has(entry.progress_id))
        .sort((left, right) => left.journal_seq - right.journal_seq
          || left.progress_id.localeCompare(right.progress_id));
      const seen = new Set(
        this.state.progress_novelty_keys_by_objective_id[snapshot.objective_id] ?? [],
      );
      const novel = [...new Set(evidence.map(progressEvidenceNoveltyKey)
        .filter((key) => !seen.has(key)))].sort();
      const prior = this.state.no_progress_streak_by_run_id[snapshot.run_id] ?? 0;
      const streak = novel.length > 0 ? 0 : Math.min(2, prior + 1);
      const seq = this.state.seq + 1;
      const event: UnhashedExecutionEventEnvelopeV1 = {
        format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
        seq, event_id: snapshot.event_id, aggregate_id: snapshot.objective_id,
        causation_id: snapshot.turn_id,
        payload: { type: 'turn.progress_finished', progress: {
          version: 1, objective_id: snapshot.objective_id, run_id: snapshot.run_id,
          turn_id: snapshot.turn_id, evidence_ids: evidence.map((entry) => entry.progress_id),
          novel_evidence_keys: novel, novel_evidence_count: novel.length,
          no_progress_streak: streak, stop_reason: streak >= 2 ? 'no_progress' : null,
          authority_fingerprint_sha256: scope.authority_fingerprint_sha256,
          journal_seq: seq,
        } },
        previous_hash: this.state.hash,
      };
      assertKernelEventMatchesAuthority(event, this.#options.kernel_authority);
      return this.append(event);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  projectCompletionBlockers(
    handle: KernelBlockerProjectionHandle,
    input: {
      readonly event_id: string;
      readonly objective_id: string;
      readonly pending_ids: readonly string[];
      readonly uncertain_ids: readonly string[];
      readonly approval_required_ids: readonly string[];
    },
  ): Promise<ExecutionEventEnvelopeV1> {
    if (!kernelHandleMatchesAuthority(handle, this.#options.kernel_authority, 'blocker')) {
      return Promise.reject(new Error('blocker handle does not belong to this Journal Kernel authority'));
    }
    const scope = kernelHandleScope(handle, 'blocker');
    try {
      assertExactDataObject(input, [
        'event_id', 'objective_id', 'pending_ids', 'uncertain_ids', 'approval_required_ids',
      ], 'blocker projection input');
      assertNonEmpty(input.event_id, 'blocker projection input.event_id');
      assertNonEmpty(input.objective_id, 'blocker projection input.objective_id');
      for (const field of ['pending_ids', 'uncertain_ids', 'approval_required_ids'] as const) {
        assertExactStringArray(input[field], `blocker projection input.${field}`);
      }
    } catch (error) { return Promise.reject(error); }
    const snapshot = immutableClone(input);
    const result = this.#operationQueue.then(() => {
      if (this.state.hash === null) throw new Error('cannot project blockers without Journal cursor');
      const seq = this.state.seq + 1;
      const event: UnhashedExecutionEventEnvelopeV1 = {
        format_version: EXECUTION_FORMAT_VERSION, journal_id: this.#options.journal_id,
        seq, event_id: snapshot.event_id, aggregate_id: snapshot.objective_id,
        causation_id: snapshot.objective_id,
        payload: { type: 'completion.blockers_projected', blockers: {
          version: 1, objective_id: snapshot.objective_id,
          pending_ids: snapshot.pending_ids, uncertain_ids: snapshot.uncertain_ids,
          approval_required_ids: snapshot.approval_required_ids,
          base_journal_seq: this.state.seq, base_journal_hash: this.state.hash,
          authority_fingerprint_sha256: scope.authority_fingerprint_sha256,
          journal_seq: seq,
        } },
        previous_hash: this.state.hash,
      };
      assertKernelEventMatchesAuthority(event, this.#options.kernel_authority);
      return this.append(event);
    });
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private enqueueSnapshot(
    eventSnapshot: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    const result = this.#operationQueue.then(() => this.append(eventSnapshot));
    this.#operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async admitSerialized(
    admissionInput: ObjectiveAdmissionV1,
  ): Promise<ObjectiveAdmissionReceipt> {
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
      ...(admission.termination_intent === undefined ? {} : { termination_intent: admission.termination_intent }),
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
    await this.append(unhashed);
    return { admission_id: trigger_id };
  }

  private async admitTrigger(
    admission: ObjectiveAdmissionV1,
    objective_id: string,
  ): Promise<ObjectiveAdmissionReceipt> {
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
      ? admission.termination_intent === 'cancel'
        ? objective.completion
        : unionCompletionContracts(objective.completion, admission.completion_contract)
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
      ...(admission.termination_intent === undefined ? {} : { termination_intent: admission.termination_intent }),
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
    await this.append(unhashed);
    return { admission_id: trigger_id };
  }

  private createId(kind: ExecutionIdKind, field: string): string {
    const id = this.#options.create_id(kind);
    assertNonEmpty(id, field);
    return id;
  }

  private async append(
    unhashed: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1> {
    const unpublished = immutableClone(unhashed);
    const hash = this.#options.hash_event(unpublished);
    assertNonEmpty(hash, 'hash');
    const event = immutableClone<ExecutionEventEnvelopeV1>({ ...unpublished, hash });
    const nextState = reduceExecutionEvent(this.state, event);
    await this.#options.persist_event?.(event, nextState);
    this.#events = Object.freeze([...this.#events, event]);
    this.#state = nextState;
    return event;
  }
}

function stampKernelPayload(
  payload: Record<string, unknown>,
  authority_fingerprint_sha256: string,
  journal_seq: number,
): Record<string, unknown> {
  const type = payload.type as string;
  if (type === 'run.started' || type === 'run.terminal' || type === 'objective.terminal') {
    return { ...payload, authority_fingerprint_sha256 };
  }
  const field = type === 'turn.context_committed' ? 'context'
    : type === 'approval.requested' || type === 'approval.resolved' ? 'approval'
      : type === 'kernel.control_committed' ? 'control'
        : type.startsWith('delivery.') ? 'delivery'
          : type.startsWith('command.') ? 'call' : 'turn';
  const record = payload[field];
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new Error(`Kernel event ${type} is missing ${field}`);
  }
  return {
    ...payload,
    [field]: { ...(record as Record<string, unknown>), authority_fingerprint_sha256, journal_seq },
  };
}

function isManagedObservationEvent(event: UnhashedExecutionEventEnvelopeV1): boolean {
  return event.payload.type === 'command.receipt_committed'
    || event.payload.type === 'observation.receipt_committed';
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}

function assertExactDataObject(
  value: unknown,
  keys: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length
      || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} must be an exact plain object`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}

function assertExactStringArray(value: unknown, field: string): asserts value is readonly string[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be an exact dense array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  value.forEach((item, index) => {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(`${field}[${index}] must be an enumerable data property`);
    }
    assertNonEmpty(item, `${field}[${index}]`);
  });
  if (new Set(value).size !== value.length) throw new Error(`${field} must be unique`);
}

function ownRecordValue<T>(
  records: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(records, key) ? records[key] : undefined;
}
