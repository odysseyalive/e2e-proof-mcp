#!/usr/bin/env node
// T1 acceptance — rediscovery (the user, 2026-12-16): a session read of a non-root URL
// that comes back 403/404/410, an error page or walled starts on the site's home page,
// finds the page again (search box, or the best link), says so in the result, and remaps
// the stale URL. A caller whose read loaded but is the wrong page asks for the same walk
// with rediscover:true (i4).
//
// Every page here is a local 127.0.0.1 fixture: no live site is ever reached. The pure
// parts run browser-free; the walks need a real chrome and run only with
// PLAYWRIGHT_MCP_TEST_BROWSER=1, like the other fetch tests.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const sessions = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-redisc-'));
process.on('exit', () => fs.rmSync(sessions, { recursive: true, force: true }));
process.env.E2E_PROOF_MCP_SESSIONS = sessions;
process.env.E2E_PROOF_MCP_READ_PROFILES = path.join(sessions, 'read-profiles');
process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = path.join(sessions, 'e2e-slot');
process.env.E2E_PROOF_MCP_WALLS = path.join(sessions, 'walls');
// The shared fetch profile too, never the machine's own (~/.cache/e2e-proof-mcp/profile).
process.env.XDG_CACHE_HOME = path.join(sessions, 'cache');

const RD = await import('../dist/rediscover.js');
const { fetchUrl, frameFetchResult } = await import('../dist/tools/web-fetch.js');
const { closeBrowser } = await import('../dist/browser.js');
const WL = await import('../dist/wall-ladder.js');
const WR = await import('../dist/wall-rules.js');

