import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { ObjectiveSubjectV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  immutableClone,
  type AttestedEvidenceV1,
  type CompletionAttestedStateV1,
  type CompletionEvidenceKindV1,
  type EvidenceSourceProvenanceV1,
  type ExecutionEventEnvelopeV1,
  type ExecutionState,
  type ProgressEvidenceKindV1,
  type ProgressEvidenceV1,
  type UnhashedExecutionEventEnvelopeV1,
} from './model.js';

declare const authorityBrand: unique symbol;
declare const verifierHandleBrand: unique symbol;

export interface EvidenceAttestationAuthority { readonly [authorityBrand]: true }
export interface EvidenceVerifierHandle { readonly [verifierHandleBrand]: true }

export interface ResolvedEvidenceSourceV1 {
  readonly version: 1;
  readonly resolver_id: string;
  readonly resolver_version: number;
  readonly resolver_semantics_sha256: string;
  readonly event_id: string;
  readonly journal_seq: number;
  readonly event_family: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly call_id: string;
  readonly receipt_id: string;
  readonly kind: CompletionEvidenceKindV1 | ProgressEvidenceKindV1;
  readonly subject: ObjectiveSubjectV1;
  readonly source_revision: number;
  readonly attested_state: CompletionAttestedStateV1 | null;
  readonly delivery_binding_ref: string | null;
  readonly fingerprint_sha256: string;
  readonly proof_key: string;
  readonly progress_semantics: Readonly<Record<string, unknown>> | null;
}

export interface EvidenceSourceResolutionInputV1 {
  readonly state: ExecutionState;
  readonly provenance: EvidenceSourceProvenanceV1;
}

export interface EvidenceVerifierPolicyV1 {
  readonly completion_kinds: readonly CompletionEvidenceKindV1[];
  readonly progress_kinds: readonly ProgressEvidenceKindV1[];
  readonly resolver_id: string;
  readonly resolver_version: number;
  readonly resolver_semantics_sha256: string;
  readonly resolve_source: (
    input: EvidenceSourceResolutionInputV1,
  ) => ResolvedEvidenceSourceV1 | undefined;
}

export interface EvidenceAuthorityConfigurationV1 {
  readonly authority_id: string;
  readonly authority_version: number;
  readonly semantics_sha256: string;
  readonly verifiers: Readonly<Record<string, EvidenceVerifierPolicyV1>>;
}

export interface EvidenceAttestationAuthorityOptions extends EvidenceAuthorityConfigurationV1 {
  readonly accepted_history: readonly EvidenceAuthorityConfigurationV1[];
}

interface VerifierSnapshotV1 {
  readonly completion_kinds: readonly CompletionEvidenceKindV1[];
  readonly progress_kinds: readonly ProgressEvidenceKindV1[];
  readonly resolver_id: string;
  readonly resolver_version: number;
  readonly resolver_semantics_sha256: string;
}

export interface EvidenceAuthoritySnapshotV1 {
  readonly version: 1;
  readonly authority_id: string;
  readonly authority_version: number;
  readonly semantics_sha256: string;
  readonly verifiers: Readonly<Record<string, VerifierSnapshotV1>>;
  readonly fingerprint_sha256: string;
}

interface ConfigurationRecord {
  readonly snapshot: EvidenceAuthoritySnapshotV1;
  readonly policies: Readonly<Record<string, EvidenceVerifierPolicyV1>>;
}
interface AuthorityRecord {
  readonly current: ConfigurationRecord;
  readonly acceptedByFingerprint: ReadonlyMap<string, ConfigurationRecord>;
  queue: Promise<void>;
}
interface HandleRecord {
  readonly authority: EvidenceAttestationAuthority;
  readonly authorityRecord: AuthorityRecord;
  readonly verifierId: string;
  readonly policy: EvidenceVerifierPolicyV1;
}

