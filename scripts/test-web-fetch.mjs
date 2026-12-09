#!/usr/bin/env node
// T1 acceptance — web_fetch extraction contract (deterministic, no browser).
// Exercises src/extract.ts (dist/) against recorded fixtures. Run: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  classifyHealth,
  extractReadable,
  extractCitation,
  detectCms,
  harvestLinks,
  extractLinkIndex,
  extractPdfText,
  jarWorthKeeping,
  isBotManagerCookie,
  keepSavedBotCookies,
  wallVendor,
  classifyWall,
  extractListing,
  formatListing,
  isoDate,
} from '../dist/extract.js';
import { stealthContextOptions, STEALTH_INIT, STEALTH_ARGS, SCREEN, WINDOW } from '../dist/stealth.js';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'web-fetch');
const html = (name) => readFileSync(join(FX, name), 'utf8');

test('fetchStatus: ok for a healthy article', () => {
  const h = html('article-jsonld.html');
  const { text } = extractReadable(h, 'https://coastalreview.test/tides');
  assert.equal(classifyHealth(h, 200, text), 'ok');
});

test('fetchStatus: 404 from HTTP status', () => {
  assert.equal(classifyHealth('<html></html>', 404), '404');
});

test('fetchStatus: soft-404 (200 + not-found title)', () => {
  assert.equal(classifyHealth(html('soft-404.html'), 200), '404');
});

test('fetchStatus: paywall', () => {
  const h = html('paywall.html');
  const { text } = extractReadable(h, 'https://ledger.test/kelp');
  assert.equal(classifyHealth(h, 200, text), 'paywall');
});

test('fetchStatus: blocked (captcha / unusual traffic)', () => {
  assert.equal(classifyHealth(html('blocked.html'), 200), 'blocked');
});

/**
 * botwall-o10 S2: a page that asks the reader to prove they are human is a wall,
 * decided by its visible prose and never by widget markup (the user: "let the system
 * learn"; no host rule). The fixtures are cut down from pages saved on 2026-12-04, with
 * no user content: (a) a short human-verification challenge, which read `ok` before;
 * (b) a listing page that loads an INVISIBLE reCAPTCHA and names "captcha" in its markup
 * 15 times, with under 1500 characters of body (so the size guard does not save it);
 * (c) a contact form with a reCAPTCHA checkbox.
 */
const readHealth = (name) => {
  const h = html(name);
  const text = extractReadable(h, 'https://example.test/listing/').text;
  const fetchStatus = classifyHealth(h, 200, text);
  return { fetchStatus, cls: classifyWall({ status: 200, headers: {}, html: h, fetchStatus }), text };
};

test('fetchStatus (O10 S2): a human-verification challenge page is a wall, class challenge', () => {
  const a = readHealth('human-verification-challenge.html');
  assert.ok(a.text.length < 1500, 'a short page, as the real one (134 characters)');
  assert.equal(a.fetchStatus, 'blocked');
  assert.equal(a.cls, 'challenge', 'its solvable widget makes it a challenge');
});

test('fetchStatus (O10 S2): a listing that loads an invisible reCAPTCHA stays ok, and so does a contact form with one', () => {
  const b = readHealth('listing-invisible-recaptcha.html');
  assert.ok(b.text.length > 600 && b.text.length < 1500, `the body is under the size guard (${b.text.length})`);
  assert.ok((html('listing-invisible-recaptcha.html').match(/captcha/gi) ?? []).length >= 12, 'captcha in markup, as the real page');
  assert.equal(b.fetchStatus, 'ok');
  const c = readHealth('contact-form-recaptcha.html');
  assert.equal(c.fetchStatus, 'ok', 'widget markup alone is no wall');
});

test('fetchStatus (O10 S2): the human-verification phrasings are walls on a short page, and not inside a substantial article', () => {
  for (const say of [
    'Prove your humanity to continue.',
    "Please prove you're human.",
    'Prove that you are a human.',
    'This site is not for bots.',
    'Let us know you\u2019re a real person.',
    'Confirm you are a real person to continue.',
    'Complete the challenge below to continue.',
  ]) {
    assert.equal(classifyHealth(`<html><head><title>Check</title></head><body><p>${say}</p></body></html>`, 200, say), 'blocked', say);
  }
  const article = `${'A long report on how sites tell people from bots, and why a page may ask you to prove your humanity. '.repeat(20)}`;
  assert.equal(classifyHealth(`<html><body><p>${article}</p></body></html>`, 200, article), 'ok', 'an article about it is no wall');
});

test('fetchStatus: blocked from 429', () => {
  assert.equal(classifyHealth('<html>ok</html>', 429), 'blocked');
});

test('fetchStatus: a substantial article that merely references "captcha" stays ok', () => {
  // Every Wikipedia page references a captcha in its edit UI markup, tripping
  // BLOCK_TELL. A full article body means the fetch succeeded — not a bot wall.
  const head = '<html><head><title>Hawaii</title><script>mw.loader.load("ext.confirmEdit.CaptchaWidget")</script></head><body>';
  const article = 'Hawaii is a U.S. state in the Pacific. '.repeat(60); // > 1500 chars
  assert.equal(classifyHealth(head + article + '</body></html>', 200, article), 'ok');
});

test('fetchStatus: a captcha interstitial with a tiny body is still blocked', () => {
  // The guard is body-size, not keyword removal: a real challenge page has ~no prose.
  const wall = '<html><body>Please verify you are human by solving the captcha.</body></html>';
  assert.equal(classifyHealth(wall, 200, 'verify you are human'), 'blocked');
});

test('fetchStatus: LiteSpeed "Bot Verification" hCaptcha interstitial is blocked', () => {
  // afcinema.com, 2026-10-18: served to every visitor without a clearance cookie.
  const h = html('bot-verification-lsrecap.html');
  const { text } = extractReadable(h, 'https://www.afcinema.com/a.html');
  assert.equal(classifyHealth(h, 200, text), 'blocked');
});

test('fetchStatus: F5 BIG-IP "Your support ID is" challenge is blocked and named', () => {
  // egov.sos.state.or.us, 2026-10-30: came back ok with only this sentence as the body.
  // The fixture is rebuilt from the extracted text; the raw challenge markup was not captured.
  const h = html('f5-bot-defense.html');
  const { text } = extractReadable(h, 'https://egov.sos.state.or.us/br/x');
  assert.equal(classifyHealth(h, 200, text), 'blocked');
  assert.equal(wallVendor(h), 'F5 BIG-IP bot defense');
});

test('wallVendor: names LiteSpeed, and stays quiet on an unknown wall', () => {
  assert.equal(wallVendor(html('bot-verification-lsrecap.html')), 'LiteSpeed reCAPTCHA');
  assert.equal(wallVendor(html('blocked.html')), undefined);
});

// gs1uk.org, 2026-11-25: Imperva's "Pardon Our Interruption" page came back 'ok'
// with the bot page as the text, which ran past the size guard on the page's own
// inline CSS and JS, and the research that fetched it dropped the source.
test('fetchStatus: Imperva "Pardon Our Interruption" is a wall however long its inline script and CSS', () => {
  const h = html('imperva-pardon.html');
  // The text as it came back that day: the body with its <style> and <script> text in it.
  const counted = h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(counted.length >= 1500, `long enough to pass the size guard (${counted.length} chars)`);
  assert.equal(classifyHealth(h, 200, counted), 'blocked');
  assert.equal(wallVendor(h), 'Imperva (Incapsula)');
  // Readability's own text is short; the wall is a wall either way.
  assert.equal(classifyHealth(h, 200, extractReadable(h, 'https://www.gs1uk.org/').text), 'blocked');
  // Each markup marker alone holds on a long page: the whole title, the incident iframe.
  const pad = `<p>${'Filler. '.repeat(300)}</p>`;
  const long = 'x'.repeat(2400);
  assert.equal(classifyHealth(`<html><head><title>Pardon Our Interruption...</title></head><body>${pad}</body></html>`, 200, long), 'blocked');
  const iframe = '<iframe src="/_Incapsula_Resource?CWUDNSAI=9&incident_id=1-2"></iframe>';
  assert.equal(classifyHealth(`<html><head><title>x</title></head><body>${iframe}${pad}</body></html>`, 200, long), 'blocked');
  // The older page's incident sentence is prose: short, a wall; quoted on a long page, not.
  const incident = '<p>Request unsuccessful. Incapsula incident ID: 1234-5678</p>';
  assert.equal(classifyHealth(`<html><body>${incident}</body></html>`, 200, 'Request unsuccessful.'), 'blocked');
  assert.equal(classifyHealth(`<html><head><title>Forum</title></head><body>${incident}${pad}</body></html>`, 200, long), 'ok');
});

