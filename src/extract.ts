/**
 * extract.ts — content + citation extraction. OWNED by web_fetch; the single
 * source of truth for the whole stack (web_search confirm-fetch and
 * deep_research level-fetches call web_fetch and inherit all of this; nothing
 * above re-extracts).
 *
 * Everything here is PURE over an HTML string (or PDF bytes) + url, so it is
 * tested against recorded fixtures with no browser. The browser lives in
 * web_fetch (render) — extraction never touches the network.
 */

import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';

import { registrableDomain } from './exfil.js';

export type FetchStatus =
  | 'ok'
  | 'paywall'
  | '404'
  | 'parked'
  | 'login-wall'
  | 'blocked'
  // A bot wall with a window open on the human's screen for them to clear. Not a
  // refusal: the page is reachable once they solve it, so the caller keeps the
  // source and retries (see awaitingHumanAdvice in tools/web-fetch.ts).
  | 'awaiting-human'
  | 'consent-wall'
  // The network or the host could not be reached: no site answered, so nothing
  // refused us. Never a wall (see isUnreachable in tools/web-fetch.ts).
  | 'unreachable'
  // The site answered, but with an error page: an HTTP 4xx other than the ones
  // named above, or a page with next to no readable text (see nearEmpty). Not a
  // wall, and the text that came back is kept.
  | 'error-page'
  // web_fetch itself failed on a page the site served: a fault in this server.
  // Never a wall, and the site refused nothing (see thrownStatus in tools/web-fetch.ts).
  | 'internal-error';
export type ContentType = 'html' | 'pdf';

export interface CslAuthor {
  family: string;
  given?: string;
}

export interface Citation {
  type: string;
  title: string;
  author: CslAuthor[];
  'container-title'?: string;
  issued?: { 'date-parts': number[][] };
  URL: string;
  dateConfidence: 'high' | 'low';
  /** The page's lead image (og:image / twitter:image), absolute http(s). Not CSL; absent when none. */
  image?: string;
}

// ── Page health ────────────────────────────────────────────────────────────

/**
 * Bot-wall prose. Matched against what a person would SEE — the title plus the
 * page's visible text (see visibleText) — never the raw HTML: a shop page carries
 * "captcha" in its scripts and JSON config (a consent manager's `_grecaptcha`,
 * WooCommerce's `"recaptcha":{"i18n":...}`) with no wall anywhere, and
 * atergolupi.com, 2026-11-08, was walled on exactly that and opened a window
 * nobody needed. Markup-only signatures belong in WALL_VENDORS, not here.
 *
 * Human-verification prose (botwall-o10 S2): a page that asks the reader to prove
 * they are human ("prove your humanity", "not for bots", "let us know you're a real
 * person", "complete the challenge below") is a challenge whatever widget it uses
 * (Reddit's, 2026-12-04, read `ok` at 134 characters). Prose only, never the widget
 * markup: an ordinary page loads an invisible reCAPTCHA (Reddit's own posts page) or
 * a contact form's checkbox, and the substantial-body guard in classifyHealth still applies.
 *
 * "Ihr Browser wird geprüft" is eBay's challenge page in German (ebay.de, 2026-12-04). It
 * covers that page served in place on the URL asked for; where it lands on its own path,
 * wallLanding decides in every language. Other locales are not listed here.
 */
const BLOCK_TELL =
  /unusual traffic|are you a robot|not a robot|bot verification|captcha|verify(ing)? (that )?you are (a )?human|checking your browser|access denied|your support id is|pardon our interruption|think you were a bot|prove (that )?you(?:'|’| a)re (a )?human|prove your humanity|not for bots|(let us know|confirm|verify) (that )?you(?:'|’| a)re a real person|complete the challenge below|ihr browser wird geprüft/i;
/**
 * Who served the wall, when the markup says so. Only signatures seen on a real
 * fetch are listed; an unrecognised wall is still 'blocked', just unnamed. A
 * match is also evidence of a wall on its own (classifyHealth), so each one has
 * to be a mark of the challenge page, never of a site the vendor merely protects.
 *
 * The third field, `anyLength`, lets a match count as a wall however much text the
 * page has. Only for a marker no article prose carries: F5's is a sentence, matched
 * in raw HTML, so a long page quoting it must still pass the size guard.
 */
