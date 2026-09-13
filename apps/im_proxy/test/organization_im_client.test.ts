import { afterEach, describe, expect, test, vi } from 'vitest';
import { OrganizationImClient } from '../src/im_client.js';
import type { ImPushFrame } from '../src/wire.js';

afterEach(() => vi.unstubAllGlobals());

describe('OrganizationImClient', () => {
  test('maps the IM client contract to Organization Node routes without exposing identity in bodies', async () => {
    const calls: Array<{ url: string; method: string; authorization: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => { const url = String(input); calls.push({ url, method: init?.method ?? 'GET', authorization: (init?.headers as Record<string, string> | undefined)?.authorization ?? '', ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) }); if (url.includes('/history?')) return new Response(JSON.stringify({ messages: [], latest_seq: 3 }), { status: 200 }); if (url.endsWith('/messages')) return new Response(JSON.stringify({ id: 'msg-a', seq: 4, ts: 1 }), { status: 200 }); return new Response(JSON.stringify({ conversations: [{ id: 'conv-a', kind: 'group', members: ['agent-a'] }] }), { status: 200 }); });
    const client = new OrganizationImClient({ baseUrl: 'http://org-node/', session: 'org-session' });
    await expect(client.listConversations()).resolves.toMatchObject({ conversations: [{ id: 'conv-a' }] }); await expect(client.history('conv-a', 2, 20)).resolves.toMatchObject({ latest_seq: 3 }); await expect(client.send({ conv: 'conv-a', body: 'hello', client_msg_id: 'client-a', mentions: ['all'] })).resolves.toMatchObject({ seq: 4 });
    expect(calls.every((item) => item.authorization === 'Bearer org-session')).toBe(true); expect(calls[2]).toMatchObject({ url: 'http://org-node/api/org/v1/collaboration/messages', method: 'POST', body: { conversation_id: 'conv-a', body: 'hello', client_msg_id: 'client-a', mentions: ['all'] } }); expect(JSON.stringify(calls[2]?.body)).not.toContain('from');
  });

  // BUG-004: the poll cursor Map starts EMPTY, and the first poll used `since = cursors.get(id)
  // ?? 0` — replaying each conversation's WHOLE history as new frames on every start (stale
  // wake, focus hijack, a real model call over old messages). seedCursors() lets the host
  // prime the poll position from its durable/bootstrapped consumed_seq BEFORE subscribe.
  test('BUG-004: seeded cursors make the first poll resume at the persisted position (no since=0 history replay)', async () => {
    const historyUrls: string[] = [];
    const frames: ImPushFrame[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/history?')) {
        historyUrls.push(url);
        const since = Number(new URL(url).searchParams.get('since'));
        // The service holds seq 1..5; a correct poll from the seeded cursor (3) sees only 4,5.
        const messages = [4, 5].filter((seq) => seq > since).map((seq) => ({ id: `m${seq}`, conv: 'conv-a', from: 'operator', body: `b${seq}`, ts: 0, seq }));
        return new Response(JSON.stringify({ messages, latest_seq: 5 }), { status: 200 });
      }
      return new Response(JSON.stringify({ conversations: [{ id: 'conv-a', kind: 'group', members: ['agent-a', 'operator'] }] }), { status: 200 });
    });
    const client = new OrganizationImClient({ baseUrl: 'http://org-node', session: 'org-session' });
    client.seedCursors(new Map([['conv-a', 3]]));
    const close = client.subscribe((f) => frames.push(f));
    try {
      await new Promise((r) => setTimeout(r, 50)); // the immediate first poll is async
      expect(historyUrls.length).toBeGreaterThan(0);
      // EVERY history fetch for conv-a resumed from the seeded cursor — never since=0.
      expect(historyUrls.every((u) => new URL(u).searchParams.get('since') === '3')).toBe(true);
      // Only genuinely-new messages (seq > 3) were delivered as frames — no history replay.
      expect(frames.map((f) => (f.type === 'message' ? f.msg.seq : null))).toEqual([4, 5]);
    } finally {
      close();
    }
  });

  test('BUG-004: seeding never moves a poll cursor backwards (a later, lower seed is ignored)', async () => {
    const historyUrls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/history?')) {
        historyUrls.push(url);
        return new Response(JSON.stringify({ messages: [], latest_seq: 9 }), { status: 200 });
      }
      return new Response(JSON.stringify({ conversations: [{ id: 'conv-a', kind: 'group', members: ['agent-a'] }] }), { status: 200 });
    });
    const client = new OrganizationImClient({ baseUrl: 'http://org-node', session: 'org-session' });
    client.seedCursors(new Map([['conv-a', 9]]));
    client.seedCursors(new Map([['conv-a', 3]])); // stale/lower — must not regress the cursor
    const close = client.subscribe(() => {});
    try {
      await new Promise((r) => setTimeout(r, 50));
      expect(historyUrls.length).toBeGreaterThan(0);
      expect(new URL(historyUrls[0]!).searchParams.get('since')).toBe('9');
    } finally {
      close();
    }
  });
});
