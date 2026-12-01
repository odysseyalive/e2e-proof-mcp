/**
 * render-lane.ts — the RENDER lane of the machine-wide scheduler: every browser_*
 * call and every web_fetch page render, from every e2e-proof-mcp (and playwright-mcp) server on the
 * machine, takes one of a few render slots. The SUITE lane is src/e2e-slot.ts;
 * both share its state directory, its liveness rules and its status output.
 *
 * Why (2026-11-25): after the e2e slot was designed, Francis: "maybe the
 * playwright-mcp should queue up all these type of calls, especially if there is
 * a lot of activity to it from different sessions". ~10 servers, one per Claude
 * session, each with its own browsers, render at once with nothing between them;
 * src/queue.ts orders calls only inside one server.
 *
 * Rules, as agreed with cpu-dev:
 *   - Concurrency is half the cores while the suite lane is free, and 1 while a
 *     suite holds it. A render never waits for a suite, only for a render slot:
 *     short page checks keep flowing through a 4 h regression, and a subagent
 *     driving the browser inside the work order whose suite holds the slot cannot
 *     deadlock against it.
 *   - Taken per call, not per lease, and released as soon as the page work ends.
 *     web_fetch holds it only while a page renders, never through a bot-wall wait.
 *   - Round-robin across sessions (Claude Code's session id, else the server pid),
 *     FIFO within one, so a busy session cannot starve the others. "Whose turn"
 *     is the waiting session served longest ago, read from render/served/<key>.
 *   - A wait is bounded (10 min by default). Past it the call goes ahead anyway
 *     and says so: a user's page check is never failed by this lane.
 *   - Cheap when uncontended: no waiters and a free slot is a couple of readdirs,
 *     one rename and one appended log line, no ticket file, no process table.
 *     Liveness checks and the stale sweep run only on the slow path, when the
 *     lane looks full.
 *   - Every turn is logged, waited or not (2026-11-29): a peer had to grep agent
 *     transcripts for "[render slot: waited" to measure lane waits. The log holds
 *     shortened session ids and tool names only, never a URL or page content, and
 *     a log that cannot be written costs the render nothing.
 *
 * Layout under <slot dir>/render/:
 *   slots/<i>/<id>        a claim; the file holds the holder's JSON (session,
 *                         pid, start, tool, since), so the fast path writes nothing
 *                         else but its log line
 *   tickets/<id>.json     a waiter (slow path only); id sorts by enqueue time
 *   served/<session key>  when that session last got a slot, for the round-robin
 *   log/turns.jsonl       one JSON line per granted turn (ts, session, tool,
 *                         waitedMs, behind, unslotted), appended with O_APPEND;
 *                         past E2E_PROOF_MCP_RENDER_LOG_MAX_BYTES (1 MiB) renamed to
 *   log/turns.1.jsonl     the one previous generation. Directory 0700, files 0600.
 *                         Outside slots/, tickets/ and served/ on purpose: nothing
 *                         sweeps it, and no reader of those (here or in an older
 *                         playwright-mcp sharing this directory) sees it.
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  breakJunkSlot,
  cpuCount,
  dropJunk,
  newTicketId,
  openAppendFile,
  openIndexes,
  readStateFile,
  scanSlots,
  type SlotEntry,
  sweepStraySlots,
  ownStart,
  sleep,
  slotDir,
  suiteHeldFast,
  suiteSweep,
  secsSince,
  shownIso,
  shownSession,
  ticketAlive,
  writeAtomic,
} from './e2e-slot.js';
import { env } from './env.js';
import { queueLabel } from './queue.js';

const DEFAULT_MAX_WAIT_MS = 10 * 60_000;
const DEFAULT_POLL_MS = 100;
/** A liveness answer is reused this long on the slow path. */
const ALIVE_CACHE_MS = 2_000;
/** The suite lane's own sweep, from a render waiter, at most this often. */
const SUITE_SWEEP_EVERY_MS = 5_000;
/** A served/ entry older than this is no longer anyone's recent turn. */
const SERVED_KEEP_MS = 3_600_000;
/** Waits shorter than this are not mentioned in a result. */
const NOTE_AFTER_MS = 1_000;
/** The turn log's size cap; one line is ~150 bytes, so ~7000 turns a generation. */
const DEFAULT_LOG_MAX_BYTES = 1024 * 1024;
/** At most this many "behind" sessions per log line, so a line stays one small write. */
const LOG_BEHIND_MAX = 16;

