#!/usr/bin/env node
// The bot-wall correction ladder (src/wall-ladder.ts, web_fetch's fetchUrl; DESIGN
// botwall-research-20261203 §6): which rungs can run here, the order one fetch tries
// them in, the budgets that bound it, and what is learned (promote, demote, the
// fingerprint key). Unit tests need no browser; the walk runs real renders against a
// local fake site with E2E_PROOF_MCP_TEST_BROWSER=1. No live network.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-ladder-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
process.env.E2E_PROOF_MCP_SESSIONS = work;
process.env.E2E_PROOF_MCP_READ_PROFILES = path.join(work, 'read-profiles');
process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = path.join(work, 'e2e-slot');
let n = 0;
function freshWalls() {
  const dir = path.join(work, `walls-${++n}`);
  process.env.E2E_PROOF_MCP_WALLS = dir;
  return dir;
}
freshWalls();

const WL = await import('../dist/wall-ladder.js');
const WR = await import('../dist/wall-rules.js');
const WRf = await import('../dist/wall-refusals.js');
const DAY = 86_400_000;
const LADDER = WR.ladderOf(WR.loadRuleSet());

test('rungs: gpu only where a usable GPU is confirmed, not already global, not turned off; the deferred ids never run', () => {
  const host = { usableGpu: true, globalGpu: false, hasHeaders: false, gpuAllowed: true };
  assert.equal(WL.rungAvailable('baseline', host), true);
  assert.equal(WL.rungAvailable('gpu', host), true);
  assert.equal(WL.rungAvailable('gpu', { ...host, usableGpu: false }), false, 'no GPU: never');
  assert.equal(WL.rungAvailable('gpu', { ...host, globalGpu: true }), false, 'E2E_PROOF_MCP_GPU=1 already renders baseline on it');
  assert.equal(WL.rungAvailable('gpu', { ...host, gpuAllowed: false }), false, 'a rule said gpu:false');
  for (const id of WL.UNAVAILABLE_RUNGS) assert.equal(WL.rungAvailable(id, host), false, id);
  assert.deepEqual([...WL.UNAVAILABLE_RUNGS].sort(), ['new-headless']);
  // O4: solve-profile runs only on an identity host whose profile exists and no Chrome holds.
  assert.equal(WL.rungAvailable('solve-profile', host), false, 'no identity profile: never');
  assert.equal(WL.rungAvailable('solve-profile', { ...host, identityProfile: false }), false, 'held or absent: never');
  assert.equal(WL.rungAvailable('solve-profile', { ...host, identityProfile: true }), true);
  // O5: headed-virtual needs the same free identity profile AND a private Xvfb; neither alone.
  assert.equal(WL.rungAvailable('headed-virtual', { ...host, identityProfile: true }), false, 'no Xvfb: never');
  assert.equal(WL.rungAvailable('headed-virtual', { ...host, virtualDisplay: true }), false, 'profile held or absent: never');
  assert.equal(WL.rungAvailable('headed-virtual', { ...host, virtualDisplay: true, identityProfile: false }), false);
  assert.equal(WL.rungAvailable('headed-virtual', { ...host, identityProfile: true, virtualDisplay: true }), true);
  assert.equal(WL.rungAvailable('host-headers', host), false, 'only when a user rule writes headers');
  assert.equal(WL.rungAvailable('host-headers', { ...host, hasHeaders: true }), true);
  assert.equal(WL.rungAvailable('human-window', host), false, 'the human phase, never an automatic rung');
});

