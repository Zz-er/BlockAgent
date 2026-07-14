import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationGrant,
  ExecutionDriver,
  ExecutionPort,
  ExecutionResult,
  GenerationContextCommitV1,
  InvocationEnvelopeV1,
  ProposedCall,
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
} from './kernel_authority.js';
import type {
  KernelCallRecordV1,
  RunRecord,
  StopReason,
} from './model.js';
import { immutableClone } from './model.js';
import { ProgressTracker } from './progress.js';

type KernelJournal = ExecutionJournal | JsonlExecutionJournal;

export type KernelFaultPoint =
  | `before_journal_write:${string}`
  | `after_journal_sync:${string}`
  | 'after_authorization_before_sync'
  | 'before_command_send'
  | 'after_command_send'
  | 'before_external_commit'
  | 'after_external_commit'
  | 'before_epoch_check'
  | 'after_epoch_check';

export interface ExecutionKernelOptions {
  readonly journal: KernelJournal;
  readonly outcome_handle: KernelOutcomeHandle;
  readonly command_handle: KernelCommandHandle;
  readonly control_handle: KernelControlHandle;
  readonly recovery_handle: KernelRecoveryHandle;
  readonly terminal_handle: KernelTerminalHandle;
  readonly turn_handle: KernelTurnFinishHandle;
  readonly blocker_handle: KernelBlockerProjectionHandle;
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

export class ExecutionKernel implements ExecutionDriver {
  readonly #journal: KernelJournal;
  readonly #outcome: KernelOutcomeHandle;
  readonly #command: KernelCommandHandle;
  readonly #control: KernelControlHandle;
  readonly #recovery: KernelRecoveryHandle;
  readonly #terminal: KernelTerminalHandle;
  readonly #turn: KernelTurnFinishHandle;
  readonly #blocker: KernelBlockerProjectionHandle;
  readonly #progress: ProgressTracker;
  readonly #gate: CompletionGate;
  readonly #createId: (kind?: string) => string;
  readonly #now: () => string;
  readonly #limits: ExecutionKernelOptions['limits'];
  readonly #faultHook: ExecutionKernelOptions['fault_hook'];
  #poisoned: unknown;
  #active = false;

