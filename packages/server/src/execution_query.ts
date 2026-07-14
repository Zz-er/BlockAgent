import { createHmac, timingSafeEqual } from 'node:crypto';

import type { ExecutionQueryPort, ExecutionQuerySnapshot } from '@block-agent/execution/execution_query_port.js';

export type ExecutionQuerySurface = 'objective' | 'run' | 'turn' | 'command' | 'context';

export interface ExecutionQueryRequest {
  readonly token: string | undefined;
  readonly instance_id: string;
  readonly organization_id: string;
  readonly surface: ExecutionQuerySurface;
  readonly objective_id?: string;
  readonly run_id?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ExecutionQueryResponse {
  readonly status: 200 | 400 | 401 | 403 | 404 | 500;
  readonly body: {
    readonly error?: 'bad_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'unavailable';
    readonly snapshot_cursor?: number;
    readonly items?: readonly unknown[];
    readonly next_cursor?: string;
  };
}

export interface ExecutionQueryServiceOptions {
  readonly token: string;
  readonly max_page_size?: number;
  readonly cursor_secret?: string;
}

interface CursorPayload {
  readonly v: 1;
  readonly instance_id: string;
  readonly organization_id: string;
  readonly surface: ExecutionQuerySurface;
  readonly objective_id?: string;
  readonly run_id?: string;
  readonly snapshot_cursor: number;
  readonly offset: number;
}

/**
 * Authenticated, pagination-bounded application service for diagnostic snapshots. It only
 * sees the narrow port above and deliberately never returns raw targets, blobs, commands,
 * provider payloads, response bodies, filesystem paths, or secret-bearing values.
 */
export class ExecutionQueryService {
  private readonly max_page_size: number;
  private readonly cursor_secret: Buffer;

  constructor(private readonly port: ExecutionQueryPort, options: ExecutionQueryServiceOptions) {
    if (options.token.length < 1) throw new Error('execution query token is required');
    this.max_page_size = options.max_page_size ?? 50;
    if (!Number.isSafeInteger(this.max_page_size) || this.max_page_size < 1 || this.max_page_size > 100) {
      throw new Error('execution query max_page_size must be between 1 and 100');
    }
    this.cursor_secret = Buffer.from(options.cursor_secret ?? options.token);
    this.token = options.token;
  }

  private readonly token: string;

  async query(request: ExecutionQueryRequest): Promise<ExecutionQueryResponse> {
    if (!sameSecret(request.token, this.token)) return error(401, 'unauthorized');
    if (request.instance_id !== this.port.instance_id || request.organization_id !== this.port.organization_id) {
      return error(403, 'forbidden');
    }
    if (!isSurface(request.surface) || !validIdentifier(request.objective_id) || !validIdentifier(request.run_id)) {
      return error(400, 'bad_request');
    }
    const limit = Math.min(request.limit ?? this.max_page_size, this.max_page_size);
    if (!Number.isSafeInteger(limit) || limit < 1) return error(400, 'bad_request');

    let snapshot: ExecutionQuerySnapshot;
    try {
      snapshot = await this.port.snapshot();
    } catch {
      return error(500, 'unavailable');
    }
    const cursor = request.cursor === undefined ? undefined : this.decodeCursor(request.cursor);
    if (request.cursor !== undefined && cursor === null) return error(400, 'bad_request');
    if (cursor !== undefined && cursor !== null && !sameQuery(cursor, request, snapshot.cursor)) return error(400, 'bad_request');

    const rows = rowsFor(snapshot, request);
    if (rows === null) return error(404, 'not_found');
    const offset = cursor?.offset ?? 0;
    if (offset > rows.length) return error(400, 'bad_request');
    const page = rows.slice(offset, offset + limit).map((row) => redact(row));
    const nextOffset = offset + page.length;
    const next_cursor = nextOffset < rows.length
      ? this.encodeCursor({ v: 1, instance_id: request.instance_id, organization_id: request.organization_id,
        surface: request.surface, ...(request.objective_id === undefined ? {} : { objective_id: request.objective_id }),
        ...(request.run_id === undefined ? {} : { run_id: request.run_id }), snapshot_cursor: snapshot.cursor, offset: nextOffset })
      : undefined;
    return { status: 200, body: { snapshot_cursor: snapshot.cursor, items: page, ...(next_cursor === undefined ? {} : { next_cursor }) } };
  }

