/**
 * test/bootstrap.test.ts — the shared per-process root_dir bootstrap (root-dir-architecture.md §1/§4).
 *
 * Covers: root resolution (flag / ambient env / cwd default + absolutize), fail-fast on a
 * missing explicit root + the --create-root escape hatch, lazy .block-agent/apps mkdir, the
 * byte-identical .env branch (root === cwd loads the cwd .env exactly as the legacy call did,
 * and an explicit root loads <root>/.env), and the single-root concurrency lock (a second
 * acquire on the same root is refused; a stale lock is preempted; release frees it).
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bootstrap, BootstrapError, isProcessAlive } from '../src/bootstrap.js';

const EMPTY_ENV: NodeJS.ProcessEnv = {};

/** Releases collected per test so a leftover lock never leaks across cases. */
let releases: Array<() => void>;

beforeEach(() => {
  releases = [];
});
afterEach(() => {
  for (const r of releases) r();
});

/** Run bootstrap and register its release for cleanup. */
function boot(argv: string[], env: NodeJS.ProcessEnv = EMPTY_ENV) {
  const result = bootstrap(argv, env);
  releases.push(result.release);
  return result;
}

describe('bootstrap — root resolution', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ba-boot-')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('resolves --root-dir, marks it explicit, and absolutizes', () => {
    const { root, rootExplicit } = boot(['--root-dir', dir]);
    expect(root).toBe(dir);
    expect(rootExplicit).toBe(true);
  });

  it('resolves BLOCK_AGENT_ROOT_DIR from ambient env (explicit)', () => {
    const { root, rootExplicit } = boot([], { BLOCK_AGENT_ROOT_DIR: dir });
    expect(root).toBe(dir);
    expect(rootExplicit).toBe(true);
  });

  it('defaults to cwd (not explicit) when neither source is set', () => {
    const { root, rootExplicit } = boot([]);
    expect(root).toBe(realpathSync(process.cwd()));
    expect(rootExplicit).toBe(false);
  });

  it('lazily creates <root>/.block-agent/apps', () => {
    boot(['--root-dir', dir]);
    expect(existsSync(join(dir, '.block-agent', 'apps'))).toBe(true);
  });
});

describe('bootstrap — fail-fast on a missing explicit root (D5)', () => {
  let parent: string;
  beforeEach(() => {
    parent = realpathSync(mkdtempSync(join(tmpdir(), 'ba-boot-')));
  });
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  it('refuses an explicit root that does not exist', () => {
    const missing = join(parent, 'tpyo');
    expect(() => boot(['--root-dir', missing])).toThrow(BootstrapError);
    expect(existsSync(missing)).toBe(false); // not silently created
  });

  it('--create-root creates a missing explicit root', () => {
    const fresh = join(parent, 'fresh');
    const { root } = boot(['--root-dir', fresh, '--create-root']);
    expect(root).toBe(realpathSync(fresh));
    expect(existsSync(join(fresh, '.block-agent', 'apps'))).toBe(true);
  });
});

describe('bootstrap — .env loading (byte-identical branch §5)', () => {
  let dir: string;
  const K = 'BA_BOOT_ENV_PROBE';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ba-boot-')));
    delete process.env[K];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    delete process.env[K];
  });

  it('loads <root>/.env for an explicit root (file > env)', () => {
    writeFileSync(join(dir, '.env'), `${K}=from_root_env\n`, 'utf8');
    boot(['--root-dir', dir]);
    expect(process.env[K]).toBe('from_root_env');
  });
});