function envPositive(name: string, fallback: number): number {
  const raw = Number(env(name));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

/** Render slots while no suite runs. E2E_PROOF_MCP_RENDER_SLOTS, default half the cores. */
export const renderSlots = () => envPositive('RENDER_SLOTS', Math.max(1, Math.floor(cpuCount() / 2)));
/** Render slots while a suite holds the suite lane. E2E_PROOF_MCP_RENDER_SLOTS_DURING_SUITE, default 1. */
export const renderSlotsDuringSuite = () => envPositive('RENDER_SLOTS_DURING_SUITE', 1);
/** E2E_PROOF_MCP_RENDER_MAX_WAIT_MS: past it a render goes ahead without a slot. */
export const renderMaxWaitMs = () => envPositive('RENDER_MAX_WAIT_MS', DEFAULT_MAX_WAIT_MS);
const pollMs = () => envPositive('RENDER_POLL_MS', DEFAULT_POLL_MS);

/** The round-robin key: the client session, else this server. */
export function sessionKey(): string {
  return process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_SESSION_ID || `pid-${process.pid}`;
}
const fileKey = (key: string) => key.replace(/[^\w.-]/g, '_').slice(0, 80);

const laneDir = () => path.join(slotDir(), 'render');
const slotsDir = () => path.join(laneDir(), 'slots');
const ticketsDir = () => path.join(laneDir(), 'tickets');
const servedDir = () => path.join(laneDir(), 'served');
const logDir = () => path.join(laneDir(), 'log');
const logFile = () => path.join(logDir(), 'turns.jsonl');
const rotatedLogFile = () => path.join(logDir(), 'turns.1.jsonl');

/** E2E_PROOF_MCP_RENDER_LOG_MAX_BYTES: past it the turn log is rotated; at most two generations are kept. */
export const renderLogMaxBytes = () => envPositive('RENDER_LOG_MAX_BYTES', DEFAULT_LOG_MAX_BYTES);

/** One line of the turn log. Session ids are short() values; no URL, no page content. */
export interface RenderLogRecord {
  ts: string;
  session: string;
  tool: string;
  waitedMs: number;
  behind: string[];
  unslotted: boolean;
}

export interface RenderHolder {
  id: string;
  session: string;
  pid: number;
  start: number | null;
  tool: string;
  since: string;
}
type RenderWaiter = Omit<RenderHolder, 'since'> & { enqueuedAt: string };

let startPromise: Promise<number | null> | undefined;
const myStart = () => (startPromise ??= ownStart());

/** This lane's limit right now: fewer while a suite runs. */
export function renderLimit(): number {
  return suiteHeldFast() ? renderSlotsDuringSuite() : renderSlots();
}

type ClaimRead = { slot: number; holder?: RenderHolder; id?: string; junk?: SlotEntry['junk'] };

/**
 * The claims on disk. `junk` marks a slots/<n> that holds no claim (scanSlots: not a
 * directory, not listable, or its entry not a regular file), and one whose file reads but
 * is not a holder (not JSON, or not an object): tryClaim() renames a whole file into place,
 * so it never will be. sweep() breaks junk as it breaks a dead holder's claim, and
 * freeSlots() never counts it. A claim file read as 'gone' was released between the reads.
 */
function readClaims(): ClaimRead[] {
  return scanSlots(slotsDir()).map((e): ClaimRead => {
    if (e.junk || e.id === undefined) return e;
    const r = readStateFile(path.join(slotsDir(), String(e.slot), e.id));
    if (r === 'gone') return { slot: e.slot, id: e.id };
    if (r === 'junk') return { slot: e.slot, id: e.id, junk: 'entry' };
    let holder: RenderHolder | undefined;
    try {
      holder = JSON.parse(r.text) as RenderHolder;
    } catch {
      holder = undefined;
    }
    return holder !== null && typeof holder === 'object' ? { slot: e.slot, holder, id: e.id } : { slot: e.slot, id: e.id, junk: 'entry' };
  });
}

/**
 * The tickets/ entries, any kind. Only a regular file can be a waiter (readWaiters); any entry at
 * all sends a call down the slow path, whose sweep removes the ones that are not.
 */
function waiterEntries(): fs.Dirent[] {
  try {
    return fs.readdirSync(ticketsDir(), { withFileTypes: true }).filter((d) => d.name.endsWith('.json') && !d.name.startsWith('.'));
  } catch {
    return [];
  }
}

/**
 * The waiters in name order. A file that reads but is not a ticket (not JSON, an id
 * that is not its own name, no integer pid) is no waiter, and its name goes into
 * `junk` when the caller wants it, as does a directory, symlink, FIFO or unreadable file:
 * sweep() removes it as it removes a dead one, or it would keep the fast path shut for
 * good. Status passes no `junk` and stays read-only.
 */
function readWaiters(junk?: string[]): RenderWaiter[] {
  const out: RenderWaiter[] = [];
  for (const d of waiterEntries().sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const n = d.name;
    const r = d.isFile() ? readStateFile(path.join(ticketsDir(), n)) : 'junk';
    if (r === 'gone') continue; // left the queue between the reads
    if (r === 'junk') {
      junk?.push(n); // a directory, symlink, FIFO, or a file this process cannot read
      continue;
    }
    let w: RenderWaiter | undefined;
    try {
      w = JSON.parse(r.text) as RenderWaiter;
    } catch {
      w = undefined;
    }
    // As e2e-slot's readTicket: the id inside must be the file's own, since sweep() removes the
    // ticket by it, and an id another process wrote ("../../x") would name a file outside tickets/.
    if (w && w.id === n.slice(0, -'.json'.length) && Number.isInteger(w.pid)) out.push(w);
    else junk?.push(n);
  }
  return out;
}

/** The claim protocol of src/e2e-slot.ts: a populated directory renamed into place; one winner. */
function tryClaim(slot: number, holder: RenderHolder): boolean {
  const tmp = path.join(slotsDir(), `.tmp-${holder.id}`);
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    fs.writeFileSync(path.join(tmp, holder.id), JSON.stringify(holder));
    fs.renameSync(tmp, path.join(slotsDir(), String(slot)));
    return true;
  } catch {
    fs.rmSync(tmp, { recursive: true, force: true });
    return false;
  }
}