test('walk order: baseline first, the winner first when good, failed rungs rest a day, a pin is the only render', () => {
  const now = Date.now();
  const all = (id) => id === 'baseline' || id === 'gpu' || id === 'host-headers';
  const noHeaders = (id) => id === 'baseline' || id === 'gpu';
  assert.deepEqual(WL.walkOrder(LADDER, { failures: {}, now, available: noHeaders }), ['baseline', 'gpu']);
  assert.deepEqual(WL.walkOrder(LADDER, { failures: {}, now, available: (id) => id === 'baseline' }), ['baseline']);
  assert.deepEqual(WL.walkOrder(LADDER, { winner: 'gpu', failures: {}, now, available: noHeaders }), ['gpu', 'baseline']);
  assert.deepEqual(WL.walkOrder(LADDER, { winner: 'gpu', failures: {}, now, available: (id) => id === 'baseline' }), ['baseline'], 'a winner that cannot run here');
  assert.deepEqual(WL.walkOrder(LADDER, { failures: { gpu: now - 1000 }, now, available: noHeaders }), ['baseline'], 'failed in the last day');
  assert.deepEqual(WL.walkOrder(LADDER, { failures: { gpu: now - DAY }, now, available: noHeaders }), ['baseline', 'gpu'], 'a day on');
  assert.deepEqual(WL.walkOrder(LADDER, { failures: {}, now, available: all }), ['baseline', 'host-headers', 'gpu']);
  assert.deepEqual(WL.walkOrder(LADDER, { pin: 'gpu', failures: {}, now, available: noHeaders }), ['gpu']);
  assert.deepEqual(WL.walkOrder(LADDER, { pin: 'solve-profile', failures: {}, now, available: noHeaders }), ['baseline'], 'a pin on a rung that cannot run');
  assert.deepEqual(WL.walkOrder(LADDER, { pin: 'human-window', failures: {}, now, available: noHeaders }), ['baseline']);
  for (const id of WL.walkOrder(LADDER, { failures: {}, now, available: () => true })) assert.ok(!['human-window', 'human-harvest'].includes(id));
  assert.equal(WL.autoRungBudget('fingerprint', 3), 3);
  assert.equal(WL.autoRungBudget('unknown-wall', 3), 1, 'half the automatic budget');
});

test('identity (O4): a rule, or a host that walled two separate fetches, gets its own profile; a corrupt file is none', () => {
  const dir = freshWalls();
  const now = Date.now();
  const set = WR.loadRuleSet();
  const url = 'https://ident.example/a/b';
  assert.equal(WL.isIdentityHost(set, url, now), false, 'a host that never walled');
  WL.noteWalledFetch('ident.example', now);
  assert.equal(WL.isIdentityHost(set, url, now), false, 'one walled fetch is not enough');
  WL.noteWalledFetch('ident.example', now + 1000);
  assert.equal(WL.isIdentityHost(set, url, now + 2000), true, 'the second walled fetch learns it');
  const state = WR.readHostState('ident.example', now + 2000);
  assert.equal(state.state.identity, now + 1000, 'a learned flag with its time');
  assert.equal(state.state.walls, 2);
  WL.noteWalledFetch('ident.example', now + 5000);
  assert.equal(WR.readHostState('ident.example', now + 6000).state.identity, now + 1000, 'set once, never moved');
  assert.equal(WL.isIdentityHost(set, 'https://other.example/', now), false, 'per host');
  assert.equal(WL.isIdentityHost(set, 'https://sub.ident.example/', now + 2000), false, 'per hostname, not per domain');
  // A field out of range is a corrupt file: no identity (the throwaway profile is the safe side).
  assert.equal(WR.checkHostState({ schema: 1, windows: [], walls: 3, keys: {} }), undefined);
  assert.equal(WR.checkHostState({ schema: 1, windows: [], identity: 'x', keys: {} }), undefined);
  fs.writeFileSync(WR.learnedPath('ident.example'), '{"schema":1,"windows":[],"identity":"page text","keys":{}}');
  assert.equal(WL.isIdentityHost(set, url, now + 2000), false);
  // A user rule says so without any learning.
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'ruled.example': { identity: 'host' } } }));
  assert.equal(WL.isIdentityHost(WR.loadRuleSet(), 'https://ruled.example/x', now), true);
});

test('learning: a winner counts only under the fingerprint key it won under, and only for 14 days', () => {
  freshWalls();
  const set = WR.loadRuleSet();
  const fp = WL.fingerprintKey(set);
  const now = Date.now();
  WR.updateHostState('learn.test', now, (s) => {
    s.keys['/a/'] = { attempts: [now], failures: {}, winner: { rung: 'gpu', at: now, fp } };
  });
  assert.equal(WL.gateFor('https://learn.test/a/x', now, set, fp).winner, 'gpu');
  assert.equal(WL.gateFor('https://learn.test/a/x', now, set, 'another-key').winner, undefined, 'a new fingerprint key');
  assert.equal(WL.gateFor('https://learn.test/a/x', now + 14 * DAY, set, fp).winner, undefined, 'expired');
  // Demote: a winner that walls twice in a row is cleared.
  WL.recordWall('learn.test', '/a/', now, 'fingerprint', 'gpu', false);
  assert.equal(WR.readHostState('learn.test', now).state.keys['/a/'].winner.rung, 'gpu', 'one miss keeps it');
  WL.recordWall('learn.test', '/a/', now + 1, 'fingerprint', 'gpu', false);
  assert.equal(WR.readHostState('learn.test', now).state.keys['/a/'].winner, undefined, 'two misses clear it');
  // A changed rules file changes the key.
  const dir = freshWalls();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'learn.test': { gpu: false } } }));
  assert.notEqual(WL.fingerprintKey(WR.loadRuleSet()), fp);
  assert.match(fp, /^[0-9a-f]{16}$/);
});

