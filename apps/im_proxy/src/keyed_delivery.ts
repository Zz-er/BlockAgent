import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

import type {
  BoundDeliveryHandle,
  DeliveryBindingResolver,
  DeliveryInvocationOutcomeV1,
  DeliveryReceiptV1,
  DeliveryReconciliationOutcomeV1,
  InvocationEnvelopeV1,
} from '@block-agent/core/runtime/execution_contract.js';

export type ImDeliveryServiceOutcome =
  | ({ readonly kind: 'pending' } & BoundServiceRecord)
  | ({ readonly kind: 'receipt'; readonly receipt: DeliveryReceiptV1 } & BoundServiceRecord)
  | ({ readonly kind: 'conflict' } & BoundServiceRecord)
  | { readonly kind: 'not_found' };

interface ServiceLookupKey {
  readonly sender_scope: string;
  readonly idempotency_key: string;
}
interface ServiceKey extends ServiceLookupKey {
  readonly request_sha256: string;
  readonly binding_ref: string;
}
interface BoundServiceRecord { readonly request_sha256: string; readonly binding_ref: string }

export interface ImDeliveryServiceRequest extends ServiceKey {
  readonly conversation_id: string;
  readonly text: string;
}

export interface ImDeliveryServiceClient {
  deliver(request: ImDeliveryServiceRequest): Promise<ImDeliveryServiceOutcome>;
  status(request: ServiceLookupKey): Promise<ImDeliveryServiceOutcome>;
}

export class HttpImDeliveryServiceClient implements ImDeliveryServiceClient {
  readonly #baseUrl: string; readonly #token: string; readonly #fetch: typeof fetch;
  constructor(options: { readonly base_url: string; readonly token: string; readonly fetch?: typeof fetch }) {
    const keys = options.fetch === undefined ? ['base_url', 'token'] : ['base_url', 'token', 'fetch'];
    assertExact(options, keys, 'IM delivery HTTP client options');
    assertNonEmpty(options.base_url, 'base_url'); assertNonEmpty(options.token, 'token');
    this.#baseUrl = options.base_url.replace(/\/+$/, ''); this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
  }
  async deliver(request: ImDeliveryServiceRequest): Promise<ImDeliveryServiceOutcome> {
    const response = await this.#fetch(`${this.#baseUrl}/im/delivery/v1/reserve`, {
      method: 'POST', headers: this.#headers(), body: JSON.stringify({
        idempotency_key: request.idempotency_key, request_sha256: request.request_sha256,
        binding_ref: request.binding_ref, conversation_id: request.conversation_id, text: request.text,
      }),
    });
    return this.#decode(response);
  }
  async status(request: ServiceLookupKey): Promise<ImDeliveryServiceOutcome> {
    const query = new URLSearchParams({ idempotency_key: request.idempotency_key });
    const response = await this.#fetch(`${this.#baseUrl}/im/delivery/v1/status?${query}`, {
      headers: this.#headers(),
    });
    return this.#decode(response);
  }
  #headers() { return { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' }; }
  async #decode(response: Response): Promise<ImDeliveryServiceOutcome> {
    if (!response.ok) throw new Error(`IM delivery service failed: HTTP ${response.status}`);
    const value = await response.json() as ImDeliveryServiceOutcome;
    if (value.kind === 'not_found') return value;
    if (!['pending', 'receipt', 'conflict'].includes(value.kind)
        || !/^[a-f0-9]{64}$/.test(value.request_sha256) || value.binding_ref.trim().length === 0) {
      throw new Error('IM delivery service returned an invalid outcome');
    }
    return value;
  }
}

interface LedgerRecord extends ServiceKey {
  readonly state: 'pending' | 'receipt';
  readonly receipt?: DeliveryReceiptV1;
}

export class DurableImDeliveryService {
  readonly #db: DatabaseSyncType;

