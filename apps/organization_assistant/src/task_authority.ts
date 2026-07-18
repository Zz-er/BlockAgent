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
import { managedRequestDigest } from '@block-agent/core/app/managed.js';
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
  readonly terminal_operation?: 'complete' | 'cancel';
  readonly delivery_binding_ref?: string;
}
export interface OrganizationDeliveryBindingResolver {
  resolve_logical_ref(logical_ref: string): string | undefined;
}

export class OrganizationAdmissionAdapter {
  readonly #authority: string;
  readonly #organizationId: string;
  readonly #acceptDeliveryBinding: (value: string) => boolean;
  readonly #imTriggerMode: 'task' | 'reply';
  constructor(options: {
    readonly authority: string;
    readonly organization_id: string;
    readonly accept_delivery_binding?: (value: string) => boolean;
    readonly im_trigger_mode?: 'task' | 'reply';
  }) {
    required(options.authority, 'Organization admission authority'); required(options.organization_id, 'Organization admission organization_id');
    this.#authority = options.authority; this.#organizationId = options.organization_id;
    this.#acceptDeliveryBinding = options.accept_delivery_binding ?? isIssuedDeliveryBinding;
    this.#imTriggerMode = options.im_trigger_mode ?? 'task';
  }
  async admit(port: ObjectiveAdmissionPort, input: OrganizationAdmissionInput): Promise<ObjectiveAdmissionReceipt> {
    validateAdmission(input, this.#acceptDeliveryBinding);
    const subject = { authority: this.#authority, organization_id: this.#organizationId, object_type: 'task', object_id: input.object_ref } as const;
    const reply = input.source === 'im_trigger' && this.#imTriggerMode === 'reply';
    if (reply && input.delivery_binding_ref === undefined) throw new Error('reply admission requires a delivery binding');
    return port.admit({
      version: 1, delivery_dedupe_key: input.delivery_dedupe_key, canonical_subject: subject,
      source_revision: input.source_revision,
      completion_contract: {
        version: 1, mode: reply ? 'reply' : 'task', requirements: [reply ? {
          requirement_id: 'reply-delivered', kind: 'delivery_receipt', subject,
          minimum_source_revision: input.source_revision, trusted_issuers: ['im-delivery'], expected_state: 'sent',
        } : {
          requirement_id: 'organization-task-terminal', kind: 'task_terminal', subject,
          minimum_source_revision: input.source_revision, trusted_issuers: [this.#authority], expected_state: 'complete',
        }],
        ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
      },
      ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
      ...(input.terminal_operation === 'cancel' ? { termination_intent: 'cancel' as const } : {}),
    });
  }
}

/** Composition boundary used by IM ingress, Organization Node events, and scheduled scans. */
export class OrganizationAdmissionComposition {
  readonly #adapter: OrganizationAdmissionAdapter;
  readonly #port: ObjectiveAdmissionPort;
  readonly #deliveryResolver: OrganizationDeliveryBindingResolver;
  constructor(options: { readonly adapter: OrganizationAdmissionAdapter; readonly port: ObjectiveAdmissionPort; readonly delivery_binding_resolver?: OrganizationDeliveryBindingResolver }) {
    this.#adapter = options.adapter; this.#port = options.port; this.#deliveryResolver = options.delivery_binding_resolver ?? { resolve_logical_ref: issuedDeliveryBinding };
  }
  im_trigger(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('im_trigger', input); }
  task_event(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('task_event', input); }
  scheduled_scan(input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> { return this.#admit('scheduled_scan', input); }
  #admit(source: OrganizationAdmissionSource, input: Omit<OrganizationAdmissionInput, 'source'>): Promise<ObjectiveAdmissionReceipt> {
    const delivery_binding_ref = input.delivery_binding_ref === undefined ? undefined : this.#deliveryResolver.resolve_logical_ref(input.delivery_binding_ref);
    if (input.delivery_binding_ref !== undefined && delivery_binding_ref === undefined) throw new Error('Organization admission delivery binding is not a composition-issued handle');
    return this.#adapter.admit(this.#port, { ...input, source, ...(delivery_binding_ref === undefined ? {} : { delivery_binding_ref }) });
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
  readonly operation: 'add' | 'assign' | 'update' | 'complete' | 'cancel'; readonly terminal_state: string; readonly source_revision: number; readonly receipt_id: string;
  readonly objective_id: string; readonly run_id: string; readonly call_id: string; readonly request_sha256: string;
  readonly binding_sha256: string; readonly receipt_sha256: string; readonly attestation_sha256: string;
}

/**
 * Durable Organization Node mutation authority. The execution process is only a keyed client:
 * this service authenticates scope, computes the server binding digest, and retains terminals.
 */
export class DurableOrganizationTaskAuthority {
  readonly #db: DatabaseSyncType;
  readonly #evidenceKey: Buffer;
  readonly #mutate: (input: Readonly<{ authentication: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>; request: ManagedExternalDispatch; signal: AbortSignal }>) => Promise<OrganizationTaskMutationResult>;
  readonly #reconcile: ((input: Readonly<{ authentication: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>; request: ManagedExternalDispatch; signal: AbortSignal }>) => Promise<OrganizationTaskMutationResult | undefined>) | undefined;
  readonly #timeoutMs: number;
  readonly #recoveryTimeoutMs: number;
  readonly #leaseMs: number;
  readonly #ownerId: string;
  readonly #now: () => string;
  readonly #faultHook: ((point: 'after_reservation' | 'after_claim_before_invoke' | 'after_invocation_started') => Promise<void>) | undefined;
  readonly #activeControllers = new Set<AbortController>();
  readonly #activeRemoteCalls = new Set<Promise<unknown>>();
  readonly #activeOperationControllers = new Set<AbortController>();
  readonly #activeOperations = new Set<Promise<unknown>>();
  #closing = false;
  constructor(options: {
    readonly dir: string; readonly evidence_key: Uint8Array; readonly remote_timeout_ms?: number; readonly recovery_timeout_ms?: number; readonly lease_ms?: number; readonly owner_id?: string; readonly now?: () => string;
    readonly fault_hook?: (point: 'after_reservation' | 'after_claim_before_invoke' | 'after_invocation_started') => Promise<void>;
    readonly mutate: (input: Readonly<{ authentication: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>; request: ManagedExternalDispatch; signal: AbortSignal }>) => Promise<OrganizationTaskMutationResult>;
    readonly reconcile?: (input: Readonly<{ authentication: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>; request: ManagedExternalDispatch; signal: AbortSignal }>) => Promise<OrganizationTaskMutationResult | undefined>;
  }) {
    required(options.dir, 'Organization Node authority dir');
    if (options.evidence_key.byteLength !== 32) throw new Error('Organization Node evidence_key must be 32 bytes');
    this.#timeoutMs = options.remote_timeout_ms ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) throw new Error('Organization Node remote_timeout_ms must be positive');
    this.#recoveryTimeoutMs = options.recovery_timeout_ms ?? Math.max(this.#timeoutMs * 3, 300_000);
    if (!Number.isSafeInteger(this.#recoveryTimeoutMs) || this.#recoveryTimeoutMs < this.#timeoutMs) throw new Error('Organization Node recovery_timeout_ms must cover remote_timeout_ms');
    this.#leaseMs = options.lease_ms ?? Math.max(this.#timeoutMs * 2, 1_000);
    if (!Number.isSafeInteger(this.#leaseMs) || this.#leaseMs < this.#timeoutMs) throw new Error('Organization Node lease_ms must cover remote_timeout_ms');
    this.#ownerId = options.owner_id ?? `worker-${randomId()}`; opaque(this.#ownerId, 'Organization Node owner_id');
    this.#evidenceKey = Buffer.from(options.evidence_key); this.#mutate = options.mutate; this.#reconcile = options.reconcile; this.#now = options.now ?? (() => new Date().toISOString()); this.#faultHook = options.fault_hook;
    mkdirSync(options.dir, { recursive: true }); this.#db = new DatabaseSync(join(options.dir, 'organization-task-authority-v1.db'));
    try {
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS organization_task_mutations_v1 (
          organization_id TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
          call_id TEXT NOT NULL, request_sha256 TEXT NOT NULL, binding_sha256 TEXT NOT NULL,
          request_json TEXT NOT NULL, recovery_deadline_at TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'reserved' CHECK(phase IN ('reserved','claimed_not_started','invocation_may_have_committed')), state TEXT NOT NULL CHECK(state IN ('pending','receipt')), receipt_json TEXT,
          claim_owner TEXT, claim_until_ms INTEGER,
          PRIMARY KEY(organization_id,scope,idempotency_key)
        ) STRICT;`);
      const columns = new Set((this.#db.prepare('PRAGMA table_info(organization_task_mutations_v1)').all() as Record<string, unknown>[]).map((row) => String(row.name)));
      const hadPhase = columns.has('phase');
      if (!columns.has('request_json')) this.#db.exec('ALTER TABLE organization_task_mutations_v1 ADD COLUMN request_json TEXT');
      if (!columns.has('recovery_deadline_at')) this.#db.exec('ALTER TABLE organization_task_mutations_v1 ADD COLUMN recovery_deadline_at TEXT');
      if (!columns.has('attempt_count')) this.#db.exec('ALTER TABLE organization_task_mutations_v1 ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0');
      if (!columns.has('phase')) this.#db.exec("ALTER TABLE organization_task_mutations_v1 ADD COLUMN phase TEXT NOT NULL DEFAULT 'reserved'");
      if (!columns.has('claim_owner')) this.#db.exec('ALTER TABLE organization_task_mutations_v1 ADD COLUMN claim_owner TEXT');
      if (!columns.has('claim_until_ms')) this.#db.exec('ALTER TABLE organization_task_mutations_v1 ADD COLUMN claim_until_ms INTEGER');
      const recoveryDeadline = new Date(Date.parse(this.#now()) + this.#recoveryTimeoutMs).toISOString();
      if (!hadPhase) this.#db.exec("UPDATE organization_task_mutations_v1 SET phase=CASE WHEN attempt_count>0 THEN 'invocation_may_have_committed' ELSE 'reserved' END WHERE state='pending'");
      this.#db.prepare(`UPDATE organization_task_mutations_v1 SET recovery_deadline_at=? WHERE state='pending' AND request_json IS NOT NULL AND recovery_deadline_at IS NULL`).run(recoveryDeadline);
      const legacyPending = this.#db.prepare(`SELECT organization_id,scope,idempotency_key,call_id FROM organization_task_mutations_v1 WHERE state='pending' AND request_json IS NULL`).all() as Record<string, unknown>[];
      for (const row of legacyPending) this.#db.prepare(`UPDATE organization_task_mutations_v1 SET state='receipt',receipt_json=?,phase='invocation_may_have_committed' WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending' AND request_json IS NULL`).run(JSON.stringify({ kind: 'rejected', call_id: String(row.call_id), error: 'Organization Node legacy pending mutation cannot be recovered' } satisfies CommandReceipt), String(row.organization_id), String(row.scope), String(row.idempotency_key));
    } catch (error) {
      try { this.#db.close(); } catch { /* Preserve the initialization failure. */ }
      throw error;
    }
  }
  close(): void {
    if (this.#activeOperations.size !== 0 || this.#activeRemoteCalls.size !== 0 || this.#activeControllers.size !== 0) {
      throw new Error('Organization Node task authority close requires quiescence');
    }
    this.#closing = true;
    this.#db.close();
  }
  inspect(authentication: OrganizationTaskAuthentication, idempotency_key: string): Readonly<{ state: 'pending' | 'receipt'; call_id: string; request_sha256: string }> | undefined {
    this.#assertAccepting();
    validateAuthentication(authentication); opaque(idempotency_key, 'Organization Node idempotency_key');
    const row = this.#select(authentication, idempotency_key);
    return row === undefined ? undefined : freeze({ state: row.state, call_id: row.call_id, request_sha256: row.request_sha256 });
  }

  async reserve(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch): Promise<ManagedAdapterDispatchOutcome> {
    return await this.#operate(async (stop) => {
      validateAuthentication(authentication); validateDispatch(request, this.#now());
      this.#fence(stop);
      const binding = bindingDigest(authentication, request); const current = this.#reserve(authentication, request, binding);
      if (current !== undefined) return current;
      await this.#faultHook?.('after_reservation');
      this.#fence(stop);
      const outcome = await this.#drain(authentication.organization_id, authentication.scope, request.idempotency_key, stop);
      return outcome ?? pending(request);
    });
  }

  /** Process one durable reservation. Safe for concurrent workers and crash recovery. */
  async drain_once(stop?: AbortSignal): Promise<boolean> {
    if (stop?.aborted) return false;
    return await this.#operate(async (operationStop) => {
      this.#fence(operationStop);
      const claim = this.#claim();
      if (claim === undefined) return false;
      await this.#executeClaim(claim, operationStop);
      return true;
    }, stop);
  }

  /** Abort and join active domain transports before their SQLite owner is closed. */
  async abort_and_wait_for_quiescence(): Promise<void> {
    this.#closing = true;
    for (;;) {
      for (const controller of this.#activeOperationControllers) controller.abort();
      for (const controller of this.#activeControllers) controller.abort();
      const pending = [...this.#activeOperations, ...this.#activeRemoteCalls];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async status(authentication: OrganizationTaskAuthentication, request: ManagedExternalStatus): Promise<ManagedAdapterStatusOutcome> {
    return await this.#operate(async (stop) => {
      validateAuthentication(authentication); validateStatus(request); this.#fence(stop);
      const row = this.#select(authentication, request.idempotency_key);
      if (row === undefined) return { kind: 'not_found', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 };
      if (row.call_id !== request.call_id || row.request_sha256 !== request.request_sha256) return conflict(row, request);
      return row.state === 'pending' ? pending(request) : receiptOutcome(request, row.receipt_json!);
    });
  }

  #reserve(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, digest: string): ManagedAdapterDispatchOutcome | undefined {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#select(authentication, request.idempotency_key);
      if (current !== undefined) { this.#db.exec('COMMIT'); return current.binding_sha256 === digest ? (current.state === 'pending' ? pending(request) : receiptOutcome(request, current.receipt_json!)) : conflict(current, request); }
      const recoveryDeadline = new Date(Date.parse(this.#now()) + this.#recoveryTimeoutMs).toISOString();
      this.#db.prepare(`INSERT INTO organization_task_mutations_v1(organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,request_json,recovery_deadline_at,state)
        VALUES(?,?,?,?,?,?,?,?, 'pending')`).run(authentication.organization_id, authentication.scope, request.idempotency_key, request.call_id, request.request_sha256, digest, JSON.stringify(freeze(request)), recoveryDeadline);
      this.#db.exec('COMMIT'); return undefined;
    } catch (error) { rollback(this.#db); throw error; }
  }
  #commitSucceeded(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, digest: string, result: OrganizationTaskMutationResult): ManagedAdapterDispatchOutcome {
    const evidence: OrganizationTaskEvidence = {
      authority: 'organization-node', organization_id: authentication.organization_id, scope: authentication.scope,
      object_ref: String((request.args as Record<string, unknown>).task_ref), operation: String((request.args as Record<string, unknown>).operation) as OrganizationTaskEvidence['operation'], terminal_state: String((request.args as Record<string, unknown>).terminal_state),
      source_revision: result.source_revision, receipt_id: result.receipt_id, objective_id: request.envelope.objective_id,
      run_id: request.envelope.run_id, call_id: request.call_id, request_sha256: request.request_sha256, binding_sha256: digest,
      receipt_sha256: receiptDigest(digest, result.receipt_id),
      attestation_sha256: '',
    };
    const attested = { ...evidence, attestation_sha256: attest(this.#evidenceKey, evidence) };
    const receipt: CommandReceipt = { kind: 'succeeded', call_id: request.call_id, result: attested };
    return this.#commitReceipt(authentication, request, JSON.stringify(receipt));
  }
  #commitRejected(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, _digest: string, error = 'Organization Node task mutation rejected'): ManagedAdapterDispatchOutcome {
    return this.#commitReceipt(authentication, request, JSON.stringify({ kind: 'rejected', call_id: request.call_id, error } satisfies CommandReceipt));
  }
  #commitReceipt(authentication: OrganizationTaskAuthentication, request: ManagedExternalDispatch, serialized: string): ManagedAdapterDispatchOutcome {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#select(authentication, request.idempotency_key);
      if (current === undefined) throw new Error('Organization Node reservation disappeared');
      if (current.state === 'receipt') { this.#db.exec('COMMIT'); return receiptOutcome(request, current.receipt_json!); }
      this.#db.prepare(`UPDATE organization_task_mutations_v1 SET state='receipt', receipt_json=?, claim_owner=NULL, claim_until_ms=NULL
        WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending'`).run(serialized, authentication.organization_id, authentication.scope, request.idempotency_key);
      this.#db.exec('COMMIT'); return receiptOutcome(request, serialized);
    } catch (error) { rollback(this.#db); throw error; }
  }
  #select(authentication: OrganizationTaskAuthentication, idempotencyKey: string): StoredRow | undefined {
    const row = this.#db.prepare(`SELECT organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,request_json,recovery_deadline_at,attempt_count,phase,state,receipt_json,claim_owner,claim_until_ms FROM organization_task_mutations_v1
      WHERE organization_id=? AND scope=? AND idempotency_key=?`).get(authentication.organization_id, authentication.scope, idempotencyKey) as Record<string, unknown> | undefined;
    if (row === undefined) return undefined;
    const base = { organization_id: String(row.organization_id), scope: String(row.scope), idempotency_key: String(row.idempotency_key), call_id: String(row.call_id), request_sha256: String(row.request_sha256), binding_sha256: String(row.binding_sha256), request_json: row.request_json === null ? null : String(row.request_json), recovery_deadline_at: row.recovery_deadline_at === null ? null : String(row.recovery_deadline_at), attempt_count: Number(row.attempt_count), phase: String(row.phase) as MutationPhase, state: String(row.state) as 'pending' | 'receipt', ...(row.claim_owner === null ? {} : { claim_owner: String(row.claim_owner) }), ...(row.claim_until_ms === null ? {} : { claim_until_ms: Number(row.claim_until_ms) }) };
    return row.receipt_json === null ? base : { ...base, receipt_json: String(row.receipt_json) };
  }

  async #drain(organizationId: string, scope: string, idempotencyKey: string, stop: AbortSignal): Promise<ManagedAdapterDispatchOutcome | undefined> {
    this.#fence(stop);
    const claim = this.#claim(organizationId, scope, idempotencyKey);
    return claim === undefined ? undefined : await this.#executeClaim(claim, stop);
  }
  #claim(organizationId?: string, scope?: string, idempotencyKey?: string): StoredRow | undefined {
    const now = Date.parse(this.#now()); if (!Number.isFinite(now)) throw new Error('Organization Node clock is invalid');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const scoped = organizationId !== undefined && scope !== undefined && idempotencyKey !== undefined;
      const query = !scoped
        ? `SELECT organization_id,scope,idempotency_key FROM organization_task_mutations_v1 WHERE state='pending' AND (claim_until_ms IS NULL OR claim_until_ms<=?) ORDER BY rowid LIMIT 1`
        : `SELECT organization_id,scope,idempotency_key FROM organization_task_mutations_v1 WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending' AND (claim_until_ms IS NULL OR claim_until_ms<=?)`;
      const selected = (!scoped ? this.#db.prepare(query).get(now) : this.#db.prepare(query).get(organizationId, scope, idempotencyKey, now)) as Record<string, unknown> | undefined;
      if (selected === undefined) { this.#db.exec('COMMIT'); return undefined; }
      const selectedOrganization = String(selected.organization_id); const selectedScope = String(selected.scope); const selectedKey = String(selected.idempotency_key);
      this.#db.prepare(`UPDATE organization_task_mutations_v1 SET claim_owner=?,claim_until_ms=?,attempt_count=attempt_count+1,phase=CASE WHEN phase='invocation_may_have_committed' THEN phase ELSE 'claimed_not_started' END WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending' AND (claim_until_ms IS NULL OR claim_until_ms<=?)`).run(this.#ownerId, now + this.#leaseMs, selectedOrganization, selectedScope, selectedKey, now);
      const row = this.#select({ organization_id: selectedOrganization, scope: selectedScope, session_id: 'recovery' }, selectedKey);
      this.#db.exec('COMMIT'); return row?.claim_owner === this.#ownerId ? row : undefined;
    } catch (error) { rollback(this.#db); throw error; }
  }
  async #executeClaim(row: StoredRow, stop?: AbortSignal): Promise<ManagedAdapterDispatchOutcome> {
    if (row.request_json === null) throw new Error('Organization Node legacy pending mutation cannot be recovered');
    const request = parseStoredRequest(row.request_json);
    if (managedRequestDigest('organization_assistant.task_mutate', request.args, request.envelope) !== row.request_sha256
        || bindingDigest({ organization_id: row.organization_id, scope: row.scope }, request) !== row.binding_sha256) {
      this.#release(row); throw new Error('Organization Node durable request binding is invalid');
    }
    const controller = new AbortController();
    const abortForStop = () => controller.abort();
    this.#activeControllers.add(controller);
    stop?.addEventListener('abort', abortForStop, { once: true });
    try {
      this.#fence(stop);
      if (row.phase === 'invocation_may_have_committed') {
        if (row.recovery_deadline_at === null || Date.parse(row.recovery_deadline_at) < Date.parse(this.#now())) {
          return this.#commitRejected({ organization_id: row.organization_id, scope: row.scope, session_id: 'recovery' }, request, row.binding_sha256, 'Organization Node task mutation recovery deadline exceeded');
        }
        if (this.#reconcile === undefined) {
          this.#release(row);
          throw new Error('Organization Node pending task mutation requires domain reconciliation');
        }
        this.#fence(stop);
        const recovered = await timeout(this.#timeoutMs, () => this.#trackRemote(() => this.#reconcile!({ authentication: freeze({ organization_id: row.organization_id, scope: row.scope }), request: freeze(request), signal: controller.signal })), controller, stop);
        if (recovered === undefined) {
          this.#release(row);
          return pending(request);
        }
        validateMutationResult(recovered);
        return this.#commitSucceeded({ organization_id: row.organization_id, scope: row.scope, session_id: 'recovery' }, request, row.binding_sha256, recovered);
      }
      if (Date.parse(request.envelope.deadline_at) <= Date.parse(this.#now())) return this.#commitRejected({ organization_id: row.organization_id, scope: row.scope, session_id: 'recovery' }, request, row.binding_sha256);
      await this.#faultHook?.('after_claim_before_invoke');
      this.#fence(stop);
      this.#markInvocation(row);
      await this.#faultHook?.('after_invocation_started');
      this.#fence(stop);
      const result = await timeout(this.#timeoutMs, () => this.#trackRemote(() => this.#mutate({ authentication: freeze({ organization_id: row.organization_id, scope: row.scope }), request: freeze(request), signal: controller.signal })), controller, stop);
      validateMutationResult(result);
      return this.#commitSucceeded({ organization_id: row.organization_id, scope: row.scope, session_id: 'recovery' }, request, row.binding_sha256, result);
    } catch (error) {
      controller.abort();
      if (error instanceof TimeoutError) throw new Error('Organization Node task mutation timed out');
      this.#release(row);
      throw error;
    } finally {
      stop?.removeEventListener('abort', abortForStop);
      this.#activeControllers.delete(controller);
    }
  }
  #trackRemote<T>(task: () => Promise<T>): Promise<T> {
    const call = Promise.resolve().then(task);
    this.#activeRemoteCalls.add(call);
    void call.then(
      () => { this.#activeRemoteCalls.delete(call); },
      () => { this.#activeRemoteCalls.delete(call); },
    );
    return call;
  }
  async #operate<T>(task: (stop: AbortSignal) => Promise<T>, inheritedStop?: AbortSignal): Promise<T> {
    this.#assertAccepting();
    const controller = new AbortController();
    const abortInherited = () => controller.abort();
    inheritedStop?.addEventListener('abort', abortInherited, { once: true });
    this.#activeOperationControllers.add(controller);
    const operation = Promise.resolve().then(() => task(controller.signal));
    this.#activeOperations.add(operation);
    try {
      return await operation;
    } finally {
      inheritedStop?.removeEventListener('abort', abortInherited);
      this.#activeOperationControllers.delete(controller);
      this.#activeOperations.delete(operation);
    }
  }
  #assertAccepting(): void { if (this.#closing) throw new Error('Organization Node task authority is closed'); }
  #fence(stop?: AbortSignal): void {
    if (this.#closing || stop?.aborted) throw new ShutdownError('Organization Node task authority is closed');
  }
  #release(row: StoredRow): void {
    this.#db.prepare(`UPDATE organization_task_mutations_v1 SET claim_owner=NULL,claim_until_ms=NULL WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending' AND claim_owner=?`).run(row.organization_id, row.scope, row.idempotency_key, this.#ownerId);
  }
  #markInvocation(row: StoredRow): void {
    const changed = this.#db.prepare(`UPDATE organization_task_mutations_v1 SET phase='invocation_may_have_committed' WHERE organization_id=? AND scope=? AND idempotency_key=? AND state='pending' AND claim_owner=? AND phase='claimed_not_started'`).run(row.organization_id, row.scope, row.idempotency_key, this.#ownerId).changes;
    if (changed !== 1) throw new Error('Organization Node claim was lost before invocation');
  }
}

/** HTTP composition for the Organization Node service, including authenticated scope binding. */
export function createOrganizationTaskHttpHandler(options: {
  readonly authority: DurableOrganizationTaskAuthority;
  readonly authenticate: (request: IncomingMessage) => Promise<OrganizationTaskAuthentication | undefined>;
  readonly authentication_timeout_ms?: number;
  readonly body_timeout_ms?: number;
  readonly max_body_bytes?: number;
}): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const limit = options.max_body_bytes ?? 64 * 1024;
  const authTimeout = options.authentication_timeout_ms ?? 5_000;
  const bodyTimeout = options.body_timeout_ms ?? 5_000;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Organization Node max_body_bytes must be positive');
  if (!Number.isSafeInteger(authTimeout) || authTimeout < 1) throw new Error('Organization Node authentication_timeout_ms must be positive');
  if (!Number.isSafeInteger(bodyTimeout) || bodyTimeout < 1) throw new Error('Organization Node body_timeout_ms must be positive');
  return async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://organization-node.local');
    const reservationPath = '/api/org/v1/agent-svc/tasks/keyed-mutations/reserve';
    const statusPath = '/api/org/v1/agent-svc/tasks/keyed-mutations/status';
    if (!((request.method === 'POST' && url.pathname === reservationPath)
        || (request.method === 'GET' && url.pathname === statusPath))) return false;
    const authentication = await timeout(authTimeout, () => options.authenticate(request)).catch(() => undefined);
    if (authentication === undefined) { writeHttp(response, 401, { code: 'authentication_failed' }); return true; }
    try {
      let outcome: ManagedAdapterDispatchOutcome | ManagedAdapterStatusOutcome;
      if (request.method === 'POST' && url.pathname === reservationPath) {
        outcome = await options.authority.reserve(authentication, await timeout(bodyTimeout, () => readJson(request, limit)) as ManagedExternalDispatch);
      } else if (request.method === 'GET' && url.pathname === statusPath) {
        outcome = await options.authority.status(authentication, { call_id: url.searchParams.get('call_id') ?? '', idempotency_key: url.searchParams.get('idempotency_key') ?? '', request_sha256: url.searchParams.get('request_sha256') ?? '' });
      } else throw new Error('Organization Node route changed after dispatch');
      writeHttp(response, 200, outcome);
      return true;
    } catch (error) {
      if (error instanceof BodyTooLargeError) { writeHttp(response, 413, { code: 'body_too_large' }); return true; }
      if (error instanceof TimeoutError) { request.resume(); writeHttp(response, 408, { code: 'body_timeout' }); return true; }
      writeHttp(response, 400, { code: 'invalid_request' });
      return true;
    }
  };
}

/** Production Organization Node composition: bounded durable recovery and its HTTP mount. */
export class OrganizationTaskNodeComposition {
  readonly http_handler: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
  readonly #authority: DurableOrganizationTaskAuthority;
  readonly #pollMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #inFlight: Promise<void> | undefined;
  #workerAbort: AbortController | undefined;
  #closePromise: Promise<void> | undefined;
  #closed = false;
  constructor(options: {
    readonly authority: DurableOrganizationTaskAuthority;
    readonly authenticate: (request: IncomingMessage) => Promise<OrganizationTaskAuthentication | undefined>;
    readonly recovery_poll_ms?: number;
    readonly authentication_timeout_ms?: number;
    readonly body_timeout_ms?: number;
    readonly max_body_bytes?: number;
  }) {
    this.#authority = options.authority;
    this.#pollMs = options.recovery_poll_ms ?? 1_000;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 1) throw new Error('Organization Node recovery_poll_ms must be positive');
    this.http_handler = createOrganizationTaskHttpHandler(options);
    this.#schedule();
    this.#timer = setInterval(() => this.#schedule(), this.#pollMs);
  }
  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return await this.#closePromise;
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#workerAbort?.abort();
    const inFlight = this.#inFlight;
    const quiescing = this.#authority.abort_and_wait_for_quiescence();
    this.#closePromise = (async () => {
      await inFlight;
      await quiescing;
    })();
    return await this.#closePromise;
  }
  get authority(): DurableOrganizationTaskAuthority { return this.#authority; }
  #schedule(): void {
    if (this.#closed || this.#inFlight !== undefined) return;
    const controller = new AbortController();
    this.#workerAbort = controller;
    const inFlight = this.#authority.drain_once(controller.signal).catch(() => undefined).then(() => undefined);
    this.#inFlight = inFlight;
    void inFlight.then(() => {
      if (this.#inFlight === inFlight) {
        this.#inFlight = undefined;
        this.#workerAbort = undefined;
      }
    });
  }
}

export function createOrganizationTaskNodeComposition(options: ConstructorParameters<typeof OrganizationTaskNodeComposition>[0]): OrganizationTaskNodeComposition {
  return new OrganizationTaskNodeComposition(options);
}

/** Build the shipped Organization Node authority only from an explicit enabled configuration. */
export function createOrganizationTaskNodeCompositionFromEnv(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly fetch?: typeof fetch;
}): OrganizationTaskNodeComposition | undefined {
  const enabled = options.env['ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED'];
  const related = [
    'ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED', 'ORGANIZATION_NODE_EVIDENCE_KEY',
    'ORGANIZATION_NODE_TASK_AUTH_TOKEN', 'ORGANIZATION_NODE_TASK_MUTATOR_TOKEN',
    'ORGANIZATION_NODE_TASK_ORGANIZATION_ID', 'ORGANIZATION_NODE_TASK_SCOPE',
    'ORGANIZATION_NODE_TASK_MUTATOR_URL', 'ORGANIZATION_NODE_TASK_RECONCILER_URL',
    'ORGANIZATION_NODE_TASK_REMOTE_TIMEOUT_MS', 'ORGANIZATION_NODE_TASK_RECOVERY_TIMEOUT_MS',
    'ORGANIZATION_NODE_TASK_RECOVERY_POLL_MS',
  ].filter((name) => options.env[name] !== undefined);
  if (related.length === 0) return undefined;
  if (enabled === undefined || enabled === '0') throw new Error('Organization Node task authority configuration is partial while authority is disabled');
  if (enabled !== '1') throw new Error('Organization Node task authority enabled flag is invalid');
  required(options.dir, 'Organization Node task authority storage');
  const evidence = decodeEvidenceKey(options.env['ORGANIZATION_NODE_EVIDENCE_KEY']);
  const requestToken = requiredEnv(options.env, 'ORGANIZATION_NODE_TASK_AUTH_TOKEN');
  const mutatorToken = requiredEnv(options.env, 'ORGANIZATION_NODE_TASK_MUTATOR_TOKEN');
  const organizationId = requiredEnv(options.env, 'ORGANIZATION_NODE_TASK_ORGANIZATION_ID');
  const scope = requiredEnv(options.env, 'ORGANIZATION_NODE_TASK_SCOPE');
  opaque(organizationId, 'Organization Node task organization_id'); opaque(scope, 'Organization Node task scope');
  const mutateUrl = configuredHttpUrl(options.env, 'ORGANIZATION_NODE_TASK_MUTATOR_URL');
  const reconcileUrl = configuredHttpUrl(options.env, 'ORGANIZATION_NODE_TASK_RECONCILER_URL');
  const remoteTimeoutMs = configuredPositiveInteger(options.env, 'ORGANIZATION_NODE_TASK_REMOTE_TIMEOUT_MS', 10_000);
  const recoveryTimeoutMs = configuredPositiveInteger(options.env, 'ORGANIZATION_NODE_TASK_RECOVERY_TIMEOUT_MS', 60_000);
  const recoveryPollMs = configuredPositiveInteger(options.env, 'ORGANIZATION_NODE_TASK_RECOVERY_POLL_MS', 1_000);
  const request = options.fetch ?? fetch;
  const invoke = async (
    url: string,
    input: Readonly<{ authentication: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>; request: ManagedExternalDispatch; signal: AbortSignal }>,
  ): Promise<OrganizationTaskMutationResult> => {
    const response = await request(url, {
      method: 'POST', signal: input.signal,
      headers: { authorization: `Bearer ${mutatorToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ organization_id: input.authentication.organization_id, scope: input.authentication.scope, request: input.request }),
    });
    if (!response.ok) throw new Error('Organization Node task domain mutator rejected request');
    const result = await response.json() as OrganizationTaskMutationResult;
    validateMutationResult(result);
    return freeze({ receipt_id: result.receipt_id, source_revision: result.source_revision });
  };
  const authority = new DurableOrganizationTaskAuthority({
    dir: options.dir, evidence_key: evidence,
    remote_timeout_ms: remoteTimeoutMs,
    recovery_timeout_ms: recoveryTimeoutMs,
    mutate: (input) => invoke(mutateUrl, input),
    reconcile: async (input) => invoke(reconcileUrl, input),
  });
  try {
    return new OrganizationTaskNodeComposition({
      authority,
      recovery_poll_ms: recoveryPollMs,
      authenticate: async (request) => safeEqualText(request.headers.authorization, `Bearer ${requestToken}`)
        ? { organization_id: organizationId, scope, session_id: 'organization-node-http' }
        : undefined,
    });
  } catch (error) {
    authority.close();
    throw error;
  }
}

interface StoredRow {
  readonly organization_id: string; readonly scope: string; readonly idempotency_key: string;
  readonly call_id: string; readonly request_sha256: string; readonly binding_sha256: string; readonly request_json: string | null; readonly recovery_deadline_at: string | null; readonly attempt_count: number; readonly phase: MutationPhase;
  readonly state: 'pending' | 'receipt'; readonly receipt_json?: string; readonly claim_owner?: string; readonly claim_until_ms?: number;
}
type MutationPhase = 'reserved' | 'claimed_not_started' | 'invocation_may_have_committed';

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
export const ORGANIZATION_NODE_ISSUER = 'organization-node';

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
      if (!plain(result) || !exact(result, ['kind', 'authority', 'organization_id', 'scope', 'object_ref', 'operation', 'terminal_state', 'source_revision', 'receipt_id', 'request_sha256', 'binding_sha256', 'receipt_sha256', 'objective_id', 'run_id', 'call_id', 'provenance'])
          || result.kind !== 'organization_task_terminal' || result.authority !== ORGANIZATION_NODE_ISSUER
          || result.provenance !== 'authenticated_organization_node' || result.objective_id !== receipt.envelope.objective_id
          || result.run_id !== receipt.envelope.run_id || result.call_id !== receipt.envelope.call_id
          || !opaqueValue(result.organization_id) || !opaqueValue(result.scope) || !opaqueValue(result.object_ref) || !['complete', 'cancel'].includes(result.operation) || !opaqueValue(result.terminal_state)
          || !opaqueValue(result.receipt_id) || !sha(result.request_sha256) || !sha(result.binding_sha256) || !sha(result.receipt_sha256) || !Number.isSafeInteger(result.source_revision) || result.source_revision < 1) return undefined;
      if (managedRequestDigest(receipt.command.name, receipt.command.args, receipt.envelope) !== result.request_sha256
          || bindingDigest({ organization_id: result.organization_id, scope: result.scope }, {
            call_id: receipt.envelope.call_id, idempotency_key: receipt.envelope.idempotency_key,
            request_sha256: result.request_sha256, args: receipt.command.args, envelope: receipt.envelope,
          }) !== result.binding_sha256 || receiptDigest(result.binding_sha256, result.receipt_id) !== result.receipt_sha256) return undefined;
      const args = receipt.command.args as Record<string, unknown>;
      if (args.operation !== result.operation || (result.operation === 'complete' && !['done', 'completed'].includes(result.terminal_state)) || (result.operation === 'cancel' && result.terminal_state !== 'cancelled')) return undefined;
      const objective = state.objectives[receipt.envelope.objective_id];
      if (objective === undefined || objective.subject.authority !== result.authority
          || objective.subject.object_type !== 'task' || objective.subject.object_id !== result.object_ref
          || objective.subject.organization_id !== result.organization_id
          || result.source_revision < objective.admitted_source_revision) return undefined;
      const fingerprint_sha256 = createHash('sha256').update(stable({ receipt_id: result.receipt_id, request_sha256: result.request_sha256, binding_sha256: result.binding_sha256, receipt_sha256: result.receipt_sha256, objective_id: result.objective_id, run_id: result.run_id, call_id: result.call_id }), 'utf8').digest('hex');
      return {
        version: 1, resolver_id: 'organization-node-task-receipt', resolver_version: 1,
        resolver_semantics_sha256: '9'.repeat(64), event_id: provenance.event_id, journal_seq: provenance.journal_seq,
        event_family: provenance.event_family, objective_id: receipt.envelope.objective_id, run_id: receipt.envelope.run_id,
        call_id: receipt.envelope.call_id, receipt_id: receipt.command_receipt_event_id, kind: 'task_terminal',
        subject: objective.subject, source_revision: result.source_revision,
        attested_state: { kind: 'task_terminal', state: result.operation }, delivery_binding_ref: null,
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

export interface OrganizationTaskAuthorityConfig {
  readonly base_url: string;
  readonly session: string;
  readonly evidence_key: Buffer;
  readonly organization_id: string;
  readonly startup_timeout_ms: number;
}

const ORGANIZATION_AUTHORITY_ENV = [
  'ORGANIZATION_NODE_URL', 'ORGANIZATION_NODE_SESSION', 'ORGANIZATION_NODE_EVIDENCE_KEY',
  'ORGANIZATION_NODE_ORGANIZATION_ID', 'ORGANIZATION_NODE_STARTUP_TIMEOUT_MS',
] as const;
export function organizationTaskAuthorityConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  requiredForTaskMode = false,
): OrganizationTaskAuthorityConfig | null {
  const configured = ['ORGANIZATION_NODE_URL', 'ORGANIZATION_NODE_SESSION', 'ORGANIZATION_NODE_STARTUP_TIMEOUT_MS']
    .filter((name) => env[name] !== undefined);
  if (env['ORGANIZATION_NODE_EVIDENCE_KEY'] !== undefined && env['ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED'] === undefined) configured.push('ORGANIZATION_NODE_EVIDENCE_KEY');
  if (configured.length === 0) {
    if (requiredForTaskMode) throw new Error('Organization Node authority is required for task-mode Kernel launch');
    return null;
  }
  const requiredNames = ORGANIZATION_AUTHORITY_ENV.slice(0, 4);
  const missing = requiredNames.filter((name) => env[name] === undefined || env[name]!.trim() === '');
  if (missing.length > 0) throw new Error(`Organization Node authority configuration is incomplete: ${missing.join(', ')}`);
  const base_url = configuredHttpUrl(env, 'ORGANIZATION_NODE_URL');
  const session = requiredEnv(env, 'ORGANIZATION_NODE_SESSION');
  const organization_id = requiredEnv(env, 'ORGANIZATION_NODE_ORGANIZATION_ID');
  opaque(session, 'Organization Node session');
  opaque(organization_id, 'Organization Node organization_id');
  const startup_timeout_ms = configuredPositiveInteger(env, 'ORGANIZATION_NODE_STARTUP_TIMEOUT_MS', 5_000);
  if (startup_timeout_ms > 30_000) throw new Error('Organization Node ORGANIZATION_NODE_STARTUP_TIMEOUT_MS is invalid');
  return { base_url, session, evidence_key: decodeEvidenceKey(env['ORGANIZATION_NODE_EVIDENCE_KEY']), organization_id, startup_timeout_ms };
}

export function organizationTaskAuthorityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  requiredForTaskMode = false,
): OrganizationTaskAuthority | null {
  const config = organizationTaskAuthorityConfigFromEnv(env, requiredForTaskMode);
  return config === null ? null : new OrganizationTaskAuthority({
    transport: new HttpOrganizationTaskTransport({ base_url: config.base_url, session: config.session }),
    evidence_key: config.evidence_key,
  });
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
  if (value.kind === 'rejected' && exact(value, ['kind', 'call_id', 'error']) && ['Organization Node task mutation rejected', 'Organization Node task mutation recovery deadline exceeded', 'Organization Node legacy pending mutation cannot be recovered'].includes(value.error)) return { kind: 'rejected', call_id: request.call_id, error: value.error };
  if (value.kind !== 'succeeded' || !exact(value, ['kind', 'call_id', 'result'])) throw new Error('Organization Node keyed mutation response is malformed');
  const evidence = value.result; if (!validEvidence(evidence, request, key)) throw new Error('Organization Node keyed mutation response is malformed');
  return { kind: 'succeeded', call_id: request.call_id, result: freeze({ kind: evidence.operation === 'complete' || evidence.operation === 'cancel' ? 'organization_task_terminal' : 'organization_task_nonterminal', authority: evidence.authority, organization_id: evidence.organization_id, scope: evidence.scope, object_ref: evidence.object_ref, operation: evidence.operation, terminal_state: evidence.terminal_state, source_revision: evidence.source_revision, receipt_id: evidence.receipt_id, request_sha256: evidence.request_sha256, binding_sha256: evidence.binding_sha256, receipt_sha256: evidence.receipt_sha256, objective_id: evidence.objective_id, run_id: evidence.run_id, call_id: evidence.call_id, provenance: 'authenticated_organization_node' }) };
}
function validEvidence(value: unknown, request: ManagedExternalDispatch | ManagedExternalStatus, key: Buffer): value is OrganizationTaskEvidence {
  if (!plain(value) || !exact(value, ['authority', 'organization_id', 'scope', 'object_ref', 'operation', 'terminal_state', 'source_revision', 'receipt_id', 'objective_id', 'run_id', 'call_id', 'request_sha256', 'binding_sha256', 'receipt_sha256', 'attestation_sha256']) || value.authority !== 'organization-node' || !opaqueValue(value.organization_id) || !opaqueValue(value.scope) || !opaqueValue(value.object_ref) || !['add', 'assign', 'update', 'complete', 'cancel'].includes(value.operation) || !opaqueValue(value.terminal_state) || !Number.isSafeInteger(value.source_revision) || value.source_revision < 1 || !opaqueValue(value.receipt_id) || !opaqueValue(value.objective_id) || !opaqueValue(value.run_id) || value.call_id !== request.call_id || value.request_sha256 !== request.request_sha256 || !sha(value.binding_sha256) || receiptDigest(value.binding_sha256, value.receipt_id) !== value.receipt_sha256 || !sha(value.attestation_sha256)) return false;
  const unsigned = { ...(value as OrganizationTaskEvidence), attestation_sha256: '' };
  return safeEqual(value.attestation_sha256, attest(key, unsigned));
}
function receiptOutcome(request: ManagedExternalStatus | ManagedExternalDispatch, receipt_json: string): ManagedAdapterDispatchOutcome { return { kind: 'receipt', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, receipt: JSON.parse(receipt_json) as CommandReceipt }; }
function pending(request: ManagedExternalStatus | ManagedExternalDispatch): ManagedAdapterDispatchOutcome { return { kind: 'pending', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 }; }
function conflict(row: StoredRow, request: ManagedExternalStatus | ManagedExternalDispatch): ManagedAdapterDispatchOutcome { return { kind: 'conflict', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, existing_call_id: row.call_id, existing_idempotency_key: request.idempotency_key, existing_request_sha256: row.request_sha256 }; }

function validateAdmission(input: OrganizationAdmissionInput, acceptDeliveryBinding: (value: string) => boolean): void { if (!['im_trigger', 'task_event', 'scheduled_scan'].includes(input.source)) throw new Error('Organization admission source is invalid'); required(input.delivery_dedupe_key, 'Organization admission delivery_dedupe_key'); opaque(input.object_ref, 'Organization admission object_ref'); if (!Number.isSafeInteger(input.source_revision) || input.source_revision < 1 || (input.terminal_operation !== undefined && !['complete', 'cancel'].includes(input.terminal_operation))) throw new Error('Organization admission source_revision is invalid'); if (input.delivery_binding_ref !== undefined && !acceptDeliveryBinding(input.delivery_binding_ref)) throw new Error('Organization admission delivery binding is invalid'); }
function validateAuthentication(value: OrganizationTaskAuthentication): void { opaque(value.organization_id, 'Organization Node organization_id'); opaque(value.scope, 'Organization Node scope'); opaque(value.session_id, 'Organization Node session_id'); }
function validateDispatch(value: ManagedExternalDispatch, now: string): void { validateStatus(value); validateMutationArgs(value.args); if (!plain(value.envelope) || value.envelope.call_id !== value.call_id || value.envelope.idempotency_key !== value.idempotency_key || !opaqueValue(value.envelope.objective_id) || !opaqueValue(value.envelope.run_id) || !opaqueValue(value.envelope.turn_id) || !opaqueValue(value.envelope.fence_token) || !Number.isSafeInteger(value.envelope.attempt) || value.envelope.attempt < 1 || new Date(value.envelope.deadline_at).toISOString() !== value.envelope.deadline_at || Date.parse(value.envelope.deadline_at) <= Date.parse(now) || managedRequestDigest('organization_assistant.task_mutate', value.args, value.envelope) !== value.request_sha256) throw new Error('Organization Node keyed task request is invalid or expired'); }
function validateStatus(value: ManagedExternalStatus): void { if (!opaqueValue(value.call_id) || !opaqueValue(value.idempotency_key) || !sha(value.request_sha256)) throw new Error('Organization Node keyed task binding is invalid'); }
function validateMutationArgs(value: unknown): void { if (!plain(value)) throw new Error('Organization Node task mutation must be a normalized object'); const allowed = new Set(['operation', 'task_ref', 'mutation_ref', 'terminal_state']); const valid = (value.operation === 'add' && value.terminal_state === 'open') || (value.operation === 'assign' && value.terminal_state === 'assigned') || (value.operation === 'update' && value.terminal_state === 'updated') || (value.operation === 'complete' && (value.terminal_state === 'done' || value.terminal_state === 'completed')) || (value.operation === 'cancel' && value.terminal_state === 'cancelled'); if (!Object.keys(value).every((key) => allowed.has(key)) || !valid || !opaqueValue(value.task_ref)) throw new Error('Organization Node task mutation must contain only normalized opaque references'); for (const key of ['mutation_ref'] as const) if (value[key] !== undefined && !opaqueValue(value[key])) throw new Error('Organization Node task mutation must contain only normalized opaque references'); }
function validateMutationResult(value: OrganizationTaskMutationResult): void { if (!plain(value) || !opaqueValue(value.receipt_id) || !Number.isSafeInteger(value.source_revision) || value.source_revision < 1) throw new Error('Organization Node task mutation result is invalid'); }
function bindingDigest(auth: Pick<OrganizationTaskAuthentication, 'organization_id' | 'scope'>, request: ManagedExternalDispatch): string { return digest({ version: 1, organization_id: auth.organization_id, scope: auth.scope, call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, args: request.args, envelope: request.envelope }); }
function receiptDigest(binding_sha256: string, receipt_id: string): string { return digest({ version: 1, binding_sha256, receipt_id }); }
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
function safeEqualText(left: string | string[] | undefined, right: string): boolean { if (typeof left !== 'string') return false; const a = Buffer.from(left); const b = Buffer.from(right); return a.byteLength === b.byteLength && timingSafeEqual(a, b); }
function decodeEvidenceKey(encoded: string | undefined): Buffer { if (encoded === undefined) throw new Error('Organization Node evidence key is required'); const key = Buffer.from(encoded, 'base64'); if (key.byteLength !== 32) throw new Error('Organization Node evidence key is invalid'); return key; }
function requiredEnv(env: NodeJS.ProcessEnv, name: string): string { const value = env[name]; if (value === undefined || value.trim() === '') throw new Error(`Organization Node ${name} is required`); return value; }
function configuredHttpUrl(env: NodeJS.ProcessEnv, name: string): string { const value = requiredEnv(env, name); try { const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '') throw new Error('invalid'); return url.toString(); } catch { throw new Error(`Organization Node ${name} is invalid`); } }
function configuredPositiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number { const value = env[name]; if (value === undefined) return fallback; const parsed = Number(value); if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`Organization Node ${name} is invalid`); return parsed; }
function rollback(db: DatabaseSyncType): void { try { db.exec('ROLLBACK'); } catch { /* no transaction */ } }
class TimeoutError extends Error {}
class ShutdownError extends Error {}
class BodyTooLargeError extends Error {}
async function timeout<T>(milliseconds: number, task: () => Promise<T>, controller?: AbortController, stop?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeStop: (() => void) | undefined;
  try {
    const stopped = stop === undefined ? undefined : new Promise<T>((_resolve, reject) => {
      const abort = () => { controller?.abort(); reject(new ShutdownError()); };
      if (stop.aborted) abort();
      else {
        stop.addEventListener('abort', abort, { once: true });
        removeStop = () => stop.removeEventListener('abort', abort);
      }
    });
    return await Promise.race([
      task(),
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => { controller?.abort(); reject(new TimeoutError()); }, milliseconds); }),
      ...(stopped === undefined ? [] : [stopped]),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    removeStop?.();
  }
}
function parseStoredRequest(value: string): ManagedExternalDispatch {
  const parsed = JSON.parse(value) as ManagedExternalDispatch;
  validateStatus(parsed); validateMutationArgs(parsed.args);
  if (!plain(parsed.envelope) || parsed.envelope.call_id !== parsed.call_id || parsed.envelope.idempotency_key !== parsed.idempotency_key || !opaqueValue(parsed.envelope.objective_id) || !opaqueValue(parsed.envelope.run_id) || !opaqueValue(parsed.envelope.turn_id) || !opaqueValue(parsed.envelope.fence_token) || !Number.isSafeInteger(parsed.envelope.attempt) || parsed.envelope.attempt < 1 || new Date(parsed.envelope.deadline_at).toISOString() !== parsed.envelope.deadline_at || managedRequestDigest('organization_assistant.task_mutate', parsed.args, parsed.envelope) !== parsed.request_sha256) throw new Error('Organization Node durable request is invalid');
  return parsed;
}
function randomId(): string { return createHash('sha256').update(`${process.pid}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 24); }
function issuedDeliveryBinding(logicalRef: string): string | undefined {
  if (typeof logicalRef !== 'string' || !/^org-delivery:[A-Za-z0-9._-]{1,128}$/.test(logicalRef)) return undefined;
  return `org-delivery:${createHash('sha256').update(logicalRef, 'utf8').digest('hex')}`;
}
function isIssuedDeliveryBinding(value: string): boolean { return /^org-delivery:[a-f0-9]{64}$/.test(value); }
async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) { const bytes = Buffer.from(chunk); size += bytes.byteLength; if (size > limit) throw new BodyTooLargeError('request body too large'); chunks.push(bytes); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function writeHttp(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(value));
}
