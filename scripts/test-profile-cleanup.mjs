#!/usr/bin/env node
// Issue i3 — stale pool profiles are cleaned (src/browser.ts "stale pool profiles").
//
// The user's decision (2026-11-28, Option A): a browser_* profile
// (`mcp-chrom(e|ium)-<7 hex>(-N)?` under the Playwright registry dir) that no live
// Chrome holds and nobody has used for 14 days is DELETED; web_fetch's anonymous
// `profile` / `profile-N` (both cache roots) keep their cookie jar and lose only
// their caches. Nothing else in either root is ever touched: not chromium-*,
// ffmpeg-*, a bare `mcp-chrome`, sessions, read-profiles, login-profiles, sysroot,
// glibc, browsers, and not a PROFILE_DIR pin.
//
// FIXTURE SAFETY: every root is a mkdtemp tree of this file's own. HOME,
// XDG_CACHE_HOME, XDG_CONFIG_HOME, the sessions dir and PWMCP_PROFILES_DIR_FOR_TEST
// (the browser_* root) point into it before anything is imported, so the real
// cache can never be a root here. The prefix is not `pwmcp-fetch-`, which the
// temp-profile reaper owns.
//
// DETERMINISM: liveness is this process's own pid (alive) or 2147483646 (above any
// pid_max); age is set with utimes after the tree is built. The one real-Chrome
// case runs only with PLAYWRIGHT_MCP_TEST_BROWSER=1.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-i3-')));
for (const d of ['home', 'cache', 'config', 'sessions', 'msp']) fs.mkdirSync(path.join(TOP, d));
Object.assign(process.env, {
  HOME: path.join(TOP, 'home'),
  XDG_CACHE_HOME: path.join(TOP, 'cache'),
  XDG_CONFIG_HOME: path.join(TOP, 'config'),
  E2E_PROOF_MCP_SESSIONS: path.join(TOP, 'sessions'),
  PLAYWRIGHT_MCP_SESSIONS: path.join(TOP, 'sessions'),
  PWMCP_PROFILES_DIR_FOR_TEST: path.join(TOP, 'msp'),
});
for (const p of ['E2E_PROOF_MCP_', 'PLAYWRIGHT_MCP_'])
  for (const n of ['PROFILE_DIR', 'READ_PROFILES', 'LOGIN_PROFILES', 'PROFILE_STALE_DAYS']) delete process.env[p + n];
after(() => fs.rmSync(TOP, { recursive: true, force: true }));

const { chromium } = await import('playwright');
const browser = await import('../dist/browser.js');
const lifetime = await import('../dist/lifetime.js');
const { STEALTH_ARGS } = await import('../dist/stealth.js');
const {
  cleanStaleProfiles,
  DEFAULT_PROFILE_STALE_DAYS,
  FETCH_DISK_CACHE_BYTES,
  planProfileCleanup,
  profileCleanupRoots,
  profileStaleMs,
  pruneFetchProfile,
} = browser;
const { BROWSER_PROFILE_NAME, BROWSER_PROFILE_TAIL, browserProfileName, buildPatterns, FETCH_PROFILE_NAME, profileNameRe } = lifetime;

/**
 * The real roots with the browser_* channel pinned, so no case depends on whether
 * this host has Google Chrome (src/stealth.ts BROWSER_CHANNEL). 'chrome' unless said.
 */
const rootsFor = (channel = 'chrome') => ({ ...profileCleanupRoots(), channel });

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const DAY = 86_400_000;
const DEAD_PID = 2147483646;
const POSIX_ONLY = process.platform === 'win32' && 'the fixture fakes SingletonLock, a POSIX symlink';

// ── fixtures ─────────────────────────────────────────────────────────────────

const write = (file, body = 'x') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
};

/** Set every real entry under `dir`, then `dir`, to `ageDays` ago. Links are left alone (utimes follows them). */
function age(dir, ageDays) {
  const t = (Date.now() - ageDays * DAY) / 1000;
  const walk = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    fs.utimesSync(p, t, t);
  };
  walk(dir);
}

