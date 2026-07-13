import { createHash } from 'node:crypto';

import type { AppManifest, CommandManifest, ManagedAdapterStatusOutcome, ManagedCommandRegistration, ManagedExternalProtocolV1, ManagedExternalReservation, ManagedReservationOutcome } from './types.js';
import type { CommandReceipt, InvocationEnvelopeV1, InvocationOutcome, ReconciliationOutcome } from '../runtime/execution_contract.js';

class ManagedRegistrationError extends Error {
  constructor(message: string, _app_id: string) { super(message); }
}
const ENVELOPE_KEYS = [
  'attempt', 'call_id', 'deadline_at', 'fence_token', 'idempotency_key',
  'objective_id', 'run_id', 'turn_id', 'version',
] as const;

export function validateManagedRegistration(
  app_id: string,
  command: CommandManifest,
  host: AppManifest['host'] | 'in-process' | 'child-process',
): void {
  const managed = command.managed;
  if (!managed) return;
  assertExactKeys(managed, ['declaration', 'external', 'readonly'], 'managed registration');
  const declaration = managed.declaration;
  assertExactKeys(
    declaration,
    ['effect', 'idempotency', 'reconciliation', 'sensitive_paths'],
    'managed declaration',
  );
  if (declaration.sensitive_paths !== undefined &&
      (!Array.isArray(declaration.sensitive_paths) ||
       declaration.sensitive_paths.some((path) => typeof path !== 'string'))) {
    throw new ManagedRegistrationError(`command '${command.name}' has invalid sensitive_paths`, app_id);
  }
  if (host !== 'in-process') {
    throw new ManagedRegistrationError(
      `command '${command.name}' has a managed handler but host '${host}' cannot carry it`,
      app_id,
    );
  }
  const lanes = Number(typeof managed.readonly === 'function') + Number(managed.external !== undefined);
  if (lanes !== 1) {
    throw new ManagedRegistrationError(
      `command '${command.name}' must provide exactly one managed implementation lane`,
      app_id,
    );
  }
  if (declaration.effect === 'read') {
    if (command.readonly !== true || declaration.idempotency !== 'intrinsic' ||
        declaration.reconciliation !== 'none' || typeof managed.readonly !== 'function' ||
        managed.external !== undefined) {
      throw new ManagedRegistrationError(
        `command '${command.name}' has an inconsistent managed readonly declaration`, app_id,
      );
    }
    return;
  }
  if (declaration.effect !== 'external' || command.readonly === true ||
      declaration.idempotency !== 'keyed' || declaration.reconciliation !== 'status_lookup' ||
      managed.readonly !== undefined || managed.external === undefined) {
    throw new ManagedRegistrationError(
      `command '${command.name}' has an inconsistent managed external declaration`, app_id,
    );
  }
  const adapter = managed.external;
  if (typeof adapter.reserve !== 'function' || typeof adapter.invoke !== 'function' ||
      typeof adapter.status !== 'function') {
    throw new ManagedRegistrationError(
      `command '${command.name}' external adapter lacks reserve/invoke/status`, app_id,
    );
  }
  validateExternalProtocol(adapter.protocol, app_id, command.name);
}

/** Snapshot the audited boundary without freezing an adapter's private mutable state. */
export function lockManagedRegistration(
  registration: ManagedCommandRegistration,
): ManagedCommandRegistration {
  const declaration = Object.freeze({
    ...registration.declaration,
    ...(registration.declaration.sensitive_paths === undefined
      ? {}
      : { sensitive_paths: Object.freeze([...registration.declaration.sensitive_paths]) }),
  });
  if (registration.readonly) {
    return Object.freeze({ declaration, readonly: registration.readonly });
  }
  const adapter = registration.external;
  if (!adapter) return Object.freeze({ declaration });
  const external = Object.freeze({
    protocol: Object.freeze({ ...adapter.protocol }),
    reserve: adapter.reserve.bind(adapter),
    invoke: adapter.invoke.bind(adapter),
    status: adapter.status.bind(adapter),
  });
  return Object.freeze({ declaration, external });
}

