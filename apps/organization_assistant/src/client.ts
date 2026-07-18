export interface AssistantContext {
  assignment: { id: string; principal_id: string; version: number };
  policy: { allowed_capabilities: string[]; approval_required_capabilities: string[]; max_actions_per_hour: number; version: number };
  attention_items: Array<{ id: string; severity: string; title: string; summary: string; entity_id: string; due_at: string }>;
  action_requests: Array<{ id: string; capability: string; target_type: string; target_id: string | null; input: Record<string, unknown>; reason: string; status: string; expires_at: string }>;
  briefings: Array<{ id: string; type: string; title: string; summary: string; created_at: string }>;
}
export interface ProposalInput { capability: string; target_type: string; target_id?: string | null; input: Record<string, unknown>; reason: string; evidence_refs?: string[]; expires_at: string; on_behalf_of?: string | null; idempotency_key: string }
export interface BriefingInput { type: 'daily' | 'weekly' | 'risk' | 'incident'; title: string; summary: string; source_refs?: string[]; idempotency_key: string }
export interface OrganizationAssistantClient {
  context(): Promise<AssistantContext>;
  propose(input: ProposalInput & { assignment_version: number; policy_version: number }): Promise<Record<string, unknown>>;
  createBriefing(input: BriefingInput & { assignment_version: number }): Promise<Record<string, unknown>>;
  claimGrant(requestId: string): Promise<{ grant_token: string; expires_at: string }>;
  execute(requestId: string, grantToken: string, input: Record<string, unknown>): Promise<Record<string, unknown>>;
}
export class HttpOrganizationAssistantClient implements OrganizationAssistantClient {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  constructor(private readonly baseUrl: string, private readonly session: string, options: { readonly fetch?: typeof fetch; readonly timeout_ms?: number } = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeout_ms ?? 10_000;
  }
  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const response = await this.#fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, { ...init, signal: controller.signal, headers: { authorization: `Bearer ${this.session}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init.headers ?? {}) } });
      if (!response.ok) throw new Error(`Organization Node ${path} -> ${response.status}`);
      return await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Organization Node ${path} timed out after ${this.#timeoutMs}ms`);
      if (error instanceof Error && error.message.startsWith('Organization Node ')) throw error;
      throw new Error(`Organization Node ${path} unavailable: ${error instanceof Error ? error.message : String(error)}`);
    } finally { clearTimeout(timer); }
  }
  async context(): Promise<AssistantContext> { const value = await this.request('/api/org/v1/agent-svc/organization/context'); validateAssistantContext(value); return value; }
  propose(input: ProposalInput & { assignment_version: number; policy_version: number }): Promise<Record<string, unknown>> { return this.request('/api/org/v1/agent-svc/organization/action-requests', { method: 'POST', body: JSON.stringify(input) }); }
  createBriefing(input: BriefingInput & { assignment_version: number }): Promise<Record<string, unknown>> { return this.request('/api/org/v1/agent-svc/organization/briefings', { method: 'POST', body: JSON.stringify(input) }); }
  claimGrant(requestId: string): Promise<{ grant_token: string; expires_at: string }> { return this.request(`/api/org/v1/agent-svc/organization/action-requests/${encodeURIComponent(requestId)}/claim-grant`, { method: 'POST', body: '{}' }); }
  execute(requestId: string, grantToken: string, input: Record<string, unknown>): Promise<Record<string, unknown>> { return this.request(`/api/org/v1/agent-svc/organization/actions/${encodeURIComponent(requestId)}/execute`, { method: 'POST', body: JSON.stringify({ grant_token: grantToken, input }) }); }
}

function validateAssistantContext(value: unknown): asserts value is AssistantContext {
  if (!record(value) || !record(value.assignment) || !text(value.assignment.id) || !text(value.assignment.principal_id) || !positiveInteger(value.assignment.version)
      || !record(value.policy) || !stringArray(value.policy.allowed_capabilities) || !stringArray(value.policy.approval_required_capabilities)
      || !positiveInteger(value.policy.max_actions_per_hour) || !positiveInteger(value.policy.version)
      || !Array.isArray(value.attention_items) || !value.attention_items.every(attentionItem)
      || !Array.isArray(value.action_requests) || !value.action_requests.every(actionRequest)
      || !Array.isArray(value.briefings) || !value.briefings.every(briefing)) {
    throw new Error('Organization Node organization context is malformed');
  }
}
function attentionItem(value: unknown): boolean {
  return record(value) && text(value.id) && text(value.severity) && text(value.title)
    && text(value.summary) && text(value.entity_id) && text(value.due_at);
}
function actionRequest(value: unknown): boolean {
  return record(value) && text(value.id) && text(value.capability) && text(value.target_type)
    && (value.target_id === null || text(value.target_id)) && record(value.input)
    && text(value.reason) && text(value.status) && text(value.expires_at);
}
function briefing(value: unknown): boolean {
  return record(value) && text(value.id) && text(value.type) && text(value.title)
    && text(value.summary) && text(value.created_at);
}
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function positiveInteger(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) > 0; }
function stringArray(value: unknown): value is string[] { return Array.isArray(value) && value.every(text); }
