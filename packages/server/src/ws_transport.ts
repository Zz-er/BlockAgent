/**
 * server/ws_transport.ts — the WebSocket SessionProtocol transport (D2 §3.2).
 *
 * Each protocol frame is ONE JSON text frame. Inbound: parse, validate `{kind, v}`,
 * dispatch to the SessionHost. Outbound: JSON.stringify each broadcast/response frame and
 * send. `ws` lives ONLY in this package (the core-closure rule, D3 §3.2) — like Letta in
 * app-memory_letta. The host stays transport-agnostic; this is a thin adapter over it.
 *
 * Per connected socket we open ONE SessionHost subscription so the socket receives the
 * broadcast stream (thinking/error/turn/context_diff), and route per-request responses
 * (capabilities/context) to the same socket. A malformed/oversized frame is answered with
 * a benign `error` frame (the forward-compat rule, §4.1), never a dropped connection.
 *
 * NOTE: in v0 a single WS server fronts ONE SessionHost (one LaunchedAgent). Multiplexing
 * N sessions behind a supervisor (§4.4) is additive and out of scope here.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

import { WebSocketServer, type WebSocket } from 'ws';

import type { SessionHost, OutboundSink, HealthSnapshot } from './session_host.js';
import type { ExecutionQueryService, ExecutionQuerySurface } from './execution_query.js';
import type { InvokerContext } from '@block-agent/core/core/types.js';
import {
  PROTOCOL_VERSION,
  type InboundFrame,
  type OutboundFrame,
  type ErrorFrame,
} from '@block-agent/protocol/index.js';

/**
 * Per-connection info the auth membrane sees when deciding the invoker (D2 §4.3). v0 keeps
 * it minimal (the remote address + the `hello`, if any); D4 widens it (TLS client cert,
 * bearer token, operator grant). Deliberately small so the membrane stays cheap.
 */
export interface ConnectionInfo {
  /** The socket's remote address (e.g. '127.0.0.1' / '::1'), if the transport knows it. */
  remote_address?: string;
}

/**
 * The auth membrane (D2 §4.3): map an authenticated connection to the invoker the host will
 * stamp on its `submit`/`control`. Returning `null` REJECTS the connection (closed, no
 * frames dispatched). A local/operator grant returns `{invoker:'user'}`; a foreign driver
 * returns a non-user principal (`{invoker:'app', identity:'ext:<src>'}`). The wire NEVER
 * carries the invoker — this is the only place it is decided (anti-jailbreak, §4.3). v0
 * ships WITHOUT a default implementation: a non-loopback bind requires one (see below).
 */
export type AuthenticateFn = (info: ConnectionInfo) => InvokerContext | null;
export type HttpRouteHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;

/** Options for the WS transport. */
export interface WsTransportOptions {
  /** TCP port to listen on. */
  port: number;
  /** Bind host (default 127.0.0.1 — loopback; a local operator connection, §4.3). */
  host?: string;
  /**
   * The auth membrane (D2 §4.3). When provided, the host stamps each connection's invoker
   * from its return (null ⇒ reject the connection). When ABSENT, the transport stamps the
   * loopback-only default `{invoker:'user'}` — and so REFUSES a non-loopback bind (a remote
   * silently stamped 'user' would violate §4.3 rules 2/3; the real foreign→'app' /
   * unauthenticated→reject membrane is deferred to D4 §7-4). This is the forward seam that
   * lets D4 land remote auth without touching this transport's shape.
   */
  authenticate?: AuthenticateFn;
  /**
   * Optional liveness probe (D6 §8 seam 3). When supplied, the transport serves `GET /health`
   * with this snapshot as JSON on the SAME port the WS server binds — so a supervisor can poll
   * `{state, wake_seq, turn_index}` without opening the protocol. It is a READ-ONLY probe (no
   * invoker, no auth membrane needed): it exposes only liveness counters, never tree content
   * or a side effect, so it is safe even when the WS path itself is loopback-gated. Absent ⇒
   * no HTTP route is served (every request 426-upgrades, the prior WS-only behavior).
   */
  health?: () => HealthSnapshot;
  /** Random per-instance secret required by the loopback control wake endpoint. */
  controlToken?: string;
  /** Optional authenticated application route mount on the same listener. */
  http_handler?: HttpRouteHandler;
  /** Optional authenticated, read-only execution diagnostic service. */
  execution_query?: ExecutionQueryService;
}

