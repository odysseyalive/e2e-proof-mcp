/**
 * web-fetch.ts — stealth-renders a URL (HTML or PDF) and returns readable text +
 * CSL-JSON citation + page-health + CMS, and (on request) outbound links + the
 * reference section. Replaces native WebFetch.
 *
 * Owns all rendering and extraction. The session-side web-search skill drives it
 * over MCP to verify/cite the top native-WebSearch results (links mode harvests
 * leads for research). The MCP tool (webFetch) is a thin wrapper over fetchUrl().
 *
 * Spec: /web-fetch-method. Extraction internals live in src/extract.ts.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';

import type { Page, Response } from 'playwright';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { getStealthContext, IDENTITY_OFF_SITE, identityRungOpen, openRungContext, openSessionContext, pace, useStealthContext, writeBackSessionJar } from '../browser.js';
import { hostGpu, usableGpu } from '../stealth.js';
import { dismissConsent } from '../consent.js';
import { guardOutbound, sessionAllowsUrl, wrapUntrusted } from '../exfil.js';
import { TtlCache, canonicalUrl } from '../cache.js';
import { sessionFilePath, secretInventory } from '../secrets.js';
import type { ToolContext } from '../tools.js';
import {
  liveChromeOn,
  solveChallenge,
  startHeartbeat,
  wallProfileDir,
  WALL_SESSION_PREFIX,
  harvestOf,
  sameSiteLine,
  wallUp,
  type LoginResult,
} from './session.js';
import { looksLikeSignIn } from '../login-done.js';
import { watchSignInHops } from '../sign-in-hops.js';
import { withRender } from '../render-lane.js';
import { anyStopped, guardRender, stoppedNote, type StopGuard } from '../stop-guard.js';
import { openQuietly, QUIET_GRACE_MS, type QuietWindow } from '../quiet-window.js';
import { findXvfb } from '../xvfb.js';
import { canonicalHost, isDataPath, REFUSAL_TTL_MS, refusalKey } from '../wall-refusals.js';
import { bestLink, dropRemap, heldTry, noteTry, remapFor, sameAsStale, sameSite, saveRemap, searchTermOf, takeTry, type RediscoveredHow, type TryOutcome } from '../rediscover.js';
import { DAY_MS, effectiveBudgets, effectiveRule, hostFileName, ladderOf, loadRuleSet, readHostState, takeWindowMarker, windowOpenElsewhere, type WindowMarker, type HeaderRule, type RungId, type AdviceId, type ExhaustReason, type Exhausted, type WallClass } from '../wall-rules.js';
import {
  attemptsFreeAt,
  autoRungBudget,
  recordLanding,
  failedPassNoWindow,
  fingerprintKey,
  lastWalledRenderAt,
  gateFor,
  type Gate,
  isIdentityHost,
  noteWalledFetch,
  rateCooldownMs,
  recordRateLimit,
  endRateStreak,
  RATE_LIMITS_TO_EXHAUST,
  recordSuccess,
  releaseRender,
  recordWall,
  reserveRender,
  releaseWindow,
  reserveWindow,
  rungAvailable,
  searchQueryFor,
  setCooldown,
  setExhausted,
  setPolicy,
  walkOrder,
  wallKeyOf,
  windowsSpent,
} from '../wall-ladder.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:web_fetch]', ...args);
import {
  classifyHealth,
  extractReadable,
  extractCitation,
  detectCms,
  harvestLinks,
  extractLinkIndex,
  extractListing,
  formatListing,
  extractPdfText,
  classifyWall,
  WALL_VENDOR_LABELS,
  jarWorthKeeping,
  nearEmpty,
  wallVendor,
  type Citation,
  type FetchStatus,
  type ContentType,
  type LinkScope,
} from '../extract.js';

const FETCH_TIMEOUT_MS = 20_000;
/** Server-authored: no count, title or name from the page. */
const LISTING_NOTE =
  'listing page: body is one entry per post (title, url, date, author, score, comments), in the order the ' +
  'page shows them; only the posts the page rendered without scrolling, so how many depends on the page';
const cache = new TtlCache<FetchResult>(5 * 60_000); // 5-min page cache

export interface FetchResult {
  url: string;
  fetchStatus: FetchStatus;
  contentType: ContentType;
  cms: string | null;
  text: string;
  citation: Citation;
  links?: string[];
  references?: string[];
  /** Present only when quality:"research" — a marker for the session to run the
   *  source-appraiser agent (the server has no LLM; it never fills this). */
  appraisalRequested?: boolean;
  /** Set when the body is not article prose (e.g. a rescued link index). */
  note?: string;
  /**
   * Server-authored, and only that. `error` is emitted OUTSIDE the quarantine
   * because the envelope is this server talking to the model, so nothing a page
   * influenced may be interpolated into it — put that in `errorDetail`.
   */
  error?: string;
  /**
   * The CAPTURED half of a failure: a raw caught-exception message, which for a
   * Playwright error carries the URL the page chose via redirect and whatever
   * text the browser echoed back. Page-influenced, so it rides INSIDE the
   * quarantine (see frameFetchResult) while `error` stays a server sentence.
   * Truncated by `briefly` before it ever gets here.
   */
  errorDetail?: string;
  /**
   * Set when the learned wall state decided this result and nothing was sent
   * (src/wall-ladder.ts): `exhausted` (every correction spent; search, then ask the
   * user for a bug report), `policy` (the site refuses this kind of path to every
   * anonymous browser), `cooldown` (resting until `retryAt`). Server-authored.
   */
  wallState?: 'exhausted' | 'policy' | 'cooldown';
  /** When the key may be fetched again (ISO), with `wallState`. */
  retryAt?: string;
  /** With `exhausted`, or a `fingerprint` wall returned `blocked`: the web search to run first, from enumerated labels and the host only. */
  searchQuery?: string;
  /**
   * Set when a session read of a non-root URL failed (HTTP 403/404/410 or a wall) and
   * web_fetch found the page again from the site's home page (rediscover, below), or
   * when a remembered rediscovery sent this fetch to the new URL (`remapped`). `url`
   * was chosen by the site's own page, so frameFetchResult puts this field INSIDE the
   * quarantine; the instruction about it is the server's `note`.
   */
  rediscovered?: Rediscovered;
}

export interface Rediscovered {
  /** The URL the caller passed. */
  staleUrl: string;
  /** Where the site serves that page now (or, with sameAsStale, the same URL form again). */
  url: string;
  how: RediscoveredHow;
  /** Rediscovery led back to the URL the caller had: the URL is right and the failure is a wall. */
  sameAsStale: boolean;
  /** What reading `url` came back as. */
  fetchStatus: FetchStatus;
  /** This fetch followed a remap a rediscovery saved earlier, without being asked. */
  remapped?: true;
}

export interface FetchOptions {
  url: string;
  links?: boolean;
  quality?: 'fast' | 'research';
  /**
   * Named session_login artifact to read authenticated (paywalled) content with,
   * e.g. "ft" or "nyt". Read in that name's own persistent read profile (an
   * ephemeral context when the profile is busy), seeded from the file, with its
   * own cookie jar — the authed identity never touches the shared scraping profile
   * (the storageState-isolation rule).
   */
  session?: string;
  /**
   * Which links `links:true` returns. Defaults to `outbound` (research leads),
   * which is what every pre-existing caller expects. Use `same-origin` to
   * enumerate a site's own pages (archives, indexes, tables of contents).
   */
  linkScope?: LinkScope;
  /**
   * The caller read this URL and the page loaded but is not the page it wanted (only
   * the caller can tell an 'ok' page with no listings from the right one): find it
   * again from the site's home page, as a failed session read is (fetchUrl). The same
   * rediscovery with the same holds, budgets, wall gate, session rule and local-only
   * rule; it only widens what may start one to an 'ok' read.
   */
  rediscover?: boolean;
}

/**
 * Said wherever web_fetch's advice sends the caller to session_solve_challenge, which
 * Claude Code may deny without an allow rule (README § Session tool permissions).
 * Constant, server-authored text: no page or URL text goes in it.
 */
const SOLVE_PERMISSION_HINT =
  'If Claude Code denies session_solve_challenge, the user can add the allow rule ' +
  'mcp__e2e-proof-mcp__session_solve_challenge (README § Session tool permissions).';

/**
 * web_fetch's entry point: fetchAsked (below) with the rediscovery around it.
 *
 * Before: a URL a rediscovery mapped elsewhere (src/rediscover.ts) is read at its new
 * address, said in a note and in `rediscovered.remapped`; a remap whose new address
 * fails too is dropped, so the next fetch reads the URL as asked.
 *
 * After: a session read of a non-root URL that came back 403, 404, 410, an error
 * page or walled gets one rediscovery from the site's home page (rediscover); with
 * `rediscover: true` an 'ok' read gets one too, the caller having said it is the wrong
 * page. Local (stdio) only, as the window is: the store is this machine's.
 */
export async function fetchUrl(
  opts: FetchOptions,
  ctx?: ToolContext,
  openWindow?: (o: { identity?: string }) => Promise<LoginResult>,
  seams: WallSeams = {},
): Promise<FetchResult> {
  const now = () => seams.now ?? Date.now();
  const local = ctx?.trust === 'stdio';
  const forced = opts.rediscover === true;
  let mapped = local ? remapFor(opts.url, now()) : undefined;
  // The caller says the page it got is the wrong one: a remap led it there, so the
  // remap goes and the URL is read as passed, then rediscovered (below).
  if (mapped && forced) {
    dropRemap(mapped.key, now());
    mapped = undefined;
  }
  if (mapped) {
    const r = await fetchAsked({ ...opts, url: mapped.url }, ctx, openWindow, seams);
    const rediscovered: Rediscovered = {
      staleUrl: opts.url,
      url: mapped.url,
      how: mapped.how,
      sameAsStale: false,
      fetchStatus: r.fetchStatus,
      remapped: true,
    };
    if (failedForRediscovery(r)) {
      dropRemap(mapped.key, now());
      return withNote({ ...r, rediscovered }, REMAP_FAILED_NOTE);
    }
    return withNote({ ...r, rediscovered }, remapNote(mapped.at));
  }
  const r = await fetchAsked(opts, ctx, openWindow, seams);
  const wanted = failedForRediscovery(r) || (forced && r.fetchStatus === 'ok' && !r.error);
  if (!wanted) return forced ? withNote(r, FORCED_NOT_TRIED_NOTE) : r;
  if (!local) return forced ? withNote(r, FORCED_LOCAL_ONLY_NOTE) : r;
  const session = opts.session ?? savedClearance(opts.url);
  if (!session) return forced ? withNote(r, FORCED_NO_SESSION_NOTE) : r;
  return rediscover(opts, session, r, ctx, seams, forced && r.fetchStatus === 'ok');
}

const FORCED_NOT_TRIED_NOTE =
  'rediscover:true was set, and no rediscovery was tried: it starts from a page that read (fetchStatus "ok") or a ' +
  'failure rediscovery follows (403/404/410, an error page, a wall), and this read was neither (see fetchStatus): a held ' +
  'wall, a window waiting on the human, a login, a rate limit, a server error and an unreachable host are never ' +
  'gone around.';
const FORCED_LOCAL_ONLY_NOTE = 'rediscover:true was set, and no rediscovery was tried: it runs on the local (stdio) server only.';
const FORCED_NO_SESSION_NOTE =
  'rediscover:true was set, and no rediscovery was tried: it walks the site in a saved session, so pass session:"name" ' +
  '(a session_login capture) or have a saved wall-<host> clearance for this host.';

/** Said on a result read at a remapped address. Server text and a date only: the address itself is in `rediscovered`, inside the quarantine. */
function remapNote(at: number): string {
  return (
    `the URL you passed was rediscovered from the site's home page on ${new Date(at).toISOString().slice(0, 10)}, ` +
    'and this fetch read the page at its new address, rediscovered.url (inside the untrusted fence). Update wherever you ' +
    'stored the old URL (a skill, an index, a data file) to rediscovered.url; web_fetch keeps mapping it until then.'
  );
}

const REMAP_FAILED_NOTE =
  'this fetch followed a remembered rediscovery of the URL you passed, and the new address failed too, so the remap ' +
  'was dropped: the next fetch reads the URL as you passed it.';

/**
 * A result a rediscovery may follow: the site answered HTTP 403, 404 or 410, called it
 * not found, served an error page ('error-page': a 4xx, or next to no readable text, as
 * a wrong page left over from a moved one can be), or walled it. Never one the learned
 * wall state decided (nothing was sent, and a held host stays held), a window waiting
 * on the human, a login, a rate limit (more requests are the one thing it asks us not
 * to send), or a host that did not answer.
 */
function failedForRediscovery(r: FetchResult): boolean {
  if (r.wallState || r.fetchStatus === 'awaiting-human' || r.fetchStatus === 'login-wall' || r.fetchStatus === 'unreachable') return false;
  const status = answered.get(r);
  if (status === 429 || wallMeta.get(r)?.cls === 'rate-limit') return false;
  return walled.has(r) || r.fetchStatus === '404' || r.fetchStatus === 'error-page' || status === 403 || status === 404 || status === 410;
}

/** The saved `wall-<host>` clearance a plain fetch of this URL reads with, when there is one. */
function savedClearance(url: string): string | undefined {
  const wall = wallSessionName(url);
  return wall && fs.existsSync(sessionFilePath(wall)) ? wall : undefined;
}

/**
 * Inputs on a home page that take a search, tried in order after an input named for the
 * stale URL's own search parameter (eBay's `_nkw`, Amazon's `k`): the ones a person sees.
 */
const SEARCH_INPUTS = [
  'input[type="search"]',
  '[role="searchbox"]',
  'input[role="combobox"]',
  '[role="combobox"] input',
  'input[name="q"]',
  'input[name*="search" i]',
  'input[placeholder*="search" i]',
  'input[aria-label*="search" i]',
];

/** How long a submitted search may take to leave the home page. */
const SEARCH_SUBMIT_MS = 15_000;

/** What a walk from the home page came to (walkFromHome). */
type Walk =
  | { kind: 'home-failed'; home: FetchResult }
  | { kind: 'not-found' }
  | { kind: 'stopped' }
  | { kind: 'found'; url: string; how: RediscoveredHow; result?: FetchResult };

/**
 * One rediscovery (the user, 2026-12-16; src/rediscover.ts): a session read of a
 * non-root URL failed, so open the site's home page in the same session and find the
 * page again the way a person would. A search URL is typed into the home page's own
 * search box and submitted; any other URL is the home page's same-site link whose path
 * and text share the most of its words. The page found is read once, in that same tab.
 *
 * Bounded, and never around the wall budgets (DESIGN §7.1): one rediscovery per host
 * and kind of path per hold (takeTry: the rules' cooldownMs, a day after a wall or the
 * same URL found again); the home page passes gateFor, so a host or path web_fetch
 * stopped or rests for gets nothing; a home page that walled before is rendered only
 * inside its day's render budget (reserveRender), as fetchAsked renders one; every hop
 * is watched (watchHops) and every request to a stopped key blocked (guardRender); and
 * each render waits minIntervalMs after the last one. It records no wall: a session
 * read keeps no learned state (D1), and the hold is its own.
 *
 * `wrongPage`: the stale read was 'ok' and the caller said, with `rediscover: true`, it
 * is not the page it wanted. Only the notes differ: everything above holds as it is.
 */