// The walk with real renders. The fake site walls any request a browser makes unless
// a wall-rung browser is up (`serveRung`), or unless a header is sent (`needsHeader`):
// so which rung read the page is plain from what reached the site.
test('the ladder walk: promote, start at the winner, demote, budgets, host-headers, no rung browser left behind', { skip: !BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1' }, async (t) => {
  const { fetchUrl } = await import('../dist/tools/web-fetch.js');
  const { closeBrowser } = await import('../dist/browser.js');
  const lifetime = await import('../dist/lifetime.js');
  const { setGpuProbe } = await import('../dist/stealth.js');
  const rungLive = () => lifetime.trackedBrowsers().some((b) => b.kind === 'wall-rung');
  let serveRung = true;
  // When set, a request to /redir/ that carries the rule header is redirected here.
  let redirectTo;
  const reqs = [];
  const PAGE = `<html><head><title>Item</title></head><body><h1>Item</h1><p>${'Real item text. '.repeat(60)}</p></body></html>`;
  const WALL = '<html><head><title>Example Store</title></head><body><h1>Access Denied</h1></body></html>';
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(404).end();
    const viaRung = rungLive();
    reqs.push({ path: req.url, viaRung, header: req.headers['x-wall-test'] });
    if (req.url.startsWith('/redir/') && req.headers['x-wall-test'] && redirectTo) return res.writeHead(302, { location: redirectTo }).end();
    const ok = req.url.startsWith('/hdr/') ? req.headers['x-wall-test'] === '1' : serveRung && viaRung;
    res.writeHead(ok ? 200 : 403, { 'content-type': 'text/html' }).end(ok ? PAGE : WALL);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const display = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY };
  // No display: no window, so only the automatic ladder runs.
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  t.after(async () => {
    Object.assign(process.env, display);
    for (const k of Object.keys(display)) if (display[k] === undefined) delete process.env[k];
    server.close();
    await closeBrowser();
  });
  const ctx = { trust: 'stdio' };
  const slept = [];
  const seams = (now, extra = {}) => ({ notify: () => {}, now, sleep: async (ms) => slept.push(ms), rungAvailable: (id) => (id === 'gpu' ? true : undefined), ...extra });
  const host = new URL(base).host;
  const since = (i) => reqs.slice(i).filter((r) => r.path !== '/favicon.ico');
  const t0 = Date.now();

  await t.test('promote: baseline walls, the gpu rung reads; the next fetch starts at gpu; no rung browser is left', async () => {
    freshWalls();
    const i = reqs.length;
    const r = await fetchUrl({ url: `${base}/item/1` }, ctx, undefined, seams(t0));
    assert.equal(r.fetchStatus, 'ok', r.error);
    assert.match(r.note, /read on the "gpu" bot-wall correction/);
    assert.deepEqual(since(i).map((x) => x.viaRung), [false, true], 'baseline, then the rung browser');
    assert.equal(rungLive(), false, 'the rung browser is closed after the fetch');
    assert.ok(slept.length >= 1 && slept.every((ms) => ms >= WR.effectiveBudgets(WR.loadRuleSet()).minIntervalMs), `paced: ${slept}`);
    assert.equal(WR.readHostState(host, t0).state.keys['/item/'].winner.rung, 'gpu');
    const j = reqs.length;
    const again = await fetchUrl({ url: `${base}/item/2` }, ctx, undefined, seams(t0 + 1000));
    assert.equal(again.fetchStatus, 'ok');
    assert.deepEqual(since(j).map((x) => x.viaRung), [true], 'one render, on the winner');
    assert.equal(WR.readHostState(host, t0 + 1000).state.keys['/item/'].attempts.length, 1, 'good reads spend no budget');
  });

  await t.test('a changed fingerprint key: the walk starts at baseline again', async () => {
    fs.writeFileSync(path.join(process.env.E2E_PROOF_MCP_WALLS, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'other.test': { gpu: false } } }));
    const i = reqs.length;
    const r = await fetchUrl({ url: `${base}/item/3` }, ctx, undefined, seams(t0 + 2000));
    assert.equal(r.fetchStatus, 'ok');
    assert.deepEqual(since(i).map((x) => x.viaRung), [false, true]);
  });

  await t.test('demote: a winner walled twice in a row is cleared', async () => {
    serveRung = false;
    try {
      const i = reqs.length;
      const a = await fetchUrl({ url: `${base}/item/4` }, ctx, undefined, seams(t0 + 3000));
      assert.equal(a.wallState, 'cooldown', 'no display: the first failed pass rests');
      assert.deepEqual(since(i).map((x) => x.viaRung), [true], 'the winner only: baseline walled earlier today, so its failure mark rests it');
      const cool = WR.effectiveBudgets(WR.loadRuleSet()).cooldownMs;
      const b = await fetchUrl({ url: `${base}/item/5` }, ctx, undefined, seams(t0 + 4000 + cool));
      assert.equal(b.wallState, 'exhausted');
      const k = WR.readHostState(host, t0 + 4000 + cool).state.keys['/item/'];
      assert.equal(k.winner, undefined, 'demoted after two misses');
      assert.ok(k.failures.gpu, 'and the rung is marked failed');
    } finally {
      serveRung = true;
    }
  });

  await t.test('budgets: autoRungsPerFetch 0 tries no rung; autoMsPerFetch spent tries no rung', async () => {
    const dir = freshWalls();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, budgets: { autoRungsPerFetch: 0 } }));
    let i = reqs.length;
    const r = await fetchUrl({ url: `${base}/zero/1` }, ctx, undefined, seams(t0));
    assert.notEqual(r.fetchStatus, 'ok');
    assert.deepEqual(since(i).map((x) => x.viaRung), [false], 'baseline only');
    freshWalls();
    let clock = 0;
    i = reqs.length;
    const late = await fetchUrl({ url: `${base}/slow/1` }, ctx, undefined, seams(t0, { tick: () => (clock += 10 * 60_000) }));
    assert.notEqual(late.fetchStatus, 'ok');
    assert.deepEqual(since(i).map((x) => x.viaRung), [false], 'the wall-clock budget was spent before the first rung');
  });

  await t.test('pacing (G1): a render to a host that walled waits out minIntervalMs since its last walled render', async () => {
    freshWalls();
    serveRung = false;
    try {
      const paced = [];
      const s = (now) => seams(now, { sleep: async (ms) => paced.push(ms), rungAvailable: () => undefined });
      setGpuProbe({ platform: 'darwin' });
      await fetchUrl({ url: `${base}/pace-a/1` }, ctx, undefined, s(t0));
      assert.deepEqual(paced, [], 'a host that never walled is not paced');
      const min = WR.effectiveBudgets(WR.loadRuleSet()).minIntervalMs;
      await fetchUrl({ url: `${base}/pace-b/1` }, ctx, undefined, s(t0 + 500));
      assert.deepEqual(paced, [min - 500], 'the rest of the interval, before the first render');
      await fetchUrl({ url: `${base}/pace-c/1` }, ctx, undefined, s(t0 + 500 + min + 1));
      assert.deepEqual(paced, [min - 500], 'nothing once the interval has passed');
    } finally {
      serveRung = true;
      setGpuProbe({});
    }
  });

  await t.test('N1: a rule header never reaches a redirect hop to another host (cross-host 302 with a canary)', async () => {
    // Host B (`localhost`) records every header it receives.
    const seenAtB = [];
    const b = http.createServer((req, res) => {
      seenAtB.push({ path: req.url, headers: { ...req.headers } });
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
    });
    await new Promise((r) => b.listen(0, '127.0.0.1', r));
    const landing = `http://localhost:${b.address().port}/landing`;
    redirectTo = landing;
    const dir = freshWalls();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { '127.0.0.1': { paths: [{ match: '/redir/**', headers: { set: { 'X-Wall-Test': 'CANARY-not-a-secret' } } }] } } }));
    try {
      const i = reqs.length;
      const r = await fetchUrl({ url: `${base}/redir/1` }, ctx, undefined, seams(t0, { rungAvailable: (id) => (id === 'gpu' ? false : undefined) }));
      // The rule's host got the header on the rung; the redirect went to B without it.
      assert.deepEqual(since(i).map((x) => [x.viaRung, x.header ?? null]), [[false, null], [true, 'CANARY-not-a-secret']]);
      assert.ok(seenAtB.some((x) => x.path === '/landing'), 'the redirect was followed to the other host');
      for (const x of seenAtB) assert.equal(x.headers['x-wall-test'], undefined, `no canary at ${x.path}`);
      assert.ok(!JSON.stringify(seenAtB).includes('CANARY'), 'the canary is nowhere at the other host');
      assert.equal(r.fetchStatus, 'ok', r.error);
    } finally {
      redirectTo = undefined;
      await new Promise((r) => b.close(r));
    }
  });

  await t.test('N2: a pacing wait ends at once when the fetch is cancelled, and nothing is sent or recorded', async () => {
    freshWalls();
    serveRung = false;
    setGpuProbe({ platform: 'darwin' });
    try {
      await fetchUrl({ url: `${base}/cancel-a/1` }, ctx, undefined, { notify: () => {}, now: t0, rungAvailable: () => undefined, sleep: async () => {} });
      const ac = new AbortController();
      const started = Date.now();
      setTimeout(() => ac.abort(), 50);
      const i = reqs.length;
      // Another path on the same host (pacing is per host), on the same clock: the whole
      // minIntervalMs (2 s by default) is left to wait, with the real sleep.
      const r = await fetchUrl({ url: `${base}/cancel-b/1` }, { trust: 'stdio', signal: ac.signal }, undefined, { notify: () => {}, now: t0, rungAvailable: () => undefined });
      assert.ok(Date.now() - started < 1_500, `ended early: ${Date.now() - started} ms`);
      assert.equal(r.fetchStatus, 'blocked');
      assert.match(r.error, /cancelled while it waited/);
      assert.equal(since(i).length, 0, 'nothing was sent');
      assert.equal(WR.readHostState(host, t0).state.keys['/cancel-b/'], undefined, 'nothing recorded for the cancelled fetch');
    } finally {
      serveRung = true;
      setGpuProbe({});
    }
  });

  await t.test('a gpu:false rule and no GPU: the gpu rung never runs', async () => {
    const dir = freshWalls();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { '127.0.0.1': { gpu: false } } }));
    let i = reqs.length;
    await fetchUrl({ url: `${base}/nogpu/1` }, ctx, undefined, { notify: () => {}, now: t0, sleep: async () => {} });
    assert.deepEqual(since(i).map((x) => x.viaRung), [false]);
    freshWalls();
    i = reqs.length;
    await fetchUrl({ url: `${base}/nogpu2/1` }, ctx, undefined, seams(t0, { rungAvailable: () => undefined, tick: undefined }));
    const { usableGpu, hostGpu } = await import('../dist/stealth.js');
    const ran = since(i).map((x) => x.viaRung);
    assert.deepEqual(ran, usableGpu() && !hostGpu() ? [false, true] : [false], 'gpu only where the probe confirms a GPU');
  });

  await t.test('host-headers: a user rule\'s header reaches only the main-frame navigation on a rung of its own', async () => {
    const dir = freshWalls();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { '127.0.0.1': { paths: [{ match: '/hdr/**', headers: { set: { 'X-Wall-Test': '1' } } }] } } }));
    const i = reqs.length;
    const r = await fetchUrl({ url: `${base}/hdr/1` }, ctx, undefined, seams(t0, { rungAvailable: (id) => (id === 'gpu' ? false : undefined) }));
    assert.equal(r.fetchStatus, 'ok', r.error);
    assert.match(r.note, /"host-headers"/);
    assert.deepEqual(since(i).map((x) => [x.viaRung, x.header ?? null]), [[false, null], [true, '1']]);
    assert.equal(rungLive(), false);
  });
});