/** Loopback hosts that need no auth membrane in v0 (a local operator connection, §4.3). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);

/** Whether a bind host is loopback (so the unconditional 'user' stamp is sound, §4.3). */
function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

/** A running WS transport over a SessionHost. */
export interface WsTransport {
  /** The bound port (resolved once listening — useful when port:0 picks a free one). */
  readonly port: number;
  /** Stop accepting connections and close all sockets. */
  close(): Promise<void>;
}

/** Serialize one outbound frame to a JSON text frame. */
function serialize(frame: OutboundFrame): string {
  return JSON.stringify(frame);
}

/**
 * parseInbound — parse + minimally validate a received text frame. Returns the frame on
 * success, or an ErrorFrame to send back on a malformed/over-version payload (never
 * throws). We check it is an object with a string `kind` and the `v` envelope; deeper
 * shape validation is the host's switch (an unknown kind gets a benign error there).
 */
function parseInbound(data: string): InboundFrame | ErrorFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return benignError('malformed JSON frame');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return benignError('frame is not an object');
  }
  const obj = parsed as { kind?: unknown; v?: unknown };
  if (typeof obj.kind !== 'string') {
    return benignError('frame missing string `kind`');
  }
  // Major-version gate (§4.1): refuse a frame whose `v` major differs. v0 has one major.
  if (obj.v !== undefined && obj.v !== PROTOCOL_VERSION) {
    return benignError(`unsupported protocol version: ${String(obj.v)}`);
  }
  if (!validInboundFrame(parsed as Record<string, unknown>)) return benignError('invalid protocol frame');
  // Default the envelope `v` so a lenient client that omits it still dispatches.
  return { v: PROTOCOL_VERSION, ...(parsed as object) } as InboundFrame;
}

function validInboundFrame(value: Record<string, unknown>): boolean {
  const id = (field: string) => typeof value[field] === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value[field] as string);
  const opaque = (field: string) => value[field] === undefined || (typeof value[field] === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value[field] as string));
  switch (value.kind) {
    case 'submit': return typeof value.text === 'string' && value.text.length <= 64 * 1024;
    case 'query': return id('request_id') && typeof value.target === 'string'
      && ['context', 'attribution', 'blocks', 'block', 'app_preview', 'turn_history'].includes(value.target)
      && (value.scope === undefined || ['summary', 'attribution', 'blocks', 'block'].includes(value.scope as string))
      && (value.verbose === undefined || typeof value.verbose === 'boolean') && opaque('app_id') && opaque('block_name');
    case 'execution_query': return id('request_id') && typeof value.access_token === 'string' && value.access_token.length >= 1 && value.access_token.length <= 4096
      && typeof value.instance_id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value.instance_id)
      && typeof value.organization_id === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value.organization_id) && typeof value.surface === 'string'
      && ['objective', 'run', 'turn', 'command', 'context'].includes(value.surface)
      && opaque('objective_id') && opaque('run_id') && opaque('turn_id') && opaque('call_id')
      && (value.limit === undefined || (Number.isSafeInteger(value.limit) && (value.limit as number) >= 1 && (value.limit as number) <= 100))
      && (value.cursor === undefined || (typeof value.cursor === 'string' && value.cursor.length <= 2048));
    case 'control': return value.op === 'pause' || value.op === 'resume' || value.op === 'drain';
    case 'hello': return typeof value.client === 'string' && Array.isArray(value.understands) && value.understands.every((kind) => typeof kind === 'string');
    case 'session_list': return id('request_id');
    case 'attach': return id('request_id') && opaque('session_id') && (value.replay === undefined || (Number.isSafeInteger(value.replay) && (value.replay as number) >= 0));
    case 'detach': return opaque('session_id');
    default: return true;
  }
}

function benignError(message: string): ErrorFrame {
  return { kind: 'error', v: PROTOCOL_VERSION, message, phase: 'turn', spawn_depth: 0 };
}