test('fetchStatus: a long article about bots, on a site Imperva protects, stays ok', () => {
  // Imperva injects its tracker script into ordinary pages it protects, so the bare
  // resource name is no wall; nor is the block page's wording quoted in prose.
  const article =
    'Bot traffic now makes up nearly half of all web requests, and a bot manager has to tell a person from a ' +
    'script in milliseconds. One reader wrote in after a retailer showed her a page titled "Pardon Our ' +
    'Interruption" that said it must think you were a bot; she had only been moving fast. '.repeat(1) +
    'Vendors tune these systems to keep false positives low, but no bot defence is perfect. '.repeat(20);
  const h =
    '<html><head><title>Why the web thinks you are a bot</title>' +
    '<script src="/_Incapsula_Resource?SWJIYLWA=719d34d31c8e3a6e6fffd425f7e032f3"></script></head>' +
    `<body><article><h1>Why the web thinks you are a bot</h1><p>${article}</p></article></body></html>`;
  const { text } = extractReadable(h, 'https://news.example.test/bots');
  assert.ok(text.length >= 1500, `a full article (${text.length} chars)`);
  assert.equal(classifyHealth(h, 200, text), 'ok');
  assert.equal(wallVendor(h), undefined);
  // Nor an article titled after the block page.
  const titled = h.replace(/<title>[^<]*<\/title>/, '<title>Pardon Our Interruption: why sites think you are a bot</title>');
  assert.equal(classifyHealth(titled, 200, text), 'ok');
});

// ebay.de, 2026-12-04 (run i1-web-fetch-ebay-de-20261204): an item URL read with the saved
// clearance came back 'ok' with eBay's /splashui/challenge page as the text, in German, which no
// English wall phrase matches. The fixture is reconstructed from the report; see its comment.
const SPLASH_DE = 'https://www.ebay.de/splashui/challenge?ap=1&appName=orch&ru=https%3A%2F%2Fwww.ebay.de%2Fitm%2F336205838302';
const SPLASH_EN =
  '<html><head><title>eBay</title></head><body><p>Checking your browser before you access eBay.</p></body></html>';

test('fetchStatus: a landing on eBay\'s splashui challenge is a wall in any language, however long, and a challenge', () => {
  const h = html('ebay-splashui-de.html');
  const { text } = extractReadable(h, SPLASH_DE);
  assert.equal(classifyHealth(h, 200, text, SPLASH_DE), 'blocked');
  // The landing decides, not the wording or the amount of text: a page in a language no
  // phrase covers, and one long enough to pass the size guard, are both walls there.
  const unknownTongue = '<html><head><title>eBay</title></head><body><p>Twoja przeglądarka jest sprawdzana</p></body></html>';
  assert.equal(classifyHealth(unknownTongue, 200, 'Twoja przeglądarka jest sprawdzana', SPLASH_DE), 'blocked');
  assert.equal(classifyHealth(h, 200, 'Text. '.repeat(400), SPLASH_DE), 'blocked');
  assert.equal(classifyHealth(h, 200, text, 'https://www.ebay.de/splashui/captcha?ap=1&appName=orch'), 'blocked');
  // One class, whatever the page's language: the German page and its English twin.
  const cls = (page) => classifyWall({ status: 200, headers: {}, html: page, fetchStatus: 'blocked', url: SPLASH_DE });
  assert.equal(cls(h), 'challenge');
  assert.equal(cls(SPLASH_EN), 'challenge');
  assert.equal(classifyWall({ status: 200, headers: {}, html: h, fetchStatus: 'ok', url: SPLASH_DE }), undefined);
  // A wall never writes the clearance jar back (web_fetch's keepJar).
  assert.equal(jarWorthKeeping(classifyHealth(h, 200, text, SPLASH_DE)), false);
});

test('fetchStatus: the German challenge sentence served in place is a wall on a short page', () => {
  const h = html('ebay-splashui-de.html');
  const item = 'https://www.ebay.de/itm/336205838302';
  assert.equal(classifyHealth(h, 200, extractReadable(h, item).text, item), 'blocked');
  assert.equal(classifyHealth(h, 200, extractReadable(h, item).text), 'blocked');
});

test('fetchStatus: a long German article quoting the challenge sentence, and paths that only mention splashui, stay ok', () => {
  const article =
    'Wer bei großen Händlern einkauft, sieht manchmal kurz eine Seite mit dem Satz „Ihr Browser wird geprüft“, ' +
    'bevor das Angebot erscheint. Dahinter steckt ein Bot-Manager, der Menschen von Skripten unterscheiden soll. ' +
    'Die Händler stimmen diese Systeme so ab, dass echte Kunden möglichst selten aufgehalten werden. '.repeat(20);
  const h =
    '<html lang="de"><head><title>Warum Shops Ihren Browser prüfen</title></head>' +
    `<body><article><h1>Warum Shops Ihren Browser prüfen</h1><p>${article}</p></article></body></html>`;
  const at = 'https://news.example.test/browser-pruefung';
  const { text } = extractReadable(h, at);
  assert.ok(text.length >= 1500, `a full article (${text.length} chars)`);
  assert.equal(classifyHealth(h, 200, text, at), 'ok');
  // Only a path that STARTS at /splashui/challenge or /splashui/captcha is the landing.
  for (const u of [
    'https://news.example.test/blog/splashui/challenge',
    'https://www.ebay.de/splashuichallenge',
    'https://www.ebay.de/splashui/challenger-reviews',
    'https://www.ebay.de/itm/1?ru=%2Fsplashui%2Fchallenge',
  ]) {
    assert.equal(classifyHealth(h, 200, text, u), 'ok', u);
  }
  // No URL, or one that does not parse, is no evidence either way.
  assert.equal(classifyHealth(h, 200, text, undefined), 'ok');
  assert.equal(classifyHealth(h, 200, text, 'not a url'), 'ok');
});

test('readable: a results table whose rows all link out is kept, one row per line', () => {
  // egov.sos.state.or.us search, 2026-10-30: Readability kept the header table and
  // dropped the results, so `text` was "Business Entity Names returned for: ..." only.
  const { text, tableRows } = extractReadable(html('registry-results-table.html'), 'https://egov.sos.state.or.us/br/x');
  assert.equal(tableRows, 3, 'header + two results; web_fetch skips the index rescue on this');
  assert.match(text, /Business Entity Names returned for/);
  assert.match(text, /Record No \| Entity Type \| Entity Status \| Registry Number \| Name Status \| Name \| Assoc Search/);
  assert.match(text, /1 \| DBC \| ACT \| 091944-81 \| CUR \| PICTURE THIS PRODUCTION SERVICES, INC\./);
  assert.match(text, /2 \| DBC \| ACT \| 091944-81 \| PRE \| PICTURE THIS PRODUCTIONS, INC\./);
  assert.doesNotMatch(text, /Help \| Contact/, 'a one-row layout table is not data');
});

test('readable: an article is left as Readability returned it', () => {
  const h = html('article-jsonld.html');
  const { text } = extractReadable(h, 'https://coastalreview.test/tides');
  assert.doesNotMatch(text, / \| /);
});