const authorities = new WeakMap<object, AuthorityRecord>();
const handles = new WeakMap<object, HandleRecord>();
const COMPLETION_KINDS: readonly CompletionEvidenceKindV1[] = ['delivery_receipt', 'task_terminal', 'verification_receipt'];
const PROGRESS_KINDS: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
];

export function createEvidenceAttestationAuthority(
  options: EvidenceAttestationAuthorityOptions,
): EvidenceAttestationAuthority {
  assertExactRecord(options, [
    'authority_id', 'authority_version', 'semantics_sha256', 'verifiers', 'accepted_history',
  ], 'evidence authority options');
  assertExactArray(options.accepted_history, 'accepted_history');
  const current = normalizeConfiguration({
    authority_id: options.authority_id,
    authority_version: options.authority_version,
    semantics_sha256: options.semantics_sha256,
    verifiers: options.verifiers,
  }, 'current authority');
  const accepted = options.accepted_history.map((item, index) =>
    normalizeConfiguration(item, `accepted_history[${index}]`));
  const byFingerprint = new Map<string, ConfigurationRecord>();
  for (const configuration of [current, ...accepted]) {
    const fingerprint = configuration.snapshot.fingerprint_sha256;
    if (byFingerprint.has(fingerprint)) throw new Error('authority history fingerprints must be unique');
    byFingerprint.set(fingerprint, configuration);
  }
  const token = opaqueToken();
  authorities.set(token, { current, acceptedByFingerprint: byFingerprint, queue: Promise.resolve() });
  return token as unknown as EvidenceAttestationAuthority;
}

export function issueEvidenceVerifierHandle(
  authority: EvidenceAttestationAuthority,
  verifierId: string,
): EvidenceVerifierHandle {
  const record = authorityRecord(authority);
  assertNonEmpty(verifierId, 'verifier_id');
  const policy = record.current.policies[verifierId];
  if (policy === undefined) throw new Error(`authority has no verifier ${verifierId}`);
  const token = opaqueToken();
  handles.set(token, { authority, authorityRecord: record, verifierId, policy });
  return token as unknown as EvidenceVerifierHandle;
}

export function evidenceAuthoritySnapshot(
  authority: EvidenceAttestationAuthority,
): EvidenceAuthoritySnapshotV1 {
  return authorityRecord(authority).current.snapshot;
}

export function evidenceVerifierScope(handle: EvidenceVerifierHandle): {
  readonly verifier_id: string;
  readonly completion_kinds: readonly CompletionEvidenceKindV1[];
  readonly progress_kinds: readonly ProgressEvidenceKindV1[];
  readonly authority_fingerprint_sha256: string;
} {
  const record = handleRecord(handle);
  return Object.freeze({
    verifier_id: record.verifierId,
    completion_kinds: record.policy.completion_kinds,
    progress_kinds: record.policy.progress_kinds,
    authority_fingerprint_sha256: record.authorityRecord.current.snapshot.fingerprint_sha256,
  });
}

export function evidenceVerifierMatchesAuthority(
  handle: EvidenceVerifierHandle,
  authority: EvidenceAttestationAuthority | undefined,
): boolean {
  const record = handles.get(handle as unknown as object);
  return authority !== undefined && record?.authority === authority;
}

export function runEvidenceVerifierExclusive<T>(
  handle: EvidenceVerifierHandle,
  operation: () => Promise<T>,
): Promise<T> {
  const record = handleRecord(handle).authorityRecord;
  const result = record.queue.then(operation);
  record.queue = result.then(() => undefined, () => undefined);
  return result;
}

export function resolveVerifierSource(
  handle: EvidenceVerifierHandle,
  state: ExecutionState,
  provenance: EvidenceSourceProvenanceV1,
): ResolvedEvidenceSourceV1 {
  const record = handleRecord(handle);
  const resolved = record.policy.resolve_source({ state, provenance: immutableClone(provenance) });
  if (resolved === undefined) throw new Error('verifier source resolver did not resolve a trusted receipt');
  const normalized = normalizeResolvedSource(resolved);
  assertResolverMetadata(normalized, record.policy);
  assertResolvedDurableSource(normalized, state, provenance);
  if (![...record.policy.completion_kinds, ...record.policy.progress_kinds].includes(normalized.kind)) {
    throw new Error('verifier handle is not allowed for resolved evidence kind');
  }
  return normalized;
}

