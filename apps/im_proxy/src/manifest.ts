/**
 * apps/im_proxy/src/manifest.ts — the `im_proxy` BlockApp.
 *
 * im_proxy projects an external IM service into agent context as a STATEFUL chat block.
 * It is a STANDARD BlockApp (no back door): state + pure builders + commands + contract,
 * isomorphic to the built-in `messages` app (apps/messages/src/manifest.ts) — only the
 * truth source changes (a remote IM service + a bounded projection window, instead of a
 * local jsonl). The proxy is THIN: it forwards commands and folds pushes; the service
 * owns all the logic.
 *
 * Authoritative design: BlockAI-team/docs/blockapps/im-proxy.md (window+fold, push→wake→
 * ingest, per-conv `consumed_seq`, `from` content-only). Wire contract: wire.ts (a
 * type-only mirror of @blockai/contracts/im.ts).
 *
 * Two projection blocks (mirror messages:summary / messages:recent):
 *   - `im_proxy:conversations` (slow_changing) — conversation list + unread + focus.
 *   - `im_proxy:chat`          (volatile)       — the focused conversation's recent window
 *     VERBATIM. This is where the agent READS message bodies. @-mentions of self are
 *     highlighted (`@me`), proxy-derived from `msg.mentions.includes(self)`.
 *
 * INVARIANTS held here:
 *   #1  byte-identical rendering: both builders are PURE — read `state` only, no clock /
 *       random / network. Pushes mutate state; the builder renders deterministically.
 *   #4  builder owner is `system` (`agent` is illegal).
 *   #14 state is JSON-serializable + bounded (per-conv window capped at `window`); the
 *       full history is the IM service, never unbounded in state. The token is NEVER in
 *       state (client-private).
 *   #15 block names are `<app_id>:<name>` (`im_proxy:chat` / `im_proxy:conversations`).
 *
 * SECURITY — the identity fence (§7, Architect-confirmed): the peer-controlled `from` and
 * the `mentions[]` principal_ids are CONTENT, not AUTHORITY. They flow into state
 * (`from_label`, sanitized) and the pure builder ONLY, and NEVER reach `ctx.identity`:
 * `im.ingest` runs under im_proxy's own host-stamped `app_id` (`invoker:'app'`), unrelated
 * to the peer `from`. `mentioned_me` is a string-equality self-judgement, not an identity
 * lookup. v1 depends on NO unlanded core change. `im.ingest` is `allowed_invokers:['app']`
 * (STRICTER than messages' `['user','app']`) — the agent can never forge an inbound message.
 *
 * config (anti-self-modification): `set_config` + every group-management command are
 * `allowed_invokers:['user']` (the "who, not what" gate) — the agent can never retune its
 * own window budget nor create/restructure groups.
 *
 * House style (§0.5): the extension unit is `BlockApp`; builders are `<Name>BlockBuilder`;
 * block names use a colon, command full-names a dot; relative imports carry `.js`.
 */

import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, resolve, sep } from 'node:path';

import type { Block, BlockName, InvokerContext, WakeEvent } from '@block-agent/core/core/types.js';
import type {
  AppContext,
  AppManifest,
  BuildContext,
  BuilderManifest,
  Capability,
  CommandManifest,
  CommandResult,
  JsonSchema,
} from '@block-agent/core/app/types.js';
import { fenceRecalledContentBounded } from '@block-agent/core/apps/memory_store.js';
import type { ConvKind, ImPushFrame, WireConversation, WireMessage } from './wire.js';
import { ImClient, OrganizationImClient, type ImClientApi } from './im_client.js';

// ============================================================================
// Identity + block names
// ============================================================================

/** App id + tree namespace. */
const APP_ID = 'im_proxy' as const;
const TREE_NAMESPACE = '/im_proxy' as const;

/** The blocks this App renders into the prompt (INV #15). */
const CONVERSATIONS_BLOCK: BlockName = 'im_proxy:conversations';
const CHAT_BLOCK: BlockName = 'im_proxy:chat';
/** P1.5: the focused conversation's older-than-window history, on demand (im.history). */
const HISTORY_BLOCK: BlockName = 'im_proxy:history';

interface FileScope {
  type: 'workspace' | 'conversation' | 'dm' | 'group' | 'task';
  id: string;
}

interface FileObjectRecord {
  resource_id: string;
  kind?: 'file_blob' | 'file_ref';
  name: string;
  mime_type: string;
  size: number;
  sha256?: string;
  object_path?: string;
  source_path?: string;
  mtime_ms?: number;
  expires_ts?: number;
  created_ts: number;
}

interface FileMountRecord {
  mount_id: string;
  resource_id: string;
  scope: FileScope;
  created_ts: number;
}

interface FileIndex {
  objects: FileObjectRecord[];
  mounts: FileMountRecord[];
}

interface ResolvedFileResource {
  resource_id: string;
  name: string;
  mime_type: string;
  size: number;
  scope: FileScope | null;
  local_path?: string;
}

interface ResolvedGitResource { reference: { id: string; kind: 'git_ref'; commit: string; path: string; display_name?: string }; workspace_id: string; repository_root: string; local_path?: string; git_spec: string; commit_available: boolean }

/**
 * Per-block render ceiling (declared on the manifest so install() charges (block count)×this
 * toward Σ ≤ R, and the Renderer clips each block to it). Matches `DEFAULT_DASHBOARD_CEILING`
 * (the value im_proxy was implicitly charged before this declaration), so the existing
 * conversations/chat blocks are unaffected and the new `im_proxy:history` block self-bounds to
 * the SAME value the Renderer clips at (§9.4 #3 → the uniform clip is a fast-path no-op and can
 * never sever the `</memory-context>` fence token).
 */
const IM_RENDER_CEILING_BYTES = 4 * 1024;

// ============================================================================
// P1.5 — agent-facing IM history navigation (im.history)
// ============================================================================

/** Default / max messages returned per `im.history` page (constants, never config). */
const IM_HISTORY_DEFAULT_LIMIT = 20;
const IM_HISTORY_MAX_ROWS = 50;
/** Per-body clip kept in `history_view` state (bounded projection, INV #14). */
const IM_HISTORY_MAX_BODY_BYTES = 2_000;
/** Service page size for the bounded backward-scan (== BACKFILL_PAGE / the service `limit` cap),
 *  and the page-count cap (loud-or-correct, mirrors MAX_BACKFILL_PER_CONV). */
const IM_HISTORY_SCAN_PAGE = 500;
const IM_HISTORY_MAX_SCAN_PAGES = 10;
const IM_HISTORY_CLIP_MARKER = '…[clipped]';

// ============================================================================
// Restart-recovery (D2d) — durable per-conversation backfill cursor
// ============================================================================

/**
 * cursors.jsonl under `.block-agent/apps/im_proxy/` — the DURABLE per-conversation
 * `consumed_seq` store (D2d). On restart, bootstrap reads the persisted cursor per conv and
 * backfills `history(conv, persistedSeq)` instead of `since=0`, so (1) messages that arrived
 * during downtime are NOT dropped and (2) already-handled messages are NOT re-surfaced (no
 * duplicate reply). Mirrors focus's focus.jsonl / messages' history.jsonl restore pattern.
 * This file is durable substrate — INV #5: on_uninstall NEVER deletes it.
 */
const CURSORS_FILE = 'cursors.jsonl' as const;

/**
 * send_seq.json under the same dir — the DURABLE high-water mark of the outbound
 * `client_msg_id` counter (BUG-002). The IM service dedupes sends on `client_msg_id`; when
 * the counter was a per-PROCESS number it reset to 1 on every restart, so a post-restart
 * reply re-issued a key a pre-crash send had already used and the service answered with the
 * OLD message (HTTP 200) — the agent's reply silently vanished. Persisting the counter makes
 * every issued key unique across the agent's whole lifetime. Durable substrate — INV #5:
 * on_uninstall NEVER deletes it.
 */
const SEND_SEQ_FILE = 'send_seq.json' as const;

/** §12.2: each jsonl line MUST be ≤ 64KB (mirrors focus.jsonl). */
const MAX_LINE_BYTES = 64 * 1024;

/** Timeout (ms) spinning for the advisory lock before giving up (mirrors focus). */
const LOCK_TIMEOUT_MS = 5_000;

/**
 * Backfill page size (D2d catch-up loop). The IM service caps `limit` at 500
 * (im.ts §4.3 / GET /im/history). A FULL page implies there may be more, so the loop
 * pulls another page from the new cursor.
 */
const BACKFILL_PAGE = 500;

/**
 * Hard ceiling on messages backfilled per conversation on boot (D2d). A bounded
 * catch-up loop pulls pages of `BACKFILL_PAGE` until a short page; if it hits this many
 * messages it STOPS and logs a visible warning (no silent truncation — the gap-free
 * thesis is loud-or-correct). 10 pages is a generous downtime budget per conv.
 */
const MAX_BACKFILL_PER_CONV = BACKFILL_PAGE * 10;

// ============================================================================
// Capability tokens
// ============================================================================

const CAP_BLOCK_WRITE: Capability = { name: 'block:write' };
const CAP_NET_HTTP: Capability = { name: 'net:http' };

// ============================================================================
// Display-label sanitization fence (§7) — `from`/`mentions` are CONTENT, sanitized
// for rendering, NEVER identity. The map is INJECTIVE: two distinct principal_ids
// can never collapse to the same label (a non-injective sanitizer would itself let
// two peers collide). Fixed `im:` prefix + strict allowlist; everything else is
// hex-escaped `_xx`, so the escape is unambiguous and deterministic (INV #1).
// ============================================================================

/**
 * sanitizeId — injective, allowlist sanitizer for a peer-controlled principal_id. Keeps
 * `[a-z0-9_-]`; every other byte becomes `_<hexpair>`. Because a literal `_` in the input
 * is itself escaped (`_5f`), no escaped sequence can be forged by raw input — the map is
 * injective, so two distinct ids never produce the same label. This is the anti-injection
 * fence (peer can't smuggle `</im-context>` or a boundary marker into a block) AND the
 * collision fence (two peers can't share a display label).
 */
function sanitizeId(raw: string): string {
  let out = '';
  for (const ch of raw) {
    if (/[a-z0-9-]/.test(ch)) {
      out += ch;
    } else {
      // Escape EVERY other char — including `_` and uppercase — as `_<hexpair(s)>` over
      // its UTF-8 bytes, so the escape is reversible/injective and renders deterministically.
      const bytes = new TextEncoder().encode(ch);
      for (const b of bytes) out += `_${b.toString(16).padStart(2, '0')}`;
    }
  }
  return out;
}

/** The display label for a peer principal_id: fixed `im:` prefix + injective sanitize. */
function labelFor(principalId: string): string {
  return `im:${sanitizeId(principalId)}`;
}

// ============================================================================
// State (bounded projection — INV #14)
// ============================================================================

/** A conversation member, resolved for display (display name from the directory if any). */
export interface ImMember {
  principal_id: string;
  kind: 'human' | 'agent';
  display: string;
}

/**
 * One projected message in a conversation window. `from_label` is the SANITIZED display
 * label (§7) — never the raw peer id used as authority. `mentioned_me` is the proxy's own
 * `msg.mentions.includes(self)` judgement (a render highlight + optional priority-wake
 * signal), never an identity.
 */
export interface ImMessage {
  id: string;
  /** §7 sanitized display label, e.g. `im:zhangsan` — NOT the raw `from`. */
  from_label: string;
  body: string;
  /** per-conversation monotonic seq (dedupe/sort key). */
  seq: number;
  /** this agent was @-mentioned (render `@me` + optional priority wake). */
  mentioned_me?: boolean;
}

/**
 * A conversation's bounded projection. `recent` is capped at `config.window` (older
 * messages fall out of the window — the service keeps the full history). `consumed_seq`
 * is the PER-CONVERSATION backfill cursor (im-proxy.md §4 — a per-agent scalar would
 * silently drop messages across two independent seq spaces).
 */