// ── O8 item 1: a key that only ever answers rate limits calls it quits ─────────
// The user, 2026-12-03: "there should not be an endless loop of retrying fixes. There does
// need to be a time where we call it quits and ask the user to submit a bug report."

test('rate limits (O8): 3 in a row with no ok read between exhaust the key; an ok read, or answers more than their rest + 24 h apart, do not', () => {
  const fp = WL.fingerprintKey(WR.loadRuleSet());
  const url = 'https://rl.example/r/mcp/search.json?q=x';
  const T = Date.UTC(2026, 11, 4, 12);
  const { host, shape } = WL.wallKeyOf(url);
  const rest = (t) => t + 120_000;
  assert.equal(WL.RATE_LIMITS_TO_EXHAUST, 3);

  freshWalls();
  assert.equal(WL.recordRateLimit(host, shape, T, rest(T), fp, 429).exhausted, undefined);
  assert.equal(WL.gateFor(url, T + 1, WR.loadRuleSet(), fp).kind, 'cooldown');
  assert.equal(WL.recordRateLimit(host, shape, T + 200_000, rest(T + 200_000), fp, 429).exhausted, undefined);
  const third = WL.recordRateLimit(host, shape, T + 400_000, rest(T + 400_000), fp, 429);
  assert.deepEqual(third.exhausted, { since: T + 400_000, until: T + 400_000 + WL.EXHAUSTED_TTL_MS, fp, cls: 'rate-limit', reason: 'rate-limited' });
  const g = WL.gateFor(url, T + 600_000, WR.loadRuleSet(), fp);
  assert.equal(g.kind, 'exhausted', 'the cooldown is over and the key stays stopped');
  assert.deepEqual(g.exhausted, third.exhausted);
  const k = WR.readHostState(host, T + 600_000).state.keys[shape];
  assert.equal(k.lastStatus, 429, 'wall_report gets the status');
  assert.equal(k.lastClass, 'rate-limit');
  assert.equal(WL.searchQueryFor(host, 'rate-limit'), '"429" rate limit rl.example headless Chrome Playwright refused after clearance', 'labels and the host only');

  // 2 x 429, then an ok read, then a 429: the streak restarted, not exhausted.
  freshWalls();
  WL.recordRateLimit(host, shape, T, rest(T), fp, 429);
  WL.recordRateLimit(host, shape, T + 200_000, rest(T + 200_000), fp, 429);
  WL.endRateStreak(host, shape, T + 300_000);
  assert.equal(WL.recordRateLimit(host, shape, T + 400_000, rest(T + 400_000), fp, 429).exhausted, undefined);
  // recordSuccess (a rung read the page) ends it the same way.
  WL.recordRateLimit(host, shape, T + 600_000, rest(T + 600_000), fp, 429);
  WL.recordSuccess(host, shape, T + 700_000, 'baseline', fp);
  assert.equal(WL.recordRateLimit(host, shape, T + 800_000, rest(T + 800_000), fp, 429).exhausted, undefined);
  assert.equal(WL.gateFor(url, T + 1_000_000, WR.loadRuleSet(), fp).kind, 'open');

  // Answers more than (their rest + 24 h) apart are separate runs: never exhausted, however many.
  freshWalls();
  const apart = 120_000 + DAY + 1;
  for (let i = 0; i < 6; i++) {
    const t = T + i * apart;
    assert.equal(WL.recordRateLimit(host, shape, t, rest(t), fp, 429).exhausted, undefined, `answer ${i + 1}, ${apart} ms after the last`);
  }
  // Exactly (rest + 24 h) apart is still in a row: the 3rd exhausts.
  freshWalls();
  const edge = 120_000 + DAY;
  WL.recordRateLimit(host, shape, T, rest(T), fp, 429);
  WL.recordRateLimit(host, shape, T + edge, rest(T + edge), fp, 429);
  assert.equal(WL.recordRateLimit(host, shape, T + 2 * edge, rest(T + 2 * edge), fp, 429).exhausted?.reason, 'rate-limited');
});

