import { createHash } from 'node:crypto';

import type {
  CommandReceiptCommitReceiptV1,
  CommandReceiptCommitRequestV1,
  GenerationContextProjectionV1,
  ObservationCommitPort,
  ObservationCommitReceiptV1,
  ObservationCommitRequestV1,
} from '@block-agent/core/runtime/execution_contract.js';

import type { JsonlExecutionJournal } from './jsonl_journal.js';
import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import {
  EXECUTION_FORMAT_VERSION,
  immutableClone,
  type ContextProjectionV1,
  type CommandReceiptRecordV1,
  type CommittedCommandReceiptV1,
  type ObservationReceiptRecordV1,
  type ProjectedObservationV1,
  type UnhashedExecutionEventEnvelopeV1,
} from './model.js';

const DEFAULT_MAX_OBSERVATION_BYTES = 4096;
const REDACTED = '[REDACTED]';
const CREDENTIAL_KEYS = new Set([
  'api_key', 'apikey', 'authorization', 'cookie', 'credential', 'credentials',
  'password', 'refresh_token', 'secret', 'token', 'access_token',
]);

export interface DiagnosticTraceSink {
  write(value: ProjectedObservationV1): void | Promise<void>;
}

function snapshotDeclarations(
  declarations: Readonly<Record<string, ManagedCommandDeclaration>>,
): Readonly<Record<string, ManagedCommandDeclaration>> {
  if (typeof declarations !== 'object' || declarations === null || Array.isArray(declarations)
      || Object.getPrototypeOf(declarations) !== Object.prototype) {
    throw new Error('managed_declarations must be a plain object');
  }
  return immutableClone(Object.fromEntries(Object.entries(declarations).map(([name, declaration]) => {
    assertNonEmpty(name, 'managed declaration command name');
    assertExactObject(
      declaration,
      declaration.sensitive_paths === undefined
        ? ['effect', 'idempotency', 'reconciliation']
        : ['effect', 'idempotency', 'reconciliation', 'sensitive_paths'],
      `managed declaration ${name}`,
    );
    if (declaration.effect === 'read') {
      if (declaration.idempotency !== 'intrinsic' || declaration.reconciliation !== 'none') {
        throw new Error('managed read declaration is inconsistent');
      }
    } else if (declaration.effect === 'external') {
      if (declaration.idempotency !== 'keyed'
          || declaration.reconciliation !== 'status_lookup') {
        throw new Error('managed external declaration is inconsistent');
      }
    } else {
      throw new Error('managed declaration effect is unsupported');
    }
    if (declaration.sensitive_paths !== undefined) {
      if (!Array.isArray(declaration.sensitive_paths)) {
        throw new Error('managed declaration sensitive_paths must be an array');
      }
      declaration.sensitive_paths.forEach((path, index) =>
        assertNonEmpty(path, `managed declaration sensitive_paths[${index}]`));
    }
    return [name, declaration];
  })));
}

function validateCommandCommitRequest(request: CommandReceiptCommitRequestV1): void {
  assertExactObject(request, ['version', 'command', 'envelope', 'receipt'], 'command commit request');
  if (request.version !== 1) throw new Error('command commit request.version must be 1');
  assertExactObject(request.command, ['name', 'args'], 'command commit request.command');
  assertNonEmpty(request.command.name, 'command commit request.command.name');
  assertPlainJson(request.command.args, 'command commit request.command.args');
  assertExactObject(request.envelope, [
    'version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'attempt',
    'idempotency_key', 'deadline_at', 'fence_token',
  ], 'command commit request.envelope');
  if (request.envelope.version !== 1 || !Number.isSafeInteger(request.envelope.attempt)
      || request.envelope.attempt <= 0) {
    throw new Error('command commit request envelope is invalid');
  }
  for (const key of [
    'objective_id', 'run_id', 'turn_id', 'call_id', 'idempotency_key', 'deadline_at', 'fence_token',
  ] as const) assertNonEmpty(request.envelope[key], `command commit request.envelope.${key}`);
  const receiptKeys = request.receipt.kind === 'succeeded'
    ? ['kind', 'call_id', 'result']
    : ['kind', 'call_id', 'error'];
  assertExactObject(request.receipt, receiptKeys, 'command commit request.receipt');
  if (request.receipt.call_id !== request.envelope.call_id) {
    throw new Error('command commit request receipt call_id mismatch');
  }
  if (request.receipt.kind === 'succeeded') {
    assertPlainJson(request.receipt.result, 'command commit request.receipt.result');
  } else {
    assertNonEmpty(request.receipt.error, 'command commit request.receipt.error');
  }
}

