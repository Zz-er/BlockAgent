import { createHash } from 'node:crypto';

import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationGrant,
  ExecutionDriver,
  ExecutionPort,
  ExecutionResult,
  GenerationContextCommitV1,
  InvocationEnvelopeV1,
  ProposedCall,
  DeliveryBindingResolver,
} from '@block-agent/core/runtime/execution_contract.js';

import { CompletionGate } from './completion.js';
import type {
  KernelEventDraftV1,
  KernelTerminalCommitV1,
} from './journal.js';
import { ExecutionJournal } from './journal.js';
import { JsonlExecutionJournal } from './jsonl_journal.js';
import type {
  KernelBlockerProjectionHandle,
  KernelCommandHandle,
  KernelControlHandle,
  KernelOutcomeHandle,
  KernelRecoveryHandle,
  KernelTerminalHandle,
  KernelTurnFinishHandle,
  KernelDeliveryHandle,
} from './kernel_authority.js';
import type {
  KernelCallRecordV1,
  KernelTurnRecordV1,
  RunRecord,
  StopReason,
  KernelDeliveryRecordV1,
} from './model.js';
import { immutableClone } from './model.js';
import { ProgressTracker } from './progress.js';
import type { DeliveryEvidenceAttestor } from './final_delivery.js';

type KernelJournal = ExecutionJournal | JsonlExecutionJournal;

export type KernelFaultPoint =
  | `before_journal_write:${string}`
  | `after_journal_sync:${string}`
  | 'after_authorization_before_sync'
  | 'before_command_send'
  | 'after_command_send'
  | 'before_external_commit'
  | 'after_external_commit'
  | 'after_delivery_evidence_sync'
  | 'after_delivery_gate'
  | 'after_completion_gate_before_terminal'
  | 'before_epoch_check'
  | 'after_epoch_check'
  | 'before_provider_generation'
  | 'after_provider_outcome_before_sync'
  | `after_timeout_deadline_sync:${KernelTimedOperation}`
  | 'after_receipt_sync'
  | 'after_observation_sync';

export type KernelTimedOperation = 'generate' | 'authorize' | 'execute' | 'reconcile' | 'delivery';

const operationTimeouts = new WeakSet<OperationTimeoutError>();

class OperationTimeoutError extends Error {
  readonly operation: KernelTimedOperation;

  constructor(operation: KernelTimedOperation) {
    super(`Kernel operation timed out: ${operation}`);
    this.name = 'OperationTimeoutError';
    this.operation = operation;
  }
}

function createOperationTimeout(operation: KernelTimedOperation): OperationTimeoutError {
  const error = new OperationTimeoutError(operation);
  operationTimeouts.add(error);
  return error;
}

export type KernelTimeoutRunner = <T>(
  operation: KernelTimedOperation,
  timeout_ms: number,
  task: () => Promise<T>,
  timeout_error: () => Error,
) => Promise<T>;

export interface ExecutionKernelOptions {
  readonly journal: KernelJournal;
  readonly outcome_handle: KernelOutcomeHandle;
  readonly command_handle: KernelCommandHandle;
  readonly control_handle: KernelControlHandle;
  readonly recovery_handle: KernelRecoveryHandle;
  readonly terminal_handle: KernelTerminalHandle;
  readonly turn_handle: KernelTurnFinishHandle;
  readonly blocker_handle: KernelBlockerProjectionHandle;
  readonly delivery_handle?: KernelDeliveryHandle;
  readonly delivery_resolver?: DeliveryBindingResolver;
  readonly delivery_evidence_attestor?: DeliveryEvidenceAttestor;
  readonly progress_tracker: ProgressTracker;
  readonly completion_gate: CompletionGate;
  readonly create_id: (kind?: string) => string;
  readonly now: () => string;
  readonly limits: {
    readonly max_turns: number;
    readonly max_commands: number;
    readonly deadline_ms: number;
  };
  readonly fault_hook?: (point: KernelFaultPoint) => void | Promise<void>;
  readonly run_with_timeout?: KernelTimeoutRunner;
}

export interface KernelReconcileRequestV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly request_id: string;
}

export interface KernelControlRequestV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly request_id: string;
  readonly reason: string;
}

export interface KernelApprovalResolutionRequestV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly request_id: string;
  readonly approval_id: string;
  readonly resolution: 'approved' | 'denied';
  readonly reason: string;
}

interface GenerationLease {
  readonly run_id: string;
  readonly turn_id: string;
  readonly authorization_epoch: number;
  active: boolean;
}

export class ExecutionKernel implements ExecutionDriver {
  readonly #journal: KernelJournal;
  readonly #outcome: KernelOutcomeHandle;
  readonly #command: KernelCommandHandle;
  readonly #control: KernelControlHandle;
  readonly #recovery: KernelRecoveryHandle;
  readonly #terminal: KernelTerminalHandle;
  readonly #turn: KernelTurnFinishHandle;
  readonly #blocker: KernelBlockerProjectionHandle;
  readonly #delivery: KernelDeliveryHandle | undefined;
  readonly #deliveryResolver: DeliveryBindingResolver | undefined;
  readonly #deliveryEvidence: DeliveryEvidenceAttestor | undefined;
  readonly #progress: ProgressTracker;
  readonly #gate: CompletionGate;
  readonly #createId: (kind?: string) => string;
  readonly #now: () => string;
  readonly #limits: ExecutionKernelOptions['limits'];
  readonly #faultHook: ExecutionKernelOptions['fault_hook'];
  readonly #runWithTimeout: KernelTimeoutRunner;
  #poisoned: unknown;
  #active = false;
  #authorityQueue: Promise<void> = Promise.resolve();
  readonly #generationLeases = new Map<string, GenerationLease>();