/** Unlink exactly this id's claim, then rmdir, which fails if a successor already moved in. */
function breakClaim(slot: number, id: string): void {
  const dir = path.join(slotsDir(), String(slot));
  try {
    fs.unlinkSync(path.join(dir, id));
  } catch {
    /* gone */
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    /* a successor's claim, or gone */
  }
}

/**
 * Free indices for the holders still under the limit. Junk is never counted as a holder; an index
 * junk still sits on is skipped, and the next one offered (openIndexes).
 */
function freeSlots(claims: { slot: number; junk?: unknown }[], limit: number): number[] {
  const held = claims.filter((c) => !c.junk).length;
  return held >= limit ? [] : openIndexes(claims.map((c) => c.slot), limit - held);
}

const aliveCache = new Map<string, { at: number; alive: boolean }>();
async function alive(p: { id: string; pid: number; start: number | null }): Promise<boolean> {
  const hit = aliveCache.get(p.id);
  if (hit && Date.now() - hit.at < ALIVE_CACHE_MS) return hit.alive;
  const a = await ticketAlive(p);
  aliveCache.set(p.id, { at: Date.now(), alive: a });
  if (aliveCache.size > 500) aliveCache.clear();
  return a;
}

let lastSuiteSweep = 0;

/** The slow path's sweep: dead holders' claims broken, dead waiters dropped, old served/ entries pruned. */
async function sweep(): Promise<void> {
  sweepStraySlots(slotsDir());
  for (const c of readClaims()) {
    // By the name readdir gave (c.id), as a dead holder's claim is broken.
    if (c.junk) breakJunkSlot(slotsDir(), c);
    if (!c.holder || c.id === undefined) continue;
    if (!(await alive(c.holder))) breakClaim(c.slot, c.id);
  }
  const junk: string[] = [];
  for (const w of readWaiters(junk)) {
    if (!(await alive(w))) fs.rmSync(path.join(ticketsDir(), `${w.id}.json`), { force: true });
  }
  // By the name readdir gave, never by anything read from inside: a ticket writeAtomic() wrote is
  // whole, so one that does not parse never will.
  for (const n of junk) dropJunk(path.join(ticketsDir(), n));
  // A dead suite holder would pin this lane at its during-suite limit until the
  // suite lane's own participants noticed; a render waiter clears it too.
  if (Date.now() - lastSuiteSweep > SUITE_SWEEP_EVERY_MS) {
    lastSuiteSweep = Date.now();
    await suiteSweep();
  }
}