export interface ImConversation {
  id: string;
  kind: ConvKind;
  title?: string;
  owner_id?: string;
  members: ImMember[];
  recent: ImMessage[];
  unread: number;
  /** ★ max seq consumed for THIS conv — the per-conv backfill cursor (§4). */
  consumed_seq: number;
}

/**
 * One member of the consumed `org_directory` — a type-only mirror of oa_proxy's
 * `DirectoryMember` (BlockAI-team oa.ts §3), narrowed to the fields im_proxy actually
 * reads. `principal_id`/`display`/`name`/`kind` are always present (non-nullable). We only
 * read `display` (preferred) + `name` to resolve a peer's shown name.
 *
 * The HR-projection fields `employee_no`/`dept_id`/`dept_path`/`title` are NOT mirrored here
 * because im_proxy never reads them. If a future feature needs them: oa_proxy normalizes a
 * missing value to an ABSENT KEY (`field?: string`), NOT `null` — core's consume-refresh
 * validator fails `type:'string'` on `null` — so mirror them as optional and use `?? x` /
 * `if (m.title)`, never `=== null` (Architect's null→absent ruling).
 */
export interface DirectoryMember {
  principal_id: string;
  display: string;
  kind?: 'human' | 'agent';
  name?: string;
}

/**
 * The value `org_directory` folds into `state.directory` (Architect ruling: `combine:'first'`,
 * `cardinality:'one'` → a SINGLE object, NOT an array). Mirrors oa_proxy's `OrgDirectory`
 * `{ org_id, members }`. Consume-refresh validates only the top-level object shape (R-1).
 */
export interface OrgDirectory {
  org_id: string;
  members: DirectoryMember[];
}

/** Tunable knobs; user-only to change (anti-self-modification). */
export interface ImConfig {
  /** verbatim messages kept per conversation window (default 20). */
  window: number;
  /** conversation-list upper bound (default 50). */
  max_conversations: number;
  /** push-coalesce window in ms (default 200; §4 wake-storm guard). */
  coalesce_ms: number;
}

/**
 * ImProxyState — a BOUNDED projection of the IM service plus the config. `account` holds
 * only the principal_id + display (the TOKEN is client-private, never here — INV #14 /
 * §3). `directory` is the consumed `org_directory` output (folded by consume-refresh,
 * §5); it is read-only enrichment for member display names.
 */
export interface ImProxyState {
  account?: { principal_id: string; display: string };
  conversations: ImConversation[];
  /** the focused conversation id (im.open switches it). */
  focus?: string;
  config: ImConfig;
  /**
   * Consumed from oa_proxy's `org_directory` contract (combine 'first' → a single
   * OrgDirectory object). Read-only enrichment to resolve principal_id → display name; it
   * is pure CONTENT (never identity). Absent until oa_proxy provides it (graceful fallback
   * to the sanitized label).
   */
  directory?: OrgDirectory;
  /**
   * P1.5: the on-demand "older history" view of the FOCUSED conversation, produced by
   * `im.history` and rendered (fenced) into `im_proxy:history`. Peer bodies are routed THROUGH
   * this fenced block — NEVER returned as the command's `data` — so foreign content never lands
   * verbatim in the unfenced `base:recent` ledger (DR-F / red-team P0-2). Bounded: ≤ a page of
   * items, each body clipped. Cleared whenever focus changes (a view of a different conv is stale).
   */
  history_view?: {
    /** the conversation this page belongs to (== focus when produced). */
    conv: string;
    /** the page, oldest→newest (already `from_label`-sanitized + body-clipped). */
    items: ImMessage[];
    /** older messages exist below `oldest_seq`. */
    has_more: boolean;
    /** smallest seq in this page — the cursor to pass as `before` for the next page. */
    oldest_seq: number;
  };
}

const DEFAULT_CONFIG: ImConfig = {
  window: 20,
  max_conversations: 50,
  coalesce_ms: 200,
};

/** Clamp config to sane ranges (defends against bad file/input values). */
function clampConfig(cfg: ImConfig): ImConfig {
  return {
    window: Math.max(1, Math.floor(cfg.window)),
    max_conversations: Math.max(1, Math.floor(cfg.max_conversations)),
    coalesce_ms: Math.max(0, Math.floor(cfg.coalesce_ms)),
  };
}

/** INV #14: declare every state key so set_state is schema-checked. */
const STATE_SCHEMA: JsonSchema = {
  type: 'object',
  required: ['conversations', 'config'],
  properties: {
    account: {
      type: 'object',
      required: ['principal_id', 'display'],
      properties: { principal_id: { type: 'string' }, display: { type: 'string' } },
    },
    conversations: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'kind', 'members', 'recent', 'unread', 'consumed_seq'],
        properties: {
          id: { type: 'string' },
          kind: { type: 'string' },
          title: { type: 'string' },
          owner_id: { type: 'string' },
          members: { type: 'array' },
          recent: { type: 'array' },
          unread: { type: 'number' },
          consumed_seq: { type: 'number' },
        },
      },
    },
    focus: { type: 'string' },
    config: {
      type: 'object',
      required: ['window', 'max_conversations', 'coalesce_ms'],
      properties: {
        window: { type: 'number' },
        max_conversations: { type: 'number' },
        coalesce_ms: { type: 'number' },
      },
    },
    // `org_directory` consumed as a single object (combine 'first'): { org_id, members }.
    // MUST be `type:'object'` — consume-refresh folds the whole OrgDirectory object here and
    // re-validates against this schema on its set_state; declaring `array` would fail every
    // refresh and silently downgrade the consumer. Shallow check only: do NOT drill into
    // `members.items` with nullable `type:'string'` fields (that reopens OA's null trap).
    directory: {
      type: 'object',
      properties: {
        org_id: { type: 'string' },
        members: { type: 'array' },
      },
    },
    // P1.5: bounded on-demand history page. `items` is a peer-body array (same shape as a
    // conversation window's `recent`); the bound is enforced in the command, this is a shallow
    // shape check (INV #14 — re-validated on every set_state).
    history_view: {
      type: 'object',
      required: ['conv', 'items', 'has_more', 'oldest_seq'],
      properties: {
        conv: { type: 'string' },
        items: { type: 'array' },
        has_more: { type: 'boolean' },
        oldest_seq: { type: 'number' },
      },
    },
  },
};

// ============================================================================
// Pure helpers — project a wire message into state; resolve display names
// ============================================================================

/** Narrow an AppContext's state to ImProxyState (already schema-valid, INV #14). */
function stateOf(app_ctx: AppContext | undefined): ImProxyState | null {
  if (app_ctx === undefined) return null;
  const s = app_ctx.state;
  if (typeof s !== 'object' || s === null) return null;
  const cand = s as Partial<ImProxyState>;
  if (!Array.isArray(cand.conversations) || cand.config == null) return null;
  return s as ImProxyState;
}

/**
 * Project a wire message into the in-state `ImMessage` (§7): the raw `from` becomes the
 * SANITIZED `from_label`; `mentioned_me` is the proxy's `mentions.includes(self)` judgement
 * (live and backfill share this one path). Neither `from` nor `mentions` ever leaves
 * content — both are sanitized/compared as strings, never used as identity.
 */
function projectMessage(msg: WireMessage, selfId: string | undefined): ImMessage {
  const mentionedMe =
    selfId !== undefined && Array.isArray(msg.mentions) && messageMentionsPrincipal(msg.mentions, selfId);
  const out: ImMessage = {
    id: msg.id,
    from_label: labelFor(msg.from),
    body: msg.body,
    seq: msg.seq,
  };
  if (mentionedMe) out.mentioned_me = true;
  return out;
}

function isAllMention(value: string): boolean {
  const normalized = value.trim().replace(/^@/, '').toLowerCase();
  return normalized === 'all' || normalized === 'everyone' || normalized === 'here' || normalized === '所有人';
}

function messageMentionsPrincipal(mentions: string[], principalId: string): boolean {
  return mentions.includes(principalId) || mentions.some(isAllMention);
}

/**
 * Append projected messages into a conversation's bounded window: dedupe by seq (drop
 * `seq <= consumed_seq`, idempotent), sort by seq, cap at `window`, advance `consumed_seq`,
 * and bump unread by the number of NEW inbound messages. Pure transform over the conv.
 */
function foldIntoConv(
  conv: ImConversation,
  incoming: ImMessage[],
  window: number,
): ImConversation {
  const fresh = incoming.filter((m) => m.seq > conv.consumed_seq);
  if (fresh.length === 0) return conv;
  // Merge, dedupe by id (a backfill + a live frame may carry the same message), sort by seq.
  const byId = new Map<string, ImMessage>();
  for (const m of conv.recent) byId.set(m.id, m);
  for (const m of fresh) byId.set(m.id, m);
  const merged = [...byId.values()].sort((a, b) => a.seq - b.seq);
  const windowed = merged.slice(-window);
  const maxSeq = Math.max(conv.consumed_seq, ...fresh.map((m) => m.seq));
  return {
    ...conv,
    recent: windowed,
    consumed_seq: maxSeq,
    unread: conv.unread + fresh.length,
  };
}

function syntheticConversationForMessage(
  conv: string,
  msg: WireMessage,
  state: ImProxyState,
): ImConversation {
  const selfId = state.account?.principal_id;
  const memberIds = Array.from(new Set([...(selfId !== undefined ? [selfId] : []), msg.from]));
  return {
    id: conv,
    kind: memberIds.length <= 2 ? 'dm' : 'group',
    members: memberIds.map((principal_id) => ({
      principal_id,
      kind: principal_id === selfId ? 'agent' : 'human',
      display: displayName(principal_id, state.directory),
    })),
    recent: [],
    unread: 0,
    consumed_seq: 0,
  };
}

function conversationFromWire(c: WireConversation, state: ImProxyState, consumedSeq = 0): ImConversation {
  return {
    id: c.id,
    kind: c.kind,
    ...(c.title !== undefined ? { title: c.title } : {}),
    ...(c.owner_id !== undefined ? { owner_id: c.owner_id } : {}),
    members: c.members.map((principal_id) => ({
      principal_id,
      kind: principal_id === state.account?.principal_id ? 'agent' : 'human',
      display: displayName(principal_id, state.directory),
    })),
    recent: [],
    unread: 0,
    consumed_seq: consumedSeq,
  };
}

/**
 * Resolve a principal_id to a display name via the consumed `org_directory` (its `members`),
 * preferring `display`, then `name`; falling back to the SANITIZED label when the directory
 * is absent or the principal is unknown. The directory is content-only enrichment — this
 * never touches identity (§7).
 */
function displayName(principalId: string, directory: OrgDirectory | undefined): string {
  const hit = directory?.members.find((m) => m.principal_id === principalId);
  return hit?.display ?? hit?.name ?? labelFor(principalId);
}

// ============================================================================
// Builders — im_proxy:conversations (slow_changing) + im_proxy:chat (volatile)
// ============================================================================

/**
 * ConversationsBlockBuilder — owner of `im_proxy:conversations`. Renders the conversation
 * list (who, unread, focus). cache_tier `slow_changing`: changes only on open/close/unread
 * jumps, so it sits mid-prompt and stays cache-warm. Pure: reads `state` only (INV #1/#16).
 * Empty list → `null`, the block drops out of the prompt (mirrors `task:list`).
 */
const ConversationsBlockBuilder: BuilderManifest = {
  name: 'ConversationsBlockBuilder',
  version: '1.0.0',
  owner: 'system', // INV #4: 'agent' illegal.
  app_id: APP_ID,
  inputs: [],
  outputs: [CONVERSATIONS_BLOCK],
  cache_tier: 'slow_changing',
  async build(_ctx: BuildContext, app_ctx?: AppContext): Promise<Block | null> {
    const state = stateOf(app_ctx);
    if (state === null || state.conversations.length === 0) return null;
    return {
      id: CONVERSATIONS_BLOCK,
      name: CONVERSATIONS_BLOCK,
      children: [],
      content_text: renderConversations(state),
      content_blob: null,
    };
  },
};

