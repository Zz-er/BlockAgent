# Execution Kernel V1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a durable, deterministic single-agent Execution Kernel that owns admission, run lifecycle, receipts, recovery, completion gating, and safe final delivery without moving domain behavior out of BlockApps.

**Architecture:** Core separates model generation from command execution. `@block-agent/execution` commits the complete proposed turn before invoking one managed command at a time through Core, and persists a versioned hash-chained Journal plus atomic snapshots. Domain BlockApps normalize Objective admissions, attest evidence, and provide idempotent/reconcilable external adapters.

**Tech Stack:** TypeScript 5.7, Node.js 24 filesystem/crypto APIs, Vitest 2, npm workspaces, existing BlockAgent Core/CLI/Server.

## Global Constraints

- `packages/core` keeps zero runtime dependencies and never imports `@block-agent/execution`.
- Kernel contains no IM, OA, Task, File, Git, organization-role, or recipient-selection business logic.
- Every production behavior is introduced by a focused failing test observed before implementation.
- Journal authorization is durable before reducer publication, command dispatch, next turn, or terminal publication.
- V1 supports one process writer, one Agent, and one active Run per Objective.
- Kernel invocation is denied unless a command explicitly declares `kernel` plus its exact capability.
- V1 external commands must support a stable idempotency key and status reconciliation.
- Existing callers retain legacy mode until the final acceptance task flips the default.
- Diagnostic trace failure never changes run state.
- Legacy Task Service receives no new writes.

## File Map

```text
packages/core/src/runtime/execution_contract.ts   Generation, invocation, observation ports
packages/core/src/runtime/agent_runtime.ts        Legacy exits and separated generation path
packages/core/src/core/{types,policy,operations}.ts  Envelope and fail-closed Kernel lane
packages/core/src/app/{types,registry}.ts          Managed adapter declarations and routing
packages/execution/src/model.ts                    Versioned admissions/events/receipts
packages/execution/src/{journal,jsonl_journal}.ts  Reducer and durable store
packages/execution/src/{progress,completion}.ts    Evidence tracking and gate
packages/execution/src/kernel.ts                   Admission and run state machine
packages/execution/src/query.ts                    Read-only query port
apps/im_proxy/src/manifest.ts                      Idempotent delivery/reconciliation adapter
apps/organization_assistant/src/{client,manifest}.ts Managed task adapter
apps/task_proxy/src/manifest.ts                    Read-only legacy migration
packages/cli/src/{types,launch}.ts                 Composition root
packages/server/src/{execution_query,session_host,ws_transport}.ts  Debug API
```

---

## Task 1: Deterministic Legacy Loop Exits

**Files:** `packages/core/src/runtime/agent_runtime.ts`, `packages/core/src/core/types.ts`, `packages/core/test/runtime_exit_semantics.test.ts`, existing turn/commands tests.

**Produces:** `RuntimeStopReason`; `WakeResult { wake_seq, stop_reason, turns }`; `on_wake(): Promise<WakeResult>`.

- [ ] Write a failing test with `[reply(end_turn), destructive_call]` and `[yield, destructive_call]`; verify the second call currently runs.
- [ ] Stop tool-call iteration immediately on reply/yield while preserving existing approval short-circuit behavior.
- [ ] Write failing tests showing max-turn and second-stall exits lack structured reasons; implement explicit results for every exit.
- [ ] Write a failing test showing commands-only feedback survives after the corrective render; clear it immediately after that render.
- [ ] Run `npm test -w @block-agent/core -- runtime_exit_semantics.test.ts commands_only.test.ts turn_channel.test.ts`, then full Core tests.
- [ ] Commit `fix(core): make runtime exits deterministic`.

## Task 2: Separate Generation from Command Execution

**Files:** `packages/core/src/runtime/execution_contract.ts`, `packages/core/src/runtime/agent_runtime.ts`, `packages/core/test/execution_port.test.ts`.

**Produces:** neutral `ObjectiveAdmissionV1`/`ObjectiveAdmissionPort`; `ExecutionPort.generate_turn`, `authorize_command`, `execute_command`, `reconcile_command(call, envelope)`, `commit_observation`; `ProposedTurn`; optional `ExecutionDriver`.