export function assertEvidenceEventMatchesAuthority(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
  authority: EvidenceAttestationAuthority | undefined,
  state: ExecutionState,
): void {
  if (!isManagedEvidenceEvent(event)) return;
  if (authority === undefined) throw new Error('evidence replay requires attestation authority');
  const authorityState = authorityRecord(authority);
  const managedPayload = event.payload as
    { type: 'completion.evidence_attested' | 'progress.evidence_attested'; evidence: { authority_fingerprint_sha256: string } };
  const fingerprint = managedPayload.evidence.authority_fingerprint_sha256;
  const configuration = authorityState.acceptedByFingerprint.get(fingerprint);
  if (configuration === undefined) throw new Error('evidence authority snapshot is not explicitly accepted');
  const payload = event.payload as
    | { type: 'completion.evidence_attested'; evidence: AttestedEvidenceV1 }
    | { type: 'progress.evidence_attested'; evidence: ProgressEvidenceV1 };
  const evidence = payload.evidence;
  const policy = configuration.policies[evidence.verifier_id];
  if (policy === undefined) throw new Error('evidence verifier is absent from accepted authority snapshot');
  const allowed = payload.type === 'completion.evidence_attested'
    ? policy.completion_kinds.includes((evidence as AttestedEvidenceV1).kind)
    : policy.progress_kinds.includes((evidence as ProgressEvidenceV1).kind);
  if (!allowed) throw new Error('accepted verifier is not allowed for evidence kind');
  const resolved = policy.resolve_source({ state, provenance: evidence.source });
  if (resolved === undefined) throw new Error('evidence source provenance is not authoritative');
  const normalized = normalizeResolvedSource(resolved);
  assertResolverMetadata(normalized, policy);
  assertResolvedDurableSource(normalized, state, evidence.source);
  assertEvidenceMatchesResolved(evidence, normalized);
}

export function assertEvidenceEventMatchesVerifier(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
  handle: EvidenceVerifierHandle,
  state: ExecutionState,
): void {
  if (!isManagedEvidenceEvent(event)) {
    throw new Error('verifier handle only authorizes evidence attestation events');
  }
  const record = handleRecord(handle);
  const payload = event.payload as
    | { type: 'completion.evidence_attested'; evidence: AttestedEvidenceV1 }
    | { type: 'progress.evidence_attested'; evidence: ProgressEvidenceV1 };
  if (payload.evidence.verifier_id !== record.verifierId
      || payload.evidence.authority_fingerprint_sha256
        !== record.authorityRecord.current.snapshot.fingerprint_sha256) {
    throw new Error('evidence event does not match verifier scope');
  }
  const allowed = payload.type === 'completion.evidence_attested'
    ? record.policy.completion_kinds.includes(payload.evidence.kind)
    : record.policy.progress_kinds.includes(payload.evidence.kind);
  if (!allowed) throw new Error('verifier scope does not allow evidence kind');
  const resolved = record.policy.resolve_source({ state, provenance: payload.evidence.source });
  if (resolved === undefined) throw new Error('evidence source provenance is not authoritative');
  const normalized = normalizeResolvedSource(resolved);
  assertResolverMetadata(normalized, record.policy);
  assertResolvedDurableSource(normalized, state, payload.evidence.source);
  assertEvidenceMatchesResolved(payload.evidence, normalized);
}

export function isManagedEvidenceEvent(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
): boolean {
  return event.payload.type === 'completion.evidence_attested'
    || event.payload.type === 'progress.evidence_attested';
}