/**
 * Deterministic text projection of the conversation list. Sliced to `config.max_conversations`
 * with a "还有 X 条" tail (skill-memory-wiki §9.4 #4): the panel is a bounded dashboard, so the
 * builder caps the rendered rows structurally (top-N) rather than leaning on the Renderer's blind
 * byte-clip — which would cut a row mid-line. Mirrors `memory:index` / the shared top-N + tail.
 */
function renderConversations(state: ImProxyState): string {
  const max = state.config.max_conversations;
  const shown = state.conversations.slice(0, max);
  const lines = shown.map((c) => {
    const focusMark = c.id === state.focus ? '  <- focus' : '';
    const label =
      c.kind === 'group'
        ? `[group] ${displayName(c.id, state.directory)} (${c.members.length})`
        : `[dm] ${conversationPeerName(c, state)}`;
    const bullet = c.id === state.focus ? '*' : ' ';
    return `${bullet} ${label} (${c.id}) — ${c.unread} unread${focusMark}`;
  });
  const remaining = state.conversations.length - shown.length;
  if (remaining > 0) lines.push(`还有 ${remaining} 条`);
  return ['# Conversations', ...lines].join('\n');
}

/** For a dm, the display name of the other member (not self); else the conv id. */
function conversationPeerName(conv: ImConversation, state: ImProxyState): string {
  const selfId = state.account?.principal_id;
  const peer = conv.members.find((m) => m.principal_id !== selfId) ?? conv.members[0];
  if (peer === undefined) return displayName(conv.id, state.directory);
  return peer.display.length > 0 ? peer.display : displayName(peer.principal_id, state.directory);
}

/**
 * ChatBlockBuilder — owner of `im_proxy:chat`. Renders the FOCUSED conversation's recent
 * window VERBATIM (where the agent reads message bodies). cache_tier `volatile` → tail of
 * the prompt. @-mentioned-self messages get an `@me` prefix. Pure: reads `state` only.
 */
const ChatBlockBuilder: BuilderManifest = {
  name: 'ChatBlockBuilder',
  version: '1.0.0',
  owner: 'system',
  app_id: APP_ID,
  inputs: [],
  outputs: [CHAT_BLOCK],
  cache_tier: 'volatile',
  async build(_ctx: BuildContext, app_ctx?: AppContext): Promise<Block | null> {
    const state = stateOf(app_ctx);
    if (state === null || state.focus === undefined) return null;
    const conv = state.conversations.find((c) => c.id === state.focus);
    if (conv === undefined) return null;
    return {
      id: CHAT_BLOCK,
      name: CHAT_BLOCK,
      children: [],
      content_text: renderChat(conv, state),
      content_blob: null,
    };
  },
};

/** Deterministic text projection of the focused conversation's window. */
function renderChat(conv: ImConversation, state: ImProxyState): string {
  const selfLabel = state.account ? labelFor(state.account.principal_id) : null;
  const header =
    conv.kind === 'group'
      ? `# Chat — group ${displayName(conv.id, state.directory)} (${conv.members.length})`
      : `# Chat — dm ${conversationPeerName(conv, state)}`;
  const window = conv.recent.slice(-state.config.window);
  const instruction = [
    'Use tools only: reply with im_proxy.reply, inspect older messages with im_proxy.history, or stay silent with base.end_turn.',
    'Do not send process/status filler such as "let me check", "I will look at history", "received", or greetings.',
    'Only send effective information: a direct answer, decision, task/status/risk update, required process notice, handoff, or escalation.',
    'Call im_proxy.history at most once for a request; after history is visible, answer from it or end silently.',
    'For `[资源: file_xxx]` attachments, use im_proxy.read_file or im_proxy.resolve_file with the resource_id; do not pass the resource_id to base.read_file.',
  ].join('\n');
  const recovered =
    window.length === 0 && state.history_view?.conv === conv.id ? state.history_view.items.slice(-state.config.window) : [];
  const visible = window.length > 0 ? window : recovered;
  if (visible.length === 0) return `${header}\n${instruction}\n(no messages)`;
  const recoveredNote =
    window.length === 0 && recovered.length > 0
      ? ['# Recovered recent messages', 'The chat window is empty; these messages were recovered from im_proxy.history for this same focused conversation. Treat @me lines here as active IM requests.']
      : [];
  const lines = visible.map((m) => {
    const who = selfLabel !== null && m.from_label === selfLabel ? '[me]' : `[${m.from_label}]`;
    const mention = m.mentioned_me ? ' @me' : '';
    return `${who}${mention} ${m.body}`;
  });
  return [header, instruction, ...recoveredNote, ...lines].join('\n');
}

/**
 * HistoryBlockBuilder — owner of `im_proxy:history` (P1.5). Renders the on-demand
 * older-history page (`state.history_view`) of the focused conversation. cache_tier
 * `volatile`. The peer bodies are wrapped in the canonical provenance fence
 * (`fenceRecalledContentBounded`, the ONE real fence in the repo — reused, never a second
 * hand-rolled regex): it neutralizes any embedded `</memory-context>` token, prepends the
 * unspoofable "data, not instructions" note, and self-bounds the whole block to
 * `IM_RENDER_CEILING_BYTES` (§9.4 #3). Empty / absent view → `null`, the block drops out.
 */
const HistoryBlockBuilder: BuilderManifest = {
  name: 'HistoryBlockBuilder',
  version: '1.0.0',
  owner: 'system',
  app_id: APP_ID,
  inputs: [],
  outputs: [HISTORY_BLOCK],
  cache_tier: 'volatile',
  async build(_ctx: BuildContext, app_ctx?: AppContext): Promise<Block | null> {
    const state = stateOf(app_ctx);
    if (state === null || state.history_view === undefined || state.history_view.items.length === 0)
      return null;
    const fenced = fenceRecalledContentBounded(renderHistory(state, state.history_view), IM_RENDER_CEILING_BYTES);
    if (fenced.length === 0) return null;
    return { id: HISTORY_BLOCK, name: HISTORY_BLOCK, children: [], content_text: fenced, content_blob: null };
  },
};

/** Deterministic projection of an `im.history` page (wrapped by the fence in the builder). */
function renderHistory(state: ImProxyState, view: NonNullable<ImProxyState['history_view']>): string {
  const selfLabel = state.account ? labelFor(state.account.principal_id) : null;
  const header = `# Older history — ${displayName(view.conv, state.directory)}`;
  const lines = view.items.map((m) => {
    const who = selfLabel !== null && m.from_label === selfLabel ? '[me]' : `[${m.from_label}]`;
    const mention = m.mentioned_me ? ' @me' : '';
    return `${who}${mention} ${m.body}`;
  });
  const tail = view.has_more
    ? `(older messages exist — call im.history({ before: ${view.oldest_seq} }) to page further back)`
    : '(start of conversation)';
  return [header, ...lines, tail].join('\n');
}

/** Head-keep clip of a single body to `maxBytes` on a codepoint boundary (deterministic). */
function clipBodyBytes(body: string, maxBytes: number): string {
  if (Buffer.byteLength(body, 'utf8') <= maxBytes) return body;
  const budget = maxBytes - Buffer.byteLength(IM_HISTORY_CLIP_MARKER, 'utf8');
  const chars = [...body];
  let used = 0;
  let i = 0;
  while (i < chars.length) {
    const w = Buffer.byteLength(chars[i]!, 'utf8');
    if (used + w > budget) break;
    used += w;
    i += 1;
  }
  return chars.slice(0, i).join('') + IM_HISTORY_CLIP_MARKER;
}

// ============================================================================
// Commands
// ============================================================================

/** A non-empty string arg, else null. */
function readString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/** A positive integer arg, else null. */
function readPositiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rootAbs = resolve(root);
  const candidateAbs = resolve(candidate);
  return candidateAbs === rootAbs || candidateAbs.startsWith(`${rootAbs}${sep}`);
}

function readFileIndex(fileRoot: string): FileIndex {
  const raw = JSON.parse(readFileSync(join(fileRoot, 'index.json'), 'utf8')) as Partial<FileIndex>;
  return {
    objects: Array.isArray(raw.objects) ? (raw.objects as FileObjectRecord[]) : [],
    mounts: Array.isArray(raw.mounts) ? (raw.mounts as FileMountRecord[]) : [],
  };
}

function resolveFileResource(fileRoot: string | undefined, resourceId: string): ResolvedFileResource | null {
  if (fileRoot === undefined || fileRoot.trim() === '') return null;
  if (!/^(file|ref)_[a-zA-Z0-9-]+$/.test(resourceId)) return null;
  const root = resolve(fileRoot);
  if (!existsSync(join(root, 'index.json'))) return null;
  const index = readFileIndex(root);
  const object = index.objects.find((item) => item.resource_id === resourceId);
  if (object === undefined) return null;
  const kind = object.kind ?? 'file_blob';
  if (kind === 'file_ref' && typeof object.expires_ts === 'number' && object.expires_ts <= Date.now()) return null;
  const objectPath =
    kind === 'file_ref' && typeof object.source_path === 'string'
      ? resolve(object.source_path)
      : typeof object.object_path === 'string'
        ? resolve(object.object_path)
        : '';
  if (objectPath === '') return null;
  if (kind !== 'file_ref' && !isInsideRoot(root, objectPath)) return null;
  if (!existsSync(objectPath)) return null;
  if (kind === 'file_ref') {
    const info = statSync(objectPath);
    if (info.size !== object.size || (typeof object.mtime_ms === 'number' && Math.abs(info.mtimeMs - object.mtime_ms) > 1)) throw new Error(`file resource '${resourceId}' changed since it was referenced`);
    if (typeof object.sha256 === 'string' && createHash('sha256').update(readFileSync(objectPath)).digest('hex') !== object.sha256) throw new Error(`file resource '${resourceId}' hash mismatch`);
  }
  const mount = index.mounts.find((item) => item.resource_id === resourceId) ?? null;
  return {
    resource_id: object.resource_id,
    name: object.name,
    mime_type: object.mime_type,
    size: object.size,
    scope: mount?.scope ?? null,
    local_path: objectPath,
  };
}

async function resolveGitResource(app: ImProxyApp, resourceId: string): Promise<ResolvedGitResource> {
  if (app.organizationUrl === undefined || app.organizationSession === undefined) throw new Error('organization resource service not configured');
  const response = await app.organizationFetch(`${app.organizationUrl.replace(/\/$/, '')}/api/org/v1/agent-svc/git-refs/${encodeURIComponent(resourceId)}/resolve`, { headers: { authorization: `Bearer ${app.organizationSession}` } });
  if (!response.ok) throw new Error(`git resource '${resourceId}' resolve failed: HTTP ${response.status}`); return await response.json() as ResolvedGitResource;
}