/** A served/ entry that is not a regular file (a FIFO would block the read) is never served: 0. */
function lastServed(key: string): number {
  const r = readStateFile(path.join(servedDir(), fileKey(key)));
  return typeof r === 'object' ? Number(r.text) || 0 : 0;
}

function markServed(key: string): void {
  try {
    fs.mkdirSync(servedDir(), { recursive: true, mode: 0o700 });
    writeAtomic(path.join(servedDir(), fileKey(key)), String(Date.now()));
    for (const n of fs.readdirSync(servedDir())) {
      const p = path.join(servedDir(), n);
      if (!n.startsWith('.') && Date.now() - fs.statSync(p).mtimeMs > SERVED_KEEP_MS) fs.rmSync(p, { force: true });
    }
  } catch {
    /* fairness bookkeeping only */
  }
}

/**
 * The waiters in the order they get slots: sessions served longest ago first
 * (never served = first, ties to the earliest ticket), dealt round-robin, one
 * ticket per session per round, FIFO within a session.
 */
export function roundRobin<T extends { id: string; session: string }>(waiters: T[], served: (key: string) => number): T[] {
  const bySession = new Map<string, T[]>();
  for (const w of [...waiters].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const list = bySession.get(w.session) ?? [];
    list.push(w);
    bySession.set(w.session, list);
  }
  const order = [...bySession.keys()].sort((a, b) => served(a) - served(b) || (bySession.get(a)![0].id < bySession.get(b)![0].id ? -1 : 1));
  const out: T[] = [];
  for (let round = 0; out.length < waiters.length; round++) {
    for (const k of order) {
      const t = bySession.get(k)![round];
      if (t) out.push(t);
    }
  }
  return out;
}

export interface RenderOptions {
  /** Abort while waiting leaves the queue (the call is rejected). */
  signal?: AbortSignal;
  /**
   * The request's progress channel. A wait sends a heartbeat on it: Claude Code
   * aborts a call with no response or progress for 30 s (src/index.ts,
   * callContext), and with one render slot during a suite a wait can be longer.
   */
  progress?: (message: string) => void;
}

/** Under the client's 30 s idle cut, as startHeartbeat's (src/tools/session.ts). */
const HEARTBEAT_EVERY_MS = 8_000;

export interface RenderTurn {
  waitedMs: number;
  /** Sessions that held render slots while this call waited, shortened. */
  behind: string[];
  /** The bounded wait ran out and the call went ahead without a slot. */
  unslotted: boolean;
  /** The lane could not be used at all (its files could not be written); the call went ahead. */
  unavailable?: string;
  release(): void;
}

/**
 * A session key as a waiter, a note, the heartbeat, the status text and the log show it. A key
 * can come from another server's claim (behind, status), so it is shownSession()'d first: any
 * type, any text. Only a real `pid-<n>` key shows as a server; anything else is eight characters.
 */
const short = (key: unknown) => {
  const k = shownSession(key);
  return /^pid-\d{1,10}$/.test(k) ? `server ${k.slice(4)}` : `session ${k.slice(0, 8)}`;
};

// ── turn log ────────────────────────────────────────────────────────────────

/**
 * A proxied browser_* tool name is the client's choice, unchecked, so only a short
 * name-shaped one is written; anything else (prose, a URL passed by mistake) is 'unknown'.
 */
const logTool = (tool: string) => (/^[\w.-]{1,64}$/.test(tool) ? tool : 'unknown');

/** The turn log, opened only as a regular file (openAppendFile): a planted FIFO or symlink is refused, never waited on or followed. */
function openLog(file: string): number {
  try {
    return openAppendFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(file), 0o700); // not left to the umask
    return openAppendFile(file);
  }
}

/**
 * Append one turn. One write(2) of one line under O_APPEND, so servers appending
 * at once never interleave inside a line. Past the cap the file is renamed to the
 * previous generation. Never throws: the log is for measuring the lane, and a
 * state directory that cannot be written means no log line, not no page.
 */
