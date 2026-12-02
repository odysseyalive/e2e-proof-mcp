/**
 * consent.ts: cookie-consent handling for the stealth fetch path.
 *
 * Two layers, cheapest first:
 *
 *   1. SEED. A domain registry of consent cookies pre-written into the context
 *      before the first navigation, so the banner never renders at all. Use this
 *      for sites whose accept-cookie is known and stable.
 *
 *   2. DISMISS. For everything else, click the banner's accept control after
 *      load and before extraction. The shared fetch context is a PERSISTENT
 *      profile, so whatever the site sets on accept is written to disk and every
 *      later fetch of that domain skips the banner permanently. One click per
 *      domain, ever.
 *
 * Why this matters beyond politeness: a consent banner is usually the only
 * substantial prose block on a link-dense index page, so Readability selects the
 * privacy notice AS the article and the real content is silently discarded. That
 * failure is invisible without this module (see CONSENT_TELL in extract.ts).
 *
 * Never throws into the caller. A banner that cannot be dismissed degrades to
 * the consent-wall status rather than an exception.
 *
 * IMPORTANT: never log to stdout (MCP stdio stream). Use stderr.
 */

import type { BrowserContext, Page } from 'playwright';
import { CONSENT_PROSE } from './extract.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:consent]', ...args);

/** Cookies known to suppress a domain's consent UI outright. */
interface ConsentSeed {
  name: string;
  value: string;
  domain: string;
  path: string;
}

/**
 * Registry of pre-seedable consent cookies. Add a row when a domain's accept
 * cookie is known and stable; otherwise rely on the dismiss pass below.
 */
export const CONSENT_SEEDS: ConsentSeed[] = [
  // Google: suppresses the EU consent interstitial so the SERP renders.
  { name: 'SOCS', value: 'CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg', domain: '.google.com', path: '/' },
  { name: 'CONSENT', value: 'YES+cb', domain: '.google.com', path: '/' },
];

/** Pre-seed known consent cookies so those sites render content, not a wall. */
export async function seedConsent(context: BrowserContext): Promise<void> {
  try {
    await context.addCookies(CONSENT_SEEDS);
  } catch (err) {
    log('consent seed skipped:', err instanceof Error ? err.message : err);
  }
}

/**
 * Accept-control selectors for the common consent frameworks, plus per-site
 * entries for custom implementations. Ordered most-specific first.
 */
export const ACCEPT_SELECTORS = [
  '#onetrust-accept-btn-handler', // OneTrust
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll', // Cookiebot (granular)
  '#CybotCookiebotDialogBodyButtonAccept', // Cookiebot (simple)
  '.truste-button1', // TrustArc
  '#didomi-notice-agree-button', // Didomi
  'button[data-testid="uc-accept-all-button"]', // Usercentrics
  'a.rcb-btn-accept-all', // Real Cookie Banner (WordPress); only with its anti-ad-blocker off
  '.cmplz-accept', // Complianz (WordPress)
  '.iubenda-cs-accept-btn', // iubenda
  '.cky-btn-accept', // CookieYes
  '#sp-cc-accept', // Amazon (duckduckgo/autoconsent's amazon rule); its decline is #sp-cc-rejectall-link
  'button.lnc-accept', // jw.org / wol.jw.org
  '.lnc-button--primary', // jw.org fallback (Accept is the primary control)
];

/**
 * Accept labels that name what is accepted: all of it, or the cookies. Only these
 * admit a control in a dialog that is consent-ish by its prose alone (R2), since a
 * bare "Accept" or "OK" there could answer anything the dialog asks.
 */
const SCOPED_ACCEPT_LABELS = [
  'accept all|accept all cookies|accept cookies|allow all|allow all cookies|allow cookies',
  'accetta tutti|accetta tutto|accetta tutti i cookie',
  'alle akzeptieren|alle cookies akzeptieren|alle zulassen',
  'tout accepter|accepter tout',
  'aceptar todo|aceptar todas|aceptar todas las cookies',
  'alles accepteren|alle cookies accepteren',
  'aceitar todos|aceitar tudo',
  'godkänn alla|godkänn alla cookies|godkänn alla kakor|godkänn cookies|godkänn kakor',
  'acceptera alla|acceptera alla cookies|acceptera alla kakor|acceptera cookies|acceptera kakor',
  'tillåt alla|tillåt alla cookies|tillåt alla kakor',
];

