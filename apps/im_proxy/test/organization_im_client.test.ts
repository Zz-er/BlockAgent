import { afterEach, describe, expect, test, vi } from 'vitest';
import { OrganizationImClient } from '../src/im_client.js';

afterEach(() => vi.unstubAllGlobals());

describe('OrganizationImClient', () => {
  test('maps the IM client contract to Organization Node routes without exposing identity in bodies', async () => {
    const calls: Array<{ url: string; method: string; authorization: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => { const url = String(input); calls.push({ url, method: init?.method ?? 'GET', authorization: (init?.headers as Record<string, string>)?.authorization ?? '', ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) }); if (url.includes('/history?')) return new Response(JSON.stringify({ messages: [], latest_seq: 3 }), { status: 200 }); if (url.endsWith('/messages')) return new Response(JSON.stringify({ id: 'msg-a', seq: 4, ts: 1 }), { status: 200 }); return new Response(JSON.stringify({ conversations: [{ id: 'conv-a', kind: 'group', members: ['agent-a'] }] }), { status: 200 }); });
    const client = new OrganizationImClient({ baseUrl: 'http://org-node/', session: 'org-session' });
    await expect(client.listConversations()).resolves.toMatchObject({ conversations: [{ id: 'conv-a' }] }); await expect(client.history('conv-a', 2, 20)).resolves.toMatchObject({ latest_seq: 3 }); await expect(client.send({ conv: 'conv-a', body: 'hello', client_msg_id: 'client-a', mentions: ['all'] })).resolves.toMatchObject({ seq: 4 });
    expect(calls.every((item) => item.authorization === 'Bearer org-session')).toBe(true); expect(calls[2]).toMatchObject({ url: 'http://org-node/api/org/v1/collaboration/messages', method: 'POST', body: { conversation_id: 'conv-a', body: 'hello', client_msg_id: 'client-a', mentions: ['all'] } }); expect(JSON.stringify(calls[2]?.body)).not.toContain('from');
  });
});