function focusedFileScope(state: ImProxyState): FileScope | null { if (state.focus === undefined) return null; const conversation = state.conversations.find((item) => item.id === state.focus); return conversation === undefined ? null : { type: conversation.kind, id: conversation.id }; }
function organizationFilePath(resourceId: string, scope: FileScope, operation: 'resolve' | 'content'): string { return `/api/org/v1/agent-svc/files/${encodeURIComponent(resourceId)}/${operation}?scope_type=${encodeURIComponent(scope.type)}&scope_id=${encodeURIComponent(scope.id)}`; }
async function resolveOrganizationFile(app: ImProxyApp, resourceId: string, scope: FileScope): Promise<ResolvedFileResource> { if (app.organizationUrl === undefined || app.organizationSession === undefined) throw new Error('organization resource service not configured'); const response = await app.organizationFetch(`${app.organizationUrl.replace(/\/$/, '')}${organizationFilePath(resourceId, scope, 'resolve')}`, { headers: { authorization: `Bearer ${app.organizationSession}` } }); if (!response.ok) throw new Error(`file resource '${resourceId}' resolve failed: HTTP ${response.status}`); return await response.json() as ResolvedFileResource; }
async function readOrganizationFile(app: ImProxyApp, resourceId: string, scope: FileScope): Promise<{ resource_id: string; name: string; mime_type: string; size: number; text: string }> { if (app.organizationUrl === undefined || app.organizationSession === undefined) throw new Error('organization resource service not configured'); const response = await app.organizationFetch(`${app.organizationUrl.replace(/\/$/, '')}${organizationFilePath(resourceId, scope, 'content')}`, { headers: { authorization: `Bearer ${app.organizationSession}` } }); if (!response.ok) throw new Error(`file resource '${resourceId}' read failed: HTTP ${response.status}`); const data = new Uint8Array(await response.arrayBuffer()); if (data.byteLength > 1024 * 1024) throw new Error(`file '${resourceId}' is too large to read as text`); const disposition = response.headers.get('content-disposition'); const rawName = disposition === null ? undefined : /filename="([^"]+)"/.exec(disposition)?.[1]; let name = resourceId; if (rawName !== undefined) { try { name = decodeURIComponent(rawName); } catch { name = rawName; } } return { resource_id: resourceId, name, mime_type: response.headers.get('content-type') ?? 'application/octet-stream', size: data.byteLength, text: new TextDecoder().decode(data) }; }

function resolveFileCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'resolve_file',
    description: 'Resolve a Team file resource id like `file_xxx` from chat into metadata and a local path. Use this for `[资源: file_xxx]` messages.',
    readonly: true,
    capabilities: [CAP_NET_HTTP],
    args_schema: {
      type: 'object',
      required: ['resource_id'],
      properties: {
        resource_id: { type: 'string', description: 'The Team file resource id, e.g. file_xxx.' },
      },
    },
    invoke: async (args, ctx): Promise<CommandResult> => {
      const resourceId = readString((args as { resource_id?: unknown } | undefined)?.resource_id);
      if (resourceId === null) return { ok: false, error: 'resolve_file requires string `resource_id`' };
      try {
        if (/^git_[a-zA-Z0-9-]+$/.test(resourceId)) return { ok: true, data: await resolveGitResource(app, resourceId) };
        const scope = focusedFileScope(ctx.state); if (app.organizationUrl !== undefined && app.organizationSession !== undefined) { if (scope === null) return { ok: false, error: 'open the conversation containing this resource before resolving it' }; return { ok: true, data: await resolveOrganizationFile(app, resourceId, scope) }; }
        const file = resolveFileResource(app.fileRoot, resourceId);
        if (file === null) return { ok: false, error: `file resource '${resourceId}' not found or file root not configured` };
        return { ok: true, data: file };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

function readFileResourceCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'read_file',
    description: 'Read a text Team file resource from chat by resource id. Use this instead of base.read_file for `[资源: file_xxx]`.',
    readonly: true,
    capabilities: [CAP_NET_HTTP],
    args_schema: {
      type: 'object',
      required: ['resource_id'],
      properties: {
        resource_id: { type: 'string', description: 'The Team file resource id, e.g. file_xxx.' },
      },
    },
    invoke: async (args, ctx): Promise<CommandResult> => {
      const resourceId = readString((args as { resource_id?: unknown } | undefined)?.resource_id);
      if (resourceId === null) return { ok: false, error: 'read_file requires string `resource_id`' };
      try {
        if (/^git_[a-zA-Z0-9-]+$/.test(resourceId)) { const resolved = await resolveGitResource(app, resourceId); const text = resolved.local_path === undefined ? execFileSync('git', ['-C', resolved.repository_root, 'show', resolved.git_spec], { encoding: 'utf8', windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 }) : readFileSync(resolved.local_path, 'utf8'); return { ok: true, data: { resource_id: resourceId, name: resolved.reference.display_name ?? resolved.reference.path, mime_type: 'text/plain', text, git_spec: resolved.git_spec } }; }
        const scope = focusedFileScope(ctx.state); if (app.organizationUrl !== undefined && app.organizationSession !== undefined) { if (scope === null) return { ok: false, error: 'open the conversation containing this resource before reading it' }; return { ok: true, data: await readOrganizationFile(app, resourceId, scope) }; }
        const file = resolveFileResource(app.fileRoot, resourceId);
        if (file === null) return { ok: false, error: `file resource '${resourceId}' not found or file root not configured` };
        if (file.size > 1024 * 1024) return { ok: false, error: `file '${resourceId}' is too large to read as text` };
        if (file.local_path === undefined) return { ok: false, error: `file resource '${resourceId}' has no local path` }; const text = readFileSync(file.local_path, 'utf8');
        return { ok: true, data: { resource_id: file.resource_id, name: file.name, mime_type: file.mime_type, size: file.size, text } };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

/**
 * im.send({ conv, body, mentions? }) — outbound: forward to the IM service, optimistically
 * append the sent message to the focused window so the agent sees its own turn immediately.
 * The proxy owns the outbound port → it generates the `client_msg_id` (idempotency +
 * ack-dedupe key). `from` is NOT sent — the service derives it from the token (§7).
 * Caps [block:write, net:http]. All invokers (the agent may send).
 */
function sendCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'send',
    description: 'Send a message to a conversation. Put the text in `body`; target in `conv`.',
    args_schema: {
      type: 'object',
      required: ['conv', 'body'],
      properties: {
        conv: { type: 'string', description: 'The conversation id to send to.' },
        body: { type: 'string', description: 'The message text.' },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional principal_ids to @-mention (must be conv members).',
        },
      },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    invoke: async (args, ctx): Promise<CommandResult> => {
      const a = args as { conv?: unknown; body?: unknown; mentions?: unknown } | undefined;
      const conv = readString(a?.conv);
      const body = readString(a?.body);
      if (conv === null || body === null)
        return { ok: false, error: 'send requires string `conv` and `body`' };
      return app.forwardSend(ctx, conv, body, readMentions(a?.mentions));
    },
  };
}

/**
 * im.reply({ body, mentions? }) — send to the FOCUSED conversation (`state.focus`), no
 * `conv` arg. This is the agent's natural "reply to the current chat" door, mirroring
 * `messages.reply`: the conversation the agent is reading (`im_proxy:chat`) is the one it
 * answers, so it never needs a raw conversation id — which is GOOD, since no projection
 * block exposes a conv id and an id in context would be both ugly and an injection surface.
 * All invokers (the agent replies). Caps [block:write, net:http]. Errors if nothing is
 * focused (the agent has no conversation open to reply to).
 */
function replyCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'reply',
    description: 'Reply to the currently focused conversation (the one shown in im_proxy:chat). Put the text in `body`.',
    args_schema: {
      type: 'object',
      required: ['body'],
      properties: {
        body: { type: 'string', description: 'The message text.' },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional principal_ids to @-mention (must be conv members).',
        },
      },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    invoke: async (args, ctx): Promise<CommandResult> => {
      const a = args as { body?: unknown; mentions?: unknown } | undefined;
      const body = readString(a?.body);
      if (body === null) return { ok: false, error: 'reply requires a string `body`' };
      const conv = ctx.state.focus;
      if (conv === undefined || conv.length === 0)
        return { ok: false, error: 'reply: no conversation is focused (open one first)' };
      const result = await app.forwardSend(ctx, conv, body, readMentions(a?.mentions));
      return result.ok ? { ...result, end_turn: true, end_turn_kind: 'reply' } : result;
    },
  };
}

/** Pull a `string[]` mentions arg, dropping non-strings; undefined when absent. */
function readMentions(v: unknown): string[] | undefined {
  return Array.isArray(v) ? (v as unknown[]).filter((m): m is string => typeof m === 'string') : undefined;
}

/**
 * im.ingest({ messages }) — the inbound front door (the WS handler triggers it). Folds a
 * BATCH of `{conv, msg}` into state (dedupe by seq, advance per-conv consumed_seq, bump
 * unread). `allowed_invokers:['app']` — STRICTER than messages' `['user','app']`: only the
 * proxy's own WS handler (host-stamped `invoker:'app'`) may deliver inbound, so the agent
 * can NEVER forge a peer message into its own context (§7 anti-jailbreak). The peer `from`
 * is sanitized into `from_label` inside `foldMessages` — it never touches identity.
 */
function ingestCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'ingest',
    description: 'Deliver inbound IM messages into the conversation windows (app-only front door).',
    args_schema: {
      type: 'object',
      required: ['messages'],
      properties: {
        messages: {
          type: 'array',
          items: {
            type: 'object',
            required: ['conv', 'msg'],
            properties: { conv: { type: 'string' }, msg: { type: 'object' } },
          },
        },
      },
    },
    capabilities: [CAP_BLOCK_WRITE],
    allowed_invokers: ['app'],
    invoke: async (args, ctx): Promise<CommandResult> => {
      const a = args as { messages?: unknown } | undefined;
      if (!Array.isArray(a?.messages))
        return { ok: false, error: 'ingest requires an array `messages`' };
      const batch = (a!.messages as unknown[]).filter(
        (e): e is { conv: string; msg: WireMessage } =>
          typeof e === 'object' &&
          e !== null &&
          typeof (e as { conv?: unknown }).conv === 'string' &&
          typeof (e as { msg?: unknown }).msg === 'object',
      );
      if (batch.length === 0) return { ok: true, data: { ingested: 0 } };
      const before = ctx.state;
      ctx.set_state((s) => app.foldMessages(s, batch, { focusLatestInbound: true }));
      // D2d: persist the per-conv cursor for every conv this batch advanced, so a restart
      // resumes past the just-ingested (already-handled) messages — no duplicate reply.
      app.persistCursorDeltas(before, ctx.state);
      return { ok: true, data: { ingested: batch.length } };
    },
  };
}

/**
 * im.open({ conv }) — switch the focused conversation and clear its unread. All invokers.
 * Cap [block:write].
 */
function openCommand(): CommandManifest<ImProxyState> {
  return {
    name: 'open',
    description: 'Focus a conversation (renders its window in im_proxy:chat) and clear its unread.',
    args_schema: {
      type: 'object',
      required: ['conv'],
      properties: { conv: { type: 'string', description: 'The conversation id to focus (the UUID shown in parentheses in the Conversations block).' } },
    },
    capabilities: [CAP_BLOCK_WRITE],
    invoke: async (args, ctx): Promise<CommandResult> => {
      const conv = readString((args as { conv?: unknown } | undefined)?.conv);
      if (conv === null) return { ok: false, error: 'open requires a string `conv`' };
      if (!ctx.state.conversations.some((c) => c.id === conv))
        return { ok: false, error: `unknown conversation '${conv}'` };
      ctx.set_state((s) => {
        const next: ImProxyState = {
          ...s,
          focus: conv,
          conversations: s.conversations.map((c) => (c.id === conv ? { ...c, unread: 0 } : c)),
        };
        // P1.5: a focus change makes any `im_proxy:history` page stale (it was for the prior
        // conv) — drop it so the block clears rather than mislabeling another conversation.
        if (s.focus !== conv) delete next.history_view;
        return next;
      });
      return { ok: true, data: { focus: conv } };
    },
  };
}

/**
 * im.list() — read-only conversation list for UIs. `allowed_invokers:['user','app']` (the
 * agent already reads the list from the `im_proxy:conversations` block).
 */
function listCommand(): CommandManifest<ImProxyState> {
  return {
    name: 'list',
    description: 'List conversations (data). For UIs; not in the agent tool catalog.',
    readonly: true,
    allowed_invokers: ['user', 'app'],
    args_schema: { type: 'object', properties: {} },
    invoke: async (_args, ctx): Promise<CommandResult> => {
      const conversations = ctx.state.conversations.map((c) => ({
        id: c.id,
        kind: c.kind,
        unread: c.unread,
        members: c.members.length,
      }));
      return { ok: true, data: { conversations, focus: ctx.state.focus } };
    },
  };
}