/** Accept labels that say yes without saying to what. */
const GENERIC_ACCEPT_LABELS = [
  'accept|agree|i agree|got it|ok',
  'accetta|accetto',
  'akzeptieren|zustimmen|einverstanden',
  "accepter|j[’']accepte|accepter et fermer",
  'aceptar|acepto',
  'accepteren',
  'aceitar|aceito',
  'godkänn|jag godkänner|acceptera',
];

/**
 * Vendor defaults the selector pass's label check must still pass (R1): OneTrust,
 * Didomi and TrustArc word their accept control this way, around notice text
 * CONSENT_PROSE may not know ("By clicking ...", "We and our partners ...").
 * Their banners are reached by vendor id, so the text fallback does not read
 * these (E3): there an "Agree and proceed" could answer a terms banner.
 */
const VENDOR_ACCEPT_LABELS = ['i accept|accept and close|accept & close|agree and close|agree & close|agree and proceed'];

const wholeLabel = (alternatives: string[]) => new RegExp(`^\\s*(${alternatives.join('|')})\\s*$`, 'i');

/**
 * Button text that means "accept", for the selector pass's label check. The
 * whole label must match, so "Rifiuta", "Alle ablehnen", "Continua senza
 * consenso" and "Godkänn endast nödvändiga" never do: a click always accepts,
 * never declines.
 */
export const ACCEPT_TEXT = wholeLabel([...SCOPED_ACCEPT_LABELS, ...GENERIC_ACCEPT_LABELS, ...VENDOR_ACCEPT_LABELS]);

/** ACCEPT_TEXT without the vendor defaults: what the framework-agnostic fallback reads (E3). */
export const FALLBACK_ACCEPT_TEXT = wholeLabel([...SCOPED_ACCEPT_LABELS, ...GENERIC_ACCEPT_LABELS]);

/** The scoped half of ACCEPT_TEXT: what a prose-admitted dialog needs (R2). */
export const SCOPED_ACCEPT_TEXT = wholeLabel(SCOPED_ACCEPT_LABELS);

/**
 * Markup that indicates a consent UI is present. Cheap gate: when this does not
 * match, dismissal is skipped entirely and no selector work happens.
 */
export const CONSENT_MARKUP = new RegExp(
  'privacy settings|cookie[- ](consent|banner|notice|policy)|onetrust|cybotcookiebot|truste|didomi|usercentrics|' +
    'lnc-accept|real-cookie-banner|consent-skip-blocker|cmplz|complianz|iubenda|cky-(btn|consent)|cookieyes|' +
    // Amazon: its accept control is the tell, whatever language the storefront's banner is in.
    'sp-cc-accept|' +
    CONSENT_PROSE.source,
  'i',
);

/** How many hits of one selector are looked at: a look-alike first in the DOM must not hide the real banner. */
const MAX_SELECTOR_HITS = 5;

/**
 * Longest text an ancestor may hold and still vouch for a selector hit: a banner's
 * notice and buttons, a few hundred characters, fit well under it; a page wrapper
 * with no landmark elements does not (F1).
 */
const MAX_NOTICE_CHARS = 1_000;

/** Page content, never a consent banner: an ancestor that is or holds one ends the walk (F1). */
const PAGE_LANDMARKS = 'main, article, footer, nav, [role="main"], [role="article"], [role="contentinfo"], [role="navigation"]';

/**
 * Dismiss a cookie-consent banner if one is present. Returns true when a control
 * was clicked. Safe to call on every fetch: it no-ops fast when the page has no
 * consent markup, and it never throws.
 *
 * A selector hit is clicked only when it reads as a consent accept: its own label
 * passes ACCEPT_TEXT, or a near ancestor's own text is a consent notice. Page
 * content can carry a vendor's id or class on any control (a forum post keeping
 * id="sp-cc-accept"), and this runs on every fetch, with a captured session too.
 *
 * The text fallback only considers controls sitting inside a consent-ish
 * container, so an ordinary "OK" button elsewhere on the page is never clicked.
 * A container is consent-ish by its id/class, or, for banners whose classes are
 * hashed (Real Cookie Banner), by being a dialog whose own text reads as a
 * consent notice; such a dialog's control must also name what it accepts
 * (SCOPED_ACCEPT_TEXT), not just say "Accept" or "OK".
 */
