/**
 * browser.ts — the shared STEALTH Chromium context for web_fetch.
 *
 * Separate from the wrapped @playwright/mcp browser (that one drives debugging;
 * this one is disguised to pass as a real person while fetching/rendering pages).
 * One persistent lifecycle — launch once, reuse, and close after
 * E2E_PROOF_MCP_BROWSER_IDLE_MS with no fetch on it (src/lifetime.ts; the next
 * fetch relaunches). Every browser launched here is registered there.
 *
 * CONCURRENCY: the profile is drawn from a small numbered POOL, not one fixed dir.
 * Chromium holds a SingletonLock on a persistent profile for the life of the
 * browser (on Windows, an exclusively-held `lockfile` instead — see
 * lockfileState), so two user-scoped instances (two concurrent Claude Code sessions)
 * sharing one dir meant the second's launch was refused — correctly, the lock is
 * live, not stale — and every web_fetch on it read back `blocked`. Each instance
 * now takes the first pool slot no live chrome holds, so every session keeps a
 * STABLE dir and its cookie/reputation continuity, not just whoever launched
 * first. This profile carries no identity (auth lives in session_* storageState
 * artifacts, see stealth.ts), so per-instance isolation costs nothing but that
 * continuity — which is exactly what the pool preserves. The browser_* browser
 * draws from its own pool by the same mechanism (`launchOnPool`).
 *
 * Stealth layer is manual only — NO playwright-extra/stealth plugin (it wraps
 * Playwright and is a dedupe/compat hazard against the exact-pinned playwright
 * version). WebGL/canvas spoofing is escalation-only and intentionally absent.
 *
 * IMPORTANT: never log to stdout (MCP stdio stream). Use stderr.
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { chromium, type BrowserContext, type Page } from 'playwright';

import { seedConsent } from './consent.js';
import { keepSavedBotCookies, type Jar } from './extract.js';
import {
  browserProfileName,
  envNumber,
  FETCH_PROFILE_NAME,
  normDir,
  playwrightRegistryDir,
  profileNameRe,
  CLOSE_GRACE_MS,
  killBrowsersOn,
  trackBrowser,
  type BrowserHandle,
} from './lifetime.js';
import { humanCapturePath, ownerOnlyDir, reassertOwnerOnly, sessionsDir, sessionsDirs } from './secrets.js';
import { canonicalHost } from './wall-refusals.js';
import { cacheBase, findState, statePath, stateRoots } from './state-path.js';
import {
  BROWSER_CHANNEL,
  browserGlibcEnv,
  CHROME_MAJOR,
  OWN_SIGNALS,
  stealthArgs,
  STEALTH_INIT,
  STEALTH_LAUNCH,
  stealthContextOptions,
} from './stealth.js';
import { env } from './env.js';
import { startVirtualDisplay, virtualDisplayEnv } from './xvfb.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:browser]', ...args);

/** How many persistent pool slots to try before the pid-keyed temp fallback. */
const PROFILE_POOL_SIZE = 8;

/**
 * One family of pooled profiles. Two exist: web_fetch's stealth profiles, and the
 * wrapped @playwright/mcp browser that drives browser_* (src/upstream.ts, which
 * defines that pool). They are separate pools on purpose — a login clicked
 * through in browser_* must not ride along on stealth fetches — but they share
 * every rule below.
 */
export interface ProfilePool {
  /** Slot 1's dir, resolved on every call; slots 2..N are `<slot 1>-2` and up. */
  slot1: () => string;
  /** Prefix of the pid-keyed temp fallback. Also how the reaper recognizes it. */
  tempMark: string;
  /** Put between the mark and the pid in the temp dir's name (e.g. a workspace key). */
  tempKey?: () => string;
  /** A dir pinned from the environment: one dir, no pool, no fallback. */
  override?: () => string | undefined;
}

export const FETCH_POOL: ProfilePool = {
  /**
   * Slot 1 is the historical `profile` dir, so a single instance keeps the
   * reputation it already accumulated. Read from the environment on every call —
   * the cache root is not fixed for the life of the process.
   */
  // playwright-mcp's `profile` is used IN PLACE while there is no new one, so the
  // reputation carries over (src/state-path.ts findState); its lock arbitrates
  // between the two servers exactly as between two of either.
  slot1: () => findState(cacheBase(), 'profile'),
  tempMark: 'pwmcp-fetch-',
  /**
   * An explicit override wins so a SECOND instance (e.g. the krull-web-broker's
   * dedicated HTTP host instance running alongside a Claude Code stdio instance)
   * can be pinned to its own persistent profile: one dir, no pool, no fallback.
   */
  override: () => env('PROFILE_DIR'),
};

/** The pool candidates, best first: slot 1, then its numbered siblings. */
function profilePool(pool: ProfilePool): string[] {
  const first = pool.slot1();
  return [first, ...Array.from({ length: PROFILE_POOL_SIZE - 1 }, (_, i) => `${first}-${i + 2}`)];
}

/** Last resort when every pool slot is held: unique by construction, so it cannot collide. */
const tempProfileDir = (pool: ProfilePool): string =>
  path.join(os.tmpdir(), `${pool.tempMark}${pool.tempKey?.() ?? ''}${process.pid}`);

/**
 * Pick the profile dir to launch on. Pure — it only reads locks; making a stale
 * slot usable is `launchOnPool()`'s pre-clear.
 *
 * A stale lock does NOT count as occupied: that slot is recoverable and stays
 * preferred over a lower-reputation one further down the pool.
 */
function selectProfile(pool: ProfilePool): string {
  const override = pool.override?.();
  if (override) return override;
  for (const dir of profilePool(pool)) if (!isOccupied(dir)) return dir;
  const temp = tempProfileDir(pool);
  log(`all ${PROFILE_POOL_SIZE} pooled profiles are in use — falling back to ${temp}`);
  return temp;
}

let ctxPromise: Promise<BrowserContext> | undefined;
let liveContext: BrowserContext | undefined;
/** The shared context's registry handle (src/lifetime.ts) while it is up. */
let liveHandle: BrowserHandle | undefined;
/** A close in flight: the next launch waits for it, so the profile's lock is free again. */
let closing: Promise<unknown> | undefined;
/** The profile the current launch opened (or is opening): what a close that runs out of time kills on. */
let launchDir: string | undefined;
/** Bumped by every close: a launch that finishes after the close of its own generation is discarded. */
let generation = 0;

/**
 * Fetches using the shared context right now. Counted HERE, not from its pages:
 * the persistent context keeps its default page for its whole life, so a page
 * count is never zero. While this is above zero the context is never idle-closed.
 */
let users = 0;

/**
 * Take the shared context for one fetch. Call BEFORE getStealthContext() and
 * call what it returns when the fetch is done with its page, so an idle close
 * can never land between the two (src/tools/web-fetch.ts fetchOnce).
 */
export function useStealthContext(): () => void {
  users += 1;
  liveHandle?.touch();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users -= 1;
    liveHandle?.touch();
  };
}

/**
 * Lazily launch (once) and return the shared stealth context. Persistent profile
 * so cookies + reputation accumulate across runs. Subsequent calls reuse it.
 *
 * The memo holds only a WORKING context. A failed launch is never cached: the
 * usual causes (a stale profile lock from a chrome that died, a browser mid-
 * upgrade) are transient, and memoizing the rejected promise turned a passing
 * fault into a permanent one that only an MCP-server restart could clear —
 * every later call replaying one byte-identical error. Same for a context that
 * dies after a good launch: `close` drops it from the memo, so the next caller
 * relaunches instead of getting a corpse.
 */
export async function getStealthContext(): Promise<BrowserContext> {
  const pending = (ctxPromise ??= launch());
  try {
    return await pending;
  } catch (err) {
    if (ctxPromise === pending) ctxPromise = undefined;
    throw err;
  }
}