  private encodeCursor(payload: CursorPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${encoded}.${this.sign(encoded)}`;
  }

  private decodeCursor(cursor: string): CursorPayload | null {
    const match = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(cursor);
    if (match === null) return null;
    const encoded = match[1]!;
    const signature = match[2]!;
    if (!sameSecret(signature, this.sign(encoded))) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CursorPayload;
      return payload.v === 1 && isSurface(payload.surface) && validIdentifier(payload.instance_id)
        && validIdentifier(payload.organization_id) && Number.isSafeInteger(payload.snapshot_cursor)
        && Number.isSafeInteger(payload.offset) && payload.offset >= 0
        && validIdentifier(payload.objective_id) && validIdentifier(payload.run_id) ? payload : null;
    } catch { return null; }
  }

  private sign(value: string): string {
    return createHmac('sha256', this.cursor_secret).update(value).digest('hex');
  }
}

function rowsFor(snapshot: ExecutionQuerySnapshot, request: ExecutionQueryRequest): readonly unknown[] | null {
  if (request.objective_id !== undefined && !snapshot.objectives.some((row) => row.objective_id === request.objective_id)) return null;
  if (request.run_id !== undefined && !snapshot.runs.some((row) => row.run_id === request.run_id)) return null;
  switch (request.surface) {
    case 'objective': return request.objective_id === undefined ? snapshot.objectives : snapshot.objectives.filter((row) => row.objective_id === request.objective_id);
    case 'run': return snapshot.runs.filter((row) => request.objective_id === undefined || row.objective_id === request.objective_id);
    case 'turn': return snapshot.turns.filter((row) => request.run_id === undefined || row.run_id === request.run_id);
    case 'command': return snapshot.commands.filter((row) => request.run_id === undefined || row.run_id === request.run_id);
    case 'context': return snapshot.contexts.filter((row) => request.run_id === undefined || row.run_id === request.run_id);
  }
}

function redact(value: unknown, key = ''): unknown {
  if (mustRedact(key)) return '[redacted]';
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, nested]) => [name, redact(nested, name)]));
}

function mustRedact(key: string): boolean {
  return /(?:canonical_key|subject|target|delivery_binding|args|result|payload|response|body|path|file|secret|token|credential|authorization|api.?key|text)$/i.test(key);
}
function validIdentifier(value: string | undefined): boolean { return value === undefined || /^[A-Za-z0-9_.:-]{1,256}$/.test(value); }
function isSurface(value: unknown): value is ExecutionQuerySurface { return value === 'objective' || value === 'run' || value === 'turn' || value === 'command' || value === 'context'; }
function sameSecret(actual: string | undefined, expected: string): boolean { if (actual === undefined) return false; const left = Buffer.from(actual); const right = Buffer.from(expected); return left.length === right.length && timingSafeEqual(left, right); }
function sameQuery(cursor: CursorPayload, request: ExecutionQueryRequest, snapshotCursor: number): boolean { return cursor.instance_id === request.instance_id && cursor.organization_id === request.organization_id && cursor.surface === request.surface && cursor.objective_id === request.objective_id && cursor.run_id === request.run_id && cursor.snapshot_cursor === snapshotCursor; }
function error(status: 400 | 401 | 403 | 404 | 500, code: NonNullable<ExecutionQueryResponse['body']['error']>): ExecutionQueryResponse { return { status, body: { error: code } }; }
