/**
 * e2e-slot.ts — one machine-wide slot for e2e suites, shared by every
 * e2e-proof-mcp (and playwright-mcp) server, every shell-launched suite and every session.
 *
 * Why this module exists
 * ----------------------
 * On 2026-11-25 several e2e runs at once locked up this 4-core laptop (load
 * average 16, CPU pressure ~50%). One session ran `npx playwright test
 * tests/journeys/workbook-pricing.spec.ts` behind its own per-project flock,
 * pushing ~1,100 requests a minute into a local container, while another ran a
 * live test with tmux test servers and a headless Chrome. src/queue.ts could not
 * have stopped it: it serializes browser_* calls inside ONE server, there are ~10
 * servers (one per Claude session), and a shell-launched suite never goes through
 * any of them. Francis: "your new queue should prevent that". Design agreed with
 * cpu-dev the same day; the usage numbers (ra-dev: ~372 tests over ~3.8 h about
 * daily, 3.5–60 min targeted runs, always `--workers=1 --retries=0`, started from
 * Bash by subagents whose tool calls time out) set the defaults below.
 *
 * The state is plain files, so any process can take part with no daemon:
 *
 *   <dir>/tickets/<id>.json   one per waiter or holder. The id starts with the
 *                             enqueue time in ms, zero-padded, so name order IS
 *                             queue order for every reader. Written to a temp
 *                             file and renamed into place: never seen half-written.
 *   <dir>/slots/<i>/<id>      the claim on slot i. A claim is a directory holding
 *                             one file named by the holder's ticket id, built
 *                             under a temp name and renamed into place. rename()
 *                             onto an existing non-empty directory fails, so of
 *                             two claimants exactly one wins, and that, not the
 *                             queue order, is what makes a holder. The order only
 *                             decides who may TRY.
 *   <dir>/logs/               detached runs' default logs.
 *   <dir>/wrapper.json        where the wrapper lives, for generated projects'
 *                             tests/e2e-slot.mjs (the installer puts nothing on
 *                             PATH).
 *
 * No flock: a lock file a dead holder leaves behind is the failure this replaces.
 * A ticket whose pid is gone, or whose pid now belongs to a process with another
 * start time (pid reuse, via src/proctable.ts), is dead, and any participant
 * drops it and breaks its claim. Breaking a claim unlinks that exact id file and
 * then rmdir()s, which fails when a successor has already renamed its own claim
 * in, so two participants judging the same holder dead can never remove the
 * claim of the one that came after it.
 *
 * Past its max hold a holder is reported OVERDUE, to waiters and in the status,
 * and never killed or preempted: breaking the slot mid-suite would recreate the
 * very overlap it exists to stop. Waiters give up after their max wait, naming
 * who holds the slot.
 *
 * browser_* calls never take, wait for or defer to this slot (cpu-dev,
 * 2026-11-25): a subagent drives the browser while its own work order's suite
 * holds the slot, so deferring would deadlock it against itself.
 *
 * The state is per user (it lives in the user's state directory): on this
 * machine every Claude session runs as the same user, which is the case it
 * exists for.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PLATFORM, readProc, snapshot, type ProcInfo } from './proctable.js';
import { env, envBoth } from './env.js';

// ── settings ────────────────────────────────────────────────────────────────

const DEFAULT_MAX_HOLD_MS = 5 * 3_600_000;
const DEFAULT_MAX_WAIT_MS = 4 * 3_600_000;
const DEFAULT_POLL_MS = 2_000;
const DEFAULT_PROGRESS_MS = 60_000;
/** Off Linux a liveness check is a whole `ps` or PowerShell listing: reuse one this long. */
const SNAPSHOT_REUSE_MS = 30_000;
/** A temp file or claim directory this old was left by a crash mid-write. */
const TMP_STALE_MS = 10 * 60_000;
/** Detached logs older than this are pruned when the next detached run starts. */
const LOG_KEEP_MS = 7 * 24 * 3_600_000;
/** Other processes' cwd and command are shown to everyone: clamp them. */
const TEXT_MAX = 200;

/** The env marker a holder sets on its command, so a nested wrapper passes through. */
export const HELD_ENV = 'E2E_PROOF_MCP_E2E_SLOT_HELD';
/** The workers cap, exported to the command so a generated config can read it. */
export const WORKERS_ENV = 'E2E_PROOF_MCP_E2E_WORKERS';
/**
 * The CPU cap for containers a holder starts, exported to the command the same
 * way (plan: "Containers a holder starts carry a 2-CPU cap"). Advisory: nothing
 * in this tree starts a container; a suite's own compose or `docker run` reads it.
 */
export const CONTAINER_CPUS_ENV = 'E2E_PROOF_MCP_E2E_CONTAINER_CPUS';
const CONTAINER_CPUS = 2;

/**
 * What a holder adds to its command's environment: the marker, the workers cap
 * and the container CPU cap, under the new names AND the old ones (src/env.ts
 * envBoth). A suite scaffolded by playwright-mcp, and playwright-mcp's own slot
 * wrapper, read only the old names; without them a nested wrapper would queue
 * behind its own parent.
 */
export const holderEnv = (ticketId: string): Record<string, string> => ({
  ...envBoth('E2E_SLOT_HELD', ticketId),
  ...envBoth('E2E_WORKERS', String(workersCap())),
  ...envBoth('E2E_CONTAINER_CPUS', String(CONTAINER_CPUS)),
});

/**
 * "5h", "90m", "30s", "1500ms", or a bare number of minutes. Returns undefined
 * for anything else, so a typo in a flag is an error and not a silent default.
 */
export function parseDuration(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|min|h)?\s*$/i.exec(raw);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? 'm').toLowerCase();
  const ms = unit === 'ms' ? n : unit === 's' ? n * 1000 : unit === 'h' ? n * 3_600_000 : n * 60_000;
  return ms > 0 ? Math.round(ms) : undefined;
}