function logTurn(key: string, tool: string, waitedMs: number, behind: Iterable<string>, unslotted: boolean): void {
  try {
    const rec: RenderLogRecord = {
      ts: new Date().toISOString(),
      session: short(key),
      tool: logTool(tool),
      waitedMs: Math.max(0, Math.round(waitedMs)),
      behind: [...behind].slice(0, LOG_BEHIND_MAX).map(short),
      unslotted,
    };
    const line = `${JSON.stringify(rec)}\n`;
    const file = logFile();
    const fd = openLog(file);
    let size: number;
    let ino: number;
    try {
      const st = fs.fstatSync(fd);
      if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, line);
      size = st.size + Buffer.byteLength(line);
      ino = st.ino;
    } finally {
      fs.closeSync(fd);
    }
    if (size > renderLogMaxBytes()) rotateLog(file, ino);
  } catch {
    /* measurement only */
  }
}

/**
 * Many servers may cross the cap at the same moment. Each renames only the file
 * it just wrote to, and only while that file is still over the cap, so a loser
 * of the race finds a fresh file (or none) and leaves it alone: a lost race costs
 * nothing, and the worst a narrower race can cost is one generation of history.
 */
function rotateLog(file: string, ino: number): void {
  const st = fs.statSync(file);
  if (st.ino !== ino || st.size <= renderLogMaxBytes()) return;
  fs.renameSync(file, rotatedLogFile());
}

function readLog(): RenderLogRecord[] {
  const out: RenderLogRecord[] = [];
  for (const file of [rotatedLogFile(), logFile()]) {
    // A regular file only (readStateFile): a FIFO here would block status, a symlink would read another file.
    const r = readStateFile(file);
    if (typeof r !== 'object') continue;
    const text = r.text;
    for (const l of text.split('\n')) {
      if (!l) continue;
      try {
        const r = JSON.parse(l) as RenderLogRecord;
        if (typeof r.waitedMs === 'number' && Number.isFinite(r.waitedMs) && !Number.isNaN(Date.parse(r.ts))) out.push(r);
      } catch {
        /* a torn or foreign line */
      }
    }
  }
  return out;
}

/**
 * Take a render slot for one call. Never rejects except on abort: past the max
 * wait it resolves unslotted. The handle's release is idempotent and also runs
 * on process exit; a SIGKILLed holder is freed by the next waiter's sweep.
 */
export async function takeRender(tool: string, opts: RenderOptions = {}): Promise<RenderTurn> {
  try {
    return await queueForRender(tool, opts);
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    // A page check is never failed by this lane: a state directory that cannot
    // be written (read-only home, full disk) means no slot, not no page.
    const reason = err instanceof Error ? err.message : String(err);
    logTurn(sessionKey(), tool, 0, [], true); // usually unwritable too; tried, never thrown
    return { waitedMs: 0, behind: [], unslotted: true, unavailable: reason, release: () => {} };
  }
}

/**
 * The releases of every render claim this process holds, run by ONE process
 * 'exit' listener. One listener per held turn tripped Node's
 * MaxListenersExceededWarning past ten turns in flight. The listener is installed
 * with the first held claim and removed with the last, so it never accumulates.
 */
const heldOnExit = new Set<() => void>();
const releaseAllOnExit = () => {
  for (const release of [...heldOnExit]) release();
};
function holdUntilExit(release: () => void): void {
  if (heldOnExit.size === 0) process.on('exit', releaseAllOnExit);
  heldOnExit.add(release);
}
function dropOnExit(release: () => void): void {
  if (!heldOnExit.delete(release)) return;
  if (heldOnExit.size === 0) process.removeListener('exit', releaseAllOnExit);
}

