import { createHash } from 'node:crypto';

import type { CompletionRequirementV1, ObjectiveSubjectV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  evidenceVerifierHandleSnapshot,
  resolveVerifierSource,
  runEvidenceVerifierExclusive,
  type EvidenceAttestationAuthority,
  type EvidenceVerifierHandle,
} from './evidence_authority.js';
import {
  immutableClone,
  type AttestedEvidenceV1,
  type EvidenceSourceProvenanceV1,
  type ExecutionState,
} from './model.js';
import type { EvidenceJournalPort } from './progress.js';
import { ExecutionJournal } from './journal.js';
import { JsonlExecutionJournal } from './jsonl_journal.js';

export interface CompletionEvidenceCandidateV1 {
  readonly version: 1;
  readonly evidence_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly requirement_id: string;
  readonly source: EvidenceSourceProvenanceV1;
}

export interface CompletionEvidenceAttestorOptions {
  readonly journal: EvidenceJournalPort;
  readonly verifier: EvidenceVerifierHandle;
  readonly create_event_id: () => string;
}

export interface CompletionBlockerV1 {
  readonly version: 1;
  readonly pending_ids: readonly string[];
  readonly uncertain_ids: readonly string[];
  readonly approval_required_ids: readonly string[];
}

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
  readonly #verifier: EvidenceVerifierHandle;
  readonly #createEventId: () => string;

  constructor(options: CompletionEvidenceAttestorOptions) {
    assertExactRecord(options, ['journal', 'verifier', 'create_event_id'], 'completion attestor options');
    if (typeof options.create_event_id !== 'function') throw new Error('create_event_id must be a function');
    const verifier = evidenceVerifierHandleSnapshot(options.verifier);
    this.#journal = options.journal;
    this.#authority = verifier.authority;
    this.#verifier = options.verifier;
    this.#createEventId = options.create_event_id;
  }

  attest(candidateInput: CompletionEvidenceCandidateV1): Promise<AttestedEvidenceV1> {
    let candidate: CompletionEvidenceCandidateV1;
    try {
      candidate = normalizeCandidate(candidateInput);
    } catch (error) {
      return Promise.reject(error);
    }
    return runEvidenceVerifierExclusive(this.#verifier, async () => {
      const existing = this.#journal.state.completion_evidence_by_id[candidate.evidence_id];
      if (existing !== undefined) {
        if (sameCandidate(existing, candidate)) return existing;
        throw new Error('evidence_id already identifies different completion evidence');
      }
      const eventId = this.#createEventId();
      assertNonEmpty(eventId, 'event_id');
      const resolved = resolveVerifierSource(this.#verifier, this.#journal.state, candidate.source);
      const objective = this.#journal.state.objectives[candidate.objective_id];
      const requirement = objective?.completion.requirements.find(
        (item) => item.requirement_id === candidate.requirement_id,
      );
      if (objective === undefined || requirement === undefined
          || resolved.objective_id !== candidate.objective_id
          || resolved.run_id !== candidate.run_id
          || resolved.kind !== requirement.kind
          || resolved.attested_state === null
          || JSON.stringify(resolved.subject) !== JSON.stringify(requirement.subject)) {
        throw new Error('resolved completion source does not match live requirement');
      }
      const verifier = evidenceVerifierHandleSnapshot(this.#verifier);
      const evidence = immutableClone<Omit<AttestedEvidenceV1, 'journal_seq'>>({
        version: 1, evidence_id: candidate.evidence_id,
        objective_id: candidate.objective_id, run_id: candidate.run_id,
        call_id: resolved.call_id, requirement_id: candidate.requirement_id,
        kind: requirement.kind, subject: resolved.subject,
        source_revision: resolved.source_revision, verifier_id: verifier.verifier_id,
        fingerprint_domain: resolved.resolver_id,
        fingerprint_version: resolved.resolver_version,
        fingerprint_sha256: resolved.fingerprint_sha256,
        proof_key: resolved.proof_key,
        attested_state: resolved.attested_state,
        source: candidate.source,
        authority_fingerprint_sha256: verifier.authority_fingerprint_sha256,
      });
      const event = await this.#journal.commitAuthoritativeEvidenceEvent(this.#authority, {
        event_id: eventId,
        aggregate_id: candidate.objective_id,
        causation_id: resolved.call_id,
        payload: { type: 'completion.evidence_attested', evidence },
      });
      return (event.payload as { type: 'completion.evidence_attested'; evidence: AttestedEvidenceV1 }).evidence;
    });
  }
}

