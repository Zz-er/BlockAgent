# BlockAgent Execution Kernel V1

Status: implemented and enabled by default (2026-07-14).

This directory contains the internal architecture, convergence review, implementation plan, and release evidence for the reliable execution work. The Execution Kernel is the privileged execution control plane above the Block Tree and command chokepoint. The Journal is authoritative for recovery; diagnostic traces are read-only and disposable.

## Document map

1. [Current-state audit](./01-current-state-audit.md)
2. [Reference research](./02-reference-research.md)
3. [Target architecture](./03-target-architecture.md)
4. [Execution and context](./04-execution-and-context.md)
5. [Debugging and observability](./05-debugging-and-observability.md)
6. [Evaluation and roadmap](./06-evaluation-and-roadmap.md)
7. [Convergence review](./07-convergence-review.md)
8. [Execution Kernel architecture](./08-execution-kernel-architecture.md)
9. [Implementation plan](./09-implementation-plan.md)
10. [Implementation report](./10-implementation-report.md)

## Default behavior

`loadConfig()` now enables the Kernel unless an operator explicitly selects the temporary legacy rollback. The interactive CLI defaults to execution instance `default`. `block-agent-serve --name <id>` uses `<id>` as the default execution instance. Organization scope resolves from explicit flags/config, `BLOCK_AGENT_EXECUTION_ORGANIZATION_ID`, `ORGANIZATION_NODE_ORGANIZATION_ID`, then `organization-default`.

Explicit configuration remains available:

```json
{
  "execution_kernel": {
    "enabled": true,
    "instance_id": "agent-a",
    "organization_id": "org-a"
  }
}
```

Kernel startup fails closed for invalid IDs or Organization scope mismatch, unsupported or unverifiable directory durability, corrupt or incompatible Journals, unavailable configured authority, and invalid authority credentials/scope. Startup does not fall back to legacy execution.

## Runtime and diagnostics

The authoritative runtime path differs only because Server nests each named instance under its storage root:

```text
CLI:    <root>/.block-agent/execution/<instance_id>/
Server: <root>/<name>/.block-agent/execution/<instance_id>/
```

It contains the hash-chained Journal, writer lock, snapshots, and content-addressed context blobs. Diagnostic trace data under app storage is not recovery authority and may be deleted without changing execution recovery.

The Server exposes authenticated, read-only execution queries for objectives, runs, turns, commands, and contexts when `BLOCK_AGENT_EXECUTION_QUERY_TOKEN` is configured. The API has no replay, mutation, or arbitrary-command endpoint. Query cursors are bound to the instance, organization, filter, and snapshot cursor.

## Organization authority

Organization Node owns business task state. The Kernel owns Objective/Run state and accepts completion only through trusted, scoped evidence. Organization task mutation uses keyed reservation, immutable request digests, authenticated status lookup, and no-expiry reconciliation. The legacy Task app is not written by Kernel Organization scenarios.

Authority configuration is environment-only for credentials. Enabling `ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED` requires the evidence key, authority and mutator credentials, Organization/scope, and valid mutation/reconciliation URLs. Incomplete or invalid authority configuration rejects startup.

## Migration and rollback

The compatibility rollback is retained for one release cycle:

```text
--execution-kernel=false
BLOCK_AGENT_EXECUTION_KERNEL=false
{"execution_kernel":{"enabled":false}}
```

Both production entry points print a deprecation warning when rollback is selected. The switch is explicit; Kernel startup errors never activate it automatically.

V1 managed admissions are the IM and Organization paths. A direct legacy `messages.ingest` wake is rejected explicitly in Kernel mode and is never executed as a hidden fallback. Operators that still require the legacy local/WS message loop must select the temporary rollback during its compatibility cycle.

## Windows durability

Windows publication uses the built-in strict parent-directory flush helper. Production requires `powershell.exe`, .NET `Add-Type` support, Win32 `CreateFileW`/`FlushFileBuffers`, and ACLs that permit a directory handle with `FILE_ADD_SUBDIRECTORY`. A missing helper, denied handle, timeout, or failed flush rejects startup/publication rather than claiming durability.

Unix-compatible runners use directory file handles and `fsync`. The cross-platform child-process matrix runs in CI on `windows-latest` and `ubuntu-latest` with Node 24.

## Verification

From the repository root:

```text
npm ci
npm run typecheck
npm run test:all
npm exec --workspace @block-agent/execution -- vitest run test/kernel_child.test.ts test/journal_child.test.ts
git diff --check
```

The exact Task 12 release evidence and limitations are recorded in [10-implementation-report.md](./10-implementation-report.md).
