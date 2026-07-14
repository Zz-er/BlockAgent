import { createHmac, timingSafeEqual } from 'node:crypto';

import type {
  ExecutionQueryPort,
  ExecutionQuerySnapshot,
} from '@block-agent/execution/execution_query_port.js';

export type ExecutionQuerySurface = 'objective' | 'run' | 'turn' | 'command' | 'context';

export interface ExecutionQueryRequest {
  readonly token: string | undefined;
  readonly instance_id: string;
  readonly organization_id: string;
  readonly surface: ExecutionQuerySurface;
  readonly objective_id?: string;
  readonly run_id?: string;
  readonly turn_id?: string;
  readonly call_id?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ExecutionQueryResponse {
  readonly status: 200 | 400 | 401 | 403 | 404 | 503;
  readonly body: {
    readonly error?: 'bad_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'unavailable';
    readonly snapshot_cursor?: number;
    readonly items?: readonly unknown[];
    readonly next_cursor?: string;
  };
}

export interface ExecutionQueryServiceOptions {
  readonly token: string;
  /** Independent, server-held signing key. It must never equal the transport token. */
  readonly cursor_secret: string;
  readonly max_page_size?: number;
  readonly timeout_ms?: number;
  readonly max_snapshots?: number;
}

interface CursorPayload {
  readonly v: 2;
  readonly instance_id: string;
  readonly organization_id: string;
  readonly surface: ExecutionQuerySurface;
  readonly objective_id?: string;
  readonly run_id?: string;
  readonly turn_id?: string;
  readonly call_id?: string;
  readonly snapshot_cursor: number;
  readonly after_id?: string;
}

/** Strictly read-only, scope-bound diagnostic application service. */
export class ExecutionQueryService {
  private readonly max_page_size: number;
  private readonly cursor_secret: Buffer;
  private readonly timeout_ms: number;
  private readonly max_snapshots: number;
  private readonly snapshots = new Map<number, ExecutionQuerySnapshot>();

  constructor(private readonly port: ExecutionQueryPort, private readonly options: ExecutionQueryServiceOptions) {
    if (options.token.length < 1) throw new Error('execution query token is required');
    if (options.cursor_secret.length < 32 || sameSecret(options.cursor_secret, options.token)) {
      throw new Error('execution query cursor_secret must be independent and at least 32 bytes');
    }
    this.max_page_size = options.max_page_size ?? 50;
    if (!Number.isSafeInteger(this.max_page_size) || this.max_page_size < 1 || this.max_page_size > 100) throw new Error('execution query max_page_size must be between 1 and 100');
    this.timeout_ms = options.timeout_ms ?? 1_000;
    if (!Number.isSafeInteger(this.timeout_ms) || this.timeout_ms < 1 || this.timeout_ms > 30_000) throw new Error('execution query timeout_ms is invalid');
    this.max_snapshots = options.max_snapshots ?? 32;
    if (!Number.isSafeInteger(this.max_snapshots) || this.max_snapshots < 1 || this.max_snapshots > 128) throw new Error('execution query max_snapshots is invalid');
    this.cursor_secret = Buffer.from(options.cursor_secret, 'utf8');
  }

  async query(request: ExecutionQueryRequest): Promise<ExecutionQueryResponse> {
    if (!sameSecret(request.token, this.options.token)) return error(401, 'unauthorized');
    if (request.instance_id !== this.port.instance_id || request.organization_id !== this.port.organization_id) return error(403, 'forbidden');
    if (!validRequest(request)) return error(400, 'bad_request');
    const limit = Math.min(request.limit ?? this.max_page_size, this.max_page_size);
    if (!Number.isSafeInteger(limit) || limit < 1) return error(400, 'bad_request');

    const cursor = request.cursor === undefined ? undefined : this.decodeCursor(request.cursor);
    if (request.cursor !== undefined && cursor === null) return error(400, 'bad_request');
    if (cursor !== undefined && cursor !== null && !sameQuery(cursor, request)) return error(400, 'bad_request');
    const activeCursor = cursor ?? undefined;

    let snapshot: ExecutionQuerySnapshot | undefined;
    if (activeCursor !== undefined) snapshot = this.snapshots.get(activeCursor.snapshot_cursor);
    if (snapshot === undefined && activeCursor !== undefined) return error(400, 'bad_request');
    if (snapshot === undefined) {
      try {
        snapshot = await this.withTimeout((signal) => this.port.snapshot({ signal }));
      } catch { return error(503, 'unavailable'); }
      if (snapshot.instance_id !== this.port.instance_id || snapshot.organization_id !== this.port.organization_id) return error(503, 'unavailable');
      this.remember(snapshot);
    }

    const rows = rowsFor(snapshot, request);
    if (rows === null) return error(404, 'not_found');
    const after = activeCursor?.after_id;
    const start = after === undefined ? 0 : rows.findIndex((row) => row.id === after) + 1;
    if (after !== undefined && start === 0) return error(400, 'bad_request');
    const page = rows.slice(start, start + limit);
    try {
      const items = await Promise.all(page.map((row) => this.project(row, snapshot!)));
      const last = page.at(-1);
      const next_cursor = start + page.length < rows.length && last !== undefined
        ? this.encodeCursor(cursorFor(request, snapshot.cursor, last.id))
        : undefined;
      return { status: 200, body: { snapshot_cursor: snapshot.cursor, items, ...(next_cursor === undefined ? {} : { next_cursor }) } };
    } catch { return error(503, 'unavailable'); }
  }

