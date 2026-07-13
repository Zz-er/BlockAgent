import { createHash } from 'node:crypto';

import type { CompletionRequirementV1, ObjectiveSubjectV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  evidenceAuthoritySnapshot,
  runEvidenceAuthorityExclusive,
  type EvidenceAttestationAuthority,
} from './evidence_authority.js';
import {
  immutableClone,
  type AttestedEvidenceV1,
  type CompletionAttestedStateV1,
  type CompletionEvidenceKindV1,
  type EvidenceSourceProvenanceV1,
  type ExecutionState,
} from './model.js';
import type { EvidenceJournalPort } from './progress.js';

export interface CompletionEvidenceCandidateV1 {
  readonly version: 1;
  readonly evidence_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly call_id: string;
  readonly requirement_id: string;
  readonly kind: CompletionEvidenceKindV1;
  readonly subject: ObjectiveSubjectV1;
  readonly source_revision: number;
  readonly verifier_id: string;
  readonly fingerprint_domain: string;
  readonly fingerprint_version: number;
  readonly fingerprint_sha256: string;
  readonly attested_state: CompletionAttestedStateV1;
  readonly source: EvidenceSourceProvenanceV1;
}

export interface CompletionEvidenceAttestorOptions {
  readonly journal: EvidenceJournalPort;
  readonly authority: EvidenceAttestationAuthority;
  readonly create_event_id: () => string;
}

export interface CompletionBlockerV1 {
  readonly version: 1;
  readonly pending_ids: readonly string[];
  readonly uncertain_ids: readonly string[];
  readonly approval_required_ids: readonly string[];
}

export interface CompletionStateViewOptions {
  readonly read_state: () => ExecutionState;
  readonly read_blockers: (
    state: ExecutionState,
    objectiveId: string,
  ) => CompletionBlockerV1 | undefined;
}

declare const completionStateViewBrand: unique symbol;
export interface CompletionStateView {
  readonly [completionStateViewBrand]: true;
}

interface StateViewRecord {
  readonly readState: () => ExecutionState;
  readonly readBlockers: CompletionStateViewOptions['read_blockers'];
}

const stateViews = new WeakMap<object, StateViewRecord>();

export interface CompletionDecisionV1 {
  readonly version: 1;
  readonly satisfied: boolean;
  readonly mode: 'reply' | 'task';
  readonly missing_requirement_ids: readonly string[];
  readonly blocked_by: readonly (
    | 'blocker_authority_unavailable'
    | 'pending'
    | 'uncertain'
    | 'approval_required'
    | 'empty_contract'
    | 'required_delivery_receipt_missing'
  )[];
  readonly evaluated_journal_seq: number;
  readonly evaluated_journal_hash: string;
  readonly contract_fingerprint_sha256: string;
}

export class CompletionEvidenceAttestor {
  readonly #journal: EvidenceJournalPort;
  readonly #authority: EvidenceAttestationAuthority;
  readonly #createEventId: () => string;

  constructor(options: CompletionEvidenceAttestorOptions) {
    assertExactRecord(options, ['journal', 'authority', 'create_event_id'], 'completion attestor options');
    if (typeof options.create_event_id !== 'function') throw new Error('create_event_id must be a function');
    evidenceAuthoritySnapshot(options.authority);
    this.#journal = options.journal;
    this.#authority = options.authority;
    this.#createEventId = options.create_event_id;
  }

  attest(candidateInput: CompletionEvidenceCandidateV1): Promise<AttestedEvidenceV1> {
    let candidate: CompletionEvidenceCandidateV1;
    try {
      candidate = normalizeCandidate(candidateInput);
    } catch (error) {
      return Promise.reject(error);
    }
    return runEvidenceAuthorityExclusive(this.#authority, async () => {
      const existing = this.#journal.state.completion_evidence_by_id[candidate.evidence_id];
      if (existing !== undefined) {
        if (sameCandidate(existing, candidate)) return existing;
        throw new Error('evidence_id already identifies different completion evidence');
      }
      const eventId = this.#createEventId();
      assertNonEmpty(eventId, 'event_id');
      const evidence = immutableClone<Omit<AttestedEvidenceV1, 'journal_seq'>>({
        ...candidate,
        authority_fingerprint_sha256: evidenceAuthoritySnapshot(this.#authority).fingerprint_sha256,
      });
      const event = await this.#journal.commitAuthoritativeEvidenceEvent(this.#authority, {
        event_id: eventId,
        aggregate_id: candidate.objective_id,
        causation_id: candidate.call_id,
        payload: { type: 'completion.evidence_attested', evidence },
      });
      return (event.payload as { type: 'completion.evidence_attested'; evidence: AttestedEvidenceV1 }).evidence;
    });
  }
}