function validateExternalProtocol(
  protocol: ManagedExternalProtocolV1,
  app_id: string,
  command: string,
): void {
  try {
    assertExactKeys(protocol, [
      'request_digest', 'reservation', 'retention', 'status_consistency',
      'terminal_receipts', 'version',
    ], 'managed external protocol');
  } catch (error) {
    throw new ManagedRegistrationError(error instanceof Error ? error.message : String(error), app_id);
  }
  if (protocol.version !== 1 || protocol.reservation !== 'atomic' ||
      protocol.request_digest !== 'sha256' || protocol.status_consistency !== 'linearizable' ||
      protocol.terminal_receipts !== 'immutable' || protocol.retention !== 'no_expiry') {
    throw new ManagedRegistrationError(
      `command '${command}' external adapter does not declare the complete V1 protocol`, app_id,
    );
  }
}

export async function executeManagedRegistration(
  app_id: string,
  command: string,
  registration: ManagedCommandRegistration,
  args: unknown,
  envelopeValue: InvocationEnvelopeV1,
): Promise<InvocationOutcome> {
  const envelope = cloneEnvelope(envelopeValue);
  const immutableArgs = cloneFrozen(args, 'managed args');
  if (registration.declaration.effect === 'read') {
    const handler = registration.readonly;
    if (!handler) throw new Error(`managed readonly handler unavailable: ${app_id}.${command}`);
    return freezeOutcome({ kind: 'receipt', receipt: validateReceipt(
      await handler(immutableArgs, envelope), envelope.call_id,
    ) });
  }

  const adapter = registration.external;
  if (!adapter) throw new Error(`managed external adapter unavailable: ${app_id}.${command}`);
  const request_sha256 = managedRequestDigest(`${app_id}.${command}`, immutableArgs, envelope);
  const reservation = freezeReservation({
    call_id: envelope.call_id,
    idempotency_key: envelope.idempotency_key,
    request_sha256,
  });
  const reserved = validateReservationOutcome(await adapter.reserve(reservation), reservation);
  if (reserved.kind === 'conflict') {
    throw new Error('managed external idempotency conflict: key is bound to another digest or call_id');
  }
  if (reserved.kind === 'existing') {
    let rawStatus: ManagedAdapterStatusOutcome;
    try {
      rawStatus = await adapter.status(reservation);
    } catch (error) {
      return freezeOutcome({
        kind: 'uncertain',
        reason: `external adapter status failed after existing reservation: ${errorMessage(error)}`,
        safe_to_retry: false,
      });
    }
    const status = validateStatusOutcome(rawStatus, envelope.call_id);
    return invocationFromExistingStatus(status);
  }
  const invocation = freezeInvocation({ args: immutableArgs, envelope, request_sha256 });
  let rawOutcome: InvocationOutcome;
  try {
    rawOutcome = await adapter.invoke(invocation);
  } catch (error) {
    return freezeOutcome({
      kind: 'uncertain',
      reason: `external adapter invoke failed after reservation: ${errorMessage(error)}`,
      safe_to_retry: false,
    });
  }
  return validateInvocationOutcome(rawOutcome, envelope.call_id);
}

