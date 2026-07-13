import {
  evidenceVerifierHandleSnapshot,
  resolveVerifierSource,
  runEvidenceVerifierExclusive,
  type EvidenceAttestationAuthority,
  type EvidenceVerifierHandle,
  type ResolvedEvidenceSourceV1,
} from './evidence_authority.js';
import {
  immutableClone,
  progressEvidenceNoveltyKey,
  type EvidenceSourceProvenanceV1,
  type ExecutionEventEnvelopeV1,
  type ExecutionState,
  type ProgressEvidenceKindV1,
  type ProgressEvidenceV1,
  type TurnProgressRecordV1,
  type UnhashedExecutionEventEnvelopeV1,
} from './model.js';
import type { AuthoritativeEvidenceEventDraftV1 } from './journal.js';

export interface ProgressEvidenceCandidateV1 {
  readonly version: 1;
  readonly progress_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly source: EvidenceSourceProvenanceV1;
}

export interface FinishTurnProgressV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly evidence_ids: readonly string[];
}

export interface EvidenceJournalPort {
  readonly state: ExecutionState;
  appendAuthoritativeEvidenceEvent(
    authority: EvidenceAttestationAuthority,
    event: UnhashedExecutionEventEnvelopeV1,
  ): Promise<ExecutionEventEnvelopeV1>;
  commitAuthoritativeEvidenceEvent(
    authority: EvidenceAttestationAuthority,
    draft: AuthoritativeEvidenceEventDraftV1,
  ): Promise<ExecutionEventEnvelopeV1>;
}

export interface ProgressTrackerOptions {
  readonly journal: EvidenceJournalPort;
  readonly verifier: EvidenceVerifierHandle;
  readonly create_event_id: () => string;
}

const KINDS: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
];

export class ProgressTracker {
  readonly #journal: EvidenceJournalPort;
  readonly #authority: EvidenceAttestationAuthority;
  readonly #verifier: EvidenceVerifierHandle;
  readonly #createEventId: () => string;

  constructor(options: ProgressTrackerOptions) {
    assertExactRecord(options, ['journal', 'verifier', 'create_event_id'], 'progress tracker options');
    if (typeof options.create_event_id !== 'function') throw new Error('create_event_id must be a function');
    const verifier = evidenceVerifierHandleSnapshot(options.verifier);
    this.#journal = options.journal;
    this.#authority = verifier.authority;
    this.#verifier = options.verifier;
    this.#createEventId = options.create_event_id;
  }