/** A Chrome-shaped profile: caches to clear, a cookie jar and storage to keep. */
function profile(dir, { ageDays = 30, lockPid } = {}) {
  for (const f of [
    'Local State',
    'Default/Preferences',
    'Default/Cookies',
    'Default/Network/Cookies',
    'Default/Local Storage/leveldb/000003.log',
    'Default/IndexedDB/x',
    'Default/Cache/Cache_Data/index',
    'Default/Code Cache/js/index',
    'Default/Service Worker/CacheStorage/x',
    'Default/History',
    'Default/History-journal',
    'GPUPersistentCache/x',
  ])
    write(path.join(dir, f));
  if (lockPid) fs.symlinkSync(`${os.hostname()}-${lockPid}`, path.join(dir, 'SingletonLock'));
  age(dir, ageDays);
  return dir;
}

/** Every path under `root` with its kind; mtimes are not compared (a prune changes them by design). */
function snapshot(root) {
  const out = new Set();
  const walk = (p) => {
    const st = fs.lstatSync(p);
    out.add(p);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
  };
  walk(root);
  return out;
}

/** One fresh machine: both cache roots, the browser_* root, named state, binaries, and outside data. */
function machine() {
  const top = fs.mkdtempSync(path.join(TOP, 'm-'));
  const cache = path.join(top, 'cache');
  const msp = path.join(top, 'msp');
  const nu = path.join(cache, 'e2e-proof-mcp');
  const old = path.join(cache, 'playwright-mcp');
  const outside = path.join(top, 'outside');
  process.env.XDG_CACHE_HOME = cache;
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = msp;
  const m = {
    top, cache, msp, nu, old, outside,
    fetchStale: profile(path.join(nu, 'profile')),
    fetchRecent: profile(path.join(nu, 'profile-2'), { ageDays: 1 }),
    fetchLive: profile(path.join(nu, 'profile-3'), { ageDays: 3650, lockPid: process.pid }),
    fetchProtected: profile(path.join(nu, 'profile-5')),
    oldFetchStale: profile(path.join(old, 'profile')),
    browserStale: profile(path.join(msp, 'mcp-chrome-aaaaaaa')),
    browserRecent: profile(path.join(msp, 'mcp-chrome-bbbbbbb-2'), { ageDays: 1 }),
    browserLive: profile(path.join(msp, 'mcp-chrome-ccccccc'), { ageDays: 3650, lockPid: process.pid }),
    // The other channel's family: stale and unheld, and still never this install's to delete.
    otherChannel: profile(path.join(msp, 'mcp-chromium-fffffff')),
    browserCorpse: profile(path.join(msp, 'mcp-chrome-eeeeeee-3'), { lockPid: DEAD_PID }),
    browserLink: path.join(msp, 'mcp-chrome-ddddddd'),
  };
  // Named state and everything else: stale, profile-shaped where that makes it tempting.
  for (const root of [nu, old])
    for (const d of ['sessions', 'read-profiles/eBay', 'login-profiles/eBay', 'sysroot', 'glibc', 'browsers']) profile(path.join(root, d));
  for (const d of ['chromium-1234', 'chromium_headless_shell-1234', 'ffmpeg-1010', 'mcp-chrome', 'mcp-reader-profile', 'mcp-msedge-aaaaaaa', 'mcp-chrome-beta-aaaaaaa', 'mcp-chrome-aaaaaaaa'])
    profile(path.join(msp, d));
  profile(outside);
  fs.symlinkSync(outside, m.browserLink);
  // A read-profiles override that lands on a pool name: protected, whatever its name.
  process.env.E2E_PROOF_MCP_READ_PROFILES = m.fetchProtected;
  return m;
}

const reset = () => {
  for (const p of ['E2E_PROOF_MCP_', 'PLAYWRIGHT_MCP_'])
    for (const n of ['PROFILE_DIR', 'READ_PROFILES', 'LOGIN_PROFILES', 'PROFILE_STALE_DAYS']) delete process.env[p + n];
};

const CLEARED = ['Default/Cache', 'Default/Code Cache', 'Default/Service Worker', 'Default/History', 'Default/History-journal', 'GPUPersistentCache'];
const KEPT = ['Default/Cookies', 'Default/Network/Cookies', 'Default/Local Storage/leveldb/000003.log', 'Default/IndexedDB/x', 'Default/Preferences', 'Local State'];

