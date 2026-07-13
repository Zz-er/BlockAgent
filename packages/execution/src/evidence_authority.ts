import { createHash } from 'node:crypto';

import {
  immutableClone,
  type AttestedEvidenceV1,
  type CompletionEvidenceKindV1,
  type EvidenceSourceProvenanceV1,
  type ExecutionEventEnvelopeV1,
  type ExecutionState,
  type ProgressEvidenceKindV1,
  type ProgressEvidenceV1,
  type UnhashedExecutionEventEnvelopeV1,
} from './model.js';

declare const evidenceAuthorityBrand: unique symbol;

export interface EvidenceAttestationAuthority {
  readonly [evidenceAuthorityBrand]: true;
}

export interface EvidenceVerifierPolicyV1 {
  readonly completion_kinds: readonly CompletionEvidenceKindV1[];
  readonly progress_kinds: readonly ProgressEvidenceKindV1[];
}

export interface ResolvedEvidenceSourceV1 extends EvidenceSourceProvenanceV1 {
  readonly objective_id: string;
  readonly run_id: string;
  readonly source_revision: number;
  readonly fingerprint_sha256: string;
}

export interface EvidenceSourceResolutionInputV1 {
  readonly state: ExecutionState;
  readonly provenance: EvidenceSourceProvenanceV1;
}

export interface EvidenceAttestationAuthorityOptions {
  readonly verifiers: Readonly<Record<string, EvidenceVerifierPolicyV1>>;
  readonly resolve_source: (
    input: EvidenceSourceResolutionInputV1,
  ) => ResolvedEvidenceSourceV1 | undefined;
}

export interface EvidenceAuthoritySnapshotV1 {
  readonly version: 1;
  readonly verifiers: Readonly<Record<string, EvidenceVerifierPolicyV1>>;
  readonly fingerprint_sha256: string;
}

interface EvidenceAuthorityRecord {
  readonly snapshot: EvidenceAuthoritySnapshotV1;
  readonly resolveSource: EvidenceAttestationAuthorityOptions['resolve_source'];
  queue: Promise<void>;
}

const records = new WeakMap<object, EvidenceAuthorityRecord>();
const COMPLETION_KINDS: readonly CompletionEvidenceKindV1[] = [
  'delivery_receipt', 'task_terminal', 'verification_receipt',
];
const PROGRESS_KINDS: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
];

export function createEvidenceAttestationAuthority(
  options: EvidenceAttestationAuthorityOptions,
): EvidenceAttestationAuthority {
  assertPlainRecord(options, 'evidence authority options');
  assertExactKeys(options as unknown as Record<string, unknown>, ['verifiers', 'resolve_source'], 'evidence authority options');
  if (typeof options.resolve_source !== 'function') {
    throw new Error('evidence authority resolve_source must be a function');
  }
  assertPlainRecord(options.verifiers, 'evidence authority verifiers');
  const verifiers = Object.fromEntries(Object.keys(options.verifiers).sort().map((verifierId) => {
    assertNonEmpty(verifierId, 'verifier_id');
    const policy = options.verifiers[verifierId];
    assertPlainRecord(policy, `verifier ${verifierId}`);
    assertExactKeys(policy as unknown as Record<string, unknown>, ['completion_kinds', 'progress_kinds'], `verifier ${verifierId}`);
    return [verifierId, {
      completion_kinds: normalizeKinds(
        policy.completion_kinds, COMPLETION_KINDS, `verifier ${verifierId}.completion_kinds`,
      ),
      progress_kinds: normalizeKinds(
        policy.progress_kinds, PROGRESS_KINDS, `verifier ${verifierId}.progress_kinds`,
      ),
    }] as const;
  }));
  const authorityJson = JSON.stringify({ version: 1, verifiers });
  const snapshot = immutableClone({
    version: 1 as const,
    verifiers,
    fingerprint_sha256: createHash('sha256').update(authorityJson).digest('hex'),
  });
  const token = Object.create(null) as Record<string, unknown>;
  token.self = token;
  Object.freeze(token);
  records.set(token, { snapshot, resolveSource: options.resolve_source, queue: Promise.resolve() });
  return token as unknown as EvidenceAttestationAuthority;
}

export function runEvidenceAuthorityExclusive<T>(
  authority: EvidenceAttestationAuthority,
  operation: () => Promise<T>,
): Promise<T> {
  const record = authorityRecord(authority);
  const result = record.queue.then(operation);
  record.queue = result.then(() => undefined, () => undefined);
  return result;
}

export function evidenceAuthoritySnapshot(
  authority: EvidenceAttestationAuthority,
): EvidenceAuthoritySnapshotV1 {
  return authorityRecord(authority).snapshot;
}