  attest(candidateInput: ProgressEvidenceCandidateV1): Promise<ProgressEvidenceV1> {
    let candidate: ProgressEvidenceCandidateV1;
    try {
      candidate = normalizeCandidate(candidateInput);
    } catch (error) {
      return Promise.reject(error);
    }
    return runEvidenceVerifierExclusive(this.#verifier, async () => {
      const existing = this.#journal.state.progress_evidence_by_id[candidate.progress_id];
      if (existing !== undefined) {
        if (sameCandidate(existing, candidate)) return existing;
        throw new Error('progress_id already identifies different evidence');
      }
      const eventId = this.#createEventId();
      assertNonEmpty(eventId, 'event_id');
      const resolved = resolveVerifierSource(this.#verifier, this.#journal.state, candidate.source);
      if (resolved.objective_id !== candidate.objective_id || resolved.run_id !== candidate.run_id) {
        throw new Error('resolved progress source does not match candidate Objective/Run');
      }
      const evidence = deriveProgressEvidence(
        candidate,
        resolved,
        evidenceVerifierHandleSnapshot(this.#verifier),
      );
      const event = await this.#journal.commitAuthoritativeEvidenceEvent(this.#authority, {
        event_id: eventId,
        aggregate_id: candidate.objective_id,
        causation_id: candidate.source.receipt_id,
        payload: { type: 'progress.evidence_attested', evidence },
      });
      return (event.payload as { type: 'progress.evidence_attested'; evidence: ProgressEvidenceV1 }).evidence;
    });
  }

  finish_turn(inputValue: FinishTurnProgressV1): Promise<TurnProgressRecordV1> {
    let input: FinishTurnProgressV1;
    try {
      input = normalizeFinishTurn(inputValue);
    } catch (error) {
      return Promise.reject(error);
    }
    return runEvidenceVerifierExclusive(this.#verifier, async () => {
      const existing = this.#journal.state.turn_progress_by_turn_id[input.turn_id];
      if (existing !== undefined) {
        if (existing.objective_id === input.objective_id
            && existing.run_id === input.run_id
            && sameStrings(existing.evidence_ids, input.evidence_ids)) return existing;
        throw new Error('turn_id already identifies different progress input');
      }
      const run = this.#journal.state.runs[input.run_id];
      if (run === undefined || run.objective_id !== input.objective_id) {
        throw new Error('finish_turn references invalid Objective/Run');
      }
      const finishedTurn = this.#journal.state.finished_turns_by_turn_id[input.turn_id];
      if (finishedTurn === undefined || finishedTurn.objective_id !== input.objective_id
          || finishedTurn.run_id !== input.run_id) {
        throw new Error('finish_turn requires matching durable turn.finished outcome');
      }
      const evidence = input.evidence_ids.map((id) => {
        const item = this.#journal.state.progress_evidence_by_id[id];
        if (item === undefined || item.objective_id !== input.objective_id
            || item.run_id !== input.run_id) {
          throw new Error(`finish_turn evidence ${id} is not authoritative for this Objective/Run`);
        }
        return item;
      });
      const seen = new Set(
        this.#journal.state.progress_novelty_keys_by_objective_id[input.objective_id] ?? [],
      );
      const novel = [...new Set(
        evidence.map(progressEvidenceNoveltyKey).filter((key) => !seen.has(key)),
      )].sort();
      const prior = this.#journal.state.no_progress_streak_by_run_id[input.run_id] ?? 0;
      const streak = novel.length > 0 ? 0 : Math.min(2, prior + 1);
      const progress = immutableClone<Omit<TurnProgressRecordV1, 'journal_seq'>>({
        ...input,
        novel_evidence_keys: novel,
        novel_evidence_count: novel.length,
        no_progress_streak: streak,
        stop_reason: streak >= 2 ? 'no_progress' : null,
        authority_fingerprint_sha256:
          evidenceVerifierHandleSnapshot(this.#verifier).authority_fingerprint_sha256,
      });
      const eventId = this.#createEventId();
      assertNonEmpty(eventId, 'event_id');
      const event = await this.#journal.commitAuthoritativeEvidenceEvent(this.#authority, {
        event_id: eventId,
        aggregate_id: input.objective_id,
        causation_id: input.turn_id,
        payload: { type: 'turn.progress_finished', progress },
      });
      return (event.payload as { type: 'turn.progress_finished'; progress: TurnProgressRecordV1 }).progress;
    });
  }
}

function normalizeCandidate(value: unknown): ProgressEvidenceCandidateV1 {
  assertPlainJson(value, 'progress candidate');
  assertExactRecord(value, ['version', 'progress_id', 'objective_id', 'run_id', 'source'], 'progress candidate');
  if (value.version !== 1) throw new Error('progress candidate.version must be 1');
  for (const key of ['progress_id', 'objective_id', 'run_id']) assertNonEmpty(value[key], `progress candidate.${key}`);
  normalizeSource(value.source);
  return immutableClone(value as unknown as ProgressEvidenceCandidateV1);
}

function normalizeFinishTurn(value: unknown): FinishTurnProgressV1 {
  assertPlainJson(value, 'finish_turn');
  assertExactRecord(value, ['version', 'objective_id', 'run_id', 'turn_id', 'evidence_ids'], 'finish_turn');
  if (value.version !== 1) throw new Error('finish_turn.version must be 1');
  for (const key of ['objective_id', 'run_id', 'turn_id']) assertNonEmpty(value[key], `finish_turn.${key}`);
  assertExactArray(value.evidence_ids, 'finish_turn.evidence_ids');
  value.evidence_ids.forEach((id, index) => assertNonEmpty(id, `evidence_ids[${index}]`));
  if (new Set(value.evidence_ids).size !== value.evidence_ids.length) {
    throw new Error('finish_turn.evidence_ids must be unique');
  }
  return immutableClone(value as unknown as FinishTurnProgressV1);
}

function normalizeSource(value: unknown): EvidenceSourceProvenanceV1 {
  assertExactRecord(value, ['event_id', 'journal_seq', 'event_family', 'receipt_id'], 'source');
  assertNonEmpty(value.event_id, 'source.event_id');
  assertNonnegativeInteger(value.journal_seq, 'source.journal_seq');
  assertNonEmpty(value.event_family, 'source.event_family');
  assertNonEmpty(value.receipt_id, 'source.receipt_id');
  return immutableClone(value as unknown as EvidenceSourceProvenanceV1);
}

function sameCandidate(evidence: ProgressEvidenceV1, candidate: ProgressEvidenceCandidateV1): boolean {
  return evidence.progress_id === candidate.progress_id
    && evidence.objective_id === candidate.objective_id
    && evidence.run_id === candidate.run_id
    && JSON.stringify(evidence.source) === JSON.stringify(candidate.source);
}