test('fetchStatus: a bot check is blocked even without the word captcha', () => {
  const wall = '<html><head><title>Bot Verification</title></head><body><h3>Verifying that you are not a robot...</h3></body></html>';
  assert.equal(classifyHealth(wall, 200, 'Verifying that you are not a robot...'), 'blocked');
});

test('fetchStatus: a short shop page with "captcha" only in scripts and JSON is not blocked', () => {
  // atergolupi.com, 2026-11-08: 577 visible characters, and "captcha" only in a consent
  // manager's config and WooCommerce's reCAPTCHA i18n. Marked walled, it opened a
  // window that sat unattended for 3.5 hours.
  const h =
    '<html><head><title>Ater Go Lupi — Shop</title>' +
    '<script>window.cmplz={"blocked":["_grecaptcha","recaptcha"]};</script>' +
    '<script type="application/json" id="wc-settings">{"recaptcha":{"i18n":{"error":"reCAPTCHA error"}}}</script>' +
    '<style>.g-recaptcha{display:none}</style></head><body>' +
    '<!-- captcha placeholder --><div class="grecaptcha-badge" data-captcha="1"></div>' +
    `<h1>Ater Go Lupi</h1><p>${'Handmade goods from a small workshop. '.repeat(12)}</p>` +
    '<a href="/cart">Cart</a></body></html>';
  const { text } = extractReadable(h, 'https://www.atergolupi.com/');
  assert.ok(text.length < 1500, 'short enough that the size guard does not save it');
  assert.equal(classifyHealth(h, 200, text), 'ok');
});

test('fetchStatus: the atergolupi Italian cookie banner returned as the body is a consent-wall', () => {
  // atergolupi.com, 2026-11-08: Real Cookie Banner's notice came back as the whole
  // text with fetchStatus "ok", because the consent tell only knew English.
  const banner =
    'Utilizziamo cookie e tecnologie simili sul nostro sito Web ed elaboriamo dati personali su di te, come il tuo ' +
    'indirizzo IP. Condividiamo questi dati anche con terze parti. Il trattamento dei dati può essere effettuato con ' +
    'il tuo consenso o sulla base di un interesse legittimo, al quale puoi opporti nelle singole impostazioni sulla ' +
    'privacy. Hai il diritto di prestare il consenso solo ai servizi essenziali e di modificare o revocare il tuo ' +
    'consenso in un secondo momento nella privacy policy. Alcuni servizi elaborano i dati personali in paesi terzi ' +
    "non sicuri. Acconsentendo all'utilizzo di questi servizi, lei acconsente anche al trattamento dei suoi dati in " +
    'questi paesi terzi non sicuri, ai sensi del Reg. UE 2016/679. Ciò comporta il rischio che i suoi dati vengano ' +
    'trattati dalle autorità a fini di controllo e monitoraggio, eventualmente senza possibilità di ricorso legale. ' +
    'Preferenze sulla privacy Accetta tutti Continua senza consenso Preferenze sulla privacy individuali ' +
    'Dettagli sui cookie Privacy policy Note legali Essenziali Statistiche Marketing Servizi funzionali';
  assert.ok(banner.length > 1000 && banner.length < 1500, `banner is ${banner.length} chars`);
  const h = `<html><head><title>Ater Go Lupi</title></head><body><p>${banner}</p></body></html>`;
  assert.equal(classifyHealth(h, 200, banner), 'consent-wall');
});

test('fetchStatus: German, French and Spanish banners are consent-walls', () => {
  for (const banner of [
    'Wir verwenden Cookies und ähnliche Technologien, um Inhalte zu personalisieren und Zugriffe zu analysieren. ' +
      'Alle akzeptieren Alle ablehnen Einstellungen',
    'Nous utilisons des cookies pour améliorer votre expérience et mesurer l’audience de notre site. ' +
      'Tout accepter Tout refuser Personnaliser',
    'Este sitio web utiliza cookies propias y de terceros para analizar el tráfico y mostrarle publicidad. ' +
      'Aceptar todas Rechazar Configurar',
  ]) {
    assert.equal(classifyHealth(`<html><body><p>${banner}</p></body></html>`, 200, banner), 'consent-wall', banner);
  }
});

test('fetchStatus: an Italian article that mentions cookies only past its opening stays ok', () => {
  const article =
    'La bottega di Ater Go Lupi lavora la lana cotta da tre generazioni, in un piccolo laboratorio sulle colline ' +
    'marchigiane dove ogni pezzo viene tagliato e cucito a mano. In questo articolo raccontiamo come nasce una ' +
    'borsa, dalla scelta del filato alla tintura naturale, e perché i tempi di consegna sono più lunghi di quelli ' +
    'di un negozio qualunque. Una nota tecnica per chi ci scrive: utilizziamo i cookie solo per il carrello, e ' +
    'non vendiamo dati a nessuno. Torniamo al lavoro: la tintura richiede due giorni, la cucitura uno.';
  assert.ok(article.indexOf('cookie') > 300, 'the phrase sits past the 300-char window');
  assert.ok(article.length < 1500, 'short enough that the size guard does not save it');
  assert.equal(classifyHealth(`<html><body><p>${article}</p></body></html>`, 200, article), 'ok');
});

// i1, 2026-12-01: an amazon.se product page came back as its cookie notice with
// fetchStatus "ok", because the consent tell knew no Swedish. Synthetic banners
// only: amazon.se walls automated reads, so it is never fetched from a test.
test('fetchStatus: Swedish banners returned as the body are consent-walls', () => {
  for (const banner of [
    // Amazon-shaped: a heading the tell does not know, then the banner's opening line.
    'Välj cookie-inställningar Vi använder cookies och liknande verktyg som är nödvändiga för att du ska kunna ' +
      'göra inköp och för att förbättra din köpupplevelse. Acceptera Avvisa Anpassa cookies',
    'Den här webbplatsen använder kakor för att webbplatsen ska fungera och för att mäta trafiken. ' +
      'Godkänn alla Endast nödvändiga Inställningar',
    'Vi använder oss av cookies för att anpassa innehåll och annonser. Acceptera alla Avböj alla Anpassa',
    'DENNA WEBBPLATS ANVÄNDER COOKIES. Läs mer i vår integritetspolicy. Tillåt alla Neka',
  ]) {
    assert.equal(classifyHealth(`<html><body><p>${banner}</p></body></html>`, 200, banner), 'consent-wall', banner);
  }
});