function sanitizeCommandReceipt(
  request: CommandReceiptCommitRequestV1,
  declaration: ManagedCommandDeclaration,
  denylist: ReadonlySet<string>,
): CommandReceiptRecordV1 {
  const args = structuredClone(request.command.args);
  let receipt = structuredClone(request.receipt);
  for (const path of declaration.sensitive_paths ?? []) {
    if (path === '/error') {
      if (receipt.kind !== 'rejected') {
        throw new Error('sensitive path /error has no rejected error target');
      }
      receipt = { ...receipt, error: REDACTED };
      continue;
    }
    redactJsonPointer(args, path, 'args');
    if (receipt.kind === 'succeeded') {
      const result = structuredClone(receipt.result);
      redactJsonPointer(result, path, 'result');
      receipt = { ...receipt, result };
    }
  }
  return immutableClone({
    version: 1,
    command: {
      name: request.command.name,
      args: redactCredentialKeys(args, denylist),
    },
    envelope: request.envelope,
    declaration,
    sanitization: {
      version: 1,
      credential_keys: [...denylist].sort(),
    },
    receipt: receipt.kind === 'succeeded'
      ? { ...receipt, result: redactCredentialKeys(receipt.result, denylist) }
      : receipt,
  });
}

function redactJsonPointer(value: unknown, pointer: string, field: string): void {
  if (!pointer.startsWith('/') || pointer === '/') {
    throw new Error(`sensitive path ${pointer} is not a valid relative JSON Pointer`);
  }
  const rawParts = pointer.slice(1).split('/');
  const parts = rawParts.map((part) => {
    if (/~(?:[^01]|$)/.test(part)) {
      throw new Error(`sensitive path ${pointer} has invalid escaping`);
    }
    return part.replace(/~1/g, '/').replace(/~0/g, '~');
  });
  let parent = value;
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (typeof parent !== 'object' || parent === null
        || !Object.hasOwn(parent, parts[index]!)) {
      throw new Error(`sensitive path ${pointer} is missing from ${field}`);
    }
    parent = (parent as Record<string, unknown>)[parts[index]!];
  }
  const key = parts.at(-1)!;
  if (typeof parent !== 'object' || parent === null || !Object.hasOwn(parent, key)) {
    throw new Error(`sensitive path ${pointer} is missing from ${field}`);
  }
  (parent as Record<string, unknown>)[key] = REDACTED;
}

function commandCommitReceipt(
  command: CommittedCommandReceiptV1,
): CommandReceiptCommitReceiptV1 {
  return immutableClone({
    version: 1,
    objective_id: command.envelope.objective_id,
    run_id: command.envelope.run_id,
    turn_id: command.envelope.turn_id,
    call_id: command.envelope.call_id,
    command_receipt_event_id: command.command_receipt_event_id,
    journal_seq: command.journal_seq,
    committed: true,
  });
}

export interface DurableObservationCommitterOptions {
  journal: JsonlExecutionJournal;
  create_event_id: () => string;
  max_observation_bytes?: number;
  trace_sink?: DiagnosticTraceSink;
  host_credential_denylist?: readonly string[];
  managed_declarations?: Readonly<Record<string, ManagedCommandDeclaration>>;
}