export async function dismissConsent(page: Page): Promise<boolean> {
  try {
    const html = await page.content();
    if (!CONSENT_MARKUP.test(html)) return false;

    for (const selector of ACCEPT_SELECTORS) {
      try {
        // page.locator pierces open shadow roots (Usercentrics renders in one).
        const hits = page.locator(selector);
        const count = Math.min(await hits.count(), MAX_SELECTOR_HITS);
        for (let i = 0; i < count; i++) {
          const el = hits.nth(i);
          if (!(await el.isVisible())) continue;
          const args: [string, string, string, number] = [ACCEPT_TEXT.source, CONSENT_PROSE.source, PAGE_LANDMARKS, MAX_NOTICE_CHARS];
          if (!(await el.evaluate(readsAsConsentAccept, args))) {
            log(`skipped ${selector} on ${hostOf(page)}: neither its label nor its container reads as consent`);
            continue;
          }
          await el.click({ timeout: 1_500, noWaitAfter: true });
          await settle(page);
          log(`dismissed via ${selector} on ${hostOf(page)}`);
          return true;
        }
      } catch {
        /* selector absent or not clickable; try the next one */
      }
    }

    // Framework-agnostic fallback, scoped to a consent container.
    const clicked = await page
      .evaluate(([pattern, scopedPattern, prosePattern]: [string, string, string]) => {
        const accept = new RegExp(pattern, 'i');
        const scoped = new RegExp(scopedPattern, 'i');
        const prose = new RegExp(prosePattern, 'i');
        /** 'markup' by a consent-ish id or class, 'prose' by a dialog's own text, null when neither. */
        const consentContainer = (el: Element): 'markup' | 'prose' | null => {
          let node: Element | null = el;
          for (let depth = 0; node && depth < 6; depth++) {
            const id = node.id || '';
            const cls = typeof node.className === 'string' ? node.className : '';
            if (/cookie|consent|privacy|gdpr|banner/i.test(`${id} ${cls}`)) return 'markup';
            node = node.parentElement;
          }
          // Hashed class names: accept a dialog only when its text is a consent notice.
          const dialog = el.closest('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
          return dialog && prose.test(dialog.textContent || '') ? 'prose' : null;
        };
        const controls = [...document.querySelectorAll('button, a[role="button"], input[type="button"]')];
        for (const control of controls) {
          const label = (control as HTMLElement).innerText || (control as HTMLInputElement).value || '';
          if (!accept.test(label)) continue;
          const container = consentContainer(control);
          if (!container) continue;
          // A dialog admitted by its prose alone asks for a label naming what is
          // accepted: a bare "Accept" or "OK" there could answer anything it asks (R2).
          if (container === 'prose' && !scoped.test(label)) continue;
          (control as HTMLElement).click();
          return true;
        }
        return false;
      }, [FALLBACK_ACCEPT_TEXT.source, SCOPED_ACCEPT_TEXT.source, CONSENT_PROSE.source] as [string, string, string])
      .catch(() => false);

    if (clicked) {
      await settle(page);
      log(`dismissed via text fallback on ${hostOf(page)}`);
    }
    return clicked;
  } catch (err) {
    log('dismiss skipped:', err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Runs in the page, on one selector hit. True when its label is an accept label,
 * or when one of its nearest ancestors (crossing shadow roots) has text that reads
 * as a consent notice. The walk ends at <body>, at an ancestor that is or holds
 * page content (main, article, footer, nav), and at one whose text is longer than
 * a notice: a site wrapper (#app, #root, #__next) holds the article and the
 * footer's cookie line both, and must not vouch for a control in the article (F1).
 * Self-contained: Playwright serialises it into the page.
 */
function readsAsConsentAccept(
  el: Element,
  [pattern, prosePattern, landmarks, maxNoticeChars]: [string, string, string, number],
): boolean {
  const label = (el as HTMLElement).innerText || (el as HTMLInputElement).value || '';
  if (new RegExp(pattern, 'i').test(label)) return true;
  const prose = new RegExp(prosePattern, 'i');
  const up = (n: Element): Element | null => {
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode();
    return root instanceof ShadowRoot ? root.host : null;
  };
  let node = up(el);
  for (let depth = 0; node && depth < 6; depth++) {
    if (node === document.body || node === document.documentElement) return false;
    if (node.matches(landmarks) || node.querySelector(landmarks)) return false;
    const text = (node.textContent || '').replace(/\s+/g, ' ');
    if (text.length > maxNoticeChars) return false;
    if (prose.test(text)) return true;
    node = up(node);
  }
  return false;
}

/** Let the banner tear down and any deferred content render. */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 2_000 }).catch(() => {});
  await page.waitForTimeout(200).catch(() => {});
}

function hostOf(page: Page): string {
  try {
    return new URL(page.url()).hostname;
  } catch {
    return page.url();
  }
}
