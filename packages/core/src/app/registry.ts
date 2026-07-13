/**
 * app/registry.ts — the App framework runtime (impl-render owned).
 *
 * One class, three faces. `AppRegistry` installs/uninstalls BlockApps and ALSO
 * implements the two decoupling-seam interfaces declared in app/types.ts:
 *   - `CommandRegistry` — Operations routes authorized commands through it.
 *   - `BuilderRegistry` — Renderer resolves a block's owner builder + cache_tier
 *     through it.
 * core never imports this file; it imports the interfaces. This breaks the
 * core↔app cycle (see ARCHITECTURE.md "Dependency rules").
 *
 * Authoritative design: ai_com/block-agent-architecture-v3.1.md
 *   §3.1 BlockName namespace · §5 AppManifest/AppContext · §5.3 bootstrap +
 *   collision · §5b trust split · §7 BuilderRegistry · §16 invariants.
 *
 * House style (§0.5): the extension unit is `BlockApp`; satellites stay short
 * (`AppManifest`/`AppContext`/`AppRegistry`). Block-world nouns get the `Block`
 * prefix; actors get role names.
 */

import type {
  Block,
  BlockName,
  BlockOp,
  BlockView,
  CacheTier,
  InputDescriptor,
  InvokerContext,
  WakeEvent,
} from '../core/types.js';
import type {
  AppContext,
  AppEvent,
  AppManifest,
  AppRegistry as AppRegistryContract,
  AppTrust,
  Builder,
  BuilderManifest,
  BuilderRegistry,
  CommandManifest,
  CommandRegistry,
  CommandResult,
  InstallResult,
  JsonSchema,
  ManagedCommandDeclaration,
  ManagedCommandCatalogEntry,
  SystemAgentHandle,
  TokenBudget,
} from './types.js';
import type {
  CommandReceipt,
  InvocationEnvelopeV1,
  InvocationOutcome,
  ReconciliationOutcome,
} from '../runtime/execution_contract.js';
import type { ContractDef } from './contracts.js';
import { effectiveTrust, resolveHost } from './host.js';
import { assertStateWithinQuota } from './state_quota.js';
import { makeGenericProjectionBuilder } from '../apps/_projection.js';
import type { AppHost } from './app_host.js';
import { InProcessHost } from './in_process_host.js';
import { current_chain_trust } from '../core/taint.js';
import {
  executeManagedCommand,
  reconcileManagedCommand,
  snapshotManagedCatalogEntry,
  validateManagedCommand,
} from './managed.js';
import type { LockedManagedCommand } from './managed.js';

// ============================================================================
// Capability ceiling (INV #19 — O(1) set-membership, injected seam)
// ============================================================================

/**
 * Trust level of an App's authorship — drives the capability ceiling. `'trusted'`
 * is the built-in + audited in-process lane (the ceiling is the full capability
 * set; built-ins all pass). `'agent_authored'` is the untrusted cross-process
 * sandbox lane (UH-2, §5b / §3.8): its ceiling EXCLUDES the escalation caps
 * (cred:read_blob / block:delete_physical / block:modify_pinned), so a sandboxed
 * App that declares one is REJECTED at install (no longer report-only).
 */
export type AppTrustLevel = 'trusted' | 'agent_authored';

/**
 * Map a manifest's `AppTrust` (`'trusted'|'sandboxed'`) to the authorship
 * `AppTrustLevel` (`'trusted'|'agent_authored'`) the ceiling reasons about: a
 * `sandboxed` (untrusted, cross-process) App is `agent_authored`; everything else
 * (including an absent trust) is `trusted`. Centralized so the one place that wires
 * the two trust vocabularies together is auditable (UH-2 §3.8).
 */
function ceilingTrustLevel(trust: AppTrust | undefined): AppTrustLevel {
  return effectiveTrust(trust) === 'sandboxed' ? 'agent_authored' : 'trusted';
}

// ============================================================================
// Errors (§5.2 / DR-25)
// ============================================================================

/**
 * Thrown by `set_state` when a state transition breaches the App's
 * `state_schema`: a non-JSON value (function / class instance / Block ref /
 * credential-shaped field) or a value that does not match the declared schema
 * (INVARIANT #14). The runtime treats this as fatal for the App and unloads it.
 */
export class AppStateViolation extends Error {
  constructor(
    message: string,
    readonly app_id: string,
    readonly path: string,
  ) {
    super(`AppStateViolation[${app_id}] at ${path}: ${message}`);
    this.name = 'AppStateViolation';
  }
}

/** Thrown when an App declares an illegal manifest (e.g. owner='agent', INV #4). */
export class AppManifestError extends Error {
  constructor(message: string, readonly app_id: string) {
    super(`AppManifestError[${app_id}]: ${message}`);
    this.name = 'AppManifestError';
  }
}

/**
 * Thrown by install() when an UNTRUSTED (sandboxed / `agent_authored`) App declares
 * a capability outside its ceiling (UH-2 §3.8 — the ceiling is now REAL, not
 * report-only). A trusted App never trips this (its ceiling is the full set); the
 * destructive trio (cred:read_blob / block:delete_physical / block:modify_pinned)
 * is exactly what the sandboxed ceiling excludes and what makes the install fail
 * closed — an untrusted App that asks for escalation does not load at all.
 */
export class AppCapabilityCeilingError extends Error {
  constructor(
    message: string,
    readonly app_id: string,
    /** The declared capability names that fell outside the ceiling. */
    readonly violations: readonly string[],
  ) {
    super(`AppCapabilityCeilingError[${app_id}]: ${message}`);
    this.name = 'AppCapabilityCeilingError';
  }
}

/**
 * Thrown by install() when admitting this App would push the sum of declared
 * `render_ceiling_bytes` over the dashboard render reserve `R` (§9.2 ① / §9.4 #2).
 * The check runs alongside the capability-ceiling check and throws BEFORE the App is
 * recorded (`apps.set`), so a rejected install leaves ZERO registry/index residue —
 * the budget can never be transiently overcommitted. Carries the offending App's own
 * ceiling, the already-committed sum, and the reserve, for tests + operator telemetry.
 */
export class AppRenderReserveError extends Error {
  constructor(
    readonly app_id: string,
    /** This App's declared render_ceiling_bytes. */
    readonly app_ceiling: number,
    /** Σ render_ceiling_bytes over the apps ALREADY installed (before this one). */
    readonly committed: number,
    /** The dashboard render reserve R (the injected ceiling on the sum). */
    readonly reserve: number,
  ) {
    super(
      `AppRenderReserveError[${app_id}]: render_ceiling_bytes ${app_ceiling} would push ` +
        `the dashboard reserve to ${committed + app_ceiling} bytes, over the ${reserve}-byte ` +
        `budget (R) — install rejected (fail-closed, §9.2)`,
    );
    this.name = 'AppRenderReserveError';
  }
}

/** Thrown on a dependency cycle in `depends_on` at bootstrap (§7.3 #3). */
export class AppDependencyCycleError extends Error {
  constructor(readonly cycle: string[]) {
    super(`App dependency cycle: ${cycle.join(' -> ')}`);
    this.name = 'AppDependencyCycleError';
  }
}

// ============================================================================
// §5.2 / §16 #14 — App state schema validation (the set_state Proxy guard)
// ============================================================================

/**
 * Validate one App-state value against the JSON-serializable allow-list
 * (INVARIANT #14, DR-25). We reject the whole class of escalation backdoors:
 * functions, class instances (anything with a non-plain prototype, e.g. a Block
 * or a credential holder), symbols, bigint. Only string / number / boolean /
 * null / plain array / plain object are allowed, recursively.
 *
 * `state_schema` shape is opaque to the contract (JsonSchema = Record); we apply
 * a structural type guard plus, when the schema declares a `properties` map,
 * a shallow key/required check. The point is to slam the door on non-JSON
 * payloads — full JSON-Schema keyword coverage is out of scope for v3.0.
 */
function assertJsonSerializable(
  value: unknown,
  app_id: string,
  path: string,
  seen: WeakSet<object>,
): void {
  if (value === null) return;
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return;
  if (t === 'function')
    throw new AppStateViolation('functions are not allowed in App state', app_id, path);
  if (t === 'symbol')
    throw new AppStateViolation('symbols are not allowed in App state', app_id, path);
  if (t === 'bigint')
    throw new AppStateViolation('bigint is not allowed in App state', app_id, path);
  if (t === 'undefined')
    throw new AppStateViolation('undefined is not allowed in App state', app_id, path);

  // From here `value` is an object.
  const obj = value as object;
  if (seen.has(obj))
    throw new AppStateViolation('circular reference in App state', app_id, path);
  seen.add(obj);

  if (Array.isArray(obj)) {
    obj.forEach((el, i) => assertJsonSerializable(el, app_id, `${path}[${i}]`, seen));
    seen.delete(obj);
    return;
  }

  // A plain object has Object.prototype or a null prototype. Anything else is a
  // class instance (Block, Date, Map, a credential holder, …) → reject.
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null)
    throw new AppStateViolation(
      'class instances (Block ref / Date / Map / credential holder / …) are not allowed in App state',
      app_id,
      path,
    );

  for (const [k, v] of Object.entries(obj)) {
    assertJsonSerializable(v, app_id, path === '' ? k : `${path}.${k}`, seen);
  }
  seen.delete(obj);
}

/**
 * Shallow structural check against a JsonSchema's `properties`/`required`, when
 * present. Deliberately lenient: unknown schema keywords are ignored; the
 * heavy lifting is the JSON-serializable guard above. Throws AppStateViolation
 * on a missing required key.
 */
function assertMatchesSchema(
  value: unknown,
  schema: JsonSchema,
  app_id: string,
): void {
  const required = schema['required'];
  if (
    Array.isArray(required) &&
    (typeof value !== 'object' || value === null || Array.isArray(value))
  ) {
    throw new AppStateViolation('state must be an object to satisfy schema', app_id, '');
  }
  if (Array.isArray(required) && typeof value === 'object' && value !== null) {
    const keys = new Set(Object.keys(value as Record<string, unknown>));
    for (const key of required) {
      if (typeof key === 'string' && !keys.has(key))
        throw new AppStateViolation(`missing required state key '${key}'`, app_id, key);
    }
  }
}

// ============================================================================
// Reserved namespaces (owned by the runtime, never assignable to an App)
// ============================================================================