export class DurableObservationCommitter implements ObservationCommitPort {
  readonly #journal: JsonlExecutionJournal;
  readonly #createEventId: () => string;
  readonly #maxBytes: number;
  readonly #traceSink: DiagnosticTraceSink | undefined;
  readonly #credentialDenylist: ReadonlySet<string>;
  readonly #managedDeclarations: Readonly<Record<string, ManagedCommandDeclaration>>;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: DurableObservationCommitterOptions) {
    if (!Number.isSafeInteger(options.max_observation_bytes ?? DEFAULT_MAX_OBSERVATION_BYTES)
        || (options.max_observation_bytes ?? DEFAULT_MAX_OBSERVATION_BYTES) <= 0) {
      throw new Error('max_observation_bytes must be a positive safe integer');
    }
    this.#journal = options.journal;
    this.#createEventId = options.create_event_id;
    this.#maxBytes = options.max_observation_bytes ?? DEFAULT_MAX_OBSERVATION_BYTES;
    this.#traceSink = options.trace_sink;
    const hostCredentialDenylist = options.host_credential_denylist ?? [];
    if (!Array.isArray(hostCredentialDenylist)) {
      throw new Error('host_credential_denylist must be an array');
    }
    const hostKeys = hostCredentialDenylist.map((key, index) => {
      assertNonEmpty(key, `host_credential_denylist[${index}]`);
      return key.toLowerCase();
    });
    this.#credentialDenylist = new Set([...CREDENTIAL_KEYS, ...hostKeys]);
    this.#managedDeclarations = snapshotDeclarations(options.managed_declarations ?? {});
  }

  commit_command_receipt(
    request: CommandReceiptCommitRequestV1,
  ): Promise<CommandReceiptCommitReceiptV1> {
    let snapshot: CommandReceiptCommitRequestV1;
    try {
      validateCommandCommitRequest(request);
      snapshot = immutableClone(request);
    } catch (error) {
      return Promise.reject(error);
    }
    const result = this.#queue.then(() => this.#commitCommandReceipt(snapshot));
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  commit_observation(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1> {
    let snapshot: ObservationCommitRequestV1;
    try {
      validateRequest(request);
      snapshot = immutableClone(request);
    } catch (error) {
      return Promise.reject(error);
    }
    const result = this.#queue.then(() => this.#commit(snapshot));
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async prepare_generation(run_id: string): Promise<GenerationContextProjectionV1> {
    assertNonEmpty(run_id, 'run_id');
    await this.#queue;
    const state = this.#journal.state;
    if (state.runs[run_id] === undefined) throw new Error(`unknown run ${run_id}`);
    const pending = Object.values(state.command_receipts_by_call_id)
      .filter((command) => command.envelope.run_id === run_id)
      .filter((command) => state.observation_receipts_by_call_id[command.envelope.call_id] === undefined)
      .sort((left, right) => left.journal_seq - right.journal_seq)[0];
    if (pending !== undefined) {
      throw new Error(`durable command receipt ${pending.envelope.call_id} has no observation`);
    }
    const projection = state.context_projections_by_run_id[run_id]
      ?? immutableClone({ version: 1 as const, run_id, observations: [] });
    const serialized = canonicalJson(projection);
    return immutableClone({
      version: 1,
      run_id,
      serialized,
      serialized_bytes: Buffer.byteLength(serialized, 'utf8'),
      sha256: createHash('sha256').update(serialized, 'utf8').digest('hex'),
    });
  }

  projection(run_id: string): ContextProjectionV1 {
    const existing = this.#journal.state.context_projections_by_run_id[run_id];
    return existing ?? immutableClone({ version: 1, run_id, observations: [] });
  }

  async #commit(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1> {
    validateRequest(request);
    const durable = this.#journal.state.command_receipts_by_call_id[request.call_id];
    if (durable === undefined) throw new Error(`unknown command call ${request.call_id}`);

    const observation = serializeObservation(durable, this.#maxBytes);
    const existing = this.#journal.state.observation_receipts_by_call_id[request.call_id];
    if (existing !== undefined) {
      if (!sameObservation(existing, observation)) {
        throw new Error(`observation for call_id ${request.call_id} conflicts`);
      }
      return commitReceipt(existing);
    }

    const event_id = this.#createEventId();
    assertNonEmpty(event_id, 'observation event_id');
    const event: UnhashedExecutionEventEnvelopeV1 = {
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: this.#journal.state.journal_id!,
      seq: this.#journal.state.seq + 1,
      event_id,
      aggregate_id: durable.envelope.objective_id,
      causation_id: durable.envelope.call_id,
      payload: { type: 'observation.receipt_committed', receipt: observation },
      previous_hash: this.#journal.state.hash,
    };
    await this.#journal.append(event);
    const projected = this.#journal.state.observation_receipts_by_call_id[request.call_id];
    if (projected === undefined) throw new Error('durable observation was not projected');
    this.#emitTrace(projected);
    return commitReceipt(projected);
  }

  async #commitCommandReceipt(
    request: CommandReceiptCommitRequestV1,
  ): Promise<CommandReceiptCommitReceiptV1> {
    const declaration = this.#managedDeclarations[request.command.name];
    if (declaration === undefined) {
      throw new Error(`managed declaration is unavailable for ${request.command.name}`);
    }
    const sanitized = sanitizeCommandReceipt(request, declaration, this.#credentialDenylist);
    const existing = this.#journal.state.command_receipts_by_call_id[request.envelope.call_id];
    if (existing !== undefined) {
      const { command_receipt_event_id: _eventId, journal_seq: _seq, ...record } = existing;
      if (canonicalJson(record) !== canonicalJson(sanitized)) {
        throw new Error(`command receipt for call_id ${request.envelope.call_id} conflicts`);
      }
      return commandCommitReceipt(existing);
    }
    const event_id = this.#createEventId();
    assertNonEmpty(event_id, 'command receipt event_id');
    const appended = await this.#journal.append({
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: this.#journal.state.journal_id!,
      seq: this.#journal.state.seq + 1,
      event_id,
      aggregate_id: request.envelope.objective_id,
      causation_id: request.envelope.call_id,
      payload: { type: 'command.receipt_committed', receipt: sanitized },
      previous_hash: this.#journal.state.hash,
    });
    const committed = this.#journal.state.command_receipts_by_call_id[request.envelope.call_id];
    if (committed === undefined || appended.event_id !== committed.command_receipt_event_id) {
      throw new Error('durable command receipt was not projected');
    }
    return commandCommitReceipt(committed);
  }

  #emitTrace(observation: ProjectedObservationV1): void {
    if (this.#traceSink === undefined) return;
    const snapshot = immutableClone(observation);
    void Promise.resolve().then(() => this.#traceSink!.write(snapshot)).catch(() => undefined);
  }
}

function validateRequest(request: ObservationCommitRequestV1): void {
  assertExactObject(request, ['version', 'call_id'], 'observation request');
  if (request.version !== 1) throw new Error('observation request.version must be 1');
  assertNonEmpty(request.call_id, 'observation request.call_id');
}

function serializeObservation(
  durable: import('./model.js').CommittedCommandReceiptV1,
  maxBytes: number,
): ObservationReceiptRecordV1 {
  const source = {
    version: 1,
    run_id: durable.envelope.run_id,
    turn_id: durable.envelope.turn_id,
    call_id: durable.envelope.call_id,
    command: { name: durable.command.name, args: immutableClone(durable.command.args) },
    receipt: immutableClone(durable.receipt),
    truncated: false,
  };
  const canonical = canonicalJson(source);
  const sourceBytes = Buffer.byteLength(canonical, 'utf8');
  let serialized = canonical;
  if (sourceBytes > maxBytes) {
    const minimum = {
      version: 1,
      run_id: durable.envelope.run_id,
      turn_id: durable.envelope.turn_id,
      call_id: durable.envelope.call_id,
      command: { name: durable.command.name, args: '[TRUNCATED]' },
      receipt: durable.receipt.kind === 'succeeded'
        ? { kind: 'succeeded', call_id: durable.receipt.call_id, result: '[TRUNCATED]' }
        : { kind: 'rejected', call_id: durable.receipt.call_id, error: '[TRUNCATED]' },
      truncated: true,
    };
    serialized = canonicalJson(minimum);
    const minimumBytes = Buffer.byteLength(serialized, 'utf8');
    if (minimumBytes > maxBytes || minimumBytes >= sourceBytes) {
      throw new Error('max_observation_bytes cannot retain the minimum observation structure');
    }
  }
  return immutableClone({
    version: 1,
    objective_id: durable.envelope.objective_id,
    run_id: durable.envelope.run_id,
    turn_id: durable.envelope.turn_id,
    call_id: durable.envelope.call_id,
    command_name: durable.command.name,
    command_receipt_event_id: durable.command_receipt_event_id,
    serialized,
    serialized_bytes: Buffer.byteLength(serialized, 'utf8'),
    source_bytes: sourceBytes,
    source_sha256: createHash('sha256').update(canonical, 'utf8').digest('hex'),
    truncated: Buffer.byteLength(serialized, 'utf8') < sourceBytes,
  });
}

function redactCredentialKeys(value: unknown, denylist: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((nested) => redactCredentialKeys(nested, denylist));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    denylist.has(key.toLowerCase()) ? REDACTED : redactCredentialKeys(nested, denylist),
  ]));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('observation contains a non-JSON value');
  return encoded;
}

