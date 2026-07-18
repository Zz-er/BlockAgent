import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { HttpOrganizationAssistantClient } from '../src/client.js';

let server: ReturnType<typeof createServer> | undefined;
afterEach(async () => { if (server !== undefined) await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; });

describe('HttpOrganizationAssistantClient', () => {
  test('uses the agent session and named organization-assistant routes', async () => {
    const calls: Array<{ method: string; url: string; authorization?: string; body: unknown }> = [];
    server = createServer((request, response) => { const chunks: Buffer[] = []; request.on('data', (chunk) => chunks.push(Buffer.from(chunk))); request.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); calls.push({ method: request.method ?? '', url: request.url ?? '', ...(typeof request.headers.authorization === 'string' ? { authorization: request.headers.authorization } : {}), body: text === '' ? null : JSON.parse(text) }); response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(request.url?.endsWith('/context') ? { assignment: { id: 'assignment-a', principal_id: 'agent-a', version: 2 }, policy: { allowed_capabilities: [], approval_required_capabilities: [], max_actions_per_hour: 1, version: 3 }, attention_items: [], action_requests: [], briefings: [] } : request.url?.includes('claim-grant') ? { grant_token: 'grant', expires_at: '2026-07-20T00:10:00Z' } : { id: 'result-a', status: 'succeeded' })); }); });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve)); const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; const client = new HttpOrganizationAssistantClient(base, 'agent-session');
    await client.context(); await client.propose({ capability: 'task.create', target_type: 'project', target_id: 'project-a', input: { title: '应对' }, reason: '风险', expires_at: '2026-07-20T00:10:00Z', idempotency_key: 'proposal-a', assignment_version: 2, policy_version: 3 }); await client.createBriefing({ type: 'risk', title: '风险', summary: '临期', idempotency_key: 'briefing-a', assignment_version: 2 }); await client.claimGrant('request/a'); await client.execute('request/a', 'grant', { title: '应对' });
    expect(calls.map((item) => [item.method, item.url])).toEqual([['GET', '/api/org/v1/agent-svc/organization/context'], ['POST', '/api/org/v1/agent-svc/organization/action-requests'], ['POST', '/api/org/v1/agent-svc/organization/briefings'], ['POST', '/api/org/v1/agent-svc/organization/action-requests/request%2Fa/claim-grant'], ['POST', '/api/org/v1/agent-svc/organization/actions/request%2Fa/execute']]);
    expect(calls.every((item) => item.authorization === 'Bearer agent-session')).toBe(true); expect(calls[1]?.body).toMatchObject({ assignment_version: 2, policy_version: 3, capability: 'task.create' }); expect(calls[4]?.body).toEqual({ grant_token: 'grant', input: { title: '应对' } });
  });
});
