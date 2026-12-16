/**
 * rediscover.ts — finding a moved page again from its site's home page, and
 * remembering where it went (the pure half: URL reading, link scoring, the store).
 *
 * The user, 2026-12-16: "When these 403's hit, I'd like this package to use the
 * current saved session, if they have one, and start on the home page and through
 * the process of discovery find the correct link and update the skill, index, or
 * whatever method is being used to store the bad url."
 *
 * The package cannot edit the caller's skill or index (it does not know where the
 * URL is kept), so a rediscovery says what it found in the web_fetch result and
 * tells the caller to update its own copy; until then this store maps the old URL
 * to the new one for every later fetch. The browser half (home page, search box,
 * link, the budgets) lives in src/tools/web-fetch.ts rediscover().
 *
 * MEASURED 2026-12-15 on eBay: a human walk from the home page through its search
 * box landed on the same /sch/i.html?_nkw= URL a skill had stored, and that 403'd
 * too. So "found the same URL" is a result of its own (the URL is right; the block
 * is a wall), never a reason to invent another one, and it saves no remap.
 *
 * Only URLs on the stale URL's own site (registrable domain) are ever stored or
 * followed: the new URL is page-chosen, and a remap is followed with no one asking.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { canonicalUrl } from './cache.js';
import { registrableDomain } from './exfil.js';
import { ownerOnlyDir, ownerOnlyFile } from './secrets.js';
import { DAY_MS, wallsDir } from './wall-rules.js';

/**
 * Query parameters that carry a site's search term, in the order they are tried.
 * `_nkw` is eBay's, `k` Amazon's, `search_query` YouTube's; the rest are common.
 */
export const SEARCH_PARAMS = [
  'q', 'query', '_nkw', 'k', 'search', 's', 'term', 'keyword', 'keywords', 'kw',
  'search_query', 'searchterm', 'searchtext', 'text', 'qs', 'w', 'p',
] as const;

/** The search term a URL carries, and the parameter it rides in; undefined when it is no search URL. */
export function searchTermOf(url: string): { param: string; term: string } | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const lower = new Map<string, { param: string; term: string }>();
  for (const [k, v] of u.searchParams) {
    const term = v.trim();
    if (term && !lower.has(k.toLowerCase())) lower.set(k.toLowerCase(), { param: k, term });
  }
  for (const p of SEARCH_PARAMS) {
    const hit = lower.get(p);
    if (hit) return hit;
  }
  return undefined;
}

/** Words a path or link text carries that say nothing about which page it is. */
const NOISE = new Set([
  'www', 'http', 'https', 'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'index', 'default', 'page', 'pages',
  'the', 'and', 'for', 'with', 'from', 'com', 'org', 'net',
]);

/** The words of a URL's path (and its non-search query values), lower case, 3+ letters, noise dropped. */
export function urlTokens(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  let raw = u.pathname;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    /* a bad escape: the raw path still has words */
  }
  for (const [, v] of u.searchParams) raw += ` ${v}`;
  return words(raw);
}

function words(s: string): string[] {
  const out = new Set<string>();
  for (const w of s.toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3 && !NOISE.has(w) && !/^\d+$/.test(w)) out.add(w);
  return [...out];
}

/** Whether two URLs are on one site: http(s), no credentials, the same registrable domain. */
export function sameSite(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    if (!/^https?:$/.test(y.protocol) || y.username || y.password) return false;
    return registrableDomain(x.hostname) === registrableDomain(y.hostname);
  } catch {
    return false;
  }
}

/** Below this share of the stale URL's words, no link is taken: a guess is worse than "not found". */
export const LINK_MIN_SHARE = 0.5;

/**
 * The home page link that best matches the stale URL: same site, not the home page,
 * scored by the share of the stale URL's words its own path and its text carry. Only
 * a link at or over LINK_MIN_SHARE is taken; a tie goes to the link listed first.
 */