test('fetchStatus: Swedish articles that mention cookies stay ok', () => {
  // Substantial: an article ABOUT cookie banners that quotes one in its opening.
  const longRead =
    '"Den här webbplatsen använder cookies" står det i rutan som möter besökaren på nästan varje svensk sajt. ' +
    'Integritetsskyddsmyndigheten granskade under hösten hur ett urval av de största webbplatserna utformar sina ' +
    'samtyckesrutor, och resultatet var blandat. Många rutor gjorde det enkelt att godkänna allt men krävde flera ' +
    'klick för att neka, något som myndigheten menar strider mot kravet på att samtycke ska vara frivilligt. ' +
    'Granskningen omfattade nyhetssajter, e-handel och myndigheters egna webbplatser. ' +
    'I rapporten beskrivs hur besökaren i flera fall fick välja mellan att godkänna alla kakor eller att lämna sidan, ' +
    'ett upplägg som enligt myndigheten inte ger ett verkligt val. Andra sajter dolde knappen för att avböja bakom ' +
    'en länk till inställningar, eller förvalde alla kategorier så att besökaren själv fick bocka ur dem en efter en. ' +
    'Myndigheten påpekar också att informationen i rutan ofta är svår att förstå: den beskriver ändamål i allmänna ' +
    'ordalag och anger sällan hur länge uppgifterna sparas eller vilka tredje parter som tar del av dem. ' +
    'Flera av de granskade företagen har efter granskningen ändrat sina rutor så att det går lika snabbt att neka ' +
    'som att godkänna. Myndigheten följer upp granskningen under våren och kan då besluta om sanktionsavgifter för ' +
    'de aktörer som inte har rättat sig. Branschorganisationerna välkomnar tydligare riktlinjer men varnar för att ' +
    'regelverket tolkas olika i olika EU-länder, vilket gör det svårt för företag som säljer över gränserna. ' +
    'Konsumentorganisationer efterlyser samtidigt en gemensam knapp som fungerar likadant överallt.';
  assert.ok(longRead.length >= 1500, `the article is ${longRead.length} chars`);
  assert.equal(classifyHealth(`<html><body><p>${longRead}</p></body></html>`, 200, longRead), 'ok');

  // Short, with the phrase past the 300-char window, so the size guard does not save it.
  const shop =
    'Vävstugan i Dalarna har vävt trasmattor sedan femtiotalet, i ett gammalt skolhus där vävstolarna står i rad ' +
    'under de höga fönstren. I den här texten berättar vi hur en matta blir till, från klippta trasor till färdig ' +
    'fåll, och varför det tar några veckor innan en beställning skickas. En teknisk notis för den som undrar: vi ' +
    'använder cookies bara för varukorgen och säljer inga uppgifter vidare. Nu tillbaka till vävstolen.';
  assert.ok(shop.indexOf('använder cookies') > 300, 'the phrase sits past the 300-char window');
  assert.ok(shop.length < 1500, 'short enough that the size guard does not save it');
  assert.equal(classifyHealth(`<html><body><p>${shop}</p></body></html>`, 200, shop), 'ok');

  // "Kakor" is also the Swedish word for biscuits: a short baking page opening with it is no banner.
  const baking =
    'Sju sorters kakor till kaffet. Vi bakar kakor efter mormors recept: drömmar, hallongrottor och ' +
    'kolasnittar. Till hallongrottorna använder vi smör, socker och hallonsylt.';
  assert.equal(classifyHealth(`<html><body><p>${baking}</p></body></html>`, 200, baking), 'ok');
});

test('fetchStatus: unclosed tags cannot make the wall check quadratic', () => {
  // A lazy `<script[\s\S]*?</script>` rescanned to the end for every unclosed
  // opener; 2 MB of bare `<script` and `<` took minutes. A linear pass is instant.
  for (const unit of ['<script ', '<style>', '<!--x', '<a ']) {
    const h = `<title>t</title><p>short</p>${unit.repeat(2_000_000 / unit.length)}`;
    const t0 = Date.now();
    classifyHealth(h, 200, 'short');
    assert.ok(Date.now() - t0 < 2000, `${JSON.stringify(unit)} took ${Date.now() - t0} ms`);
  }
  // Text after a closed script still counts, and an unclosed script hides the rest.
  assert.equal(classifyHealth('<script>x</script><p>Are you a robot?</p>', 200, ''), 'blocked');
  assert.equal(classifyHealth('<p>hi</p><script>var s="are you a robot"', 200, ''), 'ok');
});

test('fetchStatus: Cloudflare "Just a moment" challenge is blocked and named', () => {
  const h =
    '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>' +
    '<div class="main-wrapper"><h1>www.example.test</h1><p>Verifying you are human. This may take a few seconds.</p></div>' +
    '<noscript>Enable JavaScript and cookies to continue</noscript>' +
    '<script>window._cf_chl_opt={cvId:"3",cType:"managed"};</script></body></html>';
  assert.equal(classifyHealth(h, 200, ''), 'blocked');
  assert.equal(wallVendor(h), 'Cloudflare');
});

test('fetchStatus: a challenge with no wall prose is still blocked on its vendor markup', () => {
  // DataDome's interstitial is an iframe and little else; the markup is the only tell.
  const h = '<html><head><title>example.test</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x"></iframe></body></html>';
  assert.equal(classifyHealth(h, 200, ''), 'blocked');
  assert.equal(wallVendor(h), 'DataDome');
});

test('fetchStatus: a Turnstile box in an ordinary short form is not a wall', () => {
  const h = '<html><head><title>Contact</title></head><body><form><input name="email"><div id="cf-chl-widget-abc12" class="cf-turnstile"></div><button>Send</button></form></body></html>';
  assert.equal(classifyHealth(h, 200, 'Contact Send'), 'ok');
});

test('fetchStatus: 403 is a hard block whatever the page says', () => {
  assert.equal(classifyHealth('<html><head><title>News</title></head><body>An ordinary page.</body></html>', 403), 'blocked');
});

// i3, 2026-12-01: an amazon.se product page came back as Amazon's own error page
// ("Ett oväntat fel har inträffat", an unexpected error has occurred), served 200,
// with fetchStatus "ok" and '.se' as the whole text. Judged on how little text came
// through, never on the words of the title.
test('fetchStatus: a 200 page with next to no readable text is an error-page, not ok', async () => {
  const errorPage =
    '<html><head><title>Amazon.se Ett oväntat fel har inträffat.</title></head>' +
    '<body><a href="/ref=cs_503_logo"><img alt="Amazon.se" src="/logo.png"></a><b>.se</b></body></html>';
  assert.equal(classifyHealth(errorPage, 200, '.se'), 'error-page');
  // The same page under a title that says nothing: the text decides, not the title.
  assert.equal(classifyHealth(errorPage.replace(/<title>[^<]*/, '<title>Amazon.se'), 200, '.se'), 'error-page');
  // A wall that is short is still a wall, not an error page.
  assert.equal(classifyHealth(html('blocked.html'), 200, 'x'), 'blocked');
  const { nearEmpty } = await import('../dist/extract.js');
  assert.equal(typeof nearEmpty, 'function', 'nearEmpty is exported');
  for (const t of ['', '   ', '.se', 'ok', '{}', '— · —']) assert.equal(nearEmpty(t), true, JSON.stringify(t));
  // The shortest page a test above pins as ok ('Contact Send', the Turnstile form) stays content.
  for (const t of ['Contact Send', 'Hello, world.', '予期しないエラーが発生しました']) assert.equal(nearEmpty(t), false, t);
});

test('fetchStatus: HTTP 4xx other than 403, 404 and 429 is never ok', () => {
  const page = '<html><head><title>Request</title></head><body><p>The request could not be served.</p></body></html>';
  const text = 'The request could not be served.';
  for (const code of [400, 401, 402, 405, 409, 422, 451]) assert.equal(classifyHealth(page, code, text), 'error-page', code);
  // Gone is not-found that will not come back.
  assert.equal(classifyHealth(page, 410, text), '404');
  // A bot wall served with an odd 4xx is still a wall.
  assert.equal(classifyHealth(html('blocked.html'), 405), 'blocked');
  // No response at all (status 0) is not a 4xx.
  assert.equal(classifyHealth(page, 0, text), 'ok');
});

