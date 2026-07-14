import type {
  ManagedAdapterDispatchOutcome,
  ManagedAdapterStatusOutcome,
  ManagedExternalAdapter,
  ManagedExternalDispatch,
  ManagedExternalStatus,
  ManagedCommandCatalogEntry,
} from '@block-agent/core/app/types.js';
import type {
  ObjectiveAdmissionPort,
  ObjectiveAdmissionReceipt,
  ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';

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
    required(options.authority, 'Organization admission authority');
    required(options.organization_id, 'Organization admission organization_id');
    this.#authority = options.authority;
    this.#organizationId = options.organization_id;
  }

  async admit(port: ObjectiveAdmissionPort, input: OrganizationAdmissionInput): Promise<ObjectiveAdmissionReceipt> {
    validateAdmission(input);
    const subject = {
      authority: this.#authority,
      organization_id: this.#organizationId,
      object_type: 'task',
      object_id: input.object_ref,
    } as const;
    const admission: ObjectiveAdmissionV1 = {
      version: 1,
      delivery_dedupe_key: input.delivery_dedupe_key,
      canonical_subject: subject,
      source_revision: input.source_revision,
      completion_contract: {
        version: 1,
        mode: 'task',
        requirements: [{
          requirement_id: 'organization-task-terminal',
          kind: 'task_terminal',
          subject,
          minimum_source_revision: 0,
          trusted_issuers: [this.#authority],
        }],
        ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
      },
      ...(input.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: input.delivery_binding_ref }),
    };
    return port.admit(admission);
  }
}

export interface OrganizationTaskTransport {
  mutate(request: ManagedExternalDispatch): Promise<unknown>;
  status(request: ManagedExternalStatus): Promise<unknown>;
}

export interface OrganizationTaskEvidence {
  readonly issuer: string;
  readonly object_ref: string;
  readonly terminal_state: string;
  readonly source_revision: number;
  readonly receipt_id: string;
}

/** A domain-owned trust boundary that emits only opaque, normalized task-terminal evidence. */
export class OrganizationTaskEvidenceVerifier {
  readonly #issuer: string;

  constructor(options: { readonly issuer: string }) {
    required(options.issuer, 'Organization task evidence issuer');
    this.#issuer = options.issuer;
  }

  verify(input: OrganizationTaskEvidence): Readonly<OrganizationTaskEvidence> {
    if (input.issuer !== this.#issuer || !opaqueValue(input.object_ref) || !opaqueValue(input.receipt_id)
        || !opaqueValue(input.terminal_state) || !Number.isSafeInteger(input.source_revision) || input.source_revision < 0) {
      throw new Error('Organization Node task evidence is not trusted');
    }
    return Object.freeze({
      issuer: input.issuer,
      object_ref: input.object_ref,
      terminal_state: input.terminal_state,
      source_revision: input.source_revision,
      receipt_id: input.receipt_id,
    });
  }
}

/**
 * The only task mutation adapter exposed to the Execution Kernel. Its keys, request digest,
 * immutable receipts, and retention requirements are enforced by the Organization Node.
 */
export class OrganizationTaskAuthority implements ManagedExternalAdapter {
  readonly protocol = Object.freeze({
    version: 1 as const,
    dispatch: 'atomic_reserve_and_enqueue' as const,
    request_digest: 'sha256' as const,
    status_consistency: 'linearizable' as const,
    terminal_receipts: 'immutable' as const,
    retention: 'no_expiry' as const,
  });
  readonly #transport: OrganizationTaskTransport;

  constructor(options: { readonly transport: OrganizationTaskTransport }) {
    this.#transport = options.transport;
  }