/**
 * startWsTransport — start a WebSocket server fronting `host`. Resolves once listening
 * (so callers/tests can read the bound `port`). Each connection gets its own host
 * subscription; its inbound frames are dispatched to the host, its outbound frames sent
 * back over the socket.
 *
 * FAIL-CLOSED SECURITY GUARD (D2 §4.3): a non-loopback bind WITHOUT an `authenticate`
 * membrane THROWS synchronously, before binding. The host stamps `submit`/`control` with
 * `{invoker:'user'}` by default — sound ONLY for a trusted local connection — so exposing
 * the socket beyond loopback without an auth membrane would silently grant every remote the
 * `user` tier (a §4.3 rule 2/3 violation, the anti-jailbreak escape). The real remote
 * membrane (foreign→'app'+identity, unauthenticated→reject) is deferred to D4 §7-4; until
 * it ships, this guard makes the unsafe config unreachable rather than silent.
 */
export function startWsTransport(
  host: SessionHost,
  opts: WsTransportOptions,
): Promise<WsTransport> {
  const bindHost = opts.host ?? '127.0.0.1';

  // The fail-closed guard — thrown BEFORE the Promise/bind so a misconfig surfaces at the
  // call site, not as an async listen error.
  if (!isLoopbackHost(bindHost) && opts.authenticate === undefined) {
    throw new Error(
      `Refusing to bind the SessionProtocol WS server to a non-loopback host ('${bindHost}') ` +
        `without an auth membrane: the host stamps invoker:'user' by default, so a remote ` +
        `connection would be silently granted the 'user' tier (D2 §4.3 rules 2/3). Provide ` +
        `an \`authenticate\` hook (foreign → non-user, unauthenticated → reject) before ` +
        `exposing this non-locally — the remote auth membrane is deferred to D4 §7-4. ` +
        `For local use, bind 127.0.0.1 (the default).`,
    );
  }

  return new Promise((resolve, reject) => {
    // Own an explicit HTTP server so the WS upgrade AND the `GET /health` probe can share one
    // port (D6 §8 seam 3). `ws` would otherwise create its own bare server; we pass ours so a
    // plain HTTP request can be answered (health) while upgrades still reach the WS server.
    const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handleHttp(req, res, host, opts.health, opts.controlToken, opts.http_handler, opts.execution_query);
    });
    const wss = new WebSocketServer({ server: httpServer });

    httpServer.on('error', reject);
    wss.on('error', reject);

    wss.on('connection', (socket: WebSocket, req: { socket?: { remoteAddress?: string } }) => {
      // This socket's outbound sink: serialize + send (only while OPEN). One subscription
      // per socket so it receives the broadcast stream; the same sink answers requests.
      const sink: OutboundSink = (frame: OutboundFrame) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(serialize(frame));
        }
      };

      // Resolve THIS connection's invoker at the membrane (D2 §4.3), never from the wire.
      // With an auth hook: its return is the stamp; `null` rejects the connection. Without
      // one (loopback-only, guarded above): the trusted-local default `{invoker:'user'}`.
      const info: ConnectionInfo = { remote_address: req?.socket?.remoteAddress ?? '' };
      const invoker = opts.authenticate
        ? opts.authenticate(info)
        : ({ invoker: 'user' } as InvokerContext);
      if (invoker === null) {
        // Unauthenticated → reject (§4.3 rule 3). Close without dispatching any frame.
        socket.close(1008, 'unauthenticated');
        return;
      }

      const unsubscribe = host.subscribe(sink);

      socket.on('message', (raw: unknown) => {
        const text = typeof raw === 'string' ? raw : String(raw);
        const frame = parseInbound(text);
        if (frame.kind === 'error') {
          sink(frame);
          return;
        }
        // Dispatch through the host with the CONNECTION's authenticated invoker (never a
        // wire-supplied one). A handler error becomes a benign error frame rather than
        // crashing the socket loop.
        void host.handle(frame, sink, invoker).catch((err: unknown) => {
          sink(benignError(err instanceof Error ? err.message : String(err)));
        });
      });

      socket.on('close', () => unsubscribe());
      socket.on('error', () => unsubscribe());
    });

    httpServer.on('listening', () => {
      const address = httpServer.address();
      const port = typeof address === 'object' && address !== null ? address.port : opts.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((res) => {
            for (const client of wss.clients) client.terminate();
            // Close the WS server first (detaches its upgrade handler), then the HTTP server.
            wss.close(() => httpServer.close(() => res()));
          }),
      });
    });

    httpServer.listen(opts.port, bindHost);
  });
}

/**
 * handleHttp — answer a plain (non-upgrade) HTTP request. The only route is the liveness
 * probe `GET /health` (D6 §8 seam 3): a supervisor polls it for `{state, wake_seq, turn_index}`
 * as JSON. Everything else gets 404. When no `health` callback is wired the route is absent
 * (404 too), preserving the prior WS-only posture. A throwing probe degrades to 500 rather
 * than crashing the server loop. No auth: the probe is read-only liveness, no tree content.
 */