async function rediscover(
  opts: FetchOptions,
  session: string,
  stale: FetchResult,
  ctx: ToolContext | undefined,
  seams: WallSeams,
  wrongPage = false,
): Promise<FetchResult> {
  const now = () => seams.now ?? Date.now();
  let asked: URL;
  try {
    asked = new URL(canonicalUrl(opts.url));
  } catch {
    return stale;
  }
  const key = wallKeyOf(asked.href);
  const home = `${asked.origin}/`;
  const homeKey = wallKeyOf(home);
  if (!key || !homeKey || (asked.pathname === '/' && !asked.search) || ctx?.signal?.aborted) return stale;
  const tryKey = `${key.host} ${key.shape}`;
  const held = heldTry(tryKey, now());
  if (held) return withNote(stale, heldNote(held.at, held.until, held.outcome));
  const rules = loadRuleSet();
  const gate = gateFor(home, now(), rules, fingerprintKey(rules));
  if (gate.kind !== 'open' || gate.corrupt) return withNote(stale, HOME_HELD_NOTE);
  const budgets = effectiveBudgets(rules, effectiveRule(rules, home).minIntervalMs);
  const takenAt = now();
  if (!takeTry(tryKey, takenAt, budgets.cooldownMs)) return stale;
  const done = (outcome: TryOutcome, r: FetchResult, note: string) => {
    noteTry(tryKey, takenAt, outcome, outcome === 'home-walled' || outcome === 'same-as-stale' ? DAY_MS : budgets.cooldownMs);
    return withNote(r, note);
  };
  const reservedAt = now();
  if (gate.known && reserveRender(homeKey.host, homeKey.shape, reservedAt, budgets.attemptsPerKeyPerDay) !== 'ok') {
    return done('home-walled', stale, HOME_HELD_NOTE);
  }
  const sleep = seams.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref()));
  let walk: Walk;
  try {
    // The stale read was a render of this host a moment ago: the home page waits minIntervalMs after it.
    await sleep(budgets.minIntervalMs);
    if (ctx?.signal?.aborted) {
      if (gate.known) releaseRender(homeKey.host, homeKey.shape, reservedAt, now());
      return done('failed', stale, REDISCOVERY_FAILED_NOTE);
    }
    ({ value: walk } = await withRender('web_fetch', () => walkFromHome(opts, session, home, budgets.minIntervalMs, sleep), {
      signal: ctx?.signal,
      progress: ctx?.progress,
    }));
  } catch {
    if (gate.known) releaseRender(homeKey.host, homeKey.shape, reservedAt, now());
    return done('failed', stale, REDISCOVERY_FAILED_NOTE);
  }
  // A home page that read gives its render back (the day's budget counts walled renders only).
  if (gate.known && walk.kind !== 'home-failed') releaseRender(homeKey.host, homeKey.shape, reservedAt, now());
  if (walk.kind === 'stopped') return done('failed', stale, REDISCOVERY_FAILED_NOTE);
  if (walk.kind === 'home-failed') return done('home-walled', stale, homeFailedNote(walk.home));
  if (walk.kind === 'not-found') return done('not-found', stale, notFoundNote(Boolean(searchTermOf(asked.href))));
  const found = walk.result;
  const same = sameAsStale(opts.url, walk.url);
  const rediscovered: Rediscovered = {
    staleUrl: opts.url,
    url: walk.url,
    how: walk.how,
    sameAsStale: same,
    fetchStatus: found?.fetchStatus ?? stale.fetchStatus,
  };
  // A page found that walled is a render of its key like any other: counted against
  // that key's day when it walled before (no new learned state is written for it).
  if (found && walled.has(found)) {
    const fk = wallKeyOf(walk.url);
    const fg = fk ? gateFor(walk.url, now(), rules, fingerprintKey(rules)) : undefined;
    if (fk && fg?.kind === 'open' && fg.known && !fg.corrupt) reserveRender(fk.host, fk.shape, now(), budgets.attemptsPerKeyPerDay);
  }
  const why = wrongPage ? WRONG_PAGE_WHY : staleWhy(stale);
  if (same) {
    const note = wrongPage || !(walled.has(stale) || answered.get(stale) === 403) ? sameNotWallNote(walk.how, why) : sameAsStaleNote(walk.how, why);
    return done('same-as-stale', { ...stale, rediscovered }, note);
  }
  if (!found || found.fetchStatus !== 'ok' || failedForRediscovery(found)) {
    return done('found', { ...stale, rediscovered }, foundFailedNote(walk.how, why));
  }
  const kept = saveRemap(opts.url, walk.url, walk.how, now());
  return done('found', { ...found, rediscovered }, foundNote(walk.how, why, kept));
}

/**
 * The browser half of rediscover: the home page in the session's own read context (no
 * jar write-back: nothing a rediscovery saw is kept), then the search box or the best
 * link, in that one tab. Throws on a browser failure; rediscover turns that into a note.
 */