function normalizeConfiguration(value: EvidenceAuthorityConfigurationV1, field: string): ConfigurationRecord {
  assertExactRecord(value, ['authority_id', 'authority_version', 'semantics_sha256', 'verifiers'], field);
  assertNonEmpty(value.authority_id, `${field}.authority_id`);
  assertPositiveInteger(value.authority_version, `${field}.authority_version`);
  assertSha(value.semantics_sha256, `${field}.semantics_sha256`);
  assertExactPlainObject(value.verifiers, `${field}.verifiers`);
  const policies: Record<string, EvidenceVerifierPolicyV1> = {};
  const snapshots: Record<string, VerifierSnapshotV1> = {};
  for (const verifierId of Object.keys(value.verifiers).sort()) {
    assertNonEmpty(verifierId, `${field}.verifier_id`);
    const policy = value.verifiers[verifierId]!;
    assertExactRecord(policy, [
      'completion_kinds', 'progress_kinds', 'resolver_id', 'resolver_version',
      'resolver_semantics_sha256', 'resolve_source',
    ], `${field}.verifiers.${verifierId}`);
    if (typeof policy.resolve_source !== 'function') throw new Error('resolver must be a function');
    const normalized: EvidenceVerifierPolicyV1 = Object.freeze({
      completion_kinds: normalizeKinds(policy.completion_kinds, COMPLETION_KINDS, 'completion_kinds'),
      progress_kinds: normalizeKinds(policy.progress_kinds, PROGRESS_KINDS, 'progress_kinds'),
      resolver_id: requiredString(policy.resolver_id, 'resolver_id'),
      resolver_version: requiredPositive(policy.resolver_version, 'resolver_version'),
      resolver_semantics_sha256: requiredSha(policy.resolver_semantics_sha256, 'resolver_semantics_sha256'),
      resolve_source: policy.resolve_source,
    });
    policies[verifierId] = normalized;
    const { resolve_source: _resolver, ...snapshot } = normalized;
    snapshots[verifierId] = snapshot;
  }
  const authority = {
    version: 1 as const, authority_id: value.authority_id,
    authority_version: value.authority_version, semantics_sha256: value.semantics_sha256,
    verifiers: snapshots,
  };
  const snapshot = immutableClone({
    ...authority,
    fingerprint_sha256: sha256(JSON.stringify(authority)),
  });
  return { snapshot, policies: Object.freeze({ ...policies }) };
}

function normalizeResolvedSource(value: unknown): ResolvedEvidenceSourceV1 {
  assertExactRecord(value, [
    'version', 'resolver_id', 'resolver_version', 'resolver_semantics_sha256',
    'event_id', 'journal_seq', 'event_family', 'objective_id', 'run_id', 'call_id',
    'receipt_id', 'kind', 'subject', 'source_revision', 'attested_state',
    'delivery_binding_ref', 'fingerprint_sha256', 'proof_key', 'progress_semantics',
  ], 'resolved evidence source');
  if (value.version !== 1) throw new Error('resolved evidence source.version must be 1');
  for (const field of [
    'resolver_id', 'event_id', 'event_family', 'objective_id', 'run_id', 'call_id',
    'receipt_id', 'proof_key',
  ]) assertNonEmpty(value[field], `resolved evidence source.${field}`);
  assertPositiveInteger(value.resolver_version, 'resolved resolver_version');
  assertSha(value.resolver_semantics_sha256, 'resolved resolver_semantics_sha256');
  assertNonnegativeInteger(value.journal_seq, 'resolved journal_seq');
  assertNonnegativeInteger(value.source_revision, 'resolved source_revision');
  assertSha(value.fingerprint_sha256, 'resolved fingerprint_sha256');
  normalizeSubject(value.subject);
  if (value.attested_state !== null) assertPlainJson(value.attested_state, 'resolved attested_state');
  if (value.delivery_binding_ref !== null) assertNonEmpty(value.delivery_binding_ref, 'resolved delivery_binding_ref');
  if (value.progress_semantics !== null) assertPlainJson(value.progress_semantics, 'resolved progress_semantics');
  return immutableClone(value as unknown as ResolvedEvidenceSourceV1);
}