// ── the names ────────────────────────────────────────────────────────────────

test('names: only the anchored pool names match, from the one definition the reaper uses', () => {
  const b = profileNameRe(BROWSER_PROFILE_NAME, 'linux');
  for (const n of ['mcp-chrome-abc1234', 'mcp-chromium-abc1234', 'mcp-chrome-abc1234-2', 'mcp-chromium-0000000-8']) assert.ok(b.test(n), n);
  for (const n of ['chromium-1234', 'chromium_headless_shell-1234', 'ffmpeg-1010', 'mcp-chrome', 'mcp-chrome-', 'mcp-reader-profile', 'mcp-chrome-abc12345', 'mcp-chrome-abc123', 'mcp-chrome-ABC1234', 'mcp-chrome-beta-abc1234', 'mcp-msedge-abc1234', 'mcp-chrome-abc1234-x', 'x-mcp-chrome-abc1234', 'mcp-chrome-abc1234/..'])
    assert.ok(!b.test(n), n);
  const f = profileNameRe(FETCH_PROFILE_NAME, 'linux');
  for (const n of ['profile', 'profile-2', 'profile-12']) assert.ok(f.test(n), n);
  for (const n of ['profiles', 'profile-', 'profile-x', 'read-profiles', 'login-profiles', 'sessions', 'sysroot', 'glibc', 'browsers', 'Profile']) assert.ok(!f.test(n), n);
  // buildPatterns (the orphan-Chrome reaper) is built from the same fragments.
  const res = buildPatterns({ cache: '/c', readProfiles: '/c/r', msp: '/m', tmp: '/t' }, 'linux');
  assert.ok(res.some((re) => re.source.endsWith(`${BROWSER_PROFILE_NAME}$`)), 'reaper msp pattern uses BROWSER_PROFILE_NAME');
  assert.ok(res.some((re) => re.source.endsWith(`${FETCH_PROFILE_NAME}$`)), 'reaper cache pattern uses FETCH_PROFILE_NAME');
  // The deletion's name is one channel; the process reaper's is both. One tail for all of them.
  assert.ok(BROWSER_PROFILE_NAME.endsWith(BROWSER_PROFILE_TAIL));
  for (const c of ['chrome', 'chromium']) assert.equal(browserProfileName(c), `mcp-${c}-${BROWSER_PROFILE_TAIL}`);
  const chrome = profileNameRe(browserProfileName('chrome'), 'linux');
  const chromium = profileNameRe(browserProfileName('chromium'), 'linux');
  assert.ok(chrome.test('mcp-chrome-abc1234-2') && !chrome.test('mcp-chromium-abc1234'));
  assert.ok(chromium.test('mcp-chromium-abc1234') && !chromium.test('mcp-chrome-abc1234'));
  assert.ok(!profileNameRe(browserProfileName('chr.me'), 'linux').test('mcp-chrome-abc1234'), 'the channel is literal');
  assert.ok(b.test('mcp-chrome-abc1234') && b.test('mcp-chromium-abc1234'), 'the process reaper still matches both');
});

test('channel: only the family this install launches browser_* on is ever deleted', { skip: POSIX_ONLY }, () => {
  reset();
  let m = machine();
  let done = cleanStaleProfiles(rootsFor('chrome'));
  assert.ok(!done.reaped.includes(m.otherChannel));
  assert.ok(fs.existsSync(path.join(m.otherChannel, 'Default', 'Cookies')), 'chrome install: mcp-chromium-* kept');
  assert.ok(!fs.existsSync(m.browserStale));
  m = machine();
  done = cleanStaleProfiles(rootsFor('chromium'));
  assert.deepEqual(done.reaped, [m.otherChannel], 'chromium install: its own stale dir only');
  for (const d of [m.browserStale, m.browserCorpse]) assert.ok(fs.existsSync(path.join(d, 'Default', 'Cookies')), `chromium install: ${d} kept`);
  // The real roots name the channel the way upstreamProfileDir does.
  assert.ok(['chrome', 'chromium'].includes(profileCleanupRoots().channel));
  reset();
});