const WALL_VENDORS: [RegExp, string, anyLength?: true][] = [
  // egov.sos.state.or.us, 2026-10-30: "Please enable JavaScript to view the
  // page content. Your support ID is: <digits>." (F5 ASM / Advanced WAF).
  [/your support id is/i, 'F5 BIG-IP bot defense'],
  [/\.lsrecap\/recaptcha/i, 'LiteSpeed reCAPTCHA'],
  // Not `cf-chl-widget`: that is a Turnstile box embedded in an ordinary form.
  [/cf-error-details|cf-chl-(?!widget)|_cf_chl_opt/i, 'Cloudflare'],
  // DataDome serves its interstitial from this host, and only the interstitial does.
  // Listed when the raw-HTML "captcha" match that used to catch it went away.
  [/captcha-delivery\.com/i, 'DataDome'],
  // gs1uk.org, 2026-11-25: Imperva's "Pardon Our Interruption" page came back
  // fetchStatus 'ok', its inline CSS and JS pushing the text past the size guard,
  // and the research that fetched it dropped the source. Not bare
  // `_Incapsula_Resource`: Imperva injects a script by that name into ordinary pages
  // it protects. Only the incident form is the block page's own. The title is the
  // whole title, so an article headed "Pardon Our Interruption: ..." is not one.
  [
    /<title[^>]*>\s*pardon our interruption[\s.!]*<\/title>|_incapsula_resource\?[^"'\s>]*incident_id=/i,
    'Imperva (Incapsula)',
    true,
  ],
  // Imperva's older block page says this in its text. A sentence, so a page that
  // quotes it at length still passes the size guard.
  [/incapsula incident id/i, 'Imperva (Incapsula)'],
];

/**
 * A landing on a bot wall's own challenge page, by its path: eBay's /splashui/challenge
 * (a script check) and /splashui/captcha (hCaptcha). The path is the same in every
 * language the page is served in, and its text is not: ebay.de, 2026-12-04, came back
 * 'ok' with "Ihr Browser wird geprüft..." as the body. Anchored at the start of the
 * path, so an article whose slug names the page, or a query carrying it as a return
 * URL, is no landing.
 */
const WALL_LANDING = /^\/splashui\/(?:challenge|captcha)(?:\/|$)/i;

/** Whether a URL is a bot wall's own challenge page (WALL_LANDING). No URL, or one that does not parse, is not. */
export function wallLanding(url?: string): boolean {
  if (!url) return false;
  try {
    return WALL_LANDING.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * The text a person would see: the title and the body, with scripts, styles,
 * templates, comments and attribute values gone. Regex rather than a DOM because
 * classifyHealth stays a cheap pure function over a string; a stray `<` in text
 * costs at most a few characters, and `<noscript>` text is kept on purpose (an F5
 * wall says what it is there).
 */
function visibleText(html: string): string {
  // One forward pass with indexOf, never a lazy regex: `<script[\s\S]*?</script>`
  // rescans to the end for every unclosed opener, so a hostile page of bare
  // `<script` tags made this quadratic. An opener with no closer ends the scan,
  // because everything after it is markup, not prose.
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      parts.push(html.slice(i));
      break;
    }
    parts.push(html.slice(i, lt), ' ');
    let end: number;
    if (lower.startsWith('<!--', lt)) {
      end = lower.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const raw = RAW_TEXT_ELEMENTS.find(
      (name) => lower.startsWith(`<${name}`, lt) && !/[a-z0-9_-]/.test(lower.charAt(lt + name.length + 1)),
    );
    if (raw) {
      const close = lower.indexOf(`</${raw}`, lt + raw.length + 1);
      if (close < 0) break;
      end = lower.indexOf('>', close);
    } else {
      end = lower.indexOf('>', lt + 1);
    }
    if (end < 0) break;
    i = end + 1;
  }
  return parts.join('').replace(/\s+/g, ' ');
}
const RAW_TEXT_ELEMENTS = ['script', 'style', 'template'];

/** Name the bot wall's vendor from its markup, or undefined when unknown. */
export function wallVendor(html: string): string | undefined {
  const head = html.slice(0, 60_000);
  return WALL_VENDORS.find(([tell]) => tell.test(head))?.[1];
}

/** Every vendor label wallVendor can return: the only vendor names wall state may store. */
export const WALL_VENDOR_LABELS: readonly string[] = [...new Set(WALL_VENDORS.map(([, label]) => label))];

/**
 * Markup of a challenge a person can solve in the page: a Cloudflare managed
 * challenge or Turnstile box, hCaptcha, reCAPTCHA, DataDome's captcha. Matched in
 * the raw HTML (these are script and widget markers, not prose).
 */
const INTERACTIVE_WIDGET =
  /_cf_chl_opt|cf-chl-(?!widget)|challenges\.cloudflare\.com|cf-turnstile|h-captcha|hcaptcha\.com|g-recaptcha|google\.com\/recaptcha|recaptcha\/api|captcha-delivery\.com|\.lsrecap\/recaptcha/i;

/** What kind of wall a response is (DESIGN botwall-research-20261203 §5). */
export type WallClassLabel = 'rate-limit' | 'challenge' | 'fingerprint' | 'unknown-wall';

/**
 * Classify a response the health check called a wall, or a rate limit. Pure: the
 * status, two response headers, and the same markers classifyHealth and wallVendor
 * read. The output is an enumerated label and nothing else, so nothing a page wrote
 * can be stored or reflected through it. A `policy` class comes from a rule or from
 * a real Chrome refused too, never from one response, so it is not returned here.
 *
 * - rate-limit: HTTP 429; a Retry-After on any error status; a 503 that is no wall.
 * - challenge: Cloudflare's `cf-mitigated: challenge`, or a solvable widget's markup.
 * - fingerprint: a wall with wall prose or a vendor's block page and nothing to solve
 *   (a 403 "access denied" is one: a human window cannot clear what it never shows).
 * - unknown-wall: walled, with no other signal.
 * Anything not walled and not rate-limited is undefined.
 */
export function classifyWall(o: {
  status: number;
  headers: Record<string, string>;
  html: string;
  fetchStatus: FetchStatus;
  /** The URL the page was read at: a challenge landing (wallLanding) is a challenge in any language. */
  url?: string;
}): WallClassLabel | undefined {
  const walledPage = o.fetchStatus === 'blocked';
  if (o.status === 429) return 'rate-limit';
  if (o.status >= 400 && (o.headers['retry-after'] ?? '').trim()) return 'rate-limit';
  if (o.status === 503 && !walledPage) return 'rate-limit';
  if (!walledPage) return undefined;
  if (wallLanding(o.url)) return 'challenge';
  const head = o.html.slice(0, 60_000);
  if (/^\s*challenge\s*$/i.test(o.headers['cf-mitigated'] ?? '') || INTERACTIVE_WIDGET.test(head)) return 'challenge';
  if (BLOCK_TELL.test(visibleText(o.html).slice(0, 60_000)) || wallVendor(o.html)) return 'fingerprint';
  return 'unknown-wall';
}

/** A vendor wall whose marker holds however long the page is (the `anyLength` entries). */
function strongWallVendor(html: string): boolean {
  const head = html.slice(0, 60_000);
  return WALL_VENDORS.some(([tell, , anyLength]) => anyLength && tell.test(head));
}
const LOGIN_TELL = /sign in to continue|log ?in to continue|please sign in|you must be logged in/i;
const PAYWALL_TELL = /subscribe to (read|continue)|subscribers only|this article is for subscribers|create a free account to (read|continue)|metered/i;
const NOTFOUND_TELL = /\b(404|page not found|page can.?t be found|no longer exists|content (is )?unavailable)\b/i;
const PARKED_TELL = /domain (is )?for sale|buy this domain|parked (free|domain)|courtesy of (godaddy|sedo)/i;
/**
 * The opening line of a consent banner, in the languages consent law most often
 * puts it in front of a reader: English, Italian, German, French, Spanish,
 * Dutch, Portuguese, Swedish. Phrase-shaped on purpose ("we use cookies", not
 * "cookie"), so prose that merely mentions cookies does not match. Swedish says
 * "kakor" as often as "cookies", and "kakor" is also biscuits, so it too is only
 * ever matched inside a phrase. Shared with consent.ts,
 * which uses it to recognise a banner it has never seen the vendor of.
 */
export const CONSENT_PROSE = new RegExp(
  [
    'we use cookies|cookies and similar technologies|this (site|website) uses cookies',
    'utilizziamo (i )?cookie|usiamo (i )?cookie|questo sito( web)? (utilizza|usa) (i )?cookie',
    'wir (verwenden|nutzen) cookies|diese (website|webseite|seite) (verwendet|nutzt) cookies',
    'nous utilisons des cookies|ce site( web)? utilise des cookies',
    'utilizamos cookies|usamos cookies|este sitio( web)? (utiliza|usa) cookies|este site (utiliza|usa) cookies',
    'wij gebruiken cookies|we gebruiken cookies|deze (website|site) gebruikt cookies',
    'vi använder (oss av )?(cookies|kakor)|(den här|denna) (webbplats(en)?|webbsida(n)?|sajt(en)?) använder (sig av )?(cookies|kakor)',
  ].join('|'),
  'i',
);
/**
 * Consent-notice prose. Matched against the START of the extracted body, never
 * the raw HTML: nearly every site embeds a cookie banner somewhere, so a markup
 * match proves nothing. What matters is whether the banner is what Readability
 * RETURNED, which happens on link-dense index pages where the notice is the only
 * substantial prose block. Scoped this way it will not fire on an article that
 * merely discusses cookies.
 */
const CONSENT_TELL = new RegExp(
  `privacy settings|manage (your )?cookie|accept all cookies|${CONSENT_PROSE.source}`,
  'i',
);

/**
 * Classify page health from the rendered HTML + HTTP status. Callers branch on
 * status, not content-type. `bodyText` (readable text, if already extracted)
 * sharpens soft-404 / paywall / truncation calls. `url`, the URL the page was read at,
 * names a challenge landing (wallLanding) whatever the page says or how long it is.
 */
export function classifyHealth(html: string, httpStatus = 200, bodyText?: string, url?: string): FetchStatus {
  if (httpStatus === 404) return '404';
  if (httpStatus === 403 || httpStatus === 429) return 'blocked';
  if (wallLanding(url)) return 'blocked';

  const body = bodyText ?? '';
  const short = body.length > 0 && body.length < 600;
  // Subscription sites (NYT, News Corp titles) embed regwall/paywall markup in
  // the DOM regardless of entitlement, so PAYWALL_TELL fires even on a full,
  // authenticated read. Only call it a wall when the content is actually gated —
  // missing or truncated body — not when a substantial article body came through.
  // The same reasoning covers the bot-wall tell below: a real CAPTCHA / "unusual
  // traffic" interstitial serves a tiny challenge page, whereas a full article
  // that merely REFERENCES a captcha in its edit UI (every Wikipedia page does)
  // is not blocked. A 403/429 status is still a hard block regardless of body.
  const substantial = body.length >= 1500;

  const head = html.slice(0, 60_000);
  // Two kinds of evidence: wall prose a person would read, or a vendor's
  // challenge markup (wallVendor) for walls that show no prose at all.
  if (!substantial && (BLOCK_TELL.test(visibleText(html).slice(0, 60_000)) || wallVendor(html))) return 'blocked';
  // A challenge page that is long only because of its own inline CSS and JS (Imperva
  // at gs1uk.org) is no article: a marker of the block page itself settles it.
  if (strongWallVendor(html)) return 'blocked';
  if (PARKED_TELL.test(head)) return 'parked';

  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? '';
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, '') ?? '';
  // Soft-404: 200 OK but the title/H1 announces not-found.
  if (NOTFOUND_TELL.test(title) || NOTFOUND_TELL.test(h1)) return '404';

  if (LOGIN_TELL.test(head) && short) return 'login-wall';
  if (PAYWALL_TELL.test(head) && !substantial) return 'paywall';
  // Consent notice returned AS the content. Only a real failure when the notice
  // opens the body and no substantial article came through with it; an article
  // about cookie law stays 'ok'.
  if (!substantial && CONSENT_TELL.test(body.slice(0, 300))) return 'consent-wall';
  // The site said the request failed. Checked after every named failure, so a wall
  // or a sign-in page served with an odd 4xx keeps its name. 410 Gone is a
  // not-found that stays so. Bounded below too: status 0 means no response at all.
  if (httpStatus >= 400 && httpStatus < 500) return httpStatus === 410 ? '404' : 'error-page';
  // An empty `bodyText` means "not extracted" here, as it does for `short` above;
  // web_fetch applies nearEmpty itself to a body that really is empty.
  if (body.length > 0 && nearEmpty(body)) return 'error-page';
  return 'ok';
}

/**
 * Whether readable text carries next to nothing: fewer than ten letters or digits.
 * amazon.se, 2026-12-01: Amazon's "an unexpected error has occurred" page came back
 * 200 with '.se' as the whole text and was reported 'ok'. The amount of text decides,
 * never the wording of a title, which is in whatever language the site speaks.
 * Ten is the lowest bar that catches that page while a short page that still says
 * something ('Contact Send', a form with its button) stays content.
 */
export function nearEmpty(text: string): boolean {
  return (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) < 10;
}

/**
 * Whether a render that carried a saved session may write its cookie jar back
 * over that session's file. Not after a wall or a sign-in redirect: a bot
 * manager answers a challenge by rewriting its own cookies (Akamai's bm_s /
 * bm_so / ak_bmsc on eBay), and saving those overwrites the jar the human
 * earned with the one the wall just flagged. MEASURED 2026-11-23: ebay.json,
 * captured by a human at 00:13Z, was last written at 02:21Z by a walled
 * web_fetch, and its Akamai cookies' expiries date them to that walled run.
 */
export function jarWorthKeeping(status: FetchStatus): boolean {
  // 'unreachable' too: no site answered, so the jar holds nothing the site said.
  // 'awaiting-human' is a wall like 'blocked', with a window open for the human.
  // 'error-page' writes back: the site answered as itself, as it does with a 404.
  // 'internal-error' too: the page was never classified, so it may have been a wall.
  return (
    status !== 'blocked' &&
    status !== 'awaiting-human' &&
    status !== 'login-wall' &&
    status !== 'unreachable' &&
    status !== 'internal-error'
  );
}

/**
 * Bot-manager cookies, by vendor: the browser's standing with the site's bot
 * defence, not the login. Anchored to the names each vendor sets, so an app cookie
 * that merely contains "bm" or "px" is never caught.
 *
 * WHY they are kept out of a write-back even after a good read. MEASURED 2026-11-23
 * on eBay: ebay.json held a good login, but every headless read re-minted Akamai's
 * bm_s / bm_so / bm_lso / bm_sv / bm_mi / _abck / ak_bmsc and Radware's __uzma… /
 * __ssds / __ssuzjsr… over the ones the human's own Chrome had earned, and a read
 * that came back as content wrote them all back. Once flagged they were replayed on
 * every read, and eBay answered search and item pages with its 403 "SORRY" page.
 * jarWorthKeeping only stops the write after a wall, which is too late: the read
 * that flagged them could itself come back clean.
 *
 * Wider than CLEARANCE_COOKIES in tools/session.ts, which names only the cookies
 * that PROVE a wall was cleared (clearanceSummary). Every one of those is here too.
 */
const BOT_MANAGER_COOKIE = new RegExp(
  [
    '^_abck$|^bm_[a-z]+$|^ak_bmsc$', // Akamai Bot Manager
    '^__uzm[a-z0-9]*$|^__ssds$|^__ssuzjsr\\w*$', // Radware / ShieldSquare (__uzma…__uzmf, __uzmaj2…)
    '^cf_clearance$|^__cf_bm$|^_cfuvid$', // Cloudflare
    '^datadome$', // DataDome
    '^reese84$|^visid_incap_\\w+$|^incap_ses_\\w+$|^nlbi_\\w+$', // Imperva / Incapsula
    '^_px\\w*$|^pxcts$', // HUMAN / PerimeterX
  ].join('|'),
  'i',
);

export function isBotManagerCookie(name: string): boolean {
  return BOT_MANAGER_COOKIE.test(name);
}

export interface JarCookie {
  name?: string;
  domain?: string;
  path?: string;
  [k: string]: unknown;
}
export interface Jar {
  cookies?: JarCookie[];
  origins?: unknown[];
  [k: string]: unknown;
}

/**
 * The jar a headless read writes back: the refreshed one, except that every
 * bot-manager cookie is the one already saved. A refreshed value never replaces a
 * saved one, and a bot cookie the saved jar lacks is never added: whatever a
 * headless browser earned with the bot defence is not the human's to keep.
 * Everything else (the auth cookies the site just rolled forward, localStorage)
 * comes from the refreshed jar, as before.
 */
export function keepSavedBotCookies(saved: Jar, refreshed: Jar): Jar {
  const bot = (c: JarCookie) => isBotManagerCookie(c.name ?? '');
  return {
    ...refreshed,
    cookies: [...(refreshed.cookies ?? []).filter((c) => !bot(c)), ...(saved.cookies ?? []).filter(bot)],
  };
}

// ── Readable content ─────────────────────────────────────────────────────────

/**
 * Parse rendered HTML into a document, never throwing. jsdom parses every <style>
 * block and style= attribute as it builds the tree, and its calc() resolver throws
 * on CSS it cannot read: stackoverflow.blog, 2026-12-01, ships OneTrust's banner
 * CSS with an uncompiled SCSS variable, `calc(100% - 2 * $facelift-left-right-margin)`,
 * and every extractor threw ") is expected". Nothing here reads CSS, so the page is
 * parsed again without it; a page that still will not parse is an empty document.
 */
function parseHtml(html: string, url: string): Document {
  try {
    return new JSDOM(html, { url }).window.document;
  } catch {
    /* CSS jsdom rejects, or a URL it rejects; try again without the CSS */
  }
  try {
    return new JSDOM(withoutCss(html), { url }).window.document;
  } catch {
    /* no URL either: an empty document, which cannot throw */
  }
  return new JSDOM('').window.document;
}

/**
 * The HTML with every <style> element and style= attribute taken out. One forward
 * pass with indexOf, as visibleText does, never a lazy regex over the document; the
 * one regex runs on a single tag. Script bodies are copied through untouched, and
 * a tag's end is found outside its quoted values, so `title="a > b"` cannot hide a
 * style= after it. An opener with no closer ends the scan.
 */
function withoutCss(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    const opens = (name: string) =>
      lower.startsWith(`<${name}`, lt) && !/[a-z0-9_-]/.test(lower.charAt(lt + name.length + 1));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end < 0) break;
      out.push(html.slice(lt, end + 3));
      i = end + 3;
      continue;
    }
    if (opens('style') || opens('script')) {
      const name = opens('style') ? 'style' : 'script';
      const close = lower.indexOf(`</${name}`, lt + name.length + 1);
      const end = close < 0 ? -1 : lower.indexOf('>', close);
      if (end < 0) break;
      if (name === 'script') out.push(html.slice(lt, end + 1));
      i = end + 1;
      continue;
    }
    let end = lt + 1;
    let quote = '';
    for (; end < html.length; end++) {
      const ch = html.charAt(end);
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
    }
    if (end >= html.length) break;
    out.push(html.slice(lt, end + 1).replace(/\sstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]*)/gi, ''));
    i = end + 1;
  }
  return out.join('');
}