  constructor(options: ExecutionKernelOptions) {
    this.#journal = options.journal;
    this.#outcome = options.outcome_handle;
    this.#command = options.command_handle;
    this.#control = options.control_handle;
    this.#recovery = options.recovery_handle;
    this.#terminal = options.terminal_handle;
    this.#turn = options.turn_handle;
    this.#blocker = options.blocker_handle;
    this.#progress = options.progress_tracker;
    this.#gate = options.completion_gate;
    this.#createId = options.create_id;
    this.#now = options.now;
    this.#limits = immutableClone(options.limits);
    this.#faultHook = options.fault_hook;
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
      let run = objective.active_run_id === undefined
        ? await this.#startRun(objective.objective_id, admission_id, trigger.delivery_binding_ref)
        : this.#journal.state.runs[objective.active_run_id]!;

      for (;;) {
        run = this.#journal.state.runs[run.run_id]!;
        if (run.turn_count >= this.#limits.max_turns) {
          return this.#terminalResult(run, 'max_turns', run.turn_count);
        }
        if (this.#deadlineReached(run)) {
          return this.#terminalResult(run, 'deadline_exceeded', run.turn_count);
        }

        const turnId = `turn-${run.turn_count + 1}`;
        await this.#append(this.#outcome, 'outcome', {
          event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
          payload: { type: 'turn.started', turn: {
            version: 1, objective_id: run.objective_id, run_id: run.run_id,
            turn_id: turnId, turn_index: run.turn_count + 1, state: 'started',
          } },
        });
        const epochBeforeGeneration = run.authorization_epoch;
        let contextCommitted = false;
        const proposal = await port.generate_turn({
          admission_id, run_id: run.run_id, turn_id: turnId,
          commit_context: async (context) => {
            if (contextCommitted) throw new Error('generation context may be committed only once');
            await this.#commitContext(run, turnId, context);
            contextCommitted = true;
          },
        });
        if (!contextCommitted) throw new Error('provider generation began without durable context commit');
        await this.#append(this.#outcome, 'outcome', {
          event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: turnId,
          payload: { type: 'turn.outcome_committed', turn: {
            version: 1, objective_id: run.objective_id, run_id: run.run_id,
            turn_id: turnId, turn_index: run.turn_count + 1,
            state: 'outcome_committed', outcome: proposal,
          } },
        });
        await this.#fault('before_epoch_check');
        run = this.#journal.state.runs[run.run_id]!;
        await this.#fault('after_epoch_check');
        if (run.authorization_epoch !== epochBeforeGeneration || run.state !== 'running') {
          await this.#skipOutcomeCalls(run, turnId, proposal.kind === 'calls' ? proposal.calls : [], port, 'authorization epoch changed');
          await this.#finishTurn(run, turnId);
          const control = this.#latestControl(run.run_id);
          if (control?.action === 'cancel') {
            return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'cancelled', this.#journal.state.runs[run.run_id]!.turn_count);
          }
          if (control?.action === 'revoke') {
            return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'authorization_revoked', this.#journal.state.runs[run.run_id]!.turn_count);
          }
          if (control?.action === 'deadline') {
            return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'deadline_exceeded', this.#journal.state.runs[run.run_id]!.turn_count);
          }
          return { wake_seq: this.#journal.state.seq, stop_reason: 'yielded', turns: this.#journal.state.runs[run.run_id]!.turn_count };
        }

        let stop: StopReason | undefined;
        if (proposal.kind === 'calls') {
          stop = await this.#executeCalls(run, turnId, proposal.calls, port);
        } else if (proposal.kind === 'send_failed') {
          stop = 'provider_failed';
        } else if (proposal.kind === 'final_candidate') {
          await this.#finishTurn(run, turnId);
          await this.#pauseRun(run, `await-delivery:${turnId}`, 'final candidate awaiting Task 9 delivery');
          return { wake_seq: this.#journal.state.seq, stop_reason: 'yielded', turns: this.#journal.state.runs[run.run_id]!.turn_count };
        }

        const progress = await this.#finishTurn(run, turnId);
        if (stop !== undefined) {
          if (stop === 'approval_required' || stop === 'command_uncertain') {
            return { wake_seq: this.#journal.state.seq, stop_reason: stop, turns: this.#journal.state.runs[run.run_id]!.turn_count };
          }
          return this.#terminalResult(this.#journal.state.runs[run.run_id]!, stop, this.#journal.state.runs[run.run_id]!.turn_count);
        }
        if (progress.stop_reason === 'no_progress') {
          return this.#terminalResult(this.#journal.state.runs[run.run_id]!, 'no_progress', this.#journal.state.runs[run.run_id]!.turn_count);
        }
      }
    } catch (error) {
      if (this.#poisoned !== undefined) throw this.#poisoned;
      throw error;
    } finally {
      this.#active = false;
    }
  }

  async reconcile(request: KernelReconcileRequestV1, port: ExecutionPort): Promise<void> {
    this.#assertUsable();
    assertExactRequest(request, ['version', 'run_id', 'request_id'], 'reconcile');
    if (request.version !== 1) throw new Error('reconcile.version must be 1');
    assertNonEmpty(request.run_id, 'reconcile.run_id');
    assertNonEmpty(request.request_id, 'reconcile.request_id');
    const existingControl = this.#journal.state.kernel_controls_by_request_id[request.request_id];
    if (existingControl !== undefined) {
      if (existingControl.run_id !== request.run_id || existingControl.action !== 'reconcile') {
        throw new Error('request_id already identifies a different control operation');
      }
      return;
    }
    const run = this.#journal.state.runs[request.run_id];
    if (run === undefined) throw new Error(`unknown run ${request.run_id}`);
    if (['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) return;
    const calls = Object.values(this.#journal.state.kernel_calls_by_call_id)
      .filter((call) => call.run_id === run.run_id)
      .sort((left, right) => left.journal_seq - right.journal_seq);
    for (const current of calls) {
      if (this.#journal.state.observation_receipts_by_call_id[current.call_id] !== undefined) continue;
      if (this.#journal.state.command_receipts_by_call_id[current.call_id] !== undefined) {
        await port.commit_observation({ version: 1, call_id: current.call_id });
        continue;
      }
      if (current.state === 'skipped') continue;
      if (current.state === 'approval_required') {
        const approval = current.approval_id === undefined
          ? undefined : this.#journal.state.kernel_approvals_by_id[current.approval_id];
        if (approval?.state !== 'approved') continue;
        const authorization = await port.authorize_command(current.call, current.envelope);
        if (authorization.kind !== 'allowed') throw new Error('approved command did not receive authorization');
        let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> = {
          ...this.#withoutAuthority(current), state: 'authorized', grant: immutableClone(authorization.grant),
        };
        await this.#appendCall('command.authorized', record, this.#command, 'command');
        record = { ...record, state: 'dispatched' };
        await this.#appendCall('command.dispatched', record, this.#command, 'command');
        let invocation;
        try {
          invocation = await port.execute_command(current.call, current.envelope, authorization.grant);
        } catch (error) {
          invocation = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (invocation.kind === 'receipt') {
          await port.commit_command_receipt({
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope: current.envelope, receipt: invocation.receipt,
          });
          await port.commit_observation({ version: 1, call_id: current.call_id });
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
        };
        await this.#appendCall('command.reconcile_started', record, this.#recovery, 'recovery');
        let outcome;
        try {
          outcome = await port.reconcile_command(current.call, current.envelope);
        } catch (error) {
          outcome = { kind: 'unknown' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (outcome.kind === 'receipt') {
          await port.commit_command_receipt({
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope: current.envelope, receipt: outcome.receipt,
          });
          await port.commit_observation({ version: 1, call_id: current.call_id });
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
        const authorization = await port.authorize_command(current.call, envelope);
        if (authorization.kind !== 'allowed') throw new Error('readonly recovery authorization is not allowed');
        let record: Omit<KernelCallRecordV1, 'authority_fingerprint_sha256' | 'journal_seq'> = {
          ...this.#withoutAuthority(current), envelope, attempt,
          state: 'authorized', grant: immutableClone(authorization.grant),
          authorization_epoch: this.#journal.state.runs[run.run_id]!.authorization_epoch,
        };
        await this.#appendCall('command.authorized', record, this.#command, 'command');
        record = { ...record, state: 'dispatched' };
        await this.#appendCall('command.recovery_dispatched', record, this.#recovery, 'recovery');
        let invocation;
        try {
          invocation = await port.execute_command(current.call, envelope, authorization.grant);
        } catch (error) {
          invocation = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
        }
        if (invocation.kind === 'receipt') {
          await port.commit_command_receipt({
            version: 1, command: { name: current.call.name, args: current.call.args },
            envelope, receipt: invocation.receipt,
          });
          await port.commit_observation({ version: 1, call_id: current.call_id });
        } else {
          await this.#appendCall('command.recovery_uncertain', {
            ...record, state: 'uncertain', reason: invocation.reason,
          }, this.#recovery, 'recovery');
        }
      }
    }
    const currentRun = this.#journal.state.runs[run.run_id]!;
    await this.#append(this.#control, 'control', {
      event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
      payload: { type: 'kernel.control_committed', control: {
        version: 1, objective_id: run.objective_id, run_id: run.run_id,
        request_id: request.request_id, action: 'reconcile',
        authorization_epoch: currentRun.authorization_epoch,
      } },
    });
    await this.#projectBlockers(run.objective_id);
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
      if (existing.state === request.resolution) return;
      throw new Error('approval resolution is immutable');
    }
    await this.#append(this.#command, 'command', {
      event_id: this.#id('event'), aggregate_id: existing.objective_id, causation_id: existing.call_id,
      payload: { type: 'approval.resolved', approval: {
        version: 1, objective_id: existing.objective_id, run_id: existing.run_id,
        call_id: existing.call_id, approval_id: existing.approval_id,
        state: request.resolution, reason: request.reason,
      } },
    });
    if (request.resolution === 'denied') {
      const call = this.#journal.state.kernel_calls_by_call_id[existing.call_id]!;
      await this.#appendCall('command.skipped', {
        ...this.#withoutAuthority(call), state: 'skipped', reason: request.reason,
      }, this.#command, 'command');
      await this.#projectBlockers(existing.objective_id);
    }
  }

  async #commitControlRequest(
    request: KernelControlRequestV1,
    action: 'pause' | 'resume' | 'cancel' | 'revoke',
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
    await this.#append(this.#control, 'control', {
      event_id: this.#id('event'), aggregate_id: run.objective_id, causation_id: run.run_id,
      payload: { type: 'kernel.control_committed', control: {
        version: 1, objective_id: run.objective_id, run_id: run.run_id,
        request_id: request.request_id, action, reason: request.reason,
        authorization_epoch: run.authorization_epoch + (advanceEpoch ? 1 : 0),
      } },
    });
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
      if (run.command_count >= this.#limits.max_commands) {
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal), port, 'max commands reached', ordinal);
        return 'max_commands';
      }
      if (this.#deadlineReached(run)) {
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal), port, 'deadline reached', ordinal);
        return 'deadline_exceeded';
      }
      const declaration = immutableClone(await port.describe_command(call));
      const envelope = this.#envelope(run, turnId, call.id, 1);
      let record = this.#callRecord(run, turnId, call, declaration, envelope, ordinal, 'prepared');
      await this.#appendCall('command.prepared', record, this.#command, 'command');

      const authorization = await port.authorize_command(call, envelope);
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
      record = { ...record, state: 'authorized', grant: immutableClone(authorization.grant) };
      await this.#appendCall('command.authorized', record, this.#command, 'command');
      run = this.#journal.state.runs[run.run_id]!;
      if (run.authorization_epoch !== record.authorization_epoch || this.#deadlineReached(run)) {
        record = { ...record, state: 'skipped', reason: 'authorization fence changed before dispatch' };
        await this.#appendCall('command.skipped', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'authorization fence changed', ordinal + 1);
        return this.#deadlineReached(run) ? 'deadline_exceeded' : 'authorization_revoked';
      }
      record = { ...record, state: 'dispatched' };
      await this.#appendCall('command.dispatched', record, this.#command, 'command');
      await this.#fault('before_command_send');
      if (declaration.effect === 'external') await this.#fault('before_external_commit');
      let outcome;
      try {
        outcome = await port.execute_command(call, envelope, authorization.grant);
      } catch (error) {
        outcome = { kind: 'uncertain' as const, reason: errorMessage(error), safe_to_retry: false as const };
      }
      if (declaration.effect === 'external') await this.#fault('after_external_commit');
      await this.#fault('after_command_send');
      if (outcome.kind === 'uncertain') {
        record = { ...record, state: 'uncertain', reason: outcome.reason };
        await this.#appendCall('command.uncertain', record, this.#command, 'command');
        await this.#skipOutcomeCalls(run, turnId, calls.slice(ordinal + 1), port, 'prior command uncertain', ordinal + 1);
        await this.#projectBlockers(run.objective_id);
        return 'command_uncertain';
      }
      await port.commit_command_receipt({
        version: 1, command: { name: call.name, args: call.args }, envelope,
        receipt: outcome.receipt,
      });
      await port.commit_observation({ version: 1, call_id: call.id });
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
    await this.#fault(`before_journal_write:turn.finished`);
    await this.#journal.commitTurnFinished(this.#turn, {
      event_id: this.#id('event'), objective_id: run.objective_id,
      run_id: run.run_id, turn_id: turnId,
    });
    await this.#fault(`after_journal_sync:turn.finished`);
    return this.#progress.finish_turn({
      version: 1, objective_id: run.objective_id, run_id: run.run_id, turn_id: turnId,
    });
  }

  async #terminalResult(run: RunRecord, reason: StopReason, turns: number): Promise<ExecutionResult> {
    await this.#projectBlockers(run.objective_id);
    const decision = this.#gate.evaluate(run.objective_id);
    const state = reason === 'permission_denied' || reason === 'authorization_revoked'
      ? 'blocked' as const
      : reason === 'cancelled' ? 'cancelled' as const : 'failed' as const;
    const input: KernelTerminalCommitV1 = {
      event_id: this.#id('event'), objective_event_id: this.#id('event'),
      objective_id: run.objective_id, run_id: run.run_id,
      run_state: state, objective_state: state, stop_reason: reason,
      objective_disposition: reason === 'cancelled' || reason === 'authorization_revoked'
        || reason === 'permission_denied' ? 'terminal' : 'retryable',
      expected_journal_seq: decision.evaluated_journal_seq,
      expected_journal_hash: decision.evaluated_journal_hash,
    };
    await this.#fault('before_journal_write:run.terminal');
    await this.#journal.commitKernelTerminal(this.#terminal, input);
    await this.#fault('after_journal_sync:run.terminal');
    return { wake_seq: this.#journal.state.seq, stop_reason: reason, turns };
  }

  async #finishPaused(run: RunRecord, turnId: string, reason: StopReason): Promise<ExecutionResult> {
    await this.#finishTurn(run, turnId);
    return { wake_seq: this.#journal.state.seq, stop_reason: reason, turns: this.#journal.state.runs[run.run_id]!.turn_count };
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

  async #projectBlockers(objectiveId: string): Promise<void> {
    const calls = Object.values(this.#journal.state.kernel_calls_by_call_id);
    const hasReceipt = (callId: string) => this.#journal.state.command_receipts_by_call_id[callId] !== undefined;
    const pending = calls.filter((call) => !hasReceipt(call.call_id)
      && ['prepared', 'authorized'].includes(call.state)).map((call) => call.call_id).sort();
    const uncertain = calls.filter((call) => !hasReceipt(call.call_id)
      && ['dispatched', 'uncertain'].includes(call.state)).map((call) => call.call_id).sort();
    const approvals = Object.values(this.#journal.state.kernel_approvals_by_id)
      .filter((approval) => approval.state === 'requested').map((approval) => approval.approval_id).sort();
    await this.#journal.projectCompletionBlockers(this.#blocker, {
      event_id: this.#id('event'), objective_id: objectiveId,
      pending_ids: pending, uncertain_ids: uncertain, approval_required_ids: approvals,
    });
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

  async #append(
    handle: KernelOutcomeHandle | KernelCommandHandle | KernelControlHandle | KernelRecoveryHandle,
    scope: 'outcome' | 'command' | 'control' | 'recovery',
    draft: KernelEventDraftV1,
  ): Promise<void> {
    await this.#fault(`before_journal_write:${String(draft.payload.type)}`);
    try {
      await this.#journal.commitKernelEvent(handle, scope, draft);
    } catch (error) {
      this.#poisoned = error;
      throw error;
    }
    await this.#fault(`after_journal_sync:${String(draft.payload.type)}`);
  }

  async #fault(point: KernelFaultPoint): Promise<void> {
    await this.#faultHook?.(point);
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