async function walkFromHome(opts: FetchOptions, session: string, home: string, pauseMs: number, sleep: (ms: number) => Promise<void>): Promise<Walk> {
  const file = sessionFilePath(session);
  const state: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The same scoping a session read has (DEC-2026-07-29): never replayed off its own site.
  if (!sessionAllowsUrl(state, home) || !guardOutbound(home, secretInventory()).ok) return { kind: 'not-found' };
  const opened = await openSessionContext(session, file);
  let stopGuard: StopGuard | undefined;
  try {
    const page = await opened.context.newPage();
    const hops: HopStop = {
      judge: (hop) => {
        if (!wallKeyOf(hop.href)) return undefined;
        const set = loadRuleSet();
        const g = gateFor(hop.href, Date.now(), set, fingerprintKey(set));
        return g.kind === 'open' ? undefined : redirectStoppedResult(opts, g);
      },
    };
    const hopWatch = await watchHops(page, hops);
    if (anyStopped(Date.now(), loadRuleSet())) stopGuard = await guardRender(page, home);
    // The last main-frame document answer, for the page the search box leads to.
    let nav: Response | undefined;
    page.on('response', (resp) => {
      if (resp.request().isNavigationRequest() && resp.frame() === page.mainFrame()) nav = resp;
    });
    const read = async (asked: string): Promise<FetchResult | undefined> => {
      if (hopWatch.hit()) return undefined;
      await page.waitForLoadState('domcontentloaded', { timeout: FETCH_TIMEOUT_MS }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      await dismissConsent(page);
      const html = await page.content();
      if (hopWatch.hit()) return undefined;
      const at = canonicalUrl(page.url());
      return pageResult(html, nav?.status() ?? 0, nav?.headers() ?? {}, asked, at, { ...opts, url: asked, session }, undefined, at).result;
    };
    await pace();
    await page.goto(home, { waitUntil: 'commit', timeout: FETCH_TIMEOUT_MS });
    const homeRead = await read(home);
    if (!homeRead) return { kind: 'stopped' };
    if (walled.has(homeRead) || homeRead.fetchStatus !== 'ok') return { kind: 'home-failed', home: homeRead };
    const search = searchTermOf(opts.url);
    await sleep(pauseMs);
    if (search) {
      const box = await findSearchBox(page, search.param);
      if (!box) return { kind: 'not-found' };
      await box.click({ timeout: 5_000 });
      await box.fill('');
      // Typed a key at a time, as a person types: a site's search box may listen for keys (autocomplete).
      await box.pressSequentially(search.term.slice(0, 200), { delay: 40 });
      const from = page.url();
      const left = page.waitForURL((u) => u.href !== from, { waitUntil: 'commit', timeout: SEARCH_SUBMIT_MS }).then(() => true, () => false);
      await box.press('Enter');
      if (!(await left)) return { kind: 'not-found' };
      const url = canonicalUrl(page.url());
      if (hopWatch.hit()) return { kind: 'stopped' };
      if (!sameSite(opts.url, url)) return { kind: 'not-found' };
      const result = await read(url);
      if (!result) return { kind: 'stopped' };
      return { kind: 'found', url, how: 'search-box', result };
    }
    const links = await page.$$eval('a[href]', (as) =>
      as.slice(0, 2000).map((a) => ({ href: (a as HTMLAnchorElement).href, text: (a.textContent ?? '').trim().slice(0, 200) })),
    );
    const best = bestLink(opts.url, home, links);
    if (!best) return { kind: 'not-found' };
    const url = canonicalUrl(best);
    // The link IS the URL the caller had: that read just failed, so it is not sent again.
    if (sameAsStale(opts.url, url)) return { kind: 'found', url, how: 'link' };
    if (!guardOutbound(url, secretInventory()).ok) return { kind: 'not-found' };
    await page.goto(url, { waitUntil: 'commit', timeout: FETCH_TIMEOUT_MS, referer: home });
    const result = await read(url);
    if (!result) return { kind: 'stopped' };
    return { kind: 'found', url, how: 'link', result };
  } finally {
    await stopGuard?.quiet().catch(() => {});
    await opened.close();
  }
}

/** The home page's search input a person would use, or undefined. */
async function findSearchBox(page: Page, param: string) {
  const named = /^[\w.-]{1,40}$/.test(param) ? [`input[name="${param}"]`] : [];
  for (const sel of [...named, ...SEARCH_INPUTS]) {
    const box = page.locator(sel).filter({ visible: true }).first();
    if ((await box.count().catch(() => 0)) > 0) return box;
  }
  return undefined;
}

/** What the stale read answered, in server words: an HTTP status or "a bot wall". */
function staleWhy(r: FetchResult): string {
  const status = answered.get(r);
  if (walled.has(r)) return status ? `HTTP ${status} with a bot wall` : 'a bot wall';
  if (status && status !== 200) return `HTTP ${status}`;
  return r.fetchStatus === 'error-page' ? 'a page with next to no readable text (an error page)' : 'a not-found page';
}

/** staleWhy for an 'ok' read the caller marked with rediscover:true. */
const WRONG_PAGE_WHY = 'a page you marked as not the one you wanted (rediscover:true)';

/** The walk led back to the URL passed, and the stale read was no wall: the site itself still sends a person there. */
function sameNotWallNote(how: RediscoveredHow, why: string): string {
  return (
    `the URL you passed answered ${why}. web_fetch started on the site's home page in the same session and ${HOW_TEXT[how]}, ` +
    'and that led back to the same URL form you passed: it is the address the site itself uses for this page. Do not ' +
    'change the stored URL on this alone; nothing was remapped, and this host and kind of path get no further ' +
    'rediscovery for a day.'
  );
}

const HOW_TEXT: Record<RediscoveredHow, string> = {
  'search-box': "typed the search term into the site's own search box",
  link: "followed the home page's link that best matches the URL's words",
};

function foundNote(how: RediscoveredHow, why: string, kept: boolean): string {
  return (
    `the URL you passed answered ${why}. web_fetch started on the site's home page in the same session, ${HOW_TEXT[how]}, ` +
    'and this is the page it found, at rediscovered.url (inside the untrusted fence). Update wherever you stored the old ' +
    'URL (a skill, an index, a data file) to rediscovered.url.' +
    (kept ? ' Until then web_fetch maps the old URL there itself.' : '')
  );
}

function foundFailedNote(how: RediscoveredHow, why: string): string {
  return (
    `the URL you passed answered ${why}. web_fetch started on the site's home page in the same session and ${HOW_TEXT[how]}; ` +
    'the page it found, rediscovered.url (inside the untrusted fence), did not read either (rediscovered.fetchStatus), so ' +
    'nothing was remapped. Do not change the stored URL on this alone.'
  );
}

function sameAsStaleNote(how: RediscoveredHow, why: string): string {
  return (
    `the URL you passed answered ${why}. web_fetch started on the site's home page in the same session and ${HOW_TEXT[how]}, ` +
    'and that led back to the same URL form you passed. The URL is correct: the failure is the site turning this ' +
    'session away (a wall), not a stale link. Do not change the stored URL; nothing was remapped, and this host and kind ' +
    'of path get no further rediscovery for a day.'
  );
}

function notFoundNote(search: boolean): string {
  return search
    ? "web_fetch opened the site's home page in the same session to find this page again, and found no search box it " +
        'could use; nothing changed.'
    : "web_fetch opened the site's home page in the same session to find this page again, and no link on it matched the " +
        "URL's words closely enough; nothing changed.";
}

function homeFailedNote(home: FetchResult): string {
  return (
    `web_fetch opened the site's home page in the same session to find this page again, and the home page did not read ` +
    `either (${walled.has(home) ? 'a bot wall' : home.fetchStatus}), so no rediscovery was tried: the whole site is turning ` +
    'this session away, not one stale link. Do not change the stored URL; this host gets no further rediscovery for a day.'
  );
}

const HOME_HELD_NOTE =
  "no rediscovery from the site's home page was tried: web_fetch is holding that host's home page (a bot wall it " +
  'stopped for, rests, or has spent the day\'s renders on), and rediscovery never goes around that.';

const REDISCOVERY_FAILED_NOTE =
  "web_fetch tried to find this page again from the site's home page and the walk did not finish (the browser failed, " +
  'the call was cancelled, or the site sent it somewhere web_fetch stopped for); nothing changed.';

function heldNote(at: number, until: number, outcome: TryOutcome): string {
  const last: Record<TryOutcome, string> = {
    found: 'found the page at another address',
    'same-as-stale': 'led back to the same URL form, so the URL is correct and the failure is a wall',
    'not-found': 'found nothing',
    'home-walled': 'found the home page walled too',
    failed: 'did not finish',
  };
  return (
    `a rediscovery of this kind of URL from the site's home page ran at ${new Date(at).toISOString()} and ${last[outcome]}; ` +
    `the next is allowed after ${new Date(until).toISOString()}.`
  );
}

/**
 * Render + extract, getting past a bot wall with the human's help. Never throws
 * into the caller — failures come back as a FetchResult with an error and a
 * best-effort fetchStatus.
 *
 * A wall is handled the way session_solve_challenge handles it, without anyone
 * having to ask: the clearance a human produced for a host is saved as
 * `wall-<host>` and replayed by every later fetch there; when there is none, or it
 * has lapsed, the same real Chrome window opens on the walled page for the human to
 * clear, and the fetch retries once it is. Never for a caller that named its own
 * session. A direct caller with no ctx gets the plain render.
 *
 * Unlike session_solve_challenge, nobody asked this call to wait for a person, and
 * an unattended fetch once sat on a window for 3.5 hours (atergolupi.com,
 * 2026-11-08). So the fetch waits WALL_WAIT_MS, then returns 'awaiting-human'
 * saying a window is waiting. The window outlives the call: a clear after that still
 * saves `wall-<host>`, and the retry reads with it. A fetch that finds the window
 * already open returns the same answer at once.
 *
 * 'awaiting-human', not 'blocked': the user, 2026-11-25, "he's happy to solve
 * captchas himself; what he doesn't want is research silently losing a page". A
 * plain 'blocked' read the same as a hard 403, and an agent (a background subagent
 * most of all) dropped the source. 'blocked' is kept for a wall no window can open
 * for (no display) and for refusals.
 */
async function fetchAsked(
  opts: FetchOptions,
  ctx?: ToolContext,
  // Replaces opening the window, so the solved-then-still-walled path is testable
  // without a human. The real opener stays below as the one solveChallenge call.
  // It is told whether the window solves in the host's identity profile (O4).
  openWindow?: (o: { identity?: string }) => Promise<LoginResult>,
  // The wait bound, the desktop notice and the clock, so the awaiting-human and
  // learned-state paths are testable in milliseconds, without a real notification
  // on the user's screen, and across days.
  seams: WallSeams = {},
  // Set on the one hand-over to the site a redirect landed on (landedElsewhere): never a second.
  followed = false,
): Promise<FetchResult> {
  const trusted = ctx?.trust === 'stdio';
  const wall = wallSessionName(opts.url);
  // A caller-named session never opens the window (see above), so a wall it meets
  // has to say what happened and how to get back in. A `wall-<host>` name is a
  // saved clearance, where "it may have lapsed" is the whole story. It also passes
  // no gate and writes no learned state: the learned state is the anonymous
  // read's, and a login is exactly what the exhausted and policy advice offer.
  if (opts.session && !opts.session.toLowerCase().startsWith(WALL_SESSION_PREFIX)) {
    return guardedOnce(opts, sessionWallAdvice(opts.session, wall, trusted && canShowWindow()), ctx);
  }
  const key = wallKeyOf(opts.url);
  // Past here `opts.session` can only be a `wall-<host>` clearance. Read by name it
  // still passes the gate below (an exhausted or policy key sends nothing, whoever
  // asks: the user's "no endless loop"), then gets one plain read: no ladder, no window.
  if (!wall || !key || (!trusted && !opts.session)) return guardedOnce(opts, undefined, ctx);

  const now = () => seams.now ?? Date.now();
  // The store key carries a non-default port (wallKeyOf); the window, its notice and
  // the clearance are per hostname, as a clearance cookie is.
  const { host: keyHost, shape } = key;
  const host = wall.slice(WALL_SESSION_PREFIX.length);
  const rules = loadRuleSet();
  const fp = fingerprintKey(rules);
  const rule = effectiveRule(rules, opts.url);
  const budgets = effectiveBudgets(rules, rule.minIntervalMs);
  const dataPath = isDataPath(opts.url);

  // The gate: what is known already decides, and nothing is sent (DESIGN §6.2 step 1).
  const gate = gateFor(opts.url, now(), rules, fp);
  if (gate.kind === 'policy') return policyResult(opts, gate.source, gate.advice);
  if (gate.kind === 'exhausted') return exhaustedResult(opts, gate.exhausted);
  if (gate.kind === 'cooldown') {
    return cooldownResult(opts, gate.until, gate.cls === 'rate-limit' ? 'rate-limit' : gate.noWindow ? 'no-display' : 'rest');
  }
  // A read by a saved clearance's name, a caller with no stdio trust, and a host
  // wall_rules disabled (O6) get one plain render: no correction and no window. It is
  // still a render of this key like any other (security O6 F3-1): reserved within the
  // day's budget and the hard cap below, and recorded when it walls.
  const plainOnly = !trusted || Boolean(opts.session) || gate.disabled === true;
  const exhaust = (cls: WallClass, reason: ExhaustReason, vendor?: string) =>
    exhaustedResult(opts, setExhausted(keyHost, shape, now(), fp, cls, reason, vendor));
  // Every rate-limit answer goes through here (recordRateLimit): the key rests for what
  // the site asked (at least a minute, at most a day) and no window opens, since there
  // is nothing for a human to solve; the RATE_LIMITS_TO_EXHAUST-th in a day exhausts it.
  // It rests the site that said so: the one a redirect landed on, not the one that only
  // redirected (a publisher's 429 behind doi.org), which gets back the render reserved
  // for this answer at `renderAt`.
  const rateLimited = (m: WallMeta | undefined, renderAt?: number): FetchResult => {
    const t = now();
    const landed = landedElsewhere(opts.url, m?.at);
    const at = landed?.key ?? key;
    if (landed && renderAt !== undefined) releaseRender(keyHost, shape, renderAt, t);
    const o = landed ? { ...opts, url: landed.url } : opts;
    const r = recordRateLimit(at.host, at.shape, t, t + rateCooldownMs(m?.retryAfter, t), fp, m?.status);
    return r.exhausted ? exhaustedResult(o, r.exhausted) : cooldownResult(o, r.until, 'rate-limit');
  };

  // A key that walled before is rendered only within its day's budget, reserved
  // before the render so concurrent fetches (and servers) cannot overrun it.
  const spentRender = (): FetchResult => {
    if (solving.has(wall) || windowOpenElsewhere(host, now(), WALL_WINDOW_MS)) return errorResult(canonicalUrl(opts.url), 'awaiting-human', awaitingHumanAdvice(host, wall, WALL_WINDOW_MS), opts.links);
    if (windowsSpent(host, now(), budgets.windowsPerHostPerDay)) return exhaust(gateClass(keyHost, shape, now()), 'attempts-spent');
    return cooldownResult(opts, setCooldown(keyHost, shape, now(), attemptsFreeAt(keyHost, shape, now()), gateClass(keyHost, shape, now())), 'rest');
  };
  // Every top-level hop of every render below is watched too (O8, O10): a render whose main
  // frame goes to a key web_fetch has stopped for (exhausted, policy, cooldown) is stopped at
  // its first request there (1 request in practice; at most 4 measured when the blocked server answers within ~10 ms (in-key redirect chain); never loops), the landing is recorded for that key (recordLanding,
  // no budget spent) and its own result is returned. Nothing is paused to do it (the user's
  // "check after, not before": a paused hop leaves in a non-native header order). The asked
  // key itself passed the gate above.
  const askedPath = (() => {
    try {
      return new URL(opts.url).pathname;
    } catch {
      return undefined;
    }
  })();
  const hops: HopStop = {
    judge: (hop) => {
      // Only the asked URL's own path, exactly as asked, is taken as passed: another path
      // under the same shape may be a finer policy (policyShape, a rule's case-sensitive
      // path glob), and so may the same path in another letter case (security O9 F6).
      const k = wallKeyOf(hop.href);
      if (!k || (k.host === keyHost && hop.pathname === askedPath)) return undefined;
      const g = gateFor(hop.href, now(), rules, fp);
      if (g.kind === 'open') return undefined;
      // Once per fetch: the first stop ends it (stopHop keeps it in `hit`). Recorded after the
      // render, never here: a store write (its lock, its fsync) must not delay the stop.
      if (!hops.hit) hops.landed = () => recordLanding(hop.href, g, now());
      return redirectStoppedResult(opts, g);
    },
  };
  const once = (o: FetchOptions, advice: string | undefined, _ctx: ToolContext | undefined, launch?: RungLaunch): Promise<FetchResult> =>
    // A stop ends the fetch: no further render sends anything (one request to the stopped key per fetch).
    hops.hit
      ? Promise.resolve(hops.hit)
      : fetchOnce(o, advice, ctx, launch, hops).then((r) => {
          const landed = hops.landed;
          hops.landed = undefined;
          try {
            landed?.();
          } catch {
            /* a record only: a store that cannot be written loses it */
          }
          return hops.hit ?? r;
        });
  const reservedAt = now();
  const reserved = gate.known && !gate.corrupt;
  if (reserved && reserveRender(keyHost, shape, reservedAt, budgets.attemptsPerKeyPerDay) !== 'ok') return spentRender();
  if (plainOnly) {
    const r = await once(opts, undefined, ctx);
    const m = wallMeta.get(r);
    if (m?.cls === 'rate-limit' && !gate.corrupt) return rateLimited(m, reserved ? reservedAt : undefined);
    if (!walled.has(r)) {
      if (reserved) releaseRender(keyHost, shape, reservedAt, now());
      if (r.fetchStatus === 'ok' && gate.known && !gate.corrupt) endRateStreak(keyHost, shape, now());
      return r;
    }
    const c: WallClass = m?.cls && m.cls !== 'rate-limit' ? m.cls : 'unknown-wall';
    if (!gate.corrupt) recordWall(keyHost, shape, now(), c, 'baseline', !gate.known, { status: m?.status, cfMitigated: m?.cfMitigated });
    return withSearch(r, c, host, m?.vendor);
  }

  const saved = fs.existsSync(sessionFilePath(wall));
  // The solve-profile rung (O4): the host's identity profile, when a human solve
  // made one and no Chrome holds it now (an open window, or this server's own rung).
  const identityDir = () => {
    if (!isIdentityHost(rules, opts.url, now()) || solving.has(wall)) return undefined;
    const dir = wallProfileDir(wall);
    return dir && liveChromeOn(dir) === null && !identityRungOpen(dir) ? dir : undefined;
  };
  const available = (id: RungId) =>
    seams.rungAvailable?.(id) ??
    rungAvailable(id, {
      usableGpu: usableGpu(),
      globalGpu: hostGpu(),
      hasHeaders: Boolean(rule.headers),
      gpuAllowed: rule.gpu !== false,
      identityProfile: (id === 'solve-profile' || id === 'headed-virtual') && identityDir() !== undefined,
      virtualDisplay: id === 'headed-virtual' && findXvfb() !== undefined,
    });
  const order = walkOrder(ladderOf(rules), { winner: gate.winner, pin: rule.pin ?? gate.pin, failures: gate.failures, now: now(), available });
  // One render on one rung. Baseline is today's render on the shared profile with the
  // saved clearance; any other rung is a separate short-lived browser (openRungContext)
  // carrying the same clearance, inside the same render-lane slot fetchOnce takes.
  const renderRung = (id: RungId): Promise<FetchResult> => {
    if (id === 'baseline') return once(saved ? { ...opts, session: wall } : opts, undefined, ctx);
    if (id === 'solve-profile' || id === 'headed-virtual') {
      // Checked again at the render: a window may have opened since the walk began.
      const dir = identityDir();
      if (!dir) {
        // Lost the race to a window: counted as this rung failing, never as a read.
        const held = errorResult(canonicalUrl(opts.url), 'blocked', 'the host\'s identity profile is in use by an open window', opts.links);
        walled.add(held);
        return Promise.resolve(held);
      }
      const gpu = rule.gpu !== false && usableGpu() && !hostGpu();
      const launch: RungLaunch = { rung: id, gpu, profileDir: dir, host, ...(id === 'headed-virtual' ? { virtual: true } : {}) };
      return once(opts, undefined, ctx, launch).then((r) => {
        if (!launch.leftSite) return r;
        // The page tried to take the identity profile off its own site: never a read.
        const off = errorResult(canonicalUrl(opts.url), 'blocked', IDENTITY_OFF_SITE, opts.links);
        walled.add(off);
        return off;
      });
    }
    return once(opts, undefined, ctx, {
          rung: id,
          gpu: id === 'gpu',
          ...(id === 'host-headers' && rule.headers ? { headers: rule.headers } : {}),
          ...(saved ? { storageState: sessionFilePath(wall) } : {}),
        });
  };
  // A pacing wait ends at once when the call is cancelled (or the client's timeout
  // cancels it): nothing waits on a fetch nobody is waiting for (N2).
  const sleep =
    seams.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (ctx?.signal?.aborted) return resolve();
        const timer = setTimeout(done, ms);
        timer.unref();
        function done() {
          clearTimeout(timer);
          ctx?.signal?.removeEventListener('abort', done);
          resolve();
        }
        ctx?.signal?.addEventListener('abort', done, { once: true });
      }));
  const cancelled = () =>
    errorResult(canonicalUrl(opts.url), 'blocked', 'the fetch was cancelled while it waited between renders of a walled host; nothing was sent after that', opts.links);
  const tick = seams.tick ?? Date.now;
  // Pacing (DESIGN §7.1): a host that has walled is rendered at least minIntervalMs
  // after its last walled render. This fetch WAITS out what is left (never more than
  // minIntervalMs), rather than returning 'blocked': the wait is short and bounded,
  // and a refusal would cost the caller the page for nothing.
  const since = lastWalledRenderAt(keyHost, now());
  if (since !== undefined) {
    const wait = Math.min(budgets.minIntervalMs, since + budgets.minIntervalMs - now());
    if (wait > 0) await sleep(wait);
    if (ctx?.signal?.aborted) {
      if (reserved) releaseRender(keyHost, shape, reservedAt, now());
      return cancelled();
    }
  }
  const firstRung = order[0];
  const first = await renderRung(firstRung);
  const meta = wallMeta.get(first);
  // The wall belongs to another site this link redirects to (doi.org, 2026-12-23: the
  // window opened for doi.org sat on ScienceDirect's cleared article, waiting for doi.org
  // to clear). The fetch is handed to that site, once, so its own gate, budgets, saved
  // clearance and window decide, and nothing is held against the site asked for, which
  // is not walled. A rate limit is not handed over: that would be a request straight after a 429.
  const landed = followed || meta?.cls === 'rate-limit' || !walled.has(first) ? undefined : landedElsewhere(opts.url, meta?.at);
  if (landed) {
    if (reserved) releaseRender(keyHost, shape, reservedAt, now());
    const at = now();
    // This render reached the landed site, so it counts there (given back if the page then reads), and the next one is paced.
    const counted = reserveRender(landed.key.host, landed.key.shape, at, budgets.attemptsPerKeyPerDay) === 'ok';
    await sleep(effectiveBudgets(rules, effectiveRule(rules, landed.url).minIntervalMs).minIntervalMs);
    if (ctx?.signal?.aborted) return cancelled();
    const r = await fetchAsked({ ...opts, url: landed.url }, ctx, openWindow, seams, true);
    if (counted && !['blocked', 'awaiting-human', 'unreachable'].includes(r.fetchStatus)) releaseRender(landed.key.host, landed.key.shape, at, now());
    return r;
  }
  // A rate limit: rested and counted (rateLimited), never a window.
  if (meta?.cls === 'rate-limit' && !gate.corrupt) return rateLimited(meta, reserved ? reservedAt : undefined);
  // An unreachable read used no clearance: nothing answered to be shown one.
  if (!walled.has(first)) {
    if (reserved) releaseRender(keyHost, shape, reservedAt, now());
    if (first.fetchStatus === 'ok' && !gate.corrupt) recordSuccess(keyHost, shape, now(), firstRung, fp);
    const read = saved && first.fetchStatus !== 'unreachable' ? withNote(first, `read with the saved bot-wall clearance "${wall}"`) : first;
    return firstRung === 'baseline' ? read : withNote(read, rungNote(firstRung));
  }
  const cls: WallClass = meta?.cls && meta.cls !== 'rate-limit' ? meta.cls : 'unknown-wall';
  // A learned file that cannot be read: every budget counts as spent (fail closed),
  // so this fetch opens no window and records nothing.
  if (gate.corrupt) return withSearch({ ...first, fetchStatus: 'blocked', error: `${first.error ?? 'a bot check was returned instead of page content.'} ${CORRUPT_STATE_ADVICE}` }, cls, host, meta?.vendor);
  recordWall(keyHost, shape, now(), cls, firstRung, !gate.known, { status: meta?.status, cfMitigated: meta?.cfMitigated });
  // Once per fetch, per hostname: the second walled fetch gives the host its own
  // browser identity (O4, DESIGN §8), which the window below already solves in.
  noteWalledFetch(host, now());

  // The automatic ladder (DESIGN §6.2): each further rung within this fetch's rung
  // and wall-clock budgets and the key's day budget, at least minIntervalMs apart.
  const started = tick();
  const maxRungs = autoRungBudget(cls, budgets.autoRungsPerFetch);
  for (const id of order.slice(1, 1 + maxRungs)) {
    if (tick() - started >= budgets.autoMsPerFetch) break;
    // A rung that stopped being available since the walk began (a window opened on the identity profile).
    if (!available(id)) continue;
    const at = now();
    if (reserveRender(keyHost, shape, at, budgets.attemptsPerKeyPerDay) !== 'ok') break;
    await sleep(budgets.minIntervalMs);
    if (ctx?.signal?.aborted) {
      releaseRender(keyHost, shape, at, now());
      return cancelled();
    }
    const r = await renderRung(id);
    const m = wallMeta.get(r);
    if (!walled.has(r) && m?.cls !== 'rate-limit') {
      releaseRender(keyHost, shape, at, now());
      if (r.fetchStatus === 'ok') recordSuccess(keyHost, shape, now(), id, fp);
      return withNote(r, rungNote(id));
    }
    if (m?.cls === 'rate-limit') return rateLimited(m, at);
    recordWall(keyHost, shape, now(), cls, id, false, { status: m?.status, cfMitigated: m?.cfMitigated });
  }

  if (!canShowWindow()) {
    // A challenge is solvable: the server is just the wrong place to solve it.
    if (cls === 'challenge') {
      return {
        ...first,
        error:
          'a bot check was returned instead of page content, and there is no display here to open the ' +
          'window a human clears it in. Clear it from a machine with a screen using session_solve_challenge. ' +
          SOLVE_PERMISSION_HINT,
      };
    }
    // Anything else: no window is possible here. The first failed pass rests the key
    // (cooldownMs); a second one after that rest is the window budget spent: exhausted.
    const pass = failedPassNoWindow(keyHost, shape, now(), budgets.cooldownMs);
    return pass.next === 'rest' ? cooldownResult(opts, pass.until, 'no-display') : exhaust(cls, 'no-display', meta?.vendor);
  }
  // The day's windows for this host, reserved before one opens (a window already up
  // in this server is joined, never a new one).
  // Counted in the HOSTNAME's file, whatever the port: windows are per host (DESIGN
  // §7.1), and a caller cycling ports must not get a window budget per port.
  // Across processes too (O5): another server's window for this host, marked on disk,
  // is joined the way this server's own is, with no window and no budget spent.
  let marker: WindowMarker | undefined;
  const windowAt = now();
  if (!solving.has(wall)) {
    marker = takeWindowMarker(host, now(), WALL_WINDOW_MS);
    if (!marker.taken) return { ...first, fetchStatus: 'awaiting-human', error: awaitingHumanAdvice(host, wall, WALL_WINDOW_MS) };
    if (!reserveWindow(host, windowAt, budgets.windowsPerHostPerDay)) {
      marker.release();
      return exhaust(cls, 'windows-spent', meta?.vendor);
    }
  }
  const releaseMarker = () => {
    if (marker?.taken) marker.release();
  };

  // The capture gets no `progress`: its own heartbeat would keep this call open for as
  // long as the window is, which is the hang this bound exists to end. This call
  // heartbeats only for the wait it does itself.
  const notify = seams.notify ?? notifyWallWindow;
  const stop = startHeartbeat(ctx, `bot wall at ${host}`, wallHeartbeat);
  let waited: WallWait;
  // A 429 in the window's real Chrome, counted like any other (rateLimited): exhausted when it was the last one allowed.
  let windowRateLimit: FetchResult | undefined;
  // A host with its own identity (a rule, or learned after two walled fetches)
  // solves in its kept `wall-<host>` profile; any other host in a throwaway one.
  const identity = isIdentityHost(rules, opts.url, now()) ? wall : undefined;
  const open = async () => {
    if (openWindow) return openWindow({ identity });
    // The name, not the url: a query string can carry a token, and stderr is a log.
    log(`${wall}: bot wall; opening a window for the human to clear it`);
    const quiet = await openQuietly();
    const notice = new WallNotice(host, notify, quiet);
    notices.set(wall, notice);
    try {
      return await solveChallenge(wall, opts.url, { trust: ctx.trust }, undefined, WALL_WINDOW_MS, undefined, { ...(identity ? { identity } : {}), harvest: true, quiet });
    } finally {
      notices.delete(wall);
      notice.end();
    }
  };
  try {
    waited = await awaitWallSolve(
      wall,
      // The real Chrome's outcome is recorded as it arrives, even after this fetch
      // stopped waiting: refused is a learned policy for this kind of path (no
      // request, no window, for a week); a 429 rests the key a minute and is never
      // a policy. The window itself was already counted against the day's budget.
      // The marker goes when the window ends, on every path: cleared, closed, refused, thrown.
      () =>
        Promise.resolve()
          .then(open)
          .then((r) => {
            if (r.refusedInRealBrowser === 'blocked') setPolicy(opts.url, now(), fp);
            else if (r.refusedInRealBrowser === 'rate-limited') windowRateLimit = rateLimited({ status: 429 });
            else if (r.timedOut) releaseWindow(host, windowAt, now());
            return r;
          })
          .finally(releaseMarker),
      seams.boundMs,
    );
  } finally {
    stop();
  }
  // A fetch that finds the window already up nudges the human again: the first
  // notice may have gone by while they were away. Throttled per host, so a
  // research run fanning out over one walled site does not stack them up.
  if (waited.state === 'busy') {
    const notice = notices.get(wall);
    if (notice) notice.again();
    else notify(host, {});
  }
  // Got its page within the bound: not one of the fetches still waiting.
  if (waited.state === 'done') settledFetch(wall);
  if (waited.state !== 'done') {
    return {
      ...first,
      fetchStatus: 'awaiting-human',
      error: awaitingHumanAdvice(host, wall, WALL_WINDOW_MS),
    };
  }
  const solved = waited.result;
  if (windowRateLimit?.wallState === 'exhausted') return windowRateLimit;
  if (solved.refusedInRealBrowser) {
    return withSearch({
      ...first,
      fetchStatus: 'blocked',
      error:
        'a bot check was returned instead of page content. ' +
        (solved.refusedInRealBrowser === 'rate-limited'
          ? REFUSED_RATE_LIMITED_ADVICE
          : refusedInRealBrowserAdvice(dataPath)),
    }, cls, host, meta?.vendor);
  }
  if (!solved.ok) {
    return withSearch({
      ...first,
      error:
        `a bot check was returned instead of page content; a window opened for the human to clear it, ` +
        `and it ${solved.cancelled ? 'was closed before the wall cleared' : 'ended without clearing it'}. ` +
        'Retry web_fetch to open it again.',
    }, cls, host, meta?.vendor);
  }
  // The retry with what the human earned is a render of this key like any other.
  // human-harvest (O5): the page the window itself showed once it cleared, read
  // before it closed (session.ts harvestOf), made into a result by the same code as a
  // render, so its text and title stay inside the untrusted envelope. Used only when
  // the replay cannot read the page; never a winner, never stored.
  const harvested = (): FetchResult | undefined => {
    const h = harvestOf(solved);
    if (!h) return undefined;
    const asked = canonicalUrl(opts.url);
    const { result } = pageResult(h.html, h.status, {}, asked, asked, opts);
    return walled.has(result) || result.fetchStatus !== 'ok' ? undefined : withNote(result, HARVEST_NOTE);
  };
  const retryAt = now();
  if (reserveRender(keyHost, shape, retryAt, budgets.attemptsPerKeyPerDay) !== 'ok') return harvested() ?? exhaust(cls, 'attempts-spent', meta?.vendor);
  // The `wall-<host>` file is kept even when this retry is walled too: it is what a
  // real browser earned, it does no harm, and other paths on the host may read with
  // it (Reddit's HTML listings do, its .json does not).
  const retry = await once({ ...opts, session: wall }, solvedStillWalledAdvice(dataPath), ctx);
  if (!walled.has(retry)) {
    releaseRender(keyHost, shape, retryAt, now());
    // The rung that rendered is baseline with the human's clearance: a human rung is
    // never a winner the walk could start at.
    if (retry.fetchStatus === 'ok') recordSuccess(keyHost, shape, now(), 'baseline', fp);
    return withNote(retry, `bot wall cleared by the human; saved as "${wall}" for later fetches`);
  }
  recordWall(keyHost, shape, now(), cls, 'human-window', false);
  // A real browser got the page and this one was refused right after: every
  // correction this server has is spent for this host and kind of path.
  return harvested() ?? exhaust(cls, 'solved-still-walled', meta?.vendor);
}

