import {
  evidenceAuthoritySnapshot,
  runEvidenceAuthorityExclusive,
  type EvidenceAttestationAuthority,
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

interface ProgressCandidateCommonV1 {
  readonly version: 1;
  readonly progress_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly verifier_id: string;
  readonly fingerprint_domain: string;
  readonly fingerprint_version: number;
  readonly fingerprint_sha256: string;
  readonly source: EvidenceSourceProvenanceV1;
}

export type ProgressEvidenceCandidateV1 = ProgressCandidateCommonV1 & (
  | { readonly kind: 'objective_transition'; readonly from_state: string; readonly to_state: string }
  | { readonly kind: 'step_transition'; readonly step_id: string; readonly from_state: string; readonly to_state: string }
  | { readonly kind: 'external_version'; readonly external_domain: string; readonly external_subject: string; readonly source_revision: number }
  | { readonly kind: 'artifact_ref'; readonly artifact_ref: string; readonly artifact_revision: number }
  | { readonly kind: 'verification_receipt'; readonly receipt_id: string }
  | { readonly kind: 'required_delivery_receipt'; readonly receipt_id: string }
);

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
  readonly authority: EvidenceAttestationAuthority;
  readonly create_event_id: () => string;
}

const KINDS: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
];

export class ProgressTracker {
  readonly #journal: EvidenceJournalPort;
  readonly #authority: EvidenceAttestationAuthority;
  readonly #createEventId: () => string;

  constructor(options: ProgressTrackerOptions) {
    assertExactRecord(options, ['journal', 'authority', 'create_event_id'], 'progress tracker options');
    if (typeof options.create_event_id !== 'function') throw new Error('create_event_id must be a function');
    evidenceAuthoritySnapshot(options.authority);
    this.#journal = options.journal;
    this.#authority = options.authority;
    this.#createEventId = options.create_event_id;
  }

  attest(candidateInput: ProgressEvidenceCandidateV1): Promise<ProgressEvidenceV1> {
    let candidate: ProgressEvidenceCandidateV1;
    try {
      candidate = normalizeCandidate(candidateInput);
    } catch (error) {
      return Promise.reject(error);
    }
    return runEvidenceAuthorityExclusive(this.#authority, async () => {
      const existing = this.#journal.state.progress_evidence_by_id[candidate.progress_id];
      if (existing !== undefined) {
        if (sameCandidate(existing, candidate)) return existing;
        throw new Error('progress_id already identifies different evidence');
      }
      const eventId = this.#createEventId();
      assertNonEmpty(eventId, 'event_id');
      const evidence = immutableClone<Omit<ProgressEvidenceV1, 'journal_seq'>>({
        ...candidate,
        authority_fingerprint_sha256: evidenceAuthoritySnapshot(this.#authority).fingerprint_sha256,
      } as Omit<ProgressEvidenceV1, 'journal_seq'>);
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
    return runEvidenceAuthorityExclusive(this.#authority, async () => {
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
        stop_reason: streak === 2 && prior < 2 ? 'no_progress' : null,
        authority_fingerprint_sha256:
          evidenceAuthoritySnapshot(this.#authority).fingerprint_sha256,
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
  assertRecord(value, 'progress candidate');
  const common = [
    'version', 'progress_id', 'objective_id', 'run_id', 'verifier_id', 'kind',
    'fingerprint_domain', 'fingerprint_version', 'fingerprint_sha256', 'source',
  ];
  const variants: Record<ProgressEvidenceKindV1, readonly string[]> = {
    objective_transition: ['from_state', 'to_state'],
    step_transition: ['step_id', 'from_state', 'to_state'],
    external_version: ['external_domain', 'external_subject', 'source_revision'],
    artifact_ref: ['artifact_ref', 'artifact_revision'],
    verification_receipt: ['receipt_id'],
    required_delivery_receipt: ['receipt_id'],
  };
  if (!KINDS.includes(value.kind as ProgressEvidenceKindV1)) throw new Error('progress kind is unsupported');
  assertExactRecord(value, [...common, ...variants[value.kind as ProgressEvidenceKindV1]], 'progress candidate');
  if (value.version !== 1) throw new Error('progress candidate.version must be 1');
  for (const key of common.filter((key) => !['version', 'fingerprint_version', 'source'].includes(key))) {
    assertNonEmpty(value[key], `progress candidate.${key}`);
  }
  assertPositiveInteger(value.fingerprint_version, 'fingerprint_version');
  assertSha(value.fingerprint_sha256, 'fingerprint_sha256');
  normalizeSource(value.source);
  for (const key of variants[value.kind as ProgressEvidenceKindV1]) {
    if (key === 'source_revision' || key === 'artifact_revision') assertNonnegativeInteger(value[key], key);
    else assertNonEmpty(value[key], key);
  }
  return immutableClone(value as unknown as ProgressEvidenceCandidateV1);
}

function normalizeFinishTurn(value: unknown): FinishTurnProgressV1 {
  assertPlainJson(value, 'finish_turn');
  assertExactRecord(value, ['version', 'objective_id', 'run_id', 'turn_id', 'evidence_ids'], 'finish_turn');
  if (value.version !== 1) throw new Error('finish_turn.version must be 1');
  for (const key of ['objective_id', 'run_id', 'turn_id']) assertNonEmpty(value[key], `finish_turn.${key}`);
  if (!Array.isArray(value.evidence_ids)) throw new Error('finish_turn.evidence_ids must be an array');
  value.evidence_ids.forEach((id, index) => assertNonEmpty(id, `evidence_ids[${index}]`));
  if (new Set(value.evidence_ids).size !== value.evidence_ids.length) {
    throw new Error('finish_turn.evidence_ids must be unique');
  }
  return immutableClone(value as unknown as FinishTurnProgressV1);
}

function normalizeSource(value: unknown): EvidenceSourceProvenanceV1 {
  assertExactRecord(value, ['event_id', 'journal_seq', 'receipt_id'], 'source');
  assertNonEmpty(value.event_id, 'source.event_id');
  assertNonnegativeInteger(value.journal_seq, 'source.journal_seq');
  assertNonEmpty(value.receipt_id, 'source.receipt_id');
  return immutableClone(value as unknown as EvidenceSourceProvenanceV1);
}

function sameCandidate(evidence: ProgressEvidenceV1, candidate: ProgressEvidenceCandidateV1): boolean {
  const { authority_fingerprint_sha256: _authority, journal_seq: _seq, ...stored } = evidence;
  return JSON.stringify(stored) === JSON.stringify(candidate);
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