- [ ] Write a failing test proving `generate_turn` returns ordered proposed calls while no command handler has run.
- [ ] Extract render/provider/extract into `generate_turn`; keep legacy `runTurn` as an adapter that executes returned calls.
- [ ] Write a failing recording-driver test proving Kernel mode receives proposals and Core does not run its legacy loop.
- [ ] Implement optional driver delegation and preserve re-entrant admission relatching by durable admission ID.
- [ ] Test driver failure restores only ephemeral Core busy state; it must not invent a durable terminal.
- [ ] Run focused tests plus Core full suite; commit `feat(core): separate turn generation from effects`.

## Task 3: Versioned Execution Model and Atomic Admission

**Files:** new `packages/execution/{package.json,tsconfig.json,vitest.config.ts}`, `src/{model,journal,index}.ts`, `test/{reducer,admission}.test.ts`, root `package-lock.json`.

**Produces:** closed V1 event envelope and reducer consuming Core's neutral `ObjectiveAdmissionV1`; `TriggerRecord`; `ExecutionJournal.admit()`.

- [ ] Add package metadata, then failing tests for atomic first Objective+Trigger admission, later Trigger acceptance, transport redelivery dedupe, deterministic IDs, integer source-revision monotonicity, compatible requirement union, requirement conflict rejection, one active Run, and terminal immutability.
- [ ] Implement event types with `format_version`, aggregate/causation IDs, sequence, previous hash and hash.
- [ ] Implement serialized `admit()` as one `objective.admitted` append plus reducer publication; never emit split accepted/created events.
- [ ] Add compatibility tests: supported minor upcast succeeds; unknown major and illegal transition fail closed.
- [ ] Run execution tests and root typecheck; commit `feat(execution): define versioned objective model`.

## Task 4: Durable Journal, Snapshot, Lock, and Blob Store

**Files:** `packages/execution/src/{jsonl_journal,blob_store}.ts`, `packages/execution/test/{jsonl_journal,journal_child,blob_store}.test.ts`.

**Produces:** `JsonlExecutionJournal.open`; `ContextBlobStore.put/get`; injectable `JournalIo` fault seam.

- [ ] Write failing temp-directory tests for checked full writes, datasync-before-publication, exclusive writer lock, reopen replay, hash chain, and incompatible journal ID.
- [ ] Implement canonical JSON, SHA-256 chain, full-write loop, datasync, and single-writer lock in the Journal rather than CLI.
- [ ] Write failing snapshot tests for temp write/sync/rename/parent-directory sync, snapshot cursor/hash validation, invalid snapshot fallback, and non-tail corruption fail-start.
- [ ] Add child-process kill tests for torn tail, kill after remote append before sync acknowledgement, and snapshot rename phases.
- [ ] Add content-addressed context blobs with hash/length validation and no plaintext credential fixture.
- [ ] Run package tests; commit `feat(execution): persist crash-consistent execution journal`.

## Task 5: Managed Invocation Envelope and Adapter Boundary

**Files:** `packages/core/src/app/{types,registry}.ts`, `packages/core/src/core/{types,operations}.ts`, `packages/core/src/runtime/execution_contract.ts`, tests `managed_invocation.test.ts`, `managed_adapter.test.ts`.

**Produces:** `InvocationEnvelopeV1`; `ManagedCommandDeclaration`; readonly-query/external-effect adapter routing; managed invoke outcome.

- [ ] Write failing tests proving managed metadata reaches a separate adapter entry while legacy `invoke` compatibility remains intact.
- [ ] Add managed declaration/routing; allow only audited readonly queries or external adapters and reject nested writes.
- [ ] Write failing tests proving managed adapters cannot return BlockOps/state deltas and legacy write handlers cannot be invoked by Kernel.
- [ ] Add file/store/outbox fixtures classified external; reject registration unless they provide keyed reservation, immutable digest, status lookup and no-expiry semantics.
- [ ] Write recovery tests proving persisted readonly queries re-execute with the same call ID/incremented attempt, while external calls use reconciliation; `not_found` after external dispatch maps to unknown and the persisted proposed call routes lookup after restart.
- [ ] Run Core full suite; commit `feat(core): add managed command adapter boundary`.