function envPositive(name: string, fallback: number): number {
  const raw = Number(env(name));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

/** Concurrent holders. E2E_PROOF_MCP_E2E_SLOTS, default 1. */
export const slotCount = () => envPositive('E2E_SLOTS', 1);
/** E2E_PROOF_MCP_E2E_MAX_HOLD ("5h", "300m"…), default 5 h. Past it a holder is overdue, never killed. */
export const defaultMaxHoldMs = () => parseDuration(env('E2E_MAX_HOLD')) ?? DEFAULT_MAX_HOLD_MS;
/** E2E_PROOF_MCP_E2E_MAX_WAIT, default 4 h. */
export const defaultMaxWaitMs = () => parseDuration(env('E2E_MAX_WAIT')) ?? DEFAULT_MAX_WAIT_MS;
/** How often a waiter looks again. E2E_PROOF_MCP_E2E_POLL_MS (the tests make it fast). */
export const pollMs = () => envPositive('E2E_POLL_MS', DEFAULT_POLL_MS);
/** How often a waiter says where it stands. E2E_PROOF_MCP_E2E_PROGRESS_MS. */
export const progressMs = () => envPositive('E2E_PROGRESS_MS', DEFAULT_PROGRESS_MS);
/** Logical cores, counted the way Playwright counts them for "50%" (os.cpus().length). */
export const cpuCount = () => Math.max(1, os.cpus().length);
/** Upper limit on Playwright workers inside the slot. E2E_PROOF_MCP_E2E_WORKERS, default half the cores. */
export const workersCap = () => envPositive('E2E_WORKERS', Math.max(1, Math.floor(cpuCount() / 2)));

// ── the load gate on holders past the first ─────────────────────────────────

/**
 * The plan's limits for a holder past the first. A 2nd holder is admitted only
 * while every one of them holds; otherwise it waits exactly as under one slot.
 * The back-off lines (cpu over 40, memory full avg10 over 1, io full avg60 over
 * 5) are named in the status as the reason the slot is closed. A backed-off slot
 * admits nobody new and kills nobody: the count guard in acquireSlot does that.
 *
 * Read fresh on every poll and kept nowhere, so there is no latch. The plan's
 * "cpu over 40 for 5 min with 2 held" could only ever force a holder out, which
 * the plan forbids, and admission already stops at 25. Pass other limits to
 * judgeLoad/slotCapacity to test; across a process boundary the tests point
 * E2E_PROOF_MCP_E2E_PROC_DIR at fixture files instead.
 */
export const LOAD_LIMITS = {
  /** /proc/pressure/cpu "some avg60": admits under this. */
  cpuSomeAvg60Below: 25,
  /** The plan's back-off line for cpu, shown when a reading is over it. */
  cpuSomeAvg60BackOff: 40,
  /** /proc/meminfo MemAvailable: admits over this (6 GiB, in kB). */
  memAvailableAboveKb: 6 * 1024 * 1024,
  /** /proc/pressure/memory "full avg10": admits at or under this. */
  memFullAvg10AtMost: 1,
  /** /proc/pressure/io "full avg60": admits at or under this. */
  ioFullAvg60AtMost: 5,
};
export type LoadLimits = typeof LOAD_LIMITS;

/** One look at the four reads. A read that is missing or does not parse is undefined. */
export interface LoadReading {
  /** False when no /proc/pressure file could be read: not Linux, or a kernel without PSI. */
  psi: boolean;
  cpuSomeAvg60?: number;
  memFullAvg10?: number;
  ioFullAvg60?: number;
  memAvailableKb?: number;
}

/**
 * Where the four reads come from: /proc on Linux, nowhere elsewhere.
 * E2E_PROOF_MCP_E2E_PROC_DIR stands in for /proc on any OS (the tests use it,
 * so they need no real load); it holds pressure/{cpu,memory,io} and meminfo.
 */
function procRoot(): string | undefined {
  const override = env('E2E_PROC_DIR');
  if (override) return override;
  return PLATFORM === 'linux' ? '/proc' : undefined;
}

/** "avg60=12.34" from the line that starts with `some` or `full`; undefined unless it is a plain number. */
function psiField(text: string | undefined, kind: 'some' | 'full', field: 'avg10' | 'avg60'): number | undefined {
  const line = text?.split('\n').find((l) => l.startsWith(`${kind} `));
  const m = line ? new RegExp(`(?:^|\\s)${field}=(\\d+(?:\\.\\d+)?)(?=\\s|$)`).exec(line) : null;
  return m ? Number(m[1]) : undefined;
}

/** Read the four inputs. Never throws; only the parsed numbers leave this function. */
export function readLoad(): LoadReading {
  const root = procRoot();
  if (!root) return { psi: false };
  // A regular file only, judged on the descriptor that is read (readStateFile): a FIFO or a device here
  // would block the read, and an lstat() before a read by path leaves a window to swap one in.
  const read = (rel: string) => {
    const r = readStateFile(path.join(root, rel));
    return typeof r === 'object' ? r.text : undefined;
  };
  const cpu = read(path.join('pressure', 'cpu'));
  const memory = read(path.join('pressure', 'memory'));
  const io = read(path.join('pressure', 'io'));
  const avail = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(read('meminfo') ?? '');
  // Too many digits parse to Infinity, which would pass the "over" line: treat it as unreadable, so the 2nd slot stays shut.
  const availKb = avail ? Number(avail[1]) : undefined;
  return {
    psi: cpu !== undefined || memory !== undefined || io !== undefined,
    cpuSomeAvg60: psiField(cpu, 'some', 'avg60'),
    memFullAvg10: psiField(memory, 'full', 'avg10'),
    ioFullAvg60: psiField(io, 'full', 'avg60'),
    memAvailableKb: availKb !== undefined && Number.isFinite(availKb) ? availKb : undefined,
  };
}

/** Why a holder past the first may not start now, one reason per read; empty when it may. */
export function judgeLoad(r: LoadReading, limits: LoadLimits = LOAD_LIMITS): string[] {
  if (!r.psi) return ['no kernel pressure (PSI) on this host'];
  const num = (v: number) => String(Math.round(v * 100) / 100);
  const gb = (kb: number) => `${(kb / (1024 * 1024)).toFixed(1)} GB`;
  const reasons: string[] = [];
  if (r.cpuSomeAvg60 === undefined) reasons.push('cpu pressure unreadable (/proc/pressure/cpu "some avg60")');
  else if (!(r.cpuSomeAvg60 < limits.cpuSomeAvg60Below)) {
    const over = r.cpuSomeAvg60 > limits.cpuSomeAvg60BackOff ? `; over the ${limits.cpuSomeAvg60BackOff} back-off line` : '';
    reasons.push(`cpu pressure "some avg60" ${num(r.cpuSomeAvg60)} (admits under ${limits.cpuSomeAvg60Below}${over})`);
  }
  if (r.memAvailableKb === undefined) reasons.push('available memory unreadable (/proc/meminfo "MemAvailable")');
  else if (!(r.memAvailableKb > limits.memAvailableAboveKb)) {
    reasons.push(`MemAvailable ${gb(r.memAvailableKb)} (admits over ${gb(limits.memAvailableAboveKb)})`);
  }
  if (r.memFullAvg10 === undefined) reasons.push('memory pressure unreadable (/proc/pressure/memory "full avg10")');
  else if (!(r.memFullAvg10 <= limits.memFullAvg10AtMost)) {
    reasons.push(`memory pressure "full avg10" ${num(r.memFullAvg10)} (backs off over ${limits.memFullAvg10AtMost})`);
  }
  if (r.ioFullAvg60 === undefined) reasons.push('io pressure unreadable (/proc/pressure/io "full avg60")');
  else if (!(r.ioFullAvg60 <= limits.ioFullAvg60AtMost)) {
    reasons.push(`io pressure "full avg60" ${num(r.ioFullAvg60)} (backs off over ${limits.ioFullAvg60AtMost})`);
  }
  return reasons;
}

export interface SlotCapacity {
  /** E2E_PROOF_MCP_E2E_SLOTS. */
  configured: number;
  /** How many may hold right now: configured, or 1 while the load gate is shut. */
  open: number;
  /** Why fewer than configured are open, in words; absent when all are. */
  note?: string;
}

/**
 * The suite lane's capacity right now. One slot needs no gate and reads nothing:
 * the first holder is always admitted, as before the gate existed.
 */
export function slotCapacity(
  configured = slotCount(),
  read: () => LoadReading = readLoad,
  limits: LoadLimits = LOAD_LIMITS,
): SlotCapacity {
  if (configured <= 1) return { configured, open: configured };
  const r = read();
  const reasons = judgeLoad(r, limits);
  if (!reasons.length) return { configured, open: configured };
  const note = r.psi
    ? `2nd slot closed (admits nobody new; no holder is killed): ${reasons.join('; ')}`
    : '2nd slot configured but disabled: no kernel pressure (PSI) on this host, so one suite runs at a time';
  return { configured, open: 1, note };
}

/**
 * Where the slot lives. PLAYWRIGHT_MCP_E2E_SLOT_DIR overrides it (the tests use
 * it, so they never touch the live slot); then %LOCALAPPDATA% on Windows, and
 * XDG_STATE_HOME or ~/.local/state elsewhere. tests/e2e-slot.mjs in the
 * templates mirrors this: change both together.
 *
 * KEPT ON THE OLD NAME, on purpose (plan/e2e-proof-mcp.md Stage 1): the directory
 * is still `playwright-mcp`, and the override is read under its old name only,
 * never E2E_PROOF_MCP_E2E_SLOT_DIR. While playwright-mcp and e2e-proof-mcp are
 * both installed they must see ONE queue; a new-name-only override would be
 * invisible to the old server and split it in two. Moves in Stage 9.
 */
export function slotDir(): string {
  if (process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR) return process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'playwright-mcp', 'state', 'e2e-slot');
  }
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'playwright-mcp', 'e2e-slot');
}