/**
 * wall_report's verification read (O6, security F1-1; O8): one plain render in a separate
 * short-lived browser. Every request the page's own target sends, each redirect hop
 * included, is paused and judged on its own host before it is sent (holdRequests): one
 * to a refused site (the walled site, and hosts whose keys web_fetch stopped for; an IP
 * literal or a trailing-dot spelling alike) is failed unsent. No sub-frame is loaded,
 * and no service worker runs. A dedicated or shared worker's own requests are outside
 * that pause: they keep the first-hop route and the resolver rule (DNS names only). No
 * gate, no ladder, no window, nothing learned. `touched` is true when a main-frame
 * navigation went toward a refused site: the caller does not count that read.
 */
export async function verificationRead(
  url: string,
  refuse: (hostname: string, url?: URL) => boolean,
  refuseNames: readonly string[],
): Promise<{ result: FetchResult; touched: boolean; otherChannel: boolean }> {
  const launch: RungLaunch = { rung: 'baseline', gpu: false, refuse, refuseNames };
  // Its own cache key: a plain read of the same URL elsewhere is never reused for it.
  const result = await fetchOnce({ url, linkScope: 'outbound' }, undefined, undefined, launch);
  return { result, touched: launch.leftSite === true, otherChannel: launch.otherChannel === true };
}

/** Said on a result read from the human's own window (human-harvest, O5; the user's Q4 decision). Constant server text. */
export const HARVEST_NOTE = "read from the human's window";

/** Said on a result a correction other than baseline read. Constant text: the rung id is an enumerated label. */
function rungNote(id: RungId): string {
  return `read on the "${id}" bot-wall correction (a separate short-lived browser), which this host is now remembered to need`;
}

/**
 * Said on a `blocked` result whose wall reads as bot detection (DESIGN §9a): the
 * agent searches before it proposes a fix or a report. Constant server text.
 */
export const FINGERPRINT_SEARCH_ADVICE =
  'This wall reads as bot detection (a fingerprint check). Before you propose a fix or a bug report you MUST run ' +
  'your own web search on it (the suggested query is in `searchQuery`) and read the top results with web_fetch; ' +
  'to report it, call wall_report({host, findings}) with what you found.';

/** A `fingerprint`-class `blocked` result carries the search the agent must run first, and says so. */
function withSearch(r: FetchResult, cls: WallClass, host: string, vendor?: string): FetchResult {
  if (cls !== 'fingerprint' || r.fetchStatus !== 'blocked' || r.wallState) return r;
  return { ...r, error: `${r.error ?? ''} ${FINGERPRINT_SEARCH_ADVICE}`.trim(), searchQuery: searchQueryFor(host, cls, vendor) };
}

/** The class last seen on a key, for a result built without a render. */
function gateClass(host: string, shape: string, now: number): WallClass {
  const read = readHostState(host, now, WALL_VENDOR_LABELS);
  return (!read.corrupt && read.state.keys[shape]?.lastClass) || 'unknown-wall';
}

/** Said when a host's learned wall state cannot be read. Constant text. */
const CORRUPT_STATE_ADVICE =
  "This server's record of the walls at this host could not be read, so no window opens and nothing else is " +
  'tried today; the record is replaced a day after it was last written.';

/** A result for a fetch that sent nothing: built from the URL asked for and server text only. */
function quietResult(opts: FetchOptions, error: string, extra: Partial<FetchResult>): FetchResult {
  return { ...errorResult(canonicalUrl(opts.url), 'blocked', error, opts.links), ...extra };
}

/**
 * A key under a policy: a wall rule, or a real Chrome refused too (learned, or a
 * record from before the learned store). No request was sent. Constant text.
 */
function policyResult(opts: FetchOptions, source: 'rule' | 'learned' | 'legacy', advice?: AdviceId): FetchResult {
  const dataPath = isDataPath(opts.url);
  const error =
    source === 'rule'
      ? 'No request was sent: a wall rule says this site refuses this kind of path to every anonymous browser, and no ' +
        'clearance will fix that, so do not retry or re-solve. ' +
        (advice === 'html-page-or-login' || (!advice && dataPath) ? DATA_PATH_ALTERNATIVE : '') +
        LOGIN_ALTERNATIVE
      : `No request was sent. ${refusedRememberedAdvice(dataPath)}`;
  return quietResult(opts, error, { wallState: 'policy' });
}

/**
 * What web_fetch returns for a URL whose key it has stopped for (exhausted or policy),
 * or undefined: the same result fetchUrl's gate gives, from the same builders, so
 * browser_* navigation (src/index.ts, O9) says it in the same words. Reads the store
 * only: writes nothing and spends no budget. A `cooldown` is not a stop here.
 */
export function stoppedKeyResult(url: string): FetchResult | undefined {
  const rules = loadRuleSet();
  const gate = gateFor(url, Date.now(), rules, fingerprintKey(rules));
  if (gate.kind === 'policy') return policyResult({ url }, gate.source, gate.advice);
  if (gate.kind === 'exhausted') return exhaustedResult({ url }, gate.exhausted);
  return undefined;
}

/**
 * A key whose corrections are all spent (DESIGN §7.3). Built only from what was
 * stored, so every fetch until `until` gets the same bytes, and nothing was sent.
 * Constant server text, with the stored date and enumerated labels only.
 */
export function exhaustedResult(opts: FetchOptions, ex: Exhausted): FetchResult {
  const key = wallKeyOf(opts.url);
  const dataPath = isDataPath(opts.url);
  const alternatives = (dataPath ? DATA_PATH_ALTERNATIVE : '') + LOGIN_ALTERNATIVE;
  const why: Record<ExhaustReason, string> = {
    'solved-still-walled': solvedStillWalledAdvice(dataPath),
    'windows-spent': `The windows a human may be asked to clear it in today are used up. ${alternatives}`,
    'no-display':
      'There is no display here to open the window a human clears it in, and this wall is not a challenge a ' +
      `window can clear. ${alternatives}`,
    'attempts-spent': `The renders allowed for this host and kind of path today are used up. ${alternatives}`,
    'rate-limited':
      `The site answered with a rate limit (HTTP 429, a Retry-After, or a 503) ${RATE_LIMITS_TO_EXHAUST} times in a row ` +
      `within a day, each after the wait it asked for, so waiting is not working either. ${alternatives}`,
  };
  const until = new Date(ex.until).toISOString();
  const error =
    'e2e-proof-mcp tried every correction it has for this site and was still refused. Do not retry this host and ' +
    `kind of path until ${until}: until then every fetch of it returns this at once, with no request and no window. ` +
    `${why[ex.reason]} ` +
    'You MUST first run your own web search on this wall (the suggested query is in `searchQuery`) and read the top ' +
    'results with web_fetch. Then ask the user to file a bug report: call wall_report({host, findings}) with the URLs ' +
    'you read and one line each on what they say; it returns the report text and where the user files it. ' +
    resetSentence(key?.host);
  return quietResult(opts, error, {
    wallState: 'exhausted',
    retryAt: until,
    searchQuery: searchQueryFor(refusalKey(opts.url)?.host ?? '', ex.cls, ex.vendor),
  });
}

/**
 * How the user resets a key (O6): wall_rules or the walls CLI. The host is named only
 * when its store name is the plain hostname and port (hostFileName), never a hash, so
 * nothing odd from a URL lands in this server text. Reset keeps the day's render and
 * window counts, so it never reopens an endless loop.
 */
function resetSentence(host: string | undefined): string {
  const name = host && !hostFileName(host).startsWith('_h-') ? host : '<host>';
  return (
    `To reset it, the user can run \`e2e-proof-mcp walls reset ${name}\` or you can call ` +
    `wall_rules({action: "reset", host: "${name}"}); the day's render and window limits still hold after a reset.`
  );
}

/** A key resting until `until`: a rate limit, its day's renders spent, or a failed pass with no window possible. Nothing was sent. Constant text. */
function cooldownResult(opts: FetchOptions, until: number, why: 'rate-limit' | 'rest' | 'no-display'): FetchResult {
  const at = new Date(until).toISOString();
  const head: Record<typeof why, string> = {
    'rate-limit':
      'the site is rate-limiting this browser (HTTP 429, a Retry-After, or a 503): a rate limit, not a wall a human ' +
      `can clear. No window opened. web_fetch sends nothing to this host and kind of path until ${at}; retry after that.`,
    rest:
      'this host and kind of path walled every render web_fetch may spend on it today. No window opened. web_fetch ' +
      `sends nothing to it until ${at}; retry after that.`,
    'no-display':
      'a bot check was returned instead of page content, and there is no display here to open the window a human ' +
      `clears it in. web_fetch sends nothing to this host and kind of path until ${at}; after that it tries once ` +
      'more, and if that is refused too it stops for 7 days.',
  };
  return quietResult(opts, `${head[why]} ${resetSentence(wallKeyOf(opts.url)?.host)}`, { wallState: 'cooldown', retryAt: at });
}

/**
 * What a caller is told while a window waits on the human: the `error` of an
 * 'awaiting-human' result. Written for an agent that may be a background subagent
 * with no human of its own to ask, so it says what not to do (drop the source) as
 * plainly as what to do. gs1uk.org, 2026-11-25: a walled page reported as content
 * was dropped from a research run, and the user never saw the window.
 *
 * Server-authored only: `host` and `wall` are a hostname, of the URL the caller asked
 * for or of the site it redirected to (landedElsewhere), never a path or page text, since
 * this lands outside the quarantine. The result's own `url` already names that host there.
 */
export function awaitingHumanAdvice(host: string, wall: string, windowMs: number): string {
  const hours = windowMs / 3_600_000;
  const open =
    hours >= 1
      ? `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hour${hours === 1 ? '' : 's'}`
      : `${Math.round(windowMs / 60_000)} minutes`;
  return (
    `A bot check at ${host} is waiting for the user to solve it in a Chrome window on their computer (it may be off screen: the ` +
    `desktop notice's "Show the window" brings it up; it stays open up to ${open}). Do NOT drop this source: report this URL to your parent agent or the user, and retry ` +
    'web_fetch later, or once the user says it is cleared. The clearance is saved as ' +
    `"${wall}" and the retry reads with it.`
  );
}

/**
 * The retry right after the human's window saved is walled again. That is not a
 * clearance that lapsed: a real Chrome just got the page, so the site refuses THIS
 * headless browser on this page, and no clearance changes that. MEASURED 2026-11-24
 * 06:20Z on eBay /itm/ pages: the human's Chrome loaded them with no challenge, the
 * window saved within seconds, the retry got the "SORRY" page and the caller was told
 * the clearance "may have lapsed"; the same page read fine with web_fetch session:'ebay'.
 *
 * Server-authored only, with nothing from the URL in it: this text lands outside
 * the quarantine.
 */
export function solvedStillWalledAdvice(dataPath = false): string {
  return (
    'A window opened, the page loaded in a real browser and its clearance was saved, but this headless ' +
    'browser was refused again with that clearance: the site turns away this browser on this page, and ' +
    'no clearance will fix that, so do not retry or re-solve. ' +
    `This is remembered for this host and kind of path for ${REFUSAL_DAYS} days: later fetches of it return ` +
    '"blocked" at once and open no window. ' +
    (dataPath ? DATA_PATH_ALTERNATIVE : '') +
    LOGIN_ALTERNATIVE
  );
}

/**
 * A fetch that met a live refusal record (src/wall-refusals.ts) and so opened no
 * window. Server-authored only, with nothing from the URL in it: this text lands
 * outside the quarantine.
 */
export function refusedRememberedAdvice(dataPath = false): string {
  return (
    'No window was opened: on an earlier fetch this site refused this kind of path even after a real ' +
    'browser was brought in (the human\'s real Chrome window was refused too, or this headless browser was ' +
    'refused right after the human cleared the bot check), and no clearance will fix that, so do not ' +
    `retry or re-solve. This is remembered for up to ${REFUSAL_DAYS} days. ` +
    (dataPath ? DATA_PATH_ALTERNATIVE : '') +
    LOGIN_ALTERNATIVE
  );
}

/**
 * The window's real Chrome was refused too (challengeVerdict in session.ts): the
 * site turns this kind of path away from every anonymous browser, not just this
 * headless one. Server-authored only, with nothing from the URL in it: this text
 * lands outside the quarantine.
 */
export function refusedInRealBrowserAdvice(dataPath = false): string {
  return (
    'A window opened and the site refused the real Chrome in it too (HTTP 403 with no challenge to solve), ' +
    'so this is the site\'s policy for this kind of path, not a wall a human can clear: no clearance will fix ' +
    'that, so do not retry or re-solve. ' +
    `This is remembered for this host and kind of path for ${REFUSAL_DAYS} days: later fetches of it return ` +
    '"blocked" at once and open no window. ' +
    (dataPath ? DATA_PATH_ALTERNATIVE : '') +
    LOGIN_ALTERNATIVE
  );
}

/** A 429 in the window's real Chrome: a rate limit, which passes, so nothing is remembered. Constant text. */
const REFUSED_RATE_LIMITED_ADVICE =
  'A window opened and the site answered HTTP 429 (too many requests) to the real Chrome in it too: a rate ' +
  'limit, not a wall a human can clear. No refusal was remembered; web_fetch rests this kind of path for a ' +
  'minute, so wait a while (minutes, not seconds) before retrying this host.';

const REFUSAL_DAYS = REFUSAL_TTL_MS / 86_400_000;

/**
 * For a data path (.json, .rss, .xml, .atom): the HTML page of the same thing is a
 * different kind of path, and may read where the data path cannot. MEASURED
 * 2026-12-03 on www.reddit.com: /r/mcp/search.json walled after a solve, while the
 * HTML search and listing pages read with the same clearance.
 */
const DATA_PATH_ALTERNATIVE =
  'This URL is a data path (.json, .rss, .xml or .atom): fetch the HTML page of the same listing or search ' +
  'instead, which may read with the saved clearance; a page that lists posts returns one entry per post. ';

const LOGIN_ALTERNATIVE =
  'A logged-in session may get through: capture one with session_login({name, loginUrl}) and read with ' +
  'web_fetch({url, session: name}).';

/**
 * The page a wall was read on, when a redirect took the render to another site: neither
 * the asked host nor a parent or child of it, which a window already follows
 * (session.ts challengeCleared). Not a detour to a challenge vendor's own host, which
 * sends the browser back once solved: that wall is the asked site's. Told by a challenge
 * path, or by the asked host named in the landed URL's query as the way back.
 */
export function landedElsewhere(asked: string, at: string | undefined): { url: string; key: NonNullable<ReturnType<typeof wallKeyOf>> } | undefined {
  if (!at || !URL.canParse(at) || !/^https?:$/.test(new URL(at).protocol)) return undefined;
  if (sameSiteLine(canonicalHost(new URL(at).hostname), canonicalHost(new URL(asked).hostname))) return undefined;
  if (wallUp(at, '') || namesHost(new URL(at).searchParams, new URL(asked).hostname)) return undefined;
  const key = wallKeyOf(at);
  return key && { url: at, key };
}

const namesHost = (params: URLSearchParams, host: string): boolean => [...params.values()].some((v) => v.toLowerCase().includes(host));

/** Results that rendered a bot wall. A set, not a field: it never reaches the model. */
const walled = new WeakSet<FetchResult>();