function assertResolvedDurableSource(
  resolved: ResolvedEvidenceSourceV1,
  state: ExecutionState,
  provenance: EvidenceSourceProvenanceV1,
): void {
  if (resolved.event_id !== provenance.event_id || resolved.journal_seq !== provenance.journal_seq
      || resolved.event_family !== provenance.event_family || resolved.receipt_id !== provenance.receipt_id
      || state.event_seq_by_id[resolved.event_id] !== resolved.journal_seq
      || state.event_type_by_id[resolved.event_id] !== resolved.event_family) {
    throw new Error('resolved source does not match durable event provenance');
  }
  const correctFamily = resolved.kind === 'delivery_receipt'
    || resolved.kind === 'required_delivery_receipt'
    ? 'delivery.receipt_committed'
    : resolved.kind === 'task_terminal'
      ? 'command.receipt_committed'
      : resolved.kind === 'verification_receipt'
        ? 'command.receipt_committed'
        : 'command.receipt_committed';
  if (resolved.event_family !== correctFamily) {
    throw new Error(`resolved ${resolved.kind} source requires durable ${correctFamily}`);
  }
  if (resolved.event_family === 'command.receipt_committed') {
    const receipt = state.command_receipts_by_call_id[resolved.call_id];
    if (receipt === undefined || receipt.command_receipt_event_id !== resolved.event_id
        || resolved.receipt_id !== receipt.command_receipt_event_id
        || receipt.envelope.objective_id !== resolved.objective_id
        || receipt.envelope.run_id !== resolved.run_id) {
      throw new Error('resolved command receipt binding is not authoritative');
    }
  }
}

function assertEvidenceMatchesResolved(
  evidence: AttestedEvidenceV1 | ProgressEvidenceV1,
  resolved: ResolvedEvidenceSourceV1,
): void {
  if (evidence.objective_id !== resolved.objective_id || evidence.run_id !== resolved.run_id
      || evidence.kind !== resolved.kind || evidence.fingerprint_sha256 !== resolved.fingerprint_sha256
      || evidence.proof_key !== resolved.proof_key
      || evidence.fingerprint_domain !== resolved.resolver_id
      || evidence.fingerprint_version !== resolved.resolver_version
      || ('source_revision' in evidence && evidence.source_revision !== resolved.source_revision)) {
    throw new Error('committed evidence does not match resolver semantics');
  }
  if ('call_id' in evidence && (evidence.call_id !== resolved.call_id
      || !isDeepStrictEqual(evidence.subject, resolved.subject)
      || !isDeepStrictEqual(evidence.attested_state, resolved.attested_state)
      || (evidence.attested_state.kind === 'delivered'
        && evidence.attested_state.delivery_binding_ref !== resolved.delivery_binding_ref))) {
    throw new Error('completion evidence does not match resolved receipt');
  }
  if (!('call_id' in evidence)) assertProgressMatchesResolved(evidence, resolved);
}

function assertProgressMatchesResolved(
  evidence: ProgressEvidenceV1,
  resolved: ResolvedEvidenceSourceV1,
): void {
  const semantics = resolved.progress_semantics;
  if (semantics === null) throw new Error('progress evidence resolver semantics are missing');
  const matches = evidence.kind === 'objective_transition'
    ? evidence.from_state === semantics.from_state && evidence.to_state === semantics.to_state
      && evidence.transition_revision === semantics.transition_revision
    : evidence.kind === 'step_transition'
      ? evidence.step_id === semantics.step_id && evidence.from_state === semantics.from_state
        && evidence.to_state === semantics.to_state && evidence.step_revision === semantics.step_revision
      : evidence.kind === 'external_version'
        ? evidence.external_domain === semantics.external_domain
          && evidence.external_subject === semantics.external_subject
          && evidence.source_revision === semantics.source_revision
        : evidence.kind === 'artifact_ref'
          ? evidence.artifact_ref === semantics.artifact_ref
            && evidence.content_sha256 === semantics.content_sha256
          : evidence.receipt_id === resolved.receipt_id;
  if (!matches) throw new Error('progress evidence does not match resolved semantic proof');
}

