import { describe, expect, it } from 'vitest';

import { ExecutionKernel } from '../src/kernel.js';
import { EXECUTION_FORMAT_VERSION } from '../src/model.js';
import { READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

describe('ExecutionKernel fail-stop faults', () => {
  it('does not dispatch when durable authorization commit fails', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
      fault_hook: (point: string) => {
        if (point === 'after_authorization_before_sync') throw new Error('simulated journal failure');
      },
    });

    await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('simulated journal failure');
    expect(port.calls).not.toContain('execute:call-1');
    expect(Object.values(context.journal.state.runs).some((run) => run.state !== 'running')).toBe(false);
  });

  it('rejects Task 8 events on the generic append lane', async () => {
    const context = await fixture(READ);

    await expect(context.journal.appendEvent({
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: 'journal-1', seq: context.journal.state.seq + 1,
      event_id: 'forged-event', aggregate_id: 'objective-1', causation_id: 'run-forged',
      payload: { type: 'turn.started', turn: {
        version: 1, objective_id: 'objective-1', run_id: 'run-forged', turn_id: 'turn-forged',
        turn_index: 1, state: 'started', authority_fingerprint_sha256: '0'.repeat(64),
        journal_seq: context.journal.state.seq + 1,
      } },
      previous_hash: context.journal.state.hash,
    })).rejects.toThrow('authoritative append capability');
  });
});
