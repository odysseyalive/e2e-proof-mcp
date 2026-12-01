#!/usr/bin/env node
// T1 acceptance — cookie-consent dismissal patterns (deterministic).
// Exercises the pure parts of src/consent.ts (dist/). Run: node --test
// The dismissConsent tests drive a real Chromium on synthetic local pages (no
// network) and run only with PLAYWRIGHT_MCP_TEST_BROWSER=1, like the rest of the gate.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACCEPT_TEXT, ACCEPT_SELECTORS, CONSENT_MARKUP, dismissConsent } from '../dist/consent.js';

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
