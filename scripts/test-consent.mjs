#!/usr/bin/env node
// T1 acceptance — cookie-consent dismissal patterns (deterministic).
// Exercises the pure parts of src/consent.ts (dist/). Run: node --test
// The dismissConsent tests drive a real Chromium on synthetic local pages (no
// network) and run only with PLAYWRIGHT_MCP_TEST_BROWSER=1, like the rest of the gate.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACCEPT_TEXT, ACCEPT_SELECTORS, CONSENT_MARKUP, FALLBACK_ACCEPT_TEXT, SCOPED_ACCEPT_TEXT, dismissConsent } from '../dist/consent.js';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';

test('ACCEPT_TEXT: accept-all wording matches in every supported language', () => {
  for (const label of [
    'Accept all',
    ' Accetta tutti',
    'Accetta',
    'Alle akzeptieren',
    'Alle zulassen',
    'Tout accepter',
    "J'accepte",
    'J’accepte',
    'Aceptar todas',
    'Aceptar',
    'Alles accepteren',
    'Aceitar todos',
  ]) {
    assert.match(label, ACCEPT_TEXT, label);
  }
});

test('ACCEPT_TEXT: reject and continue-without wording never matches', () => {
  for (const label of [
    'Rifiuta',
    'Rifiuta tutti',
    'Continua senza consenso',
    'Alle ablehnen',
    'Tout refuser',
    'Continuer sans accepter',
    'Rechazar',
    'Alles weigeren',
    'Rejeitar',
    'Preferenze sulla privacy individuali',
    'Accetta solo i necessari',
  ]) {
    assert.doesNotMatch(label, ACCEPT_TEXT, label);
  }
});

test('CONSENT_MARKUP: recognises the atergolupi Real Cookie Banner and the WordPress/SaaS vendors', () => {
  // atergolupi.com, 2026-11-08: the banner root as served (id is per request).
  assert.match(
    '<div id="a7d139b4b-903f-4b76-bae7-5572410c6223" consent-skip-blocker="1" class="" data-bg="background-color: rgba(0, 0, 0, 0.380);">',
    CONSENT_MARKUP,
  );
  assert.match('<link href="/wp-content/plugins/real-cookie-banner/public/x.css">', CONSENT_MARKUP);
  assert.match('<div id="cmplz-cookiebanner-container">', CONSENT_MARKUP);
  assert.match('<button class="iubenda-cs-accept-btn">', CONSENT_MARKUP);
  assert.match('<div class="cky-consent-container">', CONSENT_MARKUP);
  assert.match('<p>Utilizziamo cookie e tecnologie simili</p>', CONSENT_MARKUP);
  assert.match('<p>Wir verwenden Cookies</p>', CONSENT_MARKUP);
  assert.doesNotMatch('<article><p>Una ricetta per i biscotti al burro.</p></article>', CONSENT_MARKUP);
});

test('ACCEPT_SELECTORS: carries the accept control of each added vendor', () => {
  for (const sel of ['a.rcb-btn-accept-all', '.cmplz-accept', '.iubenda-cs-accept-btn', '.cky-btn-accept']) {
    assert.ok(ACCEPT_SELECTORS.includes(sel), sel);
  }
});

// i1, 2026-12-01: Swedish. An amazon.se page came back as its cookie notice, which
// nothing here recognised. Every Swedish fixture below is synthetic.
test('ACCEPT_TEXT: Swedish accept wording matches', () => {
  for (const label of [
    'Godkänn',
    'Godkänn alla',
    'Godkänn alla cookies',
    'GODKÄNN ALLA KAKOR',
    'Acceptera',
    ' Acceptera alla ',
    'Acceptera alla cookies',
    'Jag godkänner',
    'Tillåt alla',
    'Tillåt alla cookies',
  ]) {
    assert.match(label, ACCEPT_TEXT, label);
  }
});