/**
 * App ids the runtime owns and no installed App may occupy. `core` is reserved
 * for Operations' low-level primitives, which pass through PolicyEngine under
 * reserved full-names `core.find` / `core.read` / `core.create` / `core.update`
 * / `core.delete` / `core.move` (impl-core). Commands use a DOT and block names
 * a COLON, so `core.*` (commands) and `core:*` (any blocks) live in the same
 * reserved id. `runtime` is reserved for the runtime's own system blocks (e.g.
 * `runtime:commands_only_feedback`, §3.1) which the runtime writes straight into
 * the tree via `Operations.apply`; a third-party App with id `runtime` would
 * shadow that system namespace. install() auto-renames any App that asks for a
 * reserved id.
 */
const RESERVED_APP_IDS: ReadonlySet<string> = new Set(['core', 'runtime']);

// ============================================================================
// §3.1 — name helpers (namespace split for O(1) owner resolution)
// ============================================================================
//
// Note on BlockName splitting: the owner-builder index here is keyed by the
// EXACT full block name (O(1), INV #3), so the registry never needs to split a
// `<app_id>:<name>` to find an owner. Where an App id must be derived from a
// block name (e.g. the Renderer's per-App config lookup), the split is on the
// FIRST colon — the same convention as impl-core's exported
// BlockTree.split_block_name, so `mcp:srv:tool` → app=`mcp` on both sides.

/** Split a `<app_id>.<command>` command full name at the FIRST dot. */
function splitCommandName(full_name: string): { app_id: string; command: string } {
  const idx = full_name.indexOf('.');
  return idx < 0
    ? { app_id: full_name, command: '' }
    : { app_id: full_name.slice(0, idx), command: full_name.slice(idx + 1) };
}

/**
 * The CONVENTION state slot a CHILD-PROCESS contract provider pushes its cached contract
 * scalars into (UH-2 §3.6, A-minimal). `state.__contracts__` is a map `contract → scalar`:
 * the child, when active for its own reasons, computes a contract's value and `set_state`s
 * it here (framed back to the core-side cell via write_app_cell); consume-refresh reads it
 * SYNCHRONOUSLY (no fork/RPC). A convention — NOT a manifest field — so a provider opts in
 * simply by writing the slot; nothing to declare (anti-gold-plating). Exported so a
 * provider/test references the same key (no drift). The `__`-fenced name avoids collision
 * with ordinary state fields.
 */
export const CONTRACT_CACHE_SLOT = '__contracts__' as const;

/**
 * Read a dot-path (`a.b.c`) into a JSON state object; `undefined` if any hop is missing
 * (UH-2 §3.6 pull-from-cache). An empty path returns the whole state. Pure + O(depth).
 */
