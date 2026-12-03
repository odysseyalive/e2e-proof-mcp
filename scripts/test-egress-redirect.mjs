#!/usr/bin/env node
// T2 acceptance — web_fetch follows an ordinary localhost redirect chain: the
// regression that keeps localhost debugging working. Needs a real browser, so it
// sits behind PLAYWRIGHT_MCP_TEST_BROWSER=1, the same opt-in gate
// test-browser-lifecycle.mjs uses. Run it with:
//   PLAYWRIGHT_MCP_TEST_BROWSER=1 node --test scripts/test-egress-redirect.mjs
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// Its own e2e slot directory (src/e2e-slot.ts, 2026-11-25): renders here never
// queue in, or show up in, the machine's live render lane.
if (!process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR) {
  const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-test-slot-'));
  process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = slotDir;
  process.on('exit', () => fs.rmSync(slotDir, { recursive: true, force: true }));
}

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';

/**
 * A server that 302s `from` → `to`, and serves a marker page at `/c`.
 *
 * `/favicon.ico` is excluded from the log on purpose: chromium requests it
 * after the document loads, so asserting on a list that may or may not contain
 * it yet is a race, not a check.
 */
function redirectServer(routes) {
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') received.push(req.url);
    const to = routes[req.url];
    if (typeof to === 'function') return void to(res);
    if (to) {
      res.writeHead(302, { location: to });
      return void res.end();
    }
    res.writeHead(404).end();
  });
  return { server, received, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', r)) };
}

const finalPage = (res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<html><head><title>Final</title></head><body><h1>REDIRECT-CHAIN-END</h1>${'<p>tide gauge prose. </p>'.repeat(60)}</body></html>`);
};

test('real chromium: a localhost 302 chain still reaches /c', { skip: !BROWSER_TESTS }, async () => {
  // End to end through the shipping entry point.
  // Isolate the stealth profile the way test-browser-lifecycle.mjs does, so this
  // never contends for the developer's real ~/.cache/playwright-mcp SingletonLock.
  const cacheAtStart = process.env.XDG_CACHE_HOME;
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-redirect-'));
  process.env.XDG_CACHE_HOME = cacheDir;
  const { fetchUrl } = await import('../dist/tools/web-fetch.js');
  const S = redirectServer({
    '/a': '/b',
    '/b': '/c',
    '/c': finalPage,
  });
  await S.listen();
  const port = S.server.address().port;
  try {
    const result = await fetchUrl({ url: `http://127.0.0.1:${port}/a` });
    assert.deepEqual(S.received, ['/a', '/b', '/c'], 'every hop was served');
    assert.match(result.url, new RegExp(`:${port}/c$`), 'the chain resolved to /c');
    assert.match(result.text, /tide gauge prose/, 'and the page body came back');
    assert.equal(result.error, undefined);
  } finally {
    S.server.close();
    const { closeBrowser } = await import('../dist/browser.js');
    await closeBrowser().catch(() => {});
    if (cacheAtStart === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = cacheAtStart;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});