test('rate limits (O8 R1): a Retry-After of 12 h or a full day still ends in exhausted on the 3rd answer', () => {
  const fp = WL.fingerprintKey(WR.loadRuleSet());
  const url = 'https://rl3.example/r/mcp/search.json';
  const T = Date.UTC(2026, 11, 4, 12);
  const { host, shape } = WL.wallKeyOf(url);
  const H = 3_600_000;
  for (const cooldown of [12 * H, DAY]) {
    freshWalls();
    // Each answer comes an hour after the last one's rest ended: more than 24 h apart from the one before it.
    const at = [T, T + cooldown + H, T + 2 * (cooldown + H)];
    assert.equal(WL.recordRateLimit(host, shape, at[0], at[0] + cooldown, fp, 429).exhausted, undefined);
    assert.equal(WL.recordRateLimit(host, shape, at[1], at[1] + cooldown, fp, 429).exhausted, undefined);
    const third = WL.recordRateLimit(host, shape, at[2], at[2] + cooldown, fp, 429);
    assert.equal(third.exhausted?.reason, 'rate-limited', `Retry-After ${cooldown / H} h: exhausted on the 3rd`);
    assert.equal(WL.gateFor(url, at[2] + cooldown + 1, WR.loadRuleSet(), fp).kind, 'exhausted');
  }
  // A 24 h rest, then the next answer more than a day after it ended: a new run.
  freshWalls();
  WL.recordRateLimit(host, shape, T, T + DAY, fp, 429);
  WL.recordRateLimit(host, shape, T + DAY + H, T + 2 * DAY + H, fp, 429);
  assert.equal(WL.recordRateLimit(host, shape, T + 3 * DAY + 2 * H + 1, T + 4 * DAY, fp, 429).exhausted, undefined, 'more than rest + 24 h after the 2nd');
});

