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
 * FOLDED into the learned wall store (src/wall-rules.ts, src/wall-ladder.ts; DESIGN
 * botwall-research-20261203 §2 M17, O3). Nothing writes this file any more. A record
 * already on disk is still READ until its TTL runs out, as a learned `policy` for its
 * key, so a refusal remembered before the upgrade does not reopen a window. This file
 * also keeps refusalKey, the host + path shape every learned key uses.
 *
 * A record is keyed by the URL's hostname and a coarse path shape (refusalKey), never
 * the query or the fragment, and nothing in it ever reaches the model. A file that is
 * missing, unreadable or corrupt is no record.
 */

import fs from 'node:fs';
import path from 'node:path';

import { sessionsDir } from './secrets.js';

/**
 * How long a record holds. Seven days: what refuses the browser is the site's own
 * policy for that kind of path, which does not change by the hour, and each window
 * the record saves is the human interrupted for nothing. A week still lets a site
 * that changed its mind be found again without anyone clearing the record by hand.
 */
export const REFUSAL_TTL_MS = 7 * 24 * 3_600_000;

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
 * The one spelling of a host every wall hold is keyed and compared by (O8, the
 * security O6 re-review's "host held by spelling"): lowercase, every trailing dot
 * stripped (`h.example.` is the same site as `h.example`), an IPv6 literal always in
 * brackets unless it is IPv4-mapped (`::ffff:a.b.c.d` is that IPv4 host), an IPv4 literal as it is (WHATWG URL parsing already turned `0x7f.1` and
 * `2130706433` into `127.0.0.1`). Used for the learned store's key and so every budget,
 * a rule's host match, the clearance name, wall_report's walled-site check and the
 * verification read's refused set.
 */
export function canonicalHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.+$/, '');
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  // An IPv4-mapped IPv6 literal is the IPv4 host Chrome connects to (O8 R3): `::ffff:a.b.c.d`,
  // which URL parsing writes as `::ffff:7f00:2`, and the zero-padded spellings of either.
  const mapped = /^(?:0{0,4}:){0,4}(?:0{0,4})?:?:ffff:(?:(\d{1,3}(?:\.\d{1,3}){3})|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(bare);
  if (mapped) {
    if (mapped[1]) return mapped[1];
    const hi = parseInt(mapped[2], 16);
    const lo = parseInt(mapped[3], 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  }
  return bare.includes(':') ? `[${bare}]` : bare;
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
/**
 * A URL path as store keys and rule globs read it (O10 S3; CWE-177; RFC 3986 §6.2.2):
 * percent-encoded UNRESERVED characters (ALPHA / DIGIT / "-" / "." / "_" / "~", §2.3) are
 * decoded, as the server decodes them, so `/r/%70rivate/` is the key `/r/private/` is. Any
 * other `%xx` stays encoded with its hex digits uppercased (§6.2.2.1): `%2F` is never a path
 * separator. Letter case is kept (rule globs are case-sensitive, O9 F5/F6). Keys only: the
 * URL a fetch requests is never changed (the exact request path decides what a site serves).
 */
export function keyPath(pathname: string): string {
  return pathname.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => {
    const c = String.fromCharCode(parseInt(hex, 16));
    return /^[A-Za-z0-9._~-]$/.test(c) ? c : `%${hex.toUpperCase()}`;
  });
}

export function refusalKey(url: string): RefusalKey | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const host = canonicalHost(u.hostname);
  if (!host) return undefined;
  const segments = keyPath(u.pathname).split('/').filter(Boolean);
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

/** Whether any live legacy record exists at all (the stop guard's cheap pre-check, src/stop-guard.ts). */
export function anyLegacyRefusal(now = Date.now()): boolean {
  for (const at of readRecords().values()) if (at <= now && now - at < REFUSAL_TTL_MS) return true;
  return false;
}

/** Every live legacy record's host and path shape (the stop guard's block patterns, src/stop-guard.ts). */
export function liveLegacyKeys(now = Date.now()): RefusalKey[] {
  const out: RefusalKey[] = [];
  for (const [name, at] of readRecords()) {
    const sp = name.indexOf(' ');
    if (sp > 0 && at <= now && now - at < REFUSAL_TTL_MS) out.push({ host: name.slice(0, sp), shape: name.slice(sp + 1) });
  }
  return out;
}

/**
 * When a live legacy record was written for this URL's host and path shape, or
 * undefined. Read from disk on every call. `now` is for tests.
 */
export function legacyRefusalAt(url: string, now = Date.now()): number | undefined {
  const key = refusalKey(url);
  if (!key) return undefined;
  const at = readRecords().get(recordName(key));
  return at !== undefined && at <= now && now - at < REFUSAL_TTL_MS ? at : undefined;
}

/** Whether a live legacy record covers this URL's host and path shape. */
export function isKnownRefusal(url: string, now = Date.now()): boolean {
  return legacyRefusalAt(url, now) !== undefined;
}