async function launch(): Promise<BrowserContext> {
  const gen = generation;
  await closing;
  const stale = () => gen !== generation;
  const { context, dir } = await launchOnPool(FETCH_POOL, (d) => {
    if (stale()) throw new Error('the stealth context was closed while it launched');
    launchDir = d;
    return openProfile(d);
  });
  if (stale()) {
    // closeBrowser ran while this launch was in flight and has already let the next one go: this
    // context belongs to nobody. Close it (bounded, the kill behind it) and fail this caller.
    await closeWithin(Promise.resolve(context), dir);
    throw new Error('the stealth context was closed while it launched');
  }
  liveContext = context;
  // Idle close (src/lifetime.ts): the 2026-11-24 incident's web_fetch profile had
  // sat idle 11+ hours under a session that was still open. Closed after the idle
  // time with no fetch on it; the next fetch relaunches on the same pool slot.
  const handle = trackBrowser({
    kind: 'web_fetch',
    userDataDir: dir,
    idleClose: true,
    busy: () => users > 0,
    // An idle close (or one to make room) also clears this profile's caches,
    // keeping its cookies (Issue i3, pruneFetchProfile).
    close: () => closeBrowser({ keepTemp: true, prune: dir }),
  });
  liveHandle = handle;
  context.once('close', () => {
    handle.done();
    if (liveContext !== context) return;
    liveContext = undefined;
    liveHandle = undefined;
    ctxPromise = undefined;
    log('stealth context closed — next fetch will relaunch');
  });
  log(`stealth context up (chrome/${CHROME_MAJOR}, profile=${dir})`);
  return context;
}

/**
 * Open a persistent profile from `pool` with `open`, never hard-failing on
 * contention: reap orphaned temp profiles, take the first free slot, and recover
 * once from a stale lock or a slot taken mid-launch. Shared by web_fetch and the
 * browser_* browser (src/upstream.ts), so there is one pool mechanism, not two.
 */
export async function launchOnPool<T>(
  pool: ProfilePool,
  open: (dir: string) => Promise<T>,
): Promise<{ context: T; dir: string }> {
  reapOrphanTempProfiles(pool);
  let dir = claimTempProfile(pool, selectProfile(pool));
  // Made here as Playwright would make it (recursive, 0700), so a path that cannot be a dir fails
  // BEFORE the launch: Playwright makes its playwright-artifacts-* dir first and never removes it when
  // its own mkdir throws (MEASURED 2026-12-04, run i1-tmp-leftovers: one per failed launch).
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  clearStaleSingletons(dir);
  let context: T;
  try {
    context = await open(dir);
  } catch (err) {
    // A chrome that dies without cleaning up leaves its singleton files behind
    // and every later launch refuses the profile. If the lock went stale during
    // this launch, clear it and retry once rather than making the user delete
    // files by hand.
    if (clearStaleSingletons(dir)) {
      log('retrying launch after clearing a stale profile lock');
      context = await open(dir);
    } else if (!pool.override?.() && isOccupied(dir)) {
      // Lost a start-up race: a sibling instance took this slot between the
      // occupancy check and the launch. Re-select once — contention must never
      // hard-fail a fetch. An override is pinned to its one dir and still throws.
      dir = claimTempProfile(pool, selectProfile(pool));
      log(`profile was taken mid-launch — retrying on ${dir}`);
      context = await open(dir);
    } else throw err;
  }
  return { context, dir };
}

/**
 * Make sure a temp fallback profile is a private dir of this user before chrome
 * writes into it. Pooled slots live under the user's own cache dir; the temp
 * fallback lives in the shared os.tmpdir() under a guessable name (mark,
 * workspace hash, pid). Chrome creates a missing profile dir 0700, but it takes
 * an EXISTING path as it finds it — a dir another local user made, or a symlink
 * to one — and a browser_* profile holds whatever logins the model clicked
 * through. So the dir is created here, 0700 and non-recursive, and a pre-existing
 * one is used only when it is a real dir (not a symlink) owned by this uid with
 * no group/other bits. Anything else fails the launch loudly rather than writing
 * a profile somewhere another account controls. Other dirs pass through as-is.
 * win32: os.tmpdir() is the per-user %TEMP% and there is no uid or mode to read,
 * so only the symlink check applies. NOT VERIFIED ON WINDOWS.
 */
function claimTempProfile(pool: ProfilePool, dir: string): string {
  if (dir !== tempProfileDir(pool)) return dir;
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    return dir;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const st = fs.lstatSync(dir);
  const posix = process.platform !== 'win32';
  const uid = process.getuid?.();
  const ours =
    st.isDirectory() &&
    (!posix || ((uid === undefined || st.uid === uid) && (st.mode & 0o077) === 0));
  if (!ours)
    throw new Error(
      `refusing temp profile ${dir}: it already exists and is not a private directory owned by this user`,
    );
  return dir;
}

/**
 * One headless stealth Chrome on a persistent profile: the fetch pool's, or a
 * session's read profile. `args` defaults to stealthArgs() (STEALTH_ARGS, plus
 * the GPU flags only when E2E_PROOF_MCP_GPU=1 and a usable GPU is confirmed;
 * SwiftShader otherwise), which is all a read profile ever gets; the fetch pool
 * adds its cache cap (openProfile).
 */
async function launchStealthProfile(dir: string, args: string[] = stealthArgs()): Promise<BrowserContext> {
  const context = await chromium.launchPersistentContext(dir, {
    ...OWN_SIGNALS,
    channel: BROWSER_CHANNEL,
    headless: true,
    args,
    // The private glibc a legacy host's browser was patched onto (stealth.ts).
    // undefined everywhere else, which Playwright reads as "not given". This
    // launch is already unsandboxed — Playwright's chromiumSandbox default is
    // false — so it needs nothing else for such a host.
    env: browserGlibcEnv(),
    ...stealthContextOptions,
  });
  await context.addInitScript(STEALTH_INIT);
  return context;
}

/**
 * The fetch pool's HTTP disk cache cap, in bytes (Issue i3): Chrome evicts past it
 * rather than letting `Default/Cache` grow without bound between prunes. A
 * browser-side limit no page can read, so it is no part of the fingerprint.
 */
export const FETCH_DISK_CACHE_BYTES = 64 * 1024 * 1024;

async function openProfile(dir: string): Promise<BrowserContext> {
  const context = await launchStealthProfile(dir, [...stealthArgs(), `--disk-cache-size=${FETCH_DISK_CACHE_BYTES}`]);
  await seedConsent(context);
  return context;
}

/** Chrome's profile-ownership markers. SingletonLock is a symlink to `host-pid`. */
const SINGLETON_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];
/** Every file by which a running Chrome holds its profile: the singletons, and Windows' `lockfile` (lockfileState). */
const CHROME_HOLD_FILES = [...SINGLETON_FILES, 'lockfile'];

/**
 * True when the profile's SingletonLock names a process that is gone (or another
 * machine) — i.e. the lock is a corpse, not a live conflict. Exported for tests.
 */
export function isStaleLock(dir: string): boolean {
  let target: string;
  try {
    target = fs.readlinkSync(path.join(dir, 'SingletonLock'));
  } catch {
    return false; // no lock, or not a symlink — nothing to recover
  }
  const dash = target.lastIndexOf('-');
  const pid = Number(target.slice(dash + 1));
  if (dash === -1 || !Number.isInteger(pid) || pid <= 0) return true;
  if (target.slice(0, dash) !== os.hostname()) return true; // written on another host
  return !pidAlive(pid); // a live owner is a real conflict, not ours to clear
}

/** Liveness probe. EPERM means the process exists but is another user's. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 = probe, kills nothing
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * True when a LIVE chrome holds this profile — a conflict we must route around.
 * `isStaleLock` cannot answer this alone: it reports false both for "no lock"
 * (free) and "live lock" (occupied); the difference is whether a lock exists.
 */
export function isOccupied(dir: string): boolean {
  if (process.platform === 'win32') return lockfileState(dir) === 'live'; // NOT VERIFIED ON WINDOWS
  try {
    fs.readlinkSync(path.join(dir, 'SingletonLock'));
  } catch {
    return false; // no lock, or not a symlink — the slot is free
  }
  return !isStaleLock(dir);
}

/** What a Windows profile's `lockfile` says about who holds the profile. */
export type LockfileState = 'free' | 'stale' | 'live';

/** Open for write WITHOUT creating or truncating, then close at once. */
const openForWrite = (file: string): void => fs.closeSync(fs.openSync(file, 'r+'));