  constructor(options: { readonly dir: string }) {
    assertExact(options, ['dir'], 'delivery service options');
    assertNonEmpty(options.dir, 'delivery service dir');
    mkdirSync(options.dir, { recursive: true });
    this.#db = new DatabaseSync(join(options.dir, 'keyed-delivery-v1.db'));
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.#db.exec(`CREATE TABLE IF NOT EXISTS delivery_v1 (
      sender_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      request_sha256 TEXT NOT NULL, binding_ref TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','receipt')),
      message_id TEXT, seq INTEGER,
      PRIMARY KEY(sender_scope, idempotency_key)
    ) STRICT`);
  }

  reserve_and_send(
    request: ServiceKey,
    send: () => Promise<{ readonly id: string; readonly seq: number }>,
  ): Promise<ImDeliveryServiceOutcome> {
    validateKey(request);
    let existing: LedgerRecord | undefined;
    let ownsDispatch = false;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      existing = this.#select(request);
      if (existing !== undefined) {
        this.#db.exec('COMMIT');
      } else {
        this.#db.prepare(`INSERT INTO delivery_v1
          (sender_scope,idempotency_key,request_sha256,binding_ref,state)
          VALUES (?,?,?,?, 'pending')`).run(
          request.sender_scope, request.idempotency_key, request.request_sha256, request.binding_ref,
        );
        this.#db.exec('COMMIT'); ownsDispatch = true;
      }
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    if (!ownsDispatch) return Promise.resolve(outcomeFor(existing!, request));
    return send().then((sent) => {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        this.#db.prepare(`UPDATE delivery_v1 SET state='receipt', message_id=?, seq=?
          WHERE sender_scope=? AND idempotency_key=? AND state='pending'`).run(
          sent.id, sent.seq, request.sender_scope, request.idempotency_key,
        );
        this.#db.exec('COMMIT');
      } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
      return { kind: 'receipt' as const, request_sha256: request.request_sha256,
        binding_ref: request.binding_ref, receipt: { message_id: sent.id, seq: sent.seq } };
    }, () => ({ kind: 'pending' as const, request_sha256: request.request_sha256, binding_ref: request.binding_ref }));
  }

  status(request: ServiceLookupKey): Promise<ImDeliveryServiceOutcome> {
    validateLookupKey(request);
    const existing = this.#select(request);
    return Promise.resolve(existing === undefined ? { kind: 'not_found' } : outcomeFor(existing));
  }

  close(): void { this.#db.close(); }

  #select(request: ServiceLookupKey): LedgerRecord | undefined {
    const row = this.#db.prepare(`SELECT request_sha256,binding_ref,state,message_id,seq
      FROM delivery_v1 WHERE sender_scope=? AND idempotency_key=?`).get(
      request.sender_scope, request.idempotency_key,
    ) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    return {
      sender_scope: request.sender_scope, idempotency_key: request.idempotency_key,
      request_sha256: String(row.request_sha256), binding_ref: String(row.binding_ref),
      state: row.state as 'pending' | 'receipt',
      ...(row.state === 'receipt' ? { receipt: { message_id: String(row.message_id), seq: Number(row.seq) } } : {}),
    };
  }
}

export interface ImDeliveryBindingResolverOptions {
  readonly sender_scope: string;
  readonly client: ImDeliveryServiceClient;
  readonly bindings: Readonly<Record<string, { readonly conversation_id: string }>>;
  readonly authorize_kernel_delivery: () => void | Promise<void>;
}

export class ImDeliveryBindingResolver implements DeliveryBindingResolver {
  readonly #senderScope: string;
  readonly #client: ImDeliveryServiceClient;
  readonly #bindings: Readonly<Record<string, { readonly conversation_id: string }>>;
  readonly #authorize: () => void | Promise<void>;

  constructor(options: ImDeliveryBindingResolverOptions) {
    assertExact(options, ['sender_scope', 'client', 'bindings', 'authorize_kernel_delivery'], 'delivery resolver options');
    assertNonEmpty(options.sender_scope, 'sender_scope');
    this.#senderScope = options.sender_scope;
    this.#client = options.client;
    this.#bindings = Object.freeze(structuredClone(options.bindings));
    this.#authorize = options.authorize_kernel_delivery;
  }

  async resolve(binding_ref: string): Promise<BoundDeliveryHandle | null> {
    assertNonEmpty(binding_ref, 'binding_ref');
    const binding = this.#bindings[binding_ref];
    if (binding === undefined) return null;
    const senderScope = this.#senderScope;
    const client = this.#client;
    const authorize = this.#authorize;
    const digest = (text: string) => deliveryDigest(binding_ref, text);
    return Object.freeze({
      deliver: function (text: string, envelope: InvocationEnvelopeV1): Promise<DeliveryInvocationOutcomeV1> {
        if (arguments.length !== 2) throw new Error('deliver accepts exactly text and envelope');
        assertEnvelope(envelope);
        if (typeof text !== 'string') throw new Error('delivery text must be a string');
        const requestDigest = digest(text);
        if (envelope.idempotency_key !== requestDigest) {
          throw new Error('delivery envelope key does not match the bound payload digest');
        }
        return Promise.resolve(authorize()).then(() => client.deliver({
          sender_scope: senderScope, binding_ref, conversation_id: binding.conversation_id,
          text, idempotency_key: envelope.idempotency_key, request_sha256: requestDigest,
        })).then(mapDelivery);
      },
      reconcile: function (envelope: InvocationEnvelopeV1): Promise<DeliveryReconciliationOutcomeV1> {
        if (arguments.length !== 1) throw new Error('reconcile accepts exactly envelope');
        assertEnvelope(envelope);
        return Promise.resolve(authorize()).then(() => client.status({ sender_scope: senderScope, idempotency_key: envelope.idempotency_key }))
          .then((value) => mapStatus(value, binding_ref, envelope.idempotency_key));
      },
    });
  }
}

export function deliveryDigest(bindingRef: string, text: string): string {
  const hash = createHash('sha256');
  hash.update('blockagent-im-delivery-v1\0', 'utf8');
  hash.update(bindingRef, 'utf8');
  hash.update('\0', 'utf8');
  hash.update(Buffer.from(text, 'utf8'));
  return hash.digest('hex');
}

function mapDelivery(value: ImDeliveryServiceOutcome): DeliveryInvocationOutcomeV1 {
  if (value.kind === 'receipt') return value;
  if (value.kind === 'conflict') return { kind: 'failed', error: 'delivery key conflicts with another payload' };
  return { kind: 'uncertain', reason: value.kind === 'not_found' ? 'delivery status not found' : 'delivery pending' };
}
function mapStatus(value: ImDeliveryServiceOutcome, bindingRef: string, expectedDigest: string): DeliveryReconciliationOutcomeV1 {
  if (value.kind !== 'not_found'
      && (value.binding_ref !== bindingRef || value.request_sha256 !== expectedDigest)) {
    return { kind: 'conflict', reason: 'delivery status binding does not match durable request' };
  }
  if (value.kind === 'receipt' || value.kind === 'pending' || value.kind === 'conflict') {
    return value.kind === 'conflict' ? { kind: 'conflict', reason: 'delivery key conflicts with another payload' } : value;
  }
  return { kind: 'unknown', reason: 'delivery status not found' };
}
function validateKey(value: ServiceKey): void {
  assertExact(value, ['sender_scope', 'idempotency_key', 'request_sha256', 'binding_ref'], 'delivery service key');
  assertNonEmpty(value.sender_scope, 'sender_scope'); assertNonEmpty(value.idempotency_key, 'idempotency_key');
  assertNonEmpty(value.binding_ref, 'binding_ref');
  if (!/^[a-f0-9]{64}$/.test(value.request_sha256)) throw new Error('request_sha256 must be SHA-256');
}
function validateLookupKey(value: ServiceLookupKey): void {
  assertExact(value, ['sender_scope', 'idempotency_key'], 'delivery service lookup key');
  assertNonEmpty(value.sender_scope, 'sender_scope'); assertNonEmpty(value.idempotency_key, 'idempotency_key');
}
function outcomeFor(record: LedgerRecord, expected?: ServiceKey): ImDeliveryServiceOutcome {
  const binding = { request_sha256: record.request_sha256, binding_ref: record.binding_ref };
  if (expected !== undefined && (record.request_sha256 !== expected.request_sha256
      || record.binding_ref !== expected.binding_ref)) return { kind: 'conflict', ...binding };
  return record.state === 'receipt'
    ? { kind: 'receipt', ...binding, receipt: record.receipt! }
    : { kind: 'pending', ...binding };
}
function assertEnvelope(value: InvocationEnvelopeV1): void {
  assertExact(value, ['version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'attempt', 'idempotency_key', 'deadline_at', 'fence_token'], 'delivery envelope');
  if (value.version !== 1) throw new Error('delivery envelope.version must be 1');
}
function assertExact(value: unknown, keys: readonly string[], field: string): asserts value is Record<string, any> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} must be an exact object`);
  }
}
function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} must be non-empty`);
}