async function queueForRender(tool: string, opts: RenderOptions): Promise<RenderTurn> {
  const started = Date.now();
  const key = sessionKey();
  const holder: RenderHolder = {
    id: newTicketId(started),
    session: key,
    pid: process.pid,
    start: await myStart(),
    // The client's tool name, which browser_status shows other sessions: the queue's slug (queueLabel).
    tool: queueLabel(tool),
    since: '',
  };
  let claimed: number | undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    dropOnExit(release);
    if (claimed !== undefined) breakClaim(claimed, holder.id);
  };
  const granted = (unslotted: boolean, behind: Set<string>): RenderTurn => {
    if (!unslotted) holdUntilExit(release);
    const waitedMs = Date.now() - started;
    logTurn(key, tool, waitedMs, behind, unslotted); // the raw name: logTool's stricter rule decides what is written
    return { waitedMs, behind: [...behind].map(short), unslotted, release };
  };
  const claimAny = (slots: number[]): boolean => {
    holder.since = new Date().toISOString();
    for (const i of slots) {
      if (tryClaim(i, holder)) {
        claimed = i;
        return true;
      }
    }
    return false;
  };

  // Fast path: nobody waiting, no junk, and a slot free under the limit. Junk is never counted,
  // but any entry in tickets/ and any junk claim sends the call down the slow path, whose sweep removes it.
  fs.mkdirSync(slotsDir(), { recursive: true, mode: 0o700 });
  const seen = readClaims();
  if (waiterEntries().length === 0 && !seen.some((c) => c.junk) && claimAny(freeSlots(seen, renderLimit()))) {
    markServed(key);
    return granted(false, new Set());
  }

  // Slow path: queue as a ticket, round-robin by session.
  fs.mkdirSync(ticketsDir(), { recursive: true, mode: 0o700 });
  const ticketFile = path.join(ticketsDir(), `${holder.id}.json`);
  const waiter: RenderWaiter = { id: holder.id, session: key, pid: holder.pid, start: holder.start, tool: holder.tool, enqueuedAt: new Date(started).toISOString() };
  writeAtomic(ticketFile, JSON.stringify(waiter));
  const behind = new Set<string>();
  const maxWait = renderMaxWaitMs();
  const beat = opts.progress
    ? setInterval(
        () =>
          opts.progress!(
            `waiting ${Math.round((Date.now() - started) / 1000)}s for a machine-wide render slot` +
              (behind.size ? ` behind ${[...behind].slice(0, 3).map(short).join(', ')}` : ''),
          ),
        HEARTBEAT_EVERY_MS,
      )
    : undefined;
  beat?.unref();
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new Error('render slot: the call was cancelled while waiting');
      await sweep();
      if (!fs.existsSync(ticketFile)) writeAtomic(ticketFile, JSON.stringify(waiter));
      const claims = readClaims();
      // Another server's claim: its session is cleaned before it is kept, as status cleans it.
      for (const c of claims) if (c.holder && c.holder.session !== key) behind.add(shownSession(c.holder.session));
      const free = freeSlots(claims, renderLimit());
      const order = roundRobin(readWaiters(), lastServed);
      const idx = order.findIndex((w) => w.id === holder.id);
      if (idx >= 0 && idx < free.length && claimAny(free)) {
        markServed(key);
        return granted(false, behind);
      }
      if (Date.now() - started >= maxWait) return granted(true, behind);
      await sleep(pollMs(), opts.signal);
    }
  } finally {
    if (beat) clearInterval(beat);
    fs.rmSync(ticketFile, { force: true });
  }
}

/** One short line for a result that waited, or undefined for one that did not. */
export function renderNote(turn: RenderTurn): string | undefined {
  if (turn.unavailable) return undefined; // logged nowhere useful to the caller; the page ran as before
  const s = Math.round(turn.waitedMs / 1000);
  const who = turn.behind.length ? ` behind ${turn.behind.slice(0, 3).join(', ')}${turn.behind.length > 3 ? ` +${turn.behind.length - 3}` : ''}` : '';
  if (turn.unslotted) return `[render slot: none free after ${s}s${who}; ran anyway]`;
  if (turn.waitedMs < NOTE_AFTER_MS) return undefined;
  return `[render slot: waited ${s}s${who}]`;
}

/** Run fn holding a render slot; the note is set when the wait is worth mentioning. */
export async function withRender<T>(tool: string, fn: () => Promise<T>, opts: RenderOptions = {}): Promise<{ value: T; note?: string }> {
  const turn = await takeRender(tool, opts);
  try {
    return { value: await fn(), note: renderNote(turn) };
  } finally {
    turn.release();
  }
}

// ── status ──────────────────────────────────────────────────────────────────

export interface RenderStatus {
  limit: number;
  limitIdle: number;
  limitDuringSuite: number;
  /** since is null, and heldSec with it, when the claim's since is not an ISO date. */
  holders: { session: string; pid: number; tool: string; since: string | null; heldSec: number | null }[];
  waiting: { session: string; count: number; oldestWaitSec: number; tools: string[] }[];
  /** The turn log (log/turns.jsonl and its previous generation), as numbers: no session, tool or URL. */
  log: RenderLogSummary;
}

