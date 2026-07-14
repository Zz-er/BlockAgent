import type {
  ExecutionState,
  KernelCallRecordV1,
  KernelTurnContextRecordV1,
  KernelTurnRecordV1,
  ObjectiveRecord,
  RunRecord,
} from './model.js';
import { immutableClone } from './model.js';

/** The only execution-kernel contract Server may consume. It has no mutation or replay API. */
export interface ExecutionQueryPort {
  readonly instance_id: string;
  readonly organization_id: string;
  snapshot(): Promise<ExecutionQuerySnapshot>;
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
}

function byId<K extends string>(key: K) {
  return <T extends Record<K, string>>(left: T, right: T): number => left[key].localeCompare(right[key]);
}