const ticketsDir = () => path.join(slotDir(), 'tickets');
const slotsDir = () => path.join(slotDir(), 'slots');
export const logsDir = () => path.join(slotDir(), 'logs');
const ticketPath = (id: string) => path.join(ticketsDir(), `${id}.json`);

function ensureDirs(): void {
  for (const d of [ticketsDir(), slotsDir()]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

// ── tickets ─────────────────────────────────────────────────────────────────

export type SlotVia = 'cli' | 'detached' | 'suite_audit' | 'proof_run';
const VIAS: readonly string[] = ['cli', 'detached', 'suite_audit', 'proof_run'];

export interface Ticket {
  id: string;
  pid: number;
  /** Process start time from src/proctable.ts; null when no table could be read. */
  start: number | null;
  session?: string;
  cwd: string;
  command: string;
  via: SlotVia | 'unknown';
  enqueuedAt: string;
  acquiredAt?: string;
  /** This run's own max hold: waiters judge "overdue" by the holder's value, not theirs. */
  maxHoldMs: number;
  /** A detached run's log. */
  log?: string;
  /**
   * The command's own process. It runs in a process group of its own, so a
   * SIGKILLed wrapper leaves it running; while it lives the ticket is live, or
   * a waiter would start a second suite beside it, the 2026-11-25 overlap.
   */
  childPid?: number;
  childStart?: number | null;
}

export const clamp = (s: string) => {
  // Control characters, C1, the line and paragraph separators and the bidi controls: each would
  // start a line, or reorder one, in the text other sessions are shown.
  const flat = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
  return flat.length > TEXT_MAX ? `${flat.slice(0, TEXT_MAX - 1)}…` : flat;
};

// ── shown: a value another process wrote, as status shows it ────────────────
//
// Both lanes' state files (tickets and claims, here and in src/render-lane.ts) are
// written by other servers, of any version, in a shared directory. What they hold is
// cleaned when it is READ for showing, whatever the writer did, by these helpers and
// no others, so the two lanes cannot drift apart.

/** Free text (a cwd, a command, a log path): clamp()'d, or '' when it is not a string. */
export const shownText = (v: unknown): string => (typeof v === 'string' ? clamp(v) : '');
/** A session id: its file-safe spelling ([\w.-], at most 80), or 'unknown'. */
export const shownSession = (v: unknown): string => (typeof v === 'string' && v.replace(/[^\w.-]/g, '_').slice(0, 80)) || 'unknown';
/**
 * A time: only an ISO date as toISOString() writes it, given back in that form, else null.
 * Date.parse alone is lenient (it reads "2026-01-01 <any text>"), so the shape is checked first.
 */
export const shownIso = (v: unknown): string | null => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
/** Whole seconds from a time shownIso() admitted to now, never negative; null when there is none. */
export const secsSince = (iso: string | null | undefined, now: number): number | null =>
  iso ? Math.max(0, Math.round((now - Date.parse(iso)) / 1000)) : null;

/**
 * A ticket as read from disk, its shown fields cleaned. pid, start, maxHoldMs and the
 * child's are logic, not text, and are left to the checks that use them.
 */
function cleanTicket(t: Ticket): Ticket {
  const acquiredAt = shownIso(t.acquiredAt);
  return {
    ...t,
    ...(t.session ? { session: shownSession(t.session) } : { session: undefined }),
    cwd: shownText(t.cwd),
    command: shownText(t.command),
    via: VIAS.includes(t.via) ? t.via : 'unknown',
    enqueuedAt: shownIso(t.enqueuedAt) ?? '',
    acquiredAt: acquiredAt ?? undefined,
    log: t.log ? shownText(t.log) : undefined,
  };
}

/** A new ticket id: enqueue time first, so the names sort into queue order. */
export function newTicketId(now = Date.now()): string {
  return `${String(now).padStart(14, '0')}-${process.pid}-${randomBytes(3).toString('hex')}`;
}

export function writeAtomic(file: string, body: string): void {
  const tmp = path.join(path.dirname(file), `.tmp-${path.basename(file)}-${randomBytes(3).toString('hex')}`);
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  // Windows can refuse a rename over a file another process has open this very
  // moment (EPERM/EBUSY). A reader holds it for microseconds; a few retries do.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
    }
  }
}

