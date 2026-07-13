import { createHash } from 'node:crypto';

import type {
  ObservationCommitPort,
  ObservationCommitReceiptV1,
  ObservationCommitRequestV1,
} from '@block-agent/core/runtime/execution_contract.js';

import type { JsonlExecutionJournal } from './jsonl_journal.js';
import {
  EXECUTION_FORMAT_VERSION,
  immutableClone,
  type ContextProjectionV1,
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

export interface DurableObservationCommitterOptions {
  journal: JsonlExecutionJournal;
  create_event_id: () => string;
  max_observation_bytes?: number;
  trace_sink?: DiagnosticTraceSink;
  host_credential_denylist?: readonly string[];
}

export class DurableObservationCommitter implements ObservationCommitPort {
  readonly #journal: JsonlExecutionJournal;
  readonly #createEventId: () => string;
  readonly #maxBytes: number;
  readonly #traceSink: DiagnosticTraceSink | undefined;
  readonly #credentialDenylist: ReadonlySet<string>;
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

  async assert_generation_ready(run_id: string): Promise<void> {
    assertNonEmpty(run_id, 'run_id');
    const state = this.#journal.state;
    if (state.runs[run_id] === undefined) throw new Error(`unknown run ${run_id}`);
    const pending = Object.values(state.command_receipts_by_call_id)
      .filter((command) => command.envelope.run_id === run_id)
      .filter((command) => state.observation_receipts_by_call_id[command.envelope.call_id] === undefined)
      .sort((left, right) => left.journal_seq - right.journal_seq)[0];
    if (pending !== undefined) {
      throw new Error(`durable command receipt ${pending.envelope.call_id} has no observation`);
    }
  }

  projection(run_id: string): ContextProjectionV1 {
    const existing = this.#journal.state.context_projections_by_run_id[run_id];
    return existing ?? immutableClone({ version: 1, run_id, observations: [] });
  }

  async #commit(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1> {
    validateRequest(request);
    const durable = this.#journal.state.command_receipts_by_call_id[request.envelope.call_id];
    if (durable === undefined) throw new Error(`unknown command call ${request.envelope.call_id}`);
    if (durable.command.name !== request.command_name
        || canonicalJson(durable.envelope) !== canonicalJson(request.envelope)
        || canonicalJson(durable.receipt) !== canonicalJson(request.receipt)) {
      throw new Error('observation request does not match durable command receipt');
    }

    const observation = serializeObservation(durable, this.#maxBytes, this.#credentialDenylist);
    const existing = this.#journal.state.observation_receipts_by_call_id[request.envelope.call_id];
    if (existing !== undefined) {
      if (!sameObservation(existing, observation)) {
        throw new Error(`observation for call_id ${request.envelope.call_id} conflicts`);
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
      aggregate_id: request.envelope.objective_id,
      causation_id: request.envelope.call_id,
      payload: { type: 'observation.receipt_committed', receipt: observation },
      previous_hash: this.#journal.state.hash,
    };
    await this.#journal.append(event);
    const projected = this.#journal.state.observation_receipts_by_call_id[request.envelope.call_id];
    if (projected === undefined) throw new Error('durable observation was not projected');
    this.#emitTrace(projected);
    return commitReceipt(projected);
  }

  #emitTrace(observation: ProjectedObservationV1): void {
    if (this.#traceSink === undefined) return;
    const snapshot = immutableClone(observation);
    void Promise.resolve().then(() => this.#traceSink!.write(snapshot)).catch(() => undefined);
  }
}

function validateRequest(request: ObservationCommitRequestV1): void {
  assertExactObject(request, ['version', 'command_name', 'envelope', 'receipt'], 'observation request');
  if (request.version !== 1) throw new Error('observation request.version must be 1');
  assertNonEmpty(request.command_name, 'observation request.command_name');
  assertExactObject(request.envelope, [
    'version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'attempt',
    'idempotency_key', 'deadline_at', 'fence_token',
  ], 'observation request.envelope');
  if (request.envelope.version !== 1) throw new Error('observation request envelope.version must be 1');
  for (const key of [
    'objective_id', 'run_id', 'turn_id', 'call_id', 'idempotency_key', 'deadline_at', 'fence_token',
  ] as const) assertNonEmpty(request.envelope[key], `observation request.envelope.${key}`);
  if (!Number.isSafeInteger(request.envelope.attempt) || request.envelope.attempt <= 0) {
    throw new Error('observation request.envelope.attempt must be positive');
  }
  assertExactObject(
    request.receipt,
    request.receipt.kind === 'succeeded' ? ['kind', 'call_id', 'result'] : ['kind', 'call_id', 'error'],
    'observation request.receipt',
  );
  if (request.receipt.call_id !== request.envelope.call_id) {
    throw new Error('observation request receipt call_id mismatch');
  }
  if (request.receipt.kind === 'succeeded') {
    assertPlainJson(request.receipt.result, 'observation request.receipt.result');
  }
}

function serializeObservation(
  durable: import('./model.js').CommittedCommandReceiptV1,
  maxBytes: number,
  credentialDenylist: ReadonlySet<string>,
): ObservationReceiptRecordV1 {
  const result = durable.receipt.kind === 'succeeded'
    ? redactSensitivePaths(immutableClone(durable.receipt.result), durable.declaration.sensitive_paths ?? [])
    : durable.receipt.error;
  const source = redactCredentialKeys({
    command: { name: durable.command.name, args: immutableClone(durable.command.args) },
    receipt: durable.receipt.kind === 'succeeded'
      ? { kind: 'succeeded', call_id: durable.receipt.call_id, result }
      : { kind: 'rejected', call_id: durable.receipt.call_id, error: result },
  }, credentialDenylist);
  const canonical = canonicalJson(source);
  const sourceBytes = Buffer.byteLength(canonical, 'utf8');
  const serialized = truncateUtf8(canonical, maxBytes);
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
    truncated: sourceBytes > maxBytes,
  });
}

function redactSensitivePaths(value: unknown, paths: readonly string[]): unknown {
  const clone = immutableClone(value);
  const mutable = structuredClone(clone) as unknown;
  for (const path of paths) {
    if (!path.startsWith('/')) throw new Error(`invalid sensitive path ${path}`);
    const parts = path.slice(1).split('/').map((part) =>
      part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let parent: unknown = mutable;
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (typeof parent !== 'object' || parent === null) { parent = undefined; break; }
      parent = (parent as Record<string, unknown>)[parts[index]!];
    }
    if (typeof parent === 'object' && parent !== null) {
      const key = parts.at(-1)!;
      if (Object.hasOwn(parent, key)) (parent as Record<string, unknown>)[key] = REDACTED;
    }
  }
  return mutable;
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

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let result = '';
  let bytes = 0;
  for (const codePoint of value) {
    const size = Buffer.byteLength(codePoint, 'utf8');
    if (bytes + size > maxBytes) break;
    result += codePoint;
    bytes += size;
  }
  return result;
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