test('ACCEPT_TEXT: Swedish decline, necessary-only and settings wording never matches', () => {
  for (const label of [
    'Avböj',
    'Avböj alla',
    'Neka',
    'Neka alla',
    'Avvisa',
    'Avvisa alla',
    'Endast nödvändiga',
    'Endast nödvändiga cookies',
    'Anpassa',
    'Anpassa cookies',
    'Inställningar',
    'Cookie-inställningar',
    'Hantera cookies',
    'Spara inställningar',
    // Accept-prefixed partial consent: the whole label must match, so these never do.
    'Acceptera endast nödvändiga',
    'Godkänn endast nödvändiga',
    'Godkänn nödvändiga',
    'Godkänn valda',
    'Tillåt urval',
    'Fortsätt utan att godkänna',
  ]) {
    assert.doesNotMatch(label, ACCEPT_TEXT, label);
  }
});

test('CONSENT_MARKUP: recognises Swedish banner prose and the Amazon banner, not a baking page', () => {
  assert.match('<p>Vi använder cookies för att ge dig en bättre upplevelse.</p>', CONSENT_MARKUP);
  assert.match('<p>Vi använder oss av kakor.</p>', CONSENT_MARKUP);
  assert.match('<p>Den här webbplatsen använder kakor.</p>', CONSENT_MARKUP);
  assert.match('<p>DENNA WEBBPLATS ANVÄNDER COOKIES</p>', CONSENT_MARKUP);
  assert.match('<input type="submit" id="sp-cc-accept" name="accept">', CONSENT_MARKUP);
  // "Kakor" is also biscuits: a recipe is not a banner.
  assert.doesNotMatch('<article><p>Sju sorters kakor. Vi bakar kakor med smör.</p></article>', CONSENT_MARKUP);
});

test('ACCEPT_SELECTORS: carries Amazon\'s accept control', () => {
  // Amazon's banner (form#sp-cc in #sp-cc-wrapper): accept is #sp-cc-accept, decline
  // #sp-cc-rejectall-link. Cited from duckduckgo/autoconsent rules/autoconsent/amazon.json.
  assert.ok(ACCEPT_SELECTORS.includes('#sp-cc-accept'));
  assert.ok(!ACCEPT_SELECTORS.some((sel) => /reject|customi[sz]e/i.test(sel)), 'no decline control is listed');
});

// What a click leaves behind: each control records its own id, so the test can
// tell an accept from a decline, and from no click at all.
const MARK = 'document.body.dataset.clicked = this.id';

// A hashed-class dialog, the Real Cookie Banner shape: no consent-ish id or class
// anywhere, so only the Swedish prose can open the gate and admit the dialog.
const swedishDialog = (prose, accept) => `<!doctype html><html lang="sv"><head><meta charset="utf-8"><title>Nyheter</title></head>
<body><main><h1>Nyheter</h1><p>Dagens artiklar.</p></main>
<div class="x7f3a q2" role="dialog" aria-modal="true"><p>${prose}</p>
<button id="decline" onclick="${MARK}">Avböj alla</button>
<button id="necessary" onclick="${MARK}">Godkänn endast nödvändiga</button>
<button id="settings" onclick="${MARK}">Inställningar</button>
<button id="accept" onclick="${MARK}">${accept}</button></div></body></html>`;

// Amazon-shaped, after the autoconsent rule: form#sp-cc inside #sp-cc-wrapper, the
// decline control first in the DOM, and no banner prose the gate knows, so only
// the Amazon markup tell can open it.
const AMAZON = `<!doctype html><html lang="sv"><head><meta charset="utf-8"><title>Amazon.se</title></head>
<body><div id="sp-cc-wrapper"><form id="sp-cc" method="post" action="/cookieprefs"
  onsubmit="event.preventDefault(); document.body.dataset.clicked = event.submitter.id">
<h4>Välj cookie-inställningar</h4>
<span class="a-button"><input type="submit" id="sp-cc-rejectall-link" name="rejectall" value="Avvisa"></span>
<a id="sp-cc-customize" href="#" onclick="${MARK}; return false">Anpassa cookies</a>
<span class="a-button a-button-primary"><input type="submit" id="sp-cc-accept" name="accept" value="Acceptera"></span>
</form></div><div id="dp"><h1>Produkt</h1></div></body></html>`;

