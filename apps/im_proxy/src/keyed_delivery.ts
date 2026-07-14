import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

import type {
  BoundDeliveryHandle, DeliveryBindingResolver, DeliveryInvocationOutcomeV1, DeliveryReceiptV1,
  DeliveryReconciliationOutcomeV1, InvocationEnvelopeV1,
} from '@block-agent/core/runtime/execution_contract.js';
import type { ManagedCommandCatalogEntry } from '@block-agent/core/app/types.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

/** Composition-root registration used only for describe/PolicyEngine authorization. */
export const IM_DELIVERY_POLICY_CATALOG_ENTRY: ManagedCommandCatalogEntry = Object.freeze({
  full_name: 'im_proxy.reply_current_trigger',
  declaration: Object.freeze({ effect: 'read', idempotency: 'intrinsic', reconciliation: 'none' }),
  readonly: async (_args, envelope) => ({ kind: 'rejected', call_id: envelope.call_id,
    error: 'delivery policy carrier cannot dispatch; use the bound delivery handle' }),
});

export interface DeliveryPayload { readonly binding_ref: string; readonly conversation_id: string; readonly text: string }
export interface DeliveryKey { readonly sender_scope: string; readonly idempotency_key: string }
export interface DeliveryRequest extends DeliveryKey, DeliveryPayload {}
interface BoundRecord { readonly request_sha256: string; readonly binding_ref: string; readonly idempotency_key: string }
export type ImDeliveryServiceOutcome =
  | ({ readonly kind: 'pending' } & BoundRecord)
  | ({ readonly kind: 'receipt'; readonly receipt: DeliveryReceiptV1 } & BoundRecord)
  | ({ readonly kind: 'conflict' } & BoundRecord)
  | { readonly kind: 'not_found' }
  | { readonly kind: 'failed'; readonly code: DeliveryErrorCode }
  | { readonly kind: 'transport_error' };
export type DeliveryErrorCode = 'authentication_failed' | 'permission_denied' | 'invalid_request'
  | 'remote_rejected' | 'body_too_large' | 'payload_integrity_failed' | 'migration_required'
  | 'dependency_timeout' | 'dependency_unavailable';
const DELIVERY_ERROR_CODES = new Set<DeliveryErrorCode>([
  'authentication_failed', 'permission_denied', 'invalid_request', 'remote_rejected',
  'body_too_large', 'payload_integrity_failed', 'migration_required',
  'dependency_timeout', 'dependency_unavailable',
]);
export type RemoteRetryCode = 'timeout' | 'network' | 'unavailable';
export type RemoteDeliveryResult =
  | { readonly kind: 'success'; readonly receipt: DeliveryReceiptV1 }
  | { readonly kind: 'retryable'; readonly code: RemoteRetryCode }
  | { readonly kind: 'rejected'; readonly code: 'permission_denied' | 'invalid_request' | 'remote_rejected' };
export type RemoteDeliveryStatus = RemoteDeliveryResult | { readonly kind: 'not_found' };

export interface RemoteDeliveryTransport {
  readonly protocol: { readonly idempotency: 'atomic_keyed'; readonly status: 'linearizable' };
  status(request: DeliveryKey, options: { readonly signal: AbortSignal }): Promise<RemoteDeliveryStatus>;
  send(request: DeliveryRequest & { readonly request_sha256: string },
    options: { readonly signal: AbortSignal }): Promise<RemoteDeliveryResult>;
}

export interface ImDeliveryServiceClient {
  deliver(request: { readonly binding_ref: string; readonly text: string; readonly idempotency_key: string }): Promise<ImDeliveryServiceOutcome>;
  status(request: { readonly idempotency_key: string }): Promise<ImDeliveryServiceOutcome>;
}

export function computeDeliveryDigest(payload: DeliveryPayload): string {
  assertExact(payload, ['binding_ref', 'conversation_id', 'text'], 'delivery payload');
  const hash = createHash('sha256');
  hash.update('blockagent-im-delivery-v2\0', 'utf8');
  for (const value of [payload.binding_ref, payload.conversation_id]) {
    const bytes = Buffer.from(value, 'utf8'); hash.update(String(bytes.length), 'ascii'); hash.update(':', 'ascii'); hash.update(bytes);
  }
  hash.update(Buffer.from(payload.text, 'utf8'));
  return hash.digest('hex');
}

export class DurableImDeliveryOutbox {
  readonly #db: DatabaseSyncType;
  readonly #key: Buffer;
  readonly #owner: string;
  readonly #leaseMs: number;
  readonly #remoteTimeoutMs: number;
  readonly #now: () => number;
  readonly #remote: RemoteDeliveryTransport;
  #worker: ReturnType<typeof setInterval> | null = null;
  #draining = false;

