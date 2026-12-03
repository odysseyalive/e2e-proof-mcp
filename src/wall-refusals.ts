/**
 * wall-refusals.ts — the hosts and kinds of path where a human cleared a bot wall
 * in a real Chrome and this headless browser was STILL refused right after.
 *
 * web_fetch opens a window for the human whenever it meets a wall. When the
 * human's window saves a clearance and the retry with it is walled again, the
 * site refuses this browser on that page whatever the clearance says
 * (solvedStillWalledAdvice), and opening the window again cannot help. Each run
 * is a fresh stdio server, so without a record on disk every later run opened the
 * window again. MEASURED 2026-12-03 on www.reddit.com: `/r/mcp/search.json` walled
 * after a solve on every run, popping a window each time, while the HTML listing
 * `/r/forhire/new/` read fine with the same clearance.
 *
 * Server state, written only by fetchUrl after that outcome. A record is keyed by
 * the URL's hostname and a coarse path shape (refusalKey), never the query or the
 * fragment, and nothing in it ever reaches the model: the advice it triggers is
 * constant text. A file that is missing, unreadable or corrupt is no record.
 */

import fs from 'node:fs';
import path from 'node:path';

import { ownerOnlyDir, ownerOnlyFile, sessionsDir } from './secrets.js';

/**
 * How long a record holds. Seven days: what refuses the browser is the site's own
 * policy for that kind of path, which does not change by the hour, and each window
 * the record saves is the human interrupted for nothing. A week still lets a site
 * that changed its mind be found again without anyone clearing the record by hand,
 * and any read of that key that comes back as content clears it at once.
 */
export const REFUSAL_TTL_MS = 7 * 24 * 3_600_000;

/** At most this many records are kept: the newest win. A bound, not a working limit. */
const MAX_RECORDS = 256;

/**
 * Data formats a site serves from the same pages a person reads as HTML. A bot
 * manager that refuses a headless browser on one `.json` path refuses it on the
 * host's other `.json` paths too (Reddit: `/r/<sub>/new.json`, `/r/<sub>/search.json`),
 * so these group by extension across the whole host.
 */
const DATA_EXT = /\.(json|rss|xml|atom)$/i;

export interface RefusalKey {
  host: string;
  /** `*.json` for a data path; `/<first segment>/`, or `/`, for any other. */
  shape: string;
}

/**
 * The hostname and path shape a refusal is recorded under, from the URL the caller
 * asked for (never the one the page redirected to). Undefined for anything that is
 * not an http(s) URL.
 *
 * A data path (a last segment ending in .json, .rss, .xml or .atom) is `*.<ext>`:
 * those are the API reads a bot manager refuses wholesale. Any other path is its
 * first segment, `/r/` or `/itm/`: short enough that one refused page covers its
 * siblings (eBay refused every /itm/ page, 2026-11-24), never so short that it
 * reaches the host's HTML pages from a refused data path. So a refused
 * `/r/mcp/search.json` (`*.json`) never stops the window for `/r/forhire/new/`
 * (`/r/`), which reads with the clearance and may need it solved again.
 */
export function refusalKey(url: string): RefusalKey | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = u.hostname.toLowerCase();
  if (!host) return undefined;
  const segments = u.pathname.split('/').filter(Boolean);
  const ext = DATA_EXT.exec(segments.at(-1) ?? '')?.[1];
  if (ext) return { host, shape: `*.${ext.toLowerCase()}` };
  const first = segments[0]?.toLowerCase().slice(0, 64);
  return { host, shape: first ? `/${first}/` : '/' };
}

/** Whether a URL is a data path (see DATA_EXT): its HTML page may read where it cannot. */
export function isDataPath(url: string): boolean {
  return refusalKey(url)?.shape.startsWith('*.') ?? false;
}

/**
 * The record file: in the sessions dir, beside the `wall-<host>` clearances it
 * qualifies, owner-only like them, and moved by the same E2E_PROOF_MCP_SESSIONS
 * override the tests set. Not `.json`: sessionFilePath gives every session name a
 * `.json` file, so no session name can resolve to this one, and secretInventory
 * does not read it as a cookie jar.
 */
export function refusalsPath(): string {
  return path.join(sessionsDir(), '.wall-refusals.state');
}

type Records = Map<string, number>;

const recordName = (k: RefusalKey) => `${k.host} ${k.shape}`;

/** Every record on disk, by name, with the time it was written. Anything malformed is skipped. */
function readRecords(): Records {
  const records: Records = new Map();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(refusalsPath(), 'utf8'));
  } catch {
    return records;
  }
  const entries = (raw as { refusals?: unknown } | null)?.refusals;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return records;
  for (const [name, at] of Object.entries(entries)) {
    if (typeof at === 'number' && Number.isFinite(at)) records.set(name, at);
  }
  return records;
}

/** Best effort: a record that cannot be written means the window opens next time, as before. */
function writeRecords(records: Records, now: number): void {
  const live = [...records]
    .filter(([, at]) => now - at < REFUSAL_TTL_MS && at <= now)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_RECORDS);
  const file = refusalsPath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    ownerOnlyDir(path.dirname(file));
    // A fresh file, never one already at that name (a planted symlink is not followed).
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify({ refusals: Object.fromEntries(live) }), { mode: 0o600, flag: 'wx' });
    ownerOnlyFile(tmp);
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Whether a live record says this browser is refused on this URL's host and path
 * shape even with a cleared wall. Read from disk on every call: the record is what
 * a NEW run finds, so nothing in memory may stand in for it. `now` is for tests.
 */
export function isKnownRefusal(url: string, now = Date.now()): boolean {
  const key = refusalKey(url);
  if (!key) return false;
  const at = readRecords().get(recordName(key));
  return at !== undefined && at <= now && now - at < REFUSAL_TTL_MS;
}

/** Record that a solved wall was walled again on this URL's host and path shape. */
export function rememberRefusal(url: string, now = Date.now()): void {
  const key = refusalKey(url);
  if (!key) return;
  const records = readRecords();
  records.set(recordName(key), now);
  writeRecords(records, now);
}

/** A read of this host and path shape came back as content: whatever was recorded no longer holds. */
export function forgetRefusal(url: string, now = Date.now()): void {
  const key = refusalKey(url);
  if (!key) return;
  const records = readRecords();
  if (!records.delete(recordName(key))) return;
  writeRecords(records, now);
}