export function bestLink(staleUrl: string, homeUrl: string, links: readonly { href: string; text: string }[]): string | undefined {
  const want = urlTokens(staleUrl);
  if (!want.length) return undefined;
  const home = canonicalUrl(homeUrl);
  let best: { href: string; score: number } | undefined;
  for (const l of links.slice(0, 2000)) {
    if (!sameSite(staleUrl, l.href) || canonicalUrl(l.href) === home) continue;
    const have = new Set([...urlTokens(l.href), ...words(l.text.slice(0, 200))]);
    const score = want.filter((w) => have.has(w)).length / want.length;
    if (score >= LINK_MIN_SHARE && (!best || score > best.score)) best = { href: l.href, score };
  }
  return best?.href;
}

const pathOf = (u: URL) => (u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname).toLowerCase();

/**
 * Whether rediscovery came back to the URL the caller already had: the same host and
 * path, and for a search URL the same term in the same parameter (a site adds its own
 * tracking parameters to a search it runs, as eBay's `_sacat` and `_from`, so those
 * never make it a different URL).
 */
export function sameAsStale(staleUrl: string, foundUrl: string): boolean {
  try {
    const a = new URL(staleUrl);
    const b = new URL(foundUrl);
    if (a.hostname.toLowerCase() !== b.hostname.toLowerCase() || pathOf(a) !== pathOf(b)) return false;
    const s = searchTermOf(staleUrl);
    if (!s) return true;
    return (b.searchParams.get(s.param) ?? '').trim().toLowerCase() === s.term.toLowerCase();
  } catch {
    return false;
  }
}

// ── The store ─────────────────────────────────────────────────────────────────

/** How a page was found again. */
export type RediscoveredHow = 'search-box' | 'link';

/** What a rediscovery of a host and kind of path came to, kept to hold the next one. */
export type TryOutcome = 'found' | 'same-as-stale' | 'not-found' | 'home-walled' | 'failed';

interface Remap {
  /** The new URL, or for a search remap the new URL with `param` to fill with the term. */
  to: string;
  param?: string;
  how: RediscoveredHow;
  at: number;
}
interface Try {
  at: number;
  until: number;
  outcome: TryOutcome;
}
interface Store {
  schema: 1;
  remaps: Record<string, Remap>;
  tries: Record<string, Try>;
}

/** A remap is followed this long after it was found, then dropped: a site moves again. */
export const REMAP_TTL_MS = 30 * DAY_MS;
const MAX_REMAPS = 256;
const MAX_TRIES = 256;

export function rediscoverPath(): string {
  return path.join(wallsDir(), 'rediscovered.json');
}

/**
 * The store as it is on disk. Missing is empty; unreadable is `undefined`, which every
 * caller reads as "no remap, and no rediscovery" (fails closed, as the learned store).
 */