// ── reading another process's state file ────────────────────────────────────
//
// Tickets and claims sit in a shared directory any process of this user can write. An
// entry there may be a directory, a symlink, a FIFO or a file this process cannot read
// (engineering-security, 2026-11-30, finding E2). Such an entry is junk: no reader counts
// it, none follows or blocks on it, and the slow path removes it as it removes a dead one.

/**
 * One state file's read: its text, 'junk', or 'gone': removed since the readdir (a release), or
 * not readable this moment for a reason that is not the entry's own (EMFILE, EIO). 'gone' is never
 * removed, since a live ticket that hit a full descriptor table is not junk.
 */
export type StateRead = { text: string } | 'gone' | 'junk';

const READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
/**
 * Errors that are the entry's own kind or mode: a symlink (ELOOP; EMLINK on FreeBSD), a directory,
 * a FIFO or device, and on POSIX no access. Windows answers EPERM/EACCES for a file another process
 * holds this moment (writeAtomic retries on them), so there they are "cannot tell", never junk.
 */
const JUNK_CODES = new Set(['ELOOP', 'EMLINK', 'EISDIR', 'ENOTDIR', 'ENXIO', ...(process.platform === 'win32' ? [] : ['EACCES', 'EPERM'])]);
const failedRead = (err: unknown): StateRead => (JUNK_CODES.has((err as NodeJS.ErrnoException).code ?? '') ? 'junk' : 'gone');

/**
 * Read a state file only if it is a regular file, judged on the open descriptor that is then read:
 * O_NOFOLLOW refuses a symlink, O_NONBLOCK keeps a FIFO's open from waiting for a writer, and fstat
 * on that same descriptor decides. An lstat() followed by a read by path leaves a window in which
 * the path can be swapped for a FIFO (CWE-367); a descriptor cannot be swapped.
 */
export function readStateFile(file: string): StateRead {
  let fd: number;
  try {
    fd = fs.openSync(file, READ_FLAGS);
  } catch (err) {
    return failedRead(err);
  }
  try {
    return fs.fstatSync(fd).isFile() ? { text: fs.readFileSync(fd, 'utf8') } : 'junk';
  } catch (err) {
    return failedRead(err);
  } finally {
    fs.closeSync(fd);
  }
}

const APPEND_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Open a log for append only if it is, or is created as, a regular file: the write side of
 * readStateFile(). O_NOFOLLOW refuses a symlink (ELOOP), O_NONBLOCK makes a FIFO with no reader fail
 * at once (ENXIO) instead of waiting for one, and fstat on the opened descriptor refuses a FIFO that
 * has a reader, or a device. Throws; the caller decides what a refused log costs.
 */
export function openAppendFile(file: string, mode = 0o600): number {
  const fd = fs.openSync(file, APPEND_FLAGS, mode);
  let regular = false;
  try {
    regular = fs.fstatSync(fd).isFile();
  } finally {
    if (!regular) fs.closeSync(fd);
  }
  if (!regular) throw Object.assign(new Error(`${file} is not a regular file`), { code: 'ENOTREG' });
  return fd;
}

/** Why openAppendFile() refused a path, in words, or the error's own message. */
export function appendRefusal(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code ?? '';
  if (code === 'ELOOP' || code === 'EMLINK') return 'it is a symlink';
  if (code === 'ENXIO' || code === 'ENOTREG') return 'it is not a regular file (a FIFO or a device)';
  if (code === 'EISDIR') return 'it is a directory';
  return err instanceof Error ? err.message : String(err);
}

/**
 * Remove a junk entry by the exact name readdir gave. A ticket or claim name is one process's own
 * (ids are unique), so removing that name can never take a successor's file. A planted directory
 * goes with what is in it; rmSync never follows a symlink inside one. Never throws.
 */
export function dropJunk(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* left as it is: no reader counts it */
  }
}

/**
 * One slots/<n> entry as both lanes lay them out (a directory holding one file named by its claim's
 * id). `junk` says why it holds no claim: 'entry' (the file in it is not a regular file, or a lane
 * cannot use it), 'not-dir' (slots/<n> is a symlink, a FIFO or a file: readdir would follow a
 * symlink), or 'unreadable' (a directory this process cannot list).
 */
export interface SlotEntry {
  slot: number;
  id?: string;
  junk?: 'entry' | 'not-dir' | 'unreadable';
}

/** Every slots/<n> in `dir`, claim or junk, in slot order. Lists names only: nothing is opened or followed. */
export function scanSlots(dir: string): SlotEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SlotEntry[] = [];
  for (const e of entries) {
    // Only the name a lane writes (String(i)): every path built from this entry is String(slot), so
    // slots/00 read as slot 0 would be judged under one name and broken under another, slots/0,
    // which deletes the live claim there (engineering-security review 4). Any other name is no slot.
    const slot = Number(e.name);
    if (!/^\d+$/.test(e.name) || String(slot) !== e.name) continue;
    if (!e.isDirectory()) {
      out.push({ slot, junk: 'not-dir' });
      continue;
    }
    let inner: fs.Dirent[];
    try {
      inner = fs.readdirSync(path.join(dir, e.name), { withFileTypes: true });
    } catch (err) {
      // Not listable for its own mode or kind is junk; anything else (ENOENT: released between the
      // reads, EMFILE, EIO) is "cannot tell", and is skipped as before, never junk.
      if (JUNK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) out.push({ slot, junk: 'unreadable' });
      continue;
    }
    // A regular file is the claim whenever there is one, so junk planted beside a live claim never hides it.
    const names = inner.filter((f) => !f.name.startsWith('.'));
    const c = names.find((f) => f.isFile()) ?? names[0];
    if (c) out.push(c.isFile() ? { slot, id: c.name } : { slot, id: c.name, junk: 'entry' });
  }
  return out.sort((a, b) => a.slot - b.slot);
}

/**
 * Remove every slots/<n> whose all-digit name is not one a lane writes (slots/00, slots/007): no lane
 * reads, counts or claims under such a name (scanSlots), so it holds no live claim, and nothing else
 * would ever remove it. Each goes by the exact name readdir gave, never through String(Number(name)),
 * which is how slots/00 once broke the live claim in slots/0. A claim being made (`.tmp-<id>`, renamed
 * into place as String(i)) is not all digits and is never touched. Never throws.
 */
export function sweepStraySlots(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (/^\d+$/.test(n) && String(Number(n)) !== n) dropJunk(path.join(dir, n));
}

/**
 * Break a junk slot entry, each step one that fails on the wrong kind of entry, so a stale view can
 * never remove a successor's claim: the junk file by its exact name then rmdir (which fails once a
 * successor is in), unlink for a non-directory (unlink never removes a directory), rmdir for an
 * unreadable one (which works only while it is empty). A non-empty directory this process cannot
 * list stays; it is never counted, and a lane skips its index. True when slots/<n> is gone.
 */