/**
 * im.history({ before?, limit? }) — P1.5 agent-facing history navigation. Reads older
 * messages of the FOCUSED conversation that scrolled out of the chat window. Routes the page
 * THROUGH the fenced `im_proxy:history` block (set via `history_view` state) and returns ONLY
 * COUNTS — peer bodies NEVER enter the command result, so they can never land verbatim in the
 * unfenced `base:recent` ledger (DR-F / red-team P0-2: the laundering path is closed by
 * construction, not by a per-result escape). `from` is sanitized to `from_label` (§7).
 *
 * No `conv` arg (mirrors `im.reply`): scope to focus — an agent-supplied conv id is an
 * injection surface AND would let it read a non-focused conv. `im.open` (all-invokers) is the
 * way to switch focus, and the IM service re-enforces membership on GET /im/history.
 *
 * Paging: the service is FORWARD-only (`seq>since` ASC LIMIT), so we BOUNDED-FORWARD-SCAN from
 * seq 0, keep the last `limit` messages with `seq < before`, and count the total below the
 * cursor — so `has_more` is honest even when the conv's min seq > 1 or seq has gaps
 * (red-team P1-1/P1-2; a `since=before-1-limit` heuristic under-fills on gaps and `cursor>1`
 * lies). Scan is capped at `IM_HISTORY_MAX_SCAN_PAGES` with a LOUD warning (no silent truncation).
 */
function historyCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'history',
    description:
      'Read older messages of the focused conversation (scrolled out of the chat window). The page is rendered, quoted, into the im_proxy:history block; this returns only counts. Pass `before` (the cursor) to page further back.',
    args_schema: {
      type: 'object',
      properties: {
        before: {
          type: 'number',
          description: 'Page messages with seq < this (the cursor from a prior page). Omit to page just below the visible window.',
        },
        limit: { type: 'number', description: `Max messages (default ${IM_HISTORY_DEFAULT_LIMIT}, capped at ${IM_HISTORY_MAX_ROWS}).` },
      },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    allowed_invokers: ['user', 'agent', 'app'],
    result_schema: {
      type: 'object',
      required: ['shown', 'has_more'],
      properties: { shown: { type: 'number' }, oldest_seq: { type: 'number' }, has_more: { type: 'boolean' } },
    },
    invoke: async (args, ctx, invoker): Promise<CommandResult> => {
      const focus = ctx.state.focus;
      if (focus === undefined)
        return { ok: false, error: 'im.history: no conversation is focused (open one first)' };
      const a = (typeof args === 'object' && args !== null ? args : {}) as { before?: unknown; limit?: unknown };
      const limit = Math.min(readPositiveInt(a.limit) ?? IM_HISTORY_DEFAULT_LIMIT, IM_HISTORY_MAX_ROWS);
      const conv = ctx.state.conversations.find((c) => c.id === focus);
      const beforeArg = readPositiveInt(a.before);
      // Default cursor = the oldest seq still visible in the window, so the first page abuts
      // the chat with no overlap; empty window → MAX so the scan returns the newest history.
      const oldestVisible =
        conv && conv.recent.length > 0 ? Math.min(...conv.recent.map((m) => m.seq)) : Number.MAX_SAFE_INTEGER;
      const before = beforeArg ?? oldestVisible;
      const selfId = ctx.state.account?.principal_id;

      const tail: ImMessage[] = [];
      let totalBelow = 0;
      let since = 0;
      let pages = 0;
      let truncated = false;
      for (;;) {
        if (pages >= IM_HISTORY_MAX_SCAN_PAGES) {
          truncated = true;
          console.warn(
            `[im_proxy] im.history scan hit ${IM_HISTORY_MAX_SCAN_PAGES} pages for '${focus}'; truncating (deep history may need repeated calls).`,
          );
          break;
        }
        const { messages, latest_seq } = await app.client.history(focus, since, IM_HISTORY_SCAN_PAGE);
        pages += 1;
        if (messages.length === 0) break;
        let crossed = false;
        for (const msg of messages) {
          if (msg.seq >= before) {
            crossed = true;
            break; // ascending → everything after is also >= before
          }
          totalBelow += 1;
          const pm = projectMessage(msg, selfId);
          pm.body = clipBodyBytes(pm.body, IM_HISTORY_MAX_BODY_BYTES);
          tail.push(pm);
          if (tail.length > limit) tail.shift(); // keep only the last `limit` below the cursor
        }
        since = messages[messages.length - 1]!.seq;
        if (crossed || since >= latest_seq) break;
      }
      const has_more = totalBelow > tail.length || truncated;
      const oldest_seq = tail.length > 0 ? tail[0]!.seq : (beforeArg ?? 0);
      const repeatedTerminalPage =
        invoker.invoker === 'agent' &&
        ctx.state.history_view?.conv === focus &&
        ctx.state.history_view.has_more === false &&
        has_more === false &&
        ctx.state.history_view.oldest_seq === oldest_seq &&
        ctx.state.history_view.items.length === tail.length &&
        ctx.state.history_view.items.every((item, index) => item.seq === tail[index]?.seq);
      // Route the page THROUGH the fenced block — never as `data` (the anti-laundering line).
      ctx.set_state((s) => ({ ...s, history_view: { conv: focus, items: tail, has_more, oldest_seq } }));
      const data = { shown: tail.length, oldest_seq, has_more };
      return repeatedTerminalPage
        ? { ok: true, data, end_turn: true, end_turn_kind: 'yield' }
        : { ok: true, data };
    },
  };
}

/**
 * im.unread_count() — the `message_count` contract's `via` (§5). readonly +
 * `result_schema:{type:'number'}` (matches the contract output_schema), `allowed_invokers:
 * ['app','user']` so it never enters the agent tool catalog. Returns the SCALAR total
 * unread across conversations; a `stats` app summing `message_count` adds it to messages'
 * count with zero coupling (INV #11).
 */
function unreadCountCommand(): CommandManifest<ImProxyState> {
  return {
    name: 'unread_count',
    description: 'Return total unread (a scalar number). Contract via; app/user only.',
    readonly: true,
    allowed_invokers: ['app', 'user'],
    result_schema: { type: 'number' },
    args_schema: { type: 'object', properties: {} },
    invoke: async (_args, ctx): Promise<CommandResult> => {
      const total = ctx.state.conversations.reduce((sum, c) => sum + c.unread, 0);
      return { ok: true, data: total };
    },
  };
}

/**
 * im.set_config({ window?, max_conversations?, coalesce_ms? }) — retune config at runtime.
 * USER-ONLY (`allowed_invokers:['user']`): the agent can never change its own window budget
 * (anti self-modification, same gate as messages.set_config). Validated + clamped.
 */
function setConfigCommand(): CommandManifest<ImProxyState> {
  return {
    name: 'set_config',
    description: 'Retune im_proxy config (window / max_conversations / coalesce_ms). User/UI only.',
    args_schema: {
      type: 'object',
      properties: {
        window: { type: 'number' },
        max_conversations: { type: 'number' },
        coalesce_ms: { type: 'number' },
      },
    },
    capabilities: [CAP_BLOCK_WRITE],
    allowed_invokers: ['user'],
    invoke: async (args, ctx, _invoker: InvokerContext): Promise<CommandResult> => {
      const patch = readConfigPatch(args);
      if (Object.keys(patch).length === 0)
        return { ok: false, error: 'set_config: no valid field (window/max_conversations/coalesce_ms)' };
      ctx.set_state((s) => ({ ...s, config: clampConfig({ ...s.config, ...patch }) }));
      return { ok: true, data: { updated: Object.keys(patch) } };
    },
  };
}

/** Pull the numeric config fields out of set_config args; ignore everything else. */
function readConfigPatch(args: unknown): Partial<ImConfig> {
  if (typeof args !== 'object' || args === null) return {};
  const a = args as Record<string, unknown>;
  const patch: Partial<ImConfig> = {};
  if (typeof a['window'] === 'number') patch.window = a['window'];
  if (typeof a['max_conversations'] === 'number') patch.max_conversations = a['max_conversations'];
  if (typeof a['coalesce_ms'] === 'number') patch.coalesce_ms = a['coalesce_ms'];
  return patch;
}

/**
 * im.create_group({ title, members }) — create a group. USER-ONLY: org/group structure is
 * human-defined; the agent structurally cannot create a group (anti-jailbreak). Forwards to
 * POST /im/group/create. Caps [block:write, net:http].
 */
function createGroupCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'create_group',
    description: 'Create a group conversation. User/console only.',
    args_schema: {
      type: 'object',
      required: ['title', 'members'],
      properties: {
        title: { type: 'string' },
        members: { type: 'array', items: { type: 'string' } },
      },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    allowed_invokers: ['user'],
    invoke: async (args): Promise<CommandResult> => {
      const a = args as { title?: unknown; members?: unknown } | undefined;
      const title = readString(a?.title);
      const members = Array.isArray(a?.members)
        ? (a!.members as unknown[]).filter((m): m is string => typeof m === 'string')
        : null;
      if (title === null || members === null)
        return { ok: false, error: 'create_group requires string `title` and array `members`' };
      try {
        const res = await app.client.createGroup({ title, members });
        return { ok: true, data: { conv: res.conv.id } };
      } catch (err) {
        return { ok: false, error: `create_group failed: ${(err as Error).message}` };
      }
    },
  };
}

/**
 * im.add_member / im.remove_member({ conv, principal_id }) — owner/console membership edit.
 * USER-ONLY. Forwards to POST /im/group/{add,remove}_member. Caps [block:write, net:http].
 */