export interface Readable {
  title: string;
  text: string;
  /** Data-table rows put back under a short Readability result (see dataTableRows). */
  tableRows?: number;
  /** Posts put in place of the Readability result (see extractListing). */
  listing?: number;
}

/**
 * Past this many UTF-16 units, Readability's title-vs-text comparison scores the pair as
 * not similar, without comparing. Its `_textSimilarity` checks every token of one side
 * against every token of the other, so a page with a 60 KB title (og:title, <title> or a
 * lone h1) and a 60 KB or many-times-repeated h1/h2 held the stdio server 3-11 s (P2).
 * Real titles and headings are a few hundred characters at most; over the cap the
 * heading Readability would have dropped as a repeat of the title stays in the text.
 */
const SIMILARITY_TEXT_MAX = 500;

/**
 * Readability, bounded for page content. Its title comparison is capped as above. Its
 * JSON-LD read stays on, since a JSON-LD headline is often the cleanest title, but a
 * block over LD_BLOCK_MAX is taken out first, as fromJsonLd skips it; Readability drops
 * every script before reading the text, so the readable text is unchanged.
 */
function readability(doc: Document): Readability {
  for (const block of doc.querySelectorAll('script[type="application/ld+json"]')) {
    if ((block.textContent ?? '').length > LD_BLOCK_MAX) block.remove();
  }
  const reader = new Readability(doc);
  const r = reader as unknown as { _textSimilarity?: (a: string, b: string) => number };
  const similarity = r._textSimilarity;
  if (typeof similarity === 'function') {
    r._textSimilarity = (a, b) =>
      a.length > SIMILARITY_TEXT_MAX || b.length > SIMILARITY_TEXT_MAX ? 0 : similarity.call(reader, a, b);
  }
  return reader;
}