export function createCompletionStateView(options: CompletionStateViewOptions): CompletionStateView {
  assertExactRecord(options, ['read_state', 'read_blockers'], 'completion state view options');
  if (typeof options.read_state !== 'function' || typeof options.read_blockers !== 'function') {
    throw new Error('completion state view readers must be functions');
  }
  const token = Object.create(null) as Record<string, unknown>;
  token.self = token;
  Object.freeze(token);
  stateViews.set(token, { readState: options.read_state, readBlockers: options.read_blockers });
  return token as unknown as CompletionStateView;
}

export class CompletionGate {
  readonly #view: StateViewRecord;

  constructor(view: CompletionStateView) {
    const record = stateViews.get(view as unknown as object);
    if (record === undefined) throw new Error('invalid completion state view capability');
    this.#view = record;
  }

  evaluate(objectiveId: string): CompletionDecisionV1 {
    assertNonEmpty(objectiveId, 'objective_id');
    const state = this.#view.readState();
    const objective = state.objectives[objectiveId];
    if (objective === undefined) throw new Error('completion objective is unknown');
    if (state.hash === null) throw new Error('completion state has no authoritative Journal cursor');
    const blockers = normalizeBlockers(this.#view.readBlockers(state, objectiveId));
    const evidence = Object.values(state.completion_evidence_by_id)
      .filter((entry) => entry.objective_id === objectiveId)
      .sort((left, right) => left.journal_seq - right.journal_seq);
    const used = new Set<string>();
    const missing: string[] = [];
    for (const requirement of objective.completion.requirements) {
      const match = evidence.find((entry) => !used.has(entry.evidence_id)
        && matchesRequirement(entry, requirement, objective.subject, objective.admitted_source_revision));
      if (match === undefined) missing.push(requirement.requirement_id);
      else used.add(match.evidence_id);
    }
    const blockedBy: CompletionDecisionV1['blocked_by'][number][] = [];
    if (blockers === undefined) blockedBy.push('blocker_authority_unavailable');
    else {
      if (blockers.pending_ids.length > 0) blockedBy.push('pending');
      if (blockers.uncertain_ids.length > 0) blockedBy.push('uncertain');
      if (blockers.approval_required_ids.length > 0) blockedBy.push('approval_required');
    }
    if (objective.completion.requirements.length === 0) blockedBy.push('empty_contract');
    if (objective.completion.mode === 'reply') {
      const deliveryRequirementIds = objective.completion.requirements
        .filter((entry) => entry.kind === 'delivery_receipt')
        .map((entry) => entry.requirement_id);
      if (deliveryRequirementIds.length === 0
          || deliveryRequirementIds.some((id) => missing.includes(id))) {
        blockedBy.push('required_delivery_receipt_missing');
      }
    }
    return immutableClone({
      version: 1,
      satisfied: missing.length === 0 && blockedBy.length === 0,
      mode: objective.completion.mode,
      missing_requirement_ids: missing,
      blocked_by: blockedBy,
      evaluated_journal_seq: state.seq,
      evaluated_journal_hash: state.hash,
      contract_fingerprint_sha256: hashCanonical(objective.completion),
    });
  }
}

function normalizeCandidate(value: unknown): CompletionEvidenceCandidateV1 {
  assertPlainJson(value, 'completion evidence candidate');
  assertExactRecord(value, [
    'version', 'evidence_id', 'objective_id', 'run_id', 'call_id', 'requirement_id',
    'kind', 'subject', 'source_revision', 'verifier_id', 'fingerprint_domain',
    'fingerprint_version', 'fingerprint_sha256', 'attested_state', 'source',
  ], 'completion evidence candidate');
  if (value.version !== 1) throw new Error('completion evidence candidate.version must be 1');
  for (const field of [
    'evidence_id', 'objective_id', 'run_id', 'call_id', 'requirement_id', 'verifier_id',
    'fingerprint_domain',
  ]) assertNonEmpty(value[field], field);
  if (!['delivery_receipt', 'task_terminal', 'verification_receipt'].includes(value.kind as string)) {
    throw new Error('completion evidence kind is unsupported');
  }
  normalizeSubject(value.subject);
  assertNonnegativeInteger(value.source_revision, 'source_revision');
  assertPositiveInteger(value.fingerprint_version, 'fingerprint_version');
  assertSha(value.fingerprint_sha256, 'fingerprint_sha256');
  normalizeSource(value.source);
  const kind = value.kind as CompletionEvidenceKindV1;
  const stateKeys = kind === 'delivery_receipt'
    ? ['kind', 'state', 'delivery_binding_ref']
    : kind === 'verification_receipt' ? ['kind', 'state', 'verdict'] : ['kind', 'state'];
  assertExactRecord(value.attested_state, stateKeys, 'attested_state');
  assertNonEmpty(value.attested_state.state, 'attested_state.state');
  const expected = kind === 'delivery_receipt' ? 'delivered'
    : kind === 'verification_receipt' ? 'verified' : 'task_terminal';
  if (value.attested_state.kind !== expected) throw new Error('attested_state kind mismatch');
  if (kind === 'delivery_receipt') assertNonEmpty(value.attested_state.delivery_binding_ref, 'delivery_binding_ref');
  if (kind === 'verification_receipt' && value.attested_state.verdict !== 'passed') {
    throw new Error('verification attestation must have passed verdict');
  }
  return immutableClone(value as unknown as CompletionEvidenceCandidateV1);
}

function matchesRequirement(
  evidence: AttestedEvidenceV1,
  requirement: CompletionRequirementV1,
  subject: ObjectiveSubjectV1,
  admittedRevision: number,
): boolean {
  return evidence.requirement_id === requirement.requirement_id
    && evidence.kind === requirement.kind
    && sameSubject(evidence.subject, subject)
    && sameSubject(evidence.subject, requirement.subject)
    && evidence.source_revision >= requirement.minimum_source_revision
    && evidence.source_revision <= admittedRevision
    && requirement.trusted_issuers.includes(evidence.verifier_id)
    && (requirement.expected_state === undefined
      || evidence.attested_state.state === requirement.expected_state);
}

function normalizeBlockers(value: CompletionBlockerV1 | undefined): CompletionBlockerV1 | undefined {
  if (value === undefined) return undefined;
  assertPlainJson(value, 'completion blockers');
  assertExactRecord(value, ['version', 'pending_ids', 'uncertain_ids', 'approval_required_ids'], 'completion blockers');
  if (value.version !== 1) throw new Error('completion blockers.version must be 1');
  const normalize = (items: readonly string[], field: string): readonly string[] => {
    if (!Array.isArray(items)) throw new Error(`${field} must be an array`);
    items.forEach((item, index) => assertNonEmpty(item, `${field}[${index}]`));
    if (new Set(items).size !== items.length) throw new Error(`${field} must be unique`);
    return Object.freeze([...items].sort());
  };
  return immutableClone({
    version: 1,
    pending_ids: normalize(value.pending_ids, 'pending_ids'),
    uncertain_ids: normalize(value.uncertain_ids, 'uncertain_ids'),
    approval_required_ids: normalize(value.approval_required_ids, 'approval_required_ids'),
  });
}

function normalizeSubject(value: unknown): ObjectiveSubjectV1 {
  assertRecord(value, 'subject');
  const keys = Object.hasOwn(value, 'organization_id')
    ? ['authority', 'organization_id', 'object_type', 'object_id']
    : ['authority', 'object_type', 'object_id'];
  assertExactRecord(value, keys, 'subject');
  keys.forEach((key) => assertNonEmpty(value[key], `subject.${key}`));
  return immutableClone(value as unknown as ObjectiveSubjectV1);
}

function normalizeSource(value: unknown): EvidenceSourceProvenanceV1 {
  assertExactRecord(value, ['event_id', 'journal_seq', 'receipt_id'], 'source');
  assertNonEmpty(value.event_id, 'source.event_id');
  assertNonnegativeInteger(value.journal_seq, 'source.journal_seq');
  assertNonEmpty(value.receipt_id, 'source.receipt_id');
  return immutableClone(value as unknown as EvidenceSourceProvenanceV1);
}

function hashCanonical(value: unknown): string {
  const canonicalize = (input: unknown): unknown => Array.isArray(input)
    ? input.map(canonicalize)
    : typeof input === 'object' && input !== null
      ? Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonicalize((input as Record<string, unknown>)[key])]))
      : input;
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function sameCandidate(evidence: AttestedEvidenceV1, candidate: CompletionEvidenceCandidateV1): boolean {
  const { authority_fingerprint_sha256: _authority, journal_seq: _seq, ...stored } = evidence;
  return JSON.stringify(stored) === JSON.stringify(candidate);
}
function sameSubject(left: ObjectiveSubjectV1, right: ObjectiveSubjectV1): boolean {
  return left.authority === right.authority && left.organization_id === right.organization_id
    && left.object_type === right.object_type && left.object_id === right.object_id;
}
function assertRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
}
function assertExactRecord(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
  assertRecord(value, field);
  if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) throw new Error(`${field} must be an exact plain object`);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) throw new Error(`${field} has an invalid shape`);
}
function assertPlainJson(value: unknown, field: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${field} contains a cycle`);
    seen.add(value);
    if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length > 0) throw new Error(`${field} must be a dense JSON array`);
    value.forEach((entry, index) => assertPlainJson(entry, `${field}[${index}]`, seen));
    seen.delete(value); return;
  }
  assertRecord(value, field);
  if (seen.has(value)) throw new Error(`${field} contains a cycle`);
  seen.add(value); assertExactRecord(value, Object.keys(value), field);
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