  async dispatch(request: ManagedExternalDispatch): Promise<ManagedAdapterDispatchOutcome> {
    validateMutationArgs(request.args);
    return validateOutcome(await this.#transport.mutate(request), request, 'mutation') as ManagedAdapterDispatchOutcome;
  }

  async status(request: ManagedExternalStatus): Promise<ManagedAdapterStatusOutcome> {
    return validateOutcome(await this.#transport.status(request), request, 'status') as ManagedAdapterStatusOutcome;
  }
}

export function organizationTaskPolicyCatalogEntry(authority: OrganizationTaskAuthority): ManagedCommandCatalogEntry {
  return Object.freeze({
    full_name: 'organization_assistant.task_mutate',
    declaration: Object.freeze({ effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup' }),
    external: authority,
  });
}

export class HttpOrganizationTaskTransport implements OrganizationTaskTransport {
  readonly #baseUrl: string;
  readonly #session: string;
  readonly #timeoutMs: number;

  constructor(options: { readonly base_url: string; readonly session: string; readonly timeout_ms?: number }) {
    required(options.base_url, 'Organization Node base_url');
    required(options.session, 'Organization Node session');
    this.#baseUrl = options.base_url.replace(/\/$/, '');
    this.#session = options.session;
    this.#timeoutMs = options.timeout_ms ?? 10_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1) throw new Error('Organization Node timeout_ms must be positive');
  }

  mutate(request: ManagedExternalDispatch): Promise<unknown> {
    return this.#request('/api/org/v1/agent-svc/tasks/keyed-mutations/reserve', 'POST', request);
  }

  status(request: ManagedExternalStatus): Promise<unknown> {
    const query = new URLSearchParams({
      call_id: request.call_id,
      idempotency_key: request.idempotency_key,
      request_sha256: request.request_sha256,
    });
    return this.#request(`/api/org/v1/agent-svc/tasks/keyed-mutations/status?${query.toString()}`, 'GET');
  }

  async #request(path: string, method: 'GET' | 'POST', body?: unknown): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await fetch(`${this.#baseUrl}${path}`, {
        method,
        signal: controller.signal,
        headers: { authorization: `Bearer ${this.#session}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`Organization Node keyed task ${method} ${path} -> ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }
}

export function organizationTaskAuthorityFromEnv(): OrganizationTaskAuthority | null {
  const base_url = process.env['ORGANIZATION_NODE_URL'];
  const session = process.env['ORGANIZATION_NODE_SESSION'];
  if (base_url === undefined || session === undefined) return null;
  return new OrganizationTaskAuthority({ transport: new HttpOrganizationTaskTransport({ base_url, session }) });
}

function validateAdmission(input: OrganizationAdmissionInput): void {
  if (!['im_trigger', 'task_event', 'scheduled_scan'].includes(input.source)) throw new Error('Organization admission source is invalid');
  required(input.delivery_dedupe_key, 'Organization admission delivery_dedupe_key');
  opaque(input.object_ref, 'Organization admission object_ref');
  if (!Number.isSafeInteger(input.source_revision) || input.source_revision < 0) throw new Error('Organization admission source_revision is invalid');
  if (input.delivery_binding_ref !== undefined) required(input.delivery_binding_ref, 'Organization admission delivery_binding_ref');
}

function validateMutationArgs(value: unknown): void {
  if (!plain(value)) throw new Error('Organization Node task mutation must be a normalized object');
  const allowed = new Set(['operation', 'task_ref', 'mutation_ref', 'terminal_state']);
  if (!Object.keys(value).every((key) => allowed.has(key)) || !nonempty(value.operation) || !opaqueValue(value.task_ref)) {
    throw new Error('Organization Node task mutation must contain only normalized opaque references');
  }
  for (const key of ['mutation_ref', 'terminal_state'] as const) {
    if (value[key] !== undefined && !opaqueValue(value[key])) {
      throw new Error('Organization Node task mutation must contain only normalized opaque references');
    }
  }
}

function validateOutcome(
  value: unknown,
  request: ManagedExternalDispatch | ManagedExternalStatus,
  operation: 'mutation' | 'status',
): ManagedAdapterDispatchOutcome | ManagedAdapterStatusOutcome {
  if (!plain(value) || typeof value.kind !== 'string') throw new Error(`Organization Node keyed ${operation} response is malformed`);
  if (!['pending', 'receipt', 'conflict', 'not_found'].includes(value.kind)) {
    throw new Error(`Organization Node keyed ${operation} response is malformed`);
  }
  if (value.kind === 'not_found') {
    if (operation !== 'status' || Object.keys(value).length !== 1) throw new Error(`Organization Node keyed ${operation} response is malformed`);
    return value as unknown as ManagedAdapterStatusOutcome;
  }
  if (value.call_id !== request.call_id || value.idempotency_key !== request.idempotency_key || value.request_sha256 !== request.request_sha256) {
    throw new Error('Organization Node keyed mutation response binding mismatch');
  }
  if (value.kind === 'pending' && Object.keys(value).length === 4) return value as unknown as ManagedAdapterDispatchOutcome;
  if (value.kind === 'receipt' && Object.keys(value).length === 5 && validReceipt(value.receipt, request.call_id)) return value as unknown as ManagedAdapterDispatchOutcome;
  if (value.kind === 'conflict' && Object.keys(value).length === 7
      && nonempty(value.existing_call_id) && nonempty(value.existing_idempotency_key) && sha(value.existing_request_sha256)) {
    return value as unknown as ManagedAdapterDispatchOutcome;
  }
  throw new Error(`Organization Node keyed ${operation} response is malformed`);
}

function validReceipt(value: unknown, callId: string): boolean {
  return plain(value) && Object.keys(value).length === 3
    && (value.kind === 'succeeded' || value.kind === 'rejected') && value.call_id === callId
    && (value.kind === 'succeeded' ? Object.hasOwn(value, 'result') : typeof value.error === 'string');
}
function plain(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function sha(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function required(value: unknown, name: string): asserts value is string { if (!nonempty(value)) throw new Error(`${name} must be non-empty`); }
function opaque(value: unknown, name: string): asserts value is string { if (!opaqueValue(value)) throw new Error(`${name} must be an opaque identifier`); }
function opaqueValue(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value); }
