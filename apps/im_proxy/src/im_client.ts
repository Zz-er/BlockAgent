/**
 * apps/im_proxy/src/im_client.ts — ImClient: the IM service binding (network-isolated).
 *
 * This is the ONLY file in apps/im_proxy with a network dependency (`fetch` + a lazily
 * imported `ws`), mirroring memory_letta's `LettaMemoryStore` (DR-M4): the SDK/transport
 * is locked in here, the manifest only `import { ImClient, type ImClientApi }`. core's
 * runtime closure stays empty (CI core-closure) — apps/im_proxy is a cli runtime dep +
 * core devDep.
 *
 * Two surfaces:
 *   - `ImClientApi`  — the narrow interface the manifest depends on (so a test injects a
 *     fake client with zero network). REST request/response + history/conversations +
 *     a `subscribe(onFrame)` push seam.
 *   - `ImClient`     — the real, fetch/ws-backed implementation. The token is held
 *     PRIVATELY here (constructor param), never in App state, never rendered (im-proxy.md
 *     §3) — same discipline as memory_letta keeping base_url/key out of state.
 *
 * Trust (im-proxy.md §6): the IM service is the remote source of truth. The proxy is a
 * THIN projection — it forwards commands and folds pushes; it implements no service logic.
 *
 * Outbound `net:http` capability is declared on the COMMANDS (manifest.ts), not here.
 */

import type {
  ImConversationsResponse,
  ImGroupCreateResponse,
  ImGroupMemberResponse,
  ImGroupSetOwnerResponse,
  ImHistoryResponse,
  ImPushFrame,
  ImSendResponse,
} from './wire.js';

/**
 * ImClientApi — the narrow network surface the BlockApp depends on. The manifest holds
 * one of these; the real `ImClient` and the test fake both implement it, so the manifest
 * never touches `fetch`/`ws` directly. Every method is the proxy's THIN forward to a REST
 * endpoint, plus `subscribe` for the WS push seam.
 */
export interface ImClientApi {
  /** GET /im/conversations — this principal's conversation list (first screen). */
  listConversations(): Promise<ImConversationsResponse>;
  /** GET /im/history?conv=&since=&limit= — per-conv backfill (seq > since, ascending). */
  history(conv: string, since: number, limit?: number): Promise<ImHistoryResponse>;
  /** POST /im/send — send a message (from is token-derived server-side, §7). */
  send(req: {
    conv: string;
    body: string;
    client_msg_id: string;
    mentions?: string[];
  }): Promise<ImSendResponse>;
  /** POST /im/group/create — create a group (user/console only at the command gate). */
  createGroup(req: { title: string; members: string[] }): Promise<ImGroupCreateResponse>;
  /** POST /im/group/add_member. */
  addMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse>;
  /** POST /im/group/remove_member. */
  removeMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse>;
  /** POST /im/group/set_owner — transfer ownership. */
  setOwner(req: { conv: string; owner_id: string }): Promise<ImGroupSetOwnerResponse>;
  /**
   * WS /im/subscribe — open the multiplexed push stream. `onFrame` is called for each
   * frame; the returned thunk closes the stream. The proxy's WS handler does dedupe +
   * coalesce + ingest on top of this raw frame feed (manifest.ts §4).
   */
  subscribe(onFrame: (frame: ImPushFrame) => void): () => void;
  /**
   * OPTIONAL polling-client seam (D2d / BUG-004): seed the per-conversation poll cursors
   * from the host's durable/bootstrapped `consumed_seq` BEFORE `subscribe`, so the first
   * poll resumes at the persisted position instead of replaying the whole history from
   * `since=0` (which re-wakes the agent on stale messages at every start). Push-based
   * clients (the WS ImClient — the server only pushes new frames) have no poll cursor and
   * simply do not implement this.
   */
  seedCursors?(cursors: ReadonlyMap<string, number>): void;
  /** Graceful teardown — close the WS (on_uninstall; never deletes durable data, INV #5). */
  close(): void;
}

/** Construction options for the real ImClient. */
export interface ImClientOptions {
  /** IM service base URL, e.g. http://localhost:8083 — the `/im` REST + WS host. */
  baseUrl: string;
  /**
   * Opaque bearer token bound to this principal. Held privately here; NEVER stored in App
   * state, NEVER rendered (im-proxy.md §3). The service derives `from`/`owner` from it.
   */
  token: string;
}