  constructor(options: { readonly dir: string; readonly encryption_key: Uint8Array; readonly owner_id: string;
    readonly lease_ms: number; readonly remote_timeout_ms?: number; readonly now?: () => number;
    readonly remote: RemoteDeliveryTransport }) {
    const keys = ['dir', 'encryption_key', 'owner_id', 'lease_ms', 'remote'];
    if (options.remote_timeout_ms !== undefined) keys.push('remote_timeout_ms');
    if (options.now !== undefined) keys.push('now');
    assertExact(options, keys, 'delivery outbox options');
    assertNonEmpty(options.dir, 'dir'); assertNonEmpty(options.owner_id, 'owner_id');
    if (options.encryption_key.byteLength !== 32) throw new Error('delivery outbox encryption key must be 32 bytes');
    if (!Number.isSafeInteger(options.lease_ms) || options.lease_ms < 2) throw new Error('delivery lease_ms must be at least 2');
    const remoteTimeout = options.remote_timeout_ms ?? Math.max(1, Math.floor(options.lease_ms / 2));
    if (!Number.isSafeInteger(remoteTimeout) || remoteTimeout < 1 || remoteTimeout >= options.lease_ms) {
      throw new Error('delivery remote_timeout_ms must be positive and less than lease_ms');
    }
    if (options.remote.protocol?.idempotency !== 'atomic_keyed' || options.remote.protocol.status !== 'linearizable') {
      throw new Error('delivery remote must provide atomic keyed send and linearizable status');
    }
    mkdirSync(options.dir, { recursive: true });
    this.#key = Buffer.from(options.encryption_key); this.#owner = options.owner_id;
    this.#leaseMs = options.lease_ms; this.#remoteTimeoutMs = remoteTimeout;
    this.#now = options.now ?? Date.now; this.#remote = options.remote;
    const legacyPath = join(options.dir, 'delivery-outbox-v2.db');
    const interimV3Path = join(options.dir, 'delivery-outbox-v3.db');
    this.#db = new DatabaseSync(existsSync(legacyPath) || !existsSync(interimV3Path) ? legacyPath : interimV3Path);
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    this.#initializeSchema();
  }

