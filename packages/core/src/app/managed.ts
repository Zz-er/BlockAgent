import { createHash } from 'node:crypto';

import type {
  AppHostKind,
  CommandManifest,
  ManagedAdapterDispatchOutcome,
  ManagedAdapterStatusOutcome,
  ManagedCommandCatalogEntry,
  ManagedCommandDeclaration,
  ManagedExternalAdapter,
  ManagedExternalBinding,
  ManagedExternalDispatch,
  ManagedExternalProtocolV1,
} from './types.js';
import type {
  CommandReceipt,
  InvocationEnvelopeV1,
  InvocationOutcome,
  ReconciliationOutcome,
} from '../runtime/execution_contract.js';

export type LockedManagedCommand = Readonly<{
  full_name: string;
  declaration: ManagedCommandDeclaration;
  readonly_handler?: ManagedCommandCatalogEntry['readonly'];
  external_adapter?: ManagedExternalAdapter;
}>;

const ENVELOPE_KEYS = [
  'attempt', 'call_id', 'deadline_at', 'fence_token', 'idempotency_key',
  'objective_id', 'run_id', 'turn_id', 'version',
] as const;
const BINDING_KEYS = ['call_id', 'idempotency_key', 'request_sha256'] as const;
const CONFLICT_KEYS = [
  'existing_call_id', 'existing_idempotency_key', 'existing_request_sha256',
] as const;

/** Snapshot composition-root authority before any App factory is evaluated. */
export function snapshotManagedCatalogEntry(entry: ManagedCommandCatalogEntry): LockedManagedCommand {
  assertPlainExact(entry, ['full_name', 'declaration'], ['readonly', 'external'], 'managed catalog entry');
  if (typeof entry.full_name !== 'string' || !/^[^.]+\.[^.]+$/.test(entry.full_name)) {
    throw new Error('managed catalog full_name must be an exact <app>.<command> name');
  }
  const declaration = snapshotDeclaration(entry.declaration);
  const lanes = Number(typeof entry.readonly === 'function') + Number(entry.external !== undefined);
  if (lanes !== 1) throw new Error(`managed catalog '${entry.full_name}' must define exactly one lane`);

  if (entry.readonly) {
    return Object.freeze({
      full_name: entry.full_name,
      declaration,
      readonly_handler: entry.readonly,
    });
  }
  const full_name = entry.full_name;
  const adapter = entry.external;
  if (!adapter) {
    throw new Error(`managed catalog '${full_name}' external adapter requires dispatch/status`);
  }
  const dispatch = adapter.dispatch;
  const status = adapter.status;
  if (typeof dispatch !== 'function' || typeof status !== 'function') {
    throw new Error(`managed catalog '${full_name}' external adapter requires dispatch/status`);
  }
  const external_adapter: ManagedExternalAdapter = Object.freeze({
    protocol: snapshotProtocol(adapter.protocol),
    dispatch: dispatch.bind(adapter),
    status: status.bind(adapter),
  });
  return Object.freeze({ full_name, declaration, external_adapter });
}

/** Correlate static host authority with ordinary command metadata at install. */
export function validateManagedCommand(
  record: LockedManagedCommand,
  command: CommandManifest,
  host: AppHostKind,
): void {
  if (host !== 'in-process') {
    throw new Error(`managed command '${record.full_name}' requires an in-process managed carrier`);
  }
  const declaration = record.declaration;
  if (record.readonly_handler) {
    if (declaration.effect !== 'read' || declaration.idempotency !== 'intrinsic' ||
        declaration.reconciliation !== 'none' || command.readonly !== true ||
        record.external_adapter !== undefined) {
      throw new Error(`managed command '${record.full_name}' has inconsistent readonly metadata`);
    }
    return;
  }
  if (!record.external_adapter || declaration.effect !== 'external' ||
      declaration.idempotency !== 'keyed' || declaration.reconciliation !== 'status_lookup' ||
      command.readonly === true) {
    throw new Error(`managed command '${record.full_name}' has inconsistent external metadata`);
  }
}