// i3, 2026-12-01: stackoverflow.blog came back fetchStatus "blocked" with the error
// ") is expected". OneTrust's banner CSS ships an uncompiled SCSS variable,
// `calc(100% - 2 * $facelift-left-right-margin)`, and jsdom's calc() resolver throws
// on it while it builds the tree, from a <style> block and a style= attribute alike.
test('extract: CSS jsdom cannot parse, in a <style> block or a style= attribute, never throws', () => {
  const url = 'https://stackoverflow.blog/2021/05/13/building-the-software-that-helps-build-spacex/';
  const fx = html('css-calc-throws.html');
  const article = '<main><article><h1>Ground software</h1><p>' + 'The ground software team writes the tools. '.repeat(20) + '</p>' +
    '<a href="https://www.spacex.com/vehicles/">vehicles</a></article></main>';
  const pages = {
    fixture: fx,
    style: `<html><head><title>T</title><style>#x{width:calc(100% - 2 * $v)}</style></head><body>${article}</body></html>`,
    attribute: `<html><head><title>T</title></head><body><div style="width:calc(100% - 2 * $v)">x</div>${article}</body></html>`,
  };
  for (const [name, h] of Object.entries(pages)) {
    const r = extractReadable(h, url);
    assert.match(r.text, /ground software team/i, `${name}: the article text survives`);
    assert.equal(classifyHealth(h, 200, r.text), 'ok', name);
    assert.ok(extractCitation(h, url).title, `${name}: citation`);
    assert.ok(harvestLinks(h, url).links.includes('https://www.spacex.com/vehicles/'), `${name}: outbound link`);
    assert.equal(typeof extractLinkIndex(h, url), 'string', `${name}: link index`);
  }
  const c = extractCitation(fx, url);
  assert.equal(c.title, 'Building the software that helps build SpaceX - Stack Overflow');
  assert.equal(c['container-title'], 'Stack Overflow Blog');
  assert.deepEqual(c.issued, { 'date-parts': [[2021, 5, 13]] });
  // A style= on a later tag, after a quoted '>' in an earlier one, is still found.
  const quoted = `<html><body><a title="a > b" href="/x">x</a><p style="width:calc(1px - 2 * $v)">y</p>${article}</body></html>`;
  assert.match(extractReadable(quoted, url).text, /ground software team/i);
  // A broken page and a broken URL still come back, never throw.
  assert.doesNotThrow(() => extractReadable('<div style="width:calc(1px - $v)">', 'not a url'));
});

test('extract: the CSS fallback is one linear pass, even over unclosed tags', () => {
  // Only reached once the first parse throws, so every case opens with the trigger.
  for (const unit of ['<style>', '<style ', '<!--x', '<div style="', '<a title="', '<script>']) {
    const h = `<div style="width:calc(1px - 2 * $v)">t</div>${unit.repeat(400_000 / unit.length)}`;
    const t0 = Date.now();
    extractReadable(h, 'https://x.test/');
    assert.ok(Date.now() - t0 < 4000, `${JSON.stringify(unit)} took ${Date.now() - t0} ms`);
  }
});

test('citation: JSON-LD yields author + dateConfidence high', () => {
  const c = extractCitation(html('article-jsonld.html'), 'https://coastalreview.test/tides');
  assert.ok(c.author.length >= 1, 'has an author');
  assert.equal(c.author[0].family, 'Halloran');
  assert.equal(c.dateConfidence, 'high');
  assert.equal(c.issued?.['date-parts'][0][0], 2026);
  assert.equal(c['container-title'], 'Coastal Review');
});

// A site served one JSON-LD block whose @graph was an object with numeric string
// keys ("1".."6"), 2026-12-08: `for (const node of nodes)` threw "nodes is not
// iterable" and web_fetch returned internal-error for a page it had read fine.
const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
const page = (head) => `<html><head><title>Fallback Title</title>${head}</head><body><p>Body text.</p></body></html>`;
const allStrings = (c, label) => {
  assert.equal(typeof c.title, 'string', `${label}: title is a string`);
  if (c['container-title'] !== undefined) assert.equal(typeof c['container-title'], 'string', `${label}: container-title`);
  for (const a of c.author) {
    assert.equal(typeof a.family, 'string', `${label}: author.family is a string`);
    if (a.given !== undefined) assert.equal(typeof a.given, 'string', `${label}: author.given`);
  }
  for (const n of c.issued?.['date-parts']?.[0] ?? []) assert.ok(Number.isInteger(n), `${label}: date-parts`);
};

test('citation: a JSON-LD @graph keyed by numeric strings yields the Article node in it', () => {
  const h = html('jsonld-graph-keyed.html');
  const url = 'https://inkwell.test/writing-in-another-voice/';
  let c;
  assert.doesNotThrow(() => (c = extractCitation(h, url)));
  assert.equal(c.title, 'Writing in Another Voice');
  assert.equal(c.author[0]?.family, 'Vale');
  assert.equal(c.author[0]?.given, 'Tamsin');
  assert.deepEqual(c.issued?.['date-parts'], [[2026, 11, 30]]);
  assert.equal(c.dateConfidence, 'high');
  assert.equal(c['container-title'], 'Inkwell Weekly');
  assert.ok(extractReadable(h, url).text.includes('speechwriter spends'), 'extraction succeeds with text');
});

test('citation: a scalar JSON-LD @graph yields nothing and the chain falls through', () => {
  const h = html('jsonld-graph-scalar.html');
  const url = 'https://saltmarsh.test/estuary-birds';
  let c;
  assert.doesNotThrow(() => (c = extractCitation(h, url)));
  assert.equal(c.author[0]?.family, 'Ashdown', 'the visible byline won');
  assert.equal(c.dateConfidence, 'low');
  assert.ok(extractReadable(h, url).text.includes('dunlin arrive'), 'extraction succeeds with text');
  for (const graph of [0, 7, true, false]) {
    assert.doesNotThrow(() => extractCitation(page(ld({ '@graph': graph })), url), `@graph ${graph}`);
  }
});

test('citation: a malformed JSON-LD block is skipped for the next block', () => {
  const h = page(ld({ '@graph': 42 }) + ld({ '@type': 'Article', headline: 'Second Block', author: 'Ada Lark' }));
  const c = extractCitation(h, 'https://x.test/a');
  assert.equal(c.title, 'Second Block');
  assert.equal(c.author[0]?.family, 'Lark');
});

test('citation: a JSON-LD @graph that is one typed node yields its citation', () => {
  const node = { '@type': 'NewsArticle', headline: 'One Node', author: { name: 'Rhea Tolan' }, datePublished: '2026-05-01' };
  const c = extractCitation(page(ld({ '@context': 'https://schema.org', '@graph': node })), 'https://x.test/b');
  assert.equal(c.title, 'One Node');
  assert.equal(c.author[0]?.family, 'Tolan');
  assert.deepEqual(c.issued?.['date-parts'], [[2026, 5, 1]]);
  assert.equal(c.type, 'article-newspaper');
});

test('citation: odd JSON-LD field types never throw and never leave a non-string in the citation', () => {
  const cases = {
    'author as object without a name': { author: { '@id': '#a' } },
    'author as number': { author: 7 },
    'author.name as object': { author: { name: { first: 'Ada' } } },
    'author.name as number': { author: { name: 42 } },
    'author list with odd entries': { author: [null, 3, { name: [] }, 'Ada Lark'] },
    'headline as array': { headline: ['Kelp', 'Forests'] },
    'headline as object': { headline: { en: 'Kelp' } },
    'name as object': { name: { en: 'Kelp' } },
    'datePublished as object': { datePublished: { year: 2026 } },
    'publisher.name as object': { publisher: { name: { en: 'Marsh' } } },
    'publisher as number': { publisher: 9 },
  };
  const blocks = Object.entries(cases).map(([label, fields]) => [label, { '@type': 'Article', ...fields }]);
  blocks.push(['null entry in @graph', { '@graph': [null, { '@type': 'Article', headline: 'After Null' }] }]);
  for (const [label, block] of blocks) {
    let c;
    assert.doesNotThrow(() => (c = extractCitation(page(ld(block)), 'https://x.test/c')), label);
    allStrings(c, label);
  }
  const cite = (block) => extractCitation(page(ld(block)), 'https://x.test/c');
  assert.equal(cite({ '@type': 'Article', headline: ['Kelp', 'Forests'] }).title, 'Kelp');
  assert.equal(cite({ '@graph': [null, { '@type': 'Article', headline: 'After Null' }] }).title, 'After Null');
  assert.equal(cite({ '@type': 'Article', author: [null, 3, { name: [] }, 'Ada Lark'] }).author[0]?.family, 'Lark');
});

// An epoch number read as text gives year 1710 for 1710374400; no date beats a wrong one.
test('citation: a numeric JSON-LD datePublished gives no date rather than a wrong year', () => {
  const c = extractCitation(page(ld({ '@type': 'Article', headline: 'E', datePublished: 1710374400 })), 'https://x.test/d');
  assert.equal(c.issued, undefined);
  assert.equal(c.dateConfidence, 'low');
});