/**
 * Lazy-loaded `ws` module cache. Imported on first `subscribe` so a build that does not
 * actually open a WS (e.g. a REST-only or offline run) never loads the transport, and
 * core — which only `import type`s through the manifest — never pulls it in (DR-M4).
 */
let _wsModule: typeof import('ws') | null = null;
async function getWs(): Promise<typeof import('ws')> {
  if (_wsModule === null) _wsModule = await import('ws');
  return _wsModule;
}

/**
 * ImClient — the real fetch/ws-backed IM service binding. Degrades rather than throwing
 * on a transport failure where it can (mirrors LettaMemoryStore): `listConversations`/
 * `history` return empty on a network error so a boot/backfill never crashes the turn
 * loop; `send` and the group-management calls surface the error to the command (the
 * command reports `ok:false`).
 */
export class ImClient implements ImClientApi {
  private readonly baseUrl: string;
  private readonly token: string;
  /** The open WS, lazily created by `subscribe`; closed by `close`. */
  private socket: { close(): void } | null = null;

  constructor(opts: ImClientOptions) {
    // Normalize trailing slash so `${base}/im/...` never doubles up.
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
  }

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
    };
  }

  private async getJson<T>(path: string, fallback: T): Promise<T> {
    try {
      const res = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() });
      if (!res.ok) return fallback;
      return (await res.json()) as T;
    } catch {
      // Transport down → degrade (the proxy is a bounded window; the service is truth).
      return fallback;
    }
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`IM ${path} failed: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async listConversations(): Promise<ImConversationsResponse> {
    return this.getJson<ImConversationsResponse>('/im/conversations', { conversations: [] });
  }

  async history(conv: string, since: number, limit?: number): Promise<ImHistoryResponse> {
    const q = new URLSearchParams({ conv, since: String(since) });
    if (limit !== undefined) q.set('limit', String(limit));
    return this.getJson<ImHistoryResponse>(`/im/history?${q.toString()}`, {
      messages: [],
      latest_seq: since,
    });
  }

  async send(req: {
    conv: string;
    body: string;
    client_msg_id: string;
    mentions?: string[];
  }): Promise<ImSendResponse> {
    // NB: no `from` in the body — the service derives it from the token (§7 server fence).
    return this.postJson<ImSendResponse>('/im/send', req);
  }

  async createGroup(req: { title: string; members: string[] }): Promise<ImGroupCreateResponse> {
    return this.postJson<ImGroupCreateResponse>('/im/group/create', req);
  }

  async addMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse> {
    return this.postJson<ImGroupMemberResponse>('/im/group/add_member', req);
  }

  async removeMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse> {
    return this.postJson<ImGroupMemberResponse>('/im/group/remove_member', req);
  }

  async setOwner(req: { conv: string; owner_id: string }): Promise<ImGroupSetOwnerResponse> {
    return this.postJson<ImGroupSetOwnerResponse>('/im/group/set_owner', req);
  }

  subscribe(onFrame: (frame: ImPushFrame) => void): () => void {
    // Open the WS lazily (and asynchronously — the `ws` import is dynamic). The returned
    // thunk closes whatever socket has been opened by the time it runs.
    void this.openSocket(onFrame);
    return () => this.close();
  }

  private async openSocket(onFrame: (frame: ImPushFrame) => void): Promise<void> {
    const { WebSocket } = await getWs();
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/im/subscribe`;
    const socket = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${this.token}` } });
    this.socket = socket;
    // CRITICAL: the `ws` WebSocket is an EventEmitter — an unhandled 'error' event is RE-THROWN
    // by Node and crashes the whole process. A connection failure (the IM service is absent /
    // not yet up) MUST be a graceful degrade, not a crash: drop the socket, no live push this
    // session (the HTTP fetch path already degrades and on_install never throws). Without this
    // handler, enabling im_proxy before its service is running kills the agent process.
    socket.on('error', () => {
      this.socket = null;
    });
    socket.on('message', (data: { toString(): string }) => {
      try {
        const frame = JSON.parse(data.toString()) as ImPushFrame;
        onFrame(frame);
      } catch {
        // A malformed frame is dropped — never crashes the push handler.
      }
    });
  }

  close(): void {
    try {
      this.socket?.close();
    } catch {
      /* already closed — closing twice is harmless */
    }
    this.socket = null;
  }
}

/** Organization Node implementation used by BlockAI-team deployments. */
export class OrganizationImClient implements ImClientApi {
  private readonly baseUrl: string;
  private readonly session: string;
  private readonly cursors = new Map<string, number>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  constructor(opts: { baseUrl: string; session: string }) { this.baseUrl = opts.baseUrl.replace(/\/+$/, ''); this.session = opts.session; }
  private headers(): Record<string, string> { return { authorization: `Bearer ${this.session}`, 'content-type': 'application/json' }; }
  private async getJson<T>(path: string, fallback: T): Promise<T> { try { const response = await fetch(`${this.baseUrl}${path}`, { headers: this.headers() }); return response.ok ? await response.json() as T : fallback; } catch { return fallback; } }
  private async request<T>(method: string, path: string, body?: unknown): Promise<T> { const response = await fetch(`${this.baseUrl}${path}`, { method, headers: this.headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); if (!response.ok) throw new Error(`Organization collaboration ${path} failed: HTTP ${response.status}`); return await response.json() as T; }
  async listConversations(): Promise<ImConversationsResponse> { return this.getJson('/api/org/v1/collaboration/conversations', { conversations: [] }); }
  async history(conv: string, since: number, limit?: number): Promise<ImHistoryResponse> { const query = new URLSearchParams({ since: String(since), limit: String(limit ?? 50) }); return this.getJson(`/api/org/v1/collaboration/conversations/${encodeURIComponent(conv)}/history?${query}`, { messages: [], latest_seq: since }); }
  async send(req: { conv: string; body: string; client_msg_id: string; mentions?: string[] }): Promise<ImSendResponse> { return this.request('POST', '/api/org/v1/collaboration/messages', { conversation_id: req.conv, body: req.body, client_msg_id: req.client_msg_id, ...(req.mentions === undefined ? {} : { mentions: req.mentions }) }); }
  async createGroup(req: { title: string; members: string[] }): Promise<ImGroupCreateResponse> { return { conv: await this.request('POST', '/api/org/v1/collaboration/groups', req) } as ImGroupCreateResponse; }
  async addMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse> { return { conv: await this.request('POST', `/api/org/v1/collaboration/groups/${encodeURIComponent(req.conv)}/members`, { principal_id: req.principal_id }) } as ImGroupMemberResponse; }
  async removeMember(req: { conv: string; principal_id: string }): Promise<ImGroupMemberResponse> { return { conv: await this.request('DELETE', `/api/org/v1/collaboration/groups/${encodeURIComponent(req.conv)}/members/${encodeURIComponent(req.principal_id)}`) } as ImGroupMemberResponse; }
  async setOwner(req: { conv: string; owner_id: string }): Promise<ImGroupSetOwnerResponse> { return { conv: await this.request('PUT', `/api/org/v1/collaboration/groups/${encodeURIComponent(req.conv)}/owner`, { owner_id: req.owner_id }) } as ImGroupSetOwnerResponse; }
  subscribe(onFrame: (frame: ImPushFrame) => void): () => void { if (this.pollTimer !== null) return () => this.close(); const poll = async (): Promise<void> => { if (this.polling) return; this.polling = true; try { const { conversations } = await this.listConversations(); for (const conversation of conversations) { const since = this.cursors.get(conversation.id) ?? 0; const page = await this.history(conversation.id, since, 100); for (const msg of page.messages) onFrame({ type: 'message', conv: conversation.id, msg }); this.cursors.set(conversation.id, Math.max(since, page.latest_seq)); } } finally { this.polling = false; } }; void poll(); this.pollTimer = setInterval(() => void poll(), 2000); this.pollTimer.unref?.(); return () => this.close(); }
  /** Seed the poll cursors from the host's consumed positions (BUG-004) — never moves one backwards. */
  seedCursors(cursors: ReadonlyMap<string, number>): void { for (const [conversation, seq] of cursors) { const prior = this.cursors.get(conversation) ?? 0; if (seq > prior) this.cursors.set(conversation, seq); } }
  close(): void { if (this.pollTimer !== null) clearInterval(this.pollTimer); this.pollTimer = null; }
}