test('dismissConsent: clicks accept, never decline, on Swedish and Amazon banners', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };

  for (const [prose, accept] of [
    ['Vi använder cookies för att webbplatsen ska fungera och för att mäta trafiken.', 'Godkänn alla'],
    ['Den här webbplatsen använder kakor för statistik och annonser.', 'Acceptera alla kakor'],
  ]) {
    assert.deepEqual(await clickedOn(swedishDialog(prose, accept)), { dismissed: true, clicked: 'accept' }, accept);
  }
  assert.deepEqual(await clickedOn(AMAZON), { dismissed: true, clicked: 'sp-cc-accept' }, 'Amazon');
  // The same Swedish dialog with no accept control at all: nothing is clicked.
  const declineOnly = swedishDialog('Vi använder cookies.', 'Neka').replace('id="accept"', 'id="deny"');
  assert.deepEqual(await clickedOn(declineOnly), { dismissed: false, clicked: null }, 'decline only');
});

// R1 (engineering-security, i1 review): a selector hit was clicked on its id or class
// alone. dismissConsent runs on every HTML fetch, with a captured session too, so page
// content carrying a vendor's id or class on another control got clicked. A hit is now
// clicked only when its label is an accept label, or a near ancestor's own text is a
// consent notice.
test('ACCEPT_TEXT: the vendor-default accept labels the selector pass relies on match', () => {
  // OneTrust, Didomi and TrustArc word their accept control this way, around notice
  // text CONSENT_PROSE may not know. Recalled shapes, not checked against live banners.
  for (const label of ['Accept All Cookies', 'Accept Cookies', 'Allow all cookies', 'I Accept', 'Agree and close', 'Agree & Close', 'Accept & Close', 'Agree and Proceed']) {
    assert.match(label, ACCEPT_TEXT, label);
  }
  for (const label of ['Reject All Cookies', 'Cookie Settings', 'Disagree and close', 'Continue without agreeing', 'Accept selected cookies']) {
    assert.doesNotMatch(label, ACCEPT_TEXT, label);
  }
});

const NEWS = (extra) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Forum</title></head><body>
<main><article><h1>Thread</h1><p>A member's post, with markup the site's sanitizer kept.</p>${extra}</article></main>
<footer><p>We use cookies to keep you signed in. <a href="/privacy">Privacy</a></p></footer></body></html>`;

test('dismissConsent: a vendor id or class on a non-accept control in page content is not clicked', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };

  // Each look-alike sits in the article; the page's only consent prose is a footer line,
  // which is no near ancestor of it.
  for (const control of [
    `<button id="sp-cc-accept" onclick="${MARK}">Delete my account</button>`,
    `<p><span><button class="cmplz-accept" id="send" onclick="${MARK}">Send message</button></span></p>`,
    `<input type="submit" id="onetrust-accept-btn-handler" value="Transfer funds" onclick="${MARK}">`,
  ]) {
    assert.deepEqual(await clickedOn(NEWS(control)), { dismissed: false, clicked: null }, control);
  }

  // A look-alike first in the DOM does not hide the real banner after it. The banner's
  // classes are hashed and it is no dialog, so only the selector pass can reach it.
  const lookAlikeFirst = NEWS(`<button class="cmplz-accept" id="remove" onclick="${MARK}">Remove friend</button>`).replace(
    '</footer>',
    `</footer><div class="h3k9"><p>We use cookies for statistics.</p><button class="cmplz-accept" id="accept" onclick="${MARK}">Accept</button></div>`,
  );
  assert.deepEqual(await clickedOn(lookAlikeFirst), { dismissed: true, clicked: 'accept' }, 'look-alike first');

  // A real banner whose label is no accept label is still clicked when its own container
  // reads as a consent notice (here inside an open shadow root, as Usercentrics renders).
  const shadow = (label) => `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title></head><body>