  async reserve(request: DeliveryRequest): Promise<ImDeliveryServiceOutcome> {
    validateRequest(request);
    const payload = { binding_ref: request.binding_ref, conversation_id: request.conversation_id, text: request.text };
    const digest = computeDeliveryDigest(payload);
    const identity = { sender_scope: request.sender_scope, idempotency_key: request.idempotency_key,
      request_sha256: digest, binding_ref: request.binding_ref };
    const encrypted = encrypt(this.#key, payload, identity);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#select(request);
      if (current !== undefined) { this.#db.exec('COMMIT'); return outcome(current, digest, request.binding_ref); }
      this.#db.prepare(`INSERT INTO delivery_outbox_v3
        (sender_scope,idempotency_key,request_sha256,binding_ref,state,payload_nonce,payload_cipher,payload_tag)
        VALUES (?,?,?,?,'pending',?,?,?)`).run(request.sender_scope, request.idempotency_key, digest,
          request.binding_ref, encrypted.nonce, encrypted.cipher, encrypted.tag);
      this.#db.exec('COMMIT');
      return { kind: 'pending', request_sha256: digest, binding_ref: request.binding_ref,
        idempotency_key: request.idempotency_key };
    } catch (error) { rollback(this.#db); throw error; }
  }

  claim_next(): ({ readonly sender_scope: string; readonly idempotency_key: string; readonly attempt: number } | null) {
    const now = this.#now(); this.#db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.#db.prepare(`SELECT sender_scope,idempotency_key,attempt FROM delivery_outbox_v3
        WHERE state='pending' AND (owner_id IS NULL OR lease_until<=?) ORDER BY rowid LIMIT 1`).get(now) as
        Record<string, unknown> | undefined;
      if (row === undefined) { this.#db.exec('COMMIT'); return null; }
      const attempt = Number(row.attempt) + 1;
      this.#db.prepare(`UPDATE delivery_outbox_v3 SET owner_id=?,lease_until=?,attempt=?
        WHERE sender_scope=? AND idempotency_key=? AND state='pending'`).run(this.#owner, now + this.#leaseMs,
          attempt, String(row.sender_scope), String(row.idempotency_key));
      this.#db.exec('COMMIT');
      return { sender_scope: String(row.sender_scope), idempotency_key: String(row.idempotency_key), attempt };
    } catch (error) { rollback(this.#db); throw error; }
  }

  async drain_once(): Promise<boolean> {
    if (this.#draining) return false;
    this.#draining = true;
    try {
      const claim = this.claim_next(); if (claim === null) return false;
      const key: DeliveryKey = { sender_scope: claim.sender_scope, idempotency_key: claim.idempotency_key };
      const row = this.#raw(key); if (row === undefined) throw new Error('claimed delivery disappeared');
      let payload: DeliveryPayload;
      try { payload = decryptAndValidate(this.#key, row); }
      catch { this.#commitFailed(key, 'payload_integrity_failed'); return true; }
      const status = decodeRemoteStatus(await boundedRemote(
        this.#remoteTimeoutMs, (signal) => this.#remote.status(key, { signal }),
      ));
      if (status.kind === 'success') { this.#commitReceipt(key, status.receipt); return true; }
      if (status.kind === 'rejected') { this.#commitFailed(key, status.code); return true; }
      if (status.kind === 'retryable') return true;
      const request = { ...key, ...payload, request_sha256: String(row.request_sha256) };
      const sent = decodeRemoteResult(await boundedRemote(
        this.#remoteTimeoutMs, (signal) => this.#remote.send(request, { signal }),
      ));
      if (sent.kind === 'success') this.#commitReceipt(key, sent.receipt);
      else if (sent.kind === 'rejected') this.#commitFailed(key, sent.code);
      return true;
    } finally { this.#draining = false; }
  }

  status(request: DeliveryKey): Promise<ImDeliveryServiceOutcome> {
    validateKey(request); const row = this.#select(request);
    return Promise.resolve(row === undefined ? { kind: 'not_found' } : outcome(row));
  }

  inspect(request: DeliveryKey): Record<string, unknown> | undefined {
    const row = this.#raw(request); if (row === undefined) return undefined;
    return { sender_scope: row.sender_scope, idempotency_key: row.idempotency_key,
      request_sha256: row.request_sha256, binding_ref: row.binding_ref, state: row.state,
      owner_id: row.owner_id, lease_until: row.lease_until, attempt: row.attempt,
      message_id: row.message_id, seq: row.seq, error_code: row.error_code };
  }

  start_worker(poll_ms = Math.max(10, Math.floor(this.#leaseMs / 2))): () => void {
    if (!Number.isSafeInteger(poll_ms) || poll_ms < 1) throw new Error('delivery poll_ms must be positive');
    if (this.#worker === null) {
      const drain = () => { void this.drain_once().catch(() => undefined); };
      this.#worker = setInterval(drain, poll_ms); this.#worker.unref?.(); drain();
    }
    return () => { if (this.#worker !== null) clearInterval(this.#worker); this.#worker = null; };
  }

  close(): void {
    if (this.#worker !== null) clearInterval(this.#worker);
    this.#worker = null; this.#db.close();
  }

  #initializeSchema(): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.exec(`CREATE TABLE IF NOT EXISTS delivery_outbox_schema (
        component TEXT PRIMARY KEY, version INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS delivery_outbox_v3 (
        sender_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL,
        binding_ref TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','receipt','failed')),
        payload_nonce BLOB NOT NULL, payload_cipher BLOB NOT NULL, payload_tag BLOB NOT NULL,
        owner_id TEXT, lease_until INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
        message_id TEXT, seq INTEGER, error_code TEXT,
        PRIMARY KEY(sender_scope,idempotency_key)
      ) STRICT`);
      const legacy = this.#db.prepare(`SELECT name FROM sqlite_master
        WHERE type='table' AND name='delivery_outbox_v2'`).get();
      if (legacy !== undefined) this.#migrateV2Rows();
      this.#db.prepare(`INSERT INTO delivery_outbox_schema(component,version) VALUES('outbox',3)
        ON CONFLICT(component) DO UPDATE SET version=excluded.version`).run();
      this.#db.exec('COMMIT');
    } catch (error) { rollback(this.#db); throw error; }
  }

  #migrateV2Rows(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(delivery_outbox_v2)').all() as
      Array<Record<string, unknown>>).map((column) => String(column.name)));
    const rows = this.#db.prepare('SELECT * FROM delivery_outbox_v2').all() as Array<Record<string, unknown>>;
    for (const row of rows) this.#migrateV2Row(row, columns);
    this.#db.exec('DROP TABLE delivery_outbox_v2');
  }

  #migrateV2Row(row: Record<string, unknown>, columns: ReadonlySet<string>): void {
    const identity = outboxIdentity(row);
    let state = String(row.state); let errorCode: DeliveryErrorCode | null = null;
    let payload: DeliveryPayload | null = null;
    if (state === 'pending') {
      try {
        if (columns.has('conversation_id') && columns.has('text')) {
          payload = { binding_ref: identity.binding_ref, conversation_id: String(row.conversation_id),
            text: String(row.text) };
        } else if (columns.has('payload_nonce') && columns.has('payload_cipher') && columns.has('payload_tag')) {
          payload = decryptLegacyV2(this.#key, row);
        }
        if (payload === null || payload.binding_ref !== identity.binding_ref
            || computeDeliveryDigest(payload) !== identity.request_sha256) throw new Error('unverifiable v2 payload');
      } catch { state = 'failed'; errorCode = 'migration_required'; payload = null; }
    } else if (state === 'receipt') {
      try { validateReceipt({ message_id: String(row.message_id), seq: Number(row.seq) }); }
      catch { state = 'failed'; errorCode = 'migration_required'; }
    } else if (state === 'failed') {
      errorCode = DELIVERY_ERROR_CODES.has(String(row.error_code) as DeliveryErrorCode)
        ? String(row.error_code) as DeliveryErrorCode : 'migration_required';
    } else { state = 'failed'; errorCode = 'migration_required'; }
    const encrypted = encrypt(this.#key, payload ?? {
      binding_ref: identity.binding_ref, conversation_id: '', text: '',
    }, identity);
    this.#db.prepare(`INSERT OR IGNORE INTO delivery_outbox_v3
      (sender_scope,idempotency_key,request_sha256,binding_ref,state,payload_nonce,payload_cipher,payload_tag,
       message_id,seq,error_code)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(identity.sender_scope, identity.idempotency_key,
        identity.request_sha256, identity.binding_ref, state, encrypted.nonce, encrypted.cipher, encrypted.tag,
        state === 'receipt' ? String(row.message_id) : null, state === 'receipt' ? Number(row.seq) : null,
        state === 'failed' ? errorCode : null);
  }

  #commitReceipt(key: DeliveryKey, receipt: DeliveryReceiptV1): void {
    validateReceipt(receipt); this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare(`UPDATE delivery_outbox_v3 SET state='receipt',message_id=?,seq=?,owner_id=NULL,lease_until=NULL
        WHERE sender_scope=? AND idempotency_key=? AND owner_id=? AND state='pending'`).run(
        receipt.message_id, receipt.seq, key.sender_scope, key.idempotency_key, this.#owner);
      this.#db.exec('COMMIT');
    } catch (error) { rollback(this.#db); throw error; }
  }

  #commitFailed(key: DeliveryKey, code: DeliveryErrorCode): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare(`UPDATE delivery_outbox_v3 SET state='failed',error_code=?,owner_id=NULL,lease_until=NULL
        WHERE sender_scope=? AND idempotency_key=? AND owner_id=? AND state='pending'`).run(
        code, key.sender_scope, key.idempotency_key, this.#owner);
      this.#db.exec('COMMIT');
    } catch (error) { rollback(this.#db); throw error; }
  }

  #select(key: DeliveryKey): Record<string, unknown> | undefined {
    return this.#db.prepare(`SELECT sender_scope,idempotency_key,request_sha256,binding_ref,state,message_id,seq,error_code
      FROM delivery_outbox_v3 WHERE sender_scope=? AND idempotency_key=?`).get(
      key.sender_scope, key.idempotency_key,
    ) as Record<string, unknown> | undefined;
  }

  #raw(key: DeliveryKey): Record<string, unknown> | undefined {
    return this.#db.prepare('SELECT * FROM delivery_outbox_v3 WHERE sender_scope=? AND idempotency_key=?')
      .get(key.sender_scope, key.idempotency_key) as Record<string, unknown> | undefined;
  }
}

export interface DeliveryAuthentication { readonly sender_scope: string; readonly tenant_id: string }
export interface DeliveryDependencyOptions { readonly signal: AbortSignal }
export interface OpaqueDeliveryBindingResolver {
  readonly namespace: 'im_delivery_binding_v1';
  resolve(auth: DeliveryAuthentication, binding_ref: string,
    options: DeliveryDependencyOptions): Promise<{ readonly conversation_id: string } | null>;
}
export function createImDeliveryHttpHandler(options: { readonly outbox: DurableImDeliveryOutbox;
  readonly max_body_bytes?: number;
  readonly dependency_timeout_ms?: number;
  readonly authenticate: (token: string, options: DeliveryDependencyOptions) => Promise<DeliveryAuthentication | null>;
  readonly binding_resolver: OpaqueDeliveryBindingResolver }) {
  if (options.binding_resolver.namespace !== 'im_delivery_binding_v1') {
    throw new Error('unsupported delivery binding namespace');
  }
  const maxBodyBytes = options.max_body_bytes ?? 64 * 1024;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new Error('max_body_bytes must be positive');
  const dependencyTimeoutMs = options.dependency_timeout_ms ?? 2_000;
  if (!Number.isSafeInteger(dependencyTimeoutMs) || dependencyTimeoutMs < 1) {
    throw new Error('dependency_timeout_ms must be positive');
  }
  options.outbox.start_worker();
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const token = bearer(request.headers.authorization); const auth = token === null ? null
        : await boundedDependency(dependencyTimeoutMs, (signal) => options.authenticate(token, { signal }));
      if (auth === null) return json(response, 401, { kind: 'failed', code: 'authentication_failed' });
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (request.method === 'POST' && url.pathname === '/im/delivery/v1/reserve') {
        const body = await readJson(request, maxBodyBytes);
        assertExact(body, ['binding_ref', 'idempotency_key', 'text'], 'delivery route body');
        const binding_ref = stringField(body, 'binding_ref'); assertOpaqueBindingRef(binding_ref);
        const binding = await boundedDependency(dependencyTimeoutMs,
          (signal) => options.binding_resolver.resolve(auth, binding_ref, { signal }));
        if (binding === null) return json(response, 403, { kind: 'failed', code: 'permission_denied' });
        const key = stringField(body, 'idempotency_key'); const result = await options.outbox.reserve({ sender_scope: auth.sender_scope,
          binding_ref, conversation_id: binding.conversation_id, idempotency_key: key, text: stringField(body, 'text', true) });
        return json(response, 200, result);
      }
      if (request.method === 'GET' && url.pathname === '/im/delivery/v1/status') {
        const idempotency_key = url.searchParams.get('idempotency_key'); if (idempotency_key === null) throw new Error('missing idempotency_key');
        return json(response, 200, await options.outbox.status({ sender_scope: auth.sender_scope, idempotency_key }));
      }
      json(response, 404, { kind: 'failed', code: 'invalid_request' });
    } catch (error) {
      if (error instanceof BodyTooLargeError) return json(response, 413, { kind: 'failed', code: 'body_too_large' });
      if (error instanceof DependencyTimeoutError) {
        return json(response, 504, { kind: 'failed', code: 'dependency_timeout' });
      }
      if (error instanceof DependencyUnavailableError) {
        return json(response, 503, { kind: 'failed', code: 'dependency_unavailable' });
      }
      json(response, 400, { kind: 'failed', code: 'invalid_request' });
    }
  };
}

export class HttpImDeliveryServiceClient implements ImDeliveryServiceClient {
  readonly #base: string; readonly #token: string; readonly #fetch: typeof fetch;
  constructor(options: { readonly base_url: string; readonly token: string; readonly fetch?: typeof fetch }) {
    this.#base = options.base_url.replace(/\/+$/, ''); this.#token = options.token; this.#fetch = options.fetch ?? fetch;
  }
  deliver(request: { binding_ref: string; text: string; idempotency_key: string }): Promise<ImDeliveryServiceOutcome> {
    return this.#request('/im/delivery/v1/reserve', { method: 'POST', body: JSON.stringify(request) });
  }
  status(request: { idempotency_key: string }): Promise<ImDeliveryServiceOutcome> {
    return this.#request(`/im/delivery/v1/status?${new URLSearchParams(request)}`, {});
  }
  async #request(path: string, init: RequestInit): Promise<ImDeliveryServiceOutcome> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}${path}`, { ...init, headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' } });
    } catch { return { kind: 'transport_error' }; }
    try { return decodeOutcome(await response.json()); }
    catch { return { kind: 'failed', code: 'remote_rejected' }; }
  }
}

export class ImDeliveryBindingResolver implements DeliveryBindingResolver {
  readonly #client: ImDeliveryServiceClient; readonly #bindings: Readonly<Record<string, { readonly conversation_id: string }>>;
  constructor(options: { readonly client: ImDeliveryServiceClient; readonly bindings: Readonly<Record<string, { readonly conversation_id: string }>> }) {
    assertExact(options, ['client', 'bindings'], 'delivery resolver options'); this.#client = options.client;
    this.#bindings = Object.freeze(structuredClone(options.bindings));
  }
  async resolve(binding_ref: string): Promise<BoundDeliveryHandle | null> {
    const binding = this.#bindings[binding_ref]; if (binding === undefined) return null; const client = this.#client;
    const digest = (text: string) => computeDeliveryDigest({ binding_ref, conversation_id: binding.conversation_id, text });
    return Object.freeze({
      binding_ref,
      request_digest: digest,
      async deliver(text: string, envelope: InvocationEnvelopeV1) {
        if (arguments.length !== 2) throw new Error('deliver accepts exactly text and envelope');
        validateEnvelope(envelope); if (typeof text !== 'string') throw new Error('delivery text must be a string');
        const value = await client.deliver({ binding_ref, text, idempotency_key: envelope.idempotency_key });
        return mapInvocation(value, binding_ref, digest(text), envelope.idempotency_key);
      },
      async reconcile(envelope: InvocationEnvelopeV1) {
        if (arguments.length !== 1) throw new Error('reconcile accepts exactly envelope');
        validateEnvelope(envelope);
        const value = await client.status({ idempotency_key: envelope.idempotency_key });
        return mapReconcile(value, binding_ref, envelope.idempotency_key);
      },
    } as BoundDeliveryHandle);
  }
}

function outcome(row: Record<string, unknown>, expectedDigest?: string, expectedBinding?: string): ImDeliveryServiceOutcome {
  const bound = { request_sha256: String(row.request_sha256), binding_ref: String(row.binding_ref), idempotency_key: String(row.idempotency_key) };
  if (expectedDigest !== undefined && (bound.request_sha256 !== expectedDigest || bound.binding_ref !== expectedBinding)) return { kind: 'conflict', ...bound };
  if (row.state === 'receipt') return { kind: 'receipt', ...bound, receipt: { message_id: String(row.message_id), seq: Number(row.seq) } };
  if (row.state === 'failed') return { kind: 'failed', code: String(row.error_code) as DeliveryErrorCode };
  return { kind: 'pending', ...bound };
}
function mapInvocation(value: ImDeliveryServiceOutcome, binding: string, digest: string, key: string): DeliveryInvocationOutcomeV1 {
  if (value.kind === 'failed') return { kind: 'failed', code: value.code } as DeliveryInvocationOutcomeV1;
  if (value.kind === 'transport_error') return { kind: 'uncertain', code: 'network' };
  if (value.kind === 'not_found') return { kind: 'uncertain', code: 'not_found' } as DeliveryInvocationOutcomeV1;
  if (!matches(value, binding, digest, key)) return { kind: 'failed', code: 'binding_mismatch' } as DeliveryInvocationOutcomeV1;
  if (value.kind === 'receipt' || value.kind === 'pending') return value as DeliveryInvocationOutcomeV1;
  return { kind: 'failed', code: 'idempotency_conflict' } as DeliveryInvocationOutcomeV1;
}
function mapReconcile(value: ImDeliveryServiceOutcome, binding: string, key: string): DeliveryReconciliationOutcomeV1 {
  if (value.kind === 'not_found') return { kind: 'unknown', code: 'not_found' } as DeliveryReconciliationOutcomeV1;
  if (value.kind === 'failed') return { kind: 'conflict', code: value.code } as DeliveryReconciliationOutcomeV1;
  if (value.kind === 'transport_error') return { kind: 'unknown', code: 'network' };
  if (value.binding_ref !== binding || value.idempotency_key !== key) return { kind: 'conflict', code: 'binding_mismatch' } as DeliveryReconciliationOutcomeV1;
  return value.kind === 'receipt' ? value as DeliveryReconciliationOutcomeV1
    : value.kind === 'pending' ? { kind: 'pending' } : { kind: 'conflict', code: 'idempotency_conflict' } as DeliveryReconciliationOutcomeV1;
}
function matches(value: BoundRecord, binding: string, digest: string, key: string): boolean {
  return value.binding_ref === binding && value.request_sha256 === digest && value.idempotency_key === key;
}
function decodeOutcome(value: unknown): ImDeliveryServiceOutcome {
  if (!plain(value) || typeof value.kind !== 'string') throw new Error('invalid delivery response');
  if (value.kind === 'not_found') { assertExact(value, ['kind'], 'not found outcome'); return { kind: 'not_found' }; }
  if (value.kind === 'failed') {
    assertExact(value, ['kind', 'code'], 'failed outcome');
    if (!DELIVERY_ERROR_CODES.has(value.code as DeliveryErrorCode)) throw new Error('invalid delivery error code');
    return value as ImDeliveryServiceOutcome;
  }
  const required = value.kind === 'receipt' ? ['kind','request_sha256','binding_ref','idempotency_key','receipt']
    : ['kind','request_sha256','binding_ref','idempotency_key']; assertExact(value, required, 'delivery outcome');
  if (!['pending','receipt','conflict'].includes(value.kind) || !/^[a-f0-9]{64}$/.test(String(value.request_sha256))) throw new Error('invalid delivery outcome');
  if (value.kind === 'receipt') validateReceipt(value.receipt as DeliveryReceiptV1); return value as ImDeliveryServiceOutcome;
}
interface OutboxIdentity {
  readonly sender_scope: string;
  readonly idempotency_key: string;
  readonly request_sha256: string;
  readonly binding_ref: string;
}

function encrypt(key: Buffer, payload: DeliveryPayload, identity: OutboxIdentity) {
  const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(outboxAad(identity));
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return { nonce, cipher: Buffer.concat([cipher.update(bytes), cipher.final()]), tag: cipher.getAuthTag() };
}

function decryptAndValidate(key: Buffer, row: Record<string, unknown>): DeliveryPayload {
  const identity = outboxIdentity(row);
  const decipher = createDecipheriv('aes-256-gcm', key, row.payload_nonce as Buffer);
  decipher.setAAD(outboxAad(identity)); decipher.setAuthTag(row.payload_tag as Buffer);
  const decoded = JSON.parse(Buffer.concat([
    decipher.update(row.payload_cipher as Buffer), decipher.final(),
  ]).toString('utf8')) as unknown;
  assertExact(decoded, ['binding_ref', 'conversation_id', 'text'], 'encrypted delivery payload');
  const payload = decoded as unknown as DeliveryPayload;
  if (typeof payload.binding_ref !== 'string' || typeof payload.conversation_id !== 'string'
      || typeof payload.text !== 'string' || payload.binding_ref !== identity.binding_ref
      || computeDeliveryDigest(payload) !== identity.request_sha256) {
    throw new Error('encrypted delivery payload identity mismatch');
  }
  return payload;
}

function decryptLegacyV2(key: Buffer, row: Record<string, unknown>): DeliveryPayload {
  const decipher = createDecipheriv('aes-256-gcm', key, row.payload_nonce as Buffer);
  decipher.setAuthTag(row.payload_tag as Buffer);
  const decoded = JSON.parse(Buffer.concat([
    decipher.update(row.payload_cipher as Buffer), decipher.final(),
  ]).toString('utf8')) as unknown;
  assertExact(decoded, ['binding_ref', 'conversation_id', 'text'], 'legacy delivery payload');
  const payload = decoded as unknown as DeliveryPayload;
  if (typeof payload.binding_ref !== 'string' || typeof payload.conversation_id !== 'string'
      || typeof payload.text !== 'string') throw new Error('invalid legacy delivery payload');
  return payload;
}

function outboxIdentity(row: Record<string, unknown>): OutboxIdentity {
  return { sender_scope: String(row.sender_scope), idempotency_key: String(row.idempotency_key),
    request_sha256: String(row.request_sha256), binding_ref: String(row.binding_ref) };
}

function outboxAad(identity: OutboxIdentity): Buffer {
  const chunks = [Buffer.from('blockagent-im-outbox-aad-v3\0', 'utf8')];
  for (const value of [identity.sender_scope, identity.idempotency_key,
    identity.request_sha256, identity.binding_ref]) {
    const bytes = Buffer.from(value, 'utf8');
    chunks.push(Buffer.from(`${bytes.length}:`, 'ascii'), bytes);
  }
  return Buffer.concat(chunks);
}

async function boundedRemote<T extends RemoteDeliveryStatus | RemoteDeliveryResult>(
  timeoutMs: number,
  invoke: (signal: AbortSignal) => Promise<T>,
): Promise<T | { readonly kind: 'retryable'; readonly code: RemoteRetryCode }> {
  const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = Promise.resolve().then(() => invoke(controller.signal));
  void operation.catch(() => undefined);
  const timeout = new Promise<{ readonly kind: 'retryable'; readonly code: 'timeout' }>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve({ kind: 'retryable', code: 'timeout' }); }, timeoutMs);
  });
  try { return await Promise.race([operation, timeout]); }
  catch { return { kind: 'retryable', code: 'network' }; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

class DependencyTimeoutError extends Error {}
class DependencyUnavailableError extends Error {}
async function boundedDependency<T>(timeoutMs: number, invoke: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = Promise.resolve().then(() => invoke(controller.signal));
  void operation.catch(() => undefined);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DependencyTimeoutError('delivery dependency timed out'));
      controller.abort();
    }, timeoutMs);
  });
  try { return await Promise.race([operation, timeout]); }
  catch (error) {
    if (error instanceof DependencyTimeoutError) throw error;
    throw new DependencyUnavailableError('delivery dependency unavailable');
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

function decodeRemoteStatus(value: unknown): RemoteDeliveryStatus {
  if (plain(value) && value.kind === 'not_found' && Object.keys(value).length === 1) return { kind: 'not_found' };
  return decodeRemoteResult(value);
}

function decodeRemoteResult(value: unknown): RemoteDeliveryResult {
  if (!plain(value) || typeof value.kind !== 'string') return { kind: 'rejected', code: 'remote_rejected' };
  if (value.kind === 'success') {
    try { assertExact(value, ['kind', 'receipt'], 'remote delivery success'); validateReceipt(value.receipt); }
    catch { return { kind: 'rejected', code: 'remote_rejected' }; }
    return { kind: 'success', receipt: value.receipt as DeliveryReceiptV1 };
  }
  if (value.kind === 'retryable') {
    if (Object.keys(value).sort().join() === 'code,kind'
        && ['timeout', 'network', 'unavailable'].includes(String(value.code))) {
      return value as RemoteDeliveryResult;
    }
    return { kind: 'rejected', code: 'remote_rejected' };
  }
  if (value.kind === 'rejected') {
    if (Object.keys(value).sort().join() === 'code,kind'
        && ['permission_denied', 'invalid_request', 'remote_rejected'].includes(String(value.code))) {
      return value as RemoteDeliveryResult;
    }
  }
  return { kind: 'rejected', code: 'remote_rejected' };
}
function rollback(db: DatabaseSyncType) { try { db.exec('ROLLBACK'); } catch { /* no active transaction */ } }
function validateRequest(value: DeliveryRequest) { assertExact(value, ['sender_scope','binding_ref','conversation_id','idempotency_key','text'], 'delivery request'); validateKey(value);
  assertNonEmpty(value.binding_ref, 'binding_ref'); assertNonEmpty(value.conversation_id, 'conversation_id'); if (typeof value.text !== 'string') throw new Error('text must be string'); }
function validateKey(value: DeliveryKey) { assertNonEmpty(value.sender_scope, 'sender_scope'); assertNonEmpty(value.idempotency_key, 'idempotency_key'); }
function validateReceipt(value: DeliveryReceiptV1) { if (!plain(value)) throw new Error('invalid receipt'); assertExact(value, ['message_id','seq'], 'delivery receipt');
  assertNonEmpty(value.message_id, 'message_id'); if (!Number.isSafeInteger(value.seq) || value.seq < 0) throw new Error('invalid receipt seq'); }
function plain(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype; }
function validateEnvelope(value: InvocationEnvelopeV1) {
  assertExact(value, ['version','objective_id','run_id','turn_id','call_id','attempt','idempotency_key','deadline_at','fence_token'], 'delivery envelope');
  if (value.version !== 1 || !Number.isSafeInteger(value.attempt) || value.attempt < 1) throw new Error('invalid delivery envelope');
  for (const field of ['objective_id','run_id','turn_id','call_id','idempotency_key','deadline_at','fence_token'] as const) assertNonEmpty(value[field], field);
}
function assertExact(value: unknown, keys: readonly string[], label: string) { if (!plain(value) || Object.keys(value).sort().join() !== [...keys].sort().join()) throw new Error(`${label} has unknown or missing fields`); }
function assertNonEmpty(value: unknown, label: string) { if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be non-empty`); }
function bearer(value: string | undefined): string | null { const match = /^Bearer ([^\s]+)$/.exec(value ?? ''); return match?.[1] ?? null; }
function stringField(value: Record<string, unknown>, key: string, empty = false): string { const field = value[key]; if (typeof field !== 'string' || (!empty && field.trim() === '')) throw new Error(`invalid ${key}`); return field; }
class BodyTooLargeError extends Error {}
async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    request.resume(); throw new BodyTooLargeError('request body exceeds limit');
  }
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk); total += bytes.byteLength;
    if (total > maxBytes) { request.resume(); throw new BodyTooLargeError('request body exceeds limit'); }
    chunks.push(bytes);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  if (!plain(value)) throw new Error('body must be object'); return value;
}
function assertOpaqueBindingRef(value: string): void {
  if (!/^imb_v1_[A-Za-z0-9_-]{16,128}$/.test(value)) throw new Error('invalid opaque delivery binding');
}
function json(response: ServerResponse, status: number, value: unknown): void { response.statusCode = status; response.setHeader('content-type','application/json'); response.end(JSON.stringify(value)); }