// engineering-security, 2026-12-08 (P1): `@type` nested 3000 arrays deep around a 4 MB
// string held the stdio server for 8.7 s and 3 GB, because `.join(' ')` rebuilt the
// inner string at every level. Built as text: the depth is the page's, not ours.
// 3000 stays under V8's stack limit, so the base does the costly join instead of
// throwing a RangeError that would look fast.
const ldRaw = (raw) => `<script type="application/ld+json">${raw}</script>`;
const nestedType = (depth, inner) => {
  let t = JSON.stringify(inner);
  for (let i = 0; i < depth; i++) t = `["Thing",${t}]`;
  return t;
};
const timed = (h, url) => {
  let c;
  const t0 = Date.now();
  assert.doesNotThrow(() => (c = extractCitation(h, url)));
  return { c, ms: Date.now() - t0 };
};

test('citation: a nested-array JSON-LD @type is never joined, under the block cap', () => {
  // ~0.9 MB: under the per-block cap, so only the @type bound stands between this page and the join.
  const h = page(ldRaw(`{"@type":${nestedType(3000, 'Article ' + 'Z'.repeat(900_000))},"headline":"Nested"}`));
  const { c, ms } = timed(h, 'https://x.test/nested');
  assert.equal(c.title, 'Fallback Title', 'a type found only inside a nested array is no type');
  assert.equal(c.dateConfidence, 'low');
  assert.ok(ms < 5000, `took ${ms} ms`);
});

test('citation: the measured P1 page (@type nested 3000 deep around 4 MB) degrades quickly', () => {
  const h = page(ldRaw(`{"@type":${nestedType(3000, 'Article ' + 'Z'.repeat(4 * 1024 * 1024))},"headline":"Nested"}`));
  const { c, ms } = timed(h, 'https://x.test/p1');
  assert.equal(c.title, 'Fallback Title');
  assert.ok(ms < 6000, `took ${ms} ms`);
});

test('citation: @type takes only its first few top-level strings, each of a type name\'s length', () => {
  const cite = (type) => extractCitation(page(ld({ '@type': type, headline: 'Typed' })), 'https://x.test/t');
  assert.equal(cite(['NewsArticle', 'Thing']).type, 'article-newspaper');
  assert.equal(cite(['Thing', ['x'], 5, null, { a: 1 }, 'NewsArticle']).type, 'article-newspaper');
  assert.equal(cite('ScholarlyArticle').type, 'article-journal');
  assert.equal(cite('https://schema.org/BlogPosting').title, 'Typed');
  assert.equal(cite([...Array(8).fill('Thing'), 'Article']).title, 'Fallback Title', 'past the eighth element');
  assert.equal(cite('Article' + 'x'.repeat(300)).title, 'Fallback Title', 'over-long plain string dropped');
  assert.equal(cite(['Article' + 'x'.repeat(300)]).title, 'Fallback Title', 'over-long element dropped');
  assert.equal(cite({ toString: 'Article' }).title, 'Fallback Title', 'an object is no type');
  // security O1: one node whose @type is an object no longer costs a valid Article later in the @graph.
  const g = ld({ '@graph': [{ '@type': { toString: 1 } }, { '@type': 'Article', headline: 'Later' }] });
  assert.equal(extractCitation(page(g), 'https://x.test/g').title, 'Later');
});

test('citation: a JSON-LD block over the size cap is skipped for the next block, then for the meta', () => {
  const url = 'https://x.test/big';
  const block = (n) => ld({ '@type': 'Article', headline: 'Big', articleBody: 'w'.repeat(n) });
  assert.equal(extractCitation(page(block(1_000_000)), url).title, 'Big', 'a block just under 1 MiB is read');
  const big = block(1_100_000);
  let r = timed(page(big + ld({ '@type': 'Article', headline: 'Small', author: 'Ada Lark' })), url);
  assert.equal(r.c.title, 'Small', 'the next block won');
  assert.equal(r.c.author[0]?.family, 'Lark');
  r = timed(page('<meta property="og:site_name" content="Marsh Notes">' + big), url);
  assert.equal(r.c.title, 'Fallback Title', 'the over-cap block gave nothing');
  assert.equal(r.c['container-title'], 'Marsh Notes', 'the OG meta won');
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
});

test('readable: a long article keeps its full text when its JSON-LD block is over the cap', () => {
  const url = 'https://x.test/long';
  const paras = Array.from({ length: 8_000 }, (_, i) => `<p>Survey note ${i}: the tide line moved past the marker again this week.</p>`);
  const h = `<html><head><title>Long Survey</title>${ld({ '@type': 'Article', headline: 'Long', articleBody: 'w'.repeat(1_100_000) })}` +
    `<meta name="author" content="Ada Lark"></head><body><article><h1>Long Survey</h1>${paras.join('')}</article></body></html>`;
  assert.ok(h.length > 1_600_000, `page is ${h.length} chars`);
  const { text } = extractReadable(h, url);
  assert.ok(text.includes('Survey note 0:') && text.includes('Survey note 7999:'), 'first and last paragraph kept');
  const c = extractCitation(h, url);
  assert.equal(c.title, 'Long Survey', 'citation fell through the over-cap block');
  assert.equal(c.author[0]?.family, 'Lark');
});

// engineering-security, 2026-12-08 (P2): Readability compares the title with the JSON-LD
// name/headline and with every h1/h2 token by token, so a 235 KB page held the stdio
// server 10-21 s. Over SIMILARITY_TEXT_MAX (500) the pair is not compared.
// Readability reads a JSON-LD block only with a schema.org @context.
const ldOrg = (obj) => ld({ '@context': 'https://schema.org', ...obj });
const timedReadable = (h, url) => {
  let r;
  const t0 = Date.now();
  assert.doesNotThrow(() => (r = extractReadable(h, url)));
  return { r, ms: Date.now() - t0 };
};
const P2_BODY = `<article><p>${'Some readable body text here. '.repeat(20)}</p></article>`;

test('readable: a JSON-LD name tens of KB long is not compared with the title token by token (P2)', () => {
  const n = 60_000;
  const block = ldOrg({ '@type': 'Article', name: 'a '.repeat(n), headline: 'x' });
  const h = `<html><head><title>${'b '.repeat(n)}</title>${block}</head><body>${P2_BODY}</body></html>`;
  const { r, ms } = timedReadable(h, 'https://x.test/p2');
  assert.ok(r.text.includes('Some readable body text here.'), 'body text kept');
  assert.ok(ms < 5000, `took ${ms} ms`);
});

test('readable: an og:title and an h1 tens of KB long are not compared token by token (P2)', () => {
  const n = 60_000;
  const h = `<html><head><title>t</title><meta property="og:title" content="${'b '.repeat(n)}"></head>` +
    `<body><h1>${'a '.repeat(n)}</h1>${P2_BODY}</body></html>`;
  const { r, ms } = timedReadable(h, 'https://x.test/p2h');
  assert.ok(r.text.includes('Some readable body text here.'), 'body text kept');
  assert.ok(ms < 5000, `took ${ms} ms`);
});

test('readable: a heading repeating a title over 500 chars stays in the text; a short one is dropped', () => {
  // Pins the cap itself, so a Readability upgrade that renames _textSimilarity fails here, not silently.
  const doc = (t) => `<html><head><title>t</title><meta property="og:title" content="${t}"></head>` +
    `<body><article><h1>${t}</h1><p>${'The tide line moved past the marker again this week. '.repeat(12)}</p></article></body></html>`;
  const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  assert.ok(long.length > 500, `title is ${long.length} chars`);
  assert.ok(extractReadable(doc(long), 'https://x.test/l').text.includes('word119'), 'over the cap: heading kept');
  assert.ok(!extractReadable(doc('King tide floods the lower harbour'), 'https://x.test/s').text.includes('King tide'), 'under the cap: heading dropped');
});