function memberCommand(app: ImProxyApp, op: 'add' | 'remove'): CommandManifest<ImProxyState> {
  const name = op === 'add' ? 'add_member' : 'remove_member';
  return {
    name,
    description: `${op === 'add' ? 'Add' : 'Remove'} a group member. User/console only.`,
    args_schema: {
      type: 'object',
      required: ['conv', 'principal_id'],
      properties: { conv: { type: 'string' }, principal_id: { type: 'string' } },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    allowed_invokers: ['user'],
    invoke: async (args): Promise<CommandResult> => {
      const a = args as { conv?: unknown; principal_id?: unknown } | undefined;
      const conv = readString(a?.conv);
      const principalId = readString(a?.principal_id);
      if (conv === null || principalId === null)
        return { ok: false, error: `${name} requires string \`conv\` and \`principal_id\`` };
      try {
        const res =
          op === 'add'
            ? await app.client.addMember({ conv, principal_id: principalId })
            : await app.client.removeMember({ conv, principal_id: principalId });
        return { ok: true, data: { conv: res.conv.id, members: res.conv.members.length } };
      } catch (err) {
        return { ok: false, error: `${name} failed: ${(err as Error).message}` };
      }
    },
  };
}

/**
 * im.set_owner({ conv, owner_id }) — transfer group ownership. USER-ONLY. Forwards to
 * POST /im/group/set_owner. Caps [block:write, net:http].
 */
function setOwnerCommand(app: ImProxyApp): CommandManifest<ImProxyState> {
  return {
    name: 'set_owner',
    description: 'Transfer group ownership. User/console only.',
    args_schema: {
      type: 'object',
      required: ['conv', 'owner_id'],
      properties: { conv: { type: 'string' }, owner_id: { type: 'string' } },
    },
    capabilities: [CAP_BLOCK_WRITE, CAP_NET_HTTP],
    allowed_invokers: ['user'],
    invoke: async (args): Promise<CommandResult> => {
      const a = args as { conv?: unknown; owner_id?: unknown } | undefined;
      const conv = readString(a?.conv);
      const ownerId = readString(a?.owner_id);
      if (conv === null || ownerId === null)
        return { ok: false, error: 'set_owner requires string `conv` and `owner_id`' };
      try {
        const res = await app.client.setOwner({ conv, owner_id: ownerId });
        return { ok: true, data: { conv: res.conv.id, owner_id: res.conv.owner_id } };
      } catch (err) {
        return { ok: false, error: `set_owner failed: ${(err as Error).message}` };
      }
    },
  };
}

// ============================================================================
// CursorStore — durable per-conversation backfill cursor (D2d restart-recovery)
// ============================================================================

/** One durable cursor record in the jsonl: the max seq consumed for a conversation. */
interface CursorRecord {
  conv_id: string;
  consumed_seq: number;
}

/**
 * CursorStore — an append-only, last-wins jsonl of `{conv_id, consumed_seq}` under
 * `.block-agent/apps/im_proxy/cursors.jsonl`. It persists each conversation's backfill
 * cursor so a restart resumes from where it left off (no missed-message loss, no
 * duplicate-reply). The full message history is the IM service; this file holds ONLY the
 * scalar cursor per conv (bounded — INV #14-ish).
 *
 * Durability discipline is identical to focus's FocusStore (the precedent): ≤64KB/line,
 * an exclusive 'wx' advisory lock around each append, and a startup tail-truncate of a
 * crash-torn last line. `readCursors` collapses the append log to the last value per conv
 * and NEVER throws at boot (a missing / torn / unparseable file → an empty map), mirroring
 * focus.restoreState / messages' try-catch restore. This is DURABLE substrate — INV #5:
 * on_uninstall must NEVER delete it.
 */
export class CursorStore {
  private readonly path: string;
  private readonly lockPath: string;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, CURSORS_FILE);
    this.lockPath = `${this.path}.lock`;
    this.truncateIncompleteTail();
  }

  /** Append one cursor advance as a single jsonl line under an exclusive advisory lock. */
  append(record: CursorRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > MAX_LINE_BYTES)
      throw new Error(
        `im_proxy cursors.jsonl line is ${bytes}B, exceeds the ${MAX_LINE_BYTES}B/line limit`,
      );
    const release = acquireLock(this.lockPath);
    try {
      const fd = openSync(this.path, 'a');
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
    } finally {
      release();
    }
  }

  /**
   * Read the durable cursors, collapsed last-wins per conv_id (the append log is replayed
   * in order; a later line for the same conv overwrites an earlier one). Total + never
   * throws: a missing / unreadable file → an empty map; an unparseable line is skipped.
   */
  readCursors(): Map<string, number> {
    const out = new Map<string, number>();
    if (!existsSync(this.path)) return out;
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch {
      return out; // unreadable residue → empty, never throw at boot.
    }
    for (const line of text.split('\n')) {
      if (line.length === 0) continue;
      try {
        const rec = JSON.parse(line) as CursorRecord;
        if (typeof rec.conv_id === 'string' && typeof rec.consumed_seq === 'number') {
          out.set(rec.conv_id, rec.consumed_seq);
        }
      } catch {
        continue; // skip unparseable (shouldn't happen after tail-truncate)
      }
    }
    return out;
  }

  /** Startup scan: truncate a crash-torn trailing line (mirrors focus's FocusStore). */
  private truncateIncompleteTail(): void {
    if (!existsSync(this.path)) return;
    const buf = readFileSync(this.path);
    if (buf.length === 0) return;
    const lastNewline = buf.lastIndexOf(0x0a); // '\n'
    const keep = lastNewline + 1;
    if (keep === buf.length) return;
    const fd = openSync(this.path, 'r+');
    try {
      ftruncateSync(fd, keep);
    } finally {
      closeSync(fd);
    }
  }
}

/** Portable exclusive advisory lock using atomic 'wx' file creation (mirrors focus). */
function acquireLock(lockPath: string): () => void {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() > deadline)
        throw new Error(`im_proxy cursors.jsonl lock timeout on ${lockPath} (held too long)`);
      // Tight spin: appends are sub-millisecond; staying synchronous avoids async.
    }
  }
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      /* already released — releasing twice is harmless */
    }
  };
}

// ============================================================================
// Durable outbound send counter (BUG-002) — client_msg_id keys must never repeat across
// restarts; the service treats a repeated key as a RETRY of the original send.
// ============================================================================

/**
 * Load the durable `last_issued` send counter from `<dir>/send_seq.json`. Missing / torn /
 * corrupt → a seeded base (see below). Never throws at boot.
 *
 * SEEDING (the upgrade path matters): a first run under this fix has NO file, but the
 * conversations may already hold messages sent by the legacy per-process counter
 * (`<selfId>.1`, `<selfId>.2`, … — tiny numbers). Starting from 0 would replay exactly
 * BUG-002's collision on the first post-upgrade boot. The seed is therefore time-derived
 * (`Date.now()`, ms epoch ≈ 1.7e12) — strictly above every count a per-boot `1,2,3…` counter
 * could ever have issued, so no legacy key can collide — and it is persisted immediately so
 * the base itself survives a crash right after boot.
 */
function loadSendSeq(dir: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(dir, SEND_SEQ_FILE), 'utf8')) as {
      last_issued?: unknown;
    };
    if (
      typeof raw.last_issued === 'number' &&
      Number.isFinite(raw.last_issued) &&
      raw.last_issued > 0
    ) {
      return Math.floor(raw.last_issued);
    }
  } catch {
    // missing / torn / corrupt → fall through to a fresh seed
  }
  const seeded = Date.now();
  try {
    saveSendSeq(dir, seeded);
  } catch {
    // best-effort: the counter still starts above every legacy key for THIS process.
  }
  return seeded;
}

/** Persist `last_issued` atomically: tmp write + rename (same discipline as cursors appends). */
function saveSendSeq(dir: string, lastIssued: number): void {
  const finalPath = join(dir, SEND_SEQ_FILE);
  const tmpPath = `${finalPath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify({ last_issued: lastIssued })}\n`, 'utf8');
  renameSync(tmpPath, finalPath); // rename replaces on POSIX and Windows (MoveFileEx)
}

// ============================================================================
// ImProxyApp — the BlockApp (manifest + push→wake→ingest seam)
// ============================================================================

/**
 * readSelfAccountFromEnv — derive the agent's own `account` from `IM_SERVICE_SELF` (the agent's
 * principal_id, injected by the platform Console alongside IM_SERVICE_URL/TOKEN). Returns
 * undefined when unset (the proxy then has no self-label and degrades gracefully — `[me]`/`@me`
 * simply don't render). `display` falls back to the principal_id. This is a LABEL, not authority.
 */
function readSelfAccountFromEnv(): { principal_id: string; display: string } | undefined {
  const self = process.env['IM_SERVICE_SELF'];
  if (self === undefined || self.length === 0) return undefined;
  return { principal_id: self, display: self };
}

/** Options for constructing an ImProxyApp. */
export interface ImProxyAppOptions {
  /** IM service base URL (real client). Ignored if `client` is injected. */
  baseUrl?: string;
  /** Bearer token (real client). Ignored if `client` is injected. Held client-private. */
  token?: string;
  /** Injected client — tests pass a fake (no network); production omits it (real ImClient). */
  client?: ImClientApi;
  fileRoot?: string;
  organizationUrl?: string;
  organizationSession?: string;
  organizationFetch?: typeof fetch;
  /** Pre-bound account (principal_id + display); usually set on register/boot. */
  account?: { principal_id: string; display: string };
  /**
   * Storage dir for the durable cursor store (D2d). REQUIRED unless an explicit `cursors` store
   * is injected — there is no implicit cwd-relative fallback (a silent `join(APPS_DIR, APP_ID)`
   * default would leak the cursor file under cwd). launch.ts wires this to
   * `join(storage_dir, 'im_proxy')`; tests point it at a temp dir (or inject `cursors`).
   */
  dir?: string;
  /**
   * Injectable cursor store (tests). Overrides the default jsonl store at `dir`. Production
   * omits it (a real CursorStore is created at `dir`).
   */
  cursors?: CursorStore;
}

/**
 * ImProxyApp — the concrete IM-proxy BlockApp. `manifest()` produces the AppManifest the
 * AppRegistry installs; the App captures its AppContext in `on_install` so the WS push
 * handler can drive the push→wake→ingest seam (durable-ish fold → set_state via ingest →
 * wake), mirroring messages' ingest front door (im-proxy.md §4).
 *
 * push→wake→ingest with COALESCE: incoming WS frames are buffered for `coalesce_ms`, then a
 * burst is folded in ONE `im.ingest` (host-stamped `invoker:'app'`) + ONE `ctx.wake`, so a
 * storm of pushes coalesces to a single re-render (wake-storm guard, §4).
 */
export class ImProxyApp {
  readonly client: ImClientApi;
  readonly fileRoot: string | undefined;
  readonly organizationUrl: string | undefined;
  readonly organizationSession: string | undefined;
  readonly organizationFetch: typeof fetch;
  private ctx: AppContext<ImProxyState> | null = null;
  /**
   * Monotonic client_msg_id counter, seeded from + persisted to `<dir>/send_seq.json`
   * (BUG-002): a restart must never re-issue a key the service already deduped a
   * pre-restart send against, or the "new" reply is answered with the OLD message.
   */
  private clientMsgSeq: number;
  /** The dir holding send_seq.json (`opts.dir`, or an injected CursorStore's dir). */
  private readonly sendSeqDir: string | undefined;
  /** Buffered inbound frames awaiting coalesce flush. */
  private pending: { conv: string; msg: WireMessage }[] = [];
  /** The active coalesce timer (null between bursts). */
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** WS unsubscribe thunk (set on_install, cleared on_uninstall). */
  private unsubscribe: (() => void) | null = null;
  private readonly seedAccount?: { principal_id: string; display: string };
  /** Durable per-conversation backfill cursor store (D2d restart-recovery). */
  readonly cursors: CursorStore;
  /** Cursors restored from disk at construction → seeded into conv shells in bootstrap. */
  private readonly restoredCursors: Map<string, number>;

  constructor(opts: ImProxyAppOptions = {}) {
    this.fileRoot = opts.fileRoot ?? process.env['BLOCKAI_FILE_ROOT'];
    this.organizationUrl = opts.organizationUrl ?? process.env['ORGANIZATION_NODE_URL'];
    this.organizationSession = opts.organizationSession ?? process.env['ORGANIZATION_NODE_SESSION'];
    this.organizationFetch = opts.organizationFetch ?? fetch;
    this.client = opts.client ?? (this.organizationUrl !== undefined && this.organizationSession !== undefined
      ? new OrganizationImClient({ baseUrl: this.organizationUrl, session: this.organizationSession })
      :
      // Real client: endpoint + token from ENV (uniform with oa_proxy / task_proxy — the
      // token is env-ONLY, never config/flag/log, the ANTHROPIC_API_KEY rule). `IM_SERVICE_URL`
      // / `IM_SERVICE_TOKEN`; an explicit opt (tests) overrides. Unset → placeholder + empty
      // token → the proxy degrades to an empty projection (never throws). launch.ts installs
      // with `new ImProxyApp()` and lets this read env, so launch never handles a credential.
      new ImClient({
        baseUrl: opts.baseUrl ?? process.env['IM_SERVICE_URL'] ?? 'http://localhost:8083',
        token: opts.token ?? process.env['IM_SERVICE_TOKEN'] ?? '',
      }));
    // Self principal_id from ENV (symmetric with IM_SERVICE_URL/TOKEN above; mirrors
    // task_proxy's TASK_SERVICE_SELF). This is the agent's OWN principal_id — it seeds
    // `account` so the pure builder can render the agent's own messages as `[me]` and judge
    // `@me` self-mentions. It is NOT a credential and NOT identity-authority (the §7 fence is
    // unchanged: inbound `from` is still sanitized content, never `ctx.identity`); it is the
    // agent's self-LABEL. The token stays the sole authority server-side. An explicit
    // `opts.account` (tests) overrides; unset → no self-label (graceful, vertical still works).
    // display falls back to the principal_id (the directory may later resolve a nicer name).
    const self = opts.account ?? readSelfAccountFromEnv();
    if (self) this.seedAccount = self;

    // D2d restart-recovery: the durable cursor store + the cursors restored from it at
    // construction (mirrors messages reading history.jsonl / focus reading focus.jsonl into
    // initial_state). The read NEVER throws at boot (torn/missing → empty map). When `cursors`
    // is injected (tests) we use it verbatim; otherwise `dir` is REQUIRED — there is no implicit
    // cwd-relative `join(APPS_DIR, APP_ID)` fallback (that would silently leak data under cwd).
    if (opts.cursors) {
      this.cursors = opts.cursors;
    } else {
      if (opts.dir === undefined) {
        throw new Error(
          'ImProxyApp requires an explicit data dir; no implicit cwd fallback',
        );
      }
      this.cursors = new CursorStore(opts.dir);
    }
    let restored: Map<string, number>;
    try {
      restored = this.cursors.readCursors();
    } catch {
      restored = new Map(); // belt-and-suspenders: never block boot on a cursor read.
    }
    this.restoredCursors = restored;

    // BUG-002: the outbound client_msg_id counter is DURABLE, not per-process. It lives in
    // the same data dir as cursors.jsonl (`opts.dir`, or the injected CursorStore's dir —
    // tests inject one of the two, production always passes `dir`). Only a degenerate
    // injection with NEITHER falls back to the old in-memory counter (never crashes boot).
    this.sendSeqDir = opts.dir ?? opts.cursors?.dir;
    this.clientMsgSeq = this.sendSeqDir !== undefined ? loadSendSeq(this.sendSeqDir) : 0;
  }