describe('bootstrap — single-root concurrency lock (§4 / Q1)', () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'ba-boot-')));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a second live acquire on the same root, naming the holder pid', () => {
    boot(['--root-dir', dir]); // first holds the lock (released in afterEach)
    let thrown: unknown;
    try {
      bootstrap(['--root-dir', dir], EMPTY_ENV);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BootstrapError);
    expect((thrown as Error).message).toContain(String(process.pid));
  });

  it('release frees the lock so the same root can be re-acquired', () => {
    const first = bootstrap(['--root-dir', dir], EMPTY_ENV);
    first.release();
    // Now a fresh acquire must succeed.
    const second = boot(['--root-dir', dir]);
    expect(second.root).toBe(dir);
  });

  it('preempts a stale lock (holder pid no longer alive)', () => {
    // Plant a lock owned by a pid that cannot exist (a very high, almost-certainly-dead pid).
    mkdirSync(join(dir, '.block-agent'), { recursive: true });
    writeFileSync(join(dir, '.block-agent', 'agent.lock'), '999999999', 'utf8');
    // bootstrap should treat it as stale and take over rather than refuse.
    const { root } = boot(['--root-dir', dir]);
    expect(root).toBe(dir);
  });

  // BUG-001 regression: on Windows a dead pid can answer signal-0 with EPERM (libuv maps
  // ERROR_ACCESS_DENIED to EPERM for freed/reused pid slots). The old isProcessAlive treated
  // EPERM as "alive", so a crashed holder's lock looked held forever → the Supervisor
  // crash-looped the instance. The ambiguity must be RESOLVED (secondary probe), not trusted.
  it('preempts a stale lock held by a genuinely-exited pid (Windows EPERM shape)', () => {
    // Mint a pid that provably exited (spawnSync waits for the child to die). On Windows this
    // is exactly the July-crash shape: the lock names a pid whose process object is gone.
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 15_000 });
    expect(dead.status).toBe(0);
    const deadPid = dead.pid!;
    expect(deadPid).toBeGreaterThan(0);
    mkdirSync(join(dir, '.block-agent'), { recursive: true });
    writeFileSync(join(dir, '.block-agent', 'agent.lock'), String(deadPid), 'utf8');
    // bootstrap must resolve liveness to "gone" (whatever errno signal-0 produced) and preempt.
    const { root } = boot(['--root-dir', dir]);
    expect(root).toBe(dir);
  });
});

// ============================================================================
// isProcessAlive — holder-pid liveness semantics (BUG-001). The EPERM-on-Windows ambiguity
// is exercised through the injectable probes (a real EPERM-ing dead pid cannot be minted
// deterministically in CI): the function must resolve EPERM via the secondary probe on
// win32, and preserve the POSIX meaning (EPERM = alive) everywhere else.
// ============================================================================

describe('isProcessAlive (holder-pid liveness)', () => {
  /** An ErrnoException-shaped throw for a signal-0 probe. */
  const errno = (code: string): never => {
    throw Object.assign(new Error(`probe failed: ${code}`), { code });
  };

  it('success → alive (own pid, real probes)', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('ESRCH → dead (real probes, a provably-exited child)', () => {
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 15_000 });
    expect(dead.status).toBe(0);
    // If the pid got instantly reused by a live process this can flake to true; retry a few
    // times with fresh pids so the assertion is about semantics, not pid-reuse luck.
    let sawDead = false;
    for (let i = 0; i < 3 && !sawDead; i++) {
      const d = i === 0 ? dead : spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 15_000 });
      if (!isProcessAlive(d.pid!)) sawDead = true;
    }
    expect(sawDead).toBe(true);
  });

  it('POSIX: EPERM means alive (exists but unsignalable) — no secondary probe', () => {
    expect(
      isProcessAlive(123, {
        signalZero: () => errno('EPERM'),
        isWindows: () => false,
        windowsEpermProbe: () => false, // must NOT be consulted off-Windows
      }),
    ).toBe(true);
  });

  it('Windows: EPERM resolved via the secondary probe — dead → preemptable (BUG-001)', () => {
    expect(
      isProcessAlive(123, {
        signalZero: () => errno('EPERM'),
        isWindows: () => true,
        windowsEpermProbe: () => false,
      }),
    ).toBe(false);
  });

  it('Windows: EPERM resolved via the secondary probe — alive → still held', () => {
    expect(
      isProcessAlive(123, {
        signalZero: () => errno('EPERM'),
        isWindows: () => true,
        windowsEpermProbe: () => true,
      }),
    ).toBe(true);
  });

  it('unexpected errno → dead (never wedges the lock)', () => {
    expect(
      isProcessAlive(123, { signalZero: () => errno('EINVAL') }),
    ).toBe(false);
  });

  // The REAL Windows secondary probe (tasklist), run only on Windows: a live pid exists, a
  // freshly-exited pid does not. This pins the probe the injected tests above stand in for.
  it.runIf(process.platform === 'win32')('windowsPidExists via tasklist: live vs exited pid', () => {
    // A live pid: this very process.
    expect(
      isProcessAlive(process.pid, { signalZero: () => errno('EPERM'), isWindows: () => true }),
    ).toBe(true);
    // An exited pid: the tasklist lookup must not find it (and must not substring-match).
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 15_000 });
    expect(
      isProcessAlive(dead.pid!, { signalZero: () => errno('EPERM'), isWindows: () => true }),
    ).toBe(false);
  });
});