/**
 * What the classifier made of a result (extract.ts classifyWall): an enumerated
 * class, the site's Retry-After (parsed to a number before any use) and a vendor
 * label from wallVendor's own table. Kept beside the result, never on it, so none
 * of it reaches the model.
 */
interface WallMeta {
  cls?: ReturnType<typeof classifyWall>;
  retryAfter?: string;
  vendor?: string;
  /** The main-frame HTTP status, and whether a `cf-mitigated` header came (never its value): for wall_report. */
  status?: number;
  cfMitigated?: boolean;
  /** Where the walled HTML was read: another site than the asked one after a redirect (landedElsewhere). */
  at?: string;
}
const wallMeta = new WeakMap<FetchResult, WallMeta>();
/** The main-frame HTTP status a rendered page answered with, beside the result as wallMeta is: rediscovery follows a 403, 404 or 410 (fetchUrl). */
const answered = new WeakMap<FetchResult, number>();

/** How long a fetch waits on a window it opened before returning "a window is waiting". */
export const WALL_WAIT_MS = 90_000;
/**
 * How long that window stays open unattended on stdio. Its capture's own deadline,
 * so the capture's cleanup closes Chrome and nothing else has to track it. The HTTP
 * surfaces keep their 300s cap (resolveHumanWait).
 *
 * One hour (the user, 2026-12-23: windows were left open for hours; each holds over
 * 1 GB). It was four, so that unattended research kept its page (2026-11-25); that still
 * holds, since a window that runs out unattended is given back to the day's budget
 * (releaseWindow) and the next fetch opens another. Only the window waits that long;
 * each fetch still waits WALL_WAIT_MS. The window is a 'solve' browser in
 * src/lifetime.ts, so it is never idle-closed or made room for, and it is closed with
 * its server: it never outlives the session that opened it.
 */
export const WALL_WINDOW_MS = 3_600_000;

/** Test seams for fetchUrl's wall handling. */
export interface WallSeams {
  /** Replaces WALL_WAIT_MS. */
  boundMs?: number;
  /** Replaces notifyWallWindow. */
  notify?: Notify;
  /** Replaces Date.now() for the learned wall state (src/wall-ladder.ts). */
  now?: number;
  /** Replaces the pause between two renders of a walled host (minIntervalMs). */
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the clock the automatic ladder's wall-clock budget (autoMsPerFetch) is read from. */
  tick?: () => number;
  /** Overrides whether a rung can run here (the `gpu` rung without a GPU on the test host). */
  rungAvailable?: (id: RungId) => boolean | undefined;
}

function wallHeartbeat(what: string, elapsedMs: number): string {
  return (
    `${what} — waiting for the human (${Math.round(elapsedMs / 1000)}s of ` +
    `${WALL_WAIT_MS / 1000}s); after that the fetch returns and the window stays open.`
  );
}

/** One window per host. The promise never rejects (see awaitWallSolve). */
const solving = new Map<string, Promise<LoginResult>>();

/**
 * The windows waiting on the human, for browser_status. Kept beside `solving`
 * rather than read off it, since a promise says nothing about when it started or
 * who met it. A cleared one stays listed for CLEARED_LISTED_MS, so an agent
 * polling for it sees "cleared, retry now" rather than the entry just vanishing;
 * a cancelled or failed one goes at once, since there is nothing left to wait on.
 */
interface PendingWall {
  openedAt: number;
  lastFetchAt: number;
  fetches: number;
  clearedAt?: number;
}
const pending = new Map<string, PendingWall>();
const CLEARED_LISTED_MS = 10 * 60_000;

/** A fetch that met the window was answered in the same call: it waits on nothing now. */
function settledFetch(wall: string): void {
  const p = pending.get(wall);
  if (p && p.fetches > 0) p.fetches -= 1;
}

export interface PendingWallRow {
  host: string;
  /** The saved clearance a retry reads with. */
  session: string;
  openedAt: string;
  /** Seconds the human has been waited on: until now, or until they cleared it. */
  waitingSec: number;
  lastFetchAt: string;
  cleared: boolean;
  clearedAt?: string;
  /** Fetches that came back 'awaiting-human' on this window (or are in their wait now): each should be retried. */
  fetchesWaiting: number;
}

/** This server's bot-wall windows, oldest first. `now` is injectable for tests. */
export function pendingWalls(now = Date.now()): PendingWallRow[] {
  const rows: PendingWallRow[] = [];
  for (const [wall, p] of pending) {
    if (p.clearedAt !== undefined && now - p.clearedAt > CLEARED_LISTED_MS) {
      pending.delete(wall);
      continue;
    }
    rows.push({
      host: wall.slice(WALL_SESSION_PREFIX.length),
      session: wall,
      openedAt: new Date(p.openedAt).toISOString(),
      waitingSec: Math.round(((p.clearedAt ?? now) - p.openedAt) / 1000),
      lastFetchAt: new Date(p.lastFetchAt).toISOString(),
      cleared: p.clearedAt !== undefined,
      ...(p.clearedAt !== undefined ? { clearedAt: new Date(p.clearedAt).toISOString() } : {}),
      fetchesWaiting: p.fetches,
    });
  }
  return rows.sort((a, b) => a.openedAt.localeCompare(b.openedAt));
}

export type WallWait =
  /** A window for this host was already open; nothing new was started. */
  | { state: 'busy' }
  /** A window was opened and is still up after the bound. */
  | { state: 'waiting' }
  | { state: 'done'; result: LoginResult };

/**
 * Open the window for `wall` unless one is already up, and wait at most `boundMs`
 * for it. The solve keeps running past the bound. It cannot reject: nothing awaits
 * it by then, and an unhandled rejection would take the server down. `open` is
 * injected so the bound is testable without a browser.
 */
export function awaitWallSolve(
  wall: string,
  open: () => Promise<LoginResult>,
  boundMs = WALL_WAIT_MS,
): Promise<WallWait> {
  if (solving.has(wall)) {
    const p = pending.get(wall);
    if (p) {
      p.fetches += 1;
      p.lastFetchAt = Date.now();
    }
    return Promise.resolve({ state: 'busy' });
  }
  const opened = Date.now();
  const entry: PendingWall = { openedAt: opened, lastFetchAt: opened, fetches: 1 };
  pending.set(wall, entry);
  const p = Promise.resolve()
    .then(open)
    .catch((err): LoginResult => ({
      name: wall,
      path: '',
      capturedAt: new Date().toISOString(),
      mode: 'challenge',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }))
    .then((result) => {
      // Only this window's entry: a later one for the same host replaces it.
      if (pending.get(wall) === entry) {
        if (result.ok) entry.clearedAt = Date.now();
        else pending.delete(wall);
      }
      return result;
    })
    .finally(() => solving.delete(wall));
  solving.set(wall, p);
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<WallWait>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'waiting' }), boundMs);
    timer.unref();
  });
  return Promise.race([p.then((result): WallWait => ({ state: 'done', result })), bound]).finally(() =>
    clearTimeout(timer),
  );
}

type ExecFileLike = (
  file: string,
  args: string[],
  opts: { timeout: number; signal?: AbortSignal; killSignal?: NodeJS.Signals },
  done: (err: Error | null, stdout?: string) => void,
) => { on?(event: 'error', fn: () => void): unknown; unref?(): void };

/**
 * The least time between two notices for one host. A fetch that finds the window
 * already open re-notifies (the first notice may have gone by while the human was
 * away), and a research run can send dozens of fetches to one walled site.
 */
export const WALL_NOTIFY_EVERY_MS = 5 * 60_000;
const lastNotice = new Map<string, number>();

/**
 * Tell the human a window is waiting, since the fetch that opened it may be running
 * unattended. Fire-and-forget: argv only, never a shell; skipped without a display
 * or without notify-send; never throws and never delays the fetch. The
 * 'awaiting-human' tool result is the signal for everyone else.
 *
 * Critical urgency, which notification daemons keep on screen until dismissed (the
 * freedesktop spec: critical notices should not expire on their own): the human
 * this is for is away. Linux only, as before: no notice is sent on macOS or Windows.
 *
 * At most one per host per WALL_NOTIFY_EVERY_MS, unless `force` (a window just
 * opened). Only a notice actually sent starts the clock, so a skipped one (no
 * display) never uses up the slot. Returns whether it sent.
 */
export function notifyWallWindow(
  host: string,
  deps: {
    execFile?: ExecFileLike;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    now?: number;
    force?: boolean;
    /** Adds a "Show the window" action that runs this. The notice then stays until answered or `signal`. */
    show?: () => void;
    signal?: AbortSignal;
  } = {},
): boolean {
  const env = deps.env ?? process.env;
  if ((deps.platform ?? process.platform) !== 'linux') return false;
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  const now = deps.now ?? Date.now();
  const last = lastNotice.get(host);
  if (!deps.force && last !== undefined && now - last < WALL_NOTIFY_EVERY_MS) return false;
  lastNotice.set(host, now);
  try {
    const child = (deps.execFile ?? (execFile as unknown as ExecFileLike))(
      'notify-send',
      [
        '--app-name=e2e-proof-mcp',
        '--urgency=critical',
        // "default" is also what a click on the notice itself sends.
        ...(deps.show ? ['--action=default=Show the window'] : []),
        // The host comes from a URL: never let one that starts with "-" read as an option.
        '--',
        `${host} needs you: a research fetch is waiting on a bot check`,
        'Solve it in the window e2e-proof-mcp opened. The fetch reuses the clearance once it is cleared.',
      ],
      // SIGINT makes a waiting notify-send take its notice down.
      deps.show ? { timeout: WALL_WINDOW_MS, signal: deps.signal, killSignal: 'SIGINT' } : { timeout: 5_000 },
      // A missing notify-send or a failed send is not the fetch's business.
      (err, stdout) => {
        if (!err && stdout?.trim() === 'default') deps.show?.();
      },
    );
    child.on?.('error', () => {});
    child.unref?.();
  } catch {
    /* never the reason a fetch fails */
  }
  return true;
}

type Notify = (host: string, opts: { force?: boolean; show?: () => void; signal?: AbortSignal }) => unknown;

/**
 * What the human is told about one open window: at once when it opened in view, and
 * for a quiet one only if it has not cleared by itself within QUIET_GRACE_MS. A quiet
 * window's notice is taken down when the window ends, so none is left asking for a
 * wall that is gone.
 */
export class WallNotice {
  private sent = false;
  /** The quiet window's notice now on screen. */
  private live?: AbortController;
  private readonly timer?: NodeJS.Timeout;
  private readonly onExit = () => this.live?.abort();

  constructor(
    private readonly host: string,
    private readonly notify: Notify,
    private readonly quiet: QuietWindow | undefined,
    graceMs = QUIET_GRACE_MS,
  ) {
    if (!quiet) this.send(true);
    else {
      this.timer = setTimeout(() => this.send(true), graceMs);
      this.timer.unref();
      process.once('exit', this.onExit);
    }
  }

  private send(force: boolean): void {
    this.sent = true;
    if (!this.quiet) {
      this.notify(this.host, force ? { force } : {});
      return;
    }
    // One notice per window: the new one replaces the old, unless the throttle held it back.
    const next = new AbortController();
    if (this.notify(this.host, { force, show: this.quiet.show, signal: next.signal }) === false) return;
    this.live?.abort();
    this.live = next;
  }

  /** Another fetch met the same window. Says nothing while a quiet one may still clear by itself. */
  again(): void {
    if (this.sent) this.send(false);
  }

  end(): void {
    clearTimeout(this.timer);
    process.off('exit', this.onExit);
    this.live?.abort();
  }
}
const notices = new Map<string, WallNotice>();

/** The saved clearance for a host's wall. Per host, since that is what a clearance cookie covers. */
export function wallSessionName(url: string): string | undefined {
  try {
    // One clearance, one window budget and one identity per host, however it is spelled (canonicalHost).
    const host = canonicalHost(new URL(url).hostname);
    return host ? `${WALL_SESSION_PREFIX}${host}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a wall in front of a caller-named session means, and the two ways back in.
 * It used to say the session's "clearance may have lapsed", which sent the model
 * looking for a clearance a login session never had. MEASURED 2026-11-23 on eBay:
 * the login was good; headless reads had rewritten the session's Akamai and Radware
 * cookies, and eBay answered every search with its 403 "SORRY" page.
 *
 * Server-authored only. `wall` comes from the URL the caller asked for, never the
 * one the page redirected to, since this text lands outside the quarantine.
 * `canOpenWindow` is false where a sessionless fetch could not open the window
 * either (no ToolContext, no display), so the advice never promises one.
 */
export function sessionWallAdvice(session: string, wall: string | undefined, canOpenWindow: boolean): string {
  const name = JSON.stringify(session);
  const publicRead = canOpenWindow
    ? 'For a public page, retry web_fetch without `session`: that read uses the shared profile, opens a window ' +
      `for the human to clear the wall, and saves the clearance as ${wall ? `"${wall}"` : '"wall-<host>"'} for later fetches.`
    : 'For a public page, retry web_fetch without `session`; a wall there needs a window for the human, which ' +
      'cannot open from here (no display, or not the local surface), so clear it with session_solve_challenge on a machine with a screen. ' +
      SOLVE_PERMISSION_HINT;
  return (
    `Session ${name} was turned away by the site's bot manager. The login may still be good: this read ` +
    "replays the session's bot-manager cookies from a headless browser, and the site may have flagged them. " +
    'No window opens for a named session. To recover, capture it again with ' +
    `session_login({name: ${name}, loginUrl: <the site's sign-in page>, attach: true}), which signs in from ` +
    `e2e-proof-mcp's own Chrome profile for that name. ${publicRead}`
  );
}