export async function executeManagedCommand(
  record: LockedManagedCommand,
  argsValue: unknown,
  envelopeValue: InvocationEnvelopeV1,
): Promise<InvocationOutcome> {
  const envelope = cloneEnvelope(envelopeValue);
  const args = cloneFrozen(argsValue, 'managed args');
  if (record.readonly_handler) {
    return freezeOutcome({
      kind: 'receipt',
      receipt: validateReceipt(await record.readonly_handler(args, envelope), envelope.call_id),
    });
  }

  const adapter = record.external_adapter;
  if (!adapter) throw new Error(`managed adapter unavailable: ${record.full_name}`);
  const request_sha256 = managedRequestDigest(record.full_name, args, envelope);
  const request = cloneFrozen({
    call_id: envelope.call_id,
    idempotency_key: envelope.idempotency_key,
    request_sha256,
    args,
    envelope,
  }, 'managed dispatch request') as ManagedExternalDispatch;

  let raw: ManagedAdapterDispatchOutcome;
  try {
    raw = await adapter.dispatch(request);
  } catch (error) {
    return uncertain(`external adapter dispatch failed after crossing boundary: ${errorMessage(error)}`);
  }
  let outcome: ManagedAdapterDispatchOutcome;
  try {
    outcome = validateDispatchOutcome(raw, request);
  } catch (error) {
    return uncertain(`external adapter returned malformed dispatch outcome: ${errorMessage(error)}`);
  }
  switch (outcome.kind) {
    case 'receipt': return freezeOutcome({ kind: 'receipt', receipt: outcome.receipt });
    case 'pending': return uncertain('external dispatch is pending');
    case 'conflict': return conflictReceipt(envelope.call_id);
  }
}

export async function reconcileManagedCommand(
  record: LockedManagedCommand,
  argsValue: unknown,
  envelopeValue: InvocationEnvelopeV1,
): Promise<ReconciliationOutcome> {
  const envelope = cloneEnvelope(envelopeValue);
  const args = cloneFrozen(argsValue, 'managed args');
  if (record.readonly_handler) {
    return freezeReconciliation({
      kind: 'receipt',
      receipt: validateReceipt(await record.readonly_handler(args, envelope), envelope.call_id),
    });
  }

  const adapter = record.external_adapter;
  if (!adapter) throw new Error(`managed adapter unavailable: ${record.full_name}`);
  const request = cloneFrozen({
    call_id: envelope.call_id,
    idempotency_key: envelope.idempotency_key,
    request_sha256: managedRequestDigest(record.full_name, args, envelope),
  }, 'managed status request') as ManagedExternalBinding;
  let raw: ManagedAdapterStatusOutcome;
  try {
    raw = await adapter.status(request);
  } catch (error) {
    return unknown(`external adapter status failed after dispatch: ${errorMessage(error)}`);
  }
  let outcome: ManagedAdapterStatusOutcome;
  try {
    outcome = validateStatusOutcome(raw, request);
  } catch (error) {
    return unknown(`external adapter returned malformed status outcome: ${errorMessage(error)}`);
  }
  switch (outcome.kind) {
    case 'receipt': return freezeReconciliation({ kind: 'receipt', receipt: outcome.receipt });
    case 'pending': return freezeReconciliation({ kind: 'pending', safe_to_retry: false });
    case 'not_found': return unknown('adapter record not found after external dispatch');
    case 'conflict': return freezeReconciliation(conflictReceipt(envelope.call_id));
  }
}

function snapshotDeclaration(value: ManagedCommandDeclaration): ManagedCommandDeclaration {
  assertPlainExact(
    value,
    ['effect', 'idempotency', 'reconciliation'],
    ['sensitive_paths'],
    'managed declaration',
  );
  if (!['read', 'external'].includes(value.effect) ||
      !['intrinsic', 'keyed', 'none'].includes(value.idempotency) ||
      !['status_lookup', 'none'].includes(value.reconciliation)) {
    throw new Error('managed declaration contains an invalid enum value');
  }
  let sensitive_paths: readonly string[] | undefined;
  if (value.sensitive_paths !== undefined) {
    if (!Array.isArray(value.sensitive_paths)) {
      throw new Error('managed sensitive_paths must be an array');
    }
    canonicalJson(value.sensitive_paths, 'managed sensitive_paths');
    if (value.sensitive_paths.some((path) => typeof path !== 'string')) {
      throw new Error('managed sensitive_paths must contain only strings');
    }
    sensitive_paths = Object.freeze([...value.sensitive_paths]);
  }
  return Object.freeze({
    effect: value.effect,
    idempotency: value.idempotency,
    reconciliation: value.reconciliation,
    ...(sensitive_paths === undefined ? {} : { sensitive_paths }),
  });
}

function snapshotProtocol(value: ManagedExternalProtocolV1): ManagedExternalProtocolV1 {
  assertPlainExact(value, [
    'version', 'dispatch', 'request_digest', 'status_consistency',
    'terminal_receipts', 'retention',
  ], [], 'managed external protocol');
  if (value.version !== 1 || value.dispatch !== 'atomic_reserve_and_enqueue' ||
      value.request_digest !== 'sha256' || value.status_consistency !== 'linearizable' ||
      value.terminal_receipts !== 'immutable' || value.retention !== 'no_expiry') {
    throw new Error('managed external adapter does not declare the complete V1 protocol');
  }
  return Object.freeze({ ...value });
}