<main><h1>Shop</h1></main><div id="usercentrics-root"></div>
<script>
  const root = document.getElementById('usercentrics-root').attachShadow({ mode: 'open' });
  root.innerHTML = '<div class="sc-1"><div class="sc-2"><p>This website uses cookies to improve your experience.</p>' +
    '<button data-testid="uc-deny-all-button" id="deny">Deny</button>' +
    '<button data-testid="uc-accept-all-button" id="uc-accept">${label}</button></div></div>';
  for (const b of root.querySelectorAll('button')) b.onclick = () => { document.body.dataset.clicked = b.id; };
</script></body></html>`;
  assert.deepEqual(await clickedOn(shadow('Accept All')), { dismissed: true, clicked: 'uc-accept' }, 'Usercentrics, accept label');
  assert.deepEqual(await clickedOn(shadow('Sounds good')), { dismissed: true, clicked: 'uc-accept' }, 'Usercentrics, consent container');

  // Vendor-default shapes whose notice text CONSENT_PROSE does not know: the label carries them.
  const vendor = (wrapperId, text, controlId, label) => `<!doctype html><html><head><meta charset="utf-8"><title>Site</title></head><body>
<main><h1>Site</h1></main><div id="${wrapperId}"><p>${text}</p>
<button id="${controlId}" onclick="${MARK}">${label}</button></div></body></html>`;
  assert.deepEqual(
    await clickedOn(vendor('onetrust-banner-sdk', 'By clicking “Accept All Cookies”, you agree to the storing of cookies on your device.', 'onetrust-accept-btn-handler', 'Accept All Cookies')),
    { dismissed: true, clicked: 'onetrust-accept-btn-handler' },
    'OneTrust default',
  );
  assert.deepEqual(
    await clickedOn(vendor('didomi-notice', 'We and our partners store and/or access information on a device, such as cookies.', 'didomi-notice-agree-button', 'Agree and close')),
    { dismissed: true, clicked: 'didomi-notice-agree-button' },
    'Didomi default',
  );
});

// R2 (engineering-security, i1 review): a dialog was a consent container on its prose
// alone, so a bare "Godkänn", "Acceptera", "Accept" or "OK" in any dialog that mentions
// cookies got clicked. There, the label must now name what it accepts.
test('SCOPED_ACCEPT_TEXT: labels naming all or the cookies, never a bare yes', () => {
  const scoped = ['Godkänn alla', 'Acceptera alla kakor', 'Tillåt alla', 'Accept all', 'Accept All Cookies', 'Allow cookies', 'Accetta tutti', 'Alle akzeptieren', 'Tout accepter', 'Aceptar todas', 'Alles accepteren', 'Aceitar todos'];
  for (const label of scoped) {
    assert.match(label, SCOPED_ACCEPT_TEXT, label);
    assert.match(label, ACCEPT_TEXT, `${label} is in ACCEPT_TEXT too`);
  }
  const bare = ['Godkänn', 'Acceptera', 'Jag godkänner', 'Accept', 'OK', 'Got it', 'I agree', 'Agree and close', 'Accetta', 'Akzeptieren', "J'accepte", 'Aceptar', 'Accepteren', 'Aceitar'];
  for (const label of bare) {
    assert.doesNotMatch(label, SCOPED_ACCEPT_TEXT, label);
    assert.match(label, ACCEPT_TEXT, `${label} is still an accept label`);
  }
});

test('dismissConsent: a bare accept label in a dialog admitted by its prose alone is not clicked', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };

  for (const bare of ['Godkänn', 'Acceptera']) {
    assert.deepEqual(await clickedOn(swedishDialog('Vi använder cookies för statistik.', bare)), { dismissed: false, clicked: null }, bare);
  }
  // The English shape: a hashed-class dialog that mentions cookies and asks something else.
  const english = (label) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Account</title></head>
<body><main><h1>Account</h1></main>
<div class="m9x" role="dialog" aria-modal="true"><p>We use cookies to remember this device. Transfer ownership of this workspace?</p>
<button id="cancel" onclick="${MARK}">Cancel</button><button id="accept" onclick="${MARK}">${label}</button></div></body></html>`;
  for (const bare of ['Accept', 'OK']) {
    assert.deepEqual(await clickedOn(english(bare)), { dismissed: false, clicked: null }, bare);
  }
  // A scoped label in the same dialog is still clicked.
  assert.deepEqual(await clickedOn(english('Accept all cookies')), { dismissed: true, clicked: 'accept' }, 'scoped');
  // A container that is consent-ish by its id keeps accepting a bare label.
  const byId = `<!doctype html><html><head><meta charset="utf-8"><title>Site</title></head><body><main><h1>Site</h1></main>
<div id="cookie-notice"><p>Cookies help us run this site.</p><button id="accept" onclick="${MARK}">Accept</button></div></body></html>`;
  assert.deepEqual(await clickedOn(byId), { dismissed: true, clicked: 'accept' }, 'id-admitted container');
});