/** A headed window needs a display; on Linux that is X or Wayland, elsewhere there always is one. */
function canShowWindow(): boolean {
  return process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * A copy of `r` with `note` added, carrying its wall marks (`walled`, `wallMeta`): a wall
 * with a note is still a wall of its key (O10 S3: the "had not finished loading" note
 * dropped them, so a wall that never finished loading was never counted).
 */
function withNote(r: FetchResult, note: string): FetchResult {
  const out = { ...r, note: r.note ? `${r.note}; ${note}` : note };
  if (walled.has(r)) walled.add(out);
  const meta = wallMeta.get(r);
  if (meta) wallMeta.set(out, meta);
  const status = answered.get(r);
  if (status !== undefined) answered.set(out, status);
  return out;
}

/**
 * One render + extract, no wall handling, holding a machine-wide render slot
 * (src/render-lane.ts) for exactly that long. Every page fetchUrl renders comes
 * through here, so the slot is released before a bot-wall wait (WALL_WAIT_MS and
 * the window are fetchUrl's, between two of these calls) and taken again for the
 * retry. A cache hit renders nothing and takes no slot.
 */
/** How a wall rung renders: a separate short-lived browser (src/browser.ts openRungContext). */
interface RungLaunch {
  rung: RungId;
  gpu: boolean;
  /** A user rule's headers, for the main-frame navigation to the rule's host only. */
  headers?: HeaderRule;
  /** The host's saved wall clearance. */
  storageState?: string;
  /** solve-profile (O4): render IN this identity profile, held to `host`'s site, instead of a fresh browser. */
  profileDir?: string;
  host?: string;
  /** headed-virtual (O5): the identity profile, headed on a private Xvfb (src/xvfb.ts). */
  virtual?: boolean;
  /** Set by the render: a main-frame navigation off the walled site was refused (or, with `refuse`, toward a refused site). */
  leftSite?: boolean;
  /** Set by a verification render that saw a worker, a WebSocket or a second page open (O8 R3): not counted. */
  otherChannel?: boolean;
  /** wall_report's verification read: hosts no request of the page may reach (holdRequests, openRungContext). */
  refuse?: (hostname: string, url?: URL) => boolean;
  refuseNames?: readonly string[];
}

/**
 * fetchUrl's per-hop gate (O8, O10): judged on every main-frame navigation request of a
 * render (each redirect hop, a script or meta navigation), the first included; a result
 * means "stop the render here". The first stop is kept in `hit`. Watched, not paused
 * (watchHops): the request it judges has usually been sent, and the stop lands about one
 * round trip later: 1 request in practice; at most 4 measured when the blocked server answers within ~10 ms (in-key redirect chain); never loops
 * (measured, botwall-o10 OUTPUT-S1b: a key answering in 0-10 ms got 2-3 requests in some runs,
 * from 20 ms up always 1).
 */
interface HopStop {
  judge: (hop: URL) => FetchResult | undefined;
  hit?: FetchResult;
  /** The first stop's landing record (recordLanding), written once the render is over. */
  landed?: () => void;
}

/**
 * A render whose page redirected onto a key web_fetch has stopped for (O8, O10): the render
 * was stopped at its first request there. Built from the URL asked for and constant text: the redirect target's host
 * was chosen by a page, so it is never named here (security O8 review R2a); wall_rules
 * list shows it, inside the untrusted envelope. wallState and retryAt are that key's.
 */
export function redirectStoppedResult(opts: FetchOptions, g: Exclude<Gate, { kind: 'open' }>): FetchResult {
  const until = g.kind === 'exhausted' ? g.exhausted.until : g.kind === 'cooldown' ? g.until : undefined;
  const state = g.kind === 'exhausted' ? 'given up on (exhausted)' : g.kind === 'policy' ? 'a refusal policy for' : 'resting';
  const error =
    `The page redirected to a host and kind of path web_fetch has ${g.kind === 'cooldown' ? 'paused' : 'stopped'} for ` +
    `(${state}${until !== undefined ? ` until ${new Date(until).toISOString()}` : ''}). The render stopped at the first request there: 1 request in practice; at most 4 measured when the blocked server answers within ~10 ms (in-key redirect chain); never loops. That ` +
    'host is not named here because a page chose it; wall_rules({action: "list"}) shows it. ' +
    (g.kind === 'exhausted'
      ? 'Before you ask the user for a bug report you MUST run your own web search on that wall and read the top results ' +
        'with web_fetch, then call wall_report({host, findings}) with that host.'
      : 'Do not retry this URL before then.');
  return quietResult(opts, error, { wallState: g.kind, ...(until !== undefined ? { retryAt: new Date(until).toISOString() } : {}) });
}

/**
 * A read outside fetchUrl's ladder (a caller-named session, a caller with no stdio trust, a
 * URL with no key): no gate on the asked URL, by design (D1), but its main-frame hops are
 * watched like every other render's (security O10 F1: a session read redirected onto an
 * exhausted key came back `ok`, its cookie written into the session, and an in-key chain
 * got 19 requests). A hop onto a key the stop guard stops (exhausted, policy) ends the read
 * with that key's result; only the asked URL's exact path is exempt, as the guard's own
 * allow entry. A resting key is not stopped here (the guard does not stop it either), and
 * nothing is written to the store: this read keeps no learned state.
 */
function guardedOnce(opts: FetchOptions, wallAdvice: string | undefined, ctx?: ToolContext): Promise<FetchResult> {
  let askedPath: string | undefined;
  let askedHost: string | undefined;
  try {
    const u = new URL(canonicalUrl(opts.url));
    askedPath = u.pathname;
    askedHost = wallKeyOf(u.href)?.host;
  } catch {
    /* no URL: nothing exempt */
  }
  const hops: HopStop = {
    judge: (hop) => {
      const k = wallKeyOf(hop.href);
      if (!k || (k.host === askedHost && hop.pathname === askedPath)) return undefined;
      const set = loadRuleSet();
      const g = gateFor(hop.href, Date.now(), set, fingerprintKey(set));
      return g.kind === 'exhausted' || g.kind === 'policy' ? redirectStoppedResult(opts, g) : undefined;
    },
  };
  return fetchOnce(opts, wallAdvice, ctx, undefined, hops).then((r) => hops.hit ?? r);
}

async function fetchOnce(opts: FetchOptions, wallAdvice?: string, ctx?: ToolContext, launch?: RungLaunch, stop?: HopStop): Promise<FetchResult> {
  const url = canonicalUrl(opts.url);
  const cached = cache.get(`${url}|links=${opts.links ? 1 : 0}|scope=${opts.linkScope ?? 'outbound'}|session=${opts.session ?? ''}${launch ? `|rung=${launch.rung}${launch.refuse ? "|verify" : ""}` : ''}`);
  if (cached) return cached;
  // ctx: a cancelled fetch leaves the render queue, and a long wait heartbeats.
  const { value, note } = await withRender('web_fetch', () => renderOnce(opts, wallAdvice, launch, stop), { signal: ctx?.signal, progress: ctx?.progress });
  if (!note) return value;
  // A copy, so the cached result does not carry this call's wait; still walled if it was (withNote).
  return withNote(value, note);
}

/**
 * One render + extract, no wall handling. `wallAdvice` replaces the default tail of
 * a session read's wall error (see sessionWallAdvice).
 */
async function renderOnce(opts: FetchOptions, wallAdvice?: string, launch?: RungLaunch, stop?: HopStop): Promise<FetchResult> {
  const url = canonicalUrl(opts.url);
  const linkScope: LinkScope = opts.linkScope ?? 'outbound';
  const cacheKey = `${url}|links=${opts.links ? 1 : 0}|scope=${linkScope}|session=${opts.session ?? ''}${launch ? `|rung=${launch.rung}${launch.refuse ? "|verify" : ""}` : ''}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  // Outbound exfiltration guards (ledger DEC-2026-07-29). A cache hit skips it: that URL already shipped, so there is
  // nothing left to prevent.
  const guard = guardOutbound(url, secretInventory());
  if (!guard.ok) {
    return errorResult(url, 'blocked', guard.reason ?? 'refused by the exfiltration guard', opts.links);
  }

  // Pick the render context. Anonymous → the shared persistent stealth profile.
  // Authenticated (opts.session) → that name's own read profile, seeded from its
  // storageState (browser.ts openSessionContext), so authed cookies live in their
  // own jar and never bleed into the shared scraping profile (the
  // storageState-isolation rule).
  //
  // Acquiring the page is inside the try: a browser that will not start is a
  // fetch failure like any other, and must come back as a FetchResult. It used
  // to throw past this function, breaking the never-throw contract and reaching
  // the model as a bare `Error in web_fetch:` with no fetchStatus.
  let page: Page;
  let cleanup: (() => Promise<void>) | undefined;
  // Whether a session read may write its jar back; set once the result is known.
  let keepJar = false;
  // Whether the navigation got an answer. A throw before that never reached the
  // site, so it may be 'unreachable'; a throw after it reached one.
  let stage: RenderStage = 'navigating';
  // What the classifier called an HTML page before a listing or a link index took
  // the place of its text (below). The jar write-back is decided on this, never on
  // the rewritten status: a sign-in page that also lists posts is still a sign-in.
  let classified: FetchStatus | undefined;
  // The stop guard (O9, src/stop-guard.ts): this render's requests to a stopped key are blocked, but the accepted gaps.
  let stopGuard: StopGuard | undefined;
  // Where the page ended, read before the guard leaves it (quiet) for the jar write-back.
  let landedUrl: string | undefined;
  // fetchUrl's per-hop gate, watching this render's main-frame navigations (O10).
  let hopWatch: { hit: () => boolean } | undefined;
  // A caller-named session read's main frame sent through a sign-in step on the way (watchSignInHops).
  let signInHops: { seen: () => boolean } | undefined;
  try {
    if (launch) {
      // A wall rung: its own short-lived browser, never the shared profile, closed
      // with the page. Nothing is written back from it.
      const rung = await openRungContext({
        gpu: launch.gpu,
        storageState: launch.storageState,
        profileDir: launch.profileDir,
        host: launch.host,
        virtual: launch.virtual,
        refuse: launch.refuse,
        refuseNames: launch.refuseNames,
      });
      cleanup = () => {
        if (rung.leftSite?.()) launch.leftSite = true;
        return rung.close();
      };
      page = await rung.context.newPage();
      if (launch.refuse) {
        // wall_report's verification read: every request is judged on its own URL before it is sent.
        const refuse = launch.refuse;
        // Script is off in this browser (openRungContext); should any of these open anyway, the read is not counted.
        const channel = () => {
          launch.otherChannel = true;
        };
        page.on('worker', channel);
        page.on('websocket', channel);
        page.on('popup', channel);
        rung.context.on('page', (p) => p !== page && channel());
        await holdRequests(page, (hop, kind) => {
          if (!/^https?:$/.test(hop.protocol)) return false;
          // A sub-frame is never loaded: a verification read needs the page's own text, and a
          // frame in another process is a target this pause does not see.
          if (kind === 'frame') return true;
          const refused = refuse(canonicalHost(hop.hostname).replace(/^\[|\]$/g, ''), hop);
          if (refused && kind === 'main') launch.leftSite = true;
          return refused;
        });
      } else if (launch.headers) await routeRuleHeaders(page, url, launch.headers, stop);
    } else if (opts.session) {
      const file = sessionFilePath(opts.session);
      if (!fs.existsSync(file)) {
        return errorResult(url, 'blocked', `session "${opts.session}" not found — capture it with session_login first`, opts.links);
      }
      // Session domain scoping (DEC-2026-07-29): a captured identity may only be
      // replayed against its own registrable domains, so an injected page cannot
      // get an authenticated context pointed at an attacker host. Reading the
      // artifact here also gives a corrupt one a clean refusal instead of letting
      // newContext() throw past fetchUrl's never-throw contract.
      let state: unknown;
      try {
        state = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return errorResult(url, 'blocked', `session "${opts.session}" is unreadable or corrupt — recapture it with session_login`, opts.links);
      }
      if (!sessionAllowsUrl(state, url)) {
        return errorResult(
          url,
          'blocked',
          `refused: session "${opts.session}" holds no identity for this URL's domain. ` +
            'A captured session is only replayed against the site it was captured on — ' +
            'fetch this URL without the session parameter.',
          opts.links,
        );
      }
      // The session's own persistent read profile, or an ephemeral browser when
      // that cannot be had (openSessionContext). Either way a jar of its own.
      const session = await openSessionContext(opts.session, file);
      // Registered before the page exists: if newPage throws, the catch below
      // still has something that closes this browser.
      cleanup = () => session.close();
      const context = session.context;
      page = await context.newPage();
      cleanup = async () => {
        // Rolling session write-back (writeBackSessionJar), only after a read that
        // came back as content (jarWorthKeeping): a logged-out jar, or one a bot
        // wall just rewrote, must never overwrite the captured one. A read that
        // threw never sets `keepJar` at all. Nor after a chain through a sign-in step,
        // seen up to this moment, not only up to the read (watchSignInHops).
        try {
          const landed = landedUrl ?? page.url();
          if (keepJar && !signInHops?.seen() && !looksLikeSignIn(landed)) await writeBackSessionJar(context, file, session.profile);
        } catch {
          /* write-back is best-effort; the read result is unaffected */
        }
        await session.close();
      };
    } else {
      // Held from before the launch until the page is closed, so the shared
      // context's idle close (src/lifetime.ts) can never land mid-fetch.
      const release = useStealthContext();
      cleanup = async () => release();
      const context = await getStealthContext();
      page = await context.newPage();
      cleanup = async () => {
        await page.close().catch(() => {});
        release();
      };
    }
  } catch (err) {
    await cleanup?.();
    // Two values, not one sentence. The launch failure's own text is a caught
    // exception — see errorResult, and `errorDetail` in FetchResult.
    return errorResult(
      url,
      'blocked',
      'browser unavailable: the render browser would not start; the failure text is quarantined ' +
        'below as `errorDetail`',
      opts.links,
      briefly(err),
    );
  }
  try {
    // Every read of a session the caller named, whatever else this render watches: where its
    // main frame is sent on the way decides whether the jar may roll forward. Watched or not
    // read at all: such a read that cannot watch is never made (fails closed, nothing sent, no
    // jar written). A `wall-` clearance is not watched (the CEO, 2026-12-04): it has no login
    // to lose, and a bot wall reached through a sign-in-like hop must stay a wall, solvable.
    if (opts.session && !opts.session.toLowerCase().startsWith(WALL_SESSION_PREFIX)) {
      try {
        signInHops = await watchSignInHops(page, url);
      } catch (err) {
        return errorResult(
          url,
          'blocked',
          'the session read was not made: the browser could not watch where the site sends it, which a ' +
            'session read needs before its cookies are kept. Retry; the browser error is quarantined below as `errorDetail`',
          opts.links,
          briefly(err),
        );
      }
    }
    // fetchUrl's per-hop gate (O8, O10), watched and never paused (watchHops), on every render
    // but wall_report's verification read (its own judge, above) and the host-headers rung
    // (which judges hops in its own pause, routeRuleHeaders, by design for its headers).
    if (stop && !launch?.refuse && !launch?.headers) hopWatch = await watchHops(page, stop);
    // The stop guard (O9, O10 S1c: a block list, no Fetch, no route) while the store holds
    // some stopped key (anyStopped).
    if (!launch?.refuse && anyStopped(Date.now(), loadRuleSet())) stopGuard = await guardRender(page, url);
    await pace();
    // Wait for the document to COMMIT, then for DOMContentLoaded separately.
    // DOMContentLoaded waits on every deferred and module script, so one stalled
    // script (ntrs.nasa.gov serves its Angular bundle as `type=module`) used to
    // time the whole goto out and throw away a server-rendered page that had
    // already arrived in full. Same 20s budget; past it, extract what rendered.
    const deadline = Date.now() + FETCH_TIMEOUT_MS;
    const resp = await page.goto(url, { waitUntil: 'commit', timeout: FETCH_TIMEOUT_MS });
    // Stopped at a hop: the landed page is never read, cached or kept (fetchUrl returns that key's result).
    if (hopWatch?.hit()) return stoppedHopResult(url, stop, opts);
    stage = 'rendering';
    const loaded = await page
      .waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) })
      .then(() => true, () => false);
    const status = resp?.status() ?? 0;
    const headers = resp?.headers() ?? {};
    const ctHeader = (headers['content-type'] ?? '').toLowerCase();
    const finalUrl = canonicalUrl(page.url());

    let result: FetchResult;
    // A `.pdf` URL that answered with HTML (an error page, a wall) is a page, and
    // is classified as one; it used to be fed to the PDF parser and come back
    // "blocked" with no reason.
    if (ctHeader.includes('application/pdf') || (/\.pdf($|\?)/i.test(url) && !ctHeader.includes('text/html'))) {
      const got = resp ? await pdfBytes(page, resp) : 'there was no response to read';
      stage = 'extracting';
      const bytes = typeof got === 'string' ? undefined : got.bytes;
      const pdf = bytes ? await extractPdfText(bytes) : { title: '', text: '' };
      result = {
        url: finalUrl,
        fetchStatus: status === 404 ? '404' : bytes && status < 400 ? 'ok' : 'blocked',
        contentType: 'pdf',
        cms: 'PDF',
        text: pdf.text,
        citation: {
          type: 'article-journal',
          title: pdf.title || finalUrl,
          author: [],
          URL: finalUrl,
          dateConfidence: 'low',
        },
      };
      if (result.fetchStatus === 'blocked') {
        result.error =
          status >= 400
            ? `the site answered HTTP ${status} for this PDF; retry later`
            : `no PDF text could be read: ${typeof got === 'string' ? got : 'unknown reason'}`;
      } else if (result.fetchStatus === 'ok' && !pdf.text) {
        result.note = 'the PDF has no text layer (likely a scanned image); OCR is not done here';
      }
      if (typeof got !== 'string' && got.viaNode) result = withNote(result, PDF_VIA_NODE_NOTE);
      // Never past pageResult, so the sign-in chain is judged here: a PDF reached through a
      // sign-in step is the login wall pageResult would have called the page.
      if (signInHops?.seen()) {
        result = { ...result, fetchStatus: 'login-wall', text: '', error: loginWallError(opts) };
        delete result.note;
      }
    } else {
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
      // Dismiss any cookie-consent banner BEFORE extracting. On a link-dense
      // index page the notice is the only substantial prose block, so
      // Readability would otherwise select the privacy text AS the article and
      // discard the real content silently. The shared profile is persistent, so
      // this costs one click per domain, ever.
      await dismissConsent(page);
      const html = await page.content();
      // Where that HTML was read, which a script may have moved on from finalUrl: a hop onto a
      // challenge path (wallLanding) lands after the commit. Extra evidence, never a substitute.
      const readAt = canonicalUrl(page.url());
      // Every main-frame document from the goto to this read, as one yes or no.
      const signInHop = signInHops?.seen() === true;
      // The page is in hand: from here on everything is pure code over a string.
      stage = 'extracting';
      ({ result, classified } = pageResult(html, status, headers, url, finalUrl, opts, wallAdvice, readAt, signInHop));
    }

    if (!loaded) {
      result = withNote(result, `the page had not finished loading after ${FETCH_TIMEOUT_MS / 1000}s; this is what had rendered`);
    }
    // A stop that changed the page (O9 D5) is said, in constant text. A page that still
    // reads as a wall stays a wall of the asked key (engineering-lead, O9 F4): were it
    // not counted, nothing would ever end its reads (measured: 10 reads, 10 renders).
    // A key wrongly blamed that way ends in the exhausted result and its bug report,
    // which is the user's stated end of a loop.
    const stopped = stopGuard?.changed() ?? 0;
    if (stopped) result = withNote(result, stoppedNote(stopped));
    // A script or meta navigation onto a stopped key after the page committed: still never kept.
    if (hopWatch?.hit()) return stoppedHopResult(url, stop, opts);
    // A chain through a sign-in step keeps no jar on either path, whatever the result says.
    keepJar = !signInHops?.seen() && jarWorthKeeping(result.fetchStatus) && (classified === undefined || jarWorthKeeping(classified));
    if (opts.quality === 'research') result.appraisalRequested = true;
    // A failure is not cached: a wall must be seen again after a solve, and a
    // transient one (a 503, a half-loaded page) must not stick for five minutes.
    // Nor is a page a stop changed: once the key is reset, the next fetch reads it whole.
    if (!walled.has(result) && !result.error && loaded && !stopped) cache.set(cacheKey, result);
    return result;
  } catch (err) {
    // Two provenances, two arguments: `error` is the server's own sentence, and the
    // caught text, which a page may have steered, is quarantined as `errorDetail`.
    // The status says whose failure it was (thrownStatus). The outbound guard's own
    // refusal never reaches here: it returns 'blocked' before the render starts.
    if (hopWatch?.hit()) return stoppedHopResult(url, stop, opts);
    const status = thrownStatus(err, stage);
    if (status === 'unreachable') {
      return errorResult(
        url,
        'unreachable',
        'the page could not be reached: the network or DNS failed, or the host did not answer. This is not ' +
          'a bot wall and the site refused nothing; retry later. The browser error is quarantined below as `errorDetail`',
        opts.links,
        briefly(err),
      );
    }
    if (status === 'internal-error') {
      return errorResult(
        url,
        'internal-error',
        'web_fetch failed while reading a page the site served: a fault in this server, not a bot wall, and the ' +
          'site refused nothing. Retrying will not help; report it. The error is quarantined below as `errorDetail`',
        opts.links,
        briefly(err),
      );
    }
    return errorResult(
      url,
      'blocked',
      'the page could not be fetched: the browser error is quarantined below as `errorDetail`',
      opts.links,
      briefly(err),
    );
  } finally {
    if (stopGuard) {
      try {
        landedUrl = page!.url();
      } catch {
        /* no page */
      }
      await stopGuard.quiet();
    }
    await cleanup?.();
  }
}


