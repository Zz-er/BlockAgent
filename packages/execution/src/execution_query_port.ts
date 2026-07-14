import type {
  ExecutionState,
  KernelCallRecordV1,
  KernelTurnContextRecordV1,
  KernelTurnRecordV1,
  ObjectiveRecord,
  RunRecord,
} from './model.js';
import { immutableClone } from './model.js';
import type { ContextBlobStore } from './blob_store.js';

/** The only execution-kernel contract Server may consume. It has no mutation or replay API. */
export interface ExecutionQueryPort {
  readonly instance_id: string;
  readonly organization_id: string;
  snapshot(options?: { readonly signal?: AbortSignal }): Promise<ExecutionQuerySnapshot>;
  /** Reads only a context selected from a durable context record, never an arbitrary blob ref. */
  read_context?(
    context: KernelTurnContextRecordV1,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ExecutionContextProjection>;
}

export interface ExecutionContextProjection {
  readonly version: 1;
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly segments: readonly {
    readonly tier: string;
    readonly rendered_bytes: number;
    readonly cache_boundary: boolean;
  }[];
}

export interface ExecutionQuerySnapshot {
  readonly instance_id: string;
  readonly organization_id: string;
  readonly cursor: number;
  readonly objectives: readonly ObjectiveRecord[];
  readonly runs: readonly RunRecord[];
  readonly turns: readonly KernelTurnRecordV1[];
  readonly commands: readonly KernelCallRecordV1[];
  readonly contexts: readonly KernelTurnContextRecordV1[];
}

/** Captures a cloned read model from a journal state getter without exposing journal methods. */
export class JournalExecutionQueryPort implements ExecutionQueryPort {
  constructor(
    readonly instance_id: string,
    readonly organization_id: string,
    private readonly read_state: () => ExecutionState,
    private readonly context_blobs?: ContextBlobStore,
  ) {}

  async snapshot(): Promise<ExecutionQuerySnapshot> {
    const state = immutableClone(this.read_state());
    return immutableClone({
      instance_id: this.instance_id,
      organization_id: this.organization_id,
      cursor: state.seq,
      objectives: Object.values(state.objectives).sort(byId('objective_id')),
      runs: Object.values(state.runs).sort(byId('run_id')),
      turns: Object.values(state.kernel_turns_by_turn_id).sort(byId('turn_id')),
      commands: Object.values(state.kernel_calls_by_call_id).sort(byId('call_id')),
      contexts: Object.values(state.kernel_context_by_turn_id).sort(byId('turn_id')),
    });
  }

  async read_context(context: KernelTurnContextRecordV1): Promise<ExecutionContextProjection> {
    if (this.context_blobs === undefined) throw new Error('context blob storage is unavailable');
    const known = this.read_state().kernel_context_by_turn_id[context.turn_id];
    if (known === undefined || known.content_sha256 !== context.content_sha256
        || known.content_bytes !== context.content_bytes || known.run_id !== context.run_id
        || known.objective_id !== context.objective_id) {
      throw new Error('context record is no longer available');
    }
    const bytes = await this.context_blobs.get({ sha256: context.content_sha256, length: context.content_bytes });
    let parsed: unknown;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('context blob is corrupt'); }
    if (!Array.isArray(parsed)) throw new Error('context blob has an invalid prompt shape');
    const segments = parsed.map((value) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('context blob has an invalid segment');
      const record = value as Record<string, unknown>;
      if (Object.keys(record).length !== 3 || typeof record.tier !== 'string'
          || typeof record.rendered !== 'string' || typeof record.cache_boundary !== 'boolean') {
        throw new Error('context blob has an invalid segment');
      }
      return Object.freeze({ tier: record.tier, rendered_bytes: Buffer.byteLength(record.rendered, 'utf8'), cache_boundary: record.cache_boundary });
    });
    return Object.freeze({ version: 1, content_sha256: context.content_sha256, content_bytes: context.content_bytes, segments });
  }
}

function byId<K extends string>(key: K) {
  return <T extends Record<K, string>>(left: T, right: T): number => left[key].localeCompare(right[key]);
}