function readStore(): Store | undefined {
  let text: string;
  try {
    text = fs.readFileSync(rediscoverPath(), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { schema: 1, remaps: {}, tries: {} } : undefined;
  }
  try {
    const raw = JSON.parse(text) as Store;
    if (raw?.schema !== 1 || typeof raw.remaps !== 'object' || typeof raw.tries !== 'object' || !raw.remaps || !raw.tries) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/** Read-modify-write under a lock file; `undefined` when the lock or the file could not be had. */
function updateStore<T>(now: number, fn: (s: Store) => T): T | undefined {
  const file = rediscoverPath();
  const lock = `${file}.lock`;
  try {
    ownerOnlyDir(wallsDir());
  } catch {
    return undefined;
  }
  const give = Date.now() + 2_000;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return undefined;
      // A lock left by a process that died holding it: the work under it is a few ms.
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { force: true });
      } catch {
        /* gone already */
      }
      if (Date.now() > give) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const s = readStore();
    if (!s) return undefined;
    const value = fn(s);
    for (const [k, r] of Object.entries(s.remaps)) if (now - r.at >= REMAP_TTL_MS) delete s.remaps[k];
    for (const [k, t] of Object.entries(s.tries)) if (now >= t.until) delete s.tries[k];
    const trim = <V extends { at: number }>(m: Record<string, V>, cap: number) => {
      const keys = Object.keys(m).sort((a, b) => m[b].at - m[a].at);
      for (const k of keys.slice(cap)) delete m[k];
    };
    trim(s.remaps, MAX_REMAPS);
    trim(s.tries, MAX_TRIES);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
      ownerOnlyFile(tmp);
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
      return undefined;
    }
    return value;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** A search remap's key: the URL with its term taken out, so every term of that search maps. */
function searchKey(url: string): string | undefined {
  const s = searchTermOf(url);
  if (!s) return undefined;
  const u = new URL(url);
  return `search ${u.protocol}//${u.host.toLowerCase()}${pathOf(u)}?${s.param}`;
}
const exactKey = (url: string) => `url ${canonicalUrl(url)}`;

/**
 * Where a remap sends this URL, or undefined. A remap whose target is no longer on
 * the stale URL's site (a hand-edited file) is never followed.
 */
export function remapFor(url: string, now: number): { url: string; key: string; how: RediscoveredHow; at: number } | undefined {
  const s = readStore();
  if (!s) return undefined;
  for (const key of [exactKey(url), searchKey(url)]) {
    const r = key ? s.remaps[key] : undefined;
    if (!key || !r || typeof r.to !== 'string' || now - r.at >= REMAP_TTL_MS || r.at > now) continue;
    let to: URL;
    try {
      to = new URL(r.to);
    } catch {
      continue;
    }
    if (r.param) {
      const term = searchTermOf(url)?.term;
      if (!term) continue;
      to.searchParams.set(r.param, term);
    }
    if (!sameSite(url, to.href) || to.href.length > 4096) continue;
    return { url: to.href, key, how: r.how === 'link' ? 'link' : 'search-box', at: r.at };
  }
  return undefined;
}

/**
 * Keep a remap from the stale URL to the one found. A search whose term lands in a
 * query parameter of the new URL is kept as a pattern (any term of that search maps);
 * anything else maps that one URL. False when it was not kept.
 */
export function saveRemap(staleUrl: string, foundUrl: string, how: RediscoveredHow, now: number): boolean {
  if (!sameSite(staleUrl, foundUrl) || sameAsStale(staleUrl, foundUrl)) return false;
  let entry: Remap = { to: canonicalUrl(foundUrl), how, at: now };
  let key = exactKey(staleUrl);
  const s = searchTermOf(staleUrl);
  const sk = searchKey(staleUrl);
  if (s && sk && how === 'search-box') {
    const to = new URL(foundUrl);
    const param = [...to.searchParams].find(([, v]) => v.trim().toLowerCase() === s.term.toLowerCase())?.[0];
    if (param) {
      to.searchParams.delete(param);
      entry = { to: to.href, param, how, at: now };
      key = sk;
    }
  }
  return updateStore(now, (st) => {
    st.remaps[key] = entry;
    return true;
  }) === true;
}

/** Drop a remap that stopped working: the next fetch reads the URL as asked. */
export function dropRemap(key: string, now: number): void {
  updateStore(now, (s) => {
    delete s.remaps[key];
  });
}

/** The last rediscovery of a host and kind of path, while it still holds the next one. */
export function heldTry(key: string, now: number): Try | undefined {
  const t = readStore()?.tries[key];
  return t && t.at <= now && now < t.until ? t : undefined;
}

/**
 * Take the one rediscovery a host and kind of path gets per hold: false when one ran
 * inside its hold, or the store could not be written (fails closed). Reserved before
 * anything is sent, so two fetches (or two servers) never both run one.
 */
export function takeTry(key: string, now: number, holdMs: number): boolean {
  return updateStore(now, (s) => {
    const t = s.tries[key];
    if (t && t.at <= now && now < t.until) return false;
    s.tries[key] = { at: now, until: now + holdMs, outcome: 'failed' };
    return true;
  }) === true;
}

/**
 * Record what the rediscovery came to, holding the next one for `holdMs` from when it
 * was taken. A wall (the home page walled, or the same URL found) holds longer than a
 * miss: more traffic to a walled host is exactly what flags the identity further.
 */
export function noteTry(key: string, at: number, outcome: TryOutcome, holdMs: number): void {
  updateStore(at, (s) => {
    s.tries[key] = { at, until: at + holdMs, outcome };
  });
}