/**
 * A rendered page's HTML made into a FetchResult: pure code over a string, the same
 * for a page this server rendered and for one read from the human's window
 * (human-harvest, O5). Everything the page controls lands in the fields
 * frameFetchResult fences; only server text goes in `error` and `note`.
 */
function pageResult(
  html: string,
  status: number,
  headers: Record<string, string>,
  url: string,
  finalUrl: string,
  opts: FetchOptions,
  wallAdvice?: string,
  // Where the HTML was read, when a script may have moved the page after `finalUrl`.
  // The wall classifiers read it, since the HTML is that page's: a hop onto a challenge
  // path is a wall, and a challenge that passed and moved on is not. The sign-in check
  // reads BOTH, so a hop off a sign-in page never unmakes a login wall
  // (engineering-security i1 F1: that wrote a signed-out jar over a session).
  readAt: string = finalUrl,
  // A caller-named session read's main frame was sent through a sign-in step between the goto
  // and the read, while the asked URL is no sign-in URL (watchSignInHops). The user's STRICT rule,
  // 2026-12-04: a login wall, even when the chain came back signed in (a silent SSO re-login).
  signInHop = false,
): { result: FetchResult; classified: FetchStatus } {
  const linkScope: LinkScope = opts.linkScope ?? 'outbound';
  let result: FetchResult;
  let classified: FetchStatus;
  let readable = extractReadable(html, finalUrl);
  let fetchStatus = classifyHealth(html, status, readable.text, readAt);
  // An object store's XML error (S3 answers 403 AccessDenied for a missing object too) is
  // the file's own answer, not a bot check: no window can change it, and nothing is held
  // against the bucket's other files.
  if (status === 403 && /\bxml\b/i.test(headers['content-type'] ?? '') && /<Error\b[^>]*>\s*<Code>/i.test(html)) fetchStatus = 'error-page';
  // Sent somewhere that reads as a sign-in step: the page needs a login, or the
  // session's has lapsed. Checked before the wall test, since a login page that
  // carries a captcha widget is still a login page and must never open the
  // bot-wall window. Only a REDIRECT counts: fetching /login itself is fine.
  const sentToSignIn = (at: string) => at !== url && looksLikeSignIn(at) && !looksLikeSignIn(url);
  if (sentToSignIn(finalUrl) || sentToSignIn(readAt) || signInHop) fetchStatus = 'login-wall';
  // A server error that is not a wall (nginx's rate-limit 503 on ntrs.nasa.gov)
  // used to come back 'ok' with the error page's text as the body. A challenge
  // served with a 5xx (Cloudflare's 503) is already 'blocked' above and stays a
  // wall; this one opens no window, since there is nothing for a human to solve.
  const serverError = status >= 500 && fetchStatus !== 'blocked';
  if (serverError) fetchStatus = 'blocked';
  classified = fetchStatus;
  let note: string | undefined;
  // A list of posts (src/extract.ts extractListing): one entry per post as the
  // body, never one post's text or a sign-up modal Readability picked instead.
  // A wall, a not-found, a sign-in redirect or an HTTP error keeps its name.
  const posts = fetchStatus === 'blocked' || fetchStatus === '404' || fetchStatus === 'parked' ||
    status >= 400 || (fetchStatus === 'login-wall' && (finalUrl !== url || readAt !== url || signInHop))
    ? []
    : extractListing(html, finalUrl);
  if (posts.length) {
    readable = { title: readable.title, text: formatListing(posts), listing: posts.length };
    fetchStatus = 'ok';
    note = LISTING_NOTE;
  }
  const citation = extractCitation(html, finalUrl);
  if (!citation.title) citation.title = readable.title || finalUrl;

  // Index rescue: the page carries no usable prose (a surviving banner, or
  // simply a listing) but is dense with on-site links. Return that index as
  // the body rather than a privacy notice or an empty string.
  // Never rescue a wall the classifier already named: a bot-check page with
  // a link-dense footer would otherwise come back 'ok' with no content.
  // Nor replace a results table or a post listing already recovered from the
  // page: its rows carry the columns a link list would drop.
  if (!readable.listing && (fetchStatus === 'consent-wall' || (fetchStatus === 'ok' && readable.text.length < 600 && !readable.tableRows))) {
    const index = extractLinkIndex(html, finalUrl);
    if (index.split('\n').length >= 10) {
      readable = { title: readable.title, text: index };
      fetchStatus = 'ok';
      note = 'index page: body is a "label | url" list of on-site links, not prose';
    }
  }
  // A session the caller named that reads as signed out stays signed out, whatever
  // body was recovered: it gets the "not logged in" error and no jar write-back.
  // engineering-security, 2026-12-03: a lapsed session on a Reddit search page
  // came back 'ok' and rolled the logged-out jar over the saved one. A `wall-`
  // clearance has no login to lose, so the listing reads as content there.
  const callerSession = opts.session && !opts.session.toLowerCase().startsWith(WALL_SESSION_PREFIX);
  if (callerSession && classified === 'login-wall') fetchStatus = 'login-wall';
  // A body that really is empty: classifyHealth reads an empty text as "not
  // extracted", and the rescue above finds no links in a page with no text.
  if (fetchStatus === 'ok' && nearEmpty(readable.text)) fetchStatus = 'error-page';

  result = {
    url: finalUrl,
    fetchStatus,
    contentType: 'html',
    cms: detectCms(html, headers),
    text: readable.text,
    citation,
  };
  if (note) result.note = note;
  if (fetchStatus === 'login-wall') result.error = loginWallError(opts);
  if (fetchStatus === 'consent-wall') {
    result.error =
      'a cookie-consent notice was returned instead of page content and could not be dismissed; ' +
      'the real content may still be in the DOM. Retry, or add an accept selector to ACCEPT_SELECTORS in src/consent.ts';
  }
  // Server-authored only: the status code, never the page's title or text, which
  // stay in the quarantined body. Setting `error` also keeps it out of the cache.
  if (fetchStatus === 'error-page') {
    result.error =
      status >= 400 && status < 500
        ? `the site answered HTTP ${status}: an error page, not the page asked for; its text is the body`
        : 'next to no readable text came back: a site error page, or a page that never filled in. ' +
          'Not a bot wall; retry later, or treat the source as unavailable';
  }
  if (status) answered.set(result, status);
  // A 5xx that is no wall was renamed 'blocked' just above: classified as what it was.
  const cls = classifyWall({ status, headers, html, fetchStatus: serverError ? 'ok' : classified, url: readAt });
  if (cls) {
    const vendor = wallVendor(html);
    wallMeta.set(result, {
      at: readAt,
      cls,
      retryAfter: headers['retry-after'],
      status,
      cfMitigated: headers['cf-mitigated'] !== undefined,
      ...(vendor && WALL_VENDOR_LABELS.includes(vendor) ? { vendor } : {}),
    });
  }
  if (serverError) {
    result.error = `the site answered HTTP ${status} (unavailable or rate-limited); retry shortly`;
  } else if (fetchStatus === 'blocked') {
    walled.add(result);
    const vendor = wallVendor(html);
    result.error =
      `a bot check or CAPTCHA${vendor ? ` (${vendor})` : ''} was returned instead of page content. ` +
      (opts.session
        ? (wallAdvice ?? `Session "${opts.session}" did not get past it; its clearance may have lapsed.`)
        : 'Have the human clear it once with ' +
          'session_solve_challenge({name, url}), then retry with web_fetch({url, session: name}). ' +
          SOLVE_PERMISSION_HINT);
  }
  if (opts.links) {
    const leads = harvestLinks(html, finalUrl, linkScope);
    result.links = leads.links;
    result.references = leads.references;
  }
  return { result, classified };
}

/**
 * The `host-headers` rung: a user rule's `set` / `remove` applied to main-frame
 * document requests whose scheme and hostname are the rule URL's own, and to
 * nothing else: no subresource, no frame, and no redirect hop to another host or
 * scheme. The rule was validated (src/wall-rules.ts): no cookie, credential or
 * framing header, no CR/LF.
 *
 * Not Playwright's `route.continue({ headers })`: Playwright re-applies those
 * headers to every redirect hop the request starts, and its handler sees only the
 * first URL of a chain, so a 302 to another host received the rule's headers
 * (security O3 follow-up N1, reproduced). Chrome's own Fetch domain is used
 * instead, inside Chrome's network stack: `Fetch.continueRequest`'s header
 * override covers that one request only ("the overrides do not extend to
 * subsequent redirect hops", CDP Fetch domain), and every hop is paused again and
 * judged on its own URL here.
 */
async function routeRuleHeaders(page: Page, url: string, rule: HeaderRule, stop?: HopStop): Promise<void> {
  const target = new URL(url);
  const cdp = await page.context().newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrame = tree.frameTree.frame.id;
  cdp.on('Fetch.requestPaused', (e: { requestId: string; frameId: string; request: { url: string; headers: Record<string, string> } }) => {
    // fetchUrl's per-hop gate first (O8): a main-frame hop onto a stopped key is never sent.
    let stopped = false;
    try {
      stopped = Boolean(stop) && e.frameId === mainFrame && stopHop(stop as HopStop, new URL(e.request.url));
    } catch {
      stopped = e.frameId === mainFrame;
    }
    if (stopped) {
      void cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      return;
    }
    let ours = false;
    try {
      const hop = new URL(e.request.url);
      ours = hop.protocol === target.protocol && hop.hostname === target.hostname && e.frameId === mainFrame;
    } catch {
      /* not a URL this rule covers */
    }
    if (!ours) {
      void cdp.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => {});
      return;
    }
    const drop = new Set((rule.remove ?? []).map((n) => n.toLowerCase()));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(e.request.headers)) if (!drop.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
    for (const [k, v] of Object.entries(rule.set ?? {})) headers[k.toLowerCase()] = v;
    void cdp
      .send('Fetch.continueRequest', { requestId: e.requestId, headers: Object.entries(headers).map(([name, value]) => ({ name, value })) })
      .catch(() => {});
  });
  // Documents only: subresources are never paused, so they never wait on this.
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
}

/**
 * Pause EVERY request this page's own target makes, redirect hops included, inside
 * Chrome's network stack, and fail the ones `refuse` names before a byte is sent (O8,
 * security O6 re-review: a refused IP literal or trailing-dot host was reached through a
 * redirect, because Playwright's route sees only the first hop and the resolver rule
 * matches names as spelled). CDP Fetch at the request stage pauses each redirect hop
 * again as its own request (as routeRuleHeaders relies on), so every hop is judged on its
 * own URL. `kind`: `main` is a main-frame document (a navigation or one of its hops),
 * `frame` another frame's document, `other` a subresource. A URL that does not parse is
 * refused. A judge that throws refuses.
 */
async function holdRequests(page: Page, refuse: (hop: URL, kind: 'main' | 'frame' | 'other') => boolean): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrame = tree.frameTree.frame.id;
  cdp.on('Fetch.requestPaused', (e: { requestId: string; frameId: string; resourceType: string; request: { url: string } }) => {
    let stop = true;
    try {
      const kind = e.resourceType !== 'Document' ? 'other' : e.frameId === mainFrame ? 'main' : 'frame';
      stop = refuse(new URL(e.request.url), kind);
    } catch {
      /* cannot tell: the safe side */
    }
    void cdp
      .send(stop ? 'Fetch.failRequest' : 'Fetch.continueRequest', stop ? { requestId: e.requestId, errorReason: 'BlockedByClient' } : { requestId: e.requestId })
      .catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
}

/**
 * fetchUrl's per-hop gate by watching (O10; the user's "check after, not before"): every
 * main-frame navigation request of the page (each redirect hop, a script or meta
 * navigation) is judged as Chrome reports it (Network.requestWillBeSent), and nothing is
 * paused: CDP Fetch on a page's target makes Chrome re-send a redirect hop with its headers
 * in a non-native order, which a site's edge tells apart (botwall-o10 DIAGNOSIS 5-6). The
 * first stopped hop has usually been sent by then; the page is then stopped at once: script
 * off, every further request of it blocked (Network.setBlockedURLs, offline emulation),
 * loading stopped, and left for about:blank. The stop reaches Chrome about one round trip
 * after the hop: 1 request in practice; at most 4 measured when the blocked server answers within ~10 ms (in-key redirect chain); never loops. Measured (botwall-o10 OUTPUT-S1b, 20
 * runs each): a key answering in 0 ms got its in-key redirect hop in 17-19 runs and, without
 * the stop guard's block list, the landed page's first sub-resources in 10-20%; at 2-10 ms
 * the in-key hop still in 6; from 20 ms up always 1. A hop that cannot be judged stops the render.
 */
async function watchHops(page: Page, stop: HopStop): Promise<{ hit: () => boolean }> {
  const cdp = await page.context().newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrame = tree.frameTree.frame.id;
  let hit = false;
  cdp.on('Network.requestWillBeSent', (e: { type?: string; frameId?: string; request: { url: string } }) => {
    if (hit || e.type !== 'Document' || e.frameId !== mainFrame) return;
    let stops = true;
    try {
      stops = stopHop(stop, new URL(e.request.url));
    } catch {
      /* cannot tell: the safe side */
    }
    if (!stops) return;
    hit = true;
    // Sent together, never awaited one by one: each is in Chrome before the next event is handled.
    const send = (method: string, params: object) => void cdp.send(method as 'Page.stopLoading', params as never).catch(() => {});
    send('Emulation.setScriptExecutionDisabled', { value: true });
    send('Network.setBlockedURLs', { urls: ['*'] });
    send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    send('Page.stopLoading', {});
    send('Page.navigate', { url: 'about:blank' });
  });
  await cdp.send('Network.enable');
  return { hit: () => hit };
}

/** A login wall's error: server text only, no URL. */
function loginWallError(opts: FetchOptions): string {
  return opts.session
    ? `session "${opts.session}" is not logged in: the site sent this request to its sign-in page. ` +
        'Capture it again with session_login.'
    : 'this page needs a login: the site sent this request to its sign-in page. Capture one with ' +
        'session_login, then retry with web_fetch({url, session: name}).';
}

/** What a render stopped at a hop returns: that key's own result (fetchUrl uses `hit`), or a constant refusal. */
function stoppedHopResult(url: string, stop: HopStop | undefined, opts: FetchOptions): FetchResult {
  return stop?.hit ?? errorResult(url, 'blocked', 'the page navigated to a URL web_fetch could not judge; the render was stopped there', opts.links);
}

/** Whether fetchUrl's per-hop gate stops this hop; the first stop's result is kept. A non-http(s) hop is not a key. */
function stopHop(stop: HopStop, hop: URL): boolean {
  if (hop.protocol !== 'http:' && hop.protocol !== 'https:') return false;
  const r = stop.judge(hop);
  if (r) stop.hit ??= r;
  return Boolean(r);
}

/** A PDF's header may sit anywhere in its first kilobyte (PDF 1.7, 7.5.2 note). */
function isPdf(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-');
}

/**
 * The PDF's own bytes, or a server-authored reason there are none. Real Chrome renders a PDF navigation in its built-in
 * viewer, and the navigation response's body() is then the viewer's 601-byte
 * HTML stub, not the document: every PDF came back empty and "blocked". The
 * bundled Chromium hands over the real body, so that is tried first.
 *
 * Otherwise the bytes are fetched again FROM INSIDE THE PAGE, over Chrome's own
 * network stack (TLS, HTTP/2, client hints, cookies). It used to be
 * `context.request.get`, which goes out over Node's https: MEASURED 2026-12-03
 * (DIAGNOSIS §1 column A3) a JA4 no Chrome sends, HTTP/1.1, no sec-ch-ua, no
 * Sec-Fetch and a bare any-type Accept, all under a Chrome UA, which a bot manager on a
 * PDF host can refuse on sight. Never `route.fetch()`: that is Node too. On Chrome's
 * PDF viewer the page's origin is the PDF's own, so this fetch is same-origin.
 *
 * A page NOT on the PDF's origin (the navigation became a download and left the
 * page blank, or something else is showing) cannot fetch it without CORS. Only then
 * do the bytes go out over Node, and never silently: it is logged, and `viaNode`
 * puts a server-authored note on the result.
 *
 * The URL is resp.url(): the one the navigation already reached, after the outbound
 * guard (guardOutbound in renderOnce) passed the URL asked for. Every path is capped
 * at pdfMaxBytes; only the in-page read is streamed, so only it stops TRANSFERRING at
 * the cap. The navigation body and the Node fallback arrive whole before the length
 * test (bounded by FETCH_TIMEOUT_MS).
 */
async function pdfBytes(page: Page, resp: Response): Promise<{ bytes: Uint8Array; viaNode?: true } | string> {
  const cap = pdfMaxBytes();
  const body = await resp.body().catch(() => undefined);
  // Only the document itself counts against the cap: Chrome's viewer stub is not it.
  if (body && isPdf(body)) return body.length > cap ? PDF_TOO_LARGE : { bytes: new Uint8Array(body) };
  const url = resp.url();
  let onOrigin = false;
  try {
    onOrigin = new URL(page.url()).origin === new URL(url).origin;
  } catch {
    /* an unparseable page url is not on the PDF's origin */
  }
  const notPdf = 'the response was labelled a PDF but its bytes are not one';
  const failed = 'the request for the PDF\'s bytes failed or timed out';
  if (onOrigin) {
    // The PAGE's main world: the page can replace fetch, btoa or anything else this
    // calls, so everything that comes back is page-authored until checked. Only an
    // HTTP status in range and a base64 string are taken; anything else is the
    // constant `failed`, and nothing the page returned is ever put in a sentence.
    let got: unknown;
    try {
      got = await page.evaluate(
        async ([u, ms, max]) => {
          const r = await fetch(u, { credentials: 'include', signal: AbortSignal.timeout(ms) });
          if (!r.ok) return { status: r.status };
          if (Number(r.headers.get('content-length')) > max) return { tooLarge: true };
          if (!r.body) return {};
          // Streamed, and cancelled at the cap: a body with no content-length (or a
          // false one) stops transferring there instead of being read whole first.
          const reader = r.body.getReader();
          const parts: Uint8Array[] = [];
          let n = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            n += value.length;
            if (n > max) {
              await reader.cancel().catch(() => {});
              return { tooLarge: true };
            }
            parts.push(value);
          }
          const a = new Uint8Array(n);
          let at = 0;
          for (const p of parts) {
            a.set(p, at);
            at += p.length;
          }
          let s = '';
          for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode(...a.subarray(i, i + 0x8000));
          return { b64: btoa(s) };
        },
        [url, FETCH_TIMEOUT_MS, cap] as const,
      );
    } catch {
      // Server-authored only: a caught message is page-influenced and has no place in `error`.
      return failed;
    }
    const out = (got ?? {}) as { status?: unknown; tooLarge?: unknown; b64?: unknown };
    if (out.tooLarge === true) return PDF_TOO_LARGE;
    if (out.status !== undefined) return isHttpStatus(out.status) ? pdfHttpError(out.status) : failed;
    if (typeof out.b64 !== 'string' || out.b64.length > Math.ceil(cap / 3) * 4) return failed;
    const bytes = new Uint8Array(Buffer.from(out.b64, 'base64'));
    return isPdf(bytes) ? { bytes } : notPdf;
  }
  log('PDF bytes: the page is not on the PDF\'s origin, so they are read over Node\'s https, outside the browser');
  try {
    const again = await page.context().request.get(url, {
      timeout: FETCH_TIMEOUT_MS,
    });
    if (!again.ok()) return pdfHttpError(again.status());
    if (Number(again.headers()['content-length']) > cap) return PDF_TOO_LARGE;
    const bytes = new Uint8Array(await again.body());
    if (bytes.length > cap) return PDF_TOO_LARGE;
    return isPdf(bytes) ? { bytes, viaNode: true } : notPdf;
  } catch {
    return failed;
  }
}

