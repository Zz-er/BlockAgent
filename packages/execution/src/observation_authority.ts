import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';

import {
  immutableClone,
  type CommandReceiptRecordV1,
  type ExecutionEventEnvelopeV1,
  type UnhashedExecutionEventEnvelopeV1,
} from './model.js';

const BUILTIN_CREDENTIAL_KEYS = [
  'access_token', 'api_key', 'apikey', 'authorization', 'cookie', 'credential',
  'credentials', 'password', 'refresh_token', 'secret', 'token',
] as const;

declare const authorityBrand: unique symbol;

export interface ObservationAppendAuthority {
  readonly [authorityBrand]: true;
}

export interface ObservationAuthorityOptions {
  managed_declarations: Readonly<Record<string, ManagedCommandDeclaration>>;
  host_credential_denylist?: readonly string[];
}

export interface ObservationAuthoritySnapshot {
  readonly managed_declarations: Readonly<Record<string, ManagedCommandDeclaration>>;
  readonly credential_keys: readonly string[];
}

const snapshots = new WeakMap<object, ObservationAuthoritySnapshot>();

export function createObservationAppendAuthority(
  options: ObservationAuthorityOptions,
): ObservationAppendAuthority {
  const snapshot = immutableClone({
    managed_declarations: snapshotDeclarations(options.managed_declarations),
    credential_keys: snapshotCredentialKeys(options.host_credential_denylist ?? []),
  });
  const token = Object.create(null) as Record<string, unknown>;
  token.self = token;
  Object.freeze(token);
  snapshots.set(token, snapshot);
  return token as unknown as ObservationAppendAuthority;
}

export function observationAuthoritySnapshot(
  authority: ObservationAppendAuthority,
): ObservationAuthoritySnapshot {
  const snapshot = snapshots.get(authority as unknown as object);
  if (snapshot === undefined) throw new Error('invalid observation authoritative append capability');
  return snapshot;
}

export function assertCommandReceiptMatchesAuthority(
  receipt: CommandReceiptRecordV1,
  snapshot: ObservationAuthoritySnapshot,
): void {
  const declaration = snapshot.managed_declarations[receipt.command.name];
  if (declaration === undefined) {
    throw new Error(`observation authority has no declaration for ${receipt.command.name}`);
  }
  if (!sameDeclaration(receipt.declaration, declaration)
      || !sameStrings(receipt.sanitization.credential_keys, snapshot.credential_keys)) {
    throw new Error('command receipt sanitization metadata does not match observation authority');
  }
}

export function assertObservationEventMatchesAuthority(
  event: ExecutionEventEnvelopeV1 | UnhashedExecutionEventEnvelopeV1,
  authority: ObservationAppendAuthority | undefined,
): void {
  if (event.payload.type !== 'command.receipt_committed'
      && event.payload.type !== 'observation.receipt_committed') return;
  if (authority === undefined) {
    throw new Error('managed observation event replay requires observation authority');
  }
  const snapshot = observationAuthoritySnapshot(authority);
  if (event.payload.type === 'command.receipt_committed') {
    assertCommandReceiptMatchesAuthority(event.payload.receipt, snapshot);
  } else if (snapshot.managed_declarations[event.payload.receipt.command_name] === undefined) {
    throw new Error('observation receipt command does not match observation authority');
  }
}

function snapshotDeclarations(
  declarations: Readonly<Record<string, ManagedCommandDeclaration>>,
): Readonly<Record<string, ManagedCommandDeclaration>> {
  assertPlainObject(declarations, 'managed_declarations');
  const descriptors = Object.getOwnPropertyDescriptors(declarations);
  const entries = Object.keys(declarations).map((name) => {
    assertNonEmpty(name, 'managed declaration command name');
    const descriptor = descriptors[name];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(`managed_declarations.${name} must be an enumerable data property`);
    }
    return [name, snapshotDeclaration(descriptor.value, name)] as const;
  });
  return immutableClone(Object.fromEntries(entries));
}

function snapshotDeclaration(value: unknown, name: string): ManagedCommandDeclaration {
  assertPlainObject(value, `managed declaration ${name}`);
  const keys = Object.keys(value);
  const allowed = ['effect', 'idempotency', 'reconciliation', 'sensitive_paths'];
  if (keys.some((key) => !allowed.includes(key))
      || !['effect', 'idempotency', 'reconciliation'].every((key) => keys.includes(key))) {
    throw new Error(`managed declaration ${name} has an invalid shape`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) {
      throw new Error(`managed declaration ${name}.${key} must be an enumerable data property`);
    }
  }
  const declaration = value as unknown as ManagedCommandDeclaration;
  if (declaration.effect === 'read') {
    if (declaration.idempotency !== 'intrinsic' || declaration.reconciliation !== 'none') {
      throw new Error(`managed declaration ${name} is inconsistent`);
    }
  } else if (declaration.effect === 'external') {
    if (declaration.idempotency !== 'keyed' || declaration.reconciliation !== 'status_lookup') {
      throw new Error(`managed declaration ${name} is inconsistent`);
    }
  } else {
    throw new Error(`managed declaration ${name} has an unsupported effect`);
  }
  if (declaration.sensitive_paths !== undefined) {
    if (!Array.isArray(declaration.sensitive_paths)) {
      throw new Error(`managed declaration ${name}.sensitive_paths must be an array`);
    }
    declaration.sensitive_paths.forEach((path, index) =>
      assertNonEmpty(path, `managed declaration ${name}.sensitive_paths[${index}]`));
  }
  return immutableClone(declaration);
}

function snapshotCredentialKeys(hostKeys: readonly string[]): readonly string[] {
  if (!Array.isArray(hostKeys)) throw new Error('host_credential_denylist must be an array');
  const normalized = hostKeys.map((key, index) => {
    assertNonEmpty(key, `host_credential_denylist[${index}]`);
    return key.toLowerCase();
  });
  return Object.freeze([...new Set([...BUILTIN_CREDENTIAL_KEYS, ...normalized])].sort());
}

function sameDeclaration(
  left: ManagedCommandDeclaration,
  right: ManagedCommandDeclaration,
): boolean {
  return left.effect === right.effect
    && left.idempotency === right.idempotency
    && left.reconciliation === right.reconciliation
    && sameStrings(left.sensitive_paths ?? [], right.sensitive_paths ?? []);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertPlainObject(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length) {
    throw new Error(`${field} must be an exact plain object`);
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}