function cloneEnvelope(value: InvocationEnvelopeV1): InvocationEnvelopeV1 {
  assertPlainExact(value, [...ENVELOPE_KEYS], [], 'InvocationEnvelopeV1');
  if (value.version !== 1) throw new Error('InvocationEnvelopeV1.version must be 1');
  for (const key of [
    'objective_id', 'run_id', 'turn_id', 'call_id', 'idempotency_key', 'deadline_at', 'fence_token',
  ] as const) {
    if (typeof value[key] !== 'string' || value[key].length === 0) {
      throw new Error(`InvocationEnvelopeV1.${key} must be a non-empty string`);
    }
  }
  if (!Number.isSafeInteger(value.attempt) || value.attempt < 1) {
    throw new Error('InvocationEnvelopeV1.attempt must be a positive safe integer');
  }
  const deadline = new Date(value.deadline_at);
  if (!Number.isFinite(deadline.getTime()) || deadline.toISOString() !== value.deadline_at) {
    throw new Error('InvocationEnvelopeV1.deadline_at must be a canonical ISO timestamp');
  }
  return cloneFrozen(value, 'InvocationEnvelopeV1') as InvocationEnvelopeV1;
}

/** Stable keyed-adapter digest over the durable managed command and invocation binding. */
export function managedRequestDigest(full_name: string, args: unknown, envelope: InvocationEnvelopeV1): string {
  // attempt is transport metadata. The durable call binding remains stable across redispatch.
  const request = {
    version: 1,
    command: full_name,
    args,
    objective_id: envelope.objective_id,
    run_id: envelope.run_id,
    turn_id: envelope.turn_id,
    call_id: envelope.call_id,
    idempotency_key: envelope.idempotency_key,
    deadline_at: envelope.deadline_at,
    fence_token: envelope.fence_token,
  };
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex');
}

function validateDispatchOutcome(
  value: ManagedAdapterDispatchOutcome,
  expected: ManagedExternalBinding,
): ManagedAdapterDispatchOutcome {
  assertOutcomeObject(value, 'managed dispatch outcome');
  if (value.kind === 'pending') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS], [], 'managed pending dispatch outcome');
    validateBinding(value, expected);
    return cloneFrozen(value, 'managed pending dispatch outcome');
  }
  if (value.kind === 'receipt') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS, 'receipt'], [], 'managed receipt dispatch outcome');
    validateBinding(value, expected);
    return cloneFrozen({ ...value, receipt: validateReceipt(value.receipt, expected.call_id) }, 'dispatch receipt');
  }
  if (value.kind === 'conflict') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS, ...CONFLICT_KEYS], [], 'managed conflict dispatch outcome');
    validateBinding(value, expected);
    validateConflict(value, expected);
    return cloneFrozen(value, 'managed conflict dispatch outcome');
  }
  throw new Error('managed dispatch outcome.kind is invalid');
}

function validateStatusOutcome(
  value: ManagedAdapterStatusOutcome,
  expected: ManagedExternalBinding,
): ManagedAdapterStatusOutcome {
  assertOutcomeObject(value, 'managed status outcome');
  if (value.kind === 'pending' || value.kind === 'not_found') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS], [], `managed ${value.kind} status outcome`);
    validateBinding(value, expected);
    return cloneFrozen(value, 'managed status outcome');
  }
  if (value.kind === 'receipt') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS, 'receipt'], [], 'managed receipt status outcome');
    validateBinding(value, expected);
    return cloneFrozen({ ...value, receipt: validateReceipt(value.receipt, expected.call_id) }, 'status receipt');
  }
  if (value.kind === 'conflict') {
    assertPlainExact(value, ['kind', ...BINDING_KEYS, ...CONFLICT_KEYS], [], 'managed conflict status outcome');
    validateBinding(value, expected);
    validateConflict(value, expected);
    return cloneFrozen(value, 'managed conflict status outcome');
  }
  throw new Error('managed status outcome.kind is invalid');
}

function validateBinding(value: ManagedExternalBinding, expected: ManagedExternalBinding): void {
  if (value.call_id !== expected.call_id || value.idempotency_key !== expected.idempotency_key ||
      value.request_sha256 !== expected.request_sha256) {
    throw new Error('managed adapter outcome does not echo the current request binding');
  }
}

function validateConflict(
  value: ManagedExternalBinding & {
    existing_call_id: string;
    existing_idempotency_key: string;
    existing_request_sha256: string;
  },
  expected: ManagedExternalBinding,
): void {
  if (!nonEmpty(value.existing_call_id) || value.existing_idempotency_key !== expected.idempotency_key ||
      !isSha256(value.existing_request_sha256)) {
    throw new Error('managed conflict has an invalid existing binding');
  }
  if (value.existing_request_sha256 === expected.request_sha256 &&
      value.existing_call_id !== expected.call_id) {
    throw new Error('managed conflict digest is inconsistent with its existing call binding');
  }
  if (value.existing_call_id === expected.call_id &&
      value.existing_request_sha256 === expected.request_sha256) {
    throw new Error('managed conflict contradicts the current binding');
  }
}