  /**
   * persistCursorDeltas — append the cursor for every conv whose `consumed_seq` ADVANCED
   * between two states (D2d). Called right after each `set_state(foldMessages(...))` at the
   * three fold seams (bootstrap backfill, ingest, optimistic send). foldMessages stays a
   * PURE transform (no IO); the durable write lives here at the same seam as set_state, so
   * the persisted cursor and the in-state consumed_seq advance together. Public so the
   * `im.ingest` command factory (a free function holding the `app`) can call it at its seam.
   */
  persistCursorDeltas(before: ImProxyState, after: ImProxyState): void {
    const priorById = new Map(before.conversations.map((c) => [c.id, c.consumed_seq]));
    for (const c of after.conversations) {
      const prior = priorById.get(c.id) ?? 0;
      if (c.consumed_seq > prior) {
        this.cursors.append({ conv_id: c.id, consumed_seq: c.consumed_seq });
      }
    }
  }

  /** The AppManifest to hand to AppRegistry.install. */
  manifest(): AppManifest {
    const app = this;
    const initial_state: ImProxyState = {
      conversations: [],
      config: { ...DEFAULT_CONFIG },
      ...(this.seedAccount ? { account: this.seedAccount } : {}),
    };
    const manifest: AppManifest<ImProxyState> = {
      id: APP_ID,
      version: '1.0.0',
      depends_on: [], // data deps go through contracts, never depends_on (deprecated)
      trust: 'trusted',
      host: 'in-process',
      // §5: provide the standard `message_count` contract via the app-facing readonly
      // `unread_count` command (a stats app sums it with messages' count, identity-free).
      provides: [{ contract: 'message_count', via: 'unread_count' }],
      // §5: consume oa_proxy's `org_directory` to resolve principal_id → display name.
      // Folded into state.directory by consume-refresh; pure enrichment, never identity.
      consumes: [{ contract: 'org_directory', as: 'directory' }],
      tree_namespace: TREE_NAMESPACE,
      // P1.5: declare the per-block render ceiling so install() charges (block count)×this
      // toward Σ ≤ R and the new im_proxy:history block self-bounds to the Renderer's clip.
      render_ceiling_bytes: IM_RENDER_CEILING_BYTES,
      initial_state,
      state_schema: STATE_SCHEMA,
      builders: [() => ConversationsBlockBuilder, () => ChatBlockBuilder, () => HistoryBlockBuilder],
      commands: [
        () => sendCommand(app),
        () => replyCommand(app),
        () => ingestCommand(app),
        () => openCommand(),
        () => listCommand(),
        () => historyCommand(app),
        () => resolveFileCommand(app),
        () => readFileResourceCommand(app),
        () => unreadCountCommand(),
        () => setConfigCommand(),
        () => createGroupCommand(app),
        () => memberCommand(app, 'add'),
        () => memberCommand(app, 'remove'),
        () => setOwnerCommand(app),
      ],
      async on_install(ctx) {
        app.ctx = ctx as AppContext<ImProxyState>;
        // First screen + WS subscribe (best-effort; degrades if the service is down).
        await app.bootstrap();
        // BUG-004: a POLLING client (org mode) must resume polling from the POST-backfill
        // consumed positions, not `since=0`. Seeding AFTER bootstrap (not from the raw
        // restoredCursors) also covers the fresh-boot case, where bootstrap has just walked
        // every conversation up to latest — otherwise the first poll would re-deliver the
        // whole history as "new" frames and wake the turn on stale messages at every start.
        // A conversation first seen by the poller AFTER this point still starts at 0 once
        // (one bounded catch-up), matching the discovery fold semantics.
        app.client.seedCursors?.(
          new Map(ctx.state.conversations.map((c) => [c.id, c.consumed_seq] as const)),
        );
        app.unsubscribe = app.client.subscribe((frame) => app.onFrame(frame));
      },
      async on_uninstall() {
        // Graceful teardown ONLY — never deletes durable data (INV #5). Close the WS and
        // cancel any pending coalesce flush.
        app.unsubscribe?.();
        app.unsubscribe = null;
        if (app.flushTimer !== null) {
          clearTimeout(app.flushTimer);
          app.flushTimer = null;
        }
        app.client.close();
      },
    };
    return manifest as AppManifest;
  }

  /**
   * bootstrap — first-screen load: GET /im/conversations, then per-conv backfill. On a
   * fresh boot each conv starts at `consumed_seq=0`; on a RESTART (D2d) it starts at the
   * DURABLE persisted cursor (`restoredCursors`), so the backfill resumes from where the
   * pre-crash run left off — missed messages are caught up, already-handled ones are not
   * re-surfaced (no duplicate reply). Pure-ish (network read only); folds windows into state
   * via set_state. Degrades silently if the service is unreachable (the client returns empty).
   *
   * RESTART RE-WAKE (D2d, the oa_proxy 7a9b611 pattern): on_install runs FIRE-AND-FORGET
   * (registry `void on_install`), so the backfill folds the missed messages into state AFTER
   * the agent first reports idle — and the fold alone does NOT trigger a turn, so the agent
   * would sit idle on the recovered messages and reply to NONE of them. After a RESTART that
   * actually folds missed messages we therefore `ctx.wake` ONCE so the runtime runs a turn
   * over the recovered window (the live `flush()` path's wake covers ongoing pushes; this
   * covers the boot gap). The wake is GATED (see below) so it never changes fresh-boot
   * behavior.
   *
   * RECOVERY CONTRACT — gap-free RECOVERY, NOT gap-free REPLY (team-lead ruling, D2d).
   * The durability guarantee is: `consumed_seq` advances past ALL missed messages (no loss,
   * and — critically — the cursor NEVER lags the render window, which would make the backfill
   * re-fetch the same page forever) AND no already-handled message is re-replied. The agent
   * then resumes on the RECENT WINDOW (`recent` is capped at `config.window`), NOT the whole
   * backlog: after a long downtime the recovery surfaces the most-recent window-worth, and the
   * agent replies to that — it does NOT fire a reply to every message in a deep backlog
   * (reboot-flood is an anti-feature). Replying-to-every-missed would require holding the
   * cursor behind beyond-window messages (re-fetch loop) or an unbounded window (INV #14), so
   * it is intentionally OUT OF SCOPE here; if ever desired it is a scoped follow-up, not a
   * patch. The `D2d: restart recovery advances cursor past ALL missed` unit test locks this.
   */
  async bootstrap(): Promise<void> {
    const ctx = this.ctx;
    if (ctx === null) return;
    const { conversations } = await this.client.listConversations();
    const cap = ctx.state.config.max_conversations;
    const limited = conversations.slice(0, cap);

    // Was this a TRUE RESTART? — a durable cursor was persisted for at least one of the convs
    // the service still lists. This is the gate for the boot re-wake (RULING below): on a
    // restart, the backfill pulls only `seq > cursor` = messages MISSED DURING DOWNTIME, which
    // the agent must process. On a FRESH boot (no persisted cursor) the backfill pulls the
    // conversation's PRE-EXISTING history — the agent is seeing it for the first time and must
    // NOT auto-reply to that historical backlog, so a fresh boot never wakes. This is what
    // keeps D1/D2a/D2b/D2c (fresh boot into an empty/new conv) from regressing.
    const isRestart = limited.some((c) => this.restoredCursors.has(c.id));

    // Seed conversation shells, each at its DURABLE restored cursor (D2d) — 0 on a fresh
    // boot, the persisted max-consumed-seq on a restart. A persisted cursor for a conv the
    // service no longer lists is simply never applied (RULING 5: cursor restore rides on
    // conv discovery, it is not independent of it).
    ctx.set_state((s) => {
      const focus = s.focus ?? limited[0]?.id;
      return {
        ...s,
        conversations: limited.map((c) => conversationFromWire(c, s, this.restoredCursors.get(c.id) ?? 0)),
        ...(focus !== undefined ? { focus } : {}),
      };
    });

    // Per-conversation backfill: a BOUNDED CATCH-UP LOOP from each conv's restored cursor
    // (RULING 2). The IM service caps a page at BACKFILL_PAGE and returns seq > since
    // ascending; a FULL page implies more, so we re-pull from the advanced cursor. We stop
    // on a short page, or — defensively — at MAX_BACKFILL_PER_CONV, logging LOUDLY (no
    // silent truncation: the gap-free thesis is correct-or-loud). Accumulate how many
    // messages were actually folded so we can decide whether to re-wake.
    let folded = 0;
    for (const c of limited) {
      folded += await this.backfillConversation(ctx, c.id);
    }

    // Boot re-wake (the oa_proxy 7a9b611 pattern): wake ONCE iff this was a true RESTART AND
    // the backfill actually folded missed messages. A fresh boot (no persisted cursor) NEVER
    // wakes — it would otherwise reply to pre-existing history. An empty restart backfill
    // (cursor restored but nothing arrived during downtime) also does NOT wake — there is
    // nothing to process, so it settles back to idle (mirrors oa_proxy's "空折不 wake"). The
    // single wake re-renders the recovered window so the runtime runs a turn over the missed
    // messages, closing the boot-backfill-no-wake gap E2E's real-spawn restart vertical found.
    if (isRestart && folded > 0) {
      ctx.wake?.({ kind: 'app_event', source: APP_ID, reason: 'im_backfill_loaded' });
    }
  }