/** Run Mozilla Readability over the rendered DOM; fall back to body text. */
export function extractReadable(html: string, url: string): Readable {
  const doc = parseHtml(html, url);
  const title = doc.title || '';
  try {
    const article = readability(doc.cloneNode(true) as Document).parse();
    if (article && article.textContent && article.textContent.trim().length > 0) {
      const text = article.textContent.trim();
      // A short result on a page with data tables is a header Readability kept in
      // place of the table it dropped; put the table back under it.
      if (text.length < 600) {
        const rows = dataTableRows(doc).filter((r) => !text.includes(r.split(' | ').pop() ?? r));
        if (rows.length) {
          return { title: article.title || title, text: `${text}\n\n${rows.join('\n')}`, tableRows: rows.length };
        }
      }
      return { title: article.title || title, text };
    }
  } catch {
    /* fall through to body text */
  }
  const text = (doc.body?.textContent ?? '').replace(/\s+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  return { title, text };
}

/**
 * Rows of the page's data tables, one "cell | cell" line each. Readability scores
 * link-dense blocks as navigation, so a results table whose every row links to a
 * detail page (a registry search, a listing) is dropped whole. Innermost tables
 * only, and only rows of three or more filled cells, in tables with at least two
 * such rows: layout tables nest, or hold a cell or two a row, and fail both tests.
 */
function dataTableRows(doc: Document): string[] {
  const rows: string[] = [];
  for (const table of doc.querySelectorAll('table')) {
    if (table.querySelector('table')) continue;
    const lines = [...table.querySelectorAll('tr')]
      .map((tr) =>
        [...tr.querySelectorAll('th, td')]
          .map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter(Boolean),
      )
      .filter((cells) => cells.length >= 3)
      .map((cells) => cells.join(' | '));
    if (lines.length >= 2) rows.push(...lines);
  }
  return rows;
}

// ── Citation (CSL-JSON), priority chain ──────────────────────────────────────

function splitName(full: string): CslAuthor {
  const name = full.trim().replace(/\s+/g, ' ');
  const parts = name.split(' ');
  if (parts.length === 1) return { family: parts[0] };
  return { family: parts[parts.length - 1], given: parts.slice(0, -1).join(' ') };
}

function parseDateParts(raw?: string | null): number[][] | undefined {
  if (!raw) return undefined;
  const m = /(\d{4})(?:[-/](\d{1,2}))?(?:[-/](\d{1,2}))?/.exec(raw);
  if (!m) return undefined;
  const parts = [Number(m[1])];
  if (m[2]) parts.push(Number(m[2]));
  if (m[3]) parts.push(Number(m[3]));
  return [parts];
}

function meta(doc: Document, sel: string): string | undefined {
  const el = doc.querySelector(sel);
  const v = el?.getAttribute('content') ?? el?.getAttribute('href') ?? el?.textContent;
  return v?.trim() || undefined;
}

/**
 * Lead-image metas, in trust order. eBay item pages, 2026-11-23: the listing photo
 * is in og:image and nowhere in the text or links web_fetch returns.
 */
const IMAGE_METAS = [
  'meta[property="og:image"]',
  'meta[property="og:image:secure_url"]',
  'meta[name="twitter:image"]',
  'meta[name="twitter:image:src"]',
];
/** Past this a value is not a photo's address; dropped, not cut, since a cut URL points elsewhere. */
const IMAGE_URL_MAX = 2048;

/**
 * The first lead-image meta that resolves against the page to an absolute http(s)
 * URL. The page chose it, so it rides inside the citation (and so inside the
 * quarantine); a javascript: or data: value is skipped for the next candidate.
 */
function leadImage(doc: Document, url: string): string | undefined {
  for (const sel of IMAGE_METAS) {
    const raw = meta(doc, sel);
    if (!raw) continue;
    let abs: URL;
    try {
      abs = new URL(raw, url);
    } catch {
      continue;
    }
    if (!/^https?:$/i.test(abs.protocol)) continue;
    const href = abs.toString();
    if (href.length <= IMAGE_URL_MAX) return href;
  }
  return undefined;
}

const ARTICLE_TYPES = /Article|NewsArticle|BlogPosting|ScholarlyArticle|Report|WebPage/;

/**
 * The candidate nodes of one parsed JSON-LD block, always an array. A site served
 * its `@graph` as an object keyed "1".."6" (an array serialised as an object),
 * 2026-12-08, and `for...of` over it failed the whole fetch. A `@graph` that is
 * one typed node is that node; a scalar `@graph` holds none.
 */
function ldNodes(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  const graph = (data as Record<string, unknown>)['@graph'];
  if (graph == null) return [data];
  if (Array.isArray(graph)) return graph;
  if (typeof graph !== 'object') return [];
  return '@type' in graph ? [graph] : Object.values(graph);
}

/** A JSON-LD text value: a non-empty string, or the first one in an array. Anything else is absent. */
function ldText(v: unknown): string | undefined {
  if (Array.isArray(v)) v = v.find((x) => typeof x === 'string' && x.trim());
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** The `name` of a JSON-LD person or organisation given as a string or as an object. */
function ldName(v: unknown): string | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? ldText((v as Record<string, unknown>).name) : ldText(v);
}

/**
 * Past this many UTF-16 units a JSON-LD block is skipped unparsed, for the next block
 * or the meta. The citation reads a handful of short fields; a block this size already
 * inlines a whole article body or catalogue, and the text the agent reads comes from
 * Readability over the page, never from here.
 */
const LD_BLOCK_MAX = 1024 * 1024;
/** Schema.org lists a node's types in a short array; past this many, the rest are not read. */
const LD_TYPES_MAX = 8;
/** A type name or IRI is tens of characters; a longer one is dropped, not cut, as no type. */
const LD_TYPE_NAME_MAX = 200;

/**
 * A node's `@type` as one string to test: its first few top-level strings, joined.
 * Nested arrays and objects are dropped unread. `Array.join` recursed into nested
 * arrays and rebuilt the inner string at every level, so a page nesting `@type` 3000
 * deep around 4 MB held the server 8.7 s and 3 GB (engineering-security, 2026-12-08).
 */
function ldType(v: unknown): string {
  return (Array.isArray(v) ? v.slice(0, LD_TYPES_MAX) : [v])
    .filter((t): t is string => typeof t === 'string' && t.length <= LD_TYPE_NAME_MAX)
    .join(' ');
}

function fromJsonLd(doc: Document): Partial<Citation> | undefined {
  const scripts = [...doc.querySelectorAll('script[type="application/ld+json"]')];
  for (const s of scripts) {
    // The block is page data: any shape it takes costs it its citation, never the fetch.
    const raw = s.textContent ?? '';
    if (raw.length > LD_BLOCK_MAX) continue;
    let nodes: unknown[];
    try {
      nodes = ldNodes(JSON.parse(raw));
    } catch {
      continue;
    }
    for (const node of nodes as any[]) {
      // One node's shape costs that node, never a valid Article later in the same @graph.
      try {
        const type = ldType(node?.['@type']);
        if (!ARTICLE_TYPES.test(type)) continue;
        const authorRaw: unknown = node.author;
        const authors = (Array.isArray(authorRaw) ? authorRaw : [authorRaw])
          .map(ldName)
          .filter((n): n is string => !!n)
          .map(splitName);
        const publisher: unknown = Array.isArray(node.publisher) ? node.publisher[0] : node.publisher;
        const issued = parseDateParts(ldText(node.datePublished));
        return {
          type: /News/.test(type) ? 'article-newspaper' : /Scholarly/.test(type) ? 'article-journal' : 'webpage',
          title: ldText(node.headline) ?? ldText(node.name),
          author: authors,
          'container-title': ldName(publisher),
          issued: issued ? { 'date-parts': issued } : undefined,
        };
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

/**
 * Build a CSL-JSON citation via the trust-ordered priority chain:
 * JSON-LD (high) → OG/article meta (high) → Dublin Core / highwire (high) →
 * visible byline (low). `dateConfidence` is `low` only when the date came from
 * a scraped byline, never from structured metadata.
 */
export function extractCitation(html: string, url: string): Citation {
  const doc = parseHtml(html, url);
  const title = doc.title || meta(doc, 'meta[property="og:title"]') || '';
  const image = leadImage(doc, url);
  // Every branch below spreads `base`, so the image rides along whichever one wins.
  const base: Citation = {
    type: 'webpage',
    title,
    author: [],
    URL: url,
    dateConfidence: 'low',
    ...(image && { image }),
  };

  // 1. JSON-LD (highest trust)
  const ld = fromJsonLd(doc);
  if (ld) {
    return {
      ...base,
      type: ld.type ?? base.type,
      title: ld.title || base.title,
      author: ld.author?.length ? ld.author : base.author,
      'container-title': ld['container-title'],
      issued: ld.issued,
      dateConfidence: ld.issued ? 'high' : 'low',
    };
  }

  // 2. OpenGraph / article meta + 3. Dublin Core / highwire
  const ogAuthor =
    meta(doc, 'meta[property="article:author"]') ||
    meta(doc, 'meta[name="author"]') ||
    meta(doc, 'meta[name="DC.creator"]') ||
    meta(doc, 'meta[name="citation_author"]');
  const ogDate =
    meta(doc, 'meta[property="article:published_time"]') ||
    meta(doc, 'meta[name="DC.date"]') ||
    meta(doc, 'meta[name="citation_publication_date"]') ||
    meta(doc, 'meta[itemprop="datePublished"]');
  const site = meta(doc, 'meta[property="og:site_name"]') || meta(doc, 'meta[name="citation_journal_title"]');

  if (ogAuthor || ogDate || site) {
    return {
      ...base,
      title: meta(doc, 'meta[property="og:title"]') || base.title,
      author: ogAuthor ? ogAuthor.split(/,| and /).map((a) => splitName(a)).filter((a) => a.family) : [],
      'container-title': site,
      issued: parseDateParts(ogDate) ? { 'date-parts': parseDateParts(ogDate)! } : undefined,
      dateConfidence: ogDate ? 'high' : 'low',
    };
  }

  // 4. Visible byline (low confidence)
  const byline =
    meta(doc, '[rel="author"]') || meta(doc, '.byline') || meta(doc, '.author') || meta(doc, '[itemprop="author"]');
  const timeEl = doc.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined;
  return {
    ...base,
    author: byline ? [splitName(byline.replace(/^by\s+/i, ''))] : [],
    issued: parseDateParts(timeEl) ? { 'date-parts': parseDateParts(timeEl)! } : undefined,
    dateConfidence: 'low',
  };
}

// ── CMS detection ─────────────────────────────────────────────────────────────

/** Best-effort CMS/platform detection; null when unknown. */
export function detectCms(html: string, headers: Record<string, string> = {}): string | null {
  const generator = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1];
  if (generator) {
    if (/wordpress/i.test(generator)) return 'WordPress';
    if (/drupal/i.test(generator)) return 'Drupal';
    if (/ghost/i.test(generator)) return 'Ghost';
    if (/hugo/i.test(generator)) return 'Hugo';
    return generator.split(' ')[0];
  }
  const powered = headers['x-powered-by'];
  if (powered && /wordpress|express|next/i.test(powered)) return powered;
  if (/cdn\.substack\.com|substackcdn/i.test(html)) return 'Substack';
  if (/wp-content\/|wp-includes\//i.test(html)) return 'WordPress';
  if (/\/_next\/static\//i.test(html)) return 'Next.js';
  if (/MediaWiki|mw-content-text/i.test(html)) return 'MediaWiki';
  if (/arxiv\.org/i.test(html) && /abs\//i.test(html)) return 'arXiv';
  return null;
}

// ── Post listings ────────────────────────────────────────────────────────────

/** One post on a listing page. Every string is the page's own, and stays in the quarantined body. */
export interface ListingEntry {
  title: string;
  /** Absolute http(s) permalink, resolved against the page URL. */
  url: string;
  /** ISO 8601, when the page gave a date that parses. */
  date?: string;
  author?: string;
  score?: number;
  comments?: number;
}

/**
 * The posts a listing page shows, in the page's own order (newest first on a
 * "new" or sort=new page), or [] when the page is not one. Readability picks a
 * single block, so a listing came back as one post's body (Reddit /r/<sub>/new/)
 * or a sign-up modal (Reddit search). MEASURED 2026-12-03 on the server-rendered
 * documents: a listing holds one <shreddit-post> per post, its fields in
 * attributes; a search holds one [data-testid=search-post-unit] per result.
 *
 * Only what the server rendered: Reddit loads the next batch on scroll, so a
 * listing gives the posts it rendered (how many varies by page). Pure and never throwing, like the rest.
 */
export function extractListing(html: string, url: string): ListingEntry[] {
  // Most pages are neither: skip the second parse.
  if (!html.includes('<shreddit-post') && !html.includes('search-post-unit')) return [];
  const doc = parseHtml(html, url);
  const posts = shredditPosts(doc, url).slice(0, MAX_LISTING);
  // Two or more: a post's own page carries one <shreddit-post>, itself, and keeps its body.
  if (posts.length >= 2 && !posts.some((p) => samePage(p.url, url))) return posts;
  return searchUnits(doc, url).slice(0, MAX_LISTING);
}

/** At most this many entries, as extractLinkIndex caps its lines: a page cannot make the body unbounded. */
const MAX_LISTING = 300;

/** A listing as the body text: one block per post, a labelled field per line, so no title can split a field. */
export function formatListing(entries: ListingEntry[]): string {
  return entries
    .map((e, i) => {
      const lines = [`${i + 1}. ${e.title}`, `url: ${e.url}`];
      if (e.date) lines.push(`date: ${e.date}`);
      if (e.author) lines.push(`author: ${e.author}`);
      const counts = [
        e.score !== undefined ? `score: ${e.score}` : '',
        e.comments !== undefined ? `comments: ${e.comments}` : '',
      ].filter(Boolean);
      if (counts.length) lines.push(counts.join(' · '));
      return lines.join('\n');
    })
    .join('\n\n');
}

function shredditPosts(doc: Document, url: string): ListingEntry[] {
  const out: ListingEntry[] = [];
  for (const el of doc.querySelectorAll('shreddit-post')) {
    // `permalink`, never `content-href`: on a link post that is the site it links to.
    const entry = listingEntry(url, el.getAttribute('post-title'), el.getAttribute('permalink'), {
      date: el.getAttribute('created-timestamp'),
      author: el.getAttribute('author'),
      score: el.getAttribute('score'),
      comments: el.getAttribute('comment-count'),
    });
    if (entry) out.push(entry);
  }
  return dedupEntries(out);
}

function searchUnits(doc: Document, url: string): ListingEntry[] {
  const out: ListingEntry[] = [];
  for (const unit of doc.querySelectorAll('[data-testid="search-post-unit"]')) {
    const a = unit.querySelector('a[data-testid="post-title"]');
    const title = a?.getAttribute('aria-label') || unit.querySelector('[data-testid="post-title-text"]')?.textContent;
    // The counter row reads "<n> vote · <n> comment(s)"; the number attribute is exact.
    const counts: { score?: string; comments?: string } = {};
    for (const span of unit.querySelectorAll('[data-testid="search-counter-row"] span')) {
      const n = span.querySelector('faceplate-number')?.getAttribute('number');
      if (!n) continue;
      const label = span.textContent ?? '';
      if (/comment/i.test(label)) counts.comments = n;
      else if (/vote/i.test(label)) counts.score = n;
    }
    const entry = listingEntry(url, title, a?.getAttribute('href'), {
      date: unit.querySelector('faceplate-timeago[ts]')?.getAttribute('ts'),
      author: trackedAuthor(unit),
      ...counts,
    });
    if (entry) out.push(entry);
  }
  return dedupEntries(out);
}

/** The author a search result names only in its tracking JSON (`profile.name`). */
function trackedAuthor(unit: Element): string | undefined {
  for (const el of unit.querySelectorAll('[data-faceplate-tracking-context]')) {
    try {
      const ctx = JSON.parse(el.getAttribute('data-faceplate-tracking-context') ?? '') as { profile?: { name?: unknown } } | null;
      const name = ctx?.profile?.name;
      if (typeof name === 'string' && name) return name;
    } catch {
      /* not JSON: try the next one */
    }
  }
  return undefined;
}

/** An entry, or undefined when it has no title or no http(s) permalink. Every field is bounded. */
function listingEntry(
  pageUrl: string,
  title: string | null | undefined,
  href: string | null | undefined,
  more: { date?: string | null; author?: string | null; score?: string | null; comments?: string | null },
): ListingEntry | undefined {
  const t = oneLine(title, 300);
  if (!t || !href) return undefined;
  let abs: URL;
  try {
    abs = new URL(href, pageUrl);
  } catch {
    return undefined;
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return undefined;
  // A permalink with user:pass@ in it is no post's address; and a post on this
  // listing lives on the listing's own site, so another site's URL is not one.
  if (abs.username || abs.password) return undefined;
  try {
    if (registrableDomain(abs.hostname) !== registrableDomain(new URL(pageUrl).hostname)) return undefined;
  } catch {
    return undefined;
  }
  const entry: ListingEntry = { title: t, url: abs.toString() };
  const date = isoDate(more.date);
  if (date) entry.date = date;
  const author = oneLine(more.author, 64);
  if (author) entry.author = author;
  const score = count(more.score);
  if (score !== undefined) entry.score = score;
  const comments = count(more.comments);
  if (comments !== undefined) entry.comments = comments;
  return entry;
}

/** Whitespace collapsed, control characters gone, cut to `max`. */
function oneLine(s: string | null | undefined, max: number): string {
  const t = (s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function count(s: string | null | undefined): number | undefined {
  return s && /^-?\d{1,12}$/.test(s.trim()) ? Number(s.trim()) : undefined;
}

/**
 * A page's timestamp as ISO 8601, or undefined. Reddit writes microseconds and a
 * colon-less offset (`2026-12-03T19:58:03.340000+0000`), which Date does not
 * promise to parse, so that form is put into one it does first. Never throws.
 */
export function isoDate(s: string | null | undefined): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec((s ?? '').trim());
  if (!m) return undefined;
  const ms = m[2] ? `.${m[2].slice(0, 3).padEnd(3, '0')}` : '';
  const zone = !m[3] || m[3] === 'Z' ? 'Z' : `${m[3].slice(0, 3)}:${m[3].slice(-2)}`;
  const t = Date.parse(`${m[1]}${ms}${zone}`);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

/** Whether two URLs are the same page, ignoring query, fragment and a trailing slash. */
function samePage(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const p = (u: URL) => u.pathname.replace(/\/+$/, '');
    return x.host === y.host && p(x) === p(y);
  } catch {
    return false;
  }
}

function dedupEntries(entries: ListingEntry[]): ListingEntry[] {
  const seen = new Set<string>();
  return entries.filter((e) => !seen.has(e.url) && (seen.add(e.url), true));
}

// ── Lead harvesting (deep_research; only when links:true) ─────────────────────

const REF_SECTION = /(references|bibliography|works cited|citations|sources|further reading)/i;

export interface Leads {
  links: string[];
  references: string[];
}

/**
 * Which links `harvestLinks` returns.
 *
 *   outbound    only links leaving this host. The research-lead default, and the
 *               historical behaviour: every existing caller relies on it.
 *   same-origin only links staying on this host. What site enumeration needs
 *               (archives, indexes, tables of contents) and what `outbound`
 *               silently returns nothing for.
 *   all         both.
 */
export type LinkScope = 'outbound' | 'same-origin' | 'all';

/**
 * Harvest links from the page and, separately, the links in any
 * reference/bibliography section. Returned apart so the upstream harvester does
 * not re-parse. Only called when web_fetch is invoked with links:true.
 *
 * Scope defaults to `outbound` so existing callers are unaffected. Outbound
 * harvesting stays scoped to the main content (leads live in prose); the
 * on-site scopes scan the whole body, because navigation and listing markup
 * usually sits outside <main>/<article>.
 */
export function harvestLinks(html: string, url: string, scope: LinkScope = 'outbound'): Leads {
  const doc = parseHtml(html, url);
  let origin = '';
  try {
    origin = new URL(url).hostname;
  } catch {
    /* keep origin empty → treat all as outbound */
  }

  const abs = (href: string): string | undefined => {
    try {
      return new URL(href, url).toString();
    } catch {
      return undefined;
    }
  };
  const isHttp = (u: string) => /^https?:\/\//i.test(u);
  const outbound = (u: string) => {
    try {
      return new URL(u).hostname !== origin;
    } catch {
      return false;
    }
  };

  // Reference section: find a heading matching REF_SECTION, take links after it.
  const references: string[] = [];
  const headings = [...doc.querySelectorAll('h1,h2,h3,h4,section,div')];
  for (const h of headings) {
    const label = (h.getAttribute('id') || h.textContent || '').slice(0, 40);
    if (REF_SECTION.test(label)) {
      for (const a of h.querySelectorAll('a[href]')) {
        const u = abs(a.getAttribute('href') ?? '');
        if (u && isHttp(u)) references.push(u);
      }
    }
  }

  const links: string[] = [];
  const root = scope === 'outbound' ? doc.querySelector('main, article') ?? doc.body : doc.body;
  const wanted = (u: string) =>
    scope === 'all' ? true : scope === 'outbound' ? outbound(u) : !outbound(u);
  for (const a of root?.querySelectorAll('a[href]') ?? []) {
    const u = abs(a.getAttribute('href') ?? '');
    if (u && isHttp(u) && wanted(u)) links.push(u);
  }

  const cap = scope === 'outbound' ? 100 : 500;
  return { links: dedup(links).slice(0, cap), references: dedup(references).slice(0, 100) };
}

/**
 * Render a link-dense page as a readable index: one "text | url" line per
 * on-site link that carries a label. Used as the body when Readability returned
 * a consent notice (or near-nothing) on a page that is plainly a listing, so an
 * archive or table of contents stops being a dead end.
 */
export function extractLinkIndex(html: string, url: string, max = 300): string {
  const doc = parseHtml(html, url);
  let origin = '';
  try {
    origin = new URL(url).hostname;
  } catch {
    /* no origin means no same-host filter */
  }
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const a of doc.body?.querySelectorAll('a[href]') ?? []) {
    if (lines.length >= max) break;
    let abs: URL;
    try {
      abs = new URL(a.getAttribute('href') ?? '', url);
    } catch {
      continue;
    }
    if (!/^https?:$/i.test(abs.protocol)) continue;
    if (origin && abs.hostname !== origin) continue;
    const label = (a.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!label || label.length > 200) continue;
    const href = abs.toString();
    if (seen.has(href)) continue;
    seen.add(href);
    lines.push(`${label} | ${href}`);
  }
  return lines.join('\n');
}

function dedup(xs: string[]): string[] {
  return [...new Set(xs)];
}

// ── PDF text ──────────────────────────────────────────────────────────────────

/**
 * Extract text from PDF bytes (scholarly sources are mostly PDFs). Uses
 * pdfjs-dist; image-only PDFs return empty text (OCR is an escalation-only hook,
 * intentionally not wired here). Never throws into the caller.
 */
export async function extractPdfText(bytes: Uint8Array): Promise<Readable> {
  try {
    const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: true }).promise;
    const out: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      out.push(content.items.map((it: any) => ('str' in it ? it.str : '')).join(' '));
    }
    const meta = await doc.getMetadata().catch(() => undefined);
    const title = (meta?.info as any)?.Title?.trim() || '';
    return { title, text: out.join('\n').replace(/[ \t]{2,}/g, ' ').trim() };
  } catch (err) {
    return { title: '', text: '' };
  }
}