export function breakJunkSlot(dir: string, e: SlotEntry): boolean {
  const p = path.join(dir, String(e.slot));
  try {
    if (e.junk === 'entry' && e.id !== undefined) dropJunk(path.join(p, e.id));
    if (e.junk === 'not-dir') fs.unlinkSync(p);
    else fs.rmdirSync(p);
  } catch {
    /* a successor's claim, gone already, or not removable */
  }
  return fs.lstatSync(p, { throwIfNoEntry: false }) === undefined;
}

/**
 * The first `n` slot indexes not in `taken`, lowest first. Junk a lane could not remove keeps its
 * index out of use but never counts as a holder: the lane uses the next index instead.
 */
export function openIndexes(taken: Iterable<number>, n: number): number[] {
  const t = new Set(taken);
  const out: number[] = [];
  for (let i = 0; out.length < n; i++) if (!t.has(i)) out.push(i);
  return out;
}

/**
 * A ticket id as newTicketId() writes it. A file name may hold a newline or a path
 * part, and the id reaches status rows; heldByAncestor() applies the same rule.
 */
const validId = (id: string) => /^[\w-]+$/.test(id);

/**
 * The one place a ticket is read, so every id that reaches a status row passes
 * validId(): a ticket listed in tickets/, and the ticket a claim in slots/<n>/
 * names (view() reads it here). A claim whose name fails it has no ticket, so
 * view() treats it as stale and breaks it on prune; it is not hidden, which would
 * leave its slot directory occupied for good.
 */
function readTicket(id: string, junk?: string[]): Ticket | undefined {
  if (!validId(id)) return undefined;
  const r = readStateFile(ticketPath(id));
  if (r === 'junk') junk?.push(`${id}.json`);
  if (typeof r !== 'object') return undefined;
  try {
    const t = JSON.parse(r.text) as Ticket;
    return t && t.id === id && Number.isInteger(t.pid) ? cleanTicket(t) : undefined;
  } catch {
    // writeAtomic() renames only a whole ticket into place (a write in flight is a .tmp- name), so a
    // ticket that does not parse never will: junk. One that parses to the wrong shape is left as before.
    junk?.push(`${id}.json`);
    return undefined;
  }
}

/**
 * Every ticket on disk, in queue order. A name that is not a regular file, or one that cannot be
 * read (readStateFile), goes into `junk` by its readdir name when the caller wants it removed.
 */
function readTickets(junk?: string[]): Ticket[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(ticketsDir(), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Ticket[] = [];
  for (const e of entries.filter((d) => d.name.endsWith('.json') && !d.name.startsWith('.')).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isFile()) {
      junk?.push(e.name);
      continue;
    }
    const t = readTicket(e.name.slice(0, -'.json'.length), junk);
    if (t) out.push(t);
  }
  return out;
}

export interface Claim {
  slot: number;
  id: string;
}

/** The claims on disk: a regular file in a real slots/<n> directory. Junk is never a claim (scanSlots). */
function readClaims(): Claim[] {
  return scanSlots(slotsDir()).flatMap((e) => (e.junk || e.id === undefined ? [] : [{ slot: e.slot, id: e.id }]));
}

/** Remove one claim, only if it is still this id's: see the header on why rmdir and not rm -r. */
function breakClaim(c: Claim): void {
  const dir = path.join(slotsDir(), String(c.slot));
  try {
    fs.unlinkSync(path.join(dir, c.id));
  } catch {
    /* already gone */
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    /* a successor's claim is in it now, or it is gone */
  }
}

/** Try to take slot i for ticket id. True only for the one claimant whose rename landed. */
function tryClaim(slot: number, id: string): boolean {
  const tmp = path.join(slotsDir(), `.tmp-${id}`);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { mode: 0o700 });
    fs.writeFileSync(path.join(tmp, id), '');
    fs.renameSync(tmp, path.join(slotsDir(), String(slot)));
  } catch {
    fs.rmSync(tmp, { recursive: true, force: true });
    return false;
  }
  // The rename can land on a directory a releaser had just emptied, which is a free
  // slot taken fairly. Read back that the claim inside is ours all the same.
  try {
    return fs.readdirSync(path.join(slotsDir(), String(slot))).includes(id);
  } catch {
    return false;
  }
}

function removeTicket(id: string): void {
  for (const c of readClaims()) if (c.id === id) breakClaim(c);
  try {
    fs.unlinkSync(ticketPath(id));
  } catch {
    /* already gone */
  }
}

function sweepTmp(): void {
  const now = Date.now();
  for (const dir of [ticketsDir(), slotsDir()]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.startsWith('.tmp-')) continue;
      const p = path.join(dir, n);
      try {
        if (now - fs.statSync(p).mtimeMs > TMP_STALE_MS) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        /* gone */
      }
    }
  }
}

// ── liveness ────────────────────────────────────────────────────────────────

/**
 * Does one process run under this pid? kill(pid, 0) only asks, but its pid is not
 * always one process: 0 is the caller's own process group and -1 every process it
 * may signal, so both "exist" for good. A ticket is another process's file, so a
 * pid that is not a safe integer above 0 is no process, decided before kill() is
 * reached (engineering-security, 2026-11-30, finding E3).
 */