test('readable: the JSON-LD headline is the readable title, and the h1 repeating it is dropped', () => {
  // Locks Readability's JSON-LD read on: without it the title is "Harbour news | Coast Daily".
  const para = `<p>${'Tide gauges along the coast recorded the highest water in a decade. '.repeat(8)}</p>`;
  const h = `<html><head><title>Harbour news | Coast Daily</title>` +
    `${ldOrg({ '@type': 'NewsArticle', headline: 'King tide floods the lower harbour' })}</head>` +
    `<body><article><h1>King tide floods the lower harbour</h1>${para}${para}</article></body></html>`;
  const r = extractReadable(h, 'https://coastdaily.test/a');
  assert.equal(r.title, 'King tide floods the lower harbour');
  assert.ok(r.text.startsWith('Tide gauges'), 'h1 dropped as a repeat of the title');
  assert.equal(extractReadable(html('article-jsonld.html'), 'https://coastalreview.test/tides').title, 'The Tide Tables of Cascadia');
});

test('readable: a JSON-LD block over the size cap is not read for the readable title either', () => {
  const url = 'https://x.test/bigtitle';
  const h = `<html><head><title>Long Survey</title>${ldOrg({ '@type': 'Article', headline: 'Long', articleBody: 'w'.repeat(1_100_000) })}` +
    `</head><body><article><p>${'The tide line moved past the marker again this week. '.repeat(12)}</p></article></body></html>`;
  assert.equal(extractReadable(h, url).title, 'Long Survey', 'the page title, as the citation falls through');
  assert.equal(extractCitation(h, url).title, 'Long Survey');
});

test('citation: visible byline yields dateConfidence low', () => {
  const c = extractCitation(html('article-byline.html'), 'https://marsh.test/notes');
  assert.equal(c.dateConfidence, 'low');
  assert.equal(c.author[0]?.family, 'Asher');
});

// eBay item pages, 2026-11-23: the listing photo is only in og:image. The JSON-LD
// in this fixture proves the image survives whichever citation branch wins.
test('citation: a relative og:image resolves to an absolute URL, ahead of twitter:image', () => {
  const c = extractCitation(html('lead-image-og.html'), 'https://harborfinds.test/itm/1920');
  assert.equal(c.image, 'https://harborfinds.test/img/tide-clock-500.jpg');
  assert.equal(c['container-title'], 'Harbor Finds', 'the JSON-LD branch won');
});

test('citation: a javascript: og:image is skipped for the twitter:image fallback', () => {
  const c = extractCitation(html('lead-image-twitter.html'), 'https://marsh.test/kelp');
  assert.equal(c.image, 'https://cdn.marsh.test/kelp/transect.png');
});

test('citation: javascript:, data: and over-long lead images are dropped, not returned', () => {
  const c = extractCitation(html('lead-image-rejected.html'), 'https://marsh.test/x');
  assert.ok(!('image' in c), 'no image key at all');
  const long = `<meta property="og:image" content="/${'a'.repeat(3000)}.jpg">`;
  assert.ok(!('image' in extractCitation(long, 'https://marsh.test/y')), 'a cut URL would point elsewhere');
});

test('citation: a page with no lead-image meta has no image key', () => {
  for (const name of ['article-jsonld.html', 'article-byline.html']) {
    assert.ok(!('image' in extractCitation(html(name), 'https://marsh.test/notes')), name);
  }
});

test('cms: WordPress detected from generator meta', () => {
  assert.equal(detectCms(html('article-jsonld.html')), 'WordPress');
});

test('readable: strips boilerplate, keeps body text', () => {
  const { text } = extractReadable(html('article-jsonld.html'), 'https://coastalreview.test/tides');
  assert.ok(text.includes('Cascadia margin'), 'keeps article prose');
});

test('links: harvest is empty without outbound links, never throws', () => {
  const leads = harvestLinks(html('article-jsonld.html'), 'https://coastalreview.test/tides');
  assert.deepEqual(leads.links, []);
  assert.deepEqual(leads.references, []);
});

test('pdf: text extracted from a PDF fixture', async () => {
  const bytes = new Uint8Array(readFileSync(join(FX, 'sample.pdf')));
  const { text } = await extractPdfText(bytes);
  assert.ok(text.includes('Cascadia tide gauge'), 'PDF text recovered');
});

test('robustness: extractors never throw on garbage input', () => {
  assert.doesNotThrow(() => extractReadable('<not really html', 'https://x.test'));
  assert.doesNotThrow(() => extractCitation('', 'https://x.test'));
  assert.doesNotThrow(() => classifyHealth('', 200));
  assert.doesNotThrow(() => detectCms(''));
});

// eBay, 2026-11-23: a walled session read saved the cookies the wall had just
// rewritten over the human's capture. Only a read that came back as content writes.
test('jarWorthKeeping: a wall or a sign-in redirect never writes the session jar back', () => {
  for (const s of ['blocked', 'awaiting-human', 'login-wall', 'unreachable', 'internal-error']) assert.equal(jarWorthKeeping(s), false, s);
  for (const s of ['ok', '404', 'paywall', 'parked', 'consent-wall', 'error-page']) assert.equal(jarWorthKeeping(s), true, s);
});

// eBay, 2026-11-23: the names its Akamai and Radware defences set on a real read,
// each of which a headless write-back used to replace with its own.
test('isBotManagerCookie: every bot-manager cookie eBay set, and no app cookie that resembles one', () => {
  const bot = ['_abck', 'bm_s', 'bm_so', 'bm_lso', 'bm_sv', 'bm_mi', 'bm_sz', 'ak_bmsc',
    '__uzma', '__uzmb', '__uzmc', '__uzmd', '__uzme', '__uzmf', '__uzmaj2', '__ssds', '__ssuzjsr2',
    'cf_clearance', '__cf_bm', 'datadome', 'reese84', 'visid_incap_123', 'incap_ses_9_123', '_px3', '_pxvid'];
  for (const n of bot) assert.equal(isBotManagerCookie(n), true, n);
  const app = ['sid', 'ebay', 'nonsession', 'dp1', 's', 'bmw', 'xbm_s', 'abck', 'cf_session', 'px', 'session_px', 'ds2', 'shs'];
  for (const n of app) assert.equal(isBotManagerCookie(n), false, n);
});

test('keepSavedBotCookies: auth rolls forward; a bot-manager cookie is never replaced, dropped or added', () => {
  const c = (name, value, domain = '.ebay.com') => ({ name, value, domain, path: '/' });
  const saved = { cookies: [c('sid', 'old'), c('_abck', 'human'), c('bm_sv', 'human')], origins: [] };
  const refreshed = {
    cookies: [c('sid', 'rolled'), c('_abck', 'headless'), c('bm_mi', 'headless'), c('dp1', 'new')],
    origins: [{ origin: 'https://www.ebay.com', localStorage: [] }],
  };
  const merged = keepSavedBotCookies(saved, refreshed);
  const by = Object.fromEntries(merged.cookies.map((k) => [k.name, k.value]));
  assert.deepEqual(by, { sid: 'rolled', dp1: 'new', _abck: 'human', bm_sv: 'human' });
  assert.deepEqual(merged.origins, refreshed.origins, 'storage comes from the read');
  // A corrupt or empty saved jar contributes no bot cookies, and nothing is invented.
  assert.deepEqual(keepSavedBotCookies({}, refreshed).cookies.map((k) => k.name), ['sid', 'dp1']);
});

// Measured 2026-11-23: a pinned 1366x768 viewport made screen, outer and inner one size.
test('stealth: a 1080p screen, a window under it, and no emulated viewport', () => {
  assert.equal(stealthContextOptions.viewport, null);
  assert.ok(SCREEN.width >= WINDOW.width && SCREEN.height > WINDOW.height, 'the screen is bigger than the window');
  assert.ok(STEALTH_ARGS.includes(`--window-size=${WINDOW.width},${WINDOW.height}`));
  assert.ok(STEALTH_ARGS.includes(`--screen-info={${SCREEN.width}x${SCREEN.height}}`));
});