export async function reconcileManagedRegistration(
  app_id: string,
  command: string,
  registration: ManagedCommandRegistration,
  args: unknown,
  envelopeValue: InvocationEnvelopeV1,
): Promise<ReconciliationOutcome> {
  const envelope = cloneEnvelope(envelopeValue);
  const immutableArgs = cloneFrozen(args, 'managed args');
  if (registration.declaration.effect === 'read') {
    const handler = registration.readonly;
    if (!handler) throw new Error(`managed readonly handler unavailable: ${app_id}.${command}`);
    return freezeReconciliation({ kind: 'receipt', receipt: validateReceipt(
      await handler(immutableArgs, envelope), envelope.call_id,
    ) });
  }
  const adapter = registration.external;
  if (!adapter) throw new Error(`managed external adapter unavailable: ${app_id}.${command}`);
  const request_sha256 = managedRequestDigest(`${app_id}.${command}`, immutableArgs, envelope);
  const statusRequest = freezeReservation({
    call_id: envelope.call_id,
    idempotency_key: envelope.idempotency_key,
    request_sha256,
  });
  let rawStatus: ManagedAdapterStatusOutcome;
  try {
    rawStatus = await adapter.status(statusRequest);
  } catch (error) {
    return freezeReconciliation({
      kind: 'unknown',
      reason: `external adapter status failed after dispatch: ${errorMessage(error)}`,
      safe_to_retry: false,
    });
  }
  const status = validateStatusOutcome(rawStatus, envelope.call_id);
  switch (status.kind) {
    case 'receipt': return freezeReconciliation(status);
    case 'pending': return freezeReconciliation({ kind: 'pending', safe_to_retry: false });
    case 'not_found': return freezeReconciliation({
      kind: 'unknown',
      reason: 'adapter record not found after external dispatch',
      safe_to_retry: false,
    });
    case 'conflict': throw new Error('managed external status conflict for request digest or call_id');
  }
}

function cloneEnvelope(value: InvocationEnvelopeV1): InvocationEnvelopeV1 {
  assertExactKeys(value, [...ENVELOPE_KEYS], 'InvocationEnvelopeV1');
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
  const parsed = new Date(value.deadline_at);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value.deadline_at) {
    throw new Error('InvocationEnvelopeV1.deadline_at must be a canonical ISO timestamp');
  }
  return cloneFrozen(value, 'InvocationEnvelopeV1') as InvocationEnvelopeV1;
}

