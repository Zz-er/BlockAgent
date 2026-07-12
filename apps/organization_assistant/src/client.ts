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
  constructor(private readonly baseUrl: string, private readonly session: string) {}
  private async request(path: string, init: RequestInit = {}): Promise<any> { const response = await fetch(`${this.baseUrl.replace(/\/$/, '')}${path}`, { ...init, headers: { authorization: `Bearer ${this.session}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init.headers ?? {}) } }); if (!response.ok) throw new Error(`Organization Node ${path} -> ${response.status}`); return await response.json(); }
  context(): Promise<AssistantContext> { return this.request('/api/org/v1/agent-svc/organization/context'); }
  propose(input: ProposalInput & { assignment_version: number; policy_version: number }): Promise<Record<string, unknown>> { return this.request('/api/org/v1/agent-svc/organization/action-requests', { method: 'POST', body: JSON.stringify(input) }); }
  createBriefing(input: BriefingInput & { assignment_version: number }): Promise<Record<string, unknown>> { return this.request('/api/org/v1/agent-svc/organization/briefings', { method: 'POST', body: JSON.stringify(input) }); }
  claimGrant(requestId: string): Promise<{ grant_token: string; expires_at: string }> { return this.request(`/api/org/v1/agent-svc/organization/action-requests/${encodeURIComponent(requestId)}/claim-grant`, { method: 'POST', body: '{}' }); }
  execute(requestId: string, grantToken: string, input: Record<string, unknown>): Promise<Record<string, unknown>> { return this.request(`/api/org/v1/agent-svc/organization/actions/${encodeURIComponent(requestId)}/execute`, { method: 'POST', body: JSON.stringify({ grant_token: grantToken, input }) }); }
}