// F1 (engineering-security, consent-stdio review): the container branch read each
// ancestor's whole subtree, up to <body>. A site wrapper (#app, #root, #__next) holds the
// article and the footer's cookie line both, so it vouched for any vendor id or class in
// the article. The walk now stops at an ancestor that is or holds page content (main,
// article, footer, nav) or whose text is longer than a banner's.
test('dismissConsent: a site wrapper holding the article and a cookie footer does not vouch for an article control', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };
  const doc = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Forum</title></head><body>${body}</body></html>`;
  const DELETE = `<button class="cky-btn-accept" id="del" onclick="${MARK}">Delete my account</button>`;
  const NOT_CLICKED = { dismissed: false, clicked: null };

  // Every case is run before the one assertion, so a failure names each case that clicked.
  const cases = {
    // Security's probe P1, as it ran.
    P1: doc(`<div id="app"><main><article><p>${DELETE}</p></article></main><footer><p>We use cookies to keep you signed in.</p></footer></div>`),
    // The cookie line in a plain div, no <footer> tag: the article still bounds the walk.
    'div footer': doc(`<div id="root"><article><p>A member's post.</p>${DELETE}</article><div class="site-footer"><p>We use cookies to keep you signed in.</p></div></div>`),
    // An article whose own text names cookies is page content, not a notice.
    'article about cookies': doc(`<main><article><p>This website uses cookies, as the privacy page explains.</p>${DELETE}</article></main>`),
    // The control in no landmark of its own (a toolbar), the wrapper holding main and the
    // cookie footer: the wrapper holds page content, so it ends the walk.
    'toolbar control': doc(`<div id="app"><div class="toolbar">${DELETE}</div><main><p>A short post.</p></main>` +
      `<footer><p>We use cookies to keep you signed in.</p></footer></div>`),
    // No landmarks at all: the wrapper's text is longer than any banner's, so it does not vouch.
    'long landmark-free wrapper': doc(`<div id="root"><div class="post"><p>${'A member writes at length about the release, the changelog, and what broke. '.repeat(20)}</p>${DELETE}</div>` +
      `<div class="legal"><p>We use cookies to keep you signed in.</p></div></div>`),
  };
  // The SPA wrappers, with the article a few levels down.
  for (const id of ['app', 'root', '__next']) {
    cases[`#${id}`] = doc(`<div id="${id}"><div class="layout"><main><article><h1>Thread</h1><p>A member's post.</p><p>${DELETE}</p></article></main>` +
      `<footer><p>We use cookies to keep you signed in. <a href="/privacy">Privacy</a></p></footer></div></div>`);
  }
  const got = {};
  for (const [name, html] of Object.entries(cases)) got[name] = await clickedOn(html);
  assert.deepEqual(got, Object.fromEntries(Object.keys(cases).map((name) => [name, NOT_CLICKED])));
});