## Task 6: Durable Observation and Context Projection

**Files:** `packages/execution/src/observation.ts`, Core execution adapter, `apps/base/src/manifest.ts`, CLI launch wiring; tests in execution/Core/base.

**Produces:** `ObservationCommitPort`; `observation.receipt_committed`; recoverable projection built only from Journal.

- [ ] Write a failing barrier test: command returns, but next generation cannot begin until observation append and datasync resolve.
- [ ] Implement bounded, redacted observation serialization and commit; arbitrary `CommandResult.data` is not completion evidence.
- [ ] Write a restart test proving observation projection rebuilds without the old asynchronous `base.record` memory.
- [ ] Make trace/base recent subscription diagnostic-only; inject a throwing trace sink and prove execution/recovery is unchanged.
- [ ] Run affected suites; commit `feat(execution): make command observations recoverable`.

## Task 7: Progress and Objective-Scoped Completion

**Files:** `packages/execution/src/{progress,completion}.ts`, tests `progress.test.ts`, `completion.test.ts`.

**Produces:** `ProgressTracker.finish_turn(evidence[])`; `CompletionGate.evaluate`; `AttestedEvidenceV1`.

- [ ] Write failing tests for each allowed evidence type and duplicate fingerprint/version not counting twice across turns.
- [ ] Implement deterministic evidence keys and exactly two consecutive finished turns with no novel evidence.
- [ ] Write failing tests rejecting cross-objective, stale-version, wrong-subject, untrusted-issuer, wrong-requirement and arbitrary command-data evidence.
- [ ] Implement mechanical matching of all provenance fields and blockers for pending/uncertain/approval work.
- [ ] Run execution tests; commit `feat(execution): attest progress and completion evidence`.

## Task 8: Kernel Run Loop, Budgets, and Recovery

**Files:** `packages/execution/src/kernel.ts`, tests `kernel_turns.test.ts`, `kernel_recovery.test.ts`, `kernel_faults.test.ts`.

**Produces:** `ExecutionKernel` implementing `ExecutionDriver`, explicit pause/resume/cancel/reconcile APIs.

- [ ] Write a failing happy-path test asserting: admission, run start, turn start, complete outcome commit, per-call prepared/authorized-durable/dispatched/command receipt/observation receipt, next turn.
- [ ] Implement the smallest loop satisfying that order.
- [ ] Add failing tests for max turns, max commands, deadline, no progress, approval requested/resolved, cancellation and authorization revocation; preflight must persist approval before authorized/dispatched. Cancel/revoke/deadline stop new dispatch but cannot become terminal while an external call is unresolved.
- [ ] Add recovery tests for every outcome call cursor, prepared-only, dispatched-without-receipt, receipt-without-observation, uncertain reconciliation, and terminal immutability.
- [ ] Add fault hooks before/after authorization sync and dispatch, every journal write/sync, command send, external commit, authorization-epoch check, timeout, receipt and observation; use process termination for durable ambiguity tests. Journal write/sync failure must fail-stop without publishing a fictional terminal.
- [ ] Run execution tests; commit `feat(execution): implement durable kernel run loop`.

## Task 9: Fail-Closed Kernel Policy and Safe Delivery

**Files:** Core policy/types/app types, `apps/im_proxy/src/manifest.ts`, related tests, execution `final_delivery.test.ts`.

**Produces:** explicit Kernel policy lane; restart-safe `DeliveryBindingResolver`; `BoundDeliveryHandle.deliver/reconcile`; IM keyed send/status lookup.

- [ ] Write failing policy tests proving Kernel cannot call capability-free or ordinary commands unless manifest explicitly lists Kernel and exact capability.
- [ ] Add `reply:current_trigger` and the fail-closed Kernel rule without changing user/agent/app lanes.
- [ ] Add failing IM tests for atomic key reservation, immutable request-digest binding, same-key/different-payload rejection, linearizable immutable terminal lookup, no V1 expiry, and missing-record remaining uncertain.
- [ ] Implement a composition-bound delivery handle with no target argument; preserve text bytes.
- [ ] Test prepared/dispatched/uncertain/reconcile lifecycle and exact completion order: delivery receipt, gate, Run terminal, Objective terminal.
- [ ] Run Core, IM and execution tests; commit `feat(execution): deliver final responses exactly once`.