function readStatePath(state: unknown, path: string): unknown {
  if (path === '') return state;
  let cur = state;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

// ============================================================================
// Internal install record — one live App instance + its registered surface.
// ============================================================================

interface AppInstance {
  /** Final installed id (may differ from manifest.id after a collision rename). */
  readonly id: string;
  readonly manifest: AppManifest;
  /** Live runtime handle handed to builders/commands/lifecycle hooks. */
  readonly ctx: AppContext;
  /**
   * Carrier abstraction owning this App's AppContext (UH-1 AppHost, impl-spec §3.2).
   * For the in-process carrier `host.current_context()` returns this same `ctx`
   * synchronously — so `get_app_context` (and thus the render path) is unchanged.
   * Holding the host here lets `get_app_context` resolve through the carrier without
   * the registry branching on kind; a future child-process carrier (UH-2/SS3) slots
   * in here unchanged. `ctx` is retained as a direct field because in-process
   * install/uninstall/route paths legitimately reference the live instance directly.
   */
  readonly host: AppHost;
  /** Mutable backing store for `ctx.state`. */
  state: unknown;
  /**
   * The LIVE state cell the AppContext's `state` getter / `set_state` read & write
   * (the same object closed over in `makeContext`). Held here so the registry can
   * authoritatively write it for a CHILD-PROCESS app (which has no in-process
   * set_state proxy): `write_app_cell` validates + assigns `cell.state`, and the
   * render/pull path reading `get_app_context(id).state` sees it. (`state` above is a
   * one-time snapshot at construction; `cell.state` is the live value.)
   */
  readonly cell: { state: unknown };
  /** Built CommandManifests, keyed by bare command name. */
  readonly commands: Map<string, CommandManifest>;
  /** Audited managed records, separate from ordinary command manifests. */
  readonly managed: Map<string, LockedManagedCommand>;
  /** Built BuilderManifests this App owns. */
  readonly builders: BuilderManifest[];
  /** Event subscriptions registered via ctx.on, keyed by topic. */
  readonly subscriptions: Map<string, Array<(e: AppEvent) => void>>;
}

// ============================================================================
// AppRegistry — installer + CommandRegistry + BuilderRegistry (one class)
// ============================================================================

/**
 * One class, three faces. The wave-2 contract gives the registry interfaces
 * distinct, self-describing method names (`resolve_command` /
 * `resolve_builder` / `list_builders`, vs AppRegistry's `list`), so a single
 * class can `implements AppRegistry, CommandRegistry, BuilderRegistry` directly
 * with no collision. core/operations.ts holds it typed as `CommandRegistry`,
 * core/renderer.ts as `BuilderRegistry` — depending only on the INTERFACES,
 * never on this class (the core↔app decoupling seam, §5.3).
 */
export class AppRegistry
  implements AppRegistryContract, CommandRegistry, BuilderRegistry
{
  /** Installed Apps keyed by final installed id. */
  private readonly apps = new Map<string, AppInstance>();

  /** Static composition-root authority, snapshotted before App factories run. */
  private readonly managedCatalog = new Map<string, LockedManagedCommand>();

  /** Installed managed routes, never exposed through resolve_command(). */
  private readonly managedCommands = new Map<string, LockedManagedCommand>();

  /**
   * O(1) owner-builder index: block-name app_id prefix → that App's builders by
   * their declared output name. INVARIANT #3: at most one owner per block name.
   */
  private readonly ownerByBlockName = new Map<BlockName, BuilderManifest>();

  /**
   * System builders that belong to NO installed App (R-5 / B1): the runtime's own
   * bookkeeping builder is registered here via `registerSystemBuilder`. Their outputs
   * also live in `ownerByBlockName` (so `resolve_builder` / `tier_of` /
   * `seedProjectionBlocks` see them); this array exists so `list_builders` can include
   * them too (it otherwise enumerates only installed Apps). Insertion order is
   * preserved and appended deterministically after the App builders.
   */
  private readonly systemBuilders: BuilderManifest[] = [];

  /** Per-App config injected into BuildContext.config in place of process.env. */
  private readonly configs = new Map<string, Readonly<Record<string, string>>>();

  /**
   * Contract registry: contract NAME → its `ContractDef` (§3.2). The boot registers
   * the built-in contracts (app/contracts.ts MESSAGE_COUNT / TASK_COUNT) plus any
   * App-declared ones here, so the assemble-time check (R-1) can resolve a
   * `provides.contract` string to the contract's `output_schema` and compare it
   * against the via command's `result_schema`. Keeping this on the registry (not a
   * boot-side param) keeps the registry the single owner of contract derivation
   * (F3). Empty by default → an App that declares no `provides`/`consumes` runs
   * exactly as before (no new warnings), so existing installs are unaffected.
   */
  private readonly contracts = new Map<string, ContractDef>();

  /**
   * Capability ceiling resolver: given a trust level, return the set of capability
   * NAMES that authorship level is allowed to declare on its commands/builders.
   * install() checks every declared capability against this set; a capability
   * outside the ceiling is reported as a warning in InstallResult.warnings (v1 is
   * report-only — it does NOT reject, since built-in apps all pass; the seam is
   * built so the follow-up agent_authored lane can tighten to reject).
   *
   * Injected (like the other registry seams: commandRouter / wakeHook / blockReader),
   * so the engine stays decoupled and the check is O(1) set-membership (INV #19).
   * Unset (undefined) ⇒ no ceiling check at all (current behavior preserved).
   *
   * Return a set that INCLUDES all caps for 'trusted' (built-ins pass); for
   * 'agent_authored' it MUST exclude the escalation caps (e.g. cred:read_blob,
   * block:delete_physical) per §5b.6 — but that path is follow-up, not wired in v1.
   */
  ceiling_resolver?: (trust: AppTrustLevel) => ReadonlySet<string>;

  /**
   * Dashboard render reserve `R` (bytes, §9.2 ①): the ceiling on the SUM of every
   * installed App's `render_ceiling_bytes`. `install()` rejects (throws
   * `AppRenderReserveError`) when admitting an App would push that sum over `R`, BEFORE
   * the App is recorded (zero residue). Injected at boot (cli/config derives `R` from the
   * global budget `B`, §9.4 #1) like the other registry seams; left `undefined` ⇒ NO
   * reserve check at all (current behavior preserved → existing tests unaffected, the
   * budget model is opt-in via wiring). The matching run-side clip is the Renderer's
   * (§9.2 ②); this is the install-side declaration gate only.
   */
  render_reserve_bytes?: number;

  /**
   * Default `render_ceiling_bytes` charged to a dashboard App that DECLARES none
   * (§9.4 #1, fail-closed: an undeclared App still counts toward Σ rather than escaping
   * the budget). Only consulted when `render_reserve_bytes` is set (the budget model is
   * on). The `base` ledger is exempt from this default — it is the elastic stream clipped
   * to `E_hard` by the Renderer, not a fixed-ceiling dashboard — so the launcher passes
   * its id via `elastic_app_ids` so install() never charges it a dashboard reservation.
   * Injected at boot alongside `render_reserve_bytes`.
   */
  default_render_ceiling_bytes?: number;

  /**
   * App ids EXEMPT from the dashboard reserve Σ (§9.2 / §9.3): the elastic stream(s)
   * (`base`) whose render budget is the leftover `E_hard = B − R`, enforced by the
   * Renderer's per-block clip, not by a fixed install-time reservation. An exempt App
   * neither contributes its `render_ceiling_bytes` to Σ nor is charged the default.
   * Empty by default. Injected at boot.
   */
  elastic_app_ids?: ReadonlySet<string>;

  /** Optional config supplied at construction, keyed by manifest.id. */
  constructor(opts?: {
    configs?: Record<string, Record<string, string>>;
    managed_catalog?: readonly ManagedCommandCatalogEntry[];
  }) {
    if (opts?.configs) {
      for (const [id, cfg] of Object.entries(opts.configs)) {
        this.configs.set(id, Object.freeze({ ...cfg }));
      }
    }
    for (const entry of opts?.managed_catalog ?? []) {
      let record: LockedManagedCommand;
      try {
        record = snapshotManagedCatalogEntry(entry);
      } catch (error) {
        const app_id = typeof entry?.full_name === 'string'
          ? splitCommandName(entry.full_name).app_id
          : '<managed-catalog>';
        throw new AppManifestError(error instanceof Error ? error.message : String(error), app_id);
      }
      if (this.managedCatalog.has(record.full_name)) {
        throw new AppManifestError(
          `duplicate managed catalog entry '${record.full_name}'`,
          splitCommandName(record.full_name).app_id,
        );
      }
      this.managedCatalog.set(record.full_name, record);
    }
  }

  // --------------------------------------------------------------------------
  // AppRegistry contract
  // --------------------------------------------------------------------------

  install(manifest: AppManifest): InstallResult {
    const warnings: string[] = [];

    // §5.3 #4 — namespace collision: the second App that wants id `chat` becomes
    // `chat_2`, `chat_3`, … and we emit a warning. We key collision on the App
    // id (which is also the block-name prefix, §3.1), so a rename keeps every
    // block name unambiguous. A RESERVED id (e.g. `core`, owned by the runtime's
    // low-level primitives `core.find/read/...` per impl-core) is treated as
    // already-taken: no App may occupy it, so it auto-renames away too.
    let installed_id = manifest.id;
    if (this.isTaken(installed_id)) {
      let n = 2;
      while (this.isTaken(`${manifest.id}_${n}`)) n += 1;
      installed_id = `${manifest.id}_${n}`;
      const why = RESERVED_APP_IDS.has(manifest.id)
        ? `App id '${manifest.id}' is reserved for the runtime core`
        : `App id '${manifest.id}' already installed`;
      warnings.push(`${why}; auto-renamed to '${installed_id}'`);
    }

    const instance = this.instantiate(installed_id, manifest, warnings);

    // Capability ceiling check (INV #19 — UH-2 §3.8 made it REAL). We resolve the
    // ceiling against the manifest's ACTUAL authorship trust (not a hardcoded
    // 'trusted'): a `sandboxed` manifest maps to `agent_authored`, whose ceiling
    // excludes the escalation trio. Enforcement is split by trust:
    //   - trusted     → report-only (warnings). Built-in apps' ceiling is the full
    //                   set, so they never even trip a warning; the channel stays
    //                   for an auditable trusted-app cap surface.
    //   - agent_authored (sandboxed) → REJECT: any out-of-ceiling cap throws
    //                   AppCapabilityCeilingError, so an untrusted App that asks for
    //                   escalation does not load at all (fail-closed, §3.8). The
    //                   throw fires BEFORE apps.set/indexBuilders below, so a
    //                   rejected install leaves zero registry/index state behind.
    // Skipped entirely when ceiling_resolver is not injected (current behavior
    // preserved → existing tests unaffected).
    if (this.ceiling_resolver) {
      const level = ceilingTrustLevel(manifest.trust);
      const allowed = this.ceiling_resolver(level);
      const violations: string[] = [];
      for (const cmd of instance.commands.values()) {
        for (const cap of cmd.capabilities ?? []) {
          if (!allowed.has(cap.name)) {
            violations.push(cap.name);
            warnings.push(
              `App '${installed_id}' command '${cmd.name}' declares capability '${cap.name}' outside the ${level} ceiling`,
            );
          }
        }
      }
      for (const builder of instance.builders) {
        for (const cap of builder.capabilities ?? []) {
          if (!allowed.has(cap.name)) {
            violations.push(cap.name);
            warnings.push(
              `App '${installed_id}' builder '${builder.name}' declares capability '${cap.name}' outside the ${level} ceiling`,
            );
          }
        }
      }
      if (level !== 'trusted' && violations.length > 0) {
        throw new AppCapabilityCeilingError(
          `untrusted app declares capability(ies) outside its ceiling: ${[...new Set(violations)].join(', ')}`,
          installed_id,
          violations,
        );
      }
    }

    // Dashboard render reserve Σ check (§9.2 ① / §9.4 #2). Only when a reserve `R` is
    // injected (the budget model is on; undefined ⇒ skip, zero regression). The elastic
    // stream(s) (`base`) are exempt (their budget is `E_hard`, Renderer-clipped).
    //
    // PER-BLOCK charge (架构师缺陷1修): the Renderer clips EACH of an App's blocks to its
    // ceiling independently, so an App with N render blocks can occupy up to N×ceiling — the
    // §9.3 bound holds ONLY if Σ counts that worst case. So an App charges
    //   (its render-block count) × (declared render_ceiling_bytes, or the injected default),
    // NOT one flat ceiling. The block count is known here (the builders are already
    // instantiated; we count distinct output block names). An App with zero render blocks
    // (e.g. a presence-only app) charges 0. Admitting this App must keep Σ ≤ R; else THROW
    // BEFORE apps.set below (zero residue, mirrors the capability-ceiling throw).
    if (this.render_reserve_bytes !== undefined && !this.elastic_app_ids?.has(installed_id)) {
      const reserve = this.render_reserve_bytes;
      const appCharge = this.renderReserveCharge(manifest, instance.builders);
      const committed = this.committedRenderReserve();
      if (committed + appCharge > reserve) {
        warnings.push(new AppRenderReserveError(installed_id, appCharge, committed, reserve).message);
      }
    }

    // Contract PROVIDES checks (R-1 / R-3 / DR-F — all per-manifest, additive). An
    // App that declares no `provides` adds no warnings here, so contract-less
    // installs are byte-for-byte unchanged. We run this AFTER instance.commands is
    // built so a `provides.via` resolves to its CommandManifest.
    this.checkProvides(installed_id, manifest, instance, warnings);

    this.apps.set(installed_id, instance);
    for (const record of instance.managed.values()) {
      this.managedCommands.set(record.full_name, record);
    }
    this.indexBuilders(instance);

    void manifest.on_install?.(instance.ctx);

    return { installed_id, warnings };
  }

  /** An id is unavailable if an App holds it OR it is reserved for the core. */
  private isTaken(app_id: string): boolean {
    return this.apps.has(app_id) || RESERVED_APP_IDS.has(app_id);
  }

  /**
   * The render-reserve charge for one App (架构师缺陷1修, §9.2 ①): the worst-case render
   * footprint = (number of distinct render-output blocks) × (declared `render_ceiling_bytes`,
   * or the injected default for an undeclared App). This MUST mirror the Renderer's per-block
   * clip (each block independently capped at the same ceiling), or Σ undercounts an App that
   * renders multiple blocks and the §9.3 bound breaks. An App with zero render blocks charges
   * 0 (it contributes no prompt bytes). The block count comes from the instantiated builders'
   * outputs (distinct, deduped — INV #3 means one owner per name anyway). Per-byte ceiling is
   * the App's own declaration or the default; absent default ⇒ 0 (no budget model wired for it).
   */
  private renderReserveCharge(
    manifest: AppManifest,
    builders: readonly BuilderManifest[],
  ): number {
    const perBlock = manifest.render_ceiling_bytes ?? this.default_render_ceiling_bytes ?? 0;
    if (perBlock === 0) return 0;
    const blocks = new Set<string>();
    for (const b of builders) for (const out of b.outputs) blocks.add(out);
    return blocks.size * perBlock;
  }

  /**
   * Σ render-reserve charge over the apps ALREADY installed (§9.2 ①), using the SAME
   * per-block rule install() applies to the candidate (缺陷1): each dashboard App charges
   * (its block count)×(ceiling or default); an elastic (`base`) App charges nothing (its
   * budget is `E_hard`, Renderer-clipped). Recomputed per install (apps install once at boot,
   * so the O(n) walk is negligible) — no running counter to drift out of sync on uninstall.
   * Only meaningful when `render_reserve_bytes` is set.
   */
  private committedRenderReserve(): number {
    let sum = 0;
    for (const [id, instance] of this.apps) {
      if (this.elastic_app_ids?.has(id)) continue;
      sum += this.renderReserveCharge(instance.manifest, instance.builders);
    }
    return sum;
  }

  /**
   * Three-in-one teardown (hook + index drop + entry removal), RETAINED for
   * non-host callers and backward compatibility. The HotMutator no longer routes
   * through this — it uses the split path `dispose_app()` (hook, via the carrier) +
   * `forget()` (index drop + delete), so teardown crosses the AppHost (impl-spec
   * §3.2/§4) without `dispose()` ever recursing back into `uninstall`. Kept so any
   * existing direct caller (tests, non-carrier flows) sees an unchanged contract.
   */
  uninstall(app_id: string): void {
    if (!this.apps.has(app_id)) return;
    this.runUninstallHook(app_id);
    this.forget(app_id);
  }

  /**
   * Drop an App's registry footprint ONLY — its builder index entries + the install
   * record — WITHOUT running its `on_uninstall` hook. The index half of teardown,
   * split out so the HotMutator can run the hook through the carrier (`dispose_app`
   * → AppHost.dispose) FIRST, then `forget()` here. Separating the two is what makes
   * the carrier path non-recursive: the hook never re-enters an index-dropping path.
   * Single-writer-clean: touches only in-memory registry state, never the tree
   * (projection nodes are the HotMutator's `unseedProjectionBlocks` job). Idempotent
   * on a missing id.
   */
  forget(app_id: string): void {
    const instance = this.apps.get(app_id);
    if (!instance) return;
    for (const builder of instance.builders) {
      for (const out of builder.outputs) {
        if (this.ownerByBlockName.get(out) === builder) this.ownerByBlockName.delete(out);
      }
    }
    for (const record of instance.managed.values()) {
      this.managedCommands.delete(record.full_name);
    }
    this.apps.delete(app_id);
  }

  /**
   * Run an App's graceful teardown THROUGH ITS CARRIER (AppHost.dispose, impl-spec
   * §3.2/§4): for in-process this runs `on_uninstall` via the host's injected
   * hook-only closure; for a child-process carrier (UH-2/SS3) it will additionally
   * terminate the process + reclaim the channel. The HotMutator calls this BEFORE
   * `forget()` so the hook sees a still-indexed app and the index drop is a separate,
   * later step — no `uninstall→dispose→uninstall` recursion. Async because carrier
   * teardown is async. Idempotent on a missing id (no-op).
   */
  async dispose_app(app_id: string): Promise<void> {
    await this.apps.get(app_id)?.host.dispose();
  }

  /**
   * Run ONLY an App's graceful-teardown hook (`on_uninstall`), nothing else — no
   * index drop, no `apps.delete`. This is the single place the hook fires: called by
   * `uninstall()` and (via the host's injected closure) by `AppHost.dispose()`
   * (impl-spec §3.2/§4 teardown). Keeping it hook-ONLY is the safety boundary Atlas
   * flagged: a carrier `dispose()` must NOT recurse into `uninstall()` / `forget()`,
   * or the HotMutator path that routes teardown through `dispose()` would either loop
   * or double-fire the hook. Registry stays single-writer-clean (the hook itself
   * touches neither tree nor index). Idempotent on a missing id; fire-and-forget
   * (`void`) exactly as the prior inline call was.
   */
  private runUninstallHook(app_id: string): void {
    const instance = this.apps.get(app_id);
    if (!instance) return;
    void instance.manifest.on_uninstall?.(instance.ctx);
  }

  list(): AppManifest[] {
    // Deterministic order (by installed id) so callers never depend on Map
    // insertion order.
    return [...this.apps.keys()].sort().map((id) => this.apps.get(id)!.manifest);
  }

  get(app_id: string): AppManifest | null {
    return this.apps.get(app_id)?.manifest ?? null;
  }

  /**
   * The LIVE AppContext for an installed App (the same instance handed to its
   * commands/lifecycle hooks), or null if no such App is installed.
   *
   * This is the seam state-driven render-builders need: a builder like
   * `messages:recent` / `tools:recent` projects from `app_ctx.state`, and after a
   * command mutates that state the Renderer must read the SAME live context to see
   * the change. The Renderer resolves contexts through this accessor (wired at boot
   * as `app_context_provider`), so a context obtained after install — or after any
   * `set_state` — always reflects current state. Returning the live instance (not a
   * copy) is intentional: `ctx.state` is a read-through getter over the App's mutable
   * cell, so the Renderer always sees the latest committed state (builders only READ
   * it; they never mutate, INV #16).
   *
   * UH-1 (impl-spec §3.2): the lookup now resolves through the App's `AppHost` via
   * its SYNCHRONOUS `current_context()` accessor — NOT the async `activate()` — so
   * the render hot path (`app_context_provider`, index.ts:111 / launch.ts:182) and
   * consume-refresh fold (agent_runtime.ts:454) keep their exact synchronous,
   * byte-deterministic (INV #1) timing. For the in-process carrier this returns the
   * SAME live `ctx` instance as before (zero behavior change); a child-process
   * carrier (UH-2/SS3) returns the live proxy iff already active, else null — and a
   * null then means "read the core-side cell" (impl-spec §3.6 pull-from-cache),
   * never "block the render to fork a process". The external signature and
   * return-timing are unchanged.
   */
  get_app_context(app_id: string): AppContext | null {
    return this.apps.get(app_id)?.host.current_context() ?? null;
  }

  /**
   * write_app_cell — AUTHORITATIVELY write a child-process App's state cell from a
   * `set_state` framed back by its sandboxed child (UH-2/SS3c, 补强①). HOST/SYSTEM
   * WRITE PATH, NOT app-facing: only the launcher-injected `HostDeps.write_cell` calls
   * it (an app holds an AppContext, never the registry — so this is unreachable from
   * app code and does not widen the app surface).
   *
   * The child is UNTRUSTED: its own (child-side) schema check is only a fail-fast hint,
   * so we RE-VALIDATE here against the App's `state_schema` (the same `assertMatchesSchema`
   * the in-process set_state proxy runs) BEFORE committing — a schema breach throws and
   * the cell is left untouched (INV #14). On success we mutate the LIVE `cell` the
   * AppContext getter / projection / pull read, so the next render sees it (§3.6: the
   * core-side cell is the authoritative pull source, not the child's local copy).
   *
   * SS4a / task#16 (前置3): the set_state BYTE quota hooks here — a sandboxed child
   * framing back an oversized state is REJECTED (throws, cell untouched) the same as
   * the in-process `set_state` path, so the quota holds regardless of carrier. The
   * caller (HostDeps.write_cell, in child_process_host) surfaces the throw as a failed
   * write-back; the child's local copy is its problem, the authoritative cell does not
   * grow. Trusted apps never reach this path (they have no child write-back).
   */
  write_app_cell(app_id: string, next: unknown): void {
    const instance = this.apps.get(app_id);
    if (!instance) return; // unknown / uninstalled — no-op (idempotent)
    assertJsonSerializable(next, app_id, '', new WeakSet());
    assertMatchesSchema(next, instance.manifest.state_schema, app_id);
    // Metered iff sandboxed OR declares projection (P0.4 GUARD2): a declared-projection
    // app's state reaches the prompt via the generic builder, so cap it even if trusted.
    assertStateWithinQuota(
      app_id,
      instance.manifest.trust,
      next,
      undefined,
      instance.manifest.projection != null,
    );
    instance.cell.state = next; // authoritative live write (what get_app_context reads)
  }

  /**
   * pull_cached_contract — UH-2 §3.6 pull-from-cache (A-minimal, team-lead-scoped),
   * returning HOW consume-refresh must resolve this provider so the IRON RULE holds: the
   * consume/render path NEVER forks or RPCs into a child process. Three verdicts:
   *
   *   - `{ mode: 'route' }` — IN-PROCESS provider (or unknown app). Its `via` command
   *     already runs SYNCHRONOUSLY against the live cell with no RPC, so consume-refresh
   *     takes the normal `invoke_query`/route path. Zero regression (every built-in today).
   *
   *   - `{ mode: 'cell', value }` — CHILD-PROCESS provider that has pushed the contract's
   *     scalar into the CONVENTION cell slot `state.${CONTRACT_CACHE_SLOT}[<contract>]`.
   *     Read SYNCHRONOUSLY from the core-side cell (the value the child pushed via set_state
   *     while it was active for its OWN reasons) — NO fork/activate/RPC (INV #1: already
   *     committed before the snapshot freezes). NO manifest declaration: the slot is a
   *     convention (A-minimal — a child opts in by pushing to it; nothing to declare).
   *
   *   - `{ mode: 'degrade' }` — CHILD-PROCESS provider with NO usable cached value (the
   *     convention slot is absent/undefined because the child has never activated/pushed).
   *     Consume-refresh must NOT route to it (a sync cross-process RPC on the render path is
   *     forbidden) — it degrades to last-good via the per-consumer-atomic path (SS4d): the
   *     consumer keeps its prior value this turn. A sandboxed provider reporting stale/
   *     default until it first activates (for its own reasons) and pushes is acceptable.
   *
   * Pure + O(1): a host-kind check + a dot-path read of the convention slot.
   */
  pull_cached_contract(
    app_id: string,
    contract: string,
  ): { mode: 'route' } | { mode: 'cell'; value: unknown } | { mode: 'degrade' } {
    const instance = this.apps.get(app_id);
    if (!instance) return { mode: 'route' }; // unknown app → normal path errors there
    // In-process provider: synchronous route, no RPC — take the normal path (zero regression).
    if (instance.host.kind !== 'child-process') return { mode: 'route' };
    // Child-process provider: NEVER route (no sync RPC on the render path). Read the
    // CONVENTION slot map (`state.__contracts__`) and index it by the FULL contract name
    // (not a dot-path concat, so a contract name containing '.' is handled correctly). A
    // present value → cell; otherwise degrade (last-good), never fork.
    const slot = readStatePath(instance.cell.state, CONTRACT_CACHE_SLOT);
    if (slot === null || typeof slot !== 'object') return { mode: 'degrade' };
    const value = (slot as Record<string, unknown>)[contract];
    return value === undefined ? { mode: 'degrade' } : { mode: 'cell', value };
  }

  /**
   * dispatch_app_event — deliver an `emit` event framed back by a child-process App
   * (UH-2/SS3c, §3.5 invalidation doorbell). HOST/SYSTEM path (the launcher-injected
   * `HostDeps.dispatch_event` calls it), the public twin of the private `dispatchEvent`
   * that `AppContext.emit` uses in-process. Carries NO render data — just the event +
   * payload to subscribers. Not app-reachable (apps hold an AppContext, not the registry).
   */
  dispatch_app_event(topic: string, payload: unknown): void {
    this.dispatchEvent(topic, { topic, payload });
  }

  // --------------------------------------------------------------------------
  // §5.3 bootstrap — topo-sort by depends_on, cycle-detect, install in order
  // --------------------------------------------------------------------------

  /**
   * Install a batch of manifests respecting `depends_on`. Returns the
   * InstallResult for each in install (topological) order. Throws
   * AppDependencyCycleError on a cycle or AppManifestError on a missing
   * dependency.
   *
   * Contract satisfiability (A3 / §3.3): after the batch derives its
   * `contract → providers` table, every `consumes` whose contract has ZERO
   * providers gets a WARNING appended to that consumer's InstallResult — the
   * additive replacement for the `depends_on` missing-dep ERROR (a missing
   * contract degrades a consumer, it does not abort the boot). A batch with no
   * `consumes` declarations is unaffected (no new warnings).
   */
  bootstrap(manifests: AppManifest[]): InstallResult[] {
    const ordered = topoSort(manifests);
    const table = this.deriveContractTable(ordered);
    const results = ordered.map((m) => this.install(m));
    ordered.forEach((m, i) => {
      for (const { contract, as } of m.consumes ?? []) {
        if ((table.get(contract)?.length ?? 0) === 0) {
          results[i]!.warnings.push(
            `App '${results[i]!.installed_id}' consumes contract '${contract}' (as '${as}') ` +
              `but no installed App provides it; '${as}' will be unset until a provider is added`,
          );
        }
      }
    });
    return results;
  }

  // --------------------------------------------------------------------------
  // Contract model — registration + derived provider table + assemble checks
  // --------------------------------------------------------------------------

  /**
   * Register a `ContractDef` so the assemble-time check can resolve a
   * `provides.contract` / `consumes.contract` NAME to its `output_schema`. The
   * boot calls this for the built-in contracts (app/contracts.ts MESSAGE_COUNT /
   * TASK_COUNT) before bootstrap; an App may register its own. Last write wins for
   * a duplicate name (a redefinition is a manifest decision, not a registry error).
   */
  registerContract(def: ContractDef): void {
    this.contracts.set(def.name, def);
  }

  /** The `ContractDef` for a contract name, or null if none is registered. */
  resolve_contract(name: string): ContractDef | null {
    return this.contracts.get(name) ?? null;
  }

  /**
   * deriveContractTable — scan every manifest's `provides` and build the
   * `contract → [{app_id, via}]` resolution table (A3, §3.3). Multiple providers
   * of the same contract FAN IN (the consumer's `combine` later merges them). No
   * hand-written route table: the table is purely derived from declarations.
   * Deterministic: contracts are visited in manifest order and providers preserve
   * that order, so a given manifest set always yields the same table. `app_id` is
   * the manifest's declared id (collision-renames happen at install; the table is
   * a pre-install derivation over the batch, A3).
   */
  deriveContractTable(
    manifests: AppManifest[],
  ): Map<string, { app_id: string; via: string }[]> {
    const table = new Map<string, { app_id: string; via: string }[]>();
    for (const m of manifests) {
      for (const { contract, via } of m.provides ?? []) {
        const list = table.get(contract) ?? [];
        list.push({ app_id: m.id, via });
        table.set(contract, list);
      }
    }
    return table;
  }

  /**
   * consumers — enumerate every INSTALLED App that declares `consumes`, as
   * `{app_id, consumes}` pairs (R-4 consume-refresh seam). The runtime's
   * render-time `consumeRefresh()` walks this list: for each consumer it resolves
   * each `{contract, as}` (`resolve_contract` → ContractDef.output_schema/combine),
   * finds the providers (`deriveContractTable` over `list()`), pulls each via
   * `Operations.invoke_query`, validates + combines, and folds the merged value
   * into `state[as]` via `get_app_context(app_id).set_state` (CM-9).
   *
   * `app_id` is the INSTALLED id (post collision-rename), so it is the key
   * `get_app_context` expects — NOT the raw manifest id. Apps with no `consumes`
   * are omitted (an empty result ⇒ consume-refresh is a no-op, so a contract-less
   * boot is unaffected). Deterministic order (by installed id, like `list()`), and
   * each `consumes` array is a fresh copy so a caller can never mutate the live
   * manifest. The registry stays the single owner of contract derivation (F3).
   */
  consumers(): { app_id: string; consumes: { contract: string; as: string }[] }[] {
    const out: { app_id: string; consumes: { contract: string; as: string }[] }[] = [];
    for (const id of [...this.apps.keys()].sort()) {
      const consumes = this.apps.get(id)!.manifest.consumes;
      if (consumes && consumes.length > 0) {
        out.push({ app_id: id, consumes: consumes.map((c) => ({ ...c })) });
      }
    }
    return out;
  }

  /**
   * providers_of — resolve a contract NAME to its `[{app_id, via}]` provider list
   * over the CURRENTLY-INSTALLED Apps (R-4 consume-refresh seam). This is the
   * cohesive twin of `consumers()`: it derives the table from the live install set
   * (`list()`) via `deriveContractTable` and returns the one contract's entry, so a
   * caller never has to assemble the manifest list or hold the whole table. The
   * registry stays the single owner of contract derivation (F3).
   *
   * `app_id` is the INSTALLED id (we read each install record's `id`, NOT the raw
   * `manifest.id` — those differ after a collision rename, and only the installed
   * id is routable). It is exactly the key `resolve_command` / `route` /
   * `invoke_query` (`${app_id}.${via}`) expect; deriving via `list()` +
   * `deriveContractTable` would instead emit the pre-rename `manifest.id` and break
   * a renamed provider. `via` is the provider's bare command name. Deterministic
   * order (by installed id, like `consumers()`). An unprovided contract yields `[]`
   * (consume-refresh then `combine`s an empty fan-in: `sum`→0, `list`→[], `first`→
   * downgrade — the caller decides).
   */
  providers_of(contract: string): { app_id: string; via: string }[] {
    const out: { app_id: string; via: string }[] = [];
    for (const id of [...this.apps.keys()].sort()) {
      for (const { contract: c, via } of this.apps.get(id)!.manifest.provides ?? []) {
        if (c === contract) out.push({ app_id: id, via });
      }
    }
    return out;
  }

  /**
   * Per-manifest `provides` validation (R-1 / R-3 / DR-F). All findings are
   * WARNINGS appended to the install's InstallResult (report-only — a contract
   * declaration problem degrades the binding, it does not abort the install). Three
   * checks per `provides` entry:
   *   - R-3 (readonly mechanism): the `via` command MUST be `readonly === true`
   *     (consume-refresh pulls it via Operations.invoke_query, which never writes;
   *     a non-readonly via is a manifest bug — its body might mutate).
   *   - R-1 (declaration-vs-declaration type check): the contract's `output_schema`
   *     must be shape-compatible with the via command's `result_schema`. Minimal
   *     form per the briefing: their `type` fields must be equal. (We compare the
   *     two SCHEMAS, not a value vs a schema — validateAgainstSchema is value-vs-
   *     schema and is used at RUNTIME by consume-refresh, not here.)
   *   - DR-F (tool_catalog footgun): if the via command is agent-visible
   *     (allowed_invokers absent or includes 'agent'), warn — a contract provider
   *     surfacing in the agent's tool catalog is a footgun (the agent could call a
   *     bookkeeping query directly). We only warn; the real exclusion is the
   *     command's own allowed_invokers, which the runtime honors.
   */
  private checkProvides(
    installed_id: string,
    manifest: AppManifest,
    instance: AppInstance,
    warnings: string[],
  ): void {
    for (const { contract, via } of manifest.provides ?? []) {
      const { command } = splitCommandName(via);
      // `via` is a bare `<command>` within this App; resolve it in this instance.
      const cmd = instance.commands.get(via) ?? instance.commands.get(command);
      if (!cmd) {
        warnings.push(
          `App '${installed_id}' provides contract '${contract}' via unknown command '${via}'`,
        );
        continue;
      }

      // R-3 — the via command must be a pure read (readonly mechanism).
      if (cmd.readonly !== true) {
        warnings.push(
          `App '${installed_id}' provides contract '${contract}' via non-readonly command '${via}' ` +
            `(a contract via command must be readonly so consume-refresh cannot write the tree, R-3)`,
        );
      }

      // R-1 — declaration-vs-declaration type check (output_schema ⊨ result_schema).
      // Needs the contract's ContractDef (registered via registerContract). An
      // UNREGISTERED contract name is a "references an unknown contract" warning —
      // report-only, same severity as missing-provider; the type check is then
      // skipped (no def to compare against), but the reference is still flagged.
      const def = this.contracts.get(contract);
      if (!def) {
        warnings.push(
          `App '${installed_id}' provides unknown contract '${contract}' via '${via}' ` +
            `(no ContractDef registered; the output⊨result type check is skipped, R-1)`,
        );
      } else {
        const outType = schemaType(def.output_schema);
        const resType = schemaType(cmd.result_schema);
        if (cmd.result_schema === undefined) {
          warnings.push(
            `App '${installed_id}' provides contract '${contract}' via '${via}' but that command ` +
              `declares no result_schema (cannot verify it returns the contract's ${describeType(outType)}, R-1)`,
          );
        } else if (outType !== resType) {
          warnings.push(
            `App '${installed_id}' provides contract '${contract}' via '${via}': the contract's ` +
              `output_schema type ${describeType(outType)} != the command's result_schema type ` +
              `${describeType(resType)} (declaration-vs-declaration mismatch, R-1)`,
          );
        }
      }

      // DR-F — tool_catalog footgun: an agent-visible via command.
      const invokers = cmd.allowed_invokers;
      const agentVisible = invokers === undefined || invokers.includes('agent');
      if (agentVisible) {
        warnings.push(
          `App '${installed_id}' provides contract '${contract}' via agent-visible command '${via}' ` +
            `(allowed_invokers ${invokers ? `includes 'agent'` : 'is unset'}); it will appear in the ` +
            `agent tool catalog (DR-F footgun) — restrict allowed_invokers if the agent should not call it`,
        );
      }
    }
  }

  // --------------------------------------------------------------------------
  // Projection-block seeding (namespace-root seeding follow-up — see below)
  // --------------------------------------------------------------------------

  /**
   * Seed each installed App's projection block(s) into the tree so the Renderer
   * renders them from the very first turn.
   *
   * WHY this exists: the Renderer renders a block's owner builder ONLY for block
   * names that already exist as NODES in the tree (it walks `snapshot.root`'s
   * children — see core/renderer.ts `collect`). The standard apps declare their
   * output blocks via `builder.outputs` but never CREATE those nodes themselves, and
   * `AppRegistry` deliberately never touches the tree (single-writer is core/block.ts).
   * So on an empty-tree boot the agent's first prompt is EMPTY — even the pinned
   * `agent_identity:identity` (its identity + operating constraints) does not render
   * until some command happens to create a block. That is a functional gap, not a
   * cosmetic one (the agent has no system context turn 1). This is the
   * "namespace-root seeding" follow-up flagged in ARCHITECTURE.md "Wiring order".
   *
   * MECHANISM (deliberately minimal + invariant-safe): for every registered builder
   * output name (`ownerByBlockName`, the apps' OWN declared outputs) that is not yet
   * in the tree, create a deterministic EMPTY placeholder node under `parent`
   * (default `core:root`, the empty-tree root). The placeholder's content is
   * irrelevant — on each render the owner builder regenerates the block from
   * `app_ctx.state` (the live-AppContext seam), so:
   *   - byte-identical (INV #1) holds: identical state → identical builder output;
   *   - the chokepoint is NOT bypassed: writes go through the injected `apply`, which
   *     the boot wires to `Operations.apply(ops, {invoker:'app'})` — PolicyEngine
   *     still runs (§9.1, no bypass), exactly as the runtime seeds its own
   *     bookkeeping blocks;
   *   - owner stays `system`/`tool`/app-owner (never `agent`, INV #4) — the seed is
   *     install-time infrastructure, not an agent action.
   *
   * Called by the boot AFTER Operations exists (the create must flow through it), so
   * it is a registry method the boot invokes — not done inside `install()` (where no
   * Operations exists yet in the canonical wiring order). `has` lets the boot skip a
   * name already present (idempotent across restarts that recovered blocks).
   *
   * @param has   predicate: is a block with this name already live in the tree?
   * @param apply applies the create ops through the chokepoint (invoker=app).
   * @param parent the node to attach placeholders under (default the empty-tree root).
   * @returns the block names actually seeded (for boot logging / tests).
   */
  async seedProjectionBlocks(
    has: (name: BlockName) => boolean,
    apply: (ops: BlockOp[]) => Promise<unknown>,
    parent: BlockName = 'core:root',
  ): Promise<BlockName[]> {
    // Deterministic order (sorted block name) so seeding is reproducible.
    const names = [...this.ownerByBlockName.keys()].filter((n) => !has(n)).sort();
    const ops: BlockOp[] = names.map((name) => ({
      kind: 'create',
      parent,
      block: {
        // Content-addressed id off the name → deterministic (no random UUID, INV #16).
        id: `seed-${name}`,
        name,
        children: [],
        content_text: null,
        content_blob: null,
      },
    }));
    if (ops.length > 0) await apply(ops);
    return names;
  }

  /**
   * Inverse of seedProjectionBlocks: remove the projection-block tree nodes a
   * given (about-to-be-uninstalled) App owns. The registry stays single-writer-
   * clean — it NEVER touches the tree directly; it computes the block names to
   * delete from the App's builder outputs and emits them through the injected
   * `apply`, exactly as seedProjectionBlocks emits its create ops (so the delete
   * flows through Operations.apply({invoker:'app'}) and re-enters PolicyEngine —
   * no bypass, §9.1).
   *
   * CALL ORDER (hot-uninstall, orchestrated by the CLI HotMutator, §5): call this
   * BEFORE registry.uninstall(app_id) — while the App's builders are still indexed
   * — so the names are resolvable from the registry; then uninstall() drops the
   * index + runs on_uninstall.
   *
   * @param app_id  the App whose owned projection-block names should be removed.
   * @param has     predicate: is a block with this name currently live in the tree?
   *                (skip names not present → idempotent across repeats / partial state).
   * @param apply   applies the delete ops through the chokepoint (invoker=app).
   *                Soft delete (BlockOp.delete WITHOUT physical) — INV #5: the node
   *                is archived, not physically erased; this is install-time infra
   *                teardown, not a destructive purge.
   * @returns the block names actually deleted (for HotMutator logging / tests).
   */
  async unseedProjectionBlocks(
    app_id: string,
    has: (name: BlockName) => boolean,
    apply: (ops: BlockOp[]) => Promise<unknown>,
  ): Promise<BlockName[]> {
    const instance = this.apps.get(app_id);
    if (!instance) return []; // already uninstalled → idempotent, no names

    // Collect all output names owned by this app's builders. Sort for determinism.
    const ownedNames: BlockName[] = [];
    for (const builder of instance.builders) {
      for (const out of builder.outputs) {
        ownedNames.push(out);
      }
    }
    ownedNames.sort();

    // Only emit delete ops for names that are currently live in the tree (idempotent).
    const toDelete = ownedNames.filter((n) => has(n));
    const ops: BlockOp[] = toDelete.map((name) => ({
      kind: 'delete',
      target: name,
      // physical omitted (undefined) → soft delete / archival (INV #5).
    }));
    if (ops.length > 0) await apply(ops);
    return toDelete;
  }

  // --------------------------------------------------------------------------
  // CommandRegistry (the core↔app decoupling seam, §5.3)
  // --------------------------------------------------------------------------

  /**
   * Look up a command's manifest by full name (`<app_id>.<command>`). Returns
   * the manifest so PolicyEngine can read its declared capabilities BEFORE the
   * call is routed; null if unknown.
   */
  resolve_command(full_name: string): CommandManifest | null {
    const { app_id, command } = splitCommandName(full_name);
    return this.apps.get(app_id)?.commands.get(command) ?? null;
  }

  resolve_managed(full_name: string): ManagedCommandDeclaration | null {
    return this.managedCommands.get(full_name)?.declaration ?? null;
  }

  /**
   * Resolve the AUTHORED trust of the App that owns a command (UH-2 §3.8). The
   * PolicyEngine consults this (via the injected `trust_resolver`) so the
   * sandboxed/full-trust lane is keyed off the App's OWN `manifest.trust` — the
   * authoritative floor — rather than off whether a caller remembered to stamp
   * `InvokerContext.trust`. That makes the ceiling fail-closed: an untrusted App is
   * gated even if the stamp is forgotten or forged. Returns the owning App's `trust`
   * (or `undefined` when the App declared none, or the command is unknown — both
   * mean "no sandboxed floor from the registry", and the engine treats undefined as
   * `'trusted'`). Pure + O(1) (a map lookup), keeping the engine IO-free (INV #19).
   */
  trust_of(full_name: string): AppTrust | undefined {
    const { app_id } = splitCommandName(full_name);
    return this.apps.get(app_id)?.manifest.trust;
  }

  /**
   * Execute an already-authorized command. We assume the PolicyEngine inside
   * Operations.invoke_command has already allowed this call — route does NOT
   * re-check policy and does NOT touch the BlockTree. It runs the App's command
   * against its AppContext and returns the CommandResult (ops + data);
   * Operations is the single writer that applies `ops` to the tree.
   */
  async route(
    full_name: string,
    args: unknown,
    invoker: InvokerContext,
  ): Promise<CommandResult> {
    const { app_id, command } = splitCommandName(full_name);
    const instance = this.apps.get(app_id);
    if (!instance)
      return { ok: false, error: `unknown App '${app_id}' for command '${full_name}'` };
    // Carrier-polymorphic (UH-2/SS3b): delegate to the App's AppHost so the registry
    // NEVER branches on host kind. InProcessHost runs `manifest.invoke` locally
    // (byte-identical to the prior inline path); ChildProcessHost frames the command to
    // the child. route stays thin: it does not applyOps and does not re-policy (that is
    // Operations' job, INV#11).
    return instance.host.route_command(command, args, invoker);
  }

  async route_managed(
    full_name: string,
    args: unknown,
    envelope: InvocationEnvelopeV1,
  ): Promise<InvocationOutcome> {
    const { app_id, command } = splitCommandName(full_name);
    const instance = this.apps.get(app_id);
    if (!instance?.managed.has(command)) {
      throw new Error(`no managed command: ${full_name}`);
    }
    return instance.host.route_managed_command(command, args, envelope);
  }

  async reconcile_managed(
    full_name: string,
    args: unknown,
    envelope: InvocationEnvelopeV1,
  ): Promise<ReconciliationOutcome> {
    const { app_id, command } = splitCommandName(full_name);
    const instance = this.apps.get(app_id);
    if (!instance?.managed.has(command)) {
      throw new Error(`no managed command: ${full_name}`);
    }
    return instance.host.reconcile_managed_command(command, args, envelope);
  }

  // --------------------------------------------------------------------------
  // BuilderRegistry (consumed by Renderer, §7)
  // --------------------------------------------------------------------------

  /**
   * Resolve the owner builder for a block name. O(1): the name's `<app_id>:`
   * prefix names the owning App (§3.1) and we maintain an exact-name → builder
   * index. null if no builder owns the name.
   */
  resolve_builder(block_name: BlockName): BuilderManifest | null {
    return this.ownerByBlockName.get(block_name) ?? null;
  }

  tier_of(block_name: BlockName): CacheTier | null {
    return this.ownerByBlockName.get(block_name)?.cache_tier ?? null;
  }

  /**
   * All registered builders: installed-App builders (deterministically ordered by
   * app_id then declared order) followed by system builders (R-5 / B1) in
   * registration order. System builders own no App so they cannot be enumerated via
   * `this.apps`; they are appended last so existing App-only ordering is unchanged.
   */
  list_builders(): BuilderManifest[] {
    const all: BuilderManifest[] = [];
    for (const id of [...this.apps.keys()].sort()) {
      all.push(...this.apps.get(id)!.builders);
    }
    all.push(...this.systemBuilders);
    return all;
  }

  /**
   * registerSystemBuilder (R-5 / B1) — register a builder that belongs to NO installed
   * App. The runtime's bookkeeping builder (a closure over its `pending_feedback` state)
   * is registered here AFTER the runtime is constructed (CM-5), so that `resolve_builder` /
   * `tier_of` / `list_builders` hit it and `seedProjectionBlocks` (which reads
   * `ownerByBlockName`) seeds its output names.
   *
   * The registry stays the SINGLE owner of `ownerByBlockName` (F3): system builders go
   * through the same INV #4 (owner≠'agent') guard as App builders and the same INV #3
   * (single owner per block name) check. A name already owned by an installed App or a
   * previously registered system builder is a wiring bug → throw. Idempotent only for
   * the exact same builder instance re-registering its own names (no-op), so a boot
   * that runs twice in one process does not falsely trip INV #3.
   */
  registerSystemBuilder(builder: BuilderManifest): void {
    // INV #4 (runtime arm): owner must be system/plugin/tool, never 'agent'. Reuse
    // the same guard App builders pass; 'system:runtime' labels the synthetic owner.
    this.assertLegalBuilder('system:runtime', builder);
    // INV #3: claim each output name; reject a clash with a different owner.
    for (const out of builder.outputs) {
      const existing = this.ownerByBlockName.get(out);
      if (existing && existing !== builder)
        throw new AppManifestError(
          `block name '${out}' already owned by builder '${existing.name}' (INV #3)`,
          'system:runtime',
        );
      this.ownerByBlockName.set(out, builder);
    }
    if (!this.systemBuilders.includes(builder)) this.systemBuilders.push(builder);
  }

  // --------------------------------------------------------------------------
  // Construction helpers
  // --------------------------------------------------------------------------

  private instantiate(
    installed_id: string,
    manifest: AppManifest,
    warnings: string[],
  ): AppInstance {
    const subscriptions = new Map<string, Array<(e: AppEvent) => void>>();
    const commands = new Map<string, CommandManifest>();
    const builders: BuilderManifest[] = [];

    // Mutable state cell, validated once at install (initial_state must pass too).
    assertJsonSerializable(manifest.initial_state, installed_id, '', new WeakSet());
    assertMatchesSchema(manifest.initial_state, manifest.state_schema, installed_id);
    const cell: { state: unknown } = { state: manifest.initial_state };

    const ctx = this.makeContext(installed_id, manifest, cell, commands, builders, subscriptions);

    // Build commands from their factories against the initial state.
    for (const factory of manifest.commands) {
      const cmd = factory(cell.state);
      if (commands.has(cmd.name))
        warnings.push(`App '${installed_id}' declares duplicate command '${cmd.name}'`);
      commands.set(cmd.name, cmd);
    }

    // Build builders; enforce INV #4 (owner='agent' illegal) at runtime, and the
    // single-owner-per-name invariant (#3) is enforced later in indexBuilders.
    for (const factory of manifest.builders) {
      const builder = factory(cell.state);
      this.assertLegalBuilder(installed_id, builder);
      // P0.4 ④ (clip-key integrity): the Renderer keys each block's render ceiling off
      // `builder.app_id` (renderer.ts blockText), and the install Σ charges blocks per-app by
      // iterating this.apps under `installed_id` — so the ledger (charge) and the enforcement
      // (clip) only agree if a builder's app_id EQUALS its install id. We STAMP it to
      // `installed_id` (the registry holds the truth) rather than throw, for two reasons:
      //   1. auto-rename: a built-in builder declares its manifest id (e.g. 'messages'), but an
      //      id collision renames the install to 'messages_2' (§5.3 #4). A throw would wrongly
      //      REJECT that legal rename; stamping transparently re-homes the builder to the new id.
      //   2. pure structural enforcement — the author CANNOT mis-declare app_id (honest
      //      copy-paste OR malicious foreign id), because the registry overwrites it. No
      //      gentleman's agreement, no "check-then-reject" variant that could be bypassed.
      // PER-INSTANCE COPY (never mutate in place): built-in builders are module-level const
      // SINGLETONS (the factory returns the SAME reference each install), so mutating
      // `builder.app_id` would corrupt every other install sharing that reference. Stamp a
      // SHALLOW COPY iff it differs; a builder already matching (the common case) is pushed
      // unchanged (zero allocation, byte-identical behavior).
      const stamped =
        builder.app_id === installed_id ? builder : { ...builder, app_id: installed_id };
      builders.push(stamped);
    }

    // §3.4 方案 A + P0.4 GUARD1: an App that DECLARES `projection: [{block, from}]` gets
    // ONE trusted, system-owned GenericProjectionBuilder synthesized per entry (owner=system,
    // reads state[from], forces scan+fence+clip, pins the block volatile). This is the
    // declarative render path — the App never ships render code for a projected block, so the
    // untrusted/peer-controlled state always passes the generic fence.
    //
    // GUARD1 (was: sandboxed-only; now opened to TRUSTED too so a trusted App can opt into the
    // metered declarative render path — seat §10.2): synthesis fires for ANY trust. But a
    // projected block MUST NOT also be claimed by a hand-written builder of the same App —
    // that own-builder would bypass the generic scan+fence (the very fence the declaration
    // buys). So if any installed builder's `outputs` already include a declared projection
    // block, REJECT the install (throw) rather than silently ignoring the declaration or
    // letting the own-builder win. Fail-closed: the App must pick ONE render path per block.
    if (manifest.projection) {
      const handWritten = new Set<BlockName>();
      for (const b of builders) for (const out of b.outputs) handWritten.add(out);
      for (const { block } of manifest.projection) {
        if (handWritten.has(block)) {
          throw new AppManifestError(
            `app declares projection for block '${block}' but also ships a builder that owns ` +
              `it — a projected block may not be rendered by an own builder (it would bypass the ` +
              `generic scan+fence). Remove one (GUARD1, §3.4).`,
            installed_id,
          );
        }
      }
      for (const { block, from } of manifest.projection) {
        builders.push(
          makeGenericProjectionBuilder({ app_id: installed_id, block_name: block, from }),
        );
      }
    }

    // UH-1 carrier (impl-spec §3.2): wrap the live ctx in an in-process AppHost. The
    // dispose hook is the HOOK-ONLY runner (never `uninstall`) so a future teardown
    // path through `host.dispose()` cannot recurse into `uninstall`. The closures
    // capture the id and resolve the instance lazily, so there is no construction-order
    // dependency on the not-yet-returned instance.
    //
    // run_command is the in-process `route_command` body — the SAME `manifest.invoke`
    // path `route` used inline before (byte-identical): look up the command, run its
    // handler against this app's live ctx, wrap thrown errors. `route` now delegates
    // here polymorphically (no host-kind branch).
    const run_command = async (
      command: string,
      args: unknown,
      invoker: InvokerContext,
    ): Promise<CommandResult> => {
      const cmd = commands.get(command);
      if (!cmd) return { ok: false, error: `unknown command '${installed_id}.${command}'` };
      try {
        return await cmd.invoke(args, ctx, invoker);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    };
    // UH-2/SS3c carrier SELECTION (impl-spec §3.1/§3.2): resolveHost derives the carrier
    // from the manifest's trust/host (host.ts enforces the security invariant — a
    // sandboxed app can never resolve in-process). trusted → InProcessHost (above);
    // child-process → the injected child_host_factory builds a ChildProcessHost with the
    // real HostDeps. The factory is late-injected by the launcher (it holds Operations /
    // taint / the cell writer — registry must NOT, to keep core↔app decoupled).
    //
    // FAIL-CLOSED (security invariant): if a child-process app is installed but no
    // factory was injected, we THROW — never silently fall back to in-process (that
    // would run untrusted code in the trusted domain, defeating resolveHost). A boot
    // that installs a sandboxed app MUST wire the factory.
    const kind = resolveHost(manifest);
    const managed = new Map<string, LockedManagedCommand>();
    for (const record of this.managedCatalog.values()) {
      const name = splitCommandName(record.full_name);
      if (name.app_id !== installed_id) continue;
      const command = commands.get(name.command);
      if (!command) {
        throw new AppManifestError(
          `managed catalog entry '${record.full_name}' has no installed ordinary command`,
          installed_id,
        );
      }
      try {
        validateManagedCommand(record, command, kind);
      } catch (error) {
        throw new AppManifestError(error instanceof Error ? error.message : String(error), installed_id);
      }
      managed.set(name.command, record);
    }
    const run_managed_command = async (
      command: string,
      args: unknown,
      envelope: InvocationEnvelopeV1,
    ): Promise<InvocationOutcome> => {
      const record = managed.get(command);
      if (!record) throw new Error(`no managed command: ${installed_id}.${command}`);
      return executeManagedCommand(record, args, envelope);
    };
    const reconcile_managed = async (
      command: string,
      args: unknown,
      envelope: InvocationEnvelopeV1,
    ): Promise<ReconciliationOutcome> => {
      const record = managed.get(command);
      if (!record) throw new Error(`no managed command: ${installed_id}.${command}`);
      return reconcileManagedCommand(record, args, envelope);
    };
    let host: AppHost;
    if (kind === 'in-process') {
      host = new InProcessHost(
        installed_id,
        ctx,
        () => this.runUninstallHook(installed_id),
        run_command,
        run_managed_command,
        reconcile_managed,
      );
    } else {
      if (!this.child_host_factory) {
        throw new AppManifestError(
          `app '${installed_id}' resolves to host '${kind}' but no child_host_factory is ` +
            `injected — cannot host an untrusted app in-process (fail-closed). Wire ` +
            `registry.child_host_factory at boot before installing sandboxed apps.`,
          installed_id,
        );
      }
      // The factory builds the carrier AppHost. PRODUCTION (launch boot) builds a real
      // ChildProcessHost (ignoring `in_process_parts`). A TEST factory (test/_support)
      // builds an InProcessHost from `in_process_parts` to exercise the policy/taint
      // ENGINE against a sandboxed manifest in-process — TEST-ONLY (no production path
      // assigns such a factory). The factory is NEVER reachable from app code.
      host = this.child_host_factory(installed_id, manifest, {
        ctx,
        run_uninstall: () => this.runUninstallHook(installed_id),
        run_command,
        run_managed_command,
        reconcile_managed,
      });
    }

    return {
      id: installed_id,
      manifest,
      ctx,
      host,
      state: cell.state,
      cell, // the LIVE cell (write_app_cell mutates this for a child-process app)
      commands,
      managed,
      builders,
      subscriptions,
    };
  }

  /**
   * INVARIANT #4 (runtime arm): owner='agent' is illegal even though the type
   * union already forbids it — a third-party manifest crossing an untyped
   * boundary could still carry it, so we reject at runtime too.
   */
  private assertLegalBuilder(app_id: string, builder: Builder): void {
    const owner = builder.owner as string;
    if (owner === 'agent')
      throw new AppManifestError(
        `builder '${builder.name}' has illegal owner 'agent' (INV #4)`,
        app_id,
      );
    if (owner !== 'system' && owner !== 'plugin' && owner !== 'tool')
      throw new AppManifestError(
        `builder '${builder.name}' has unknown owner '${owner}'`,
        app_id,
      );
  }

  /**
   * Index this App's builders by their declared output block names, enforcing
   * INVARIANT #3 (at most one owner builder per name). A clash across two Apps
   * is impossible by namespace (§3.1); a clash WITHIN an App's outputs is a
   * manifest bug → throw.
   */
  private indexBuilders(instance: AppInstance): void {
    for (const builder of instance.builders) {
      for (const out of builder.outputs) {
        const existing = this.ownerByBlockName.get(out);
        if (existing && existing !== builder)
          throw new AppManifestError(
            `block name '${out}' already owned by builder '${existing.name}' (INV #3)`,
            instance.id,
          );
        this.ownerByBlockName.set(out, builder);
      }
    }
  }

  /**
   * Build the AppContext handed to commands/builders/lifecycle hooks. `state`
   * is read-through to the mutable cell; `set_state` runs the updater, validates
   * the result against state_schema via the JSON-serializable guard (INV #14),
   * and only then commits. It does NOT pass PolicyEngine (INV #10).
   */
  private makeContext(
    app_id: string,
    manifest: AppManifest,
    cell: { state: unknown },
    commands: Map<string, CommandManifest>,
    builders: BuilderManifest[],
    subscriptions: Map<string, Array<(e: AppEvent) => void>>,
  ): AppContext {
    const registry = this;
    return {
      app_id,

      get state() {
        return cell.state;
      },

      set_state(updater: (s: unknown) => unknown): void {
        const next = updater(cell.state);
        // INV #14: validate BEFORE commit so a rejected transition leaves state
        // untouched. We deep-check JSON-serializability (no fn/cred/Block/class)
        // plus a shallow schema required-key check.
        assertJsonSerializable(next, app_id, '', new WeakSet());
        assertMatchesSchema(next, manifest.state_schema, app_id);
        // SS4a / 前置3: a SANDBOXED app's state is the projection source — gate its
        // BYTE size (the schema check is shape, not size). REJECT over-quota so the
        // cell stays at its previous value (a sandboxed app can't bloat the prompt /
        // poison the cache prefix). P0.4 GUARD2: a TRUSTED app that DECLARES projection is
        // also metered (its state reaches the prompt via the generic builder); a plain
        // trusted app stays unmetered (zero regression).
        assertStateWithinQuota(app_id, manifest.trust, next, undefined, manifest.projection != null);
        cell.state = next;
      },

      list_commands(): CommandManifest[] {
        return [...commands.values()];
      },
      list_builders(): BuilderManifest[] {
        return [...builders];
      },
      list_blocks(): Block[] {
        // v3.0: AppRegistry does not hold the BlockTree (single-writer lives in
        // core/block.ts). The runtime wires a tree reader in when it constructs
        // the registry; until then this is an empty projection.
        return registry.blockReader ? registry.blockReader(app_id) : [];
      },

      async invoke_command(full_name: string, args: unknown): Promise<CommandResult> {
        // Cross-App call re-enters the command path. In v3.0 the registry routes
        // directly; the runtime swaps in an Operations-backed router (which adds
        // PolicyEngine, INV #11) by setting `commandRouter`.
        //
        // Sandbox-taint propagation (SS3): inherit the CURRENT CHAIN trust and stamp it
        // onto the nested call's ctx. If this app (or any ancestor in the chain) is
        // sandboxed, the chain trust is `sandboxed`, so the engine's `effective_trust`
        // takes the stricter of the target's resolved trust and this inherited floor —
        // a nested call to a TRUSTED app still runs under the sandboxed ceiling, closing
        // the "trusted intermediary launders the taint" hole (registry.ts call site).
        //
        // DETACH-FAIL-CLOSED (team-lead ruling A: ALS + fail-closed, scope = app lane):
        // a chain store is absent when this call is dispatched from OUTSIDE the ALS
        // context — a genuine top-level entry with no enclosing `run_in_chain` (e.g. a
        // system-agent / wake path), or (defense-in-depth) a hypothetical context
        // escape. Treating absence as trusted would let a sandboxed-chain intermediary
        // launder the taint, so a NO-CHAIN call here is stamped `sandboxed` (strictest).
        //   Scope is exactly the APP lane: this site is unconditionally `invoker:'app'`,
        // so the fail-closed default never touches a top-level `agent`/`user` call (those
        // are chain roots and resolve normally — they don't route through here at all).
        //   tighten-only holds: the engine takes the STRICTER of target trust and this
        // stamp, so even a forged `trusted` cannot relax it. Accepted cost (team-lead):
        // a trusted handler that wants a privileged nested call must `await` it (stay in
        // the ALS chain = normal trusted); a DETACHED privileged call is a code smell and
        // is correctly fail-closed — so the "trusted-chain zero-regression" guarantee is
        // specifically for AWAITED chains. (VERIFIED: ALS propagates across
        // setTimeout/microtask/Promise.then — those do NOT escape; absence is real
        // top-level only.) Consume-refresh `via` reached chain-less also fail-closes to
        // sandboxed but is harmless: `via` is asserted readonly + pulled via invoke_query
        // (ops dropped), so no op / no dangerous cap → the sandboxed ceiling never bites.
        const ctx: InvokerContext = {
          invoker: 'app',
          identity: app_id,
          trust: current_chain_trust() ?? 'sandboxed',
        };
        if (registry.commandRouter) return registry.commandRouter(full_name, args, ctx);
        return registry.route(full_name, args, ctx);
      },

      async read(_blockname: BlockName): Promise<Block[] | BlockView[]> {
        // INV #22: read returns COPIES across an App boundary. Wired by the
        // runtime alongside the BlockTree; empty until then.
        return registry.blockReadCopies ? registry.blockReadCopies(_blockname) : [];
      },

      on(event: string, handler: (e: AppEvent) => void): void {
        const list = subscriptions.get(event) ?? [];
        list.push(handler);
        subscriptions.set(event, list);
      },
      emit(event: string, payload: unknown): void {
        // INV #22: emit is fire-and-forget; handlers must not add blocking gates.
        registry.dispatchEvent(event, { topic: event, payload });
      },

      spawn_system_agent(_spec: {
        goal: string;
        trigger: 'post_turn' | 'on_idle' | 'on_event';
        budget: TokenBudget;
      }): SystemAgentHandle {
        // v3.0 stub: no concrete App needs a background agent yet (framework
        // only — see ARCHITECTURE.md scope). Returns an inert handle so call
        // sites compile and a future runtime can swap in a real spawner.
        return {
          id: `${app_id}:system_agent:${manifest.id}`,
          stop() {
            /* no-op in v3.0 */
          },
        };
      },

      wake(event: WakeEvent): void {
        // §8.2 messages-wake seam. The runtime injects `wakeHook` at boot; until
        // then this is inert (an App installed without a running runtime — e.g. a
        // builder-only test — does not throw). The App calls this AFTER it has
        // durably recorded the triggering fact (e.g. appended to inbox.jsonl).
        registry.wakeHook?.(event);
      },

      report_input(d: InputDescriptor): void {
        // actions §2.1 input seam. Clone of `wake` above: the runtime injects
        // `inputHook` at boot; until then this is inert (an App installed without a
        // running runtime — e.g. a builder-only test — does not throw). The App calls
        // this in its ingest handler AFTER mapping its input into the public fields.
        // Pure telemetry: it never mutates the tree (asymmetric to `wake`, which drives
        // on_wake behavior — `inputHook` drives only a telemetry `emitInput`).
        registry.inputHook?.(d);
      },
    };
  }

  /** Deliver an emitted event to every App that subscribed to its topic. */
  private dispatchEvent(topic: string, event: AppEvent): void {
    for (const id of [...this.apps.keys()].sort()) {
      const handlers = this.apps.get(id)!.subscriptions.get(topic);
      if (!handlers) continue;
      for (const h of handlers) {
        try {
          h(event);
        } catch {
          /* fire-and-forget: a faulty subscriber never blocks the emitter */
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Runtime wiring seams (set by the runtime; optional in v3.0)
  // --------------------------------------------------------------------------

  /** Routes cross-App invoke_command through Operations (adds PolicyEngine). */
  commandRouter?: (
    full_name: string,
    args: unknown,
    invoker: InvokerContext,
  ) => Promise<CommandResult>;

  /** Returns the blocks under an App's namespace (read from the BlockTree). */
  blockReader?: (app_id: string) => Block[];

  /** Returns COPIES of blocks for a name (INV #22), for cross-App read. */
  blockReadCopies?: (blockname: BlockName) => Block[];

  /**
   * Wakes the AgentRuntime (§8.2). The runtime sets this to a thunk over its own
   * `on_wake` at boot; backs `AppContext.wake`. Until set, `ctx.wake` is inert.
   */
  wakeHook?: (event: WakeEvent) => void;

  /**
   * Reports an external input to the runtime (actions §2.1). The runtime sets this to a
   * thunk over its own `emitInput` at boot; backs `AppContext.report_input`. Until set,
   * `ctx.report_input` is inert. Mirrors `wakeHook` (late-injected), but drives a PURE
   * telemetry emit — it carries no tree mutation and no `on_wake` behavior.
   */
  inputHook?: (d: InputDescriptor) => void;

  /**
   * Builds the carrier AppHost for a child-process (resolveHost-derived) app (UH-2/SS3c).
   * Late-injected (same pattern as commandRouter/wakeHook); `instantiate` calls it when
   * `resolveHost` yields `'child-process'`, FAIL-CLOSED throwing if it is absent.
   *
   * Two — and ONLY two — assigners (footgun guard, team-lead / Raven SS3c hard-gate):
   *   - PRODUCTION launch boot → builds a REAL `ChildProcessHost` with the live
   *     `HostDeps` (Operations / taint / authoritative cell writer); it IGNORES
   *     `in_process_parts`. This is the only production path for a sandboxed app.
   *   - TEST `test/_support/inProcessChildFactory` → builds an `InProcessHost` FROM
   *     `in_process_parts`, so an engine test (policy row / taint chain) can run a
   *     sandboxed MANIFEST in-process without forking. TEST-ONLY.
   * The two are NEVER mixed, and this field is NEVER reachable from app code (apps hold
   * an AppContext, not the registry) — so "sandboxed runs in-process" is possible ONLY
   * via an explicitly-injected test factory, never in production.
   *
   * `in_process_parts` carries the registry-built pieces an InProcessHost needs (live
   * ctx + hook-only uninstall + local command runner) so a TEST factory can build one;
   * a production ChildProcessHost factory ignores them.
   */
  child_host_factory?: (
    app_id: string,
    manifest: AppManifest,
    in_process_parts: {
      ctx: AppContext;
      run_uninstall: () => void;
      run_command: (
        command: string,
        args: unknown,
        invoker: InvokerContext,
      ) => Promise<CommandResult>;
      run_managed_command: (
        command: string,
        args: unknown,
        envelope: InvocationEnvelopeV1,
      ) => Promise<InvocationOutcome>;
      reconcile_managed: (
        command: string,
        args: unknown,
        envelope: InvocationEnvelopeV1,
      ) => Promise<ReconciliationOutcome>;
    },
  ) => AppHost;
}

// ============================================================================
// Contract schema-shape helpers (R-1 declaration-vs-declaration comparison)
// ============================================================================

/**
 * The `type` keyword of a JsonSchema, or undefined when absent / not a string.
 * Used by the assemble-time check to compare a contract's `output_schema` with a
 * via command's `result_schema` at the minimal "same scalar/kind" granularity the
 * briefing allows (full schema-vs-schema subsumption is out of scope here).
 */
function schemaType(schema: JsonSchema | undefined): string | undefined {
  const t = schema?.['type'];
  return typeof t === 'string' ? t : undefined;
}

/** A readable label for a schema type in a warning (handles the typeless case). */
function describeType(t: string | undefined): string {
  return t === undefined ? '(none)' : `'${t}'`;
}

// ============================================================================
// §5.3 — topological sort over depends_on (Kahn's algorithm + cycle report)
// ============================================================================

function topoSort(manifests: AppManifest[]): AppManifest[] {
  const byId = new Map<string, AppManifest>();
  for (const m of manifests) byId.set(m.id, m);

  // Deterministic node order so a given input set always installs identically.
  const ids = [...byId.keys()].sort();
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of ids) {
    indegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of ids) {
    for (const dep of byId.get(id)!.depends_on) {
      if (!byId.has(dep))
        throw new AppManifestError(`missing dependency '${dep}'`, id);
      indegree.set(id, indegree.get(id)! + 1);
      dependents.get(dep)!.push(id);
    }
  }

  // Ready queue kept sorted for determinism.
  const ready = ids.filter((id) => indegree.get(id) === 0).sort();
  const ordered: AppManifest[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(byId.get(id)!);
    for (const dep of dependents.get(id)!.sort()) {
      indegree.set(dep, indegree.get(dep)! - 1);
      if (indegree.get(dep) === 0) {
        ready.push(dep);
        ready.sort();
      }
    }
  }

  if (ordered.length !== ids.length) {
    // Recover a representative cycle for the error message.
    const remaining = ids.filter((id) => indegree.get(id)! > 0);
    throw new AppDependencyCycleError(traceCycle(remaining, byId));
  }
  return ordered;
}

/** Walk depends_on edges among the still-blocked nodes to surface a cycle. */
function traceCycle(remaining: string[], byId: Map<string, AppManifest>): string[] {
  const inSet = new Set(remaining);
  const start = remaining.slice().sort()[0];
  if (start === undefined) return [];
  const path: string[] = [];
  const onPath = new Set<string>();
  let cursor: string | undefined = start;
  while (cursor !== undefined && !onPath.has(cursor)) {
    path.push(cursor);
    onPath.add(cursor);
    cursor = byId.get(cursor)!.depends_on.filter((d) => inSet.has(d)).sort()[0];
  }
  if (cursor !== undefined) path.push(cursor); // close the loop
  return path;
}