test('dismissConsent: the bounded walk still admits a banner whose notice sits near its control', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };
  const doc = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Site</title></head><body>${body}</body></html>`;

  // A hashed-class banner inside the same #__next wrapper, with a label no list knows.
  assert.deepEqual(
    await clickedOn(doc(`<div id="__next"><main><article><p>Story.</p></article></main><footer><p>Footer.</p></footer>` +
      `<div class="h3k9"><p>We use cookies for statistics.</p><button class="cky-btn-accept" id="accept" onclick="${MARK}">Sounds good</button></div></div>`)),
    { dismissed: true, clicked: 'accept' },
    'banner inside a wrapper',
  );
  // A long notice, still under the cap.
  const notice = 'We use cookies and similar technologies to run this site, measure traffic and show you relevant offers. ' +
    'You can change your choice at any time in the privacy settings linked at the foot of every page. '.repeat(4);
  assert.deepEqual(
    await clickedOn(doc(`<main><h1>Shop</h1></main><div class="q8"><div class="q9"><p>${notice}</p></div>` +
      `<div class="q10"><button class="cky-btn-accept" id="accept" onclick="${MARK}">Sounds good</button></div></div>`)),
    { dismissed: true, clicked: 'accept' },
    'long notice under the cap',
  );
  // Real Cookie Banner's shape as the atergolupi test records it: Italian notice, "Accetta
  // tutti" on a.rcb-btn-accept-all. Synthetic markup; its href is not evidence of the live one.
  assert.deepEqual(
    await clickedOn(`<!doctype html><html lang="it"><head><meta charset="utf-8"><title>Blog</title></head><body>` +
      `<div id="__next"><main><h1>Blog</h1></main><div class="a7d1" role="dialog" aria-modal="true">` +
      `<p>Utilizziamo cookie e tecnologie simili sul nostro sito web.</p>` +
      `<a class="rcb-btn-accept-all" id="rcb-accept" href="#" onclick="${MARK}; return false">Accetta tutti</a>` +
      `<a id="rcb-continue" href="#" onclick="${MARK}; return false">Continua senza consenso</a></div></div></body></html>`),
    { dismissed: true, clicked: 'rcb-accept' },
    'Real Cookie Banner',
  );
});

// E3 (engineering-security, consent-stdio review): R1 added the vendors' accept labels
// to ACCEPT_TEXT for the selector pass, and that widened the text fallback too: an
// "Agree and proceed" in a terms banner was clicked. The fallback no longer reads them.
test('FALLBACK_ACCEPT_TEXT: the vendor defaults stay with the selector pass', () => {
  for (const label of ['I accept', 'Accept and close', 'Accept & Close', 'Agree and close', 'Agree & close', 'Agree and proceed']) {
    assert.doesNotMatch(label, FALLBACK_ACCEPT_TEXT, label);
    assert.match(label, ACCEPT_TEXT, `${label} is still in ACCEPT_TEXT`);
  }
  // The labels naming cookies, and every label the fallback read before R1, are kept.
  for (const label of ['Accept all cookies', 'Accept cookies', 'Allow all cookies', 'Accept', 'Accept all', 'I agree', 'OK', 'Got it', 'Accetta tutti', 'Godkänn alla', 'Acceptera']) {
    assert.match(label, FALLBACK_ACCEPT_TEXT, label);
  }
});

test('dismissConsent: a vendor-only accept label in a non-vendor banner is not clicked by the text fallback', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const clickedOn = async (html) => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const dismissed = await dismissConsent(page);
      return { dismissed, clicked: await page.evaluate(() => document.body.dataset.clicked ?? null) };
    } finally {
      await page.close();
    }
  };
  // Security's probe P4, then the other vendor labels in the same container.
  const labels = ['Agree and proceed', 'I accept', 'Accept and close', 'Agree & close'];
  const got = {};
  for (const label of labels) {
    got[label] = await clickedOn(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body>` +
      `<main><h1>Account</h1></main><div class="terms-banner"><p>Our terms of service have changed.</p>` +
      `<button id="agree" onclick="${MARK}">${label}</button></div><p>cookie-consent</p></body></html>`);
  }
  assert.deepEqual(got, Object.fromEntries(labels.map((label) => [label, { dismissed: false, clicked: null }])));
});