  constructor(options: ExecutionKernelOptions) {
    this.#journal = options.journal;
    this.#outcome = options.outcome_handle;
    this.#command = options.command_handle;
    this.#control = options.control_handle;
    this.#recovery = options.recovery_handle;
    this.#terminal = options.terminal_handle;
    this.#turn = options.turn_handle;
    this.#blocker = options.blocker_handle;
    this.#delivery = options.delivery_handle;
    this.#deliveryResolver = options.delivery_resolver;
    this.#deliveryEvidence = options.delivery_evidence_attestor;
    this.#progress = options.progress_tracker;
    this.#gate = options.completion_gate;
    this.#createId = options.create_id;
    this.#now = options.now;
    this.#limits = immutableClone(options.limits);
    this.#faultHook = options.fault_hook;
    this.#runWithTimeout = options.run_with_timeout ?? defaultTimeoutRunner;
    for (const [name, value] of Object.entries(this.#limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`limits.${name} must be a positive safe integer`);
    }
  }

  async execute_admission(admission_id: string, port: ExecutionPort): Promise<ExecutionResult> {
    this.#assertUsable();
    if (this.#active) throw new Error('ExecutionKernel already has an active driver');
    this.#active = true;
    try {
      const trigger = this.#journal.state.triggers[admission_id];
      if (trigger === undefined) throw new Error(`unknown execution admission ${admission_id}`);
      const objective = this.#journal.state.objectives[trigger.objective_id];
      if (objective === undefined) throw new Error('admission references unknown Objective');
      const objectiveTerminalDurable = this.#journal.events.some((event) =>
        event.payload.type === 'objective.terminal'
          && event.aggregate_id === objective.objective_id);
      if (['completed', 'failed', 'blocked', 'cancelled'].includes(objective.state)
          && objectiveTerminalDurable) {
        throw new Error('terminal Objective cannot execute an admission');
      }
      if (objective.terminal_run_id !== undefined) {
        const terminalRun = this.#journal.state.runs[objective.terminal_run_id];
        if (terminalRun === undefined) throw new Error('Objective terminal Run is missing');
        return this.#recoverObjectiveTerminal(terminalRun);
      }
      if (['completed', 'failed', 'blocked', 'cancelled'].includes(objective.state)) {
        throw new Error('terminal Objective cannot execute an admission');
      }
      let run = objective.active_run_id === undefined
        ? await this.#startRun(objective.objective_id, admission_id, trigger.delivery_binding_ref)
        : this.#journal.state.runs[objective.active_run_id]!;
      if (run.trigger_id !== admission_id && trigger.status === 'stale') {
        throw new Error('stale admission cannot wake an active Run');
      }
      const approvalPending = Object.values(this.#journal.state.kernel_approvals_by_id)
        .some((approval) => approval.run_id === run.run_id && approval.state === 'requested');
      if (run.trigger_id !== admission_id && run.state === 'paused' && !approvalPending) {
        await this.#serializeAuthority(() => this.#commitControlRequestNow({
          version: 1, run_id: run.run_id, request_id: `trigger-wake:${admission_id}`,
          reason: `accepted trigger ${admission_id} woke the active Run`,
        }, 'resume', false));
        run = this.#journal.state.runs[run.run_id]!;
      }
      await this.#applyAdmittedCancellation(run);

      for (;;) {
        run = this.#journal.state.runs[run.run_id]!;
        const durableDelivery = this.#journal.state.kernel_deliveries_by_run_id[run.run_id];
        if (durableDelivery !== undefined || run.state === 'awaiting_delivery') {
          const finalTurn = this.#journal.state.kernel_turns_by_turn_id[durableDelivery?.turn_id ?? ''];
          if (finalTurn?.outcome?.kind !== 'final_candidate') throw new Error('durable delivery final candidate is missing');
          return this.#driveDelivery(run, finalTurn.turn_id, finalTurn.outcome.text, port);
        }
        if (this.#deadlineReached(run) && run.termination_intent === undefined) {
          await this.#serializeAuthority(() => this.#commitDeadlineNow(run));
          run = this.#journal.state.runs[run.run_id]!;
        }
        if (run.termination_intent !== undefined && !this.#hasUnresolvedExternal(run.run_id)) {
          return this.#terminalResult(run, this.#terminationReason(run), run.turn_count);
        }
        if (run.state === 'uncertain') {
          return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
        }
        if (run.state === 'paused') {
          const approvalPending = Object.values(this.#journal.state.kernel_approvals_by_id)
            .some((approval) => approval.run_id === run.run_id && approval.state === 'requested');
          return {
            wake_seq: this.#journal.state.seq,
            stop_reason: approvalPending ? 'approval_required' : 'yielded',
            turns: run.turn_count,
          };
        }

        const activeTurn = this.#unfinishedTurn(run.run_id);
        if (activeTurn === undefined) {
          if (run.turn_count >= this.#limits.max_turns) {
            return this.#terminalResult(run, 'max_turns', run.turn_count);
          }
          if (this.#deadlineReached(run)) {
            await this.#serializeAuthority(() => this.#commitDeadlineNow(run));
            run = this.#journal.state.runs[run.run_id]!;
            return this.#terminalResult(run, 'deadline_exceeded', run.turn_count);
          }
          const turnId = `${run.run_id}:turn-${run.turn_count + 1}`;
          await this.#append(this.#outcome, 'outcome', {
            event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
            payload: { type: 'turn.started', turn: {
              version: 1, objective_id: run.objective_id, run_id: run.run_id,
              turn_id: turnId, turn_index: run.turn_count + 1, state: 'started',
            } },
          });
          continue;
        }
        const result = await this.#driveTurn(run, activeTurn, run.trigger_id, port);
        if (result !== undefined) return result;
      }
    } catch (error) {
      if (this.#poisoned !== undefined) throw this.#poisoned;
      throw error;
    } finally {
      this.#active = false;
    }
  }

  /** Finalize an active task run only after durable evidence satisfies its completion contract. */
  async complete_if_satisfied(run_id: string): Promise<ExecutionResult | undefined> {
    this.#assertUsable();
    if (this.#active) throw new Error('ExecutionKernel already has an active driver');
    let run = this.#journal.state.runs[run_id];
    if (run === undefined) throw new Error(`unknown execution run ${run_id}`);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) return this.#recoverObjectiveTerminal(run);
    const objective = this.#journal.state.objectives[run.objective_id];
    if (objective?.active_run_id !== run_id) throw new Error('completion run is not the active Objective run');
    this.#active = true;
    try {
      await this.#applyAdmittedCancellation(run);
      run = this.#journal.state.runs[run_id]!;
      if (this.#deadlineReached(run) && run.termination_intent === undefined) {
        await this.#serializeAuthority(() => this.#commitDeadlineNow(run!));
        run = this.#journal.state.runs[run_id]!;
      }
      if (run.termination_intent !== undefined) return this.#hasUnresolvedExternal(run.run_id) ? undefined : this.#terminalResult(run, this.#terminationReason(run), run.turn_count);
      const epoch = run.authorization_epoch;
      await this.#projectBlockers(run.objective_id, run.run_id);
      run = this.#journal.state.runs[run_id]!;
      if (this.#deadlineReached(run) && run.termination_intent === undefined) {
        await this.#serializeAuthority(() => this.#commitDeadlineNow(run!));
        run = this.#journal.state.runs[run_id]!;
      }
      if (run.termination_intent !== undefined) return this.#hasUnresolvedExternal(run.run_id) ? undefined : this.#terminalResult(run, this.#terminationReason(run), run.turn_count);
      if (run.authorization_epoch !== epoch || run.state !== 'running') return undefined;
      const completion = this.#gate.evaluate(run.objective_id);
      if (!completion.satisfied || completion.mode !== 'task') return undefined;
      await this.#fault('after_completion_gate_before_terminal');
      return this.#serializeAuthority(async () => {
        const current = this.#journal.state.runs[run_id]!;
        if (this.#deadlineReached(current) && current.termination_intent === undefined) {
          await this.#commitDeadlineNow(current);
        }
        const fenced = this.#journal.state.runs[run_id]!;
        if (fenced.termination_intent !== undefined) return this.#hasUnresolvedExternal(fenced.run_id) ? undefined : this.#terminalResultNow(fenced, this.#terminationReason(fenced), fenced.turn_count);
        if (fenced.authorization_epoch !== epoch || fenced.state !== 'running') return undefined;
        return this.#terminalResultNow(fenced, 'completed', fenced.turn_count);
      });
    } finally { this.#active = false; }
  }

  async #driveTurn(
    initialRun: RunRecord,
    initialTurn: KernelTurnRecordV1,
    admissionId: string,
    port: ExecutionPort,
  ): Promise<ExecutionResult | undefined> {
    let run = this.#journal.state.runs[initialRun.run_id]!;
    let turn = this.#journal.state.kernel_turns_by_turn_id[initialTurn.turn_id]!;
    let proposal = turn.outcome;
    if (turn.state === 'started') {
      const epochBeforeGeneration = run.authorization_epoch;
      const priorContext = this.#journal.state.kernel_context_by_turn_id[turn.turn_id];
      let contextCommitted = priorContext !== undefined;
      await this.#fault('before_provider_generation');
      const generationLease = await this.#serializeAuthority(async () =>
        this.#activateGenerationLease(run, turn.turn_id));
      try {
        proposal = await this.#timeOperation('generate', run, () => port.generate_turn({
          admission_id: admissionId, run_id: run.run_id, turn_id: turn.turn_id,
          commit_context: (context) => this.#serializeAuthority(async () => {
            const current = this.#validateGenerationLease(generationLease);
            if (priorContext !== undefined) {
              const expected = {
                version: priorContext.version, run_id: priorContext.run_id, turn_id: priorContext.turn_id,
                content_sha256: priorContext.content_sha256, content_bytes: priorContext.content_bytes,
                projection_sha256: priorContext.projection_sha256, storage: priorContext.storage,
              };
              if (JSON.stringify(context) !== JSON.stringify(expected)) {
                throw new Error('recovered generation context does not match durable context');
              }
              contextCommitted = true;
              return;
            }
            if (contextCommitted) throw new Error('generation context may be committed only once');
            await this.#commitContext(current, turn.turn_id, context);
            contextCommitted = true;
          }),
        }));
      } catch (error) {
        await this.#serializeAuthority(async () => this.#revokeGenerationLease(generationLease));
        if (!isOperationTimeout(error)) {
          const current = this.#journal.state.runs[run.run_id]!;
          if (this.#isTerminalRun(current)) {
            return { wake_seq: this.#journal.state.seq, stop_reason: current.stop_reason!, turns: current.turn_count };
          }
          if (current.state === 'paused') {
            return { wake_seq: this.#journal.state.seq, stop_reason: 'yielded', turns: current.turn_count };
          }
          throw error;
        }
        await this.#recordOperationTimeout(run, 'generate');
        return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'deadline_exceeded', run.turn_count);
      }
      this.#assertUsable();
      if (!contextCommitted) {
        await this.#serializeAuthority(async () => this.#revokeGenerationLease(generationLease));
        throw new Error('provider generation began without durable context commit');
      }
      await this.#fault('after_provider_outcome_before_sync');
      const outcomeCommitted = await this.#serializeAuthority(async () => {
        await this.#applyAdmittedCancellationNow(run.run_id);
        const current = this.#journal.state.runs[run.run_id];
        if (current === undefined || this.#isTerminalRun(current)) {
          this.#revokeGenerationLease(generationLease);
          return false;
        }
        await this.#append(this.#outcome, 'outcome', {
          event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: turn.turn_id,
          payload: { type: 'turn.outcome_committed', turn: {
            version: 1, objective_id: run.objective_id, run_id: run.run_id,
            turn_id: turn.turn_id, turn_index: turn.turn_index,
            state: 'outcome_committed', outcome: proposal!,
          } },
        });
        this.#revokeGenerationLease(generationLease);
        return true;
      });
      if (!outcomeCommitted) {
        run = this.#journal.state.runs[run.run_id]!;
        return { wake_seq: this.#journal.state.seq, stop_reason: run.stop_reason!, turns: run.turn_count };
      }
      await this.#fault('before_epoch_check');
      run = this.#journal.state.runs[run.run_id]!;
      await this.#fault('after_epoch_check');
      if (run.authorization_epoch !== epochBeforeGeneration || run.state !== 'running') {
        if (this.#deadlineReached(run) && run.termination_intent === undefined) {
          await this.#serializeAuthority(() => this.#commitDeadlineNow(run));
          run = this.#journal.state.runs[run.run_id]!;
        }
        await this.#skipOutcomeCalls(run, turn.turn_id, proposal.kind === 'calls' ? proposal.calls : [], port, 'authorization epoch changed');
        await this.#finishTurn(run, turn.turn_id);
        const control = this.#latestControl(run.run_id);
        if (control?.action === 'cancel') return this.#terminalResult(run, 'cancelled', run.turn_count);
        if (control?.action === 'revoke') return this.#terminalResult(run, 'authorization_revoked', run.turn_count);
        if (control?.action === 'deadline') return this.#terminalResult(run, 'deadline_exceeded', run.turn_count);
        return { wake_seq: this.#journal.state.seq, stop_reason: 'yielded', turns: run.turn_count };
      }
      turn = this.#journal.state.kernel_turns_by_turn_id[turn.turn_id]!;
    }
    if (proposal === undefined) throw new Error('durable outcome projection is missing');

    let stop: StopReason | undefined;
    if (proposal.kind === 'calls') stop = await this.#executeCalls(run, turn.turn_id, proposal.calls, port);
    else if (proposal.kind === 'send_failed') stop = 'provider_failed';

    if (stop === 'approval_required' || stop === 'command_uncertain') {
      return { wake_seq: this.#journal.state.seq, stop_reason: stop, turns: run.turn_count };
    }
    const progress = await this.#finishTurn(run, turn.turn_id);
    await this.#projectBlockers(run.objective_id, run.run_id);
    await this.#applyAdmittedCancellation(this.#journal.state.runs[run.run_id]!);
    run = this.#journal.state.runs[run.run_id]!;
    if (run.termination_intent !== undefined) {
      if (this.#hasUnresolvedExternal(run.run_id)) {
        return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
      }
      return this.#terminalResult(run, this.#terminationReason(run), run.turn_count);
    }
    const completion = this.#gate.evaluate(run.objective_id);
    if (completion.satisfied && completion.mode === 'task') {
      return this.#terminalResult(run, 'completed', run.turn_count);
    }
    if (stop === 'yielded') {
      return { wake_seq: this.#journal.state.seq, stop_reason: stop, turns: run.turn_count };
    }
    if (proposal.kind === 'final_candidate') {
      return this.#driveDelivery(run, turn.turn_id, proposal.text, port);
    }
    if (stop !== undefined) return this.#terminalResult(run, stop, run.turn_count);
    if (progress.stop_reason === 'no_progress') return this.#terminalResult(run, 'no_progress', run.turn_count);
    return undefined;
  }

  async #driveDelivery(run: RunRecord, turnId: string, text: string, port: ExecutionPort): Promise<ExecutionResult> {
    if (this.#delivery === undefined || this.#deliveryResolver === undefined
        || this.#deliveryEvidence === undefined || run.delivery_binding_ref === undefined) {
      return this.#terminalResult(run, 'delivery_failed', run.turn_count);
    }
    const handle = await this.#deliveryResolver.resolve(run.delivery_binding_ref);
    if (handle === null) return this.#terminalResult(run, 'delivery_failed', run.turn_count);
    const requestSha = handle.request_digest(text);
    if (!/^[a-f0-9]{64}$/.test(requestSha) || handle.binding_ref !== run.delivery_binding_ref) {
      return this.#terminalResult(run, 'delivery_failed', run.turn_count);
    }
    const deliveryId = `${turnId}:delivery`;
    const envelope: InvocationEnvelopeV1 = immutableClone({
      version: 1, objective_id: run.objective_id, run_id: run.run_id, turn_id: turnId,
      call_id: deliveryId, attempt: 1, idempotency_key: requestSha,
      deadline_at: run.deadline_at, fence_token: `${run.run_id}:${run.authorization_epoch}:${deliveryId}`,
    });
    let record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id];
    if (record === undefined) {
      const prepared = this.#deliveryRecord(run, turnId, deliveryId, requestSha, envelope, 'prepared');
      await this.#appendDelivery('delivery.prepared', prepared);
      record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
    } else if (record.request_sha256 !== requestSha || record.binding_ref !== run.delivery_binding_ref) {
      throw new Error('durable delivery payload or binding changed');
    }
    if (record.state === 'receipt_committed') return this.#completeDelivered(record);
    if (record.state === 'uncertain' && record.reason === 'timeout'
        && this.#journal.state.runs[run.run_id]?.termination_intent === undefined) {
      await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'delivery');
    }

    if (record.state === 'prepared') {
      if (this.#deadlineReached(this.#journal.state.runs[run.run_id]!)) {
        await this.#serializeAuthority(() => this.#commitDeadlineNow(this.#journal.state.runs[run.run_id]!));
        const expired = this.#journal.state.runs[run.run_id]!;
        return this.#terminalResult(expired, 'deadline_exceeded', expired.turn_count);
      }
      const policyCall = immutableClone({ id: deliveryId, name: 'im_proxy.reply_current_trigger', args: {} });
      const declaration = await port.describe_command(policyCall);
      let authorization;
      try {
        authorization = await this.#timeOperation('authorize', run,
          () => port.authorize_command(policyCall, envelope));
      } catch (error) {
        if (!isOperationTimeout(error)) throw error;
        await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'authorize');
        const expired = this.#journal.state.runs[run.run_id]!;
        return this.#terminalResult(expired, 'deadline_exceeded', expired.turn_count);
      }
      if (authorization.kind !== 'allowed') {
        return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'permission_denied', run.turn_count);
      }
      await this.#appendDelivery('delivery.authorized', {
        ...this.#withoutDeliveryAuthority(record, 'authorized'), declaration: immutableClone(declaration),
        grant_proof: this.#validateGrant(authorization.grant, policyCall, envelope),
      });
      record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
    }

    if (record.state === 'authorized') {
      await this.#fault('before_external_commit');
      let deliveryPromise: ReturnType<typeof handle.deliver> | undefined;
      const dispatched = await this.#serializeAuthority(async () => {
        const current = this.#journal.state.runs[run.run_id]!;
        if (current.authorization_epoch !== record!.authorization_epoch
            || current.termination_intent !== undefined || current.state !== 'awaiting_delivery'
            || this.#deadlineReached(current)) return false;
        await this.#appendDelivery('delivery.dispatched', this.#withoutDeliveryAuthority(record!, 'dispatched'));
        deliveryPromise = handle.deliver(text, envelope);
        return true;
      });
      if (!dispatched) {
        let current = this.#journal.state.runs[run.run_id]!;
        if (this.#deadlineReached(current) && current.termination_intent === undefined) {
          await this.#serializeAuthority(() => this.#commitDeadlineNow(this.#journal.state.runs[run.run_id]!));
          current = this.#journal.state.runs[run.run_id]!;
        }
        return this.#terminalResult(current, current.termination_intent === undefined
          ? 'authorization_revoked' : this.#terminationReason(current), current.turn_count);
      }
      let outcome;
      try {
        outcome = await this.#timeOperation('delivery', this.#journal.state.runs[run.run_id]!,
          () => deliveryPromise!);
      } catch (error) {
        if (isOperationTimeout(error)) {
          record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
          await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'delivery');
          await this.#appendDelivery('delivery.uncertain', {
            ...this.#withoutDeliveryAuthority(record, 'uncertain'), reason: 'timeout',
          });
          return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
        }
        outcome = { kind: 'uncertain' as const, code: 'network' as const };
      }
      await this.#fault('after_external_commit');
      record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
      if (outcome.kind === 'receipt') {
        if (!this.#validDeliveryEcho(outcome, record)) return this.#terminalResult(
          this.#journal.state.runs[run.run_id]!, 'delivery_failed', run.turn_count);
        await this.#appendDelivery('delivery.receipt_committed', {
          ...this.#withoutDeliveryAuthority(record, 'receipt_committed'), receipt: outcome.receipt,
        });
        return this.#completeDelivered(this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!);
      }
      if (outcome.kind === 'failed') return this.#terminalResult(
        this.#journal.state.runs[run.run_id]!, 'delivery_failed', run.turn_count);
      if (outcome.kind === 'pending') {
        return { wake_seq: this.#journal.state.seq, stop_reason: 'awaiting_delivery', turns: run.turn_count };
      }
      await this.#appendDelivery('delivery.uncertain', {
        ...this.#withoutDeliveryAuthority(record, 'uncertain'), reason: outcome.code,
      });
      return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
    }

    await this.#appendDelivery('delivery.reconcile_started',
      this.#withoutDeliveryAuthority(record, 'dispatched'));
    let outcome;
    try {
      outcome = await this.#timeOperation('delivery', this.#journal.state.runs[run.run_id]!,
        () => handle.reconcile(envelope));
    } catch (error) {
      if (isOperationTimeout(error)) {
        record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
        await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'delivery');
        await this.#appendDelivery('delivery.uncertain', {
          ...this.#withoutDeliveryAuthority(record, 'uncertain'), reason: 'timeout',
        });
        return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
      }
      outcome = { kind: 'unknown' as const, code: 'network' as const };
    }
    record = this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!;
    if (outcome.kind === 'receipt') {
      if (!this.#validDeliveryEcho(outcome, record)) return this.#terminalResult(
        this.#journal.state.runs[run.run_id]!, 'delivery_failed', run.turn_count);
      await this.#appendDelivery('delivery.receipt_committed', {
        ...this.#withoutDeliveryAuthority(record, 'receipt_committed'), receipt: outcome.receipt,
      });
      return this.#completeDelivered(this.#journal.state.kernel_deliveries_by_run_id[run.run_id]!);
    }
    if (outcome.kind === 'conflict') return this.#terminalResult(
      this.#journal.state.runs[run.run_id]!, 'delivery_failed', run.turn_count);
    if (outcome.kind === 'pending') {
      if (this.#journal.state.runs[run.run_id]?.termination_intent !== undefined) {
        return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
      }
      return { wake_seq: this.#journal.state.seq, stop_reason: 'awaiting_delivery', turns: run.turn_count };
    }
    await this.#appendDelivery('delivery.uncertain', {
      ...this.#withoutDeliveryAuthority(record, 'uncertain'),
      reason: outcome.code,
    });
    return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns: run.turn_count };
  }

  async #completeDelivered(record: KernelDeliveryRecordV1): Promise<ExecutionResult> {
    const current = this.#journal.state.runs[record.run_id]!;
    if (current.termination_intent !== undefined) {
      return this.#terminalResult(current, this.#terminationReason(current), current.turn_count);
    }
    await this.#deliveryEvidence!.attest(record);
    await this.#fault('after_delivery_evidence_sync');
    await this.#projectBlockers(record.objective_id, record.run_id);
    const decision = this.#gate.evaluate(record.objective_id);
    await this.#fault('after_delivery_gate');
    const run = this.#journal.state.runs[record.run_id]!;
    if (!decision.satisfied || decision.mode !== 'reply') {
      return this.#terminalResult(run, 'delivery_failed', run.turn_count);
    }
    return this.#terminalResult(run, 'completed', run.turn_count);
  }

  async reconcile(request: KernelReconcileRequestV1, port: ExecutionPort): Promise<void> {
    this.#assertUsable();
    assertExactRequest(request, ['version', 'run_id', 'request_id'], 'reconcile');
    if (request.version !== 1) throw new Error('reconcile.version must be 1');
    assertNonEmpty(request.run_id, 'reconcile.run_id');
    assertNonEmpty(request.request_id, 'reconcile.request_id');
    const existingControl = this.#journal.state.kernel_controls_by_request_id[request.request_id];
    const reconcileAlreadyCommitted = existingControl !== undefined;
    if (existingControl !== undefined) {
      if (existingControl.run_id !== request.run_id || existingControl.action !== 'reconcile') {
        throw new Error('request_id already identifies a different control operation');
      }
    }
    let run = this.#journal.state.runs[request.run_id];
    if (run === undefined) throw new Error(`unknown run ${request.run_id}`);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) return;
    await this.#applyAdmittedCancellation(run);
    run = this.#journal.state.runs[request.run_id]!;
    const delivery = this.#journal.state.kernel_deliveries_by_run_id[run.run_id];
    if (delivery !== undefined && delivery.state !== 'receipt_committed') {
      const turn = this.#journal.state.kernel_turns_by_turn_id[delivery.turn_id];
      if (turn?.outcome?.kind !== 'final_candidate') throw new Error('delivery recovery outcome is missing');
      await this.#driveDelivery(run, delivery.turn_id, turn.outcome.text, port);
      return;
    }
    if (this.#deadlineReached(run) && run.termination_intent === undefined) {
      await this.#serializeAuthority(() => this.#commitDeadlineNow(run!));
      run = this.#journal.state.runs[request.run_id]!;
    }
    const calls = Object.values(this.#journal.state.kernel_calls_by_call_id)
      .filter((call) => call.run_id === run.run_id)
      .sort((left, right) => left.journal_seq - right.journal_seq);
    for (const current of calls) {
      if (this.#journal.state.observation_receipts_by_call_id[current.call_id] !== undefined) continue;
      if (this.#journal.state.command_receipts_by_call_id[current.call_id] !== undefined) {
        await this.#commitObservation(port, current.call_id);
        continue;
      }
      if (current.state === 'skipped') continue;
      if (current.state === 'approval_required') {
        const approval = current.approval_id === undefined
          ? undefined : this.#journal.state.kernel_approvals_by_id[current.approval_id];
        if (approval?.state !== 'approved') continue;
        let authorization;
        try {
          authorization = await this.#timeOperation(
            'authorize', this.#journal.state.runs[run.run_id]!,
            () => port.authorize_command(current.call, current.envelope),
          );
        } catch (error) {
          if (!isOperationTimeout(error)) throw error;
          await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'authorize');
          continue;
        }
        if (authorization.kind !== 'allowed') throw new Error('approved command did not receive authorization');
        let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> = {
          ...this.#withoutAuthority(current), state: 'authorized',
          grant_proof: this.#validateGrant(authorization.grant, current.call, current.envelope),
        };
        await this.#appendCall('command.authorized', record, this.#command, 'command');
        let fenceStop = await this.#serializeAuthority(async () => {
          const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch);
          if (stop !== undefined) return stop;
          record = { ...record, state: 'dispatched' };
          await this.#appendCall('command.dispatched', record, this.#command, 'command');
          return undefined;
        });
        if (fenceStop !== undefined) continue;
        await this.#fault('before_command_send');
        let send: Promise<Awaited<ReturnType<ExecutionPort['execute_command']>>> | undefined;
        fenceStop = await this.#serializeAuthority(async () => {
          const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch);
          if (stop !== undefined) {
            const currentRun = this.#journal.state.runs[run.run_id]!;
            record = {
              ...record, state: 'skipped', authorization_epoch: currentRun.authorization_epoch,
              reason: 'approved command send fenced by control',
            };
            await this.#appendCall('command.skipped', record, this.#command, 'command');
            return stop;
          }
          send = this.#timeOperation(
            'execute', this.#journal.state.runs[run.run_id]!,
            () => port.execute_command(current.call, current.envelope, authorization.grant),
          );
          return undefined;
        });
        if (fenceStop !== undefined) continue;
        let invocation;
        try {
          invocation = await send!;
        } catch (error) {
          if (isOperationTimeout(error)) {
            await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'execute');
            record = {
              ...record,
              authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
            };
          }
          invocation = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (invocation.kind === 'receipt') {
          await this.#commitReceipt(port, {
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope: current.envelope, receipt: invocation.receipt,
          });
          await this.#commitObservation(port, current.call_id);
        } else {
          await this.#appendCall('command.uncertain', {
            ...record, state: 'uncertain', reason: invocation.reason,
          }, this.#command, 'command');
        }
        continue;
      }
      if (current.declaration.effect === 'external'
          && ['dispatched', 'uncertain'].includes(current.state)) {
        let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> = {
          ...this.#withoutAuthority(current), state: 'dispatched',
          authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
        };
        await this.#appendCall('command.reconcile_started', record, this.#recovery, 'recovery');
        let reconciliation: Promise<Awaited<ReturnType<ExecutionPort['reconcile_command']>>> | undefined;
        await this.#serializeAuthority(async () => {
          reconciliation = this.#timeOperation(
            'reconcile', this.#journal.state.runs[run.run_id]!,
            () => port.reconcile_command(current.call, current.envelope),
          );
        });
        let outcome;
        try {
          outcome = await reconciliation!;
        } catch (error) {
          if (isOperationTimeout(error)) {
            await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'reconcile');
            record = {
              ...record,
              authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
            };
          }
          outcome = { kind: 'unknown' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (outcome.kind === 'receipt') {
          await this.#commitReceipt(port, {
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope: current.envelope, receipt: outcome.receipt,
          });
          await this.#commitObservation(port, current.call_id);
        } else {
          record = { ...record, state: 'uncertain', reason: outcome.kind === 'unknown' ? outcome.reason : 'external reconciliation pending' };
          await this.#appendCall('command.recovery_uncertain', record, this.#recovery, 'recovery');
        }
        continue;
      }
      if (current.declaration.effect === 'read'
          && ['dispatched', 'uncertain'].includes(current.state)) {
        const attempt = current.attempt + 1;
        const envelope = { ...current.envelope, attempt };
        let authorization;
        try {
          authorization = await this.#timeOperation(
            'authorize', this.#journal.state.runs[run.run_id]!,
            () => port.authorize_command(current.call, envelope),
          );
        } catch (error) {
          if (!isOperationTimeout(error)) throw error;
          await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'authorize');
          continue;
        }
        if (authorization.kind !== 'allowed') throw new Error('readonly recovery authorization is not allowed');
        let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> = {
          ...this.#withoutAuthority(current), envelope, attempt,
          state: 'authorized',
          grant_proof: this.#validateGrant(authorization.grant, current.call, envelope),
          authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
        };
        await this.#appendCall('command.authorized', record, this.#command, 'command');
        let fenceStop = await this.#serializeAuthority(async () => {
          const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch, true);
          if (stop !== undefined) return stop;
          record = { ...record, state: 'dispatched' };
          await this.#appendCall('command.recovery_dispatched', record, this.#recovery, 'recovery');
          return undefined;
        });
        if (fenceStop !== undefined) continue;
        await this.#fault('before_command_send');
        let send: Promise<Awaited<ReturnType<ExecutionPort['execute_command']>>> | undefined;
        fenceStop = await this.#serializeAuthority(async () => {
          const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch, true);
          if (stop !== undefined) {
            const currentRun = this.#journal.state.runs[run.run_id]!;
            record = {
              ...record, state: 'skipped', authorization_epoch: currentRun.authorization_epoch,
              reason: 'readonly recovery send fenced by control',
            };
            await this.#appendCall('command.skipped', record, this.#command, 'command');
            return stop;
          }
          send = this.#timeOperation(
            'execute', this.#journal.state.runs[run.run_id]!,
            () => port.execute_command(current.call, envelope, authorization.grant),
          );
          return undefined;
        });
        if (fenceStop !== undefined) continue;
        let invocation;
        try {
          invocation = await send!;
        } catch (error) {
          if (isOperationTimeout(error)) {
            await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'execute');
            record = {
              ...record,
              authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
            };
          }
          invocation = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (invocation.kind === 'receipt') {
          await this.#commitReceipt(port, {
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope, receipt: invocation.receipt,
          });
          await this.#commitObservation(port, current.call_id);
        } else {
          await this.#appendCall('command.recovery_uncertain', {
            ...record, state: 'uncertain', reason: invocation.reason,
          }, this.#recovery, 'recovery');
        }
      }
    }
    const currentRun = this.#journal.state.runs[run.run_id]!;
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(currentRun.state)) return;
    if (!reconcileAlreadyCommitted) {
      await this.#append(this.#control, 'control', {
        event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
        payload: { type: 'kernel.control_committed', control: {
          version: 1, objective_id: run.objective_id, run_id: run.run_id,
          request_id: request.request_id, action: 'reconcile',
          authorization_epoch: currentRun.authorization_epoch,
        } },
      });
    }
    await this.#projectBlockers(run.objective_id);
    const reconciledRun = this.#journal.state.runs[run.run_id]!;
    if (reconciledRun.termination_intent !== undefined
        && !this.#hasUnresolvedExternal(reconciledRun.run_id)) {
      const unfinished = this.#unfinishedTurn(reconciledRun.run_id);
      if (unfinished !== undefined) await this.#finishTurn(reconciledRun, unfinished.turn_id);
      const reason = reconciledRun.termination_intent.action === 'cancel'
        ? 'cancelled' as const
        : reconciledRun.termination_intent.action === 'revoke'
          ? 'authorization_revoked' as const
          : 'deadline_exceeded' as const;
      await this.#terminalResult(this.#journal.state.runs[run.run_id]!, reason, reconciledRun.turn_count);
    }
  }

  pause(request: KernelControlRequestV1): Promise<void> {
    return this.#commitControlRequest(request, 'pause', false);
  }

  resume(request: KernelControlRequestV1): Promise<void> {
    return this.#commitControlRequest(request, 'resume', false);
  }

  cancel(request: KernelControlRequestV1): Promise<void> {
    return this.#commitControlRequest(request, 'cancel', true);
  }

  revoke_authorization(request: KernelControlRequestV1): Promise<void> {
    return this.#commitControlRequest(request, 'revoke', true);
  }

  async resolve_approval(request: KernelApprovalResolutionRequestV1): Promise<void> {
    this.#assertUsable();
    assertExactRequest(request, [
      'version', 'run_id', 'request_id', 'approval_id', 'resolution', 'reason',
    ], 'approval resolution');
    if (request.version !== 1) throw new Error('approval resolution.version must be 1');
    for (const field of ['run_id', 'request_id', 'approval_id', 'reason'] as const) {
      assertNonEmpty(request[field], `approval resolution.${field}`);
    }
    if (request.resolution !== 'approved' && request.resolution !== 'denied') {
      throw new Error('approval resolution is unsupported');
    }
    const existing = this.#journal.state.kernel_approvals_by_id[request.approval_id];
    if (existing === undefined || existing.run_id !== request.run_id) throw new Error('unknown approval');
    if (existing.state !== 'requested') {
      if (existing.state === request.resolution
          && existing.resolution_request_id === request.request_id
          && existing.reason === request.reason) return;
      throw new Error('approval resolution request conflicts with durable resolution');
    }
    const requestConflict = Object.values(this.#journal.state.kernel_approvals_by_id).some((approval) =>
      approval.resolution_request_id === request.request_id
      && approval.approval_id !== request.approval_id);
    if (requestConflict) throw new Error('approval resolution request_id already identifies another approval');
    await this.#append(this.#command, 'command', {
      event_id: this.#id('event'), aggregate_id: existing.objective_id, causation_id: existing.call_id,
      payload: { type: 'approval.resolved', approval: {
        version: 1, objective_id: existing.objective_id, run_id: existing.run_id,
        call_id: existing.call_id, approval_id: existing.approval_id,
        state: request.resolution, reason: request.reason,
        resolution_request_id: request.request_id,
      } },
    });
    if (request.resolution === 'denied') {
      const call = this.#journal.state.kernel_calls_by_call_id[existing.call_id]!;
      await this.#appendCall('command.skipped', {
        ...this.#withoutAuthority(call), state: 'skipped', reason: request.reason,
      }, this.#command, 'command');
      await this.#projectBlockers(existing.objective_id);
      const run = this.#journal.state.runs[existing.run_id]!;
      const turn = this.#journal.state.kernel_turns_by_turn_id[call.turn_id];
      if (turn !== undefined) await this.#finishTurn(run, turn.turn_id);
      await this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'permission_denied', run.turn_count);
    }
  }

  async #commitControlRequest(
    request: KernelControlRequestV1,
    action: 'pause' | 'resume' | 'cancel' | 'revoke',
    advanceEpoch: boolean,
  ): Promise<void> {
    return this.#serializeAuthority(async () => {
      await this.#commitControlRequestNow(request, action, advanceEpoch);
      if (action === 'cancel' || action === 'revoke') {
        await this.#terminalizeTerminationIntentNow(request.run_id);
      }
    });
  }

  async #commitControlRequestNow(
    request: KernelControlRequestV1,
    action: 'pause' | 'resume' | 'cancel' | 'revoke' | 'deadline',
    advanceEpoch: boolean,
  ): Promise<void> {
    this.#assertUsable();
    assertExactRequest(request, ['version', 'run_id', 'request_id', 'reason'], action);
    if (request.version !== 1) throw new Error(`${action}.version must be 1`);
    for (const field of ['run_id', 'request_id', 'reason'] as const) assertNonEmpty(request[field], `${action}.${field}`);
    const existing = this.#journal.state.kernel_controls_by_request_id[request.request_id];
    if (existing !== undefined) {
      if (existing.run_id !== request.run_id || existing.action !== action || existing.reason !== request.reason) {
        throw new Error('request_id already identifies a different control operation');
      }
      return;
    }
    const run = this.#journal.state.runs[request.run_id];
    if (run === undefined) throw new Error(`unknown run ${request.run_id}`);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) return;
    if (action !== 'pause' && action !== 'resume' && run.termination_intent !== undefined) {
      throw new Error('Run termination intent is immutable');
    }
    if (action === 'resume' && (run.state === 'uncertain' || run.termination_intent !== undefined)) {
      throw new Error('uncertain Run requires reconciliation');
    }
    await this.#append(this.#control, 'control', {
      event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
      payload: { type: 'kernel.control_committed', control: {
        version: 1, objective_id: run.objective_id, run_id: run.run_id,
        request_id: request.request_id, action, reason: request.reason,
        authorization_epoch: run.authorization_epoch + (advanceEpoch ? 1 : 0),
      } },
    });
    if (action !== 'resume') this.#revokeGenerationLeaseForRun(run.run_id);
  }

  async #startRun(objectiveId: string, triggerId: string, deliveryBindingRef?: string): Promise<RunRecord> {
    const startedAt = this.#canonicalNow();
    const run: RunRecord = {
      run_id: this.#id('run'), objective_id: objectiveId, trigger_id: triggerId,
      ...(deliveryBindingRef === undefined ? {} : { delivery_binding_ref: deliveryBindingRef }),
      state: 'running', authorization_epoch: 0, turn_count: 0, command_count: 0,
      started_at: startedAt,
      deadline_at: new Date(Date.parse(startedAt) + this.#limits.deadline_ms).toISOString(),
      recovery_cursor: 0,
    };
    await this.#append(this.#outcome, 'outcome', {
      event_id: this.#id('event'), aggregate_id: objectiveId, causation_id: triggerId,
      payload: { type: 'run.started', run },
    });
    return this.#journal.state.runs[run.run_id]!;
  }

  async #commitContext(run: RunRecord, turnId: string, context: GenerationContextCommitV1): Promise<void> {
    if (context.run_id !== run.run_id || context.turn_id !== turnId) throw new Error('generation context binding mismatch');
    await this.#append(this.#outcome, 'outcome', {
      event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: turnId,
      payload: { type: 'turn.context_committed', context: {
        ...context, objective_id: run.objective_id,
      } },
    });
  }

  async #executeCalls(
    run: RunRecord,
    turnId: string,
    calls: readonly ProposedCall[],
    port: ExecutionPort,
  ): Promise<StopReason | undefined> {
    for (let ordinal = 0; ordinal < calls.length; ordinal += 1) {
      const call = calls[ordinal]!;
      run = this.#journal.state.runs[run.run_id]!;
      await this.#applyAdmittedCancellation(run);
      run = this.#journal.state.runs[run.run_id]!;
      if (run.termination_intent !== undefined) {
        if (this.#hasUnresolvedExternal(run.run_id)) return 'command_uncertain';
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal), port, 'Organization cancellation admission', ordinal);
        return this.#terminationReason(run);
      }
      let existing = this.#journal.state.kernel_calls_by_call_id[call.id];
      if (existing === undefined && run.command_count >= this.#limits.max_commands) {
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal), port, 'max commands reached', ordinal);
        return 'max_commands';
      }
      if (this.#deadlineReached(run)) {
        await this.#serializeAuthority(() => this.#commitDeadlineNow(run));
        run = this.#journal.state.runs[run.run_id]!;
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal), port, 'deadline reached', ordinal);
        return 'deadline_exceeded';
      }
      if (this.#journal.state.observation_receipts_by_call_id[call.id] !== undefined) continue;
      if (this.#journal.state.command_receipts_by_call_id[call.id] !== undefined) {
        await this.#commitObservation(port, call.id);
        continue;
      }
      if (existing?.state === 'skipped') continue;

      let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'>;
      if (existing === undefined) {
        const declaration = immutableClone(await port.describe_command(call));
        const envelope = this.#envelope(run, turnId, call.id, 1);
        record = this.#callRecord(run, turnId, call, declaration, envelope, ordinal, 'prepared');
        await this.#appendCall('command.prepared', record, this.#command, 'command');
        existing = this.#journal.state.kernel_calls_by_call_id[call.id]!;
      } else {
        if (existing.run_id !== run.run_id || existing.turn_id !== turnId
            || existing.ordinal !== ordinal || JSON.stringify(existing.call) !== JSON.stringify(call)) {
          throw new Error('durable call cursor does not match proposed outcome');
        }
        record = this.#withoutAuthority(existing);
      }

      if (existing.state === 'approval_required') {
        const approval = existing.approval_id === undefined
          ? undefined : this.#journal.state.kernel_approvals_by_id[existing.approval_id];
        if (approval?.state === 'requested') {
          await this.#pauseRun(run, `approval:${approval.approval_id}`, 'approval required');
          return 'approval_required';
        }
        if (approval?.state === 'denied') return 'permission_denied';
        if (approval?.state !== 'approved') throw new Error('approval cursor is corrupt');
      }

      if (existing.state === 'dispatched' || existing.state === 'uncertain') {
        if (existing.declaration.effect === 'external') {
          if (existing.state !== 'uncertain') {
            await this.#appendCall('command.uncertain', {
              ...record, state: 'uncertain', reason: 'external dispatch has no durable receipt',
            }, this.#command, 'command');
          }
          await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'prior command uncertain', ordinal + 1);
          await this.#projectBlockers(run.objective_id, run.run_id);
          return 'command_uncertain';
        }
        const attempt = existing.attempt + 1;
        record = {
          ...record, envelope: this.#envelope(run, turnId, call.id, attempt),
          attempt, authorization_epoch: run.authorization_epoch, state: 'prepared',
        };
      }

      let authorization;
      try {
        authorization = await this.#timeOperation(
          'authorize', run, () => port.authorize_command(call, record.envelope),
        );
      } catch (error) {
        if (isOperationTimeout(error)) {
          await this.#recordOperationTimeout(run, 'authorize');
          run = this.#journal.state.runs[run.run_id]!;
          record = {
            ...record, state: 'skipped', authorization_epoch: run.authorization_epoch,
            reason: errorMessage(error),
          };
          await this.#appendCall('command.skipped', record, this.#command, 'command');
          await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'deadline reached', ordinal + 1);
          return 'deadline_exceeded';
        }
        record = { ...record, state: 'skipped', reason: errorMessage(error) };
        await this.#appendCall('command.skipped', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'authorization failed', ordinal + 1);
        return 'provider_failed';
      }
      if (authorization.kind === 'approval_required') {
        await this.#append(this.#command, 'command', {
          event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: call.id,
          payload: { type: 'approval.requested', approval: {
            version: 1, objective_id: run.objective_id, run_id: run.run_id,
            call_id: call.id, approval_id: authorization.approval_id, state: 'requested',
          } },
        });
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'approval required', ordinal + 1);
        await this.#pauseRun(run, `approval:${authorization.approval_id}`, 'approval required');
        return 'approval_required';
      }
      if (authorization.kind === 'denied') {
        record = { ...record, state: 'skipped', reason: authorization.reason };
        await this.#appendCall('command.skipped', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'permission denied', ordinal + 1);
        return 'permission_denied';
      }
      await this.#fault('after_authorization_before_sync');
      record = {
        ...record, state: 'authorized',
        grant_proof: this.#validateGrant(authorization.grant, call, record.envelope),
      };
      await this.#appendCall('command.authorized', record, this.#command, 'command');
      let fenceStop = await this.#serializeAuthority(async () => {
        const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch);
        if (stop !== undefined) return stop;
        record = { ...record, state: 'dispatched' };
        await this.#appendCall('command.dispatched', record, this.#command, 'command');
        return undefined;
      });
      if (fenceStop !== undefined) {
        run = this.#journal.state.runs[run.run_id]!;
        record = {
          ...record, state: 'skipped', authorization_epoch: run.authorization_epoch,
          reason: 'authorization fence changed before dispatch',
        };
        await this.#appendCall('command.skipped', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'authorization fence changed', ordinal + 1);
        return fenceStop;
      }
      await this.#fault('before_command_send');
      let send: Promise<Awaited<ReturnType<ExecutionPort['execute_command']>>> | undefined;
      fenceStop = await this.#serializeAuthority(async () => {
        const stop = await this.#dispatchFenceStop(run.run_id, record.authorization_epoch);
        if (stop !== undefined) {
          const currentRun = this.#journal.state.runs[run.run_id]!;
          record = {
            ...record, state: 'skipped', authorization_epoch: currentRun.authorization_epoch,
            reason: 'authorization fence changed before command send',
          };
          await this.#appendCall('command.skipped', record, this.#command, 'command');
          return stop;
        }
        send = this.#timeOperation(
          'execute', this.#journal.state.runs[run.run_id]!,
          () => port.execute_command(call, record.envelope, authorization.grant),
        );
        return undefined;
      });
      if (fenceStop !== undefined) {
        run = this.#journal.state.runs[run.run_id]!;
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'command send fenced', ordinal + 1);
        return fenceStop;
      }
      if (record.declaration.effect === 'external') await this.#fault('before_external_commit');
      let outcome;
      let operationTimedOut = false;
      try {
        outcome = await send!;
      } catch (error) {
        if (isOperationTimeout(error)) {
          operationTimedOut = true;
          await this.#recordOperationTimeout(this.#journal.state.runs[run.run_id]!, 'execute');
          run = this.#journal.state.runs[run.run_id]!;
          record = { ...record, authorization_epoch: run.authorization_epoch };
        }
        outcome = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
      }
      if (record.declaration.effect === 'external') await this.#fault('after_external_commit');
      await this.#fault('after_command_send');
      if (record.declaration.effect === 'external') {
        await this.#applyAdmittedCancellation(this.#journal.state.runs[run.run_id]!);
        run = this.#journal.state.runs[run.run_id]!;
      }
      if (outcome.kind === 'uncertain') {
        record = { ...record, state: 'uncertain', reason: outcome.reason };
        await this.#appendCall('command.uncertain', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'prior command uncertain', ordinal + 1);
        await this.#projectBlockers(run.objective_id, run.run_id);
        return operationTimedOut && record.declaration.effect !== 'external'
          ? 'deadline_exceeded'
          : 'command_uncertain';
      }
      await this.#commitReceipt(port, {
        version: 1, command: { name: call.name, args: call.args }, envelope: record.envelope,
        receipt: outcome.receipt,
      });
      await this.#commitObservation(port, call.id);
    }
    return undefined;
  }

  async #skipOutcomeCalls(
    run: RunRecord,
    turnId: string,
    calls: readonly ProposedCall[],
    port: ExecutionPort,
    reason: string,
    offset = 0,
  ): Promise<void> {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index]!;
      if (this.#journal.state.kernel_calls_by_call_id[call.id] !== undefined) continue;
      const declaration = immutableClone(await port.describe_command(call));
      const envelope = this.#envelope(run, turnId, call.id, 1);
      const record = this.#callRecord(run, turnId, call, declaration, envelope, offset + index, 'skipped', reason);
      await this.#appendCall('command.skipped', record, this.#command, 'command');
    }
  }

  async #finishTurn(run: RunRecord, turnId: string) {
    if (this.#journal.state.finished_turns_by_turn_id[turnId] === undefined) {
      await this.#commitDurable('turn.finished', () => this.#journal.commitTurnFinished(this.#turn, {
        event_id: this.#id('event'), objective_id: run.objective_id,
        run_id: run.run_id, turn_id: turnId,
      }));
    }
    const existing = this.#journal.state.turn_progress_by_turn_id[turnId];
    if (existing !== undefined) return existing;
    return this.#commitDurable('turn.progress_finished', () => this.#progress.finish_turn({
      version: 1, objective_id: run.objective_id, run_id: run.run_id, turn_id: turnId,
    }));
  }

  async #terminalResult(run: RunRecord, reason: StopReason, turns: number): Promise<ExecutionResult> {
    return this.#serializeAuthority(() => this.#terminalResultNow(run, reason, turns));
  }

  async #terminalResultNow(run: RunRecord, reason: StopReason, turns: number): Promise<ExecutionResult> {
    run = this.#journal.state.runs[run.run_id] ?? run;
    await this.#applyAdmittedCancellationNow(run.run_id);
    run = this.#journal.state.runs[run.run_id] ?? run;
    if (run.termination_intent !== undefined) {
      if (this.#hasUnresolvedExternal(run.run_id)) {
        return { wake_seq: this.#journal.state.seq, stop_reason: 'command_uncertain', turns };
      }
      reason = this.#terminationReason(run);
    }
    this.#revokeGenerationLeaseForRun(run.run_id);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) {
      const objective = this.#journal.state.objectives[run.objective_id];
      if (objective?.state !== run.state) {
        await this.#commitDurable('run.terminal', () => this.#journal.commitKernelTerminal(this.#terminal, {
          event_id: this.#id('event'), objective_event_id: this.#id('event'),
          objective_id: run.objective_id, run_id: run.run_id,
          run_state: run.state as 'completed' | 'failed' | 'blocked' | 'cancelled',
          objective_state: run.state as 'completed' | 'failed' | 'blocked' | 'cancelled',
          stop_reason: run.stop_reason!, objective_disposition: run.objective_disposition!,
          expected_journal_seq: this.#journal.state.seq,
          expected_journal_hash: this.#journal.state.hash!,
        }));
      }
      return { wake_seq: this.#journal.state.seq, stop_reason: run.stop_reason!, turns };
    }
    await this.#projectBlockers(run.objective_id);
    const decision = this.#gate.evaluate(run.objective_id);
    const state = reason === 'completed'
      ? 'completed' as const
      : reason === 'permission_denied' || reason === 'authorization_revoked'
      ? 'blocked' as const
      : reason === 'cancelled' ? 'cancelled' as const : 'failed' as const;
    const input: KernelTerminalCommitV1 = {
      event_id: this.#id('event'), objective_event_id: this.#id('event'),
      objective_id: run.objective_id, run_id: run.run_id,
      run_state: state, objective_state: state, stop_reason: reason,
      objective_disposition: reason === 'completed' || reason === 'delivery_failed'
        || reason === 'cancelled' || reason === 'authorization_revoked'
        || reason === 'deadline_exceeded'
        || reason === 'permission_denied' ? 'terminal' : 'retryable',
      expected_journal_seq: decision.evaluated_journal_seq,
      expected_journal_hash: decision.evaluated_journal_hash,
    };
    await this.#commitDurable('run.terminal', () => this.#journal.commitKernelTerminal(this.#terminal, input));
    return { wake_seq: this.#journal.state.seq, stop_reason: reason, turns };
  }

  async #recoverObjectiveTerminal(run: RunRecord): Promise<ExecutionResult> {
    if (run.stop_reason === undefined || run.objective_disposition !== 'terminal'
        || !['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) {
      throw new Error('sealed terminal Run is not recoverable');
    }
    const stopReason = run.stop_reason;
    await this.#serializeAuthority(() => this.#commitDurable('run.terminal', () => this.#journal.commitKernelTerminal(this.#terminal, {
      event_id: this.#id('event'), objective_event_id: this.#id('event'),
      objective_id: run.objective_id, run_id: run.run_id,
      run_state: run.state as 'completed' | 'failed' | 'blocked' | 'cancelled',
      objective_state: run.state as 'completed' | 'failed' | 'blocked' | 'cancelled',
      stop_reason: stopReason, objective_disposition: 'terminal',
      expected_journal_seq: this.#journal.state.seq,
      expected_journal_hash: this.#journal.state.hash!,
    })));
    return { wake_seq: this.#journal.state.seq, stop_reason: stopReason, turns: run.turn_count };
  }

  async #pauseRun(run: RunRecord, requestId: string, reason: string): Promise<void> {
    await this.#append(this.#control, 'control', {
      event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
      payload: { type: 'kernel.control_committed', control: {
        version: 1, objective_id: run.objective_id, run_id: run.run_id,
        request_id: requestId, action: 'pause', reason,
        authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
      } },
    });
  }

  async #projectBlockers(objectiveId: string, runId?: string): Promise<void> {
    const activeRunId = runId ?? this.#journal.state.objectives[objectiveId]?.active_run_id;
    const calls = Object.values(this.#journal.state.kernel_calls_by_call_id)
      .filter((call) => call.objective_id === objectiveId && call.run_id === activeRunId);
    const hasReceipt = (callId: string) => this.#journal.state.command_receipts_by_call_id[callId] !== undefined;
    const pending = calls.filter((call) => !hasReceipt(call.call_id)
      && ['prepared', 'authorized'].includes(call.state)).map((call) => call.call_id).sort();
    const uncertain = calls.filter((call) => !hasReceipt(call.call_id)
      && ['dispatched', 'uncertain'].includes(call.state)).map((call) => call.call_id).sort();
    const delivery = activeRunId === undefined ? undefined
      : this.#journal.state.kernel_deliveries_by_run_id[activeRunId];
    if (delivery?.state === 'prepared') pending.push(delivery.delivery_id);
    if (delivery !== undefined && ['dispatched', 'uncertain'].includes(delivery.state)) {
      uncertain.push(delivery.delivery_id);
    }
    pending.sort(); uncertain.sort();
    const approvals = Object.values(this.#journal.state.kernel_approvals_by_id)
      .filter((approval) => approval.objective_id === objectiveId && approval.run_id === activeRunId
        && approval.state === 'requested').map((approval) => approval.approval_id).sort();
    await this.#commitDurable('completion.blockers_projected', () => this.#journal.projectCompletionBlockers(this.#blocker, {
      event_id: this.#id('event'), objective_id: objectiveId,
      pending_ids: pending, uncertain_ids: uncertain, approval_required_ids: approvals,
    }));
  }

  #callRecord(
    run: RunRecord,
    turnId: string,
    call: ProposedCall,
    declaration: ManagedCommandDeclaration,
    envelope: InvocationEnvelopeV1,
    ordinal: number,
    state: KernelCallRecordV1['state'],
    reason?: string,
  ): Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> {
    return {
      version: 1, objective_id: run.objective_id, run_id: run.run_id, turn_id: turnId,
      call_id: call.id, ordinal, call: immutableClone(call), declaration,
      envelope, state, attempt: envelope.attempt,
      authorization_epoch: run.authorization_epoch,
      ...(reason === undefined ? {} : { reason }),
    };
  }

  #withoutAuthority(
    call: KernelCallRecordV1,
  ): Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> {
    const { authority_fingerprint_sha256: _authority, journal_seq: _seq, ...record } = call;
    return immutableClone(record);
  }

  #envelope(run: RunRecord, turnId: string, callId: string, attempt: number): InvocationEnvelopeV1 {
    return immutableClone({
      version: 1, objective_id: run.objective_id, run_id: run.run_id,
      turn_id: turnId, call_id: callId, attempt,
      idempotency_key: `${run.run_id}:${callId}`,
      deadline_at: run.deadline_at,
      fence_token: `${run.run_id}:${run.authorization_epoch}:${callId}`,
    });
  }

  #latestControl(runId: string) {
    return Object.values(this.#journal.state.kernel_controls_by_request_id)
      .filter((control) => control.run_id === runId)
      .sort((left, right) => right.journal_seq - left.journal_seq)[0];
  }

  /** Translate a durable domain cancellation trigger into the normal fenced Kernel control. */
  async #applyAdmittedCancellation(run: RunRecord): Promise<void> {
    await this.#serializeAuthority(() => this.#applyAdmittedCancellationNow(run.run_id));
  }

  /** Caller holds the authority serializer, so admission and the epoch fence are one boundary. */
  async #applyAdmittedCancellationNow(runId: string): Promise<void> {
    const run = this.#journal.state.runs[runId];
    if (run === undefined || run.termination_intent !== undefined) return;
    const trigger = Object.values(this.#journal.state.triggers)
      .filter((item) => item.objective_id === run.objective_id
        && item.status === 'accepted' && item.termination_intent === 'cancel')
      .sort((left, right) => right.source_revision - left.source_revision)[0];
    if (trigger === undefined) return;
    await this.#commitControlRequestNow({
      version: 1, run_id: run.run_id, request_id: `organization-cancel:${trigger.trigger_id}`,
      reason: 'Organization cancellation admission',
    }, 'cancel', true);
  }

  #unfinishedTurn(runId: string): KernelTurnRecordV1 | undefined {
    return Object.values(this.#journal.state.kernel_turns_by_turn_id)
      .filter((turn) => turn.run_id === runId
        && this.#journal.state.turn_progress_by_turn_id[turn.turn_id] === undefined)
      .sort((left, right) => right.turn_index - left.turn_index)[0];
  }

  #hasUnresolvedExternal(runId: string): boolean {
    const delivery = this.#journal.state.kernel_deliveries_by_run_id[runId];
    return (delivery !== undefined && ['dispatched', 'uncertain'].includes(delivery.state))
      || Object.values(this.#journal.state.kernel_calls_by_call_id).some((call) =>
      call.run_id === runId && call.declaration.effect === 'external'
      && this.#journal.state.command_receipts_by_call_id[call.call_id] === undefined
      && ['dispatched', 'uncertain'].includes(call.state));
  }

  #terminationReason(run: RunRecord): 'cancelled' | 'authorization_revoked' | 'deadline_exceeded' {
    if (run.termination_intent?.action === 'cancel') return 'cancelled';
    if (run.termination_intent?.action === 'revoke') return 'authorization_revoked';
    if (run.termination_intent?.action === 'deadline') return 'deadline_exceeded';
    throw new Error('Run has no termination intent');
  }

  async #appendCall(
    type: string,
    call: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'>,
    handle: KernelCommandHandle | KernelRecoveryHandle,
    scope: 'command' | 'recovery',
  ): Promise<void> {
    await this.#append(handle, scope, {
      event_id: this.#id('event'), aggregate_id: call.objective_id, causation_id: call.call_id,
      payload: { type, call },
    });
  }

  #deliveryRecord(
    run: RunRecord, turnId: string, deliveryId: string, requestSha: string,
    envelope: InvocationEnvelopeV1, state: KernelDeliveryRecordV1['state'],
  ): Omit<KernelDeliveryRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> {
    return {
      version: 1, objective_id: run.objective_id, run_id: run.run_id, turn_id: turnId,
      delivery_id: deliveryId, binding_ref: run.delivery_binding_ref!, request_sha256: requestSha,
      envelope, state, authorization_epoch: run.authorization_epoch,
    };
  }

  #withoutDeliveryAuthority(
    record: KernelDeliveryRecordV1,
    state: KernelDeliveryRecordV1['state'],
  ): Omit<KernelDeliveryRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> {
    const { authority_fingerprint_sha256: _authority, journal_seq: _seq,
      receipt: _receipt, reason: _reason, ...base } = record;
    return immutableClone({ ...base, state });
  }

  #validDeliveryEcho(
    outcome: { readonly binding_ref: string; readonly request_sha256: string; readonly idempotency_key: string },
    record: KernelDeliveryRecordV1,
  ): boolean {
    return outcome.binding_ref === record.binding_ref
      && outcome.request_sha256 === record.request_sha256
      && outcome.idempotency_key === record.envelope.idempotency_key;
  }

  async #appendDelivery(
    type: string,
    delivery: Omit<KernelDeliveryRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'>,
  ): Promise<void> {
    await this.#append(this.#delivery!, 'delivery', {
      event_id: this.#id('event'), aggregate_id: delivery.objective_id,
      causation_id: delivery.delivery_id, payload: { type, delivery },
    });
  }

  async #append(
    handle: KernelOutcomeHandle | KernelCommandHandle | KernelControlHandle | KernelRecoveryHandle | KernelDeliveryHandle,
    scope: 'outcome' | 'command' | 'control' | 'recovery' | 'delivery',
    draft: KernelEventDraftV1,
  ): Promise<void> {
    await this.#commitDurable(String(draft.payload.type), () =>
      this.#journal.commitKernelEvent(handle, scope, draft));
  }

  async #commitReceipt(
    port: ExecutionPort,
    request: Parameters<ExecutionPort['commit_command_receipt']>[0],
  ): Promise<void> {
    await this.#commitDurable('command.receipt_committed', () => port.commit_command_receipt(request));
    await this.#fault('after_receipt_sync');
  }

  async #commitObservation(port: ExecutionPort, callId: string): Promise<void> {
    await this.#commitDurable('observation.receipt_committed', () =>
      port.commit_observation({ version: 1, call_id: callId }));
    await this.#fault('after_observation_sync');
  }

  async #commitDurable<T>(type: string, write: () => Promise<T>): Promise<T> {
    try {
      await this.#fault(`before_journal_write:${type}`);
      const result = await write();
      await this.#fault(`after_journal_sync:${type}`);
      return result;
    } catch (error) {
      this.#poisoned = error;
      throw error;
    }
  }

  async #fault(point: KernelFaultPoint): Promise<void> {
    await this.#faultHook?.(point);
  }

  async #serializeAuthority<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#authorityQueue.then(task);
    this.#authorityQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  async #dispatchFenceStop(
    runId: string,
    expectedEpoch: number,
    allowUncertain = false,
  ): Promise<StopReason | undefined> {
    await this.#applyAdmittedCancellationNow(runId);
    let run = this.#journal.state.runs[runId];
    if (run === undefined) throw new Error(`unknown run ${runId}`);
    if (this.#deadlineReached(run) && run.termination_intent === undefined) {
      await this.#commitDeadlineNow(run);
      run = this.#journal.state.runs[runId]!;
    }
    if ((run.state === 'running' || allowUncertain && run.state === 'uncertain')
        && run.authorization_epoch === expectedEpoch
        && run.termination_intent === undefined) return undefined;
    if (run.termination_intent?.action === 'cancel') return 'cancelled';
    if (run.termination_intent?.action === 'revoke') return 'authorization_revoked';
    if (run.termination_intent?.action === 'deadline') return 'deadline_exceeded';
    if (run.state === 'paused') return 'yielded';
    if (run.state === 'uncertain') return 'command_uncertain';
    return 'authorization_revoked';
  }

  async #commitDeadlineNow(run: RunRecord): Promise<void> {
    await this.#commitDeadlineIntentNow(run);
    await this.#terminalizeTerminationIntentNow(run.run_id);
  }

  async #commitDeadlineIntentNow(run: RunRecord): Promise<void> {
    await this.#commitControlRequestNow({
      version: 1, run_id: run.run_id, request_id: `deadline:${run.run_id}`,
      reason: `run deadline reached at ${run.deadline_at}`,
    }, 'deadline', true);
  }

  async #recordOperationTimeout(run: RunRecord, operation: KernelTimedOperation): Promise<void> {
    const current = this.#journal.state.runs[run.run_id] ?? run;
    if (current.termination_intent === undefined) {
      await this.#serializeAuthority(() => this.#commitDeadlineIntentNow(current));
    }
    if (this.#journal.state.runs[run.run_id]?.termination_intent?.action === 'deadline') {
      await this.#fault(`after_timeout_deadline_sync:${operation}`);
    }
  }

  async #terminalizeTerminationIntentNow(runId: string): Promise<void> {
    const run = this.#journal.state.runs[runId];
    if (run === undefined || run.termination_intent === undefined
        || ['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)
        || this.#hasUnresolvedExternal(runId)) return;
    await this.#terminalResultNow(run, this.#terminationReason(run), run.turn_count);
  }

  #timeOperation<T>(
    operation: KernelTimedOperation,
    run: RunRecord,
    task: () => Promise<T>,
  ): Promise<T> {
    const remaining = Date.parse(run.deadline_at) - Date.parse(this.#canonicalNow());
    let operationPromise: Promise<T> | undefined;
    const observedTask = (): Promise<T> => {
      operationPromise ??= Promise.resolve().then(task);
      void operationPromise.catch(() => undefined);
      return operationPromise;
    };
    return this.#runWithTimeout(
      operation,
      Math.max(1, remaining),
      observedTask,
      () => createOperationTimeout(operation),
    );
  }

  #activateGenerationLease(run: RunRecord, turnId: string): GenerationLease {
    this.#assertUsable();
    const current = this.#journal.state.runs[run.run_id];
    if (current === undefined || this.#isTerminalRun(current) || current.state !== 'running'
        || current.termination_intent !== undefined || current.authorization_epoch !== run.authorization_epoch) {
      throw new Error('generation lease cannot be activated for an inactive Run');
    }
    const existing = this.#generationLeases.get(run.run_id);
    if (existing?.active) throw new Error('Run already has an active generation lease');
    const lease: GenerationLease = {
      run_id: run.run_id, turn_id: turnId,
      authorization_epoch: run.authorization_epoch, active: true,
    };
    this.#generationLeases.set(run.run_id, lease);
    return lease;
  }

  #validateGenerationLease(lease: GenerationLease): RunRecord {
    this.#assertUsable();
    const current = this.#journal.state.runs[lease.run_id];
    if (!lease.active || this.#generationLeases.get(lease.run_id) !== lease
        || current === undefined || this.#isTerminalRun(current) || current.state !== 'running'
        || current.termination_intent !== undefined
        || current.authorization_epoch !== lease.authorization_epoch) {
      this.#revokeGenerationLease(lease);
      throw new Error('generation lease is inactive');
    }
    return current;
  }

  #revokeGenerationLease(lease: GenerationLease): void {
    lease.active = false;
    if (this.#generationLeases.get(lease.run_id) === lease) this.#generationLeases.delete(lease.run_id);
  }

  #revokeGenerationLeaseForRun(runId: string): void {
    const lease = this.#generationLeases.get(runId);
    if (lease !== undefined) this.#revokeGenerationLease(lease);
  }

  #isTerminalRun(run: RunRecord): boolean {
    return ['completed', 'failed', 'blocked', 'cancelled'].includes(run.state);
  }

  #validateGrant(
    grant: AuthorizationGrant,
    call: ProposedCall,
    envelope: InvocationEnvelopeV1,
  ): NonNullable<KernelCallRecordV1['grant_proof']> {
    if (grant.call_id !== call.id || grant.call_id !== envelope.call_id) {
      throw new Error('authorization grant call binding mismatch');
    }
    if (typeof grant.policy_epoch !== 'string' || grant.policy_epoch.trim() === '') {
      throw new Error('authorization grant policy_epoch must be non-empty');
    }
    if (typeof grant.token !== 'string' || grant.token.trim() === '') {
      throw new Error('authorization grant token must be non-empty');
    }
    const deadline = Date.parse(grant.deadline_at);
    if (!Number.isFinite(deadline) || new Date(deadline).toISOString() !== grant.deadline_at
        || grant.deadline_at !== envelope.deadline_at) {
      throw new Error('authorization grant deadline must match the invocation envelope');
    }
    return immutableClone({
      call_id: grant.call_id, policy_epoch: grant.policy_epoch, deadline_at: grant.deadline_at,
      token_sha256: createHash('sha256').update(grant.token, 'utf8').digest('hex'),
    });
  }

  #deadlineReached(run: RunRecord): boolean {
    return Date.parse(this.#canonicalNow()) >= Date.parse(run.deadline_at);
  }

  #canonicalNow(): string {
    const value = this.#now();
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
      throw new Error('Kernel clock must return canonical ISO milliseconds');
    }
    return value;
  }

  #id(kind: string): string {
    const value = this.#createId(kind);
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`create_id(${kind}) returned an invalid ID`);
    return value;
  }

  #assertUsable(): void {
    if (this.#poisoned !== undefined) throw this.#poisoned;
  }
}

const defaultTimeoutRunner: KernelTimeoutRunner = async (_operation, timeoutMs, task, timeoutError) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOperationTimeout(error: unknown): boolean {
  return error instanceof OperationTimeoutError && operationTimeouts.has(error);
}

function assertExactRequest(
  value: unknown,
  keys: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Object.getOwnPropertySymbols(value).length > 0
      || Object.getOwnPropertyNames(value).length !== Object.keys(value).length
      || Object.keys(value).length !== keys.length
      || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new Error(`${field} must be an exact plain object`);
  }
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
  }
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${field} must be non-empty`);
}
