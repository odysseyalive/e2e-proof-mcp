/**
 * lifetime.ts — every browser this server launches belongs to it, is closed when
 * nothing has used it for a while, and dies with it.
 *
 * Why this module exists
 * ----------------------
 * 2026-11-24 ~11:06: four headless Chromes launched by playwright-mcp servers were
 * still running, 45 processes and 4.4 GB RSS, with the machine 11 GB into swap.
 * Three had sat at ~0% CPU for 11+ hours. Two servers (one per Claude session)
 * owned them: web_fetch's shared profile, an ephemeral launch, profile-3 and the
 * browser_* browser. Every MCP server is a long-lived stdio process, one per
 * Claude Code or Codex session, and a browser launched once stayed up for as long
 * as that session did. Nothing closed an idle one, and nothing noticed the client
 * going away: the SDK's stdio transport ignores stdin EOF, Playwright's own
 * SIGHUP handler closes browsers but takes away Node's default exit, and Chrome's
 * pipes keep the event loop alive. The user's words: "there needs to be a way
 * through the playwright-mcp that we use to assign the browser to a session and
 * make sure they get closed when they are no longer needed", and "this should
 * never happen again".
 *
 * So:
 *   - OWNERSHIP. Every launch site calls trackBrowser(). The browser's root pid
 *     (found in /proc: Playwright spawns Chrome detached, so it is a direct child
 *     of this process and its own process-group leader), its user-data-dir, kind,
 *     launch time and last use are written to one file per server,
 *     <cache>/e2e-proof-mcp/browsers/<server pid>.json (playwright-mcp's, in place, while it exists), with the client that owns
 *     the server (parent pid, CLAUDE_CODE_SESSION_ID, initialize's clientInfo).
 *     One writer per file, so there is no read-modify-write race to lose.
 *   - IDLE CLOSE. A browser whose kind allows it (web_fetch's shared profile, the
 *     browser_* browser) closes after E2E_PROOF_MCP_BROWSER_IDLE_MS (10 min) with
 *     no use, and the next call relaunches it. Never while it is in use: a fetch
 *     holding a page, a browser_* call running, a lease held, a waiter queued.
 *     Call-scoped browsers (read profiles, movie, captures) close in their own
 *     `finally`; a capture waits on a human with no time limit and is never
 *     idle-closed.
 *   - SHUTDOWN. closeAllBrowsers() closes gracefully with a deadline, then kills
 *     each browser's whole process group; an 'exit' hook does the same
 *     synchronously as the last resort. src/index.ts calls it on every way the
 *     client can leave (watchOwner).
 *   - REAPER. At start and every few minutes: browsers in another server's file
 *     whose owner is dead are killed and the file removed; an UNREGISTERED Chrome
 *     on an e2e-proof-mcp or playwright-mcp profile is killed only when it has been orphaned
 *     (its launcher is gone). See planReap for the rule.
 *
 * Linux, macOS and Windows: the process table comes from src/proctable.ts (/proc,
 * one `ps`, or one PowerShell CIM query, each with a timeout). A tree is killed by
 * process group on Linux and macOS (Chrome is spawned detached and leads its own)
 * and with `taskkill /T /F` on Windows, which has no groups. VERIFIED ON REAL
 * LINUX ONLY; macOS and Windows are tested only against hand-written fixtures in
 * the documented ps / CIM formats.
 *
 * No import-time side effects: tests import this through browser.ts and
 * upstream.ts. Timers start only from startLifetime(), and every one is unref'd.
 *
 * IMPORTANT: never log to stdout (MCP stdio stream). Use stderr.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import {
  PLATFORM,
  readProc,
  rssOf,
  snapshot,
  snapshotSync,
  taskkillTree,
  type Platform,
  type ProcInfo,
} from './proctable.js';
import { env } from './env.js';
import { cacheBase, findState, stateRoots } from './state-path.js';

export type { ProcInfo } from './proctable.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:lifetime]', ...args);

/**
 * `wall-rung`: a short-lived browser web_fetch launches for one correction on a
 * walled page (src/wall-ladder.ts, DESIGN botwall-research-20261203 §6.1), closed
 * when that one render is done. Never the shared fetch profile; never idle-closed.
 */
export type BrowserKind = 'web_fetch' | 'read-profile' | 'browser_*' | 'movie' | 'capture' | 'solve' | 'wall-rung' | 'xvfb' | 'other';

/** One browser, as the registry file records it. */
export interface BrowserEntry {
  id: string;
  kind: BrowserKind;
  /** Chrome's root process, its group, and its start time (clock ticks since boot, /proc/<pid>/stat). */
  pid?: number;
  pgid?: number;
  start?: number;
  userDataDir?: string;
  /** The session a browser_* or read-profile browser carries. A name, never its contents. */
  session?: string;
  launchedAt: string;
  lastUsedAt: string;
  /** In use at the last write: a held page, a running call, a lease, a waiting human. */
  inUse: boolean;
  /** Whether idle close applies to it at all. */
  idleClose: boolean;
  /**
   * false for a Chrome on the user's REAL profile (a capture driven in place):
   * listed, killed by its own server's shutdown, never by another server's reaper.
   */
  reapable?: boolean;
}

/** The file one server keeps. */
export interface ServerFile {
  format: 1;
  server: { pid: number; start?: number; version?: string; startedAt: string };
  client: { pid: number; session?: string; name?: string };
  browsers: BrowserEntry[];
}

export interface TrackOptions {
  kind: BrowserKind;
  userDataDir?: string;
  /** Known root pid (a Chrome we spawned ourselves). Otherwise found in /proc. */
  pid?: number;
  session?: string;
  /** Close it for idle or to make room. Must not throw; must leave it untracked (call done()). */
  close: () => Promise<void>;
  /** Default false: only kinds that relaunch transparently may be idle-closed. */
  idleClose?: boolean;
  /** True while something outside this module is using it (a lease, a queued call). */
  busy?: () => boolean;
  /** Default true. false: another server's reaper never kills it (see BrowserEntry). */
  reapable?: boolean;
}

export interface BrowserHandle {
  readonly id: string;
  /** It was just used: restart its idle clock. */
  touch(): void;
  /** Mark it in use until the returned function is called. Idempotent release. */
  hold(): () => void;
  /** It is closed: forget it. Idempotent. */
  done(): void;
  /**
   * Its close could not confirm the browser dead (O12 N8). It stays registered, so the shutdown
   * kill still finds it, and stops counting its owner's busy signal. From now on its close only
   * re-checks this entry's own pid (never its profile, which a later launch may have taken):
   * a kill, then done() once that process is confirmed gone. Its pid is looked for once more
   * here; an entry still without one is never given one later, since a later launch may be on its
   * profile (O12 L1). It stays until the shutdown kill, which finds its Chrome as our child.
   */
  unconfirmed(): void;
}