  private remember(snapshot: ExecutionQuerySnapshot): void {
    this.snapshots.delete(snapshot.cursor);
    this.snapshots.set(snapshot.cursor, structuredClone(snapshot));
    while (this.snapshots.size > this.max_snapshots) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  private async project(row: QueryRow, snapshot: ExecutionQuerySnapshot): Promise<unknown> {
    switch (row.surface) {
      case 'objective': {
        const value = row.value as typeof snapshot.objectives[number];
        const evidence_count = snapshot.completion_evidence.filter((item) => item.objective_id === value.objective_id).length;
        return { objective_id: value.objective_id, state: value.state, admitted_source_revision: value.admitted_source_revision, completion: { version: value.completion.version, mode: value.completion.mode, requirement_count: value.completion.requirements.length, evidence_count } };
      }
      case 'run': {
        const value = row.value as typeof snapshot.runs[number];
        const evidence_count = snapshot.completion_evidence.filter((item) => item.run_id === value.run_id).length;
        const delivery = snapshot.deliveries.find((item) => item.run_id === value.run_id);
        const reconciliation_count = snapshot.reconciliations.filter((item) => item.run_id === value.run_id).length;
        return { run_id: value.run_id, objective_id: value.objective_id, state: value.state, authorization_epoch: value.authorization_epoch, turn_count: value.turn_count, command_count: value.command_count, deadline_at: value.deadline_at, evidence_count, ...(delivery === undefined ? {} : { delivery_state: delivery.state }), reconciliation_count };
      }
      case 'turn': {
        const value = row.value as typeof snapshot.turns[number];
        return { turn_id: value.turn_id, objective_id: value.objective_id, run_id: value.run_id, turn_index: value.turn_index, state: value.state, journal_seq: value.journal_seq };
      }
      case 'command': {
        const value = row.value as typeof snapshot.commands[number];
        return { call_id: value.call_id, objective_id: value.objective_id, run_id: value.run_id, turn_id: value.turn_id, ordinal: value.ordinal, name: value.call.name, state: value.state, attempt: value.attempt, journal_seq: value.journal_seq, receipt_committed: snapshot.command_receipts.some((item) => item.call_id === value.call_id), observation_committed: snapshot.observation_receipts.some((item) => item.call_id === value.call_id) };
      }
      case 'context': {
        const value = row.value as typeof snapshot.contexts[number];
        if (this.port.read_context === undefined) throw new Error('context reader is unavailable');
        const model_context = await this.withTimeout((signal) => this.port.read_context!(value, { signal }));
        return { turn_id: value.turn_id, objective_id: value.objective_id, run_id: value.run_id, content_sha256: value.content_sha256, content_bytes: value.content_bytes, projection_sha256: value.projection_sha256, storage: value.storage, journal_seq: value.journal_seq, model_context };
      }
    }
  }

  private async withTimeout<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(controller.signal),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('execution query unavailable')); }, this.timeout_ms); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private encodeCursor(payload: CursorPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${encoded}.${this.sign(encoded)}`;
  }
  private decodeCursor(cursor: string): CursorPayload | null {
    const match = /^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(cursor);
    if (match === null || !sameSecret(match[2], this.sign(match[1]!))) return null;
    try {
      const value = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as CursorPayload;
      return value.v === 2 && validRequest(value) && Number.isSafeInteger(value.snapshot_cursor) && value.snapshot_cursor >= 0 && validIdentifier(value.after_id) ? value : null;
    } catch { return null; }
  }
  private sign(value: string): string { return createHmac('sha256', this.cursor_secret).update(value).digest('hex'); }
}

type QueryRow = { readonly id: string; readonly surface: ExecutionQuerySurface; readonly value: unknown };

function rowsFor(snapshot: ExecutionQuerySnapshot, request: ExecutionQueryRequest): QueryRow[] | null {
  const objective = request.objective_id === undefined ? undefined : snapshot.objectives.find((value) => value.objective_id === request.objective_id);
  if (request.objective_id !== undefined && objective === undefined) return null;
  const run = request.run_id === undefined ? undefined : snapshot.runs.find((value) => value.run_id === request.run_id);
  if (request.run_id !== undefined && (run === undefined || (objective !== undefined && run.objective_id !== objective.objective_id))) return null;
  const turn = request.turn_id === undefined ? undefined : snapshot.turns.find((value) => value.turn_id === request.turn_id);
  if (request.turn_id !== undefined && (turn === undefined || (run !== undefined && turn.run_id !== run.run_id) || (objective !== undefined && turn.objective_id !== objective.objective_id))) return null;
  const call = request.call_id === undefined ? undefined : snapshot.commands.find((value) => value.call_id === request.call_id);
  if (request.call_id !== undefined && (call === undefined || (turn !== undefined && call.turn_id !== turn.turn_id) || (run !== undefined && call.run_id !== run.run_id) || (objective !== undefined && call.objective_id !== objective.objective_id))) return null;
  if (request.surface === 'context' && request.turn_id === undefined) return null;
  const matches = <T extends { objective_id: string; run_id?: string; turn_id?: string; call_id?: string }>(value: T): boolean =>
    (objective === undefined || value.objective_id === objective.objective_id)
    && (run === undefined || value.run_id === run.run_id)
    && (turn === undefined || value.turn_id === turn.turn_id)
    && (call === undefined || value.call_id === call.call_id);
  const toRows = <T extends { objective_id: string; run_id?: string; turn_id?: string; call_id?: string }>(surface: ExecutionQuerySurface, values: readonly T[], id: keyof T): QueryRow[] => values.filter(matches).map((value) => ({ surface, value, id: String(value[id]) })).sort((a, b) => a.id.localeCompare(b.id));
  switch (request.surface) {
    case 'objective': return toRows('objective', snapshot.objectives, 'objective_id');
    case 'run': return toRows('run', snapshot.runs, 'run_id');
    case 'turn': return toRows('turn', snapshot.turns, 'turn_id');
    case 'command': return toRows('command', snapshot.commands, 'call_id');
    case 'context': return toRows('context', snapshot.contexts, 'turn_id');
  }
}

function cursorFor(request: ExecutionQueryRequest, snapshot_cursor: number, after_id: string): CursorPayload {
  return { v: 2, instance_id: request.instance_id, organization_id: request.organization_id, surface: request.surface, ...(request.objective_id === undefined ? {} : { objective_id: request.objective_id }), ...(request.run_id === undefined ? {} : { run_id: request.run_id }), ...(request.turn_id === undefined ? {} : { turn_id: request.turn_id }), ...(request.call_id === undefined ? {} : { call_id: request.call_id }), snapshot_cursor, after_id };
}
function validRequest(value: Pick<ExecutionQueryRequest, 'instance_id' | 'organization_id' | 'surface' | 'objective_id' | 'run_id' | 'turn_id' | 'call_id'>): boolean { return isSurface(value.surface) && validIdentifier(value.instance_id) && validIdentifier(value.organization_id) && validIdentifier(value.objective_id) && validIdentifier(value.run_id) && validIdentifier(value.turn_id) && validIdentifier(value.call_id); }
function validIdentifier(value: string | undefined): boolean { return value === undefined || /^[A-Za-z0-9_.:-]{1,256}$/.test(value); }
function isSurface(value: unknown): value is ExecutionQuerySurface { return value === 'objective' || value === 'run' || value === 'turn' || value === 'command' || value === 'context'; }
function sameSecret(actual: string | undefined, expected: string): boolean { if (actual === undefined) return false; const left = Buffer.from(actual); const right = Buffer.from(expected); return left.length === right.length && timingSafeEqual(left, right); }
function sameQuery(cursor: CursorPayload, request: ExecutionQueryRequest): boolean { return cursor.instance_id === request.instance_id && cursor.organization_id === request.organization_id && cursor.surface === request.surface && cursor.objective_id === request.objective_id && cursor.run_id === request.run_id && cursor.turn_id === request.turn_id && cursor.call_id === request.call_id; }
function error(status: 400 | 401 | 403 | 404 | 503, code: NonNullable<ExecutionQueryResponse['body']['error']>): ExecutionQueryResponse { return { status, body: { error: code } }; }