// A session is replayed in the browser that looks like the real Chrome it was
// captured in: no fixed locale, zone or Accept-Language (each measured to differ
// on the wire or in Intl), and no fake plugin list over a real one.
// User decision 2026-11-23: dev servers with self-signed certs and mixed content
// load out of the box, like a "Chrome (dev)" launcher. No env switch.
test('stealth: every context accepts invalid certificates and mixed content by default', async () => {
  const { STEALTH_ARGS } = await import('../dist/stealth.js');
  assert.equal(stealthContextOptions.ignoreHTTPSErrors, true);
  assert.ok(STEALTH_ARGS.includes('--allow-running-insecure-content'));
});

test('stealth: the context leaves locale, zone and Accept-Language to the browser', () => {
  for (const k of ['locale', 'timezoneId', 'extraHTTPHeaders']) assert.equal(k in stealthContextOptions, false, k);
  assert.doesNotMatch(STEALTH_INIT, /languages/);
  assert.match(STEALTH_INIT, /plugins\.length === 0/, 'plugins are filled in only where the browser has none');
});

// Issue i1, measured 2026-12-01 on real Chrome 158 and the bundled headless shell:
// the launch arg alone makes navigator.webdriver false with no own property. The
// init script's defineProperty added an own `webdriver` and a `() => false` getter,
// two tells real Chrome never shows. Pins: the arg carries it, the script does not.
test('stealth: the webdriver tell is left to the launch arg, never redefined by the init script', () => {
  assert.ok(STEALTH_ARGS.includes('--disable-blink-features=AutomationControlled'));
  assert.doesNotMatch(STEALTH_INIT, /webdriver/);
});

// Reddit, 2026-12-03: /r/<sub>/new/ came back as one post's body, and a subreddit
// search as a sign-up modal. Synthetic fixtures with the measured markup.
const LISTING_URL = 'https://www.reddit.com/r/examplesub/new/';
const SEARCH_URL = 'https://www.reddit.com/r/examplesub/search/?q=hiring&restrict_sr=1&sort=new';

test('listing: a subreddit listing is one entry per post, in page order, with title, permalink, date and author', () => {
  const posts = extractListing(html('reddit-listing.html'), LISTING_URL);
  assert.deepEqual(posts, [
    {
      title: '[Hiring] Synthetic job one | remote',
      url: 'https://www.reddit.com/r/examplesub/comments/syn0001/synthetic_job_one/',
      date: '2026-12-03T19:58:03.340Z',
      author: 'example-user-one',
      score: 1,
      comments: 3,
    },
    {
      title: '[For Hire] Synthetic resume post',
      url: 'https://www.reddit.com/r/examplesub/comments/syn0002/synthetic_resume_post/',
      date: '2026-12-03T18:48:37.256Z',
      author: 'example-user-two',
      score: 2,
      comments: 4,
    },
    // The permalink, never content-href: a link post's content-href is the site it links to.
    {
      title: 'Synthetic link post',
      url: 'https://www.reddit.com/r/examplesub/comments/syn0003/synthetic_link_post/',
      date: '2026-12-02T07:05:00.000Z',
      author: 'example-user-three',
      score: 5,
      comments: 0,
    },
    // The javascript: permalink is dropped: only http(s) is emitted.
  ]);
  // Readability alone picks the one long post body.
  assert.match(extractReadable(html('reddit-listing.html'), LISTING_URL).text, /Synthetic resume paragraph/);
});

test('listing: a subreddit search is one entry per result, author from its tracking JSON', () => {
  const posts = extractListing(html('reddit-search.html'), SEARCH_URL);
  assert.deepEqual(
    posts.map((p) => [p.title, p.url, p.date, p.author, p.score, p.comments]),
    [
      ['Synthetic hiring post one', 'https://www.reddit.com/r/examplesub/comments/syn0101/synthetic_hiring_one/', '2026-12-03T13:56:19.238Z', 'example-searcher-one', 1, 1],
      ['Synthetic bounty post two', 'https://www.reddit.com/r/examplesub/comments/syn0102/synthetic_bounty_two/', '2026-12-02T09:00:00.000Z', 'example-searcher-two', 12, 7],
      ['Synthetic freelance post three', 'https://www.reddit.com/r/examplesub/comments/syn0103/synthetic_freelance_three/', '2026-11-30T23:59:59.999Z', 'example-searcher-three', 0, 0],
    ],
  );
});

test('listing: the body text is one labelled block per post, so a title with " | " splits nothing', () => {
  const text = formatListing(extractListing(html('reddit-listing.html'), LISTING_URL));
  assert.equal(
    text.split('\n\n')[0],
    '1. [Hiring] Synthetic job one | remote\n' +
      'url: https://www.reddit.com/r/examplesub/comments/syn0001/synthetic_job_one/\n' +
      'date: 2026-12-03T19:58:03.340Z\n' +
      'author: example-user-one\n' +
      'score: 1 · comments: 3',
  );
  assert.equal(text.split('\n\n').length, 3);
});

test('listing: an article, a post\'s own page, and a sign-in page with post links are not listings', () => {
  assert.deepEqual(extractListing(html('article-byline.html'), 'https://coastalreview.test/a'), []);
  assert.deepEqual(extractListing(html('article-jsonld.html'), 'https://coastalreview.test/tides'), []);
  // Its own <shreddit-post> plus a related one: still the post, which keeps its body.
  assert.deepEqual(
    extractListing(html('reddit-post.html'), 'https://www.reddit.com/r/examplesub/comments/syn0002/synthetic_resume_post/'),
    [],
  );
  // Only the listing markup counts, never links that look like posts.
  const signIn =
    '<html><head><title>Log In</title></head><body><form><input type="password"></form>' +
    '<a href="/r/x/comments/1/a/">Post a</a><a href="/r/x/comments/2/b/">Post b</a><a href="/r/x/comments/3/c/">Post c</a>' +
    '<div class="search-post-unit"><a href="/r/x/comments/4/d/">Post d</a></div></body></html>';
  assert.deepEqual(extractListing(signIn, 'https://www.reddit.com/login/'), []);
  assert.deepEqual(extractListing('<shreddit-post', 'not a url'), []);
});

// engineering-security, 2026-12-03: entries kept user:pass@ and other sites' URLs, uncapped.
test('listing: only the listing site\'s own http(s) permalinks, never one with credentials, at most 300', () => {
  const post = (href, i) => `<shreddit-post post-title="Synthetic ${i}" permalink="${href}" author="example-${i}"></shreddit-post>`;
  const page = [
    'https://user:pass@www.reddit.com/r/x/comments/c1/a/',
    'https://evil.example/r/x/comments/c2/b/',
    'https://old.reddit.com/r/x/comments/c3/c/',
    '/r/x/comments/c4/d/',
    'https://www.reddit.com.evil.example/r/x/comments/c5/e/',
  ].map(post).join('');
  assert.deepEqual(
    extractListing(page, LISTING_URL).map((p) => p.url),
    ['https://old.reddit.com/r/x/comments/c3/c/', 'https://www.reddit.com/r/x/comments/c4/d/'],
  );
  const many = Array.from({ length: 350 }, (_, i) => post(`/r/x/comments/m${i}/p/`, i)).join('');
  assert.equal(extractListing(many, LISTING_URL).length, 300);
});

test('isoDate: the measured microsecond form, plain ISO, and junk that never throws', () => {
  assert.equal(isoDate('2026-12-03T19:58:03.340000+0000'), '2026-12-03T19:58:03.340Z');
  assert.equal(isoDate('2026-12-03T19:58:03.340000-0130'), '2026-12-03T21:28:03.340Z');
  assert.equal(isoDate('2026-12-03T19:58:03Z'), '2026-12-03T19:58:03.000Z');
  for (const bad of ['', 'yesterday', '2026-13-45T99:99:99+0000', null, undefined]) assert.equal(isoDate(bad), undefined, String(bad));
});