export class CompletionGate {
  readonly #journal: ExecutionJournal | JsonlExecutionJournal;

  constructor(journal: ExecutionJournal | JsonlExecutionJournal) {
    if (!(journal instanceof ExecutionJournal) && !(journal instanceof JsonlExecutionJournal)) {
      throw new Error('CompletionGate requires a real authoritative Execution Journal');
    }
    this.#journal = journal;
  }

  evaluate(objectiveId: string): CompletionDecisionV1 {
    assertNonEmpty(objectiveId, 'objective_id');
    const state = this.#journal.state;
    const objective = state.objectives[objectiveId];
    if (objective === undefined) throw new Error('completion objective is unknown');
    if (state.hash === null) throw new Error('completion state has no authoritative Journal cursor');
    const blockerProjection = state.completion_blockers_by_objective_id[objectiveId];
    const blockers = blockerProjection !== undefined
      && blockerProjection.journal_seq === state.seq
      && blockerProjection.journal_hash === state.hash
      ? normalizeBlockers({
        version: 1,
        pending_ids: blockerProjection.pending_ids,
        uncertain_ids: blockerProjection.uncertain_ids,
        approval_required_ids: blockerProjection.approval_required_ids,
      })
      : undefined;
    const evidence = Object.values(state.completion_evidence_by_id)
      .filter((entry) => entry.objective_id === objectiveId
        && entry.run_id === objective.active_run_id)
      .sort((left, right) => left.journal_seq - right.journal_seq);
    const used = new Set<string>();
    const missing: string[] = [];
    for (const requirement of objective.completion.requirements) {
      const match = evidence.find((entry) => !used.has(entry.evidence_id)
        && matchesRequirement(
          entry, requirement, objective.subject, objective.admitted_source_revision,
          objective.completion.delivery_binding_ref,
          objective.active_run_id === undefined
            ? undefined
            : state.runs[objective.active_run_id]?.delivery_binding_ref,
        ));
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
    'version', 'evidence_id', 'objective_id', 'run_id', 'requirement_id', 'source',
  ], 'completion evidence candidate');
  if (value.version !== 1) throw new Error('completion evidence candidate.version must be 1');
  for (const field of [
    'evidence_id', 'objective_id', 'run_id', 'requirement_id',
  ]) assertNonEmpty(value[field], field);
  normalizeSource(value.source);
  return immutableClone(value as unknown as CompletionEvidenceCandidateV1);
}

function matchesRequirement(
  evidence: AttestedEvidenceV1,
  requirement: CompletionRequirementV1,
  subject: ObjectiveSubjectV1,
  admittedRevision: number,
  contractDeliveryBinding: string | undefined,
  runDeliveryBinding: string | undefined,
): boolean {
  const deliveryMatches = requirement.kind !== 'delivery_receipt'
    || (contractDeliveryBinding !== undefined
      && runDeliveryBinding !== undefined
      && contractDeliveryBinding === runDeliveryBinding
      && evidence.attested_state.kind === 'delivered'
      && evidence.attested_state.delivery_binding_ref === contractDeliveryBinding);
  return deliveryMatches
    && evidence.requirement_id === requirement.requirement_id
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
    assertExactArray(items, field);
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
  assertExactRecord(value, ['event_id', 'journal_seq', 'event_family', 'receipt_id'], 'source');
  assertNonEmpty(value.event_id, 'source.event_id');
  assertNonnegativeInteger(value.journal_seq, 'source.journal_seq');
  assertNonEmpty(value.event_family, 'source.event_family');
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
  return evidence.evidence_id === candidate.evidence_id
    && evidence.objective_id === candidate.objective_id
    && evidence.run_id === candidate.run_id
    && evidence.requirement_id === candidate.requirement_id
    && JSON.stringify(evidence.source) === JSON.stringify(candidate.source);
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
    assertExactArray(value, field);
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