## Task 10: Organization Admission and Task Authority Migration

**Files:** `apps/im_proxy/src/manifest.ts`, `apps/organization_assistant/src/{client,manifest}.ts`, `apps/task_proxy/src/manifest.ts`, CLI wiring, app tests and execution integration tests.

**Produces:** Organization admission/verifier adapter; keyed task operations/status lookup; legacy Task write denial.

- [ ] Write failing tests mapping IM, Organization Node task event and scheduled scan for one business object to one canonical Objective.
- [ ] Add domain-owned admission and trusted evidence verifier; Kernel receives only normalized opaque contracts.
- [ ] Add Organization Node idempotency/status APIs with the same reservation/digest/retention contract and tests for remote commit before local receipt.
- [ ] Write a failing test proving legacy `task_proxy.add/assign/update/complete` still writes; replace writes with explicit read-only migration errors.
- [ ] Run organization/task/CLI/execution tests; commit `feat(apps): make organization node the task authority`.

## Task 11: Composition and Read-Only Debug API

**Files:** `packages/cli/{package.json,src/types.ts,src/launch.ts,test/execution_kernel_launch.test.ts}`, `packages/server/{package.json,src/execution_query.ts,src/session_host.ts,src/ws_transport.ts,test/execution_query.test.ts}`, protocol types/tests, lockfile.

**Produces:** `LaunchedAgent.execution_query`; opt-in config; five HTTP queries with Journal cursors.

- [ ] Write failing CLI tests for opt-in Kernel assembly, one runtime directory per instance, query port exposure, restart reuse, and legacy default.
- [ ] Wire Journal/Kernel/adapters at the composition root; Server depends only on `ExecutionQueryPort` contract.
- [ ] Implement a native Windows strict parent-directory durability adapter behind the trusted `JournalIo` and Blob Store I/O contracts; unsupported or unverifiable durability remains fail-closed.
- [ ] Write failing application-service and HTTP tests for objective/run/turn/command/context queries, pagination, request IDs, 404, corrupted blob and redaction.
- [ ] Add protocol frames and routes in `ws_transport.ts`; expose no mutation/replay/arbitrary-command endpoint.
- [ ] Run CLI, Server, Protocol and Execution suites; commit `feat(server): expose execution kernel diagnostics`.

## Task 12: Real Scenarios, CI, and Default Migration

**Files:** execution scenario tests, root `package.json`, `.github/workflows/ci.yml`, v4 README, `10-implementation-report.md`.

**Produces:** release gate only; Kernel becomes default only in the final green step.

- [ ] Add real IM Q&A and Organization Node task scenarios, including authorization revocation, uncertain reconciliation, trace deletion, Trigger/Run/Delivery separation and proof of zero legacy Task writes.
- [ ] Add a table-driven child-process crash matrix on Windows and Unix for provider outcome, each call cursor, external commit window, local fence, observation, delivery and snapshot phases.
- [ ] Add `test:all` as `npm run test --workspaces --if-present`; update CI to run typecheck and `test:all`.
- [ ] Run `npm run typecheck` and `npm run test:all`; record exact workspace/test counts and limitations.
- [ ] Only after all gates are green, change default from legacy to Kernel; rerun CLI/Server real scenarios and all-workspace verification.
- [ ] Commit `test: verify and enable execution kernel v1`.

## Review Gates

1. Before Task 1, architecture, reliability, and test-plan reviewers must report no Critical or Important finding.
2. After each task, an independent reviewer returns separate spec-compliance and code-quality verdicts; all Critical/Important findings are fixed and re-reviewed.
3. Managed external commands cannot ship without real idempotency and reconciliation adapter tests.
4. Kernel cannot become default before the Windows and Unix child-process crash matrices, observation barrier, terminal order, real IM delivery, Organization Node authority, and all-workspace tests pass.
5. Final whole-branch review compares the branch against its merge base and is followed by clean-process verification.