function managedRequestDigest(
  full_name: string,
  args: unknown,
  envelope: InvocationEnvelopeV1,
): string {
  const stableRequest = {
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
  return createHash('sha256').update(canonicalJson(stableRequest), 'utf8').digest('hex');
}

function validateReceipt(value: CommandReceipt, call_id: string): CommandReceipt {
  if (!isRecord(value)) throw new Error('managed receipt must be an object');
  if (value.kind === 'succeeded') {
    assertExactKeys(value, ['call_id', 'kind', 'result'], 'managed succeeded receipt');
    if (value.call_id !== call_id) throw new Error('managed receipt.call_id does not match envelope');
    return cloneFrozen(value, 'managed succeeded receipt') as CommandReceipt;
  }
  if (value.kind === 'rejected') {
    assertExactKeys(value, ['call_id', 'error', 'kind'], 'managed rejected receipt');
    if (value.call_id !== call_id) throw new Error('managed receipt.call_id does not match envelope');
    if (typeof value.error !== 'string' || value.error.length === 0) {
      throw new Error('managed rejected receipt.error must be non-empty');
    }
    return cloneFrozen(value, 'managed rejected receipt') as CommandReceipt;
  }
  throw new Error('managed receipt.kind is invalid');
}

function validateReservationOutcome(
  value: ManagedReservationOutcome,
  expected: ManagedExternalReservation,
): ManagedReservationOutcome {
  if (!isRecord(value) || !['reserved', 'existing', 'conflict'].includes(String(value.kind))) {
    throw new Error('managed reservation outcome.kind is invalid');
  }
  assertExactKeys(value, ['call_id', 'idempotency_key', 'kind', 'request_sha256'], 'reservation outcome');
  if (value.call_id !== expected.call_id || value.idempotency_key !== expected.idempotency_key) {
    throw new Error('managed reservation outcome is not call/idempotency bound');
  }
  if (value.kind !== 'conflict' && value.request_sha256 !== expected.request_sha256) {
    throw new Error('managed reservation outcome digest does not match request');
  }
  return cloneFrozen(value, 'reservation outcome') as ManagedReservationOutcome;
}

function validateInvocationOutcome(value: InvocationOutcome, call_id: string): InvocationOutcome {
  if (!isRecord(value)) throw new Error('managed invocation outcome must be an object');
  if (value.kind === 'receipt') {
    assertExactKeys(value, ['kind', 'receipt'], 'managed invocation outcome');
    return freezeOutcome({ kind: 'receipt', receipt: validateReceipt(value.receipt, call_id) });
  }
  if (value.kind === 'uncertain') {
    assertExactKeys(value, ['kind', 'reason', 'safe_to_retry'], 'managed invocation outcome');
    if (typeof value.reason !== 'string' || value.reason.length === 0 || value.safe_to_retry !== false) {
      throw new Error('managed uncertain outcome is invalid');
    }
    return freezeOutcome(value);
  }
  throw new Error('managed invocation outcome.kind is invalid');
}

function validateStatusOutcome(
  value: ManagedAdapterStatusOutcome,
  call_id: string,
): ManagedAdapterStatusOutcome {
  if (!isRecord(value)) throw new Error('managed status outcome must be an object');
  if (value.kind === 'receipt') {
    assertExactKeys(value, ['kind', 'receipt'], 'managed status outcome');
    return cloneFrozen({ kind: 'receipt', receipt: validateReceipt(value.receipt, call_id) }, 'status');
  }
  if (value.kind === 'pending' || value.kind === 'not_found' || value.kind === 'conflict') {
    assertExactKeys(value, ['kind'], 'managed status outcome');
    return cloneFrozen(value, 'managed status outcome');
  }
  throw new Error('managed status outcome.kind is invalid');
}

function invocationFromExistingStatus(status: ManagedAdapterStatusOutcome): InvocationOutcome {
  if (status.kind === 'receipt') return freezeOutcome(status);
  if (status.kind === 'conflict') throw new Error('managed external status conflict');
  return freezeOutcome({
    kind: 'uncertain',
    reason: status.kind === 'not_found'
      ? 'adapter record not found after an existing reservation'
      : 'adapter reports an existing non-terminal dispatch',
    safe_to_retry: false,
  });
}

function freezeReservation(value: ManagedExternalReservation): ManagedExternalReservation {
  return cloneFrozen(value, 'managed external reservation');
}

function freezeInvocation(value: {
  args: unknown;
  envelope: InvocationEnvelopeV1;
  request_sha256: string;
}): typeof value {
  return cloneFrozen(value, 'managed external invocation');
}

function freezeOutcome(value: InvocationOutcome): InvocationOutcome {
  return cloneFrozen(value, 'managed invocation outcome');
}

function freezeReconciliation(value: ReconciliationOutcome): ReconciliationOutcome {
  return cloneFrozen(value, 'managed reconciliation outcome');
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
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new Error(`${label} contains a non-plain array`);
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw new Error(`${label} contains a sparse array`);
    }
    const expectedKeys = value.map((_entry, index) => String(index));
    if (!sameKeys(Reflect.ownKeys(value), expectedKeys.concat('length'))) {
      throw new Error(`${label} array contains non-JSON properties`);
    }
    if (ancestors.has(value)) throw new Error(`${label} contains a cycle`);
    ancestors.add(value);
    try {
      return `[${value.map((entry) => canonicalJson(entry, label, ancestors)).join(',')}]`;
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${label} must contain only plain JSON values`);
  }
  const keys = Object.keys(value);
  if (!sameKeys(Reflect.ownKeys(value), keys)) {
    throw new Error(`${label} object contains symbol or non-enumerable properties`);
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      throw new Error(`${label} object contains an accessor property`);
    }
  }
  if (ancestors.has(value)) throw new Error(`${label} contains a cycle`);
  ancestors.add(value);
  try {
    return `{${keys.sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson(value[key], label, ancestors)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

function sameKeys(actual: readonly PropertyKey[], expected: readonly PropertyKey[]): boolean {
  if (actual.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return actual.every((key) => expectedSet.has(key));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertExactKeys(value: unknown, allowed: readonly string[], label: string): void {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...allowed].filter((key) => value[key] !== undefined).sort();
  const unknown = actual.filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${label} has unknown key(s): ${unknown.join(', ')}`);
  if (actual.some((key) => value[key] === undefined)) {
    throw new Error(`${label} may not contain undefined fields`);
  }
  void expected;
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