interface Tracked {
  entry: BrowserEntry;
  holds: number;
  close: () => Promise<void>;
  busy?: () => boolean;
  closing?: Promise<void>;
  /** Chrome's singleton dir, read back from the profile at launch (singletonDirOf); removed once that Chrome is gone. */
  singletonDir?: string;
  /** Marked by handle.unconfirmed(): pid discovery never matches it again. */
  unconfirmed?: true;
}

const tracked = new Map<string, Tracked>();

// ── settings ────────────────────────────────────────────────────────────────

const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_MAX_BROWSERS = 3;
const REAP_EVERY_MS = 5 * 60_000;
/** How long a graceful close gets before the process group is killed. */
export const CLOSE_GRACE_MS = 3_000;

/** A positive number from E2E_PROOF_MCP_<name>, else `fallback`. Shared with src/browser.ts's profile cleanup. */
export function envNumber(name: string, fallback: number): number {
  const raw = Number(env(name));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** E2E_PROOF_MCP_BROWSER_IDLE_MS tunes it; read per call so a test can set it before starting. */
export const idleMs = () => envNumber('BROWSER_IDLE_MS', DEFAULT_IDLE_MS);
/** Live browsers one server keeps before a new launch closes the least recently used idle one. */
export const maxBrowsers = () => envNumber('MAX_BROWSERS', DEFAULT_MAX_BROWSERS);

const cacheRoot = cacheBase;

/**
 * Where this server's file lives. E2E_PROOF_MCP_BROWSER_REGISTRY overrides it (the
 * tests use it). Else playwright-mcp's registry IN PLACE while it exists and there
 * is no new one (src/state-path.ts findState), so on a machine running both
 * packages every server writes to, and reaps from, the same registry as today.
 */
export function registryDir(): string {
  return env('BROWSER_REGISTRY') ?? findState(cacheRoot(), 'browsers');
}

/** Every registry dir to READ: the override alone, else the new one and playwright-mcp's. */
function registryDirs(): string[] {
  const override = env('BROWSER_REGISTRY');
  return override !== undefined ? [override] : stateRoots(cacheRoot(), 'browsers');
}

// ── the process table ──────────────────────────────────────────────────────

/** The newest table, for the few readers that cannot wait for one (the file's own start time). */
let lastTable: Map<number, ProcInfo> | undefined;
let snapshotFailureLogged = false;

/** A snapshot, remembered as the newest; a failure is logged once and reads as "no table". */
async function loadTable(): Promise<{ ok: boolean; table: Map<number, ProcInfo> }> {
  const snap = await snapshot();
  if (snap.ok) lastTable = snap.table;
  else if (!snapshotFailureLogged && PLATFORM !== 'other') {
    snapshotFailureLogged = true;
    log(`could not read the process table (${snap.error}); the reaper kills nothing until it can`);
  }
  return snap;
}

/** Every process on the machine, synchronously (Linux reads /proc; elsewhere one child process). */
export function procTable(): Map<number, ProcInfo> {
  const snap = snapshotSync();
  if (snap.ok) lastTable = snap.table;
  return snap.table;
}

/**
 * The user-data-dir of a Chrome ROOT process, or undefined for anything else. A
 * root has no --type; its helpers (zygote, renderer, gpu, crashpad) all do. On
 * Linux the root's argv is NUL-split and the helpers rewrite theirs into one
 * string; macOS and Windows give one command string, where the dir may be quoted
 * (Windows quotes a path with spaces) and runs to the next " --" flag.
 */
export function chromeRootDir(p: ProcInfo): string | undefined {
  if (p.argv && p.argv.length >= 2) {
    if (p.argv.some((a) => a.startsWith('--type='))) return undefined;
    return p.argv.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
  }
  const cmd = p.command;
  if (!cmd || /(^|\s)--type=/.test(cmd)) return undefined;
  const m = /(?:^|\s)("?)--user-data-dir=/.exec(cmd);
  if (!m) return undefined;
  const rest = cmd.slice(m.index + m[0].length);
  // Quoted, either the value ("--user-data-dir=\"C:\…\"") or the whole argument.
  if (rest.startsWith('"')) return rest.slice(1).split('"')[0];
  if (m[1] === '"') return rest.split('"')[0];
  // Unquoted. A Windows path holds no space here (Node quotes any argument that
  // has one), so it ends at the first space; ps on macOS never quotes, so a path
  // there runs to the next flag.
  const value = rest.split(/\s--/)[0].trimEnd();
  return /^[A-Za-z]:\\/.test(value) ? value.split(/\s/)[0] : value;
}

/** The process and everything under it, root first. */
export function treeOf(root: number, table: Map<number, ProcInfo>): ProcInfo[] {
  const out: ProcInfo[] = [];
  const top = table.get(root);
  if (!top) return out;
  out.push(top);
  for (let i = 0; i < out.length; i++)
    for (const p of table.values())
      if (p.ppid === out[i].pid && p.pid !== out[i].pid && !out.includes(p) && p.start >= out[i].start) out.push(p);
  return out;
}

/** Resident memory of a whole tree, in bytes. */
export function treeRss(root: number, table: Map<number, ProcInfo>): number {
  return treeOf(root, table).reduce((sum, p) => sum + rssOf(p), 0);
}

/** This process's start time, so a reused pid is never mistaken for it. */
const selfStart = (): number | undefined => readProc(process.pid)?.start ?? lastTable?.get(process.pid)?.start;

/** Alive AND the same process: a pid that was reused since `start` was read is a different one. */
export function sameProcess(table: Map<number, ProcInfo>, pid: number, start?: number): boolean {
  const p = table.get(pid);
  return p !== undefined && (start === undefined || p.start === start);
}

/**
 * The Chrome roots this process launched that no tracked browser has claimed yet:
 * direct children with a user-data-dir and no --type.
 */
function unclaimedChildren(table: Map<number, ProcInfo>): ProcInfo[] {
  const claimed = new Set([...tracked.values()].map((t) => t.entry.pid));
  return [...table.values()].filter(
    (p) => p.ppid === process.pid && chromeRootDir(p) !== undefined && !claimed.has(p.pid),
  );
}

/** Fill in the root pid, group and start of an entry that has none, from a process table. */
function discover(entry: BrowserEntry, table: Map<number, ProcInfo>): void {
  if (entry.pid === undefined) {
    const candidates = unclaimedChildren(table);
    const exact = entry.userDataDir
      ? candidates.find((p) => samePath(chromeRootDir(p)!, entry.userDataDir!))
      : undefined;
    // An ephemeral launch's dir is Playwright's own temp name, unknown in advance:
    // the newest unclaimed child on such a dir is the one that just started. A
    // persistent profile launching beside it at the same moment is never taken.
    const ephemeral = candidates
      .filter((p) => /playwright_chromiumdev_profile-[^\\/]*$/.test(chromeRootDir(p)!))
      .sort((a, b) => b.start - a.start);
    const pick = exact ?? (entry.userDataDir ? undefined : ephemeral[0]);
    if (!pick) return;
    entry.pid = pick.pid;
    entry.userDataDir ??= chromeRootDir(pick);
  }
  const p = table.get(entry.pid);
  if (p) {
    entry.pgid = p.pgid;
    entry.start ??= p.start;
    entry.userDataDir ??= chromeRootDir(p);
  }
}

// ── the registry file ──────────────────────────────────────────────────────

interface Owner {
  clientPid: number;
  session?: string;
  name?: string;
  version?: string;
  startedAt: string;
  start?: number;
}

const owner: Owner = {
  clientPid: process.ppid,
  session: process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID || undefined,
  startedAt: new Date().toISOString(),
};

/** Set the client name and version from initialize, and the version of this server. */
export function setOwnerInfo(info: { clientName?: string; version?: string }): void {
  if (info.clientName) owner.name = info.clientName;
  if (info.version) owner.version = info.version;
  writeSoon();
}

const ownFile = () => path.join(registryDir(), `${process.pid}.json`);

function ownServerFile(): ServerFile {
  owner.start ??= selfStart();
  return {
    format: 1,
    server: { pid: process.pid, start: owner.start, version: owner.version, startedAt: owner.startedAt },
    client: { pid: owner.clientPid, session: owner.session, name: owner.name },
    browsers: [...tracked.values()].map((t) => ({ ...t.entry, inUse: inUse(t) })),
  };
}

let registryOn = false;

/**
 * Write this server's file: a temp file in the same dir, mode 600, renamed over
 * the old one, so a reader never sees half of it. Never throws: losing the file
 * costs visibility and the cross-server reap, never a tool call.
 */
export function writeRegistry(): void {
  if (!registryOn) return;
  try {
    const dir = registryDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    const tmp = path.join(dir, `.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(ownServerFile(), null, 1), { mode: 0o600 });
    fs.renameSync(tmp, ownFile());
  } catch (err) {
    log(`could not write the browser registry: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let writeTimer: NodeJS.Timeout | undefined;
/** Coalesce the writes a burst of touches would make. */
function writeSoon(): void {
  if (!registryOn || writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = undefined;
    writeRegistry();
  }, 1_000);
  writeTimer.unref();
}

function removeOwnFile(): void {
  try {
    fs.rmSync(ownFile(), { force: true });
  } catch {
    /* best effort */
  }
}

/** Every server file on this machine. A corrupt one is skipped, not fatal. */
export function readRegistries(): { file: string; data: ServerFile }[] {
  const out: { file: string; data: ServerFile }[] = [];
  for (const dir of registryDirs()) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')) as ServerFile;
        if (data?.format === 1 && typeof data.server?.pid === 'number' && Array.isArray(data.browsers))
          out.push({ file, data });
      } catch {
        /* mid-rename or corrupt: the next pass reads it */
      }
    }
  }
  return out;
}

// ── tracking ────────────────────────────────────────────────────────────────

const inUse = (t: Tracked) => t.holds > 0 || (t.busy?.() ?? false) || t.closing !== undefined;

/**
 * Register a browser this server just launched. Every chromium.launch,
 * launchPersistentContext and Chrome spawn in src/ goes through here
 * (scripts/test-browser-ownership.mjs checks that no new one skips it).
 */
export function trackBrowser(opts: TrackOptions): BrowserHandle {
  const now = new Date().toISOString();
  const entry: BrowserEntry = {
    id: randomBytes(6).toString('hex'),
    kind: opts.kind,
    pid: opts.pid,
    userDataDir: opts.userDataDir,
    session: opts.session,
    launchedAt: now,
    lastUsedAt: now,
    inUse: false,
    idleClose: opts.idleClose ?? false,
    ...(opts.reapable === false ? { reapable: false } : {}),
  };
  // Linux finds the pid at once from /proc; elsewhere a snapshot is a child
  // process, so the next sweep tick finds it from the one snapshot it takes.
  if (PLATFORM === 'linux') discover(entry, procTable());
  const t: Tracked = { entry, holds: 0, close: opts.close, busy: opts.busy };
  // Only for a Chrome found running as our child on that profile: then the profile's link is its.
  if (entry.pid !== undefined && opts.pid === undefined) t.singletonDir = singletonDirOf(entry.userDataDir, [entry.pid]);
  tracked.set(entry.id, t);
  writeRegistry();
  void makeRoom(entry.id);
  const release = () => {
    if (!tracked.delete(entry.id)) return;
    writeRegistry();
    // A clean close already removed it; a Chrome that was killed did not. Never under a live root.
    const dir = t.singletonDir;
    if (dir && fs.existsSync(dir) && !(entry.pid && sameProcess(procTable(), entry.pid, entry.start))) removeSingletonDir(dir);
  };
  return {
    id: entry.id,
    touch: () => {
      entry.lastUsedAt = new Date().toISOString();
      writeSoon();
    },
    hold: () => {
      t.holds += 1;
      entry.lastUsedAt = new Date().toISOString();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        t.holds -= 1;
        entry.lastUsedAt = new Date().toISOString();
        writeSoon();
      };
    },
    done: release,
    unconfirmed: () => {
      // Before the next launch: a Chrome on this profile now is still this entry's.
      if (entry.pid === undefined && PLATFORM === 'linux') discover(entry, procTable());
      t.unconfirmed = true;
      t.busy = undefined;
      t.close = async () => {
        const pid = entry.pid;
        if (pid === undefined) return;
        await killTree(pid, entry.start);
        if (await goneWithin(pid, entry.start)) release();
      };
    },
  };
}