/** An integer HTTP status, 100-599: the only page-world value pdfBytes puts in a sentence. */
function isHttpStatus(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599;
}

const pdfHttpError = (status: number) =>
  `the site answered HTTP ${status} when the PDF's bytes were requested; retry shortly`;

/**
 * The most a PDF's bytes may be, on every path (navigation body, in-page fetch,
 * Node). 50 MB: far past any paper or report a research fetch reads (journal PDFs
 * run to a few MB, a scanned book to tens), and short of what base64 over CDP plus
 * a renderer string can carry before memory, not the site, decides the outcome.
 */
export const PDF_MAX_BYTES = 50 * 1024 * 1024;

/** PDF_MAX_BYTES, which a test may only LOWER (PWMCP_PDF_MAX_BYTES_FOR_TEST). */
function pdfMaxBytes(): number {
  const lower = Number(process.env.PWMCP_PDF_MAX_BYTES_FOR_TEST);
  return Number.isInteger(lower) && lower > 0 ? Math.min(lower, PDF_MAX_BYTES) : PDF_MAX_BYTES;
}

const PDF_TOO_LARGE = `the PDF is larger than ${PDF_MAX_BYTES / (1024 * 1024)} MB, the most web_fetch reads`;

/** Said on a PDF whose bytes were read outside the browser (pdfBytes). Constant text. */
const PDF_VIA_NODE_NOTE =
  "the PDF's bytes were read over Node's https, outside the browser's network stack, because the page was not " +
  "on the PDF's origin; a site that checks for a real browser may refuse that";

/**
 * Chromium's net errors for a network, DNS or connection failure: the request never
 * got an answer from the site, so the site cannot have refused it.
 *
 * Left out on purpose, so they stay 'blocked': ERR_ACCESS_DENIED (the browser's
 * own policy, ours to report), ERR_BLOCKED_BY_* (a refusal by
 * name), and the TLS and HTTP/2 errors. Certificate errors never reach here, since
 * every context sets ignoreHTTPSErrors; a handshake or protocol failure is a host
 * that answered, and a bot manager can refuse a headless client right there (an
 * HTTP/2 stream reset is a known one), so calling those "unreachable" would hide a wall.
 */
const UNREACHABLE_NET_ERRORS = new Set([
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_NAME_RESOLUTION_FAILED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_FAILED',
  'ERR_TIMED_OUT',
  'ERR_NETWORK_CHANGED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_PROXY_CONNECTION_FAILED',
]);

/**
 * Whether a navigation's throw means the site was never reached. Playwright's
 * TimeoutError counts: goto waits only for the response to COMMIT, so a timeout
 * there is a host that never answered. Only the first net:: code is read; it comes
 * before the URL in the message, and the URL is the part a redirect chose.
 */
export function isUnreachable(err: unknown): boolean {
  if (err instanceof Error && err.name === 'TimeoutError') return true;
  const msg = err instanceof Error ? err.message : String(err);
  const code = /net::(ERR_[A-Z0-9_]+)/.exec(msg)?.[1];
  return code ? UNREACHABLE_NET_ERRORS.has(code) : /^(page\.goto: )?Timeout \d+ms exceeded/.test(msg);
}

/** How far a render got when it threw: before the navigation committed, after it, or with the page in hand. */
export type RenderStage = 'navigating' | 'rendering' | 'extracting';

/**
 * The status a thrown render failure leaves with. stackoverflow.blog, 2026-12-01:
 * our own extraction threw a SyntaxError on the page's CSS, and the catch called
 * every throw 'blocked', which a caller reads as a bot wall.
 *
 * Ours, 'internal-error': any throw once the page is in hand (pure code over a
 * string the site already sent), and a JavaScript exception of this process
 * wherever it was thrown. Decided by where and by type, never by the message: a
 * browser or network failure reaches here as a Playwright Error, never as these.
 * Before the navigation committed, a network failure is 'unreachable'
 * (isUnreachable). Everything else stays 'blocked', as before: a refusal by the
 * browser's policy (ERR_ACCESS_DENIED), by name (ERR_BLOCKED_BY_*), or at TLS or
 * HTTP/2 by a host that answered.
 */
export function thrownStatus(err: unknown, stage: RenderStage): FetchStatus {
  if (stage === 'extracting') return 'internal-error';
  if (err instanceof SyntaxError || err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError) {
    return 'internal-error';
  }
  if (stage === 'navigating' && isUnreachable(err)) return 'unreachable';
  return 'blocked';
}

/** Playwright errors carry a whole browser log; keep the head of it, not all of it. */
function briefly(err: unknown, max = 400): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > max ? `${msg.slice(0, max)}…` : msg;
}

/**
 * Two provenances, two arguments — never one interpolated sentence.
 *
 * `error` is the server's own words and lands in the envelope; `detail` is text
 * a page influenced (a caught browser error) and lands inside the quarantine.
 * `briefly()` it first: the field is bounded, not the fence.
 */
function errorResult(
  url: string,
  status: FetchStatus,
  error: string,
  links?: boolean,
  detail?: string,
): FetchResult {
  const r: FetchResult = {
    url,
    fetchStatus: status,
    contentType: 'html',
    cms: null,
    text: '',
    citation: { type: 'webpage', title: url, author: [], URL: url, dateConfidence: 'low' },
    error,
  };
  if (detail) r.errorDetail = detail;
  if (links) {
    r.links = [];
    r.references = [];
  }
  return r;
}

// ── MCP tool wrapper ──────────────────────────────────────────────────────────

const definition: Tool = {
  name: 'web_fetch',
  description:
    'Fetch a URL via headless Playwright with full JS rendering: local dev servers (localhost), ' +
    'live sites, SPAs and PDFs. ' +
    'Replaces the built-in WebFetch tool. Returns readable main text plus author/date/publisher ' +
    'citation data (CSL-JSON, plus citation.image: the page\'s og:image / twitter:image lead image as an ' +
    'absolute URL, when it has one) and page-health status. Set links:true to also harvest outbound ' +
    'links and the reference section, and linkScope:"same-origin" to enumerate a site\'s own pages ' +
    '(archives, indexes, tables of contents). quality:"research" flags the result for source appraisal. ' +
    'Pass session:"name" to read paywalled content behind a session_login capture (local only). ' +
    'Cookie-consent banners are dismissed automatically; a notice that survives returns ' +
    'fetchStatus:"consent-wall" rather than being handed back as page content. ' +
    'On a CAPTCHA / bot wall (local only) a real Chrome window opens for the human to clear it and ' +
    'the fetch waits up to 90s, retrying once it clears; the clearance is saved as "wall-<host>" and ' +
    'reused by later fetches there. While the window still waits for the human, fetchStatus is ' +
    '"awaiting-human": do NOT drop that source; report the URL to your parent agent or the user and retry ' +
    'later, which reads with the clearance. fetchStatus:"blocked" is a wall no window can open for, or a refusal. ' +
    'Wall handling is bounded and learned per host and kind of path (.json/.rss/.xml/.atom paths, or the first path ' +
    'segment): a refusal the real Chrome got too, a rate limit, or every correction spent is remembered, and fetches of ' +
    'it return "blocked" at once with wallState ("policy", "cooldown" until retryAt, or "exhausted") and no request ' +
    'and no window. On "exhausted" you MUST run your own web search (searchQuery) and read the top results with ' +
    'web_fetch, then call wall_report with what you found for the user to file; for a data path, fetch the HTML page of the same listing instead. ' +
    'A page that lists posts (subreddit listings and searches) returns one entry per post as its text: title, ' +
    'url, date, author, in page order, only the posts rendered without scrolling. ' +
    'fetchStatus:"unreachable" means the network, DNS or host failed before any site answered: not a wall, retry later. ' +
    'fetchStatus:"error-page" means the site answered with an error (HTTP 4xx) or next to no readable text: not a wall; ' +
    'do not cite it as the page. fetchStatus:"internal-error" means web_fetch itself failed on a page the site ' +
    'served: not a wall, the site refused nothing; report it. ' +
    'A session read of a non-root URL that answers 403/404/410, an error page or a wall is looked for again from the site\'s home page ' +
    '(its search box for a search URL, else its best-matching link; local only, at most once per host and kind of path per ' +
    'cooldown): the result then carries `rediscovered` {staleUrl, url, how, sameAsStale, fetchStatus}. Update wherever you ' +
    'stored the old URL (skill, index, data file) to rediscovered.url; until then web_fetch maps it there itself ' +
    '(rediscovered.remapped). sameAsStale:true means the URL is correct and the failure is a wall: do not change it. ' +
    'When a page loads but is not the page you wanted (a search with no listings, a page about something else), ' +
    'fetch it again with rediscover:true and the same session: the same rediscovery runs, with the same limits.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The URL to fetch (http/https; HTML or PDF).' },
      links: {
        type: 'boolean',
        description: 'Also return outbound links + reference section (for research). Default false.',
      },
      quality: {
        type: 'string',
        enum: ['fast', 'research'],
        description: 'fast = mechanical (default); research = flag for in-session source-appraiser agent.',
      },
      session: {
        type: 'string',
        description:
          'Named session_login artifact (e.g. "ft", "nyt") to read authenticated/paywalled content. ' +
          'Read in an isolated browser profile of its own for that name, seeded from the saved file; local instance only.',
      },
      linkScope: {
        type: 'string',
        enum: ['outbound', 'same-origin', 'all'],
        description:
          'Which links to return when links:true. "outbound" (default) = research leads leaving the host. ' +
          '"same-origin" = the site\'s own pages, for enumerating an archive, index or table of contents. "all" = both.',
      },
      rediscover: {
        type: 'boolean',
        description:
          'Set true when this URL loaded but is not the page you wanted (only you can tell an ok page with no listings ' +
          'from the right one). web_fetch then looks for the page again from the site\'s home page in the session, as it ' +
          'does for a 403/404/410, error page or wall, with the same once-per-cooldown hold and wall limits; a remap the ' +
          'URL had is dropped first. Needs session (or a saved wall-<host> clearance); local only. Default false.',
      },
    },
    required: ['url'],
  },
};

/**
 * Serialize a FetchResult for model context, partitioned by WHO AUTHORED each
 * field (ledger DEC-2026-07-29).
 *
 * Inside the quarantine go the fields the PAGE controls: `text`, `citation`
 * (its title/author come from the page's own `<title>`, `og:title` and JSON-LD),
 * `cms`, and the harvested `links` / `references` — those last two are
 * attacker-chosen fetch targets handed to the model on the very tool the
 * research skills use to pick the next fetch, so they belong inside the fence
 * more than anything except the body itself.
 *
 * Outside it stays everything THIS SERVER authored: `fetchStatus`, `error`,
 * `note`, `appraisalRequested`, plus the canonical `url` (which is also the
 * quarantine's own `source=` attribute) and `contentType`. Those are the server
 * talking to the model, and several of them are deliberately actionable
 * ("capture it with session_login first"). Marking them "data, not
 * instructions" would tell the model to ignore its own tool's guidance — a
 * false positive that costs real functionality.
 *
 * `errorDetail` is the correction that made that claim TRUE. `error` used to be
 * built as `browser unavailable: ${briefly(err)}` — one string with two
 * provenances, the second of which is a raw caught exception whose Playwright
 * text embeds the URL a page chose by redirecting. The envelope was exempted on
 * the reasoning that it is "the server talking to the model", which was a claim
 * about what the field is FOR rather than about what went INTO it. Splitting the
 * two halves does not merely avoid mixing them: it makes the partition's premise
 * true. The captured half moves INSIDE, as a field of the quarantined body —
 * not as a second fenced block — so the "fenced exactly once" invariant holds
 * for every result rather than only for results without a detail.
 *
 * Framed unconditionally, including on the error path. The alternative — skip
 * the wrap when the body is empty — leaks `citation.title` (read from a hostile
 * `<title>`) whenever a page returns markup but no prose, and teaches the model
 * that an unframed result is a trusted one.
 *
 * The text block is therefore deliberately NOT one JSON document: the envelope
 * and the quarantined body are each valid JSON with the delimiter between them.
 * A single document cannot carry a delimiter around a subtree without
 * re-escaping 50 KB of body text a second time. No consumer parses this string
 * (in-process callers use fetchUrl and never see the framing).
 *
 * Pure — no browser, no network — so the T1 tier exercises it directly.
 */
export function frameFetchResult(result: FetchResult): string {
  const { text, citation, cms, links, references, errorDetail, rediscovered, ...envelope } = result;
  const pageDerived: Record<string, unknown> = { cms, text, citation };
  // links/references are absent unless links:true was asked for; keep them that
  // way rather than inventing empty arrays the caller did not request.
  if (links) pageDerived.links = links;
  if (references) pageDerived.references = references;
  // Same rule, same reason: absent on the success path, so a result that has no
  // captured failure text does not grow an empty field announcing one.
  if (errorDetail !== undefined) pageDerived.errorDetail = errorDetail;
  // Its `url` was chosen by the site's own page (a search box's target, a link's href).
  if (rediscovered !== undefined) pageDerived.rediscovered = rediscovered;
  return (
    `${JSON.stringify(envelope, null, 2)}\n` +
    wrapUntrusted(JSON.stringify(pageDerived, null, 2), result.url)
  );
}

async function handler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  const url = String(args.url ?? '');
  if (!url) {
    return { content: [{ type: 'text', text: 'Error: url is required' }], isError: true };
  }
  const scope = String(args.linkScope ?? 'outbound');
  const result = await fetchUrl({
    url,
    links: Boolean(args.links),
    quality: args.quality === 'research' ? 'research' : 'fast',
    session: args.session ? String(args.session) : undefined,
    linkScope: scope === 'same-origin' || scope === 'all' ? scope : 'outbound',
    rediscover: args.rediscover === true,
  }, ctx);
  // Provenance framing (DEC-2026-07-29): every page-derived field is quarantined
  // with its warning in the opening delimiter, adjacent to the content it is
  // warning about. Applied at the MCP boundary — fetchUrl's structured result is
  // what in-process callers want, the framing is for what enters model context.
  return { content: [{ type: 'text', text: frameFetchResult(result) }] };
}

export const webFetch = { definition, handler };