// ── the threshold ────────────────────────────────────────────────────────────

test('threshold: 14 days by default, E2E_PROOF_MCP_PROFILE_STALE_DAYS overrides, nonsense falls back', () => {
  reset();
  assert.equal(DEFAULT_PROFILE_STALE_DAYS, 14);
  assert.equal(profileStaleMs(), 14 * DAY);
  process.env.E2E_PROOF_MCP_PROFILE_STALE_DAYS = '1';
  assert.equal(profileStaleMs(), DAY);
  for (const bad of ['0', '-3', 'abc', '']) {
    process.env.E2E_PROOF_MCP_PROFILE_STALE_DAYS = bad;
    assert.equal(profileStaleMs(), 14 * DAY, `"${bad}" must never mean "now"`);
  }
  delete process.env.E2E_PROOF_MCP_PROFILE_STALE_DAYS;
  process.env.PLAYWRIGHT_MCP_PROFILE_STALE_DAYS = '30';
  assert.equal(profileStaleMs(), 30 * DAY, 'the old name is honoured');
  reset();
});

// ── the plan ─────────────────────────────────────────────────────────────────

test('plan: selects the stale, unheld pool profiles only, and writes nothing', { skip: POSIX_ONLY }, () => {
  reset();
  const m = machine();
  const roots = rootsFor();
  assert.deepEqual(roots.fetch, [m.nu, m.old]);
  assert.equal(roots.browser, m.msp);
  const before = snapshot(m.top);
  const plan = planProfileCleanup(roots);
  assert.deepEqual(plan.reap.map((c) => c.dir).sort(), [m.browserStale, m.browserCorpse].sort(), 'a dead pid\'s lock does not protect');
  assert.deepEqual(plan.prune.map((c) => c.dir).sort(), [m.fetchStale, m.oldFetchStale].sort());
  for (const c of plan.prune) assert.deepEqual([...c.clears].sort(), [...CLEARED].sort());
  const why = Object.fromEntries(plan.skipped.map((s) => [s.dir, s.why]));
  assert.equal(why[m.browserLive], 'a live Chrome holds it');
  assert.equal(why[m.fetchLive], 'a live Chrome holds it');
  assert.match(why[m.browserRecent], /^used 1\.0 days ago$/);
  assert.match(why[m.fetchRecent], /^used 1\.0 days ago$/);
  assert.equal(why[m.browserLink], 'not a real directory');
  assert.match(why[m.fetchProtected], /^overlaps protected /);
  // Nothing else was even judged.
  const judged = new Set([...plan.reap, ...plan.prune, ...plan.skipped].map((c) => c.dir));
  for (const d of judged) assert.ok([m.msp, m.nu, m.old].includes(path.dirname(d)), d);
  for (const n of ['chromium-1234', 'chromium_headless_shell-1234', 'ffmpeg-1010', 'mcp-chrome', 'mcp-reader-profile', 'mcp-msedge-aaaaaaa', 'mcp-chrome-beta-aaaaaaa', 'mcp-chrome-aaaaaaaa'])
    assert.ok(!judged.has(path.join(m.msp, n)), n);
  assert.ok(!judged.has(m.otherChannel), 'the other channel\'s dir is not this install\'s');
  for (const n of ['sessions', 'read-profiles', 'login-profiles', 'sysroot', 'glibc', 'browsers'])
    for (const r of [m.nu, m.old]) assert.ok(!judged.has(path.join(r, n)), n);
  assert.deepEqual(snapshot(m.top), before, 'the plan is read-only');
  reset();
});

// ── the real pass ────────────────────────────────────────────────────────────