const DAY = 86_400_000;
const PAGE = (title) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1><p>${`${title} ordinary page text. `.repeat(40)}</p></body></html>`;
const NOT_FOUND = '<html><head><title>Not Found</title></head><body><h1>Not Found</h1><p>No such page.</p></body></html>';
// eBay's 403, 2026-12-15: an Akamai page titled exactly "Error Page".
const ERROR_PAGE_403 = '<html><head><title>Error Page</title></head><body><h1>Access Denied</h1><p>Reference 18.2f.</p></body></html>';
const ACCESS_DENIED_403 = '<html><head><title>Example Store</title></head><body><h1>Access Denied</h1><p>Reference 18.2f.</p></body></html>';

// ── Browser-free: the pure half ────────────────────────────────────────────────

test('searchTermOf: the term and its parameter, eBay\'s _nkw included', () => {
  assert.deepEqual(RD.searchTermOf('https://www.ebay.com/sch/i.html?_nkw=blue+widget&_sacat=0'), { param: '_nkw', term: 'blue widget' });
  assert.deepEqual(RD.searchTermOf('https://x.test/find?page=2&query=gadget'), { param: 'query', term: 'gadget' });
  assert.equal(RD.searchTermOf('https://x.test/guides/widget-care'), undefined);
  assert.equal(RD.searchTermOf('https://x.test/find?q='), undefined, 'an empty term is no search');
});

test('bestLink: same-site links scored by the stale URL\'s words, over the threshold only', () => {
  const links = [
    { href: 'https://x.test/', text: 'Home' },
    { href: 'https://x.test/about', text: 'About us' },
    { href: 'https://x.test/guides/widget-care', text: 'Widget care guide' },
    { href: 'https://evil.test/widget-care', text: 'Widget care' },
  ];
  assert.equal(RD.bestLink('https://x.test/old/widget-care', 'https://x.test/', links), 'https://x.test/guides/widget-care');
  assert.equal(RD.bestLink('https://x.test/old/unrelated-thing', 'https://x.test/', links), undefined);
  // Only off-site links match: none taken.
  assert.equal(RD.bestLink('https://x.test/old/widget-care', 'https://x.test/', links.slice(3)), undefined);
});

test('sameAsStale: the same host, path and term; a site\'s own extra parameters do not count', () => {
  assert.equal(RD.sameAsStale('https://www.ebay.com/sch/i.html?_nkw=blue+widget', 'https://www.ebay.com/sch/i.html?_from=R40&_nkw=blue+widget&_sacat=0'), true);
  assert.equal(RD.sameAsStale('https://x.test/find?query=a', 'https://x.test/search?q=a'), false);
  assert.equal(RD.sameAsStale('https://x.test/find?query=a', 'https://x.test/find?q=a'), false);
  assert.equal(RD.sameAsStale('https://x.test/old/a', 'https://x.test/old/a/'), true);
});

test('the remap store: a search is kept as a pattern, a link as one URL, off-site never, owner-only on disk', () => {
  const now = Date.now();
  assert.equal(RD.saveRemap('http://127.0.0.1:1/find?query=blue', 'http://127.0.0.1:1/search?q=blue&src=box', 'search-box', now), true);
  const m = RD.remapFor('http://127.0.0.1:1/find?query=red+gadget', now);
  assert.equal(m.url, 'http://127.0.0.1:1/search?src=box&q=red+gadget', 'any term of that search maps');
  assert.equal(RD.saveRemap('https://x.test/old/a', 'https://x.test/new/a', 'link', now), true);
  assert.equal(RD.remapFor('https://x.test/old/a', now).url, 'https://x.test/new/a');
  assert.equal(RD.remapFor('https://x.test/old/b', now), undefined);
  assert.equal(RD.saveRemap('https://x.test/old/c', 'https://evil.test/c', 'link', now), false, 'never off-site');
  assert.equal(RD.saveRemap('https://x.test/old/d?q=a', 'https://x.test/old/d?q=a&x=1', 'search-box', now), false, 'the same URL is no remap');
  assert.equal(RD.remapFor('https://x.test/old/a', now + RD.REMAP_TTL_MS), undefined, 'expires');
  RD.dropRemap(m.key, now);
  assert.equal(RD.remapFor('http://127.0.0.1:1/find?query=red', now), undefined);
  if (process.platform !== 'win32') assert.equal(fs.statSync(RD.rediscoverPath()).mode & 0o777, 0o600);
});

test('a hand-edited remap pointing off-site is never followed', () => {
  const file = RD.rediscoverPath();
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  s.remaps['url https://x.test/planted'] = { to: 'https://evil.test/x', how: 'link', at: Date.now() };
  fs.writeFileSync(file, JSON.stringify(s), { mode: 0o600 });
  assert.equal(RD.remapFor('https://x.test/planted', Date.now()), undefined);
});

test('takeTry: one rediscovery per key per hold, across calls', () => {
  const now = Date.now();
  assert.equal(RD.takeTry('h /a/', now, 60_000), true);
  assert.equal(RD.takeTry('h /a/', now + 1, 60_000), false);
  RD.noteTry('h /a/', now, 'same-as-stale', DAY);
  assert.equal(RD.heldTry('h /a/', now + 2 * 60_000).outcome, 'same-as-stale', 'a wall holds a day');
  assert.equal(RD.takeTry('h /a/', now + DAY, 60_000), true);
});

test('frameFetchResult: rediscovered (a page-chosen URL) rides inside the quarantine', () => {
  const r = {
    url: 'https://x.test/new', fetchStatus: 'ok', contentType: 'html', cms: null, text: 't',
    citation: { type: 'webpage', title: 't', author: [], URL: 'https://x.test/new', dateConfidence: 'low' },
    note: 'server note',
    rediscovered: { staleUrl: 'https://x.test/old', url: 'https://x.test/PAGE-CHOSEN', how: 'link', sameAsStale: false, fetchStatus: 'ok' },
  };
  const framed = frameFetchResult(r);
  const fence = framed.indexOf('<untrusted-content');
  assert.ok(fence > 0);
  assert.ok(framed.indexOf('PAGE-CHOSEN') > fence, 'inside the fence');
  assert.doesNotMatch(framed.slice(0, fence), /rediscovered"/);
});

// ── The walks, against local fixture sites ────────────────────────────────────

/** A 127.0.0.1 site: `routes(path, query)` answers [status, html]; every request path is in `hits`. */
async function site(t, routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    // The browser's own favicon request is not the walk's.
    if (u.pathname !== '/favicon.ico') hits.push(u.pathname + u.search);
    if (u.pathname === '/favicon.ico') {
      res.writeHead(404);
      return res.end();
    }
    const [status, html] = routes(u.pathname, u.searchParams);
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, hits, on: (p) => hits.filter((h) => h.startsWith(p)).length };
}

const HOME = (form, links = '') =>
  `<html><head><title>Example Shop</title></head><body><h1>Example Shop</h1>${form}<nav>${links}</nav>` +
  `<p>${'Welcome to the shop. '.repeat(40)}</p></body></html>`;

function writeSession(name) {
  fs.writeFileSync(
    path.join(sessions, `${name}.json`),
    JSON.stringify({ cookies: [{ name: 'sid', value: 'human', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }),
    { mode: 0o600 },
  );
}
writeSession('shop');
const ctx = { trust: 'stdio' };
// The pause between renders of a host (minIntervalMs) is a seam: these runs do not wait it out.
const seams = { sleep: async () => {} };

test('rediscovery walks (local fixtures only)', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async (t) => {
  t.after(() => closeBrowser());

  await t.test('a stale link is found by the home page\'s best link, read, and remapped', async (st) => {
    const s = await site(st, (p) => {
      if (p === '/') return [200, HOME('', '<a href="/about">About us</a> <a href="/guides/widget-care">Widget care guide</a> <a href="/shop">Shop</a>')];
      if (p === '/guides/widget-care') return [200, PAGE('Widget care')];
      return [404, NOT_FOUND];
    });
    const stale = `${s.base}/old/widget-care`;
    const r = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.equal(r.fetchStatus, 'ok');
    assert.equal(r.rediscovered.how, 'link');
    assert.equal(r.rediscovered.sameAsStale, false);
    assert.equal(r.rediscovered.url, `${s.base}/guides/widget-care`);
    assert.equal(r.rediscovered.staleUrl, stale);
    assert.match(r.text, /Widget care ordinary page text/);
    assert.match(r.note, /Update wherever you stored the old URL \(a skill, an index, a data file\) to rediscovered\.url/);
    assert.doesNotMatch(r.note, /guides/, 'the page-chosen URL is never in the server note');
    assert.deepEqual([s.on('/old/'), s.on('/guides/')], [1, 1], 'the stale URL once, the page found once');
    // A later fetch of the stale URL goes to the new one, says so, and walks nothing.
    const homes = s.hits.filter((h) => h === '/').length;
    const again = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.equal(again.fetchStatus, 'ok');
    assert.equal(again.rediscovered.remapped, true);
    assert.match(again.note, /read the page at its new address, rediscovered\.url/);
    assert.equal(s.on('/old/'), 1, 'the stale URL is not sent again');
    assert.equal(s.hits.filter((h) => h === '/').length, homes, 'no second walk');
    // A remap whose new address fails too (the site moved the page again) is dropped, and said.
    const stale2 = `${s.base}/old/gadget-care`;
    assert.equal(RD.saveRemap(stale2, `${s.base}/moved-again/gadget-care`, 'link', Date.now()), true);
    const gone = await fetchUrl({ url: stale2, session: 'shop' }, ctx, undefined, seams);
    assert.equal(gone.rediscovered.remapped, true);
    assert.match(gone.note, /the new address failed too, so the remap was dropped/);
    assert.equal(RD.remapFor(stale2, Date.now()), undefined);
  });

  await t.test('a stale search URL is found through the home page\'s search box, as a pattern for every term', async (st) => {
    const s = await site(st, (p, q) => {
      if (p === '/') return [200, HOME('<form action="/search" method="get"><input type="search" name="q" aria-label="Search"><button>Go</button></form>')];
      if (p === '/search') return [200, PAGE(`Results for ${q.get('q')}`)];
      if (p === '/find') return [410, NOT_FOUND];
      return [404, NOT_FOUND];
    });
    const r = await fetchUrl({ url: `${s.base}/find?query=blue+widget`, session: 'shop' }, ctx, undefined, seams);
    assert.equal(r.fetchStatus, 'ok');
    assert.equal(r.rediscovered.how, 'search-box');
    assert.equal(r.rediscovered.sameAsStale, false);
    assert.equal(r.rediscovered.url, `${s.base}/search?q=blue+widget`);
    assert.match(r.text, /Results for blue widget/);
    assert.match(r.note, /typed the search term into the site's own search box/);
    // Another term of the same stale search maps straight to the new form.
    const other = await fetchUrl({ url: `${s.base}/find?query=red+gadget`, session: 'shop' }, ctx, undefined, seams);
    assert.equal(other.rediscovered.remapped, true);
    assert.match(other.text, /Results for red gadget/);
    assert.equal(s.on('/find'), 1, 'the stale search is not sent again');
  });

  await t.test('rediscovery that lands on the same URL that walls says the URL is right, remaps nothing, and holds', async (st) => {
    // eBay, 2026-12-15: home page -> its search box -> the same /sch/i.html?_nkw= URL -> 403.
    const s = await site(st, (p) => {
      if (p === '/') return [200, HOME('<form action="/sch/i.html"><input type="text" name="_nkw" placeholder="Search for anything"><input type="hidden" name="_sacat" value="0"></form>')];
      if (p === '/sch/i.html') return [403, ERROR_PAGE_403];
      return [200, PAGE('Other')];
    });
    const stale = `${s.base}/sch/i.html?_nkw=blue+widget`;
    const r = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.notEqual(r.fetchStatus, 'ok');
    assert.equal(r.rediscovered.sameAsStale, true);
    assert.equal(r.rediscovered.how, 'search-box');
    assert.match(r.note, /The URL is correct: the failure is the site turning this session away \(a wall\), not a stale link/);
    assert.match(r.note, /Do not change the stored URL; nothing was remapped/);
    assert.equal(RD.remapFor(stale, Date.now()), undefined, 'no remap');
    assert.equal(s.on('/sch/'), 2, 'the stale read and the one search the box ran');
    // Budget: a second failure inside the hold walks nothing.
    const homes = s.hits.filter((h) => h === '/').length;
    const again = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.equal(again.rediscovered, undefined);
    assert.match(again.note, /a rediscovery of this kind of URL from the site's home page ran at .* and led back to the same URL form/);
    assert.equal(s.hits.filter((h) => h === '/').length, homes, 'no second home page');
    assert.equal(s.on('/sch/'), 3, 'only the read that was asked');
  });

  await t.test('a walled home page: no rediscovery, and a home page web_fetch stopped for gets nothing at all', async (st) => {
    const s = await site(st, (p) => (p === '/' ? [403, ACCESS_DENIED_403] : [404, NOT_FOUND]));
    const r = await fetchUrl({ url: `${s.base}/old/thing`, session: 'shop' }, ctx, undefined, seams);
    assert.equal(r.rediscovered, undefined);
    assert.match(r.note, /the home page did not read either/);
    assert.equal(s.hits.filter((h) => h !== '/old/thing').length, 1, `the home page once, nothing after it: ${s.hits}`);
    // A home page key the learned store holds as exhausted: not one request goes to it.
    const s2 = await site(st, (p) => (p === '/' ? [200, HOME('', '<a href="/new/thing">Thing</a>')] : [404, NOT_FOUND]));
    const host = new URL(s2.base).host;
    const rules = WR.loadRuleSet();
    WL.setExhausted(host, '/', Date.now(), WL.fingerprintKey(rules), 'fingerprint', 'attempts-spent');
    const r2 = await fetchUrl({ url: `${s2.base}/old/thing`, session: 'shop' }, ctx, undefined, seams);
    assert.equal(r2.rediscovered, undefined);
    assert.match(r2.note, /rediscovery never goes around that/);
    assert.deepEqual(s2.hits, ['/old/thing'], 'nothing but the read that was asked');
  });

  // i4, Francis's eBay deal scouts, 2026-12-16: one session read came back 'ok' with
  // no listings (the wrong page), the next 'error-page'; neither walked from the home page.
  await t.test('an error page (next to no readable text) starts a rediscovery by itself', async (st) => {
    const s = await site(st, (p) => {
      if (p === '/') return [200, HOME('', '<a href="/about">About us</a> <a href="/guides/sprocket-guide">Sprocket guide</a>')];
      if (p === '/guides/sprocket-guide') return [200, PAGE('Sprocket guide')];
      if (p === '/old/sprocket-guide') return [200, '<html><head><title>Shop</title></head><body><div id="app"></div></body></html>'];
      return [404, NOT_FOUND];
    });
    const r = await fetchUrl({ url: `${s.base}/old/sprocket-guide`, session: 'shop' }, ctx, undefined, seams);
    assert.equal(r.fetchStatus, 'ok', r.note);
    assert.equal(r.rediscovered.how, 'link');
    assert.equal(r.rediscovered.url, `${s.base}/guides/sprocket-guide`);
    assert.match(r.note, /answered a page with next to no readable text \(an error page\)/);
    assert.match(r.text, /Sprocket guide ordinary page text/);
    assert.equal(RD.remapFor(`${s.base}/old/sprocket-guide`, Date.now()).url, `${s.base}/guides/sprocket-guide`);
  });

  await t.test('rediscover:true on an ok page that is the wrong page: found by the best link, read, and remapped', async (st) => {
    const s = await site(st, (p) => {
      if (p === '/') return [200, HOME('', '<a href="/about">About us</a> <a href="/deals/gadget-deals">Gadget deals</a>')];
      if (p === '/deals/gadget-deals') return [200, PAGE('Gadget deals listing')];
      if (p.startsWith('/old/')) return [200, PAGE('Something else entirely')];
      return [404, NOT_FOUND];
    });
    const stale = `${s.base}/old/gadget-deals`;
    // Read as asked, it is 'ok': only the caller can tell it is the wrong page.
    const plain = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.equal(plain.fetchStatus, 'ok');
    assert.equal(plain.rediscovered, undefined);
    assert.equal(s.hits.filter((h) => h === '/').length, 0, 'no walk without the flag');
    const r = await fetchUrl({ url: stale, session: 'shop', rediscover: true }, ctx, undefined, seams);
    assert.equal(r.fetchStatus, 'ok');
    assert.equal(r.rediscovered.how, 'link');
    assert.equal(r.rediscovered.sameAsStale, false);
    assert.equal(r.rediscovered.url, `${s.base}/deals/gadget-deals`);
    assert.match(r.text, /Gadget deals listing ordinary page text/);
    assert.match(r.note, /a page you marked as not the one you wanted \(rediscover:true\)/);
    assert.match(r.note, /Update wherever you stored the old URL/);
    assert.equal(s.hits.filter((h) => h === '/').length, 1, 'one home page');
    // Remapped: the next plain fetch of the old URL reads the new one.
    const again = await fetchUrl({ url: stale, session: 'shop' }, ctx, undefined, seams);
    assert.equal(again.rediscovered.remapped, true);
    assert.match(again.text, /Gadget deals listing/);
    // The hold: another forced walk of the same host and kind of path inside the cooldown walks nothing.
    const homes = s.hits.filter((h) => h === '/').length;
    const held = await fetchUrl({ url: `${s.base}/old/other-thing`, session: 'shop', rediscover: true }, ctx, undefined, seams);
    assert.equal(held.rediscovered, undefined);
    assert.match(held.note, /a rediscovery of this kind of URL from the site's home page ran at .* and found the page at another address/);
    assert.equal(s.hits.filter((h) => h === '/').length, homes, 'no second home page');
    // rediscover:true on a remapped URL: the remap led to the wrong page, so it goes.
    assert.equal(RD.remapFor(stale, Date.now()).url, `${s.base}/deals/gadget-deals`);
    const dropped = await fetchUrl({ url: stale, session: 'shop', rediscover: true }, ctx, undefined, seams);
    assert.equal(dropped.rediscovered, undefined, 'held, so no walk');
    assert.equal(RD.remapFor(stale, Date.now()), undefined, 'the remap is dropped');
  });

  await t.test('rediscover:true on a search page with no listings: found through the home page\'s search box', async (st) => {
    const s = await site(st, (p, q) => {
      if (p === '/') return [200, HOME('<form action="/results" method="get"><input type="search" name="q" aria-label="Search"><button>Go</button></form>')];
      if (p === '/results') return [200, PAGE(`Listings for ${q.get('q')}`)];
      if (p === '/browse') return [200, PAGE('Featured categories')];
      return [404, NOT_FOUND];
    });
    const r = await fetchUrl({ url: `${s.base}/browse?kw=brass+lamp`, session: 'shop', rediscover: true }, ctx, undefined, seams);
    assert.equal(r.fetchStatus, 'ok');
    assert.equal(r.rediscovered.how, 'search-box');
    assert.equal(r.rediscovered.url, `${s.base}/results?q=brass+lamp`);
    assert.match(r.text, /Listings for brass lamp/);
  });

  await t.test('rediscover:true never goes around a hold: a held home page, no session, no stdio trust', async (st) => {
    const s = await site(st, (p) => (p === '/' ? [200, HOME('', '<a href="/new/widget-list">Widget list</a>')] : [200, PAGE('Wrong page')]));
    const host = new URL(s.base).host;
    const rules = WR.loadRuleSet();
    WL.setExhausted(host, '/', Date.now(), WL.fingerprintKey(rules), 'fingerprint', 'attempts-spent');
    const r = await fetchUrl({ url: `${s.base}/old/widget-list`, session: 'shop', rediscover: true }, ctx, undefined, seams);
    assert.equal(r.rediscovered, undefined);
    assert.match(r.note, /rediscovery never goes around that/);
    assert.deepEqual(s.hits, ['/old/widget-list'], 'nothing but the read that was asked');
    const s2 = await site(st, (p) => (p === '/' ? [200, HOME('', '<a href="/new/widget-list">Widget list</a>')] : [200, PAGE('Wrong page')]));
    const noSession = await fetchUrl({ url: `${s2.base}/old/widget-list`, rediscover: true }, ctx, undefined, seams);
    assert.equal(noSession.rediscovered, undefined);
    assert.match(noSession.note, /pass session:"name"/);
    const cloud = await fetchUrl({ url: `${s2.base}/old/widget-list`, session: 'shop', rediscover: true }, { trust: 'cloud' }, undefined, seams);
    assert.equal(cloud.rediscovered, undefined);
    assert.match(cloud.note, /local \(stdio\) server only/);
    assert.equal(s2.hits.filter((h) => h === '/').length, 0, 'no home page either time');
  });

  await t.test('no session and no saved clearance: no rediscovery; nor for a caller with no stdio trust', async (st) => {
    const s = await site(st, (p) => (p === '/' ? [200, HOME('', '<a href="/new/thing">Thing</a>')] : [404, NOT_FOUND]));
    const r = await fetchUrl({ url: `${s.base}/old/thing` }, ctx, undefined, seams);
    assert.equal(r.rediscovered, undefined);
    const r2 = await fetchUrl({ url: `${s.base}/old/thing`, session: 'shop' }, { trust: 'cloud' }, undefined, seams);
    assert.equal(r2.rediscovered, undefined);
    assert.equal(s.hits.filter((h) => h === '/').length, 0);
  });
});