test('rate limits (O8): a reset lifts the exhausted state but keeps the day\'s rate-limit answers, so the next one exhausts again; a corrupt file records nothing', () => {
  const fp = WL.fingerprintKey(WR.loadRuleSet());
  const url = 'https://rl2.example/r/mcp/search.json';
  const T = Date.UTC(2026, 11, 4, 12);
  const { host, shape } = WL.wallKeyOf(url);
  freshWalls();
  for (const t of [T, T + 200_000, T + 400_000]) WL.recordRateLimit(host, shape, t, t + 120_000, fp, 429);
  assert.equal(WL.gateFor(url, T + 600_000, WR.loadRuleSet(), fp).kind, 'exhausted');
  assert.deepEqual(WL.resetWalls(host, T + 600_000), { ok: true });
  assert.equal(WL.gateFor(url, T + 600_001, WR.loadRuleSet(), fp).kind, 'open', 'reset lifted it');
  assert.equal(WR.readHostState(host, T + 600_001).state.keys[shape].rateStreak.count, 3, 'the run stays');
  const again = WL.recordRateLimit(host, shape, T + 700_000, T + 820_000, fp, 429);
  assert.equal(again.exhausted?.reason, 'rate-limited', 'one more 429 after a reset exhausts it again');

  // A file that does not validate fails closed: nothing is written, nothing exhausts it.
  freshWalls();
  fs.mkdirSync(WR.learnedDir(), { recursive: true });
  fs.writeFileSync(WR.learnedPath(host), '{"schema":1,');
  for (const t of [T, T + 200_000, T + 400_000]) assert.deepEqual(WL.recordRateLimit(host, shape, t, t + 120_000, fp, 429), { until: t + 120_000 });
  assert.equal(fs.readFileSync(WR.learnedPath(host), 'utf8'), '{"schema":1,');
  // A stored run that is not exactly {count, lastAt, lastUntil} in range makes the file corrupt (strict check).
  const key = (rateStreak) => ({ schema: 1, windows: [], keys: { '*.json': { attempts: [], failures: {}, rateStreak } } });
  for (const bad of [['x'], { count: 0, lastAt: T, lastUntil: T }, { count: 1, lastAt: T, lastUntil: T - 1 }, { count: 1.5, lastAt: T, lastUntil: T }, { count: 1, lastAt: T, lastUntil: T, extra: 1 }]) {
    assert.equal(WR.checkHostState(key(bad)), undefined, JSON.stringify(bad));
  }
  assert.ok(WR.checkHostState(key({ count: 2, lastAt: T, lastUntil: T + 1 })), 'a good run validates');
});