function validateReceipt(value: CommandReceipt, call_id: string): CommandReceipt {
  assertOutcomeObject(value, 'managed receipt');
  if (value.kind === 'succeeded') {
    assertPlainExact(value, ['kind', 'call_id', 'result'], [], 'managed succeeded receipt');
    if (value.call_id !== call_id) throw new Error('managed receipt.call_id does not match envelope');
    return cloneFrozen(value, 'managed succeeded receipt');
  }
  if (value.kind === 'rejected') {
    assertPlainExact(value, ['kind', 'call_id', 'error'], [], 'managed rejected receipt');
    if (value.call_id !== call_id || !nonEmpty(value.error)) throw new Error('managed rejected receipt is invalid');
    return cloneFrozen(value, 'managed rejected receipt');
  }
  throw new Error('managed receipt.kind is invalid');
}

function assertOutcomeObject(value: unknown, label: string): asserts value is Record<string, any> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a plain object`);
  }
}

function assertPlainExact(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): asserts value is Record<string, any> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${label} must be an Object.prototype plain object`);
  }
  const allowed = new Set([...required, ...optional]);
  const ownKeys = Reflect.ownKeys(value);
  for (const key of ownKeys) {
    if (typeof key !== 'string') throw new Error(`${label} has a symbol key`);
    if (!allowed.has(key)) throw new Error(`${label} has unknown key '${key}'`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) {
      throw new Error(`${label}.${key} must be an enumerable own data property`);
    }
    if (descriptor.value === undefined) throw new Error(`${label}.${key} may not be undefined`);
  }
  for (const key of required) {
    if (!ownKeys.includes(key)) throw new Error(`${label} is missing required key '${key}'`);
  }
}

function cloneFrozen<T>(value: T, label: string): T {
  canonicalJson(value, label);
  return deepFreeze(structuredClone(value));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function canonicalJson(
  value: unknown,
  label = 'managed value',
  ancestors: WeakSet<object> = new WeakSet(),
): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error(`${label} contains a non-canonical number`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new Error(`${label} contains a non-plain array`);
    for (let i = 0; i < value.length; i += 1) if (!(i in value)) throw new Error(`${label} contains a sparse array`);
    const expected = value.map((_entry, index) => String(index)).concat('length');
    if (!sameKeys(Reflect.ownKeys(value), expected)) throw new Error(`${label} array contains non-JSON properties`);
    return withAncestor(value, ancestors, label, () =>
      `[${value.map((entry) => canonicalJson(entry, label, ancestors)).join(',')}]`);
  }
  assertCanonicalObject(value, label);
  return withAncestor(value, ancestors, label, () => {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], label, ancestors)}`).join(',')}}`;
  });
}

function assertCanonicalObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${label} must contain only plain JSON values`);
  }
  const keys = Object.keys(value);
  if (!sameKeys(Reflect.ownKeys(value), keys)) throw new Error(`${label} contains symbol or non-enumerable properties`);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) throw new Error(`${label} contains an accessor`);
    if (descriptor.value === undefined) throw new Error(`${label}.${key} may not be undefined`);
  }
}

function withAncestor<T>(value: object, ancestors: WeakSet<object>, label: string, fn: () => T): T {
  if (ancestors.has(value)) throw new Error(`${label} contains a cycle`);
  ancestors.add(value);
  try { return fn(); } finally { ancestors.delete(value); }
}

function sameKeys(actual: readonly PropertyKey[], expected: readonly PropertyKey[]): boolean {
  const set = new Set(expected);
  return actual.length === expected.length && actual.every((key) => set.has(key));
}

function uncertain(reason: string): InvocationOutcome {
  return freezeOutcome({ kind: 'uncertain', reason, safe_to_retry: false });
}

function unknown(reason: string): ReconciliationOutcome {
  return freezeReconciliation({ kind: 'unknown', reason, safe_to_retry: false });
}

function conflictReceipt(call_id: string): { kind: 'receipt'; receipt: CommandReceipt } {
  return cloneFrozen({
    kind: 'receipt',
    receipt: {
      kind: 'rejected',
      call_id,
      error: 'idempotency key is already bound to a different managed request',
    },
  }, 'managed conflict receipt');
}

function freezeOutcome(value: InvocationOutcome): InvocationOutcome {
  return cloneFrozen(value, 'managed invocation outcome');
}

function freezeReconciliation(value: ReconciliationOutcome): ReconciliationOutcome {
  return cloneFrozen(value, 'managed reconciliation outcome');
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