function pidExists(pid: number): boolean {
  if (!(Number.isSafeInteger(pid) && pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let cachedTable: { at: number; table: Map<number, ProcInfo> } | undefined;

/**
 * The process table off Linux, reused for SNAPSHOT_REUSE_MS: on Windows each one
 * is a PowerShell launch, and a waiter polls every few seconds for hours. A failed
 * snapshot is undefined, which every caller reads as "cannot tell", never "dead".
 */
async function sharedTable(): Promise<Map<number, ProcInfo> | undefined> {
  if (cachedTable && Date.now() - cachedTable.at < SNAPSHOT_REUSE_MS) return cachedTable.table;
  const snap = await snapshot();
  if (!snap.ok) return undefined;
  cachedTable = { at: Date.now(), table: snap.table };
  return snap.table;
}

/** This process's start time, read from the same source a liveness check compares it with. */
export async function ownStart(pid = process.pid): Promise<number | null> {
  if (PLATFORM === 'linux') return readProc(pid)?.start ?? null;
  if (PLATFORM === 'other') return null;
  cachedTable = undefined; // a fresh table, so a just-started process is in it
  return (await sharedTable())?.get(pid)?.start ?? null;
}

/**
 * Is the process that wrote this ticket still the one running under its pid?
 * Cheap kill(pid, 0) first; the start time is compared only when the pid exists.
 */
export async function ticketAlive(t: Pick<Ticket, 'pid' | 'start'>): Promise<boolean> {
  if (!pidExists(t.pid)) return false;
  // pid 1 always exists (init answers EPERM), so with no start time to compare it would read
  // alive for good. A real pid-1 holder (a container's first process) writes its start time.
  if (t.start === null || t.start === undefined) return t.pid !== 1;
  if (PLATFORM === 'linux') {
    const info = readProc(t.pid);
    return info === undefined || info.start === t.start; // unreadable is "cannot tell"
  }
  if (PLATFORM === 'other') return true;
  const table = await sharedTable();
  if (!table) return true;
  const info = table.get(t.pid);
  // Absent from a table up to 30 s old while kill(pid, 0) still finds it: a
  // process newer than the table. Its start cannot be compared yet; it is alive.
  return info === undefined || info.start === t.start;
}

/** A ticket is live while its taker or the command it started is. */
async function holderAlive(t: Ticket): Promise<boolean> {
  if (await ticketAlive(t)) return true;
  return t.childPid !== undefined && (await ticketAlive({ pid: t.childPid, start: t.childStart ?? null }));
}

interface View {
  /** Live tickets in queue order. */
  tickets: Ticket[];
  /** Live claims, each with its holder's ticket. */
  holders: { slot: number; ticket: Ticket }[];
  /** Slot indexes junk still sits on (scanSlots): no holder, but not free to claim either. */
  junkSlots: number[];
}

/**
 * Read the slot, dropping dead tickets and breaking their claims when `prune`.
 * Status readers pass prune:false and only filter, so `--slot-status` and
 * browser_status stay read-only.
 */
async function view(prune: boolean): Promise<View> {
  if (prune) sweepTmp();
  const live: Ticket[] = [];
  const junk: string[] = [];
  for (const t of readTickets(junk)) {
    if (await holderAlive(t)) live.push(t);
    else if (prune) removeTicket(t.id);
  }
  if (prune) for (const n of junk) dropJunk(path.join(ticketsDir(), n));
  if (prune) sweepStraySlots(slotsDir());
  const junkSlots: number[] = [];
  for (const e of scanSlots(slotsDir())) if (e.junk && !(prune && breakJunkSlot(slotsDir(), e))) junkSlots.push(e.slot);
  const byId = new Map(live.map((t) => [t.id, t]));
  const holders: View['holders'] = [];
  for (const c of readClaims()) {
    let t = byId.get(c.id);
    if (!t) {
      // Not in the ticket list read a moment ago: it may have been enqueued and
      // claimed since. Read it directly before calling the claim stale.
      const fresh = readTicket(c.id);
      if (fresh && (await holderAlive(fresh))) {
        t = fresh;
        live.push(fresh);
        byId.set(fresh.id, fresh);
      }
    }
    if (t) holders.push({ slot: c.slot, ticket: t });
    else if (prune) breakClaim(c);
  }
  live.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { tickets: live, holders, junkSlots };
}

// ── describing who is where ─────────────────────────────────────────────────

const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))}m`;

/** Session (Claude Code's id, shortened) when there is one, else the cwd. */
export function whoOf(t: Ticket): string {
  return t.session ? `session ${t.session.slice(0, 8)} (${t.cwd})` : t.cwd;
}

export function isOverdue(t: Ticket, now = Date.now()): boolean {
  return !!t.acquiredAt && now - Date.parse(t.acquiredAt) > t.maxHoldMs;
}

/** "<who> running <command> for 12m", plus the overdue flag past the holder's max hold. */
export function describeHolder(t: Ticket, now = Date.now()): string {
  const held = t.acquiredAt ? now - Date.parse(t.acquiredAt) : 0;
  const late = isOverdue(t, now) ? ` (OVERDUE: past its ${minutes(t.maxHoldMs)} max hold; not killed)` : '';
  return `${whoOf(t)} running ${t.command} for ${minutes(held)}${late}`;
}

// ── acquiring ───────────────────────────────────────────────────────────────

export interface AcquireOptions {
  command: string;
  via: SlotVia;
  cwd?: string;
  maxWaitMs?: number;
  maxHoldMs?: number;
  /** A detached run's log, shown in the status. */
  log?: string;
  /** Use this id (a detached launcher picks it, so it can find the runner's ticket). */
  id?: string;
  signal?: AbortSignal;
  /** Called once when the wait starts, then every progressMs, with a ready-made line. */
  onProgress?: (line: string, position: number) => void;
}

export interface SlotHandle {
  ticket: Ticket;
  waitedMs: number;
  /** Idempotent. Also runs on this process's exit. */
  release(): void;
  /** Record the command's pid in the ticket, so the slot outlives a killed wrapper while it runs. */
  attachChild(pid: number): Promise<void>;
}

export class SlotError extends Error {
  override name = 'SlotError';
  constructor(
    message: string,
    readonly kind: 'timeout' | 'aborted',
  ) {
    super(message);
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/** The line a waiter prints: "waiting: position k behind <who> running <cmd> for Nm". */
function waitingLine(position: number, ahead: Ticket | undefined, now: number): string {
  if (!ahead) return `waiting: position ${position}, the slot is being handed over`;
  return ahead.acquiredAt
    ? `waiting: position ${position} behind ${describeHolder(ahead, now)}`
    : `waiting: position ${position} behind ${whoOf(ahead)} (queued) running ${ahead.command}`;
}

/** Who holds the slot, for the timeout error and the status. */
function holdersText(v: View, now: number): string {
  return v.holders.length
    ? v.holders.map((h) => describeHolder(h.ticket, now)).join('; ')
    : 'nobody (the queue ahead was still moving)';
}

/**
 * Queue for the slot and hold it. Resolves once this caller holds a claim; the
 * handle releases it. Rejects with SlotError on max wait (naming the holder) or
 * abort, having left the queue either way.
 */
export async function acquireSlot(opts: AcquireOptions): Promise<SlotHandle> {
  // A chosen id (--ticket-id) that readTicket() would not read back could never see its own ticket.
  if (opts.id !== undefined && !validId(opts.id)) throw new Error('e2e slot: a ticket id is letters, digits, _ and - only');
  ensureDirs();
  const started = Date.now();
  const id = opts.id ?? newTicketId(started);
  const maxWaitMs = opts.maxWaitMs ?? defaultMaxWaitMs();
  const ticket: Ticket = {
    id,
    pid: process.pid,
    start: await ownStart(),
    ...(process.env.CLAUDE_CODE_SESSION_ID ? { session: clamp(process.env.CLAUDE_CODE_SESSION_ID) } : {}),
    cwd: clamp(opts.cwd ?? process.cwd()),
    command: clamp(opts.command),
    via: opts.via,
    enqueuedAt: new Date(started).toISOString(),
    maxHoldMs: opts.maxHoldMs ?? defaultMaxHoldMs(),
    ...(opts.log ? { log: opts.log } : {}),
  };
  writeAtomic(ticketPath(id), JSON.stringify(ticket, null, 1));

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    removeTicket(id);
  };
  // A crash or process.exit() still releases; SIGKILL is the dead-pid rule's job.
  process.on('exit', release);

  let lastProgress = 0;
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new SlotError('e2e slot: the wait was cancelled; left the queue', 'aborted');
      const v = await view(true);
      if (!fs.existsSync(ticketPath(id))) writeAtomic(ticketPath(id), JSON.stringify(ticket, null, 1));
      const cap = slotCapacity();
      const held = new Set(v.holders.map((h) => h.ticket.id));
      // COUNT, not slot index: a holder admitted while two were open may sit on
      // slot 1 after the gate shuts, and slot 0 being free must not admit another.
      // Only the first `open` free indexes are tried, so two waiters whose views
      // are a poll apart still meet on the same index, where rename() picks one.
      const open = Math.max(0, cap.open - v.holders.length);
      // Junk that could not be removed keeps its index, never a holder's count: the next index is tried.
      const free = openIndexes([...v.holders.map((h) => h.slot), ...v.junkSlots], open);
      const waiters = v.tickets.filter((t) => !held.has(t.id));
      const idx = Math.max(0, waiters.findIndex((t) => t.id === id));
      if (idx < free.length) {
        // FIFO: only the first free.length waiters may try, each on every free slot.
        if (free.some((i) => tryClaim(i, id))) {
          ticket.acquiredAt = new Date().toISOString();
          writeAtomic(ticketPath(id), JSON.stringify(ticket, null, 1));
          const attachChild = async (pid: number) => {
            ticket.childPid = pid;
            ticket.childStart = await ownStart(pid);
            if (!released) writeAtomic(ticketPath(id), JSON.stringify(ticket, null, 1));
          };
          return { ticket, waitedMs: Date.now() - started, release, attachChild };
        }
      }
      const now = Date.now();
      if (now - started >= maxWaitMs) {
        throw new SlotError(
          `e2e slot: gave up after ${minutes(maxWaitMs)} waiting. The slot is held by ${holdersText(v, now)}. ` +
            'Nothing ran. Retry later, or raise --max-wait / E2E_PROOF_MCP_E2E_MAX_WAIT.',
          'timeout',
        );
      }
      if (opts.onProgress && (lastProgress === 0 || now - lastProgress >= progressMs())) {
        lastProgress = now;
        const position = idx - free.length + 1;
        // Named after the holder, the run everyone is waiting on; the waiter just
        // ahead only while the slot is changing hands.
        const ahead = v.holders[0]?.ticket ?? (idx > 0 ? waiters[idx - 1] : undefined);
        opts.onProgress(waitingLine(Math.max(1, position), ahead, now), Math.max(1, position));
      }
      await sleep(Math.min(pollMs(), Math.max(1, maxWaitMs - (now - started))), opts.signal);
    }
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * Is this process inside a command that already holds the slot? True when the
 * HELD_ENV marker names a ticket that is still live and still holds a claim.
 * A nested wrapper (a suite whose npm script calls the wrapper again) must then
 * run at once, or it would queue behind its own parent forever.
 */
export async function heldByAncestor(env: NodeJS.ProcessEnv = process.env): Promise<Ticket | undefined> {
  const id = env[HELD_ENV] !== undefined ? env[HELD_ENV] : env['PLAYWRIGHT_MCP_E2E_SLOT_HELD'];
  if (!id || !validId(id)) return undefined;
  const t = readTicket(id);
  if (!t || !(await holderAlive(t))) return undefined;
  return readClaims().some((c) => c.id === id) ? t : undefined;
}

/** Where the queue stands for one ticket (a detached launcher reports it). */
export async function positionOf(id: string): Promise<{ holding: boolean; position: number } | undefined> {
  const v = await view(false);
  if (v.holders.some((h) => h.ticket.id === id)) return { holding: true, position: 0 };
  const held = new Set(v.holders.map((h) => h.ticket.id));
  const waiters = v.tickets.filter((t) => !held.has(t.id));
  const idx = waiters.findIndex((t) => t.id === id);
  if (idx < 0) return undefined;
  const free = Math.max(0, slotCapacity().open - v.holders.length);
  return { holding: false, position: Math.max(1, idx - free + 1) };
}

/**
 * Does any claim sit in the suite lane? A readdir or two, no liveness check: the
 * render lane (src/render-lane.ts) asks on every browser call, and a dead holder
 * is cleared by suiteSweep(), which it runs only when its own lane looks full.
 */
export const suiteHeldFast = () => readClaims().length > 0;

/** Drop the suite lane's dead tickets and stale claims. */
export async function suiteSweep(): Promise<void> {
  await view(true);
}

/** Is a ticket file there yet (a detached launcher waits for its runner's)? */
export const ticketExists = (id: string) => fs.existsSync(ticketPath(id));

// ── status ──────────────────────────────────────────────────────────────────

export interface SlotRow {
  id: string;
  pid: number;
  session?: string;
  cwd: string;
  command: string;
  via: SlotVia | 'unknown';
  log?: string;
  enqueuedAt: string;
}

export interface SlotStatus {
  dir: string;
  /** Configured holders (E2E_PROOF_MCP_E2E_SLOTS). */
  slots: number;
  /** How many may hold right now: `slots`, or 1 while the load gate keeps a 2nd slot shut. */
  slotsOpen: number;
  /** Why slotsOpen is under slots, in words; absent when it is not. */
  slotsNote?: string;
  workersCap: number;
  /** The CPU cap a holder's containers are given (CONTAINER_CPUS_ENV). */
  containerCpus: number;
  holders: (SlotRow & { slot: number; acquiredAt?: string; heldSec: number; maxHoldSec: number; overdue: boolean })[];
  waiting: (SlotRow & { position: number; waitingSec: number })[];
}

const row = (t: Ticket): SlotRow => ({
  id: t.id,
  pid: t.pid,
  ...(t.session ? { session: t.session } : {}),
  cwd: t.cwd,
  command: t.command,
  via: t.via,
  ...(t.log ? { log: t.log } : {}),
  enqueuedAt: t.enqueuedAt,
});

/** The slot as it stands. Read-only: dead tickets are left out, not removed. */
export async function slotStatus(now = Date.now()): Promise<SlotStatus> {
  const v = await view(false);
  const held = new Set(v.holders.map((h) => h.ticket.id));
  const cap = slotCapacity();
  return {
    dir: slotDir(),
    slots: cap.configured,
    slotsOpen: cap.open,
    ...(cap.note ? { slotsNote: cap.note } : {}),
    workersCap: workersCap(),
    containerCpus: CONTAINER_CPUS,
    holders: v.holders.map(({ slot, ticket: t }) => ({
      ...row(t),
      slot,
      ...(t.acquiredAt ? { acquiredAt: t.acquiredAt } : {}),
      heldSec: secsSince(t.acquiredAt, now) ?? 0,
      maxHoldSec: Math.round(t.maxHoldMs / 1000),
      overdue: isOverdue(t, now),
    })),
    waiting: v.tickets
      .filter((t) => !held.has(t.id))
      .map((t, i) => ({ ...row(t), position: i + 1, waitingSec: secsSince(t.enqueuedAt, now) ?? 0 })),
  };
}

/** The status as text, for `--slot-status` and the tail of `--browsers`. */
export function formatSlotStatus(s: SlotStatus): string {
  const who = (r: SlotRow) => (r.session ? `session ${r.session.slice(0, 8)} (${r.cwd})` : r.cwd);
  const slots = s.slots > 1 ? `${s.slotsOpen} of ${s.slots} slots open` : `${s.slots} slot${s.slots === 1 ? '' : 's'}`;
  const lines = [`E2E slot (${slots}, workers cap ${s.workersCap}; ${s.dir}):`];
  if (s.slotsNote) lines.push(`  ${s.slotsNote}`);
  if (!s.holders.length) lines.push('  free');
  for (const h of s.holders) {
    lines.push(
      `  HOLDER  ${who(h)} running ${h.command} for ${minutes(h.heldSec * 1000)}` +
        `${h.overdue ? ` OVERDUE (max hold ${minutes(h.maxHoldSec * 1000)}; not killed)` : ''} [pid ${h.pid}, ${h.via}]` +
        (h.log ? `\n          log ${h.log}` : ''),
    );
  }
  for (const w of s.waiting) {
    lines.push(
      `  WAIT ${w.position}  ${who(w)} running ${w.command}, waiting ${minutes(w.waitingSec * 1000)} [pid ${w.pid}, ${w.via}]` +
        (w.log ? `\n          log ${w.log}` : ''),
    );
  }
  return lines.join('\n') + '\n';
}

// ── workers ─────────────────────────────────────────────────────────────────

/** Basename without the extension a shim or script carries (playwright.cmd, cli.js). */
const bare = (tok: string) => path.basename(tok).replace(/\.(cmd|bat|exe|ps1|js|mjs|cjs)$/i, '').toLowerCase();

/** The index of `test` in a `… playwright test …` argv, or -1. */
export function playwrightTestIndex(argv: string[]): number {
  for (let i = 0; i < argv.length - 1; i++) if (bare(argv[i]) === 'playwright' && argv[i + 1] === 'test') return i + 1;
  return -1;
}

/** Playwright's own resolution (resolveWorkers in playwright/lib/common): "50%" is floor(cores × 0.5), at least 1. */
export function resolveWorkers(raw: string, cpus = cpuCount()): number | undefined {
  if (raw.endsWith('%')) {
    const pct = parseInt(raw, 10);
    return Number.isFinite(pct) ? Math.max(1, Math.floor(cpus * (pct / 100))) : undefined;
  }
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

/**
 * Cap a `playwright test` command's workers. The cap is an upper limit only
 * (cpu-dev, 2026-11-25): an explicit --workers/-j at or under it is kept as
 * written (`--workers=1` stays 1), one above it, percent forms resolved against
 * the core count first, is lowered to it.
 *
 * With no explicit value nothing is added. `--workers` on the command line beats
 * the config's `workers` (takeFirst(cli, config, "50%") in Playwright's config
 * loader), so appending the cap would RAISE a config that asks for fewer, as the
 * suite template's serial `workers: 1` does. A config that sets none gets
 * Playwright's 50%, which is the default cap; a generated config reads the cap
 * from E2E_PROOF_MCP_E2E_WORKERS.
 */
export function capWorkers(
  argv: string[],
  cap = workersCap(),
  cpus = cpuCount(),
): { argv: string[]; note: string } {
  const at = playwrightTestIndex(argv);
  if (at < 0) return { argv, note: `workers: not a \`playwright test\` command, left alone (cap ${cap} exported as ${WORKERS_ENV})` };
  const out = argv.slice();
  const seen: string[] = [];
  const lowered: string[] = [];
  for (let i = at + 1; i < out.length; i++) {
    const tok = out[i];
    let value: string | undefined;
    let set: (v: string) => void = () => {};
    let m: RegExpExecArray | null;
    if ((m = /^--workers=(.*)$/.exec(tok))) {
      value = m[1];
      set = (v) => (out[i] = `--workers=${v}`);
    } else if (tok === '--workers' || tok === '-j') {
      if (i + 1 >= out.length) continue;
      value = out[i + 1];
      const j = i + 1;
      set = (v) => (out[j] = v);
      i++;
    } else if ((m = /^-j=?(.+)$/.exec(tok))) {
      value = m[1];
      set = (v) => (out[i] = `-j${v}`);
    } else continue;
    const n = resolveWorkers(value);
    if (n === undefined) continue;
    seen.push(value);
    if (n > cap) {
      set(String(cap));
      lowered.push(`${value}${value.endsWith('%') ? ` (= ${n})` : ''}`);
    }
  }
  if (lowered.length) return { argv: out, note: `workers: lowered ${lowered.join(', ')} to the cap ${cap} (${WORKERS_ENV})` };
  if (seen.length) return { argv: out, note: `workers: --workers=${seen[seen.length - 1]} kept (cap ${cap})` };
  return {
    argv: out,
    note: `workers: none given, so the config's own value applies, or Playwright's 50% (${Math.max(1, Math.floor(cpus / 2))}) when it sets none; cap ${cap} not forced over a config`,
  };
}

// ── the wrapper pointer ─────────────────────────────────────────────────────

/**
 * Record where this install's wrapper is, so a generated project's
 * tests/e2e-slot.mjs finds it with no env var and no PATH entry: the installer
 * registers `node <dir>/dist/index.js` and puts nothing on PATH, and a clone run
 * in place lives wherever the clone is. Written at server start; best-effort.
 */
export function writeWrapperPointer(bin: string): void {
  try {
    fs.mkdirSync(slotDir(), { recursive: true, mode: 0o700 });
    writeAtomic(path.join(slotDir(), 'wrapper.json'), JSON.stringify({ node: process.execPath, bin }, null, 1));
  } catch {
    /* a read-only home must not stop the server */
  }
}

/** Delete detached logs older than LOG_KEEP_MS. */
export function pruneLogs(now = Date.now()): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(logsDir());
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(logsDir(), n);
    try {
      if (now - fs.statSync(p).mtimeMs > LOG_KEEP_MS) fs.rmSync(p, { force: true });
    } catch {
      /* gone */
    }
  }
}