/**
 * The win32 occupancy probe. Chrome on Windows never creates the POSIX
 * Singleton* files (process_singleton_win.cc); it holds `<profile>/lockfile`
 * open for the life of the browser with GENERIC_WRITE, share mode
 * FILE_SHARE_READ only, and FILE_FLAG_DELETE_ON_CLOSE. So:
 *   - no file (ENOENT)              → 'free'
 *   - opens for write               → 'stale': nobody holds it. A chrome that lost
 *                                     power never ran its delete-on-close; chrome
 *                                     itself reclaims such a file (CREATE_ALWAYS
 *                                     succeeds), so the slot is usable and there is
 *                                     nothing for us to clear
 *   - any other error               → 'live': EBUSY is the sharing violation a
 *                                     running chrome's handle causes; EPERM/EACCES
 *                                     is a delete-pending or foreign-owned file.
 *                                     Conservative on purpose — a slot we cannot
 *                                     probe is a slot we do not take, and the pool's
 *                                     last resort is a temp dir, never a hard fail.
 * Existence alone is NOT the test: it would burn a slot for good after one power
 * loss. `'r+'` rather than `'w'` so a free dir never gets a lockfile of ours.
 * The probe holds its handle for one open/close; a sibling chrome starting in
 * exactly that instant would see a sharing violation and fail its launch once.
 *
 * Pure apart from `probe`, and platform-independent, so tests drive it on any
 * OS: real files cover 'free' and 'stale'; an injected probe throwing an EBUSY
 * errno covers 'live', which needs a real Windows sharing violation otherwise.
 * NOT VERIFIED ON WINDOWS.
 */
export function lockfileState(dir: string, probe: (file: string) => void = openForWrite): LockfileState {
  try {
    probe(path.join(dir, 'lockfile'));
    return 'stale';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'free' : 'live';
  }
}

/**
 * Reap `pool`'s pid-keyed temp profiles (any workspace's) left behind by an
 * instance that was killed before `closeBrowser()` or `closeUpstream()` could
 * run. Follows the reap pattern in tools/session.ts: only MARK-ed dirs are eligible and an owner
 * that might still be alive is never touched — here the dir name IS the record
 * (the pid is in it), so there is no registry file to keep in sync, and no
 * process to kill: the browser is this module's own Playwright child, which dies
 * with it. Pooled profiles are persistent and are never reaped HERE; one nobody
 * has used for profileStaleMs() is cleanStaleProfiles' (below).
 */
function reapOrphanTempProfiles(pool: ProfilePool): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(os.tmpdir());
  } catch {
    return; // no readable tmpdir — nothing to reap
  }
  for (const name of entries) {
    if (!name.startsWith(pool.tempMark)) continue;
    const pid = Number(name.slice(name.lastIndexOf('-') + 1)); // the pid is always last
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === process.pid || pidAlive(pid)) continue; // owner may still be running
    const dir = path.join(os.tmpdir(), name);
    if (isOccupied(dir)) continue; // a live chrome still holds it
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

/** Remove a dead chrome's singleton files. Returns true if it cleared any. */
function clearStaleSingletons(dir: string): boolean {
  if (!isStaleLock(dir)) return false;
  for (const f of SINGLETON_FILES) fs.rmSync(path.join(dir, f), { force: true });
  log('cleared a stale profile lock left by a dead chrome');
  return true;
}

/**
 * Jittered pacing delay — never fire scrapes in a tight synchronous burst.
 * Deterministic jitter from a seed so a parity run is reproducible; defaults to
 * a fixed mid-range delay (Math.random is unavailable in some sandboxes).
 */
export function paceMs(base = 350, jitterSeed = 0.5): number {
  const clamped = Math.max(0, Math.min(1, jitterSeed));
  return Math.round(base + clamped * base);
}

export function pace(base = 350, jitterSeed = 0.5): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, paceMs(base, jitterSeed)));
}

/** Close the shared context (server shutdown / tests). Never throws — a context
 *  that failed to launch is already gone, and shutdown must not hang on it.
 *
 *  Also drops this process's temp fallback profile if the pool was full and one
 *  was created, but only once the close confirmed its Chrome gone (F1): after a
 *  close that could not confirm it, a live Chrome may still hold that profile, so
 *  it is left for the reaper, which removes it once this process is dead and no
 *  Chrome holds it. The path is pid-keyed, so it is ours either way, and `force`
 *  makes the drop a no-op when we never fell back. A hard kill that skips this is
 *  the reaper's job, not a leak. */
export async function closeBrowser({ keepTemp = false, prune }: { keepTemp?: boolean; prune?: string } = {}): Promise<void> {
  const pending = ctxPromise;
  const handle = liveHandle;
  const dir = launchDir;
  ctxPromise = undefined;
  liveContext = undefined;
  liveHandle = undefined;
  launchDir = undefined;
  generation += 1;
  const done = (async () => {
    // Bounded (O11): a launch or a close that never settles used to hold `closing`, and with it
    // every later web_fetch's launch, forever.
    if (pending && !(await closeWithin(pending, dir))) {
      // Its Chrome may still be alive: never prune under it, and keep it registered so the
      // shutdown kill still finds it. The next launch routes around its live lock (selectProfile).
      // Its entry's close no longer reaches this module (it would close the NEXT context): it
      // re-checks that Chrome's pid and releases the entry once it is gone (O12 N8).
      log('the stealth browser did not close and could not be confirmed dead — its profile is left as it is');
      handle?.unconfirmed();
      return false;
    }
    handle?.done();
    // Inside `closing`, so the next launch waits for the prune as it waits for the close.
    if (prune) pruneFetchProfile(prune);
    return true;
  })().catch(() => true);
  closing = done;
  const confirmed = await done;
  if (closing === done) closing = undefined;
  // An idle close keeps the temp fallback: the relaunch takes the first free
  // slot again, and this pid's temp dir is still ours either way. An unconfirmed
  // close keeps it too: its Chrome may be the one holding it (F1).
  if (!keepTemp && confirmed) dropTempProfile(FETCH_POOL);
}

/**
 * Close a context that is launched or launching, for at most CLOSE_GRACE_MS. Past that, kill the
 * Chrome this process launched on `dir` and wait for it to be gone. True when the browser is closed
 * or confirmed dead (a launch that failed has nothing left to close); false when it may still be alive.
 */
async function closeWithin(context: Promise<BrowserContext>, dir: string | undefined): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    context.then((ctx) => ctx.close()).then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), CLOSE_GRACE_MS))),
  ]);
  clearTimeout(timer);
  if (closed) return true;
  log(`the stealth browser did not close within ${CLOSE_GRACE_MS} ms — killing it`);
  // No dir: the launch never reached Chrome; when it does, its stale generation discards it.
  return dir === undefined || (await killBrowsersOn(dir));
}

/**
 * Remove this process's temp fallback profile for `pool`, if one was ever made, unless a live
 * Chrome holds it (F1): a Chrome left alive by an earlier close that could not confirm it dead.
 */