async function handleHttp(
  req: IncomingMessage,
  res: ServerResponse,
  host: SessionHost,
  health: (() => HealthSnapshot) | undefined,
  controlToken: string | undefined,
  httpHandler: HttpRouteHandler | undefined,
  executionQuery: ExecutionQueryService | undefined,
): Promise<void> {
  if (httpHandler !== undefined && await httpHandler(req, res)) return;
  // Strip any query string; we only match the path.
  const path = (req.url ?? '').split('?')[0] ?? '';
  if (executionQuery !== undefined && req.method === 'GET') {
    const surface = executionSurfaceForPath(path);
    if (surface !== undefined) {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const request_id = requestId(req.headers['x-request-id']);
      const result = await executionQuery.query({
        token: typeof req.headers['x-block-agent-query'] === 'string' ? req.headers['x-block-agent-query'] : undefined,
        instance_id: url.searchParams.get('instance_id') ?? '', organization_id: url.searchParams.get('organization_id') ?? '',
        surface, ...(url.searchParams.has('objective_id') ? { objective_id: url.searchParams.get('objective_id') ?? '' } : {}),
        ...(url.searchParams.has('run_id') ? { run_id: url.searchParams.get('run_id') ?? '' } : {}),
        ...(url.searchParams.has('turn_id') ? { turn_id: url.searchParams.get('turn_id') ?? '' } : {}),
        ...(url.searchParams.has('call_id') ? { call_id: url.searchParams.get('call_id') ?? '' } : {}),
        ...(url.searchParams.has('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
        ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor') ?? '' } : {}),
      });
      res.writeHead(result.status, { 'content-type': 'application/json', 'x-request-id': request_id });
      res.end(JSON.stringify({ request_id, ...result.body }));
      return;
    }
  }
  if (health !== undefined && req.method === 'GET' && path === '/health') {
    try {
      const body = JSON.stringify(health());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    } catch {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"health probe failed"}');
    }
    return;
  }
  if (req.method === 'POST' && path === '/control/wake') {
    if (controlToken === undefined || !safeSecret(req.headers['x-block-agent-control'], controlToken)) {
      res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return;
    }
    try {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      const source = requiredControlString(body['source'], 'source'); const reason = optionalControlString(body['reason'], 'reason'); const ref = optionalControlString(body['ref'], 'ref'); const refreshCommands = refreshCommandList(body['refresh_commands']);
      await host.dispatchExternalWake({ kind: 'app_event', source, ...(reason === undefined ? {} : { reason }), ...(ref === undefined ? {} : { ref }) }, refreshCommands);
      res.writeHead(202, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"invalid wake event"}'); return;
    }
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"error":"not found"}');
}

function safeSecret(value: string | string[] | undefined, expected: string): boolean { if (typeof value !== 'string') return false; const a = Buffer.from(value); const b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a, b); }
function requiredControlString(value: unknown, name: string): string { if (typeof value !== 'string' || value.trim() === '' || value.length > 256) throw new Error(`${name} invalid`); return value.trim(); }
function optionalControlString(value: unknown, name: string): string | undefined { return value === undefined ? undefined : requiredControlString(value, name); }
function refreshCommandList(value: unknown): string[] { if (value === undefined) return []; if (!Array.isArray(value) || value.length > 8 || !value.every((item) => typeof item === 'string' && /^[a-z][a-z0-9_]*\.refresh$/.test(item))) throw new Error('refresh_commands invalid'); return [...new Set(value)]; }
async function readBody(req: IncomingMessage): Promise<string> { const chunks: Buffer[] = []; let size = 0; for await (const chunk of req) { const buffer = Buffer.from(chunk); size += buffer.length; if (size > 16 * 1024) throw new Error('body too large'); chunks.push(buffer); } return Buffer.concat(chunks).toString('utf8'); }
function executionSurfaceForPath(path: string): ExecutionQuerySurface | undefined { return ({ '/execution/v1/objectives': 'objective', '/execution/v1/runs': 'run', '/execution/v1/turns': 'turn', '/execution/v1/commands': 'command', '/execution/v1/contexts': 'context' } as const)[path]; }
function requestId(value: string | string[] | undefined): string { return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : randomUUID(); }
