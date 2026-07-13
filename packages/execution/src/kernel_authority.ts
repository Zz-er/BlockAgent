import { createHash } from 'node:crypto';
import type {
  ExecutionEventEnvelopeV1,
  UnhashedExecutionEventEnvelopeV1,
} from './model.js';

declare const kernelBrand: unique symbol;
declare const turnBrand: unique symbol;
declare const blockerBrand: unique symbol;

export interface KernelExecutionAuthority { readonly [kernelBrand]: true }
export interface KernelTurnFinishHandle { readonly [turnBrand]: true }
export interface KernelBlockerProjectionHandle { readonly [blockerBrand]: true }

export interface KernelExecutionAuthorityOptions {
  readonly authority_id: string;
  readonly authority_version: number;
  readonly semantics_sha256: string;
}

export interface KernelAuthoritySnapshotV1 extends KernelExecutionAuthorityOptions {
  readonly version: 1;
  readonly fingerprint_sha256: string;
}

interface HandleRecord { readonly authority: KernelExecutionAuthority; readonly kind: 'turn' | 'blocker' }
const roots = new WeakMap<object, KernelAuthoritySnapshotV1>();
const handles = new WeakMap<object, HandleRecord>();

export function createKernelExecutionAuthority(
  options: KernelExecutionAuthorityOptions,
): KernelExecutionAuthority {
  assertExact(options, ['authority_id', 'authority_version', 'semantics_sha256'], 'Kernel authority options');
  assertNonEmpty(options.authority_id, 'authority_id');
  if (!Number.isSafeInteger(options.authority_version) || options.authority_version <= 0) {
    throw new Error('authority_version must be a positive safe integer');
  }
  assertSha(options.semantics_sha256, 'semantics_sha256');
  const authority = { version: 1 as const, ...options };
  const snapshot = Object.freeze({
    ...authority,
    fingerprint_sha256: createHash('sha256').update(JSON.stringify(authority)).digest('hex'),
  });
  const token = opaque(); roots.set(token, snapshot);
  return token as unknown as KernelExecutionAuthority;
}

export function issueKernelTurnFinishHandle(
  authority: KernelExecutionAuthority,
): KernelTurnFinishHandle {
  rootSnapshot(authority);
  const token = opaque(); handles.set(token, { authority, kind: 'turn' });
  return token as unknown as KernelTurnFinishHandle;
}

export function issueKernelBlockerProjectionHandle(
  authority: KernelExecutionAuthority,
): KernelBlockerProjectionHandle {
  rootSnapshot(authority);
  const token = opaque(); handles.set(token, { authority, kind: 'blocker' });
  return token as unknown as KernelBlockerProjectionHandle;
}

export function kernelAuthoritySnapshot(
  authority: KernelExecutionAuthority,
): KernelAuthoritySnapshotV1 {
  return rootSnapshot(authority);
}

export function kernelHandleAuthority(
  handle: KernelTurnFinishHandle | KernelBlockerProjectionHandle,
  expected: 'turn' | 'blocker',
): KernelExecutionAuthority {
  const record = handles.get(handle as unknown as object);
  if (record === undefined || record.kind !== expected) throw new Error(`invalid Kernel ${expected} handle`);
  return record.authority;
}

export function isManagedKernelEvent(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
): boolean {
  return event.payload.type === 'turn.finished'
    || event.payload.type === 'completion.blockers_projected';
}

export function assertKernelEventMatchesAuthority(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
  authority: KernelExecutionAuthority | undefined,
): void {
  if (!isManagedKernelEvent(event)) return;
  if (authority === undefined) throw new Error('Kernel managed event requires Kernel authority');
  const payload = event.payload as
    | { type: 'turn.finished'; turn: { authority_fingerprint_sha256: string } }
    | { type: 'completion.blockers_projected'; blockers: { authority_fingerprint_sha256: string } };
  const fingerprint = payload.type === 'turn.finished'
    ? payload.turn.authority_fingerprint_sha256
    : payload.blockers.authority_fingerprint_sha256;
  if (fingerprint !== rootSnapshot(authority).fingerprint_sha256) {
    throw new Error('Kernel managed event authority fingerprint mismatch');
  }
}

function rootSnapshot(authority: KernelExecutionAuthority): KernelAuthoritySnapshotV1 {
  const snapshot = roots.get(authority as unknown as object);
  if (snapshot === undefined) throw new Error('invalid Kernel authority');
  return snapshot;
}
function opaque(): Record<string, unknown> {
  const value = Object.create(null) as Record<string, unknown>; value.self = value; return Object.freeze(value);
}
function assertExact(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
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
function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
}
function assertSha(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error(`${field} must be lowercase SHA-256`);
}