export function dropTempProfile(pool: ProfilePool): void {
  const dir = tempProfileDir(pool);
  if (isOccupied(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// ── stale pool profiles (Issue i3) ──────────────────────────────────────────────

/**
 * Pooled profiles otherwise grow without bound: every workspace leaves a browser_*
 * profile in the Playwright registry dir, and the fetch pool's caches fill up. The
 * user's decision (Issue i3, 2026-11-28): a browser_* profile nobody has used for
 * DEFAULT_PROFILE_STALE_DAYS is DELETED; a web_fetch profile is never deleted, but
 * has its disposable caches cleared (PRUNE_ENTRIES), its cookie jar kept, at each
 * idle close and once it has gone that long unused.
 *
 * WHOSE they are. The browser_* profiles cannot be told apart from @playwright/mcp's
 * own: slot 1 IS the dir upstream launches on for that workspace (src/upstream.ts),
 * so an existing browser_* login carries over, and src/lifetime.ts already treats a
 * Chrome on them as ours. They are co-owned by design, so the safety here comes
 * from the gate, not from attribution: a dir is touched only when no live Chrome
 * holds it (isOccupied, the one liveness test the pools already use, SingletonLock
 * or win32 `lockfile`) AND nothing has used it for the whole window. Either server
 * launching on a dir refreshes its mtime (lastUsedMs) and takes its lock.
 *
 * WHAT can match. Only a direct child of a pool root whose own name is a pool name
 * (src/lifetime.ts FETCH_PROFILE_NAME, or browserProfileName for the channel this
 * install launches browser_* on: `mcp-chromium-…` is never deleted where browser_*
 * runs on Google Chrome, nor `mcp-chrome-…` where it runs on Chromium), that is a real directory (not a symlink) owned by this user, and
 * that does not overlap a named-state root (sessions, read-profiles,
 * login-profiles) or a PROFILE_DIR pin. sysroot, glibc, browsers, chromium-*,
 * ffmpeg-* and a bare `mcp-chrome` fail the name test before anything else is read.
 */

/** Days a pooled profile may go unused before it is cleaned. E2E_PROOF_MCP_PROFILE_STALE_DAYS overrides it. */
export const DEFAULT_PROFILE_STALE_DAYS = 14;
/** The window in ms; read per call. Anything but a positive number falls back to the default, never to "now". */
export const profileStaleMs = (): number => envNumber('PROFILE_STALE_DAYS', DEFAULT_PROFILE_STALE_DAYS) * 86_400_000;

/**
 * What a web_fetch prune clears, relative to the profile: an allow-list, never
 * "everything but the cookies". The HTTP and script caches, service workers and
 * their caches, browsing history, and the GPU/shader caches Chrome rebuilds on
 * demand. NOT in it, so kept: Cookies (Default/Cookies, or Default/Network/Cookies
 * on newer Chrome), Local Storage, IndexedDB, Preferences, Local State: the
 * continuity a returning visitor has.
 */
export const PRUNE_ENTRIES = [
  'Default/Cache',
  'Default/Code Cache',
  'Default/Service Worker',
  'Default/History',
  'Default/History-journal',
  'Default/GPUCache',
  'Default/DawnCache',
  'Default/DawnGraphiteCache',
  'Default/DawnWebGPUCache',
  'GrShaderCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'GPUPersistentCache',
  'BrowserMetrics',
];

/** Where the pools live, and what no cleanup may overlap. */
export interface CleanupRoots {
  /** Cache roots whose `profile`, `profile-N` children are web_fetch's pool: e2e-proof-mcp's, then playwright-mcp's. */
  fetch: string[];
  /** The Playwright registry dir whose `mcp-<channel>-<hash>` children are browser_*'s pool. */
  browser?: string;
  /**
   * The channel this install launches browser_* on, `chrome` or `chromium`: only
   * `mcp-<channel>-…` dirs are ever deleted (src/lifetime.ts browserProfileName).
   */
  channel: string;
  /** Paths a candidate may not equal, sit inside, or contain. */
  protect: string[];
}

/** The real roots, from the environment, read per call. */
export function profileCleanupRoots(): CleanupRoots {
  const readProfiles = env('READ_PROFILES');
  // src/tools/session.ts loginProfileRoots, restated: importing it here would be a cycle.
  const loginProfiles = env('LOGIN_PROFILES');
  const pin = FETCH_POOL.override?.();
  return {
    fetch: stateRoots(cacheBase()),
    browser: playwrightRegistryDir(),
    // As src/upstream.ts upstreamProfileDir names slot 1: the channel, else chromium.
    channel: BROWSER_CHANNEL ?? 'chromium',
    protect: [
      ...sessionsDirs(),
      ...(readProfiles !== undefined ? [readProfiles] : stateRoots(cacheBase(), 'read-profiles')),
      ...(loginProfiles !== undefined ? [loginProfiles] : stateRoots(cacheBase(), 'login-profiles')),
      // A pin is the operator's chosen dir: it keeps the cache cap, and is never pruned or deleted.
      ...(pin ? [pin] : []),
    ],
  };
}

export interface CleanupCandidate {
  dir: string;
  family: 'fetch' | 'browser';
  /** How long since it was last used (lastUsedMs). */
  idleMs: number;
  /** web_fetch only: the PRUNE_ENTRIES present, which a prune would clear. */
  clears?: string[];
}

export interface CleanupPlan {
  /** browser_* profiles to delete. */
  reap: CleanupCandidate[];
  /** web_fetch profiles to prune. */
  prune: CleanupCandidate[];
  /** Pool-named dirs left alone, and why. */
  skipped: { dir: string; why: string }[];
}

type Verdict = { ok: true; family: 'fetch' | 'browser'; idleMs: number } | { ok: false; why: string };

const overlaps = (a: string, b: string): boolean => {
  const [x, y] = [normDir(path.resolve(a)), normDir(path.resolve(b))];
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** Which pool `dir` is a slot of: a direct child of that pool's root, with that pool's name. */
function familyOf(dir: string, roots: CleanupRoots): 'fetch' | 'browser' | undefined {
  const parent = normDir(path.resolve(path.dirname(dir)));
  const name = path.basename(dir);
  const at = (root: string) => normDir(path.resolve(root)) === parent;
  if (roots.browser && at(roots.browser) && profileNameRe(browserProfileName(roots.channel)).test(name)) return 'browser';
  if (roots.fetch.some(at) && profileNameRe(FETCH_PROFILE_NAME).test(name)) return 'fetch';
  return undefined;
}

/**
 * When a profile was last used, from the filesystem: the newest mtime of the dir
 * itself, `Local State`, `Default` and `Default/Preferences` (lstat, never
 * followed). Chrome creates and removes its Singleton* links in the dir at every
 * launch and close, and rewrites the other three by write-and-rename while it
 * runs, so any launch by either server moves this forward. Not the lifetime
 * registry's lastUsedAt: a registry lists only browsers that are up now, which
 * isOccupied already answers, and forgets a browser when it closes. undefined
 * when it cannot be read; such a dir is never eligible.
 */
function lastUsedMs(dir: string): number | undefined {
  let newest: number;
  try {
    newest = fs.lstatSync(dir).mtimeMs;
  } catch {
    return undefined;
  }
  for (const f of ['Local State', 'Default', path.join('Default', 'Preferences')]) {
    try {
      newest = Math.max(newest, fs.lstatSync(path.join(dir, f)).mtimeMs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
  }
  return newest;
}

/**
 * Every gate for one dir, in order; the plan and the delete both run it, the
 * delete again immediately before it acts. The occupancy gate comes before the
 * idle one and does not depend on it: a dir a live Chrome holds is never
 * eligible, however old its mtimes. `staleMs` undefined skips only the idle gate
 * (the prune at an idle close, of the dir that was just closed).
 */
function judge(dir: string, roots: CleanupRoots, now: number, staleMs?: number): Verdict {
  const family = familyOf(dir, roots);
  if (!family) return { ok: false, why: 'not a pool profile' };
  const hit = roots.protect.find((p) => overlaps(dir, p));
  if (hit) return { ok: false, why: `overlaps protected ${hit}` };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return { ok: false, why: 'unreadable' };
  }
  if (!st.isDirectory()) return { ok: false, why: 'not a real directory' };
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return { ok: false, why: 'owned by another user' };
  if (isOccupied(dir)) return { ok: false, why: 'a live Chrome holds it' };
  const last = lastUsedMs(dir);
  if (last === undefined) return { ok: false, why: 'last use unreadable' };
  // A mtime ahead of `now` (the filesystem's clock tick, or a skewed clock) is "just used", never negative.
  const idleMs = Math.max(0, now - last);
  if (staleMs !== undefined && !(idleMs > staleMs))
    return { ok: false, why: `used ${(idleMs / 86_400_000).toFixed(1)} days ago` };
  return { ok: true, family, idleMs };
}

/** The PRUNE_ENTRIES present in `dir`. An entry under a `Default` that is not a real dir is never listed. */
function disposableIn(dir: string): string[] {
  const realDir = (p: string) => {
    try {
      return fs.lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const defaultOk = realDir(path.join(dir, 'Default'));
  return PRUNE_ENTRIES.filter((rel) => {
    const parts = rel.split('/');
    if (parts.length > 1 && !defaultOk) return false;
    try {
      fs.lstatSync(path.join(dir, ...parts));
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * What a cleanup pass WOULD do, deleting nothing: reads directory listings,
 * lstat and Chrome's lock files, and writes nothing. The real pass
 * (cleanStaleProfiles) and a dry run share it. Only a pool root's direct children
 * whose name is a pool name are ever judged.
 */
export function planProfileCleanup(
  roots: CleanupRoots = profileCleanupRoots(),
  now = Date.now(),
  staleMs = profileStaleMs(),
): CleanupPlan {
  const plan: CleanupPlan = { reap: [], prune: [], skipped: [] };
  const scan = (root: string, family: 'fetch' | 'browser') => {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      return; // no such root: nothing of that pool here
    }
    const re = profileNameRe(family === 'browser' ? browserProfileName(roots.channel) : FETCH_PROFILE_NAME);
    for (const name of names.sort()) {
      if (!re.test(name)) continue;
      const dir = path.join(root, name);
      const v = judge(dir, roots, now, staleMs);
      if (!v.ok) plan.skipped.push({ dir, why: v.why });
      else if (v.family !== family) plan.skipped.push({ dir, why: 'not a pool profile' });
      else if (family === 'browser') plan.reap.push({ dir, family, idleMs: v.idleMs });
      else {
        const clears = disposableIn(dir);
        if (clears.length) plan.prune.push({ dir, family, idleMs: v.idleMs, clears });
        else plan.skipped.push({ dir, why: 'nothing to clear' });
      }
    }
  };
  if (roots.browser) scan(roots.browser, 'browser');
  for (const root of roots.fetch) scan(root, 'fetch');
  return plan;
}

/** Remove what disposableIn lists. Never follows a symlink: rm removes a link, not its target. */
function clearDisposable(dir: string): string[] {
  const cleared: string[] = [];
  for (const rel of disposableIn(dir)) {
    try {
      fs.rmSync(path.join(dir, ...rel.split('/')), { recursive: true, force: true });
      cleared.push(rel);
    } catch {
      /* best effort; the next prune tries again */
    }
  }
  return cleared;
}

/**
 * Clear a web_fetch profile's caches after its idle close (closeBrowser). Only a
 * pool slot under the cache roots that no live Chrome holds: the temp fallback, a
 * PROFILE_DIR pin and anything protected are left as they are. Never throws.
 */
export function pruneFetchProfile(dir: string, roots?: CleanupRoots): string[] {
  try {
    const r = roots ?? profileCleanupRoots();
    const v = judge(dir, r, Date.now());
    if (!v.ok || v.family !== 'fetch') return [];
    const cleared = clearDisposable(dir);
    if (cleared.length) log(`cleared ${cleared.length} cache entries from ${dir} after its idle close; cookies kept`);
    return cleared;
  } catch {
    return [];
  }
}

/**
 * One cleanup pass: plan, then act, each candidate judged again right before its
 * delete (a Chrome may have taken it since the plan). Run once at server start
 * (src/index.ts), before this server has launched anything. Returns what it did.
 * Never throws.
 */
export function cleanStaleProfiles(roots?: CleanupRoots, now?: number): { reaped: string[]; pruned: string[] } {
  const done = { reaped: [] as string[], pruned: [] as string[] };
  try {
    // Resolved in here, not as parameter defaults: resolving the roots can throw
    // (os.homedir() with HOME unset and no passwd entry), and server start must not.
    const r = roots ?? profileCleanupRoots();
    const n = now ?? Date.now();
    const staleMs = profileStaleMs();
    const plan = planProfileCleanup(r, n, staleMs);
    for (const c of plan.reap) {
      const v = judge(c.dir, r, n, staleMs);
      if (!v.ok || v.family !== 'browser') continue;
      // Renamed out of the way first, then deleted. The rename is one atomic step,
      // so a launcher that reaches the original path after it finds no dir and
      // starts a fresh profile, never a half-deleted one. The tombstone's name ends
      // in `.tombstone-…`, which no pool pattern matches, so nothing launches on it
      // or judges it. What remains: a Chrome started on the original path between
      // the re-judge above and the rename, before it took its lock, keeps running in
      // the tombstone as it is deleted. A rename that fails (EBUSY, ENOENT: someone
      // else moved or removed it) skips the dir.
      const tomb = path.join(path.dirname(c.dir), `${path.basename(c.dir)}.tombstone-${process.pid}-${randomBytes(4).toString('hex')}`);
      try {
        fs.renameSync(c.dir, tomb);
      } catch (err) {
        log(`left ${c.dir} alone: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
        continue;
      }
      done.reaped.push(c.dir);
      log(`deleted browser_* profile ${c.dir}: unused for ${Math.floor(v.idleMs / 86_400_000)} days`);
      try {
        fs.rmSync(tomb, { recursive: true, force: true });
      } catch (err) {
        log(`could not finish deleting ${tomb}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const c of plan.prune) {
      const v = judge(c.dir, r, n, staleMs);
      if (!v.ok || v.family !== 'fetch') continue;
      if (clearDisposable(c.dir).length) done.pruned.push(c.dir);
    }
    if (done.pruned.length) log(`cleared the caches of ${done.pruned.length} unused web_fetch profile(s); cookies kept`);
  } catch (err) {
    log(`profile cleanup: ${err instanceof Error ? err.message : String(err)}`);
  }
  return done;
}

// ── named-session reads ─────────────────────────────────────────────────────────

/**
 * Where web_fetch({session}) and the session_status probe read a named session:
 * one persistent profile per name. E2E_PROOF_MCP_READ_PROFILES overrides it (the
 * tests use it).
 *
 * WHY persistent. Every such read used to cold-launch a fresh headless Chrome with
 * only the saved cookies in it: no cache, no localStorage or IndexedDB the site's
 * scripts had written, no history with the site at all, every single time. That is
 * a new device on every request, and eBay's bot defences (Akamai, Radware) treated
 * it as one (2026-11-23). A profile per name keeps all of that between reads.
 *
 * WHY not the login profile session_login keeps for the same name
 * (login-profiles/<name>, tools/session.ts dedicatedProfileDir). That one belongs
 * to the human's headed captures, and the trust it carries is the reason it
 * exists. A headless read in it would leave its own bot-manager state there, the
 * very state that got eBay's jar flagged, and the next login would meet it.
 * Playwright also launches Chrome with --password-store=basic while the login
 * window is a plain Chrome on the desktop keyring, so the two would not even read
 * each other's cookie store. So a sibling root, only ever driven headless.
 */
export function readProfilesDir(): string {
  return env('READ_PROFILES') ?? statePath(cacheBase(), 'read-profiles');
}

/** The read profile for one session name, owner-only: it holds that session's logged-in jar. */
function readProfileDir(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe || /^\.+$/.test(safe)) throw new Error(`session name ${JSON.stringify(name)} cannot name a read profile`);
  // The name's profile where it already is (playwright-mcp's, used in place), else a new one.
  const dir = env('READ_PROFILES') !== undefined ? path.join(readProfilesDir(), safe) : findState(cacheBase(), 'read-profiles', safe);
  const root = path.dirname(dir);
  for (const d of [root, dir]) {
    ownerOnlyDir(d);
    if (process.platform !== 'win32') fs.chmodSync(d, 0o700);
  }
  return dir;
}

/**
 * One read at a time per profile in this process, from launch through write-back.
 * Two Chromes cannot share a user-data-dir, and two write-backs of one session
 * would race. A read waits for the one ahead of it rather than falling back, so
 * every read of a name gets the profile.
 */
const readLocks = new Map<string, Promise<void>>();
async function lockReadProfile(key: string): Promise<() => void> {
  const ahead = readLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = ahead.then(() => mine);
  readLocks.set(key, tail);
  await ahead;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (readLocks.get(key) === tail) readLocks.delete(key);
  };
}

/**
 * The saved jar a read profile last wrote back, so it holds what the file says. Inside
 * the profile, so it goes with it. Only writeBackSessionJar writes it, and every read
 * takes it away before the browser opens on the profile (claimReadProfile).
 */
const SEED_STAMP = '.pwmcp-session-seed';
// Salted, so a stamp an older server wrote matches no file and each profile it left reads
// cold once: one written at seed time, before any write-back, and one from a server that
// dropped only Local Storage from an untrusted profile ('written-back', e6de5b8), whose
// stamp vouches for nothing else in `Default`, and one from a server that dropped only
// `Default` ('written-back,default-reset', 7757c7d), whose stamp vouches for nothing
// beside it (segmentation_platform's URLs, R1).
const stampOf = (text: string) => createHash('sha256').update('written-back,profile-reset\0').update(text).digest('hex');

/**
 * Whether the profile can be read warm: it still holds what the file `text` says,
 * because the read before this one wrote its jar back. Decided before the browser
 * opens on the profile, and the stamp is taken away here for the length of this
 * read. So a read that ends any other way (a sign-in step, a wall, a throw, a kill
 * mid-read) leaves the profile untrusted, and the next read drops everything that
 * read stored: none of it reaches the file through a later write-back, directly or
 * through a page that copies it (engineering-security i1 row 9, X1).
 *
 * Dropped from disk, while no browser holds the profile, because setStorageState
 * clears only the origins its own browser has visited, and a fresh launch has
 * visited none. Everything in the profile dir goes, not a list of stores: every
 * store a page can write lives in `Default` (Local Storage, Session Storage,
 * IndexedDB, Service Worker with its CacheStorage, WebStorage for storage buckets,
 * File System for OPFS, Cookies, Cache; observed on the bundled Chromium,
 * 2026-12-05), and Chrome's own records of the read live beside it:
 * `segmentation_platform/ukm_db` keeps each URL visited, query string included (a
 * sign-in callback's `?code=`; engineering-security i1 R1, on Chrome 2026-12-05).
 * A list would miss the next one Chromium adds. Chrome makes the profile anew at
 * launch, exactly as on its first read; only the dir itself stays. Read profiles
 * are not launched with that recording switched off instead: `--disable-features`
 * would replace Playwright's own list, which includes page-visible features
 * (ThirdPartyStoragePartitioning, HttpsUpgrades). The stamp goes first, so a read
 * killed mid-delete leaves the profile untrusted. Chrome's own hold on the profile
 * (SINGLETON_FILES, and `lockfile` on Windows) stays: clearStaleSingletons already
 * took any a dead Chrome left, so one still here is a live Chrome's, and removing it
 * would let a second Chrome open the same profile (engineering-security i1 F1). They
 * hold no page data. Throws when the profile cannot be made safe to read; the caller
 * then reads ephemeral. Exported for tests.
 */
export function claimReadProfile(dir: string, text: string): boolean {
  const stamp = path.join(dir, SEED_STAMP);
  let seen = '';
  try {
    seen = fs.readFileSync(stamp, 'utf8').trim();
  } catch {
    /* never seeded, or the last read did not write back */
  }
  fs.rmSync(stamp, { force: true });
  const trusted = seen === stampOf(text);
  if (!trusted) {
    for (const entry of fs.readdirSync(dir)) {
      if (CHROME_HOLD_FILES.includes(entry)) continue;
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  }
  return trusted;
}

/**
 * Put the saved session into the profile. The FILE is the identity, never the
 * profile: its cookies replace the profile's on every read, so a re-capture takes
 * effect at once and whatever a headless read was handed by a bot defence and kept
 * out of the file (keepSavedBotCookies) does not live on in the profile either.
 * What carries over between reads is the rest: cache, localStorage, IndexedDB.
 *
 * Only when the profile is not `trusted` (claimReadProfile: a new capture, the first
 * read, or a last read that kept no jar; its stores are already gone from disk) is
 * the file's whole storageState applied, localStorage with it. setStorageState clears
 * the cache too, so doing that on every read would throw the carried-over state away.
 */
async function seedFromSession(context: BrowserContext, text: string, trusted: boolean): Promise<void> {
  const state = JSON.parse(text) as Parameters<BrowserContext['setStorageState']>[0] & object;
  if (!trusted) {
    await context.setStorageState(state);
    return;
  }
  await context.clearCookies();
  await context.addCookies(state.cookies ?? []);
}

/**
 * A separate, short-lived stealth browser for ONE wall-rung render (src/wall-ladder.ts):
 * launched as the ephemeral session read below is, registered as a `wall-rung`
 * browser, and never the shared fetch profile, whose jar every fetch reads. `gpu`
 * adds GPU_ARGS (the `gpu` rung); `storageState` is the host's saved wall clearance,
 * so the only difference from the baseline render is the correction itself.
 * Closed by the caller once the render is done; close() never throws.
 */
export async function openRungContext(opts: {
  gpu: boolean;
  storageState?: string;
  profileDir?: string;
  host?: string;
  virtual?: boolean;
  /**
   * wall_report's verification read (O6, security F1-1; O8). The control is the caller's
   * per-request pause (web-fetch.ts holdRequests), which judges every request of the
   * page, each redirect hop included, before it is sent. Here, belts only: `refuseNames`
   * (DNS names as spelled) fail in the resolver for what that pause does not see (a
   * worker's requests); `refuse` aborts the first hop of any routed request to a
   * matching host and every sub-frame document, and marks a main-frame navigation
   * toward a refused host as leftSite. Service workers are blocked.
   */
  refuse?: (hostname: string, url?: URL) => boolean;
  refuseNames?: readonly string[];
}): Promise<SessionContext> {
  if (opts.profileDir && opts.virtual) {
    // headed-virtual (O5): the identity rung, headed, on a private Xvfb; never the user's display.
    const display = await startVirtualDisplay();
    try {
      const rung = await openIdentityRung(opts.profileDir, opts.gpu, opts.host ?? '', display.env);
      return {
        ...rung,
        close: async () => {
          await rung.close();
          await display.close();
        },
      };
    } catch (err) {
      await display.close();
      throw err;
    }
  }
  if (opts.profileDir) return openIdentityRung(opts.profileDir, opts.gpu, opts.host ?? '');
  const names = (opts.refuseNames ?? []).filter((d) => /^[a-z0-9.-]+$/.test(d) && !/^[\d.]+$/.test(d)).map((d) => d.replace(/\.+$/, ''));
  // Each name as typed and with its trailing dot: the resolver matches the spelling (O8 R3).
  const rules = names.flatMap((d) => [`MAP ${d} ~NOTFOUND`, `MAP *.${d} ~NOTFOUND`, `MAP ${d}. ~NOTFOUND`, `MAP *.${d}. ~NOTFOUND`]).join(', ');
  const browser = await chromium.launch({ headless: true, ...STEALTH_LAUNCH, args: [...stealthArgs(opts.gpu), ...(rules ? [`--host-resolver-rules=${rules}`] : [])] });
  const handle = trackBrowser({ kind: 'wall-rung', close: () => browser.close() });
  try {
    const context = await browser.newContext({
      ...stealthContextOptions,
      ...(opts.storageState ? { storageState: opts.storageState } : {}),
      // The verification read runs no script at all (O8 R3): a dedicated, shared or service
      // worker, a WebSocket and a popup are each a channel outside the page target's
      // per-request pause, and a finding page's own text is server-rendered HTML.
      ...(opts.refuse ? { serviceWorkers: 'block' as const, javaScriptEnabled: false } : {}),
    });
    let touched = false;
    const refuse = opts.refuse;
    if (refuse) {
      const refused = (url: string) => {
        try {
          const u = new URL(url);
          return (u.protocol === 'http:' || u.protocol === 'https:') && refuse(canonicalHost(u.hostname).replace(/^\[|\]$/g, ''), u);
        } catch {
          return true; // cannot tell: the safe side
        }
      };
      await context.route('**/*', (route) => {
        let subFrame = false;
        try {
          subFrame = route.request().resourceType() === 'document' && route.request().frame().parentFrame() !== null;
        } catch {
          subFrame = true;
        }
        if (subFrame) return route.abort('blockedbyclient');
        if (!refused(route.request().url())) return route.fallback();
        try {
          if (route.request().isNavigationRequest() && !route.request().frame().parentFrame()) touched = true;
        } catch {
          touched = true;
        }
        return route.abort('blockedbyclient');
      });
      // A redirect hop is never routed, but it is announced: the read touched a refused site.
      context.on('request', (req) => {
        try {
          if (req.isNavigationRequest() && !req.frame().parentFrame() && refused(req.url())) touched = true;
        } catch {
          /* a request whose frame is gone */
        }
      });
    }
    await context.addInitScript(STEALTH_INIT);
    return {
      context,
      ...(refuse ? { leftSite: () => touched } : {}),
      close: async () => {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
        handle.done();
      },
    };
  } catch (err) {
    await browser.close().catch(() => {});
    handle.done();
    throw err;
  }
}

/** Identity profiles a solve-profile rung has open in this process (one Chrome per profile dir). */
const identityRungs = new Set<string>();

/**
 * The host a solve-profile rung is held to (O4): the walled hostname itself,
 * lowercased, without IPv6 brackets or a trailing dot. Never a parent of it. Without a
 * public-suffix list a parent cannot be told from a public suffix (foo.example.co.uk ->
 * co.uk, x.github.io -> github.io), and a suffix would let in every sibling site's
 * requests and cookies (security review of 62194de, F1). A cookie the host is sent
 * from a parent domain is still read: cookieSentTo.
 */
export function identitySite(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/** Chrome's resolver rule for a rung held to `site` (and the vendor sites): nothing else resolves. The walled host is exact, never `*.` of it. */
function hostResolverRules(site: string): string {
  const keep = [site, ...IDENTITY_VENDOR_SITES.flatMap((d) => (/^[\d.]+$|:/.test(d) ? [d] : [d, `*.${d}`]))];
  return ['MAP * ~NOTFOUND', ...keep.map((d) => `EXCLUDE ${d}`)].join(', ');
}

/** Whether a cookie domain or a hostname belongs to `site`. */
function onSite(domain: string, site: string): boolean {
  const d = domain.replace(/^\./, '').toLowerCase();
  return d === site || d.endsWith(`.${site}`);
}

/**
 * RFC 6265 domain-match, as a browser applies it: whether a cookie with this
 * `domain` (as Playwright reports it: a leading dot for a Domain= cookie, none for a
 * host-only one) is sent to `host`. A host-only cookie only to its own host; a
 * Domain= cookie to its domain and every host under it. No public-suffix list is
 * needed: the browser never stored a Domain= cookie on a public suffix.
 */
export function cookieSentTo(host: string, domain: string): boolean {
  const h = identitySite(host);
  const d = domain.toLowerCase().replace(/\.+$/, '');
  if (!d.startsWith('.')) return d === h;
  const bare = d.slice(1);
  return h === bare || h.endsWith(d);
}

/**
 * Challenge-vendor domains a solve-profile rung may still reach off the walled
 * site: NONE. Every clearance cookie this server knows is first-party, set on the
 * walled site's own domain (cf_clearance, __cf_bm, datadome, _abck, bm_sz, reese84,
 * incap_*: session.ts CLEARANCE_COOKIES), so replaying a clearance needs no vendor
 * domain. A fixed code-level list; widened only with evidence that a clearance needs it.
 */
const IDENTITY_VENDOR_SITES: readonly string[] = [];

/** Said, and logged, when a solve-profile rung refuses a request off the walled site. Constant server text. */
export const IDENTITY_OFF_SITE =
  "solve-profile: a request that left the walled host's site was refused (the identity profile is only ever used on its own host)";

/** Whether this process has a solve-profile rung open on `dir`. */
export function identityRungOpen(dir: string): boolean {
  return identityRungs.has(dir);
}

/**
 * The `solve-profile` rung (O4, DESIGN §8.2): one headless render IN a host's
 * identity profile, the one its challenge window solved in, so the read carries
 * everything the human earned there, not only the cookies the save exported. The
 * stealth launch (real Chrome when present, new headless), plus GPU_ARGS for `gpu`.
 * A `wall-rung` browser, closed with its one render; nothing is written back.
 *
 * The profile is READ, never edited: its cookies stay exactly as the human's solve
 * left them, other sites' included. Whatever the site sets during the render (a
 * refreshed clearance) is put back to that snapshot before the browser closes (a bot vendor's own cookies on its challenge
 * domain may be part of the clearance, and DESIGN §8.4 lets a clearance change
 * only when a human solves). What leaves it is scoped: this one render of the
 * host's URL, and the window's own save keeps only the walled site's cookies
 * (session.ts sessionAttach). The caller has checked that no Chrome holds the
 * dir; a second launch here would fail on Chrome's lock. It never makes a profile.
 */
async function openIdentityRung(dir: string, gpu: boolean, host: string, headedEnv?: NodeJS.ProcessEnv): Promise<SessionContext> {
  if (!fs.existsSync(dir)) throw new Error('solve-profile: no identity profile to read');
  const site = identitySite(host);
  if (!site) throw new Error('solve-profile: no walled host to hold the identity profile to');
  const allowed = (hostname: string) => identitySite(hostname) === site || IDENTITY_VENDOR_SITES.some((v) => onSite(hostname, v));
  // The cookies this rung reads and puts back: those the walled host is sent (and an allowlisted vendor's).
  const readable = (domain: string) => cookieSentTo(site, domain) || IDENTITY_VENDOR_SITES.some((v) => onSite(domain, v));
  if (identityRungs.has(dir)) throw new Error('solve-profile: the identity profile is in use');
  identityRungs.add(dir);
  let context: BrowserContext | undefined;
  let tracker: BrowserHandle | undefined;
  try {
    clearStaleSingletons(dir);
    context = await chromium.launchPersistentContext(dir, {
      // headed-virtual: headed, with ONLY the private display's environment (src/xvfb.ts
      // virtualDisplayEnv), never the parent's, so the user's own display is unreachable.
      headless: !headedEnv,
      ...STEALTH_LAUNCH,
      // After the spread: STEALTH_LAUNCH's own env (a patched host's glibc) is kept,
      // stripped of every display handle the same way, then given the private one.
      ...(headedEnv
        ? { env: virtualDisplayEnv({ ...headedEnv, ...(STEALTH_LAUNCH.env ?? {}) }, headedEnv.DISPLAY ?? '', headedEnv.XAUTHORITY ?? '', headedEnv.XDG_RUNTIME_DIR ?? '') }
        : {}),
      // Every hostname off the walled site fails to resolve, in the network stack
      // itself: that covers what a route never sees (Playwright routes only the first
      // hop of a redirect) and every frame, worker and socket. Not web-visible.
      args: [...stealthArgs(gpu), `--host-resolver-rules=${hostResolverRules(site)}`, ...(headedEnv ? ['--ozone-platform=x11', '--mute-audio'] : [])],
      ...stealthContextOptions,
      // A worker the profile kept for any site could answer requests no route sees.
      serviceWorkers: 'block',
    });
    const ctx = context;
    const handle = (tracker = trackBrowser({ kind: 'wall-rung', userDataDir: dir, close: () => ctx.close() }));
    // Nothing leaves the walled site: a top-level navigation or redirect off it, and
    // every subresource, is aborted before it is sent, so no other site's cookie or
    // storage in this profile is ever sent, set or read through this browser.
    let refused = false;
    let leftSite = false;
    await ctx.route('**/*', (route) => {
      let h = '';
      try {
        const u = new URL(route.request().url());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return route.fallback();
        h = u.hostname;
      } catch {
        /* unparseable: refused below */
      }
      if (h && allowed(h)) return route.fallback();
      if (!refused) log(IDENTITY_OFF_SITE);
      refused = true;
      // A main-frame navigation (a redirect, a script's location change) off the site: the read failed.
      try {
        if (route.request().isNavigationRequest() && !route.request().frame().parentFrame()) leftSite = true;
      } catch {
        leftSite = true; // cannot tell: the safe side
      }
      return route.abort('blockedbyclient');
    });
    // A redirect hop is never routed (above), but it is announced: a main-frame
    // request off the site, which the resolver rule then fails, is a read that left.
    ctx.on('request', (req) => {
      try {
        if (!req.isNavigationRequest() || req.frame().parentFrame()) return;
        const u = new URL(req.url());
        if ((u.protocol === 'http:' || u.protocol === 'https:') && !allowed(u.hostname)) {
          if (!refused) log(IDENTITY_OFF_SITE);
          refused = leftSite = true;
        }
      } catch {
        /* a request whose frame is gone: nothing reads it */
      }
    });
    // The only cookies this rung ever reads: those the walled host is sent (and an
    // allowlisted vendor's), kept to put back what the render changed.
    const human = (await ctx.cookies()).filter((c) => readable(c.domain));
    await ctx.addInitScript(STEALTH_INIT);
    return {
      context: ctx,
      profile: dir,
      leftSite: () => leftSite,
      close: async () => {
        // Back to what the human's solve left (the site's cookies only: no other site's can change), before Chrome writes its cookie store on the way out.
        try {
          // Exactly the set the snapshot took: a wider clear would drop cookies never put back.
          for (const c of (await ctx.cookies()).filter((c) => readable(c.domain))) await ctx.clearCookies({ name: c.name, domain: c.domain, path: c.path });
          if (human.length) await ctx.addCookies(human);
        } catch (err) {
          log(`solve-profile: could not put the identity profile's cookies back (${err instanceof Error ? err.message : String(err)})`);
        }
        await ctx.close().catch(() => {});
        handle.done();
        identityRungs.delete(dir);
      },
    };
  } catch (err) {
    await context?.close().catch(() => {});
    tracker?.done();
    identityRungs.delete(dir);
    throw err;
  }
}

export interface SessionContext {
  context: BrowserContext;
  /** solve-profile only: whether a main-frame navigation off the walled site was refused. */
  leftSite?: () => boolean;
  /** The read profile it runs on; undefined on the ephemeral fallback. */
  profile?: string;
  /** Close the browser and let the next read of this name in. Never throws. */
  close(): Promise<void>;
}

/**
 * The origins a warm session read's documents ran on, per context (Q5). storageState()
 * leaves out an origin the read visited and emptied exactly as it leaves out one the
 * read never visited, so writeBackSessionJar cannot tell from it alone which of the
 * file's origins to keep. This records the origin of every frame of every page, each
 * popup and subframe included, from before the read's first navigation to the
 * write-back. A popup can reach the 'page' event after its first document committed,
 * so a page's frames are recorded as they are when it is seen as well as on each
 * navigation. An origin recorded that the read never changed only loses what every
 * read lost before.
 *
 * Not every change to an origin's storage comes from one of its documents: a
 * response carrying `Clear-Site-Data: "storage"` empties its origin's localStorage
 * even when it answers a subresource (a credentialed fetch, an <img>) and no frame of
 * that origin ever commits (engineering-security i1 B1, on Chrome 2026-12-05). This
 * record misses that origin, and a warm read's write-back keeps the file's copy of
 * it: an accepted residual, a value the human's session already held, never a page's
 * new one. So only a warm persistent read is tracked: a cold one (setStorageState) and
 * the ephemeral fallback (storageState at newContext) restore every origin of the
 * file, so storageState() already reports each that still holds storage, and an
 * origin cleared there is dropped as before Q5.
 */
const visitedOrigins = new WeakMap<BrowserContext, Set<string>>();

function trackVisitedOrigins(context: BrowserContext): void {
  const seen = new Set<string>();
  visitedOrigins.set(context, seen);
  const note = (url: string) => {
    try {
      const origin = new URL(url).origin;
      if (origin !== 'null') seen.add(origin);
    } catch {
      /* not a URL: no origin, so no storage of its own */
    }
  };
  const watch = (page: Page) => {
    for (const frame of page.frames()) note(frame.url());
    page.on('framenavigated', (frame) => note(frame.url()));
  };
  for (const page of context.pages()) watch(page);
  context.on('page', watch);
}

/**
 * A headless stealth context carrying the named session, for one read. Its
 * persistent read profile when that can be had; otherwise, exactly as before, an
 * ephemeral browser seeded from the file. The fallback covers a profile another
 * process holds (a second MCP server on this account reading the same name) and
 * any failure to launch or seed on the profile: a read never fails for want of it.
 *
 * Hold the result only for the one read, and call writeBackSessionJar before close().
 */
export async function openSessionContext(name: string, file: string): Promise<SessionContext> {
  let dir: string | undefined;
  try {
    dir = readProfileDir(name);
  } catch (err) {
    log(`session "${name}": no read profile (${err instanceof Error ? err.message : String(err)}); reading ephemeral`);
  }
  if (dir) {
    const release = await lockReadProfile(dir);
    let context: BrowserContext | undefined;
    let tracker: BrowserHandle | undefined;
    try {
      clearStaleSingletons(dir);
      if (isOccupied(dir)) throw new Error('another process is reading with it');
      const text = fs.readFileSync(file, 'utf8');
      const trusted = claimReadProfile(dir, text);
      context = await launchStealthProfile(dir);
      if (trusted) trackVisitedOrigins(context);
      // Registered for ownership, status and shutdown. Call-scoped, so never
      // idle-closed: it closes when its one read is done.
      const ctx = context;
      const handle = (tracker = trackBrowser({ kind: 'read-profile', userDataDir: dir, session: name, close: () => ctx.close() }));
      await seedFromSession(context, text, trusted);
      return {
        context: ctx,
        profile: dir,
        close: async () => {
          await ctx.close().catch(() => {});
          handle.done();
          release();
        },
      };
    } catch (err) {
      await context?.close().catch(() => {});
      tracker?.done();
      release();
      log(`session "${name}": read profile unavailable (${err instanceof Error ? err.message : String(err)}); reading ephemeral`);
    }
  }
  const browser = await chromium.launch({ headless: true, ...STEALTH_LAUNCH });
  const handle = trackBrowser({ kind: 'read-profile', session: name, close: () => browser.close() });
  try {
    const context = await browser.newContext({ ...stealthContextOptions, storageState: file });
    await context.addInitScript(STEALTH_INIT);
    return {
      context,
      close: async () => {
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
        handle.done();
      },
    };
  } catch (err) {
    await browser.close().catch(() => {});
    handle.done();
    throw err;
  }
}

/**
 * Rolling write-back after a headless read that came back as content: the
 * refreshed jar over the saved one, so each read prolongs the session instead of
 * letting it age toward its capture-time expiry. Two things are never written:
 *
 *   - a bot-manager cookie from this read (keepSavedBotCookies): the saved ones,
 *     earned by the human, stay as they are;
 *   - over the human's own capture without a copy: the first write-back after a
 *     capture keeps that capture once, as humanCapturePath(file).
 *
 * And one thing is never dropped: the localStorage the file holds for an origin no
 * document of this read ran on (Q5). storageState() saves only the origins this
 * browser visited, and a warm read (seedFromSession: cookies only) visits just what
 * its pages do, so without this every other origin of the file was lost. Taken from
 * the file, never the profile, and only for an origin trackVisitedOrigins did not
 * record: an origin the read visited and emptied stays out. Only a warm read is
 * tracked; any other context keeps nothing extra. One accepted residual, warm reads
 * only: an origin a `Clear-Site-Data: "storage"` subresource response emptied is not
 * recorded, so the file keeps its copy of it (trackVisitedOrigins).
 *
 * Throws on a failed write; callers treat the write-back as best-effort.
 */
export async function writeBackSessionJar(context: BrowserContext, file: string, profile?: string): Promise<void> {
  const refreshed = (await context.storageState()) as Jar;
  const savedText = fs.readFileSync(file, 'utf8');
  let saved: Jar = {};
  try {
    saved = JSON.parse(savedText) as Jar;
  } catch {
    /* a corrupt file has no cookies worth keeping */
  }
  // Read after storageState() has answered, so every navigation sent before it is in.
  const visited = visitedOrigins.get(context);
  if (visited) {
    const originOf = (o: unknown) => (typeof (o as { origin?: unknown } | null)?.origin === 'string' ? (o as { origin: string }).origin : undefined);
    const fresh = new Set((refreshed.origins ?? []).map(originOf));
    const unvisited = (Array.isArray(saved.origins) ? saved.origins : []).filter((o) => {
      const origin = originOf(o);
      if (origin === undefined || visited.has(origin) || fresh.has(origin)) return false;
      const stored = (o as { localStorage?: unknown }).localStorage;
      return Array.isArray(stored) && stored.length > 0;
    });
    refreshed.origins = [...(refreshed.origins ?? []), ...unvisited];
  }
  // Written to the NEW sessions dir even when `file` was read from playwright-mcp's,
  // which is never rewritten (src/state-path.ts). Same name, so the next read finds this one.
  const out = path.join(sessionsDir(), path.basename(file));
  if (out !== file) ownerOnlyDir(sessionsDir());
  const human = humanCapturePath(out);
  if (!fs.existsSync(human)) {
    try {
      fs.writeFileSync(human, savedText, { mode: 0o600, flag: 'wx' });
      reassertOwnerOnly(human);
    } catch {
      /* another write-back made it first, or it cannot be made; the write-back goes on */
    }
  }
  const text = JSON.stringify(keepSavedBotCookies(saved, refreshed));
  fs.writeFileSync(out, text, { mode: 0o600 }); // the mode only applies to a file this creates
  reassertOwnerOnly(out); // never throws; a failure is a stderr warning, not silence
  // This profile now holds what the file says, so the next read reseeds cookies only.
  // The only place the stamp is written: no other end of a read leaves the profile trusted.
  if (profile) fs.writeFileSync(path.join(profile, SEED_STAMP), stampOf(text), { mode: 0o600 });
}