export interface RenderLogSummary {
  file: string;
  maxBytes: number;
  /** Turns on record, waited or not. */
  turns: number;
  /** The oldest turn on record, or null when there is none. */
  since: string | null;
  /** Turns that waited NOTE_AFTER_MS or more (the ones a result mentions). */
  waited: number;
  /** Turns whose bounded wait ran out and went ahead without a slot. */
  unslotted: number;
  /** Wait per turn in seconds, over every turn on record. */
  waitSec: { p50: number; p95: number; max: number; total: number };
}

/** Read-only: a missing or unreadable log is zeros; nothing is created or rotated. */
export function renderLogSummary(): RenderLogSummary {
  const recs = readLog();
  const ms = recs.map((r) => Math.max(0, r.waitedMs)).sort((a, b) => a - b);
  const sec = (v: number) => Math.round(v / 100) / 10;
  const pct = (p: number) => (ms.length ? sec(ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)]) : 0);
  const oldest = recs.reduce((m, r) => Math.min(m, Date.parse(r.ts)), Infinity);
  return {
    file: logFile(),
    maxBytes: renderLogMaxBytes(),
    turns: recs.length,
    since: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null,
    waited: ms.filter((v) => v >= NOTE_AFTER_MS).length,
    unslotted: recs.filter((r) => r.unslotted === true).length,
    waitSec: { p50: pct(0.5), p95: pct(0.95), max: ms.length ? sec(ms[ms.length - 1]) : 0, total: sec(ms.reduce((a, b) => a + b, 0)) },
  };
}

/**
 * A claim's or a ticket's tool as status shows it. Those files are written by other servers
 * (any version) in a shared directory, so the name is cleaned again on read, not trusted.
 */
const shownTool = (tool: unknown) => queueLabel(typeof tool === 'string' ? tool : '');

/** The render lane as it stands. Read-only: dead entries are left out, not removed. */
export async function renderStatus(now = Date.now()): Promise<RenderStatus> {
  const holders: RenderStatus['holders'] = [];
  for (const c of readClaims()) {
    if (!c.holder || !(await ticketAlive(c.holder))) continue;
    const since = shownIso(c.holder.since);
    holders.push({
      session: shownSession(c.holder.session),
      pid: Number(c.holder.pid),
      tool: shownTool(c.holder.tool),
      since,
      heldSec: secsSince(since, now),
    });
  }
  const bySession = new Map<string, RenderStatus['waiting'][number]>();
  for (const w of readWaiters()) {
    if (!(await ticketAlive(w))) continue;
    const session = shownSession(w.session);
    const row = bySession.get(session) ?? { session, count: 0, oldestWaitSec: 0, tools: [] };
    row.count += 1;
    row.oldestWaitSec = Math.max(row.oldestWaitSec, secsSince(shownIso(w.enqueuedAt), now) ?? 0);
    const tool = shownTool(w.tool);
    if (row.tools.length < 3 && !row.tools.includes(tool)) row.tools.push(tool);
    bySession.set(session, row);
  }
  return {
    limit: renderLimit(),
    limitIdle: renderSlots(),
    limitDuringSuite: renderSlotsDuringSuite(),
    holders,
    waiting: [...bySession.values()],
    log: renderLogSummary(),
  };
}

export function formatRenderStatus(r: RenderStatus): string {
  const lines = [
    `Render lane (browser_* calls and web_fetch renders; ${r.holders.length}/${r.limit} in use; ` +
      `limit ${r.limitIdle}, ${r.limitDuringSuite} while a suite runs):`,
  ];
  for (const h of r.holders) lines.push(`  RENDER  ${short(h.session)} ${h.tool}${h.heldSec === null ? '' : ` for ${h.heldSec}s`} [pid ${h.pid}]`);
  for (const w of r.waiting)
    lines.push(`  WAIT    ${short(w.session)}: ${w.count} call${w.count === 1 ? '' : 's'} (${w.tools.join(', ')}), oldest ${w.oldestWaitSec}s`);
  if (!r.holders.length && !r.waiting.length) lines.push('  idle');
  const g = r.log;
  lines.push(
    g.turns
      ? `  LOG     ${g.turns} turn${g.turns === 1 ? '' : 's'} since ${g.since}: ${g.waited} waited 1s+, ${g.unslotted} ran without a slot; ` +
          `wait p50 ${g.waitSec.p50}s, p95 ${g.waitSec.p95}s, max ${g.waitSec.max}s, total ${g.waitSec.total}s [${g.file}]`
      : `  LOG     no turns on record [${g.file}]`,
  );
  return lines.join('\n') + '\n';
}
