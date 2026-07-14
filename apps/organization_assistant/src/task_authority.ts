import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type {
  ManagedAdapterDispatchOutcome, ManagedAdapterStatusOutcome, ManagedExternalAdapter,
  ManagedExternalDispatch, ManagedExternalStatus, ManagedCommandCatalogEntry,
} from '@block-agent/core/app/types.js';
import type {
  CommandReceipt, ObjectiveAdmissionPort, ObjectiveAdmissionReceipt, ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';
import type { EvidenceVerifierPolicyV1 } from '@block-agent/execution/evidence_authority.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

export type OrganizationAdmissionSource = 'im_trigger' | 'task_event' | 'scheduled_scan';
export interface OrganizationAdmissionInput {
  readonly source: OrganizationAdmissionSource;
  readonly delivery_dedupe_key: string;
  /** Opaque Organization Node object reference. Never supply a raw authority target. */
  readonly object_ref: string;
  readonly source_revision: number;
  readonly delivery_binding_ref?: string;
}

export class OrganizationAdmissionAdapter {
  readonly #authority: string;
  readonly #organizationId: string;
  constructor(options: { readonly authority: string; readonly organization_id: string }) {
    required(options.authority, 'Organization admission authority'); required(options.organization_id, 'Organization admission organization_id');
    this.#authority = options.authority; this.#organizationId = options.organization_id;
  }
  async admit(port: ObjectiveAdmissionPort, input: OrganizationAdmissionInput): Promise<ObjectiveAdmissionReceipt> {
    validateAdmission(input);
    const subject = { authority: this.#authority, organization_id: this.#organizationId, object_type: 'task', object_id: input.object_ref } as const;
    return port.admit({
      version: 1, delivery_dedupe_key: input.delivery_dedupe_key, canonical_subject: subject,
      source_revision: input.source_revision,
      completion_contract: {
        version: 1, mode: 'task', requirements: [{
          requirement_id: 'organization-task-terminal', kind: 'task_terminal', subject,
          minimum_source_revision: input.source_revision, trusted_issuers: [this.#authority],
        }],
        ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
      },
      ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
    });
  }
}

/** Composition boundary used by IM ingress, Organization Node events, and scheduled scans. */
export class OrganizationAdmissionComposition {
  readonly #adapter: OrganizationAdmissionAdapter;
  readonly #port: ObjectiveAdmissionPort;
  constructor(options: { readonly adapter: OrganizationAdmissionAdapter; readonly port: ObjectiveAdmissionPort }) {
    this.#adapter = options.adapter; this.#port = options.port;
  }
  im_trigger(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('im_trigger', input); }
  task_event(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('task_event', input); }
  scheduled_scan(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('scheduled_scan', input); }
  #admit(source: OrganizationAdmissionSource, input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> {
    return this.#adapter.admit(this.#port, { ...input, source });
  }
}

export interface OrganizationTaskTransport {
  mutate(request: ManagedExternalDispatch): Promise<unknown>;
  status(request: ManagedExternalStatus): Promise<unknown>;
}
export interface OrganizationTaskAuthentication { readonly organization_id: string; readonly scope: string; readonly session_id: string }
export interface OrganizationTaskMutationResult { readonly receipt_id: string; readonly source_revision: number }
export interface OrganizationTaskEvidence {
  readonly authority: string; readonly organization_id: string; readonly scope: string; readonly object_ref: string;
  readonly terminal_state: string; readonly source_revision: number; readonly receipt_id: string;
  readonly objective_id: string; readonly run_id: string; readonly call_id: string; readonly request_sha256: string;
  readonly binding_sha256: string; readonly attestation_sha256: string;
}

/**
 * Durable Organization Node mutation authority. The execution process is only a keyed client:
 * this service authenticates scope, computes the server binding digest, and retains terminals.
 */
export class DurableOrganizationTaskAuthority {
  readonly #db: DatabaseSyncType;
  readonly #evidenceKey: Buffer;
  readonly #mutate: (input: Readonly<{ authentication: OrganizationTaskAuthentication; request: ManagedExternalDispatch }>) => Promise<OrganizationTaskMutationResult>;
  readonly #timeoutMs: number;
  readonly #now: () => string;
  constructor(options: {
    readonly dir: string; readonly evidence_key: Uint8Array; readonly remote_timeout_ms?: number; readonly now?: () => string;
    readonly mutate: (input: Readonly<{ authentication: OrganizationTaskAuthentication; request: ManagedExternalDispatch }>) => Promise<OrganizationTaskMutationResult>;
  }) {
    required(options.dir, 'Organization Node authority dir');
    if (options.evidence_key.byteLength !== 32) throw new Error('Organization Node evidence_key must be 32 bytes');
    this.#timeoutMs = options.remote_timeout_ms ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) throw new Error('Organization Node remote_timeout_ms must be positive');
    this.#evidenceKey = Buffer.from(options.evidence_key); this.#mutate = options.mutate; this.#now = options.now ?? (() => new Date().toISOString());
    mkdirSync(options.dir, { recursive: true }); this.#db = new DatabaseSync(join(options.dir, 'organization-task-authority-v1.db'));
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS organization_task_mutations_v1 (
        organization_id TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
        call_id TEXT NOT NULL, request_sha256 TEXT NOT NULL, binding_sha256 TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','receipt')), receipt_json TEXT,
        PRIMARY KEY(organization_id,scope,idempotency_key)
      ) STRICT;`);
  }
  close(): void { this.#db.close(); }
  inspect(authentication: OrganizationTaskAuthentication, idempotency_key: string): Readonly<{ state: 'pending' | 'receipt'; call_id: string; request_sha256: string }> | undefined {
    validateAuthentication(authentication); opaque(idempotency_key, 'Organization Node idempotency_key');
    const row = this.#select(authentication, idempotency_key);
    return row === undefined ? undefined : freeze({ state: row.state, call_id: row.call_id, request_sha256: row.request_sha256 });
  }

  async reserve(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch): Promise<ManagedAdapterDispatchOutcome> {
    validateAuthentication(authentication); validateDispatch(request, this.#now());
    const binding = bindingDigest(authentication, request); const current = this.#reserve(authentication, request, binding);
    if (current !== undefined) return current;
    let result: OrganizationTaskMutationResult;
    try { result = await timeout(this.#timeoutMs, () => this.#mutate({ authentication: freeze(authentication), request: freeze(request) })); }
    catch (error) {
      if (error instanceof TimeoutError) throw new Error('Organization Node task mutation timed out');
      return this.#commitRejected(authentication, request, binding);
    }
    validateMutationResult(result);
    return this.#commitSucceeded(authentication, request, binding, result);
  }

  async status(authentication: OrganizationTaskAuthentication, request: ManagedExternalStatus): Promise<ManagedAdapterStatusOutcome> {
    validateAuthentication(authentication); validateStatus(request);
    const row = this.#select(authentication, request.idempotency_key);
    if (row === undefined) return { kind: 'not_found', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 };
    if (row.call_id !== request.call_id || row.request_sha256 !== request.request_sha256) return conflict(row, request);
    return row.state === 'pending' ? pending(request) : receiptOutcome(request, row.receipt_json!);
  }

  #reserve(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, digest: string): ManagedAdapterDispatchOutcome | undefined {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#select(authentication, request.idempotency_key);
      if (current !== undefined) { this.#db.exec('COMMIT'); return current.binding_sha256 === digest ? (current.state === 'pending' ? pending(request) : receiptOutcome(request, current.receipt_json!)) : conflict(current, request); }
      this.#db.prepare(`INSERT INTO organization_task_mutations_v1(organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,state)
        VALUES(?,?,?,?,?,?, 'pending')`).run(authentication.organization_id, authentication.scope, request.idempotency_key, request.call_id, request.request_sha256, digest);
      this.#db.exec('COMMIT'); return undefined;
    } catch (error) { rollback(this.#db); throw error; }
  }
  #commitSucceeded(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, digest: string, result: OrganizationTaskMutationResult): ManagedAdapterDispatchOutcome {
    const evidence: OrganizationTaskEvidence = {
      authority: 'organization-node', organization_id: authentication.organization_id, scope: authentication.scope,
      object_ref: String((request.args as Record<string, unknown>).task_ref), terminal_state: String((request.args as Record<string, unknown>).terminal_state),
      source_revision: result.source_revision, receipt_id: result.receipt_id, objective_id: request.envelope.objective_id,
      run_id: request.envelope.run_id, call_id: request.call_id, request_sha256: request.request_sha256, binding_sha256: digest,
      attestation_sha256: '',
    };
    const attested = { ...evidence, attestation_sha256: attest(this.#evidenceKey, evidence) };
    const receipt: CommandReceipt = { kind: 'succeeded', call_id: request.call_id, result: attested };
    return this.#commitReceipt(authentication, request, JSON.stringify(receipt));
  }
  #commitRejected(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, _digest: string): ManagedAdapterDispatchOutcome {
    return this.#commitReceipt(authentication, request, JSON.stringify({ kind: 'rejected', call_id: request.call_id, error: 'Organization Node task mutation rejected' } satisfies CommandReceipt));
  }
  #commitReceipt(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, serialized: string): ManagedAdapterDispatchOutcome {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#select(authentication, request.idempotency_key);
      if (current === undefined) throw new Error('Organization Node reservation disappeared');
      if (current.state === 'receipt') { this.#db.exec('COMMIT'); return receiptOutcome(request, current.receipt_json!); }
      this.#db.prepare(`UPDATE organization_task_mutations_v1 SET state='receipt', receipt_json=?
        WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending'`).run(serialized, authentication.organization_id, authentication.scope, request.idempotency_key);
      this.#db.exec('COMMIT'); return receiptOutcome(request, serialized);
    } catch (error) { rollback(this.#db); throw error; }
  }
  #select(authentication: OrganizationTaskAuthentication, idempotencyKey: string): StoredRow | undefined {
    const row = this.#db.prepare(`SELECT call_id,request_sha256,binding_sha256,state,receipt_json FROM organization_task_mutations_v1
      WHERE organization_id=? AND scope=? AND idempotency_key=?`).get(authentication.organization_id, authentication.scope, idempotencyKey) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const base = { call_id: String(row.call_id), request_sha256: String(row.request_sha256), binding_sha256: String(row.binding_sha256), state: String(row.state) as 'pending' | 'receipt' };
    return row.receipt_json === null ? base : { ...base, receipt_json: String(row.receipt_json) };
  }
}

/** HTTP composition for the Organization Node service, including authenticated scope binding. */
export function createOrganizationTaskHttpHandler(options: {
  readonly authority: DurableOrganizationTaskAuthority;
  readonly authenticate: (request: IncomingMessage) => Promise<OrganizationTaskAuthentication | undefined>;
  readonly max_body_bytes?: number;
}): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const limit = options.max_body_bytes ?? 64 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Organization Node max_body_bytes must be positive');
  return async (request, response) => {
    const authentication = await options.authenticate(request).catch(() => undefined);
    if (authentication === undefined) return void writeHttp(response, 401, { code: 'authentication_failed' });
    try {
      const url = new URL(request.url ?? '/', 'http://organization-node.local');
      let outcome: ManagedAdapterDispatchOutcome | ManagedAdapterStatusOutcome;
      if (request.method === 'POST' && url.pathname === '/api/org/v1/agent-svc/tasks/keyed-mutations/reserve') {
        outcome = await options.authority.reserve(authentication, await readJson(request, limit) as ManagedExternalDispatch);
      } else if (request.method === 'GET' && url.pathname === '/api/org/v1/agent-svc/tasks/keyed-mutations/status') {
        outcome = await options.authority.status(authentication, { call_id: url.searchParams.get('call_id') ?? '', idempotency_key: url.searchParams.get('idempotency_key') ?? '', request_sha256: url.searchParams.get('request_sha256') ?? '' });
      } else return void writeHttp(response, 404, { code: 'not_found' });
      writeHttp(response, 200, outcome);
    } catch {
      writeHttp(response, 400, { code: 'invalid_request' });
    }
  };
}

interface StoredRow { readonly call_id: string; readonly request_sha256: string; readonly binding_sha256: string; readonly state: 'pending' | 'receipt'; readonly receipt_json?: string }

/** Kernel-facing client. It accepts only authenticated Organization Node attestations and stores an opaque projection. */
export class OrganizationTaskAuthority implements ManagedExternalAdapter {
  readonly protocol = Object.freeze({ version: 1 as const, dispatch: 'atomic_reserve_and_enqueue' as const, request_digest: 'sha256' as const, status_consistency: 'linearizable' as const, terminal_receipts: 'immutable' as const, retention: 'no_expiry' as const });
  readonly #transport: OrganizationTaskTransport; readonly #evidenceKey: Buffer;
  constructor(options: { readonly transport: OrganizationTaskTransport; readonly evidence_key: Uint8Array }) {
    if (options.evidence_key.byteLength !== 32) throw new Error('Organization Node evidence_key must be 32 bytes');
    this.#transport = options.transport; this.#evidenceKey = Buffer.from(options.evidence_key);
  }
  async dispatch(request: ManagedExternalDispatch): Promise<ManagedAdapterDispatchOutcome> { validateMutationArgs(request.args); return normalizeOutcome(await this.#transport.mutate(request), request, 'mutation', this.#evidenceKey) as ManagedAdapterDispatchOutcome; }
  async status(request: ManagedExternalStatus): Promise<ManagedAdapterStatusOutcome> { return normalizeOutcome(await this.#transport.status(request), request, 'status', this.#evidenceKey) as ManagedAdapterStatusOutcome; }
}

export function organizationTaskPolicyCatalogEntry(authority: OrganizationTaskAuthority): ManagedCommandCatalogEntry {
  return Object.freeze({ full_name: 'organization_assistant.task_mutate', declaration: Object.freeze({ effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup' }), external: authority });
}

/** Evidence policy for receipts already authenticated at the Organization Node boundary. */
export function organizationTaskEvidencePolicy(): EvidenceVerifierPolicyV1 {
  return {
    completion_kinds: ['task_terminal'], progress_kinds: [],
    resolver_id: 'organization-node-task-receipt', resolver_version: 1,
    resolver_semantics_sha256: '9'.repeat(64),
    resolve_source: ({ state, provenance }) => {
      if (provenance.event_family !== 'command.receipt_committed') return undefined;
      const receipt = Object.values(state.command_receipts_by_call_id).find((item) => item.command_receipt_event_id === provenance.event_id);
      if (receipt === undefined || provenance.receipt_id !== receipt.command_receipt_event_id
          || receipt.command.name !== 'organization_assistant.task_mutate' || receipt.receipt.kind !== 'succeeded') return undefined;
      const result = receipt.receipt.result;
      if (!plain(result) || !exact(result, ['kind', 'authority', 'organization_id', 'object_ref', 'terminal_state', 'source_revision', 'receipt_id', 'request_sha256', 'objective_id', 'run_id', 'call_id', 'provenance'])
          || result.kind !== 'organization_task_terminal' || result.authority !== 'organization-node'
          || result.provenance !== 'authenticated_organization_node' || result.objective_id !== receipt.envelope.objective_id
          || result.run_id !== receipt.envelope.run_id || result.call_id !== receipt.envelope.call_id
          || !opaqueValue(result.organization_id) || !opaqueValue(result.object_ref) || !opaqueValue(result.terminal_state)
          || !opaqueValue(result.receipt_id) || !sha(result.request_sha256) || !Number.isSafeInteger(result.source_revision) || result.source_revision < 1) return undefined;
      const objective = state.objectives[receipt.envelope.objective_id];
      if (objective === undefined || objective.subject.authority !== result.authority
          || objective.subject.object_type !== 'task' || objective.subject.object_id !== result.object_ref
          || objective.subject.organization_id !== result.organization_id
          || result.source_revision < objective.admitted_source_revision) return undefined;
      const fingerprint_sha256 = createHash('sha256').update(stable({ receipt_id: result.receipt_id, request_sha256: result.request_sha256, objective_id: result.objective_id, run_id: result.run_id, call_id: result.call_id }), 'utf8').digest('hex');
      return {
        version: 1, resolver_id: 'organization-node-task-receipt', resolver_version: 1,
        resolver_semantics_sha256: '9'.repeat(64), event_id: provenance.event_id, journal_seq: provenance.journal_seq,
        event_family: provenance.event_family, objective_id: receipt.envelope.objective_id, run_id: receipt.envelope.run_id,
        call_id: receipt.envelope.call_id, receipt_id: receipt.command_receipt_event_id, kind: 'task_terminal',
        subject: objective.subject, source_revision: result.source_revision,
        attested_state: { kind: 'task_terminal', state: result.terminal_state }, delivery_binding_ref: null,
        fingerprint_sha256, proof_key: result.receipt_id, progress_semantics: null,
      };
    },
  };
}

export class HttpOrganizationTaskTransport implements OrganizationTaskTransport {
  readonly #baseUrl: string; readonly #session: string; readonly #timeoutMs: number;
  constructor(options: { readonly base_url: string; readonly session: string; readonly timeout_ms?: number }) {
    required(options.base_url, 'Organization Node base_url'); required(options.session, 'Organization Node session'); this.#baseUrl = options.base_url.replace(/\/$/, ''); this.#session = options.session; this.#timeoutMs = options.timeout_ms ?? 10_000;
  }
  mutate(request: ManagedExternalDispatch): Promise<unknown> { return this.#request('/api/org/v1/agent-svc/tasks/keyed-mutations/reserve', 'POST', request); }
  status(request: ManagedExternalStatus): Promise<unknown> { const query = new URLSearchParams({ call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 }); return this.#request(`/api/org/v1/agent-svc/tasks/keyed-mutations/status?${query.toString()}`, 'GET'); }
  async #request(path: string, method: 'GET' | 'POST', body?: unknown): Promise<unknown> {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try { const response = await fetch(`${this.#baseUrl}${path}`, { method, signal: controller.signal, headers: { authorization: `Bearer ${this.#session}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); if (!response.ok) throw new Error(`Organization Node keyed task ${method} ${path} -> ${response.status}`); return await response.json(); }
    finally { clearTimeout(timer); }
  }
}

export function organizationTaskAuthorityFromEnv(): OrganizationTaskAuthority | null {
  const base_url = process.env['ORGANIZATION_NODE_URL']; const session = process.env['ORGANIZATION_NODE_SESSION']; const encoded = process.env['ORGANIZATION_NODE_EVIDENCE_KEY'];
  if (base_url === undefined || session === undefined || encoded === undefined) return null;
  const evidence_key = Buffer.from(encoded, 'base64'); if (evidence_key.byteLength !== 32) throw new Error('ORGANIZATION_NODE_EVIDENCE_KEY must decode to 32 bytes');
  return new OrganizationTaskAuthority({ transport: new HttpOrganizationTaskTransport({ base_url, session }), evidence_key });
}

function normalizeOutcome(value: unknown, request: ManagedExternalDispatch | ManagedExternalStatus, operation: 'mutation' | 'status', key: Buffer): ManagedAdapterDispatchOutcome | ManagedAdapterStatusOutcome {
  if (!plain(value) || typeof value.kind !== 'string') throw new Error(`Organization Node keyed ${operation} response is malformed`);
  if (value.kind === 'not_found') { if (operation !== 'status' || !bindingMatches(value, request)) throw new Error(`Organization Node keyed ${operation} response is malformed`); return freeze(value) as ManagedAdapterStatusOutcome; }
  if (!bindingMatches(value, request)) throw new Error('Organization Node keyed mutation response binding mismatch');
  if (value.kind === 'pending' && exact(value, ['kind', 'call_id', 'idempotency_key', 'request_sha256'])) return freeze(value) as ManagedAdapterDispatchOutcome;
  if (value.kind === 'conflict' && exact(value, ['kind', 'call_id', 'idempotency_key', 'request_sha256', 'existing_call_id', 'existing_idempotency_key', 'existing_request_sha256']) && nonempty(value.existing_call_id) && nonempty(value.existing_idempotency_key) && sha(value.existing_request_sha256)) return freeze(value) as ManagedAdapterDispatchOutcome;
  if (value.kind === 'receipt' && exact(value, ['kind', 'call_id', 'idempotency_key', 'request_sha256', 'receipt'])) return { kind: 'receipt', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, receipt: normalizeReceipt(value.receipt, request, key) };
  throw new Error(`Organization Node keyed ${operation} response is malformed`);
}
function normalizeReceipt(value: unknown, request: ManagedExternalDispatch | ManagedExternalStatus, key: Buffer): CommandReceipt {
  if (!plain(value) || value.call_id !== request.call_id || typeof value.kind !== 'string') throw new Error('Organization Node keyed mutation response is malformed');
  if (value.kind === 'rejected' && exact(value, ['kind', 'call_id', 'error']) && value.error === 'Organization Node task mutation rejected') return { kind: 'rejected', call_id: request.call_id, error: value.error };
  if (value.kind !== 'succeeded' || !exact(value, ['kind', 'call_id', 'result'])) throw new Error('Organization Node keyed mutation response is malformed');
  const evidence = value.result; if (!validEvidence(evidence, request, key)) throw new Error('Organization Node keyed mutation response is malformed');
  return { kind: 'succeeded', call_id: request.call_id, result: freeze({ kind: 'organization_task_terminal', authority: evidence.authority, organization_id: evidence.organization_id, object_ref: evidence.object_ref, terminal_state: evidence.terminal_state, source_revision: evidence.source_revision, receipt_id: evidence.receipt_id, request_sha256: evidence.request_sha256, objective_id: evidence.objective_id, run_id: evidence.run_id, call_id: evidence.call_id, provenance: 'authenticated_organization_node' }) };
}
function validEvidence(value: unknown, request: ManagedExternalDispatch | ManagedExternalStatus, key: Buffer): value is OrganizationTaskEvidence {
  if (!plain(value) || !exact(value, ['authority', 'organization_id', 'scope', 'object_ref', 'terminal_state', 'source_revision', 'receipt_id', 'objective_id', 'run_id', 'call_id', 'request_sha256', 'binding_sha256', 'attestation_sha256']) || value.authority !== 'organization-node' || !opaqueValue(value.organization_id) || !opaqueValue(value.scope) || !opaqueValue(value.object_ref) || !opaqueValue(value.terminal_state) || !Number.isSafeInteger(value.source_revision) || value.source_revision < 0 || !opaqueValue(value.receipt_id) || !opaqueValue(value.objective_id) || !opaqueValue(value.run_id) || value.call_id !== request.call_id || value.request_sha256 !== request.request_sha256 || !sha(value.binding_sha256) || !sha(value.attestation_sha256)) return false;
  const unsigned = { ...(value as OrganizationTaskEvidence), attestation_sha256: '' };
  return safeEqual(value.attestation_sha256, attest(key, unsigned));
}
function receiptOutcome(request: ManagedExternalStatus | ManagedExternalDispatch, receipt_json: string): ManagedAdapterDispatchOutcome { return { kind: 'receipt', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, receipt: JSON.parse(receipt_json) as CommandReceipt }; }
function pending(request: ManagedExternalStatus | ManagedExternalDispatch): ManagedAdapterDispatchOutcome { return { kind: 'pending', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 }; }
function conflict(row: StoredRow, request: ManagedExternalStatus | ManagedExternalDispatch): ManagedAdapterDispatchOutcome { return { kind: 'conflict', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, existing_call_id: row.call_id, existing_idempotency_key: request.idempotency_key, existing_request_sha256: row.request_sha256 }; }

function validateAdmission(input: OrganizationAdmissionInput): void { if (!['im_trigger', 'task_event', 'scheduled_scan'].includes(input.source)) throw new Error('Organization admission source is invalid'); required(input.delivery_dedupe_key, 'Organization admission delivery_dedupe_key'); opaque(input.object_ref, 'Organization admission object_ref'); if (!Number.isSafeInteger(input.source_revision) || input.source_revision < 0) throw new Error('Organization admission source_revision is invalid'); if (input.delivery_binding_ref !== undefined) required(input.delivery_binding_ref, 'Organization admission delivery_binding_ref'); }
function validateAuthentication(value: OrganizationTaskAuthentication): void { opaque(value.organization_id, 'Organization Node organization_id'); opaque(value.scope, 'Organization Node scope'); opaque(value.session_id, 'Organization Node session_id'); }
function validateDispatch(value: ManagedExternalDispatch, now: string): void { validateStatus(value); validateMutationArgs(value.args); if (!plain(value.envelope) || value.envelope.call_id !== value.call_id || value.envelope.idempotency_key !== value.idempotency_key || !opaqueValue(value.envelope.objective_id) || !opaqueValue(value.envelope.run_id) || !opaqueValue(value.envelope.turn_id) || !opaqueValue(value.envelope.fence_token) || !Number.isSafeInteger(value.envelope.attempt) || value.envelope.attempt < 1 || new Date(value.envelope.deadline_at).toISOString() !== value.envelope.deadline_at || Date.parse(value.envelope.deadline_at) <= Date.parse(now)) throw new Error('Organization Node keyed task request is invalid or expired'); }
function validateStatus(value: ManagedExternalStatus): void { if (!opaqueValue(value.call_id) || !opaqueValue(value.idempotency_key) || !sha(value.request_sha256)) throw new Error('Organization Node keyed task binding is invalid'); }
function validateMutationArgs(value: unknown): void { if (!plain(value)) throw new Error('Organization Node task mutation must be a normalized object'); const allowed = new Set(['operation', 'task_ref', 'mutation_ref', 'terminal_state']); const operations = new Set(['add', 'assign', 'update', 'complete', 'cancel']); const terminalStates = new Set(['open', 'assigned', 'updated', 'done', 'completed', 'cancelled']); if (!Object.keys(value).every((key) => allowed.has(key)) || !operations.has(value.operation) || !opaqueValue(value.task_ref) || !terminalStates.has(value.terminal_state)) throw new Error('Organization Node task mutation must contain only normalized opaque references'); for (const key of ['mutation_ref'] as const) if (value[key] !== undefined && !opaqueValue(value[key])) throw new Error('Organization Node task mutation must contain only normalized opaque references'); }
function validateMutationResult(value: OrganizationTaskMutationResult): void { if (!plain(value) || !opaqueValue(value.receipt_id) || !Number.isSafeInteger(value.source_revision) || value.source_revision < 0) throw new Error('Organization Node task mutation result is invalid'); }
function bindingDigest(auth: OrganizationTaskAuthentication, request: ManagedExternalDispatch): string { return digest({ version: 1, organization_id: auth.organization_id, scope: auth.scope, call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, args: request.args, envelope: request.envelope }); }
function attest(key: Buffer, value: Omit<OrganizationTaskEvidence, 'attestation_sha256'> | OrganizationTaskEvidence): string { return createHmac('sha256', key).update(stable(value), 'utf8').digest('hex'); }
function digest(value: unknown): string { return createHmac('sha256', 'organization-node-binding-v1').update(stable(value), 'utf8').digest('hex'); }
function stable(value: unknown): string { if (value === null || typeof value !== 'object') return JSON.stringify(value); if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`; const record = value as Record<string, unknown>; return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`; }
function bindingMatches(value: Record<string, unknown>, request: ManagedExternalDispatch | ManagedExternalStatus): boolean { return value.call_id === request.call_id && value.idempotency_key === request.idempotency_key && value.request_sha256 === request.request_sha256; }
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean { return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)); }
function plain(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function required(value: unknown, name: string): asserts value is string { if (!nonempty(value)) throw new Error(`${name} must be non-empty`); }
function opaque(value: unknown, name: string): asserts value is string { if (!opaqueValue(value)) throw new Error(`${name} must be an opaque identifier`); }
function opaqueValue(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value); }
function sha(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function freeze<T>(value: T): T { return Object.freeze(value); }
function safeEqual(left: string, right: string): boolean { const a = Buffer.from(left, 'hex'); const b = Buffer.from(right, 'hex'); return a.byteLength === b.byteLength && timingSafeEqual(a, b); }
function rollback(db: DatabaseSyncType): void { try { db.exec('ROLLBACK'); } catch { /* no transaction */ } }
class TimeoutError extends Error {}
async function timeout<T>(milliseconds: number, task: () => Promise<T>): Promise<T> { return await Promise.race([task(), new Promise<T>((_resolve, reject) => setTimeout(() => reject(new TimeoutError()), milliseconds))]); }
async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.byteLength; if (size > limit) throw new Error('request body too large'); chunks.push(bytes); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function writeHttp(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value));
}