function sameObservation(existing: ProjectedObservationV1, expected: ObservationReceiptRecordV1): boolean {
  const { observation_event_id: _eventId, journal_seq: _seq, ...record } = existing;
  return canonicalJson(record) === canonicalJson(expected);
}

function commitReceipt(observation: ProjectedObservationV1): ObservationCommitReceiptV1 {
  return immutableClone({
    version: 1,
    objective_id: observation.objective_id,
    run_id: observation.run_id,
    turn_id: observation.turn_id,
    call_id: observation.call_id,
    observation_event_id: observation.observation_event_id,
    journal_seq: observation.journal_seq,
    committed: true,
  });
}

function assertExactObject(value: unknown, keys: readonly string[], field: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype) throw new Error(`${field} must be a plain object`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== keys.length) {
    throw new Error(`${field} has an invalid shape`);
  }
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) throw new Error(`${field}.${key} is invalid`);
  }
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error(`${field} has unknown key ${key}`);
}

function assertPlainJson(value: unknown, field: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error(`${field} must be plain JSON without cycles`);
    seen.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Object.keys(value);
    if (Object.getOwnPropertySymbols(value).length > 0 || keys.length !== value.length) {
      throw new Error(`${field} must be plain JSON without sparse arrays`);
    }
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
          || descriptor.value === undefined) {
        throw new Error(`${field}[${index}] must be an enumerable JSON data property`);
      }
    }
    value.forEach((nested, index) => assertPlainJson(nested, `${field}[${index}]`, seen));
    seen.delete(value);
    return;
  }
  if (typeof value !== 'object' || value === null
      || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${field} must contain only plain JSON values`);
  }
  if (seen.has(value)) throw new Error(`${field} must be plain JSON without cycles`);
  seen.add(value);
  const keys = Object.keys(value);
  assertExactObject(value, keys, field);
  for (const [key, nested] of Object.entries(value)) assertPlainJson(nested, `${field}.${key}`, seen);
  seen.delete(value);
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
}