test('clean: deletes exactly the planned browser_* dirs, prunes keeping cookies, leaves everything else', { skip: POSIX_ONLY }, () => {
  reset();
  const m = machine();
  const before = snapshot(m.top);
  const done = cleanStaleProfiles(rootsFor());
  assert.deepEqual(done.reaped.sort(), [m.browserStale, m.browserCorpse].sort());
  assert.deepEqual(done.pruned.sort(), [m.fetchStale, m.oldFetchStale].sort());
  const gone = new Set();
  for (const d of done.reaped) for (const p of before) if (p === d || p.startsWith(d + path.sep)) gone.add(p);
  for (const d of done.pruned)
    for (const rel of CLEARED) {
      const e = path.join(d, ...rel.split('/'));
      for (const p of before) if (p === e || p.startsWith(e + path.sep)) gone.add(p);
    }
  const after = snapshot(m.top);
  assert.deepEqual([...before].filter((p) => !after.has(p)).sort(), [...gone].sort(), 'only the planned paths went');
  assert.deepEqual([...after].filter((p) => !before.has(p)), [], 'nothing was created');
  for (const d of done.pruned) for (const rel of KEPT) assert.ok(fs.existsSync(path.join(d, rel)), `${d}: ${rel} kept`);
  // Held, recent, linked and protected dirs are whole; the link's target too.
  for (const d of [m.browserLive, m.fetchLive, m.browserRecent, m.fetchRecent, m.fetchProtected, m.outside])
    for (const rel of [...CLEARED, ...KEPT]) assert.ok(fs.existsSync(path.join(d, rel)), `${d}: ${rel}`);
  assert.ok(fs.lstatSync(m.browserLink).isSymbolicLink());
  reset();
});

test('clean: a held dir survives however old it is; an unheld one survives while recent', { skip: POSIX_ONLY }, () => {
  reset();
  const m = machine();
  age(m.browserLive, 100_000);
  age(m.browserRecent, 0);
  cleanStaleProfiles(rootsFor());
  assert.ok(fs.existsSync(path.join(m.browserLive, 'Default', 'Cookies')));
  assert.ok(fs.existsSync(path.join(m.browserRecent, 'Default', 'Cookies')));
  // The override makes the recent one stale; the held one is still held.
  process.env.E2E_PROOF_MCP_PROFILE_STALE_DAYS = '0.5';
  age(m.browserRecent, 1);
  const done = cleanStaleProfiles(rootsFor());
  assert.deepEqual(done.reaped, [m.browserRecent]);
  assert.ok(fs.existsSync(m.browserLive));
  reset();
});