/** What this server has open right now. Copies; for tests and the status view. */
export function trackedBrowsers(): (BrowserEntry & { holds: number })[] {
  return [...tracked.values()].map((t) => ({ ...t.entry, inUse: inUse(t), holds: t.holds }));
}

/** Close one tracked browser through its own close, at most once at a time. */
function closeTracked(t: Tracked, why: string): Promise<void> {
  t.closing ??= (async () => {
    log(`closing ${t.entry.kind} browser${t.entry.pid ? ` (pid ${t.entry.pid})` : ''}: ${why}`);
    try {
      await t.close();
    } catch (err) {
      log(`close failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })().finally(() => {
    t.closing = undefined;
  });
  return t.closing;
}

/**
 * One idle pass. A browser is closed when its kind allows it, nothing holds it,
 * nothing outside says it is busy, and it was last used longer than idleMs ago.
 * Being busy counts as being used, so a lease that ends after a long hold gets
 * the full idle time from then, not from its last call. `now` is injectable so
 * the unit tests drive it without waiting.
 */
export async function sweepIdle(now = Date.now()): Promise<number> {
  const limit = idleMs();
  const due: Tracked[] = [];
  for (const t of tracked.values()) {
    if (!t.entry.idleClose || t.closing) continue;
    if (inUse(t)) {
      t.entry.lastUsedAt = new Date(now).toISOString();
      continue;
    }
    if (now - Date.parse(t.entry.lastUsedAt) >= limit) due.push(t);
  }
  await Promise.all(due.map((t) => closeTracked(t, `idle for ${Math.round(limit / 1000)}s`)));
  if (due.length) writeRegistry();
  return due.length;
}

/**
 * The per-server cap. Each kind is already one at a time by construction (one
 * web_fetch context, one browser_* connection, one read per session name), so
 * this only bites when several kinds are up at once: past maxBrowsers, the least
 * recently used idle-closable browser that nothing is using AND nothing has used
 * for CAP_QUIET_MS closes. Never queues a launch, never closes one in use or just
 * used (an unleased browser_* caller between two calls would lose its tabs),
 * never closes the one just launched. When every candidate is busy, the launch
 * simply goes over the cap.
 */
const CAP_QUIET_MS = 60_000;
export async function makeRoom(justLaunched: string, now = Date.now()): Promise<void> {
  const live = [...tracked.values()].filter((t) => !t.closing);
  if (live.length <= maxBrowsers()) return;
  const victim = live
    .filter((t) => t.entry.id !== justLaunched && t.entry.idleClose && !inUse(t))
    .filter((t) => now - Date.parse(t.entry.lastUsedAt) >= CAP_QUIET_MS)
    .sort((a, b) => Date.parse(a.entry.lastUsedAt) - Date.parse(b.entry.lastUsedAt))[0];
  if (victim) await closeTracked(victim, `over the cap of ${maxBrowsers()} browsers per server; least recently used`);
}

// ── killing ─────────────────────────────────────────────────────────────────

/**
 * Signal a browser's whole tree. Windows: `taskkill /T /F`, since it has no
 * process groups (and no signals to speak of). Elsewhere a group kill when the
 * root leads its own group (Playwright and session.ts both spawn Chrome
 * detached) and that group is not ours; otherwise each process of the tree,
 * snapshotted before the root goes.
 */
export function signalTree(pid: number, signal: NodeJS.Signals, table: Map<number, ProcInfo>, sync = false): void {
  if (PLATFORM === 'win32') return taskkillTree(pid, sync);
  const root = table.get(pid);
  const ownGroup = table.get(process.pid)?.pgid;
  if (root && root.pgid === pid && pid !== ownGroup) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* fall through to the per-process kill */
    }
  }
  const tree = root ? treeOf(pid, table) : [];
  for (const p of tree.length ? tree : [{ pid } as ProcInfo]) {
    try {
      process.kill(p.pid, signal);
    } catch {
      /* already gone */
    }
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** SIGTERM the tree, wait up to `graceMs` for it, then SIGKILL whatever of it is left. */
export async function killTree(pid: number, start?: number, graceMs = 2_000): Promise<void> {
  let { table } = await loadTable();
  if (!sameProcess(table, pid, start)) return;
  const tree = treeOf(pid, table);
  signalTree(pid, 'SIGTERM', table);
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await sleep(PLATFORM === 'linux' ? 100 : 500);
    table = (await loadTable()).table;
    if (!tree.some((p) => sameProcess(table, p.pid, p.start))) return;
  }
  if (sameProcess(table, pid, start)) signalTree(pid, 'SIGKILL', table);
  if (PLATFORM === 'win32') return;
  for (const p of tree)
    if (sameProcess(table, p.pid, p.start))
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
}

/**
 * Kill every Chrome this process launched on `userDataDir` (each root's whole tree) and wait until none
 * of those processes is alive, for at most `boundMs` after the kills. True only when that is confirmed:
 * the caller may then release the profile (its lock, a prune). False when the process table cannot be
 * read or a process outlived the bound. A Chrome is ours here as discover() reads it: a direct child of
 * this process, a root (no --type), on that user-data-dir. Never throws.
 */
export async function killBrowsersOn(userDataDir: string, boundMs = CLOSE_GRACE_MS): Promise<boolean> {
  try {
    const first = await loadTable();
    if (!first.ok) return false;
    const roots = [...first.table.values()].filter((p) => {
      const dir = p.ppid === process.pid ? chromeRootDir(p) : undefined;
      return dir !== undefined && samePath(dir, userDataDir);
    });
    const tree = roots.flatMap((r) => treeOf(r.pid, first.table));
    // Read while our Chrome still holds the profile, so the link is its own. A kill leaves the dir.
    const singleton = singletonDirOf(userDataDir, roots.map((r) => r.pid));
    await Promise.all(roots.map((r) => killTree(r.pid, r.start)));
    const deadline = Date.now() + boundMs;
    for (;;) {
      const { ok, table } = await loadTable();
      if (ok && !tree.some((p) => sameProcess(table, p.pid, p.start))) {
        if (singleton) removeSingletonDir(singleton);
        return true;
      }
      if (Date.now() >= deadline) return false;
      if (ok) for (const p of tree) if (sameProcess(table, p.pid, p.start)) signalTree(p.pid, 'SIGKILL', table);
      await sleep(100);
    }
  } catch {
    return false;
  }
}

/** SIGKILL every browser this server still has a pid for, and every Chrome child it launched. Sync. */
function killEverythingNow(): void {
  if (PLATFORM === 'other') return;
  // Nothing to look for: skip the snapshot (a child process off Linux).
  if (PLATFORM !== 'linux' && tracked.size === 0) return;
  const { ok, table } = snapshotSync();
  if (!ok) return;
  const roots = new Set<number>();
  for (const t of tracked.values())
    if (t.entry.pid && sameProcess(table, t.entry.pid, t.entry.start)) roots.add(t.entry.pid);
  for (const p of table.values()) if (p.ppid === process.pid && chromeRootDir(p) !== undefined) roots.add(p.pid);
  for (const pid of roots) signalTree(pid, 'SIGKILL', table, true);
}

let shuttingDown: Promise<void> | undefined;

/**
 * Close every browser this server owns: each through its own close, all at once,
 * for at most `graceMs`; then kill what is left, process groups and all. The
 * callers' own closes (closeUpstream, closeBrowser) run alongside, from
 * src/index.ts. Idempotent.
 */
export function closeAllBrowsers(graceMs = CLOSE_GRACE_MS): Promise<void> {
  shuttingDown ??= (async () => {
    stopTimers();
    const closes = [...tracked.values()].map((t) => closeTracked(t, 'server shutting down'));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(closes), new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
    clearTimeout(timer);
    killEverythingNow();
    await dropSingletonsOfKilled([...tracked.values()]);
    tracked.clear();
    removeOwnFile();
  })();
  return shuttingDown;
}

/**
 * After the shutdown kill: remove each recorded singleton dir once its root is confirmed gone, for at
 * most `boundMs`. One whose root outlives the bound, or that the table cannot confirm, is left.
 */
async function dropSingletonsOfKilled(list: Tracked[], boundMs = CLOSE_GRACE_MS): Promise<void> {
  let pending = list.filter((t) => t.singletonDir && t.entry.pid);
  const deadline = Date.now() + boundMs;
  while (pending.length) {
    const { ok, table } = await loadTable();
    if (ok)
      pending = pending.filter((t) => {
        if (sameProcess(table, t.entry.pid!, t.entry.start)) return true;
        removeSingletonDir(t.singletonDir!);
        return false;
      });
    if (!pending.length || Date.now() >= deadline) return;
    await sleep(100);
  }
}

/** True once `pid` (that start) is confirmed gone from a readable process table, within `boundMs`. */
async function goneWithin(pid: number, start: number | undefined, boundMs = CLOSE_GRACE_MS): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const { ok, table } = await loadTable();
    if (ok && !sameProcess(table, pid, start)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

// ── Chrome's singleton dir ──────────────────────────────────────────────────

/**
 * Chrome's ProcessSingleton keeps its socket in a dir of its own under TMPDIR,
 * <tmp>/com.google.Chrome.XXXXXX (Chromium: .org.chromium.Chromium.XXXXXX), linked from
 * <user-data-dir>/SingletonSocket. Chrome removes it only on a clean close: a SIGTERM, a SIGKILL or
 * a launcher that exits first leaves it behind (MEASURED 2026-12-04, run i1-tmp-leftovers; over
 * 1,200 had piled up in /tmp). So the dir is READ BACK from the profile while our Chrome holds it,
 * and removed only once that Chrome is closed or confirmed dead. TMPDIR is never listed.
 */
const SINGLETON_DIR_RE = /^\.?(?:com\.google\.Chrome|org\.chromium\.Chromium)\.[A-Za-z0-9]{6}$/;
const SINGLETON_NAMES = ['SingletonSocket', 'SingletonCookie', 'SingletonLock'];

/**
 * True when `dir` can only be a singleton dir this user's Chrome made under this process's TMPDIR:
 * Chrome's name for it, directly in os.tmpdir() (itself sticky, or writable by this user only), a
 * real directory (not a symlink) owned by this uid with no group or other bits. POSIX only. Exported
 * for tests.
 */
export function isOwnSingletonDir(dir: string): boolean {
  if (PLATFORM === 'win32' || PLATFORM === 'other') return false;
  try {
    if (!path.isAbsolute(dir) || !SINGLETON_DIR_RE.test(path.basename(dir))) return false;
    const tmp = fs.realpathSync(os.tmpdir());
    if (fs.realpathSync(path.dirname(dir)) !== tmp) return false;
    // A TMPDIR others may write to without the sticky bit would let them swap the dir under us.
    const t = fs.statSync(tmp);
    if ((t.mode & 0o022) !== 0 && (t.mode & 0o1000) === 0) return false;
    const st = fs.lstatSync(dir);
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * The singleton dir `userDataDir`'s SingletonSocket links into, when it passes isOwnSingletonDir AND
 * the profile's SingletonLock (`<host>-<pid>`) names this host and one of `pids`: the Chrome the
 * caller found on it. A sibling server that took the profile mid-launch holds the lock under its own
 * pid, so its live dir is never recorded. Exported for tests.
 */
export function singletonDirOf(userDataDir: string | undefined, pids: number[]): string | undefined {
  if (!userDataDir) return undefined;
  try {
    const lock = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
    const dash = lock.lastIndexOf('-');
    if (dash === -1 || lock.slice(0, dash) !== os.hostname() || !pids.includes(Number(lock.slice(dash + 1)))) return undefined;
    const dir = path.dirname(fs.readlinkSync(path.join(userDataDir, 'SingletonSocket')));
    return isOwnSingletonDir(dir) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Remove a recorded singleton dir after its Chrome is gone: Chrome's three names in it, then the dir
 * itself, NON-recursively, so a dir holding anything else stays. Re-checked first. Never throws.
 * Exported for tests.
 */
export function removeSingletonDir(dir: string): void {
  if (!isOwnSingletonDir(dir)) return;
  for (const name of SINGLETON_NAMES)
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      /* a directory by that name: not Chrome's, so the rmdir below leaves the dir */
    }
  try {
    fs.rmdirSync(dir);
  } catch {
    /* not empty, or already gone */
  }
}

// ── the reaper ─────────────────────────────────────────────────────────────

/**
 * The profiles only e2e-proof-mcp and playwright-mcp launch Chrome on (and Playwright's generic
 * temp profile, which an ephemeral launch here uses). Anchored, so the human's
 * login-profiles/<name>, their own Chrome and anything else never match.
 */
export function profilePatterns(platform: Platform = PLATFORM): RegExp[] {
  // Both cache roots: a Chrome on playwright-mcp's profiles is as much ours as one on the new ones.
  const [cache, oldCache] = stateRoots(cacheRoot());
  const readProfiles = env('READ_PROFILES');
  const msp = playwrightRegistryDir();
  return buildPatterns(
    {
      cache,
      readProfiles: readProfiles ?? path.join(cache, 'read-profiles'),
      also: [{ cache: oldCache, readProfiles: readProfiles ?? path.join(oldCache, 'read-profiles') }],
      msp,
      tmp: os.tmpdir(),
    },
    platform,
  );
}

/**
 * Where browser_*'s pool lives: the Playwright registry dir, resolved exactly as
 * @playwright/mcp resolves it for its own `mcp-<channel>-<hash>` profiles
 * (src/upstream.ts upstreamProfileDir), test seam included. undefined when there
 * is no Playwright registry: that family is then simply not matched, or cleaned.
 */
export function playwrightRegistryDir(): string | undefined {
  try {
    const { registry } = createRequire(import.meta.url)('playwright-core/lib/coreBundle');
    return process.env.PWMCP_PROFILES_DIR_FOR_TEST ?? registry.registryDirectory;
  } catch {
    return undefined;
  }
}

/**
 * The pool profiles' NAMES, one definition each: the reaper below anchors them
 * under their roots, and src/browser.ts's stale-profile cleanup (Issue i3) tests
 * a dir's own name against them, so the two can never disagree about what is a
 * pool profile.
 *   - FETCH_PROFILE_NAME: web_fetch's anonymous `profile`, `profile-2` …, directly
 *     under each cache root.
 *   - BROWSER_PROFILE_NAME: browser_*'s `mcp-chrome-<7 hex>` (or `mcp-chromium-`)
 *     and its `-2` … slots, directly under the Playwright registry dir. Slot 1 is
 *     byte for byte the dir @playwright/mcp itself launches on for that workspace
 *     (src/upstream.ts), so these are shared with upstream by design. Nothing
 *     else in that root fits: not chromium-*, chromium_headless_shell-*, ffmpeg-*,
 *     a bare `mcp-chrome`, nor upstream's other channels (mcp-msedge-…,
 *     mcp-chrome-beta-…).
 *   - browserProfileName(channel): the same family for ONE channel, the one this
 *     install launches browser_* on. The orphan-Chrome reaper matches both
 *     channels: killing an orphaned Chrome on either is not destructive, and one
 *     on a profile of the other channel is still one of ours, left from before
 *     Google Chrome was installed or removed. Deleting a DIR is destructive, so the
 *     cleanup takes only dirs this install would itself launch on (the user's rule,
 *     Issue i3: attribute it to e2e-proof-mcp, or leave it). Both are built from
 *     BROWSER_PROFILE_TAIL, so the hash and slot shape cannot drift apart.
 */
export const FETCH_PROFILE_NAME = 'profile(-\\d+)?';
/** `<7 hex>` then an optional `-N` slot: what follows `mcp-<channel>-` in every browser_* pool dir. */
export const BROWSER_PROFILE_TAIL = '[0-9a-f]{7}(-\\d+)?';
export const BROWSER_PROFILE_NAME = `mcp-chrom(e|ium)-${BROWSER_PROFILE_TAIL}`;
/** One channel's browser_* pool name; the channel is matched literally. */
export const browserProfileName = (channel: string): string =>
  `mcp-${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-${BROWSER_PROFILE_TAIL}`;

/** A pool profile name as a whole-name match, case-folded on Windows as buildPatterns is. */
export const profileNameRe = (name: string, platform: Platform = PLATFORM): RegExp =>
  new RegExp(`^${name}$`, platform === 'win32' ? 'i' : '');

/** The patterns from explicit roots, so a test can build another platform's set on this one. */
export function buildPatterns(
  roots: { cache: string; readProfiles: string; msp?: string; tmp: string; also?: { cache: string; readProfiles: string }[] },
  platform: Platform = PLATFORM,
): RegExp[] {
  const esc = (s: string) => normDir(s, platform).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flags = platform === 'win32' ? 'i' : '';
  return [
    ...[roots, ...(roots.also ?? [])].flatMap((r) => [
      new RegExp(`^${esc(r.cache)}/${FETCH_PROFILE_NAME}$`, flags),
      new RegExp(`^${esc(r.readProfiles)}/[^/]+$`, flags),
    ]),
    ...(roots.msp ? [new RegExp(`^${esc(roots.msp)}/${BROWSER_PROFILE_NAME}$`, flags)] : []),
    new RegExp(`^${esc(roots.tmp)}/(playwright_chromiumdev_profile-[^/]+|pwmcp-(fetch|browser)-[^/]+)$`, flags),
  ];
}

/**
 * A dir as the patterns compare it: forward slashes, no trailing slash, and on
 * Windows the backslashes turned and the case folded (NTFS paths are
 * case-insensitive, and Chrome gets whatever spelling the launcher passed).
 */
export function normDir(dir: string, platform: Platform = PLATFORM): string {
  const d = platform === 'win32' ? dir.replace(/\\/g, '/').toLowerCase() : dir;
  return d.length > 1 ? d.replace(/\/+$/, '') : d;
}

const samePath = (a: string, b: string, platform: Platform = PLATFORM) => normDir(a, platform) === normDir(b, platform);

export const isPwmcpProfile = (dir: string, patterns = profilePatterns(), platform: Platform = PLATFORM) =>
  patterns.some((re) => re.test(normDir(dir, platform)));

/** What a reparented orphan's parent is on Linux: init, or the user's systemd acting as subreaper. */
const SUBREAPERS = new Set(['systemd', 'init']);

/**
 * Whether the process that launched `p` is gone, per platform:
 *   - Linux: reparented to pid 1 or to a systemd subreaper (`systemd --user`);
 *   - macOS: reparented to launchd, pid 1;
 *   - Windows: never reparents, so the parent pid no longer exists, or exists
 *     with a LATER creation time than `p` (the pid was reused by someone else).
 */
export function isOrphaned(p: ProcInfo, table: Map<number, ProcInfo>, platform: Platform = PLATFORM): boolean {
  const parent = table.get(p.ppid);
  if (platform === 'win32') return parent === undefined || parent.start > p.start;
  if (p.ppid === 1) return true;
  return platform === 'linux' && parent !== undefined && SUBREAPERS.has(parent.comm);
}

export interface ReapTarget {
  pid: number;
  start: number;
  userDataDir?: string;
  why: string;
}

export interface ReapPlan {
  kill: ReapTarget[];
  /** Server files whose owner is dead: delete after the kills. */
  staleFiles: string[];
}

/**
 * Decide what to reap. PURE over its inputs (a process table and the registry
 * files), so the unit tests drive every branch with a fake machine.
 *
 * The safety rule, in full:
 *   1. A REGISTERED browser is killed only when its owning server is dead (gone,
 *      or its pid now belongs to a process with a different start time) AND the
 *      Chrome is still the same process (same start time) and still a Chrome root
 *      on the recorded user-data-dir, and not marked unreapable (the user's real
 *      profile, driven in place by a capture). A live owner's browsers are never touched.
 *   2. An UNREGISTERED Chrome root is killed only when ALL of: it runs as this
 *      user; its user-data-dir is an e2e-proof-mcp or playwright-mcp profile (profilePatterns); no
 *      live server's file lists it; and it has been ORPHANED, i.e. its parent is
 *      init or a systemd subreaper, which is where Chrome lands when the process
 *      that launched it is gone (isOrphaned, per platform). A Chrome whose parent is alive is never killed,
 *      whatever that parent is: Playwright's temp profile is shared by every
 *      Playwright program, the user's own test runs included, so "the parent is
 *      not an e2e-proof-mcp server" proves nothing about who needs it.
 */
/** Whether a process is an X virtual framebuffer server (a headed-virtual rung's display). */
export function isXvfb(p: ProcInfo): boolean {
  const argv0 = p.argv?.[0] ?? p.command?.split(' ')[0] ?? '';
  return p.comm === 'Xvfb' || path.basename(argv0) === 'Xvfb';
}

export function planReap(
  table: Map<number, ProcInfo>,
  registries: { file: string; data: ServerFile }[],
  opts: { uid?: number; selfPid?: number; patterns?: RegExp[]; platform?: Platform } = {},
): ReapPlan {
  const selfPid = opts.selfPid ?? process.pid;
  const platform = opts.platform ?? PLATFORM;
  const uid = 'uid' in opts ? opts.uid : process.getuid?.();
  const patterns = opts.patterns ?? profilePatterns(platform);
  const kill: ReapTarget[] = [];
  const staleFiles: string[] = [];
  const liveClaims = new Set<number>();

  for (const { file, data } of registries) {
    if (data.server.pid === selfPid) continue;
    const alive = sameProcess(table, data.server.pid, data.server.start);
    if (alive) {
      for (const b of data.browsers) if (b.pid) liveClaims.add(b.pid);
      continue;
    }
    staleFiles.push(file);
    for (const b of data.browsers) {
      if (b.reapable === false) continue; // the user's real profile: never ours to kill
      if (!b.pid || !sameProcess(table, b.pid, b.start)) continue;
      // A headed-virtual rung's private Xvfb (src/xvfb.ts): no profile dir to match, so
      // the process must still be an Xvfb, as well as the same process (pid and start).
      if (b.kind === 'xvfb') {
        if (isXvfb(table.get(b.pid)!)) kill.push({ pid: b.pid, start: table.get(b.pid)!.start, why: `its server (pid ${data.server.pid}) is gone` });
        continue;
      }
      const p = table.get(b.pid)!;
      const dir = chromeRootDir(p);
      if (dir === undefined || (b.userDataDir && !samePath(dir, b.userDataDir, platform))) continue;
      kill.push({ pid: b.pid, start: p.start, userDataDir: dir, why: `its server (pid ${data.server.pid}) is gone` });
    }
  }

  for (const p of table.values()) {
    if (liveClaims.has(p.pid) || kill.some((k) => k.pid === p.pid)) continue;
    if (p.ppid === selfPid) continue; // ours: tracked or about to be
    if (uid !== undefined && p.uid !== undefined && p.uid !== uid) continue;
    const dir = chromeRootDir(p);
    if (dir === undefined || !isPwmcpProfile(dir, patterns, platform)) continue;
    if (!isOrphaned(p, table, platform)) continue;
    kill.push({ pid: p.pid, start: p.start, userDataDir: dir, why: 'orphaned: the process that launched it is gone' });
  }
  return { kill, staleFiles };
}

/** Run one reap pass: plan it, kill, log each kill, drop the dead servers' files. */
export async function reapOrphans(): Promise<ReapTarget[]> {
  const { ok, table } = await loadTable();
  if (!ok) return []; // no table, no proof: kill nothing (logged once by loadTable)
  const plan = planReap(table, readRegistries());
  await Promise.all(
    plan.kill.map(async (k) => {
      log(`reaping Chrome pid ${k.pid} on ${k.userDataDir ?? 'an unknown profile'}: ${k.why}`);
      // Read while that Chrome still holds its profile; removed only once it is confirmed gone.
      const singleton = singletonDirOf(k.userDataDir, [k.pid]);
      await killTree(k.pid, k.start);
      if (singleton && (await goneWithin(k.pid, k.start))) removeSingletonDir(singleton);
    }),
  );
  for (const f of plan.staleFiles)
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* best effort */
    }
  return plan.kill;
}

// ── timers ──────────────────────────────────────────────────────────────────

let idleTimer: NodeJS.Timeout | undefined;
let reapTimer: NodeJS.Timeout | undefined;
let exitHooked = false;

function stopTimers(): void {
  clearInterval(idleTimer);
  clearInterval(reapTimer);
  clearTimeout(writeTimer);
  idleTimer = reapTimer = writeTimer = undefined;
}

/** At most one process snapshot in flight, and only when an entry still lacks its pid. */
let ticking = false;
async function discoverMissing(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const missing = [...tracked.values()].filter((t) => t.entry.pid === undefined && !t.unconfirmed);
    if (missing.length && PLATFORM !== 'other') {
      const { ok, table } = await loadTable();
      if (ok) {
        // Checked again after the await: one marked unconfirmed meanwhile is never matched (O12 L-R1).
        for (const t of missing) if (!t.unconfirmed) discover(t.entry, table);
        writeSoon();
      }
    }
  } finally {
    ticking = false;
  }
}

/**
 * One sweep tick. The sweep is NOT under the snapshot's guard (O12): a close or a snapshot that
 * never returns used to hold it, and with it every later idle sweep, for good. A close in flight
 * keeps its own entry's `closing` set, so an overlapping sweep skips that entry and closes the rest.
 */
async function tick(): Promise<void> {
  await Promise.all([discoverMissing(), sweepIdle()]);
}

/**
 * Turn the registry, the idle sweep and the reaper on. Called once from main();
 * nothing here runs for a module that is only imported.
 */
export function startLifetime(opts: { version?: string; reap?: boolean } = {}): void {
  registryOn = true;
  if (opts.version) owner.version = opts.version;
  writeRegistry();
  const every = Math.max(250, Math.min(60_000, Math.floor(idleMs() / 4)));
  idleTimer = setInterval(() => void tick(), every);
  idleTimer.unref();
  // `reap: false` is for unit tests running on a real machine: they must never
  // kill anything outside their own fixtures.
  if (opts.reap !== false) {
    void reapOrphans().catch(() => {});
    reapTimer = setInterval(() => void reapOrphans().catch(() => {}), REAP_EVERY_MS);
    reapTimer.unref();
  }
  if (!exitHooked) {
    exitHooked = true;
    // The last resort, for a path that skipped closeAllBrowsers (an uncaught
    // throw, a process.exit elsewhere). 'exit' runs synchronously only.
    process.on('exit', () => {
      killEverythingNow();
      if (registryOn) removeOwnFile();
    });
  }
}

// ── status ──────────────────────────────────────────────────────────────────

export interface StatusRow {
  serverPid: number;
  serverAlive: boolean;
  serverVersion?: string;
  clientPid?: number;
  clientSession?: string;
  clientName?: string;
  kind: BrowserKind | 'unregistered';
  pid?: number;
  alive: boolean;
  profile?: string;
  session?: string;
  ageSec?: number;
  idleSec?: number;
  inUse?: boolean;
  rssBytes?: number;
  /** Why an unregistered one is or is not reapable. */
  note?: string;
}

/**
 * Every browser on this machine an e2e-proof-mcp or playwright-mcp server registered, plus Chromes
 * on their profiles that no file lists (a pre-0.10 server's, or an
 * orphan the reaper will take). Read-only: it reaps nothing.
 */
export async function browserStatus(now = Date.now()): Promise<StatusRow[]> {
  if (registryOn) writeRegistry();
  const { table } = await loadTable();
  const rows: StatusRow[] = [];
  const listed = new Set<number>();
  for (const { data } of readRegistries()) {
    const serverAlive = data.server.pid === process.pid || sameProcess(table, data.server.pid, data.server.start);
    for (const b of data.browsers) {
      if (b.pid) listed.add(b.pid);
      const alive = b.pid !== undefined && sameProcess(table, b.pid, b.start);
      rows.push({
        serverPid: data.server.pid,
        serverAlive,
        serverVersion: data.server.version,
        clientPid: data.client.pid,
        clientSession: data.client.session,
        clientName: data.client.name,
        kind: b.kind,
        pid: b.pid,
        alive,
        profile: b.userDataDir,
        session: b.session,
        ageSec: Math.round((now - Date.parse(b.launchedAt)) / 1000),
        idleSec: b.inUse ? 0 : Math.round((now - Date.parse(b.lastUsedAt)) / 1000),
        inUse: b.inUse,
        rssBytes: alive && b.pid ? treeRss(b.pid, table) : undefined,
      });
    }
  }
  const patterns = profilePatterns();
  const uid = process.getuid?.();
  for (const p of table.values()) {
    if (listed.has(p.pid) || (uid !== undefined && p.uid !== undefined && p.uid !== uid)) continue;
    const dir = chromeRootDir(p);
    if (dir === undefined || !isPwmcpProfile(dir, patterns)) continue;
    const parent = table.get(p.ppid);
    const orphaned = isOrphaned(p, table);
    rows.push({
      serverPid: p.ppid,
      serverAlive: !orphaned,
      kind: 'unregistered',
      pid: p.pid,
      alive: true,
      profile: dir,
      rssBytes: treeRss(p.pid, table),
      note: orphaned
        ? 'orphaned: the next reap pass of any e2e-proof-mcp or playwright-mcp server closes it'
        : `launched by pid ${p.ppid} (${parent?.comm ?? '?'}), which is still running; ` +
          'an older e2e-proof-mcp or playwright-mcp keeps it until that process exits',
    });
  }
  return rows;
}

const mb = (b?: number) => (b === undefined ? '-' : `${Math.round(b / 1048576)}M`);
const dur = (s?: number) =>
  s === undefined ? '-' : s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;

/** The status as a plain table, for `node dist/index.js --browsers`. */
export function formatStatus(rows: StatusRow[]): string {
  if (!rows.length) return 'No e2e-proof-mcp browsers are running.\n';
  const head = ['SERVER', 'CLIENT', 'KIND', 'PID', 'AGE', 'IDLE', 'RSS', 'PROFILE'];
  const body = rows.map((r) => [
    `${r.serverPid}${r.serverAlive ? '' : ' (dead)'}`,
    r.clientPid ? `${r.clientPid}${r.clientSession ? ` ${r.clientSession.slice(0, 8)}` : ''}` : '-',
    r.kind,
    r.pid ? `${r.pid}${r.alive ? '' : ' (gone)'}` : '-',
    dur(r.ageSec),
    r.inUse ? 'in use' : dur(r.idleSec),
    mb(r.rssBytes),
    `${r.profile ?? '-'}${r.note ? `  # ${r.note}` : ''}`,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join('  ');
  // The bot-wall windows web_fetch opened (2026-11-25), called out on their own:
  // each is a page some research is waiting on the human for. Read off the 'solve'
  // rows and their `wall-<host>` session name, since this runs in a process of its
  // own and cannot see a server's in-memory list (browser_status's pendingWalls).
  const walls = rows
    .filter((r) => r.kind === 'solve' && r.alive && r.session?.startsWith('wall-'))
    .map((r) => `  ${r.session!.slice('wall-'.length)}  open ${dur(r.ageSec)} (server ${r.serverPid})`);
  const waiting = walls.length ? ['', 'Bot walls waiting for you to solve:', ...walls] : [];
  return [line(head), ...body.map(line), ...waiting].join('\n') + '\n';
}

// ── the owner watch ─────────────────────────────────────────────────────────

/**
 * This process's parent as the kernel has it now, where that is cheap to read
 * (Linux). process.ppid is read once at start-up and never changes; elsewhere
 * the poll relies on the parent pid's liveness alone.
 */
function currentPpid(): number {
  return readProc(process.pid)?.ppid ?? process.ppid;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Call `onGone` once, the first time the client is gone: stdin ends or closes,
 * the stdio transport closes, SIGTERM/SIGINT/SIGHUP, or the parent process dies
 * (polled every E2E_PROOF_MCP_PARENT_POLL_MS, 30s by default, since a SIGKILLed
 * parent sends nothing). Returns the trigger, for a caller with one more way to
 * learn of it (the transport's onclose). `stdio: false` leaves stdin and the parent alone: a
 * server whose job is the HTTP port (Docker's CMD has no stdin at all, and its
 * parent is pid 0) must not read either as its client leaving.
 */
export function watchOwner(onGone: (why: string) => void, opts: { stdio: boolean }): (why: string) => void {
  let fired = false;
  const fire = (why: string) => {
    if (fired) return;
    fired = true;
    log(`shutting down: ${why}`);
    onGone(why);
  };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => fire(sig));
  if (!opts.stdio) return fire;
  process.stdin.once('end', () => fire('stdin ended (the client closed the pipe)'));
  process.stdin.once('close', () => fire('stdin closed'));
  const parent = process.ppid;
  if (parent <= 1) return fire; // already reparented, or pid 1 in a container: nothing to watch
  const poll = setInterval(() => {
    if (currentPpid() !== parent || !pidAlive(parent)) fire(`the client process (pid ${parent}) is gone`);
  }, envNumber('PARENT_POLL_MS', 30_000));
  poll.unref();
  return fire;
}
