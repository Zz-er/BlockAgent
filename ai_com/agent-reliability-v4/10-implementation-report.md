# Execution Kernel V1 Implementation Report

Date: 2026-07-14

Status: release review failed; the prior local results below are historical pending a fresh full release-gate pass.

## Delivered release gate

- Production-composition IM Q&A and Organization task scenarios cover cancellation during generation, authorization revocation, uncertain remote delivery reconciliation, trace deletion, distinct Trigger/Run/Delivery identities, trusted completion evidence, exactly-once reply, and zero legacy Task writes.
- Table-driven child processes terminate at provider outcome, command cursor, external commit, local fence, receipt, observation, final delivery, snapshot, and blob publication boundaries. Restart assertions verify durable event order and no duplicate external effect.
- Root `test:all` is exactly `npm run test --workspaces --if-present`.
- CI runs root typecheck and `test:all` on `ubuntu-latest` and `windows-latest`, guards against root data leaks, and uploads failure logs.
- Kernel is the compiled default. The explicit `--execution-kernel=false` compatibility rollback emits a deprecation warning and is retained for one release cycle. Kernel startup failures do not fall back.

## Pre-default evidence

Measured locally before changing the default on Microsoft Windows NT 10.0.19045.0 (AMD64), Node v24.0.0, npm 11.3.0:

| Gate | Result | Duration |
|---|---:|---:|
| Root `npm run typecheck` | 21 workspaces passed | 39.685 s |
| Root `npm run test:all` | 21 workspaces; 105 files; 1,637 tests passed | 222.213 s |
| CLI legacy + opt-in Kernel scenarios | 2 files; 40 tests passed | 68.86 s |
| Execution/Journal child-process baseline | 2 files; 20 tests passed | 41.13 s |

This established both the legacy default and opt-in Kernel gates before the isolated default migration.

## Post-default evidence

Measured locally after the default migration on the same Windows host:

| Gate | Result | Duration |
|---|---:|---:|
| Root `npm run typecheck` | 21 workspaces passed | 39.434 s |
| Root `npm run test:all` | 21 workspaces; 105 files; 1,641 tests passed | 231.324 s |
| CLI production/default scenarios | 1 file; 15 tests passed | 73.43 s |
| Server Organization default-path scenario | 1 file; 2 tests passed | 9.49 s |
| Final child-process crash matrix | 2 files; 33 tests passed | 55.8 s |

The root test totals by workspace suite were: CLI 144, Core 681, Execution 425, Protocol 6, Server 56, Base 54, Focus 27, IM 106, Memory 6, Memory Letta 44, OA 21, Organization Assistant 28, Project Proxy 5, Task Proxy 32, and Turn Log 6. Fifteen workspaces contain 105 test files; six additional workspaces intentionally report no test files under `--passWithNoTests`.

## Platform coverage and limitations

- Local execution was Windows only. No Unix local result is claimed.
- The checked-in CI matrix supplies Windows and Ubuntu execution, but those remote jobs were not run from this local worktree; merge acceptance must require both matrix jobs to pass.
- Production boundary scenarios use real composition and HTTP protocol/service boundaries backed by deterministic local service fixtures, not deployed external IM or Organization services.
- Node 24 emits its current experimental SQLite warning during tests; it is not suppressed.
- Strict Windows durability invokes a native PowerShell/.NET/Win32 helper and adds measurable startup/publication cost. Missing capability or failed verification remains fail closed.
- The legacy rollback is temporary for one release cycle and must not be treated as automatic recovery from Kernel startup errors.
- V1 Kernel admissions cover IM and Organization execution. Direct legacy local/WS message wakes fail explicitly in Kernel mode; they require the documented temporary rollback until that channel has a keyed managed delivery adapter.