export function assertEvidenceEventMatchesAuthority(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
  authority: EvidenceAttestationAuthority | undefined,
  state: ExecutionState,
): void {
  if (!isManagedEvidenceEvent(event)) return;
  if (authority === undefined) throw new Error('evidence replay requires attestation authority');
  const record = authorityRecord(authority);
  if (event.payload.type === 'turn.progress_finished') {
    if (event.payload.progress.authority_fingerprint_sha256
        !== record.snapshot.fingerprint_sha256) {
      throw new Error('turn progress authority snapshot fingerprint mismatch');
    }
    return;
  }
  const payload = event.payload as
    | { type: 'completion.evidence_attested'; evidence: AttestedEvidenceV1 }
    | { type: 'progress.evidence_attested'; evidence: ProgressEvidenceV1 };
  const evidence = payload.evidence;
  const policy = record.snapshot.verifiers[evidence.verifier_id];
  if (policy === undefined) throw new Error('evidence verifier is absent from authority snapshot');
  const allowed = payload.type === 'completion.evidence_attested'
    ? policy.completion_kinds.includes((evidence as AttestedEvidenceV1).kind)
    : policy.progress_kinds.includes((evidence as ProgressEvidenceV1).kind);
  if (!allowed) throw new Error('evidence verifier is not allowed for this evidence kind');
  if (evidence.authority_fingerprint_sha256 !== record.snapshot.fingerprint_sha256) {
    throw new Error('evidence authority snapshot fingerprint mismatch');
  }
  const resolved = record.resolveSource({ state, provenance: evidence.source });
  if (resolved !== undefined) validateResolvedSource(resolved);
  if (resolved === undefined
      || !sameSource(resolved, evidence.source)
      || resolved.objective_id !== evidence.objective_id
      || resolved.run_id !== evidence.run_id
      || resolved.fingerprint_sha256 !== evidence.fingerprint_sha256) {
    throw new Error('evidence source provenance is not authoritative');
  }
  if (payload.type === 'completion.evidence_attested'
      && resolved.source_revision !== payload.evidence.source_revision) {
    throw new Error('completion evidence source revision does not match provenance');
  }
  if (payload.type === 'progress.evidence_attested'
      && payload.evidence.kind === 'external_version'
      && resolved.source_revision !== payload.evidence.source_revision) {
    throw new Error('progress external version does not match provenance');
  }
}

export function isManagedEvidenceEvent(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
): boolean {
  return event.payload.type === 'completion.evidence_attested'
    || event.payload.type === 'progress.evidence_attested'
    || event.payload.type === 'turn.progress_finished';
}

function authorityRecord(authority: EvidenceAttestationAuthority): EvidenceAuthorityRecord {
  const record = records.get(authority as unknown as object);
  if (record === undefined) throw new Error('invalid evidence attestation capability');
  return record;
}

function sameSource(
  resolved: ResolvedEvidenceSourceV1,
  source: EvidenceSourceProvenanceV1,
): boolean {
  return resolved.event_id === source.event_id
    && resolved.journal_seq === source.journal_seq
    && resolved.receipt_id === source.receipt_id;
}

function normalizeKinds<T extends string>(
  value: readonly T[],
  allowed: readonly T[],
  field: string,
): readonly T[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (Object.getOwnPropertySymbols(value).length > 0
      || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be a dense data array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) {
      throw new Error(`${field}[${index}] must be an enumerable data property`);
    }
  }
  const result = value.map((kind) => {
    if (!allowed.includes(kind)) throw new Error(`${field} contains unsupported kind ${String(kind)}`);
    return kind;
  });
  if (new Set(result).size !== result.length) throw new Error(`${field} must be unique`);
  return Object.freeze([...result].sort());
}

function validateResolvedSource(value: unknown): asserts value is ResolvedEvidenceSourceV1 {
  assertPlainRecord(value, 'resolved evidence source');
  assertExactKeys(value, [
    'event_id', 'journal_seq', 'receipt_id', 'objective_id', 'run_id',
    'source_revision', 'fingerprint_sha256',
  ], 'resolved evidence source');
  for (const field of ['event_id', 'receipt_id', 'objective_id', 'run_id'] as const) {
    assertNonEmpty(value[field], `resolved evidence source.${field}`);
  }
  for (const field of ['journal_seq', 'source_revision'] as const) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 0) {
      throw new Error(`resolved evidence source.${field} must be a nonnegative safe integer`);
    }
  }
  if (typeof value.fingerprint_sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(value.fingerprint_sha256)) {
    throw new Error('resolved evidence source fingerprint must be lowercase SHA-256');
  }
}

function assertPlainRecord(value: unknown, field: string): asserts value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
    throw new Error(`${field} must be an exact plain object`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} has an invalid shape`);
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}