function assertResolverMetadata(resolved: ResolvedEvidenceSourceV1, policy: EvidenceVerifierPolicyV1): void {
  if (resolved.resolver_id !== policy.resolver_id || resolved.resolver_version !== policy.resolver_version
      || resolved.resolver_semantics_sha256 !== policy.resolver_semantics_sha256) {
    throw new Error('resolved evidence metadata does not match configured resolver semantics');
  }
}

function normalizeKinds<T extends string>(value: readonly T[], allowed: readonly T[], field: string): readonly T[] {
  assertExactArray(value, field);
  const result = value.map((kind) => {
    if (!allowed.includes(kind)) throw new Error(`${field} contains unsupported kind ${String(kind)}`);
    return kind;
  });
  if (new Set(result).size !== result.length) throw new Error(`${field} must be unique`);
  return Object.freeze([...result].sort());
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
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (key !== 'length' && !/^(0|[1-9]\d*)$/.test(key)) throw new Error(`${field} has unknown key ${key}`);
    if (key !== 'length' && (!descriptor.enumerable || !('value' in descriptor))) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}

function assertExactPlainObject(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
    throw new Error(`${field} must be an exact plain object`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}
function assertExactRecord(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
  assertExactPlainObject(value, field);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} has an invalid shape`);
  }
}
function normalizeSubject(value: unknown): ObjectiveSubjectV1 {
  assertExactPlainObject(value, 'resolved subject');
  const keys = Object.hasOwn(value, 'organization_id')
    ? ['authority', 'organization_id', 'object_type', 'object_id']
    : ['authority', 'object_type', 'object_id'];
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error('resolved subject has invalid shape');
  }
  keys.forEach((key) => assertNonEmpty(value[key], `resolved subject.${key}`));
  return immutableClone(value as unknown as ObjectiveSubjectV1);
}
function assertPlainJson(value: unknown, field: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (Array.isArray(value)) {
    assertExactArray(value, field); if (seen.has(value)) throw new Error(`${field} contains cycle`);
    seen.add(value); value.forEach((item, i) => assertPlainJson(item, `${field}[${i}]`, seen)); seen.delete(value); return;
  }
  assertExactPlainObject(value, field); if (seen.has(value)) throw new Error(`${field} contains cycle`);
  seen.add(value); if (Object.hasOwn(value, '__proto__')) throw new Error(`${field} contains __proto__`);
  Object.entries(value).forEach(([key, item]) => assertPlainJson(item, `${field}.${key}`, seen)); seen.delete(value);
}
function authorityRecord(value: EvidenceAttestationAuthority): AuthorityRecord {
  const record = authorities.get(value as unknown as object);
  if (record === undefined) throw new Error('invalid evidence attestation authority');
  return record;
}
function handleRecord(value: EvidenceVerifierHandle): HandleRecord {
  const record = handles.get(value as unknown as object);
  if (record === undefined) throw new Error('invalid evidence verifier handle');
  return record;
}
function opaqueToken(): Record<string, unknown> {
  const token = Object.create(null) as Record<string, unknown>; token.self = token; return Object.freeze(token);
}
function sha256(value: string): string { return createHash('sha256').update(value).digest('hex'); }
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
function requiredString(value: unknown, field: string): string { assertNonEmpty(value, field); return value; }
function requiredPositive(value: unknown, field: string): number { assertPositiveInteger(value, field); return value; }
function requiredSha(value: unknown, field: string): string { assertSha(value, field); return value; }