test('clean: never throws, even when the roots cannot be resolved', () => {
  reset();
  const saved = { home: os.homedir, env: { ...process.env } };
  // What a host with HOME unset and no passwd entry does to os.homedir().
  os.homedir = () => {
    throw new Error('ENOENT: no home');
  };
  for (const k of ['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'E2E_PROOF_MCP_SESSIONS', 'PLAYWRIGHT_MCP_SESSIONS']) delete process.env[k];
  try {
    assert.throws(() => profileCleanupRoots(), /no home/, 'the seam really makes resolution fail');
    assert.deepEqual(cleanStaleProfiles(), { reaped: [], pruned: [] });
  } finally {
    os.homedir = saved.home;
    Object.assign(process.env, saved.env);
    reset();
  }
});

test('clean: the delete goes through a tombstone, leaves none, and skips a dir it cannot move', { skip: POSIX_ONLY || (process.getuid?.() === 0 && 'root ignores the read-only parent') }, () => {
  reset();
  let m = machine();
  cleanStaleProfiles(rootsFor());
  assert.deepEqual(fs.readdirSync(m.msp).filter((n) => n.includes('.tombstone-')), [], 'no tombstone left');
  m = machine();
  fs.chmodSync(m.msp, 0o555); // rename needs write on the parent
  try {
    assert.deepEqual(cleanStaleProfiles(rootsFor()).reaped, []);
  } finally {
    fs.chmodSync(m.msp, 0o755);
  }
  assert.ok(fs.existsSync(path.join(m.browserStale, 'Default', 'Cookies')), 'a dir that could not be moved is whole');
  reset();
});

test('pin: a PROFILE_DIR pin is never pruned or deleted, whatever its name', { skip: POSIX_ONLY }, () => {
  reset();
  const m = machine();
  process.env.E2E_PROOF_MCP_PROFILE_DIR = m.fetchStale;
  let plan = planProfileCleanup(rootsFor());
  assert.ok(!plan.prune.some((c) => c.dir === m.fetchStale));
  assert.deepEqual(pruneFetchProfile(m.fetchStale), []);
  process.env.E2E_PROOF_MCP_PROFILE_DIR = m.browserStale;
  plan = planProfileCleanup(rootsFor());
  assert.ok(!plan.reap.some((c) => c.dir === m.browserStale));
  cleanStaleProfiles(rootsFor());
  assert.ok(fs.existsSync(path.join(m.browserStale, 'Default', 'Cache')));
  reset();
});

// ── the prune at an idle close ───────────────────────────────────────────────

test('idle-close prune: a pool slot only, not held, never through a Default link', { skip: POSIX_ONLY }, () => {
  reset();
  const m = machine();
  // Recent is fine here: an idle close prunes the profile it just closed.
  assert.deepEqual(pruneFetchProfile(m.fetchRecent).sort(), [...CLEARED].sort());
  for (const rel of KEPT) assert.ok(fs.existsSync(path.join(m.fetchRecent, rel)), rel);
  assert.deepEqual(pruneFetchProfile(m.fetchLive), [], 'held');
  assert.deepEqual(pruneFetchProfile(m.browserStale), [], 'a browser_* dir is never pruned');
  const temp = profile(path.join(m.top, 'tmp', 'pwmcp-fetch-123'));
  assert.deepEqual(pruneFetchProfile(temp), [], 'the temp fallback is not a pool slot');
  const linked = path.join(m.nu, 'profile-6');
  fs.mkdirSync(linked);
  fs.symlinkSync(path.join(m.outside, 'Default'), path.join(linked, 'Default'));
  pruneFetchProfile(linked);
  assert.ok(fs.existsSync(path.join(m.outside, 'Default', 'Cache')), 'a Default link is not followed');
  assert.ok(fs.existsSync(path.join(m.outside, 'Default', 'History')));
  reset();
});

test('cache cap: web_fetch launches with --disk-cache-size, on top of every stealth arg', async () => {
  reset();
  machine();
  const real = chromium.launchPersistentContext;
  let seen;
  chromium.launchPersistentContext = async (_dir, opts) => {
    seen = opts;
    throw new Error('stubbed launch');
  };
  try {
    await assert.rejects(browser.getStealthContext(), /stubbed launch/);
  } finally {
    chromium.launchPersistentContext = real;
  }
  assert.ok(seen.args.includes(`--disk-cache-size=${FETCH_DISK_CACHE_BYTES}`));
  for (const a of STEALTH_ARGS) assert.ok(seen.args.includes(a), a);
  assert.equal(FETCH_DISK_CACHE_BYTES, 64 * 1024 * 1024);
  reset();
});

// ── real Chrome ──────────────────────────────────────────────────────────────

test('real Chrome: held while up, not stale after, and its idle close prunes keeping cookies', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async () => {
  reset();
  const m = machine();
  age(m.fetchStale, 30);
  process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS = '1';
  try {
    const ctx = await browser.getStealthContext(); // slot 1 is m.fetchStale
    await ctx.addCookies([{ name: 'keep', value: '1', domain: 'example.test', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 }]);
    const held = planProfileCleanup(rootsFor());
    assert.equal(held.skipped.find((s) => s.dir === m.fetchStale)?.why, 'a live Chrome holds it');
    await lifetime.sweepIdle(Date.now() + 60_000);
    assert.ok(!fs.existsSync(path.join(m.fetchStale, 'Default', 'Cache')), 'Cache cleared at the idle close');
    assert.ok(!fs.existsSync(path.join(m.fetchStale, 'Default', 'History')), 'History cleared');
    assert.ok(
      fs.existsSync(path.join(m.fetchStale, 'Default', 'Cookies')) || fs.existsSync(path.join(m.fetchStale, 'Default', 'Network', 'Cookies')),
      'cookie jar kept',
    );
    const afterUse = planProfileCleanup(rootsFor());
    assert.match(afterUse.skipped.find((s) => s.dir === m.fetchStale)?.why ?? '', /^used 0\.0 days ago$/, 'a launch refreshes the idle signal');
  } finally {
    delete process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS;
    await browser.closeBrowser();
    reset();
  }
});