// ── O8 item 4: one host, one spelling ──────────────────────────────────────────

test('canonical host (O8): a trailing dot, case and IPv6 brackets never make a second key, budget or rule miss', () => {
  const { canonicalHost } = WRf;
  for (const [h, want] of [['H.Example.', 'h.example'], ['h.example..', 'h.example'], ['[::1]', '[::1]'], ['::1', '[::1]'], ['127.0.0.1', '127.0.0.1'], ['127.0.0.1.', '127.0.0.1']]) {
    assert.equal(canonicalHost(h), want, h);
  }
  // An IPv4-mapped IPv6 literal is that IPv4 host (O8 R3/R4), however it is spelled.
  for (const h of ['[::ffff:127.0.0.2]', '::ffff:7f00:2', '[::FFFF:7F00:0002]', '0:0:0:0:0:ffff:7f00:2', '[0000:0000:0000:0000:0000:ffff:127.0.0.2]']) {
    assert.equal(canonicalHost(h), '127.0.0.2', h);
  }
  assert.equal(canonicalHost('[::1]'), '[::1]', 'a plain IPv6 literal stays IPv6');
  assert.equal(canonicalHost('[2001:db8::ffff:7f00:2]'), '[2001:db8::ffff:7f00:2]', 'not mapped: a different host');
  assert.deepEqual(WL.wallKeyOf('http://[::ffff:127.0.0.2]:8080/x'), { host: '127.0.0.2:8080', shape: '/x/' }, 'shares the IPv4 host\'s budget');
  assert.deepEqual(WL.wallKeyOf('https://H.Example./r/x'), { host: 'h.example', shape: '/r/' });
  assert.deepEqual(WL.wallKeyOf('https://h.example.:8443/a.json'), { host: 'h.example:8443', shape: '*.json' });
  assert.equal(WL.wallKeyOf('http://[::1]:8080/x').host, '[::1]:8080');

  // One budget: a render reserved under each spelling counts against the same cap.
  freshWalls();
  const T = Date.UTC(2026, 11, 4, 12);
  const dotted = WL.wallKeyOf('https://h.example./x/1');
  const plain = WL.wallKeyOf('https://h.example/x/2');
  assert.deepEqual(dotted, plain);
  assert.equal(WL.reserveRender(dotted.host, dotted.shape, T, 2), 'ok');
  assert.equal(WL.reserveRender(plain.host, plain.shape, T + 1, 2), 'ok');
  assert.equal(WL.reserveRender(dotted.host, dotted.shape, T + 2, 2), 'spent', 'h.example. and h.example share ONE budget');
  assert.deepEqual(fs.readdirSync(WR.learnedDir()).filter((f) => f.endsWith('.json')), ['h.example.json'], 'one learned file');

  // Exhausted under one spelling is exhausted under the other.
  const fp = WL.fingerprintKey(WR.loadRuleSet());
  WL.setExhausted(plain.host, plain.shape, T, fp, 'fingerprint', 'windows-spent');
  assert.equal(WL.gateFor('https://h.example./x/3', T + 10, WR.loadRuleSet(), fp).kind, 'exhausted');
  assert.equal(WL.gateFor('https://H.EXAMPLE/x/3', T + 10, WR.loadRuleSet(), fp).kind, 'exhausted');

  // A rule names a host once and matches its dotted spelling.
  const dir = freshWalls();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'r.example': { paths: [{ match: '/p/**', class: 'policy', advice: 'login' }] } } }));
  assert.equal(WL.gateFor('https://r.example./p/x', T, WR.loadRuleSet(), fp).kind, 'policy');
});