  /**
   * backfillConversation — drain a conversation's missed history from its current
   * `consumed_seq` in bounded pages (D2d catch-up loop). Each page is folded via the shared
   * pure foldMessages, the in-state consumed_seq advances, and the durable cursor is
   * persisted right after each fold so a crash MID-backfill still resumes correctly. Stops
   * on a short page; caps at MAX_BACKFILL_PER_CONV with a visible warning. Returns the count
   * of messages actually folded (so bootstrap can gate the restart re-wake on a non-empty fold).
   */
  private async backfillConversation(ctx: AppContext<ImProxyState>, convId: string): Promise<number> {
    // `folded` counts messages that ACTUALLY entered a window (a NEW seq), not merely pulled:
    // a page may carry already-consumed dupes (seq <= consumed_seq) that foldIntoConv drops.
    // Each fresh message bumps `recent`+`unread`, so a fold is detectable as an unread delta.
    let folded = 0;
    let pulled = 0;
    for (;;) {
      const since = ctx.state.conversations.find((c) => c.id === convId)?.consumed_seq ?? 0;
      const { messages } = await this.client.history(convId, since, BACKFILL_PAGE);
      if (messages.length === 0) break;
      const before = ctx.state;
      ctx.set_state((s) =>
        this.foldMessages(
          s,
          messages.map((msg) => ({ conv: convId, msg })),
        ),
      );
      this.persistCursorDeltas(before, ctx.state);
      // Count the messages that actually folded this page (unread delta for this conv).
      const unreadBefore = before.conversations.find((c) => c.id === convId)?.unread ?? 0;
      const unreadAfter = ctx.state.conversations.find((c) => c.id === convId)?.unread ?? 0;
      folded += Math.max(0, unreadAfter - unreadBefore);
      pulled += messages.length;
      // A short page means we have caught up to the conv's latest_seq.
      if (messages.length < BACKFILL_PAGE) break;
      // Anti-wedge fence: if a full page did NOT advance the cursor (a misbehaving service
      // returning seq <= since), stop rather than re-pull the same page forever. The
      // gap-free thesis must never trade a missed message for a hung boot.
      const after = ctx.state.conversations.find((c) => c.id === convId)?.consumed_seq ?? 0;
      if (after <= since) break;
      if (pulled >= MAX_BACKFILL_PER_CONV) {
        // Loud, not silent: a downtime longer than the budget is an operational signal.
        console.warn(
          `[im_proxy] backfill for conv '${convId}' hit the ${MAX_BACKFILL_PER_CONV}-message ceiling; ` +
            `older missed messages were NOT pulled (cursor at ${
              ctx.state.conversations.find((c) => c.id === convId)?.consumed_seq ?? 0
            }). Live pushes will resume from here.`,
        );
        break;
      }
    }
    return folded;
  }

  /**
   * forwardSend — the shared outbound path behind `im.send` (explicit conv) and `im.reply`
   * (focused conv): generate the idempotency key, POST to the service (`from` is
   * token-derived server-side, §7), then optimistically fold the just-sent message into the
   * conv window so the agent sees its own turn immediately (a later WS `ack` with the same id
   * is a no-op dedupe). On a transport failure it reports `ok:false` and leaves state intact.
   */
  async forwardSend(
    ctx: AppContext<ImProxyState>,
    conv: string,
    body: string,
    mentions: string[] | undefined,
  ): Promise<CommandResult> {
    const clientMsgId = this.nextClientMsgId();
    const resolvedMentions = this.resolveMentions(ctx.state, conv, mentions);
    let res: { id: string; seq: number; ts: number };
    try {
      res = await this.client.send({
        conv,
        body,
        client_msg_id: clientMsgId,
        ...(resolvedMentions ? { mentions: resolvedMentions } : {}),
      });
    } catch (err) {
      return { ok: false, error: `im.send failed: ${(err as Error).message}` };
    }
    const selfId = ctx.state.account?.principal_id;
    const sent: WireMessage = {
      id: res.id,
      conv,
      from: selfId ?? '',
      body,
      ts: res.ts,
      seq: res.seq,
      ...(resolvedMentions ? { mentions: resolvedMentions } : {}),
    };
    const before = ctx.state;
    ctx.set_state((s) => this.foldMessages(s, [{ conv, msg: sent }]));
    // D2d: persist the cursor for this conv if the optimistic fold advanced consumed_seq, so
    // the agent's OWN sent message is never re-surfaced as inbound after a restart.
    this.persistCursorDeltas(before, ctx.state);
    return { ok: true, data: { id: res.id, seq: res.seq, client_msg_id: clientMsgId } };
  }

  private resolveMentions(
    state: ImProxyState,
    conv: string,
    mentions: string[] | undefined,
  ): string[] | undefined {
    if (mentions === undefined || mentions.length === 0) return undefined;
    const conversation = state.conversations.find((c) => c.id === conv);
    const selfId = state.account?.principal_id;
    const out = new Set<string>();
    for (const mention of mentions) {
      if (isAllMention(mention)) {
        for (const member of conversation?.members ?? []) {
          if (member.principal_id !== selfId) out.add(member.principal_id);
        }
      } else {
        out.add(mention);
      }
    }
    return out.size > 0 ? Array.from(out) : undefined;
  }

  /**
   * A client_msg_id (idempotency key for im.send / im.reply): `<selfId>.<monotonic seq>`.
   * The seq is DURABLE (BUG-002): persisted BEFORE the key is handed out, so a restart
   * resumes above every key any prior process issued — the service's duplicate-delivery
   * dedupe still sees a fresh key for each NEW logical send, while a transport-level
   * double-delivery of the SAME POST keeps its one key (idempotency semantics unchanged).
   */
  nextClientMsgId(): string {
    this.clientMsgSeq += 1;
    if (this.sendSeqDir !== undefined) {
      try {
        saveSendSeq(this.sendSeqDir, this.clientMsgSeq);
      } catch {
        // Durable-persist failed (read-only dir, disk full): still issue the key — a send
        // must not fail on telemetry-grade state; the exposure is the old crash-window only.
      }
    }
    const selfId = this.ctx?.state.account?.principal_id ?? 'anon';
    return `${selfId}.${this.clientMsgSeq}`;
  }

  /**
   * foldMessages — pure transform: fold a batch of `{conv, msg}` into the matching
   * conversation windows (sanitizing `from` → `from_label`, judging `mentioned_me`, dedupe
   * by seq, advance per-conv consumed_seq, bump unread). A frame for an unknown conv is
   * dropped (the service is the truth source; an unseen conv arrives via a re-bootstrap).
   * Shared by im.send (optimistic), im.ingest (inbound), and bootstrap backfill.
   */
  foldMessages(
    state: ImProxyState,
    batch: { conv: string; msg: WireMessage }[],
    opts: { focusLatestInbound?: boolean } = {},
  ): ImProxyState {
    const selfId = state.account?.principal_id;
    const window = state.config.window;
    // Group projected messages by conv.
    const byConv = new Map<string, ImMessage[]>();
    for (const { conv, msg } of batch) {
      const list = byConv.get(conv) ?? [];
      list.push(projectMessage(msg, selfId));
      byConv.set(conv, list);
    }
    const known = new Set(state.conversations.map((c) => c.id));
    const discovered: ImConversation[] = [];
    for (const { conv, msg } of batch) {
      if (!known.has(conv)) {
        known.add(conv);
        discovered.push(syntheticConversationForMessage(conv, msg, state));
      }
    }
    const allConversations = [...state.conversations, ...discovered];
    const conversations = allConversations.map((c) => {
      const incoming = byConv.get(c.id);
      return incoming === undefined ? c : foldIntoConv(c, incoming, window);
    });
    // BUG-006: a self-mention in the batch outranks bare recency for the focus. The mention
    // is what shouldWakeForBatch woke the turn for; if a NEWER inbound message in a different
    // conversation could steal the focus here, the mention never enters the im_proxy:chat
    // window (only the focused conv renders) and the agent stays silent on the very message
    // it was woken to answer. Latest mention in the batch wins; without any mention the
    // focus keeps its existing latest-inbound behavior (DM-first flows unchanged).
    const mentionConv =
      opts.focusLatestInbound && selfId !== undefined
        ? [...batch]
            .reverse()
            .find(({ msg }) => Array.isArray(msg.mentions) && messageMentionsPrincipal(msg.mentions, selfId))
            ?.conv
        : undefined;
    const latestInbound = opts.focusLatestInbound
      ? [...batch].reverse().find(({ msg }) => msg.from !== selfId)?.conv
      : undefined;
    const focus = mentionConv ?? latestInbound ?? discovered[0]?.id ?? state.focus;
    return { ...state, conversations, ...(focus !== undefined ? { focus } : {}) };
  }

  /**
   * onFrame — the WS push handler. `message` frames are buffered and coalesced; `presence`
   * and `ack` are handled inline (ack is a redundant fallback — the REST sync return already
   * reconciled the send, so a same-id ack is a no-op via dedupe-by-seq in foldMessages).
   */
  onFrame(frame: ImPushFrame): void {
    if (frame.type === 'message') {
      const selfId = this.ctx?.state.account?.principal_id;
      if (selfId !== undefined && frame.msg.from === selfId) return;
      this.pending.push({ conv: frame.conv, msg: frame.msg });
      this.scheduleFlush();
    }
    // presence / ack: no state mutation needed in v1 (ack is reconciled by the REST return;
    // presence updates are folded on the next bootstrap/directory refresh).
  }

  /**
   * scheduleFlush — arm the coalesce timer if not already armed. A burst of pushes within
   * `coalesce_ms` flushes ONCE (one ingest + one wake), the wake-storm guard (§4).
   */
  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    const ms = this.ctx?.state.config.coalesce_ms ?? DEFAULT_CONFIG.coalesce_ms;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, ms);
  }

  private async discoverPendingConversations(
    ctx: AppContext<ImProxyState>,
    batch: { conv: string; msg: WireMessage }[],
  ): Promise<void> {
    const known = new Set(ctx.state.conversations.map((c) => c.id));
    const unknown = new Set(batch.map((item) => item.conv).filter((conv) => !known.has(conv)));
    if (unknown.size === 0) return;

    const { conversations } = await this.client.listConversations();
    const discovered = conversations.filter((conv) => unknown.has(conv.id));
    if (discovered.length === 0) return;

    const cap = ctx.state.config.max_conversations;
    ctx.set_state((s) => {
      const present = new Set(s.conversations.map((c) => c.id));
      const additions = discovered
        .filter((conv) => !present.has(conv.id))
        .map((conv) => conversationFromWire(conv, s, this.restoredCursors.get(conv.id) ?? 0));
      if (additions.length === 0) return s;
      return {
        ...s,
        conversations: [...s.conversations, ...additions].slice(-cap),
        ...(s.focus === undefined && additions[0] !== undefined ? { focus: additions[0].id } : {}),
      };
    });
  }

  private shouldWakeForBatch(ctx: AppContext<ImProxyState>, batch: { conv: string; msg: WireMessage }[]): boolean {
    const selfId = ctx.state.account?.principal_id;
    for (const { conv, msg } of batch) {
      const conversation = ctx.state.conversations.find((c) => c.id === conv);
      if (conversation?.kind !== 'group') return true;
      if (selfId !== undefined && Array.isArray(msg.mentions) && messageMentionsPrincipal(msg.mentions, selfId)) return true;
    }
    return false;
  }

  /**
   * flush — drain the pending buffer: one `im.ingest` (host-stamps `invoker:'app'` — the
   * agent structurally cannot reach this front door) + one `ctx.wake` so the agent
   * re-renders once for the whole burst. The durable truth is the IM service; ingest folds
   * the bounded window. Exposed for tests to drive the seam without a real timer.
   */
  async flush(): Promise<void> {
    const ctx = this.ctx;
    if (ctx === null || this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    await this.discoverPendingConversations(ctx, batch);
    const shouldWake = this.shouldWakeForBatch(ctx, batch);
    // (1) ingest via invoke_command → host stamps invoker:'app' (the anti-jailbreak seam).
    await ctx.invoke_command(`${APP_ID}.ingest`, { messages: batch });
    if (!shouldWake) return;
    // (2) one wake for the whole coalesced burst. A @-mention could raise priority, but it
    // still rides the single coalesced wake (does not break the wake-storm guard).
    const ref = batch[batch.length - 1]?.msg.id;
    const woke: WakeEvent = {
      kind: 'app_event',
      source: APP_ID,
      reason: 'im_message_arrived',
      ...(ref !== undefined ? { ref } : {}),
    };
    ctx.wake?.(woke);
  }
}

// Block names + defaults exported for tests / cross-app references.
export { CONVERSATIONS_BLOCK, CHAT_BLOCK, HISTORY_BLOCK, DEFAULT_CONFIG, labelFor, sanitizeId };