function deriveProgressEvidence(
  candidate: ProgressEvidenceCandidateV1,
  resolved: ResolvedEvidenceSourceV1,
  verifier: ReturnType<typeof evidenceVerifierHandleSnapshot>,
): Omit<ProgressEvidenceV1, 'journal_seq'> {
  if (!KINDS.includes(resolved.kind as ProgressEvidenceKindV1) || resolved.progress_semantics === null) {
    throw new Error('resolver did not produce progress evidence semantics');
  }
  const kind = resolved.kind as ProgressEvidenceKindV1;
  const common = {
    version: 1 as const, progress_id: candidate.progress_id,
    objective_id: candidate.objective_id, run_id: candidate.run_id,
    verifier_id: verifier.verifier_id, kind,
    fingerprint_domain: resolved.resolver_id,
    fingerprint_version: resolved.resolver_version,
    fingerprint_sha256: resolved.fingerprint_sha256,
    proof_key: resolved.proof_key,
    source: candidate.source,
    authority_fingerprint_sha256: verifier.authority_fingerprint_sha256,
  };
  const semantics = resolved.progress_semantics;
  switch (kind) {
    case 'objective_transition':
      assertExactRecord(semantics, ['from_state', 'to_state', 'transition_revision'], 'objective transition semantics');
      assertNonEmpty(semantics.from_state, 'from_state'); assertNonEmpty(semantics.to_state, 'to_state');
      assertNonnegativeInteger(semantics.transition_revision, 'transition_revision');
      return immutableClone({ ...common, from_state: semantics.from_state, to_state: semantics.to_state, transition_revision: semantics.transition_revision });
    case 'step_transition':
      assertExactRecord(semantics, ['step_id', 'from_state', 'to_state', 'step_revision'], 'step transition semantics');
      for (const key of ['step_id', 'from_state', 'to_state']) assertNonEmpty(semantics[key], key);
      assertNonnegativeInteger(semantics.step_revision, 'step_revision');
      return immutableClone({ ...common, step_id: semantics.step_id, from_state: semantics.from_state, to_state: semantics.to_state, step_revision: semantics.step_revision });
    case 'external_version':
      assertExactRecord(semantics, ['external_domain', 'external_subject', 'source_revision'], 'external version semantics');
      assertNonEmpty(semantics.external_domain, 'external_domain'); assertNonEmpty(semantics.external_subject, 'external_subject');
      assertNonnegativeInteger(semantics.source_revision, 'source_revision');
      return immutableClone({ ...common, external_domain: semantics.external_domain, external_subject: semantics.external_subject, source_revision: semantics.source_revision });
    case 'artifact_ref':
      assertExactRecord(semantics, ['artifact_ref', 'content_sha256'], 'artifact semantics');
      assertNonEmpty(semantics.artifact_ref, 'artifact_ref'); assertSha(semantics.content_sha256, 'content_sha256');
      return immutableClone({ ...common, artifact_ref: semantics.artifact_ref, content_sha256: semantics.content_sha256 });
    case 'verification_receipt':
    case 'required_delivery_receipt':
      assertExactRecord(semantics, [], 'receipt progress semantics');
      return immutableClone({ ...common, receipt_id: resolved.receipt_id });
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
}

function assertExactRecord(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
  assertRecord(value, field);
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
    throw new Error(`${field} must be an exact plain object`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} has an invalid shape`);
  }
}

function assertPlainJson(value: unknown, field: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (Array.isArray(value)) {
    assertExactArray(value, field);
    if (seen.has(value)) throw new Error(`${field} contains a cycle`);
    seen.add(value);
    if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`${field} must be a dense JSON array`);
    }
    value.forEach((entry, index) => assertPlainJson(entry, `${field}[${index}]`, seen));
    seen.delete(value);
    return;
  }
  assertRecord(value, field);
  if (seen.has(value)) throw new Error(`${field} contains a cycle`);
  seen.add(value);
  assertExactRecord(value, Object.keys(value), field);
  if (Object.hasOwn(value, '__proto__')) throw new Error(`${field} contains __proto__`);
  for (const [key, nested] of Object.entries(value)) assertPlainJson(nested, `${field}.${key}`, seen);
  seen.delete(value);
}

function assertExactArray(value: unknown, field: string): asserts value is any[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be an exact dense array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) throw new Error(`${field}[${index}] must be an enumerable data property`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key !== 'length' && !/^(0|[1-9]\d*)$/.test(key)) throw new Error(`${field} has unknown array key ${key}`);
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
}
function assertNonnegativeInteger(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${field} must be a nonnegative safe integer`);
}
function assertPositiveInteger(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive safe integer`);
}
function assertSha(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error(`${field} must be lowercase SHA-256`);
}