/**
 * O10 S3 (CWE-177; security O9 rows 39, 50-51): a key and a rule match are read from the
 * path a server sees, so percent-encoded UNRESERVED characters are decoded first (RFC 3986
 * §2.3, §6.2.2.2): `/r/%70rivate/x` is `/r/private/x`. A reserved one (`%2F`) is not, and
 * letter case is kept (rule globs are case-sensitive, O9 F5/F6).
 */
test('O10 S3: gateFor reads a percent-encoded unreserved character as the server does; %2F stays encoded; keys written before still match', () => {
  const walls = freshWalls();
  const fp = WL.fingerprintKey(WR.loadRuleSet());
  const now = Date.now();
  // A learned policy at /r/private/.
  WL.setPolicy('https://enc.test/r/private/x', now, fp);
  assert.equal(WL.gateFor('https://enc.test/r/private/x', now, WR.loadRuleSet(), fp).kind, 'policy');
  assert.equal(WL.gateFor('https://enc.test/r/%70rivate/encoded', now, WR.loadRuleSet(), fp).kind, 'policy', 'learned policy, encoded spelling');
  assert.equal(WL.gateFor('https://enc.test/r/%70%72ivate/x', now, WR.loadRuleSet(), fp).kind, 'policy');
  assert.equal(WL.gateFor('https://enc.test/%72/private/x', now, WR.loadRuleSet(), fp).kind, 'policy', 'the first segment too');
  assert.equal(WL.gateFor('https://enc.test/r/public/x', now, WR.loadRuleSet(), fp).kind, 'open');
  // A rule glob at /r/private/**.
  fs.mkdirSync(walls, { recursive: true });
  fs.writeFileSync(path.join(walls, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'rule.test': { paths: [{ match: '/r/private/**', class: 'policy' }] } } }));
  const set = WR.loadRuleSet();
  assert.equal(WL.gateFor('https://rule.test/r/%70rivate/x', now, set, fp).kind, 'policy', 'rule glob, encoded spelling');
  assert.equal(WL.gateFor('https://rule.test/r/Private/x', now, set, fp).kind, 'open', 'letter case kept: the glob is case-sensitive');
  // %2F is reserved: never decoded into a path separator.
  assert.equal(WL.wallKeyOf('https://enc.test/a%2Fb/c').shape, '/a%2fb/');
  assert.equal(WL.policyShape('https://enc.test/r%2Fprivate/x'), '/r%2fprivate/x/');
  assert.equal(WRf.keyPath('/a%2fb/%7e%41%5a'), '/a%2Fb/~AZ', 'unreserved decoded, other hex uppercased, case kept');
  // A key written before the change still matches its plain spelling.
  WL.setExhausted('old.test', '/s/', now, fp, 'fingerprint', 'attempts-spent');
  assert.equal(WL.gateFor('https://old.test/s/x', now, WR.loadRuleSet(), fp).kind, 'exhausted');
  assert.equal(WL.gateFor('https://old.test/%73/x', now, WR.loadRuleSet(), fp).kind, 'exhausted');
});
