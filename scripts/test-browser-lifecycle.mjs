#!/usr/bin/env node
// T1 acceptance — shared stealth-context lifecycle (src/browser.ts) and the
// never-throw contract of fetchUrl when the browser will not start.
//
// Regression cover for the memoized-failure incident: a failed launch used to be
// cached as a rejected promise, so every later web_fetch replayed one
// byte-identical error until the MCP server was restarted.
//
// Browser-free by default, like the rest of the gate — the two tests that need a
// real chrome run only with PLAYWRIGHT_MCP_TEST_BROWSER=1.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { getStealthContext, closeBrowser, isStaleLock } from '../dist/browser.js';
import { fetchUrl } from '../dist/tools/web-fetch.js';
import { upstreamConfig, upstreamLaunch } from '../dist/upstream.js';
import {
  detectUsableGpu,
  GPU_ARGS,
  NO_FORCED_EXTENSIONS_ARG,
  setGpuProbe,
  STEALTH_ARGS,
  STEALTH_INIT,
  STEALTH_LAUNCH,
  STEALTH_UA,
  stealthArgs,
} from '../dist/stealth.js';
import { symlinkSkipReason } from './fixtures/platform.mjs';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
/**
 * isStaleLock parses a SingletonLock symlink; the parser is platform-neutral,
 * so these run wherever a symlink can be made and skip, with the reason, where
 * it cannot (Windows without Developer Mode or elevation).
 */
const NO_SYMLINKS = symlinkSkipReason();
/** Every dir tmp() makes, removed by its recorded path once the file's tests are done. */
const made = [];
const tmp = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pwmcp-${name}-`));
  made.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

// The browser_* browser must wear the same disguise as web_fetch. Without it a
// session captured by attach mode replayed as `HeadlessChrome` with
// navigator.webdriver=true, and dash.cloudflare.com re-challenged it at once
// (2026-09-14). Checked both bound and unbound, since both launch the same browser.
test('upstreamConfig: browser_* launches with the shared stealth disguise, bound or not', () => {
  const prev = process.env.XDG_CACHE_HOME;
  const cacheDir = tmp('cache');
  process.env.XDG_CACHE_HOME = cacheDir;
  try {
    for (const storageState of [undefined, '/nonexistent/session.json']) {
      const { launchOptions, contextOptions } = upstreamLaunch(storageState);
      for (const arg of STEALTH_ARGS) assert.ok(launchOptions.args?.includes(arg), `launch arg ${arg}`);
      assert.equal(contextOptions.userAgent, STEALTH_UA, 'real-Chrome UA, not HeadlessChrome');
      assert.equal(contextOptions.storageState, storageState, 'a bound session seeds the context; unbound has none');
    }
    // The init script is the one piece upstream still applies itself, to the
    // context our getter hands it (DEF-Q-17: the launch is ours now).
    const b = upstreamConfig().browser;
    assert.equal(b.initScript?.length, 1, 'one init script');
    assert.equal(fs.readFileSync(b.initScript[0], 'utf8'), STEALTH_INIT, 'init script file holds STEALTH_INIT');
  } finally {
    if (prev === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

// GPU-backed WebGL is OPT-IN (2026-12-02, the user's "Resume as opt-in"). The
// default launch must stay today's SwiftShader one, byte for byte. The GPU flags
// are added only on E2E_PROOF_MCP_GPU=1 AND a confirmed GPU, because MEASURED
// 2026-12-01 the flags on a host with /dev/dri hidden gave no WebGL at all, with
// no fallback. Checked where launches read their args (browser_*'s
// upstreamLaunch, and STEALTH_LAUNCH spread by web_fetch, session_* and movie_*),
// not only stealthArgs(). The host is a fake /dev/dri and /sys/class/drm built
// in a temp dir and handed in through setGpuProbe: no real GPU is ever read.
// Browser-free, so these run on every `npm test`. Order matters: the
// no-GPU notice is said once per process, and only case (b) may fire it.
const GPU_VARS = ['E2E_PROOF_MCP_GPU', 'PLAYWRIGHT_MCP_GPU'];
const NO_GPU_LINE = /E2E_PROOF_MCP_GPU=1, but no usable GPU was found/;

/** A fake host whose one render node, renderD128, is driven by `driver`. */
function fakeGpuHost(driver) {
  const root = tmp('gpu');
  fs.mkdirSync(path.join(root, 'dri'));
  fs.writeFileSync(path.join(root, 'dri', 'renderD128'), '', { mode: 0o600 });
  fs.mkdirSync(path.join(root, 'drivers', driver), { recursive: true });
  fs.mkdirSync(path.join(root, 'drm', 'renderD128', 'device'), { recursive: true });
  fs.symlinkSync(path.join(root, 'drivers', driver), path.join(root, 'drm', 'renderD128', 'device', 'driver'));
  const probe = { platform: 'linux', legacy: false, driDir: path.join(root, 'dri'), drmClassDir: path.join(root, 'drm') };
  return { root, probe };
}
const NO_GPU_PROBE = { platform: 'linux', legacy: false, driDir: '/nonexistent/dri', drmClassDir: '/nonexistent/drm' };

/**
 * Run `fn` with the GPU variable `name` (by default the new one) set to `value`
 * and the other unset (undefined: both unset, since env() falls back to the old
 * one), and the host probe set to `probe`; restore all after. Returns how many
 * no-GPU notices were said.
 */
function withGpu(value, probe, fn, name = 'E2E_PROOF_MCP_GPU') {
  const saved = Object.fromEntries(GPU_VARS.map((k) => [k, process.env[k]]));
  for (const k of GPU_VARS) delete process.env[k];
  if (value !== undefined) process.env[name] = value;
  setGpuProbe(probe);
  const said = [];
  const error = console.error;
  console.error = (...args) => said.push(args.join(' '));
  try {
    fn();
  } finally {
    console.error = error;
    setGpuProbe();
    for (const k of GPU_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  return said.filter((l) => NO_GPU_LINE.test(l)).length;
}

/** The args each launch site would launch with right now. */
// browser_* alone leads with NO_FORCED_EXTENSIONS_ARG (it keeps extensions on); the rest is the shared set.
const upstreamArgs = () => {
  const [first, ...rest] = upstreamLaunch().launchOptions.args;
  assert.equal(first, NO_FORCED_EXTENSIONS_ARG, 'browser_* blocks policy-forced extension installs');
  return rest;
};
const launchArgs = () => ({
  'upstreamLaunch (browser_*)': upstreamArgs(),
  'STEALTH_LAUNCH spread (web_fetch, session_*, movie_*)': { ...STEALTH_LAUNCH }.args,
  'stealthArgs()': stealthArgs(),
});

test('GPU opt-in (a): unset or not exactly 1, every launch gets STEALTH_ARGS exactly, even with a GPU present', { skip: NO_SYMLINKS }, () => {
  const host = fakeGpuHost('i915');
  try {
    for (const value of [undefined, '0', '', 'true']) {
      let sites;
      const lines = withGpu(value, host.probe, () => {
        sites = launchArgs();
      });
      for (const [site, args] of Object.entries(sites)) {
        assert.deepEqual(args, STEALTH_ARGS, `${site}, E2E_PROOF_MCP_GPU=${value}: byte-identical to STEALTH_ARGS`);
        for (const flag of GPU_ARGS) assert.ok(!args.includes(flag), `${site}, E2E_PROOF_MCP_GPU=${value}: no ${flag}`);
      }
      assert.equal(lines, 0, `E2E_PROOF_MCP_GPU=${value}: nothing said on stderr`);
    }
  } finally {
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

test('GPU opt-in (b): =1 with no usable GPU keeps the default args and says why on stderr, once per process', () => {
  let reads = [];
  const lines = withGpu('1', NO_GPU_PROBE, () => {
    // Every launch reads its args again, and the sandbox fallback reads them twice.
    reads = [...Object.values(launchArgs()), ...Object.values(launchArgs()), stealthArgs()];
  });
  assert.equal(reads.length, 7);
  for (const args of reads) {
    assert.deepEqual(args, STEALTH_ARGS, 'no GPU flags without a confirmed GPU: they would give no WebGL at all');
  }
  assert.equal(lines, 1, 'one stderr line explains it, however many launches read the args');
  assert.equal(
    withGpu('1', NO_GPU_PROBE, () => launchArgs()),
    0,
    'and not again later in the same process',
  );
});

test('GPU opt-in (c): =1 with a confirmed GPU appends GPU_ARGS at every launch', { skip: NO_SYMLINKS }, () => {
  const host = fakeGpuHost('i915');
  try {
    let sites;
    const lines = withGpu('1', host.probe, () => {
      sites = launchArgs();
    });
    for (const [site, args] of Object.entries(sites)) {
      assert.deepEqual(args, [...STEALTH_ARGS, ...GPU_ARGS], `${site}: STEALTH_ARGS then GPU_ARGS`);
    }
    assert.equal(lines, 0, 'a granted GPU says nothing');
    assert.deepEqual(GPU_ARGS, ['--enable-gpu', '--use-angle=gl']);
  } finally {
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

// The old name still opts in (src/env.ts: an unset new name falls back to it),
// and a SET new name wins even when empty. Raised as O2 by engineering-security
// in the i1-webgl-gpu review (2026-12-02): nothing pinned either.
test('GPU opt-in (d): the legacy PLAYWRIGHT_MCP_GPU=1 opts in as =1 does, unless E2E_PROOF_MCP_GPU is set', { skip: NO_SYMLINKS }, () => {
  const host = fakeGpuHost('i915');
  try {
    let sites;
    const lines = withGpu('1', host.probe, () => {
      assert.equal(process.env.E2E_PROOF_MCP_GPU, undefined, 'the new name is unset');
      sites = launchArgs();
    }, 'PLAYWRIGHT_MCP_GPU');
    for (const [site, args] of Object.entries(sites)) {
      assert.deepEqual(args, [...STEALTH_ARGS, ...GPU_ARGS], `${site}, PLAYWRIGHT_MCP_GPU=1: STEALTH_ARGS then GPU_ARGS`);
    }
    assert.equal(lines, 0, 'a granted GPU says nothing');
    withGpu('1', host.probe, () => {
      process.env.E2E_PROOF_MCP_GPU = '';
      sites = launchArgs();
    }, 'PLAYWRIGHT_MCP_GPU');
    for (const [site, args] of Object.entries(sites)) {
      assert.deepEqual(args, STEALTH_ARGS, `${site}, E2E_PROOF_MCP_GPU= with PLAYWRIGHT_MCP_GPU=1: the set new name wins`);
    }
  } finally {
    fs.rmSync(host.root, { recursive: true, force: true });
  }
});

test('detectUsableGpu: yes only for a Linux render node with a 3D driver, outside the legacy userland', { skip: NO_SYMLINKS }, () => {
  const gpu = fakeGpuHost('i915');
  const virtual = fakeGpuHost('vkms');
  try {
    assert.equal(detectUsableGpu(gpu.probe), true, 'i915 render node');
    assert.equal(detectUsableGpu(virtual.probe), false, 'vkms has no 3D engine');
    assert.equal(detectUsableGpu({ ...gpu.probe, platform: 'darwin' }), false, 'not Linux');
    assert.equal(detectUsableGpu({ ...gpu.probe, legacy: true }), false, 'legacy-glibc userland');
    assert.equal(detectUsableGpu(NO_GPU_PROBE), false, 'no /dev/dri at all');
    fs.rmSync(path.join(gpu.root, 'drm'), { recursive: true });
    assert.equal(detectUsableGpu(gpu.probe), false, 'a node whose driver cannot be read counts as no');
  } finally {
    fs.rmSync(gpu.root, { recursive: true, force: true });
    fs.rmSync(virtual.root, { recursive: true, force: true });
  }
});

/**
 * Point profileDir() at a path that cannot be created, so launch fails fast.
 *
 * `depth` pads the path with long directory segments so the launch failure is
 * longer than briefly()'s 400-char cap. Without that padding the raw message is
 * ~130 chars and the truncation assertion below passes whether or not anything
 * truncates — green while observing nothing.
 */
function breakProfile(depth = 0) {
  let dir = tmp('broken');
  for (let i = 0; i < depth; i++) dir = path.join(dir, `${'p'.repeat(200)}${i}`);
  if (depth) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'not-a-dir');
  fs.writeFileSync(file, '');
  process.env.XDG_CACHE_HOME = file;
  return file;
}

// ── stale-lock detection (pure fs, no browser) ───────────────────────────────

test('isStaleLock: no lock at all is not stale', () => {
  assert.equal(isStaleLock(tmp('nolock')), false);
});

test('isStaleLock: a lock owned by a live process is NOT stale', { skip: NO_SYMLINKS }, () => {
  const dir = tmp('live');
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(dir, 'SingletonLock'));
  assert.equal(isStaleLock(dir), false);
});

test('isStaleLock: a lock owned by a dead process IS stale', { skip: NO_SYMLINKS }, () => {
  const dir = tmp('dead');
  // 0x7ffffffe — above any real pid_max, so it can never be live.
  fs.symlinkSync(`${os.hostname()}-2147483646`, path.join(dir, 'SingletonLock'));
  assert.equal(isStaleLock(dir), true);
});

test('isStaleLock: a lock written on another host IS stale', { skip: NO_SYMLINKS }, () => {
  const dir = tmp('foreign');
  fs.symlinkSync(`someotherbox-${process.pid}`, path.join(dir, 'SingletonLock'));
  assert.equal(isStaleLock(dir), true);
});

// ── the memo must never hold a failure ───────────────────────────────────────

test('a failed launch is not memoized — the next call tries again', async () => {
  const first = breakProfile();
  await assert.rejects(getStealthContext(), (err) => err.message.includes(first));

  // Move the profile somewhere else and fail differently. A memoized rejection
  // would replay the FIRST path; a real second attempt names the second.
  const second = breakProfile();
  assert.notEqual(first, second);
  await assert.rejects(getStealthContext(), (err) => err.message.includes(second));
});

test('fetchUrl never throws when the browser cannot start', async () => {
  breakProfile(3); // a launch failure long enough for the truncation to matter
  const result = await fetchUrl({ url: 'https://never-reached.test/article' });
  assert.equal(result.fetchStatus, 'blocked');
  // The server's own sentence — this half does not move, so the pin stays.
  assert.match(result.error ?? '', /^browser unavailable: /);
  assert.equal(result.text, '');

  // The caught launch failure is the CAPTURED half: it echoes back whatever the
  // browser said, so it rides in `errorDetail` (quarantined by frameFetchResult)
  // and not in the server-authored `error`. Assert against the field that
  // actually carries it — against `error` this checks nothing at all.
  assert.ok(result.errorDetail, 'the launch failure is carried as errorDetail');
  assert.ok(result.errorDetail.length < 500, 'the browser log tail is truncated');
});

// ── real-chrome recovery (opt-in) ────────────────────────────────────────────

const STALE_RECOVERY_SKIP = !BROWSER_TESTS
  ? 'opt-in: needs a real chrome (PLAYWRIGHT_MCP_TEST_BROWSER=1)'
  : process.platform === 'win32'
    ? 'win32: chrome never reads SingletonLock there, so a planted one cannot observe the recovery'
    : NO_SYMLINKS;

test('a stale profile lock is cleared, not fatal', { skip: STALE_RECOVERY_SKIP }, async () => {
  const cache = tmp('lockrecover');
  process.env.XDG_CACHE_HOME = cache;
  const profile = path.join(cache, 'e2e-proof-mcp', 'profile');
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync(`${os.hostname()}-2147483646`, path.join(profile, 'SingletonLock'));

  const ctx = await getStealthContext();
  assert.ok(ctx, 'launched despite the corpse lock');
  await closeBrowser();
});

test('a closed context is dropped, not handed out again', { skip: !BROWSER_TESTS }, async () => {
  process.env.XDG_CACHE_HOME = tmp('reopen');
  const first = await getStealthContext();
  await first.close(); // simulate a crashed / externally killed browser

  const second = await getStealthContext();
  assert.notEqual(second, first, 'a dead context must not be reused');
  const page = await second.newPage(); // would throw if the corpse came back
  await page.close();
  await closeBrowser();
});

// ── a close that never settles is bounded (O11 item 2) ──────────────────────
// closeBrowser awaited the pending launch and ctx.close() with no bound, and every later
// launch awaits that close (`closing`): one that never settled held every web_fetch after it.
// Now the close gets CLOSE_GRACE_MS; past it the Chrome this process launched on the profile is
// killed and confirmed gone before the profile is let go.

const { chromium } = await import('playwright');
const { CLOSE_GRACE_MS, procTable } = await import('../dist/lifetime.js');
/** The bound, the kill's own grace and its confirmation, with room for a loaded machine. A hang never returns. */
const CLOSE_RETURNS_MS = 30_000;
const within = (p, ms) => {
  let timer;
  return Promise.race([p.then(() => 'returned'), new Promise((r) => (timer = setTimeout(() => r('hung'), ms)))]).finally(() => clearTimeout(timer));
};
async function waitFor(cond, ms, what) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((r) => setTimeout(r, 50));
  }
}
/** Every process (root and helpers) running Chrome on `dir`, from the process table. */
const chromeOn = (dir) =>
  [...procTable().values()].filter((p) => (p.argv ?? [p.command ?? '']).join(' ').includes(`--user-data-dir=${dir}`)).map((p) => p.pid);
/** Alive and not a zombie: a zombie holds no lock and no profile file. */
function alive(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    if (process.platform === 'linux') return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}
const killAll = (pids) => {
  for (const pid of pids)
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
};

test('a launch that never settles: closeBrowser returns within its bound and the next launch is not held behind it', async () => {
  process.env.XDG_CACHE_HOME = tmp('hunglaunch');
  const real = chromium.launchPersistentContext;
  let calls = 0;
  chromium.launchPersistentContext = () => {
    calls += 1;
    return new Promise(() => {});
  };
  try {
    void getStealthContext().catch(() => {});
    await waitFor(() => calls === 1, 10_000, 'the launch reached Chrome');
    const t = Date.now();
    assert.equal(await within(closeBrowser(), CLOSE_RETURNS_MS), 'returned', 'closeBrowser returned');
    assert.ok(Date.now() - t >= CLOSE_GRACE_MS - 100, 'it gave the close its grace first');
    void getStealthContext().catch(() => {});
    await waitFor(() => calls === 2, 10_000, 'the next launch went ahead');
  } finally {
    chromium.launchPersistentContext = real;
    await within(closeBrowser(), CLOSE_RETURNS_MS);
  }
});

test('a context whose close never settles: closeBrowser returns, its Chrome is dead first, and the next fetch launches', { skip: !BROWSER_TESTS }, async () => {
  const cache = tmp('hungclose');
  process.env.XDG_CACHE_HOME = cache;
  const dir = path.join(cache, 'e2e-proof-mcp', 'profile');
  const ctx = await getStealthContext();
  const pids = chromeOn(dir);
  try {
    assert.ok(pids.length > 0, 'its Chrome is up');
    ctx.close = () => new Promise(() => {});
    assert.equal(await within(closeBrowser(), CLOSE_RETURNS_MS), 'returned', 'closeBrowser returned');
    assert.deepEqual(pids.filter(alive), [], 'every process of it was gone before closeBrowser returned');
    const next = await getStealthContext();
    assert.notEqual(next, ctx);
    const page = await next.newPage();
    await page.close();
    await closeBrowser();
  } finally {
    killAll(pids);
  }
});

test('a launch whose Chrome is up but which never settles: closeBrowser kills that Chrome, and the next launch takes the profile', { skip: !BROWSER_TESTS }, async () => {
  const cache = tmp('hungup');
  process.env.XDG_CACHE_HOME = cache;
  const dir = path.join(cache, 'e2e-proof-mcp', 'profile');
  const real = chromium.launchPersistentContext;
  let started;
  chromium.launchPersistentContext = async function (...args) {
    started = await real.apply(this, args);
    return new Promise(() => {});
  };
  let pids = [];
  try {
    void getStealthContext().catch(() => {});
    await waitFor(() => started !== undefined, 60_000, 'its Chrome started');
    chromium.launchPersistentContext = real;
    pids = chromeOn(dir);
    assert.ok(pids.length > 0, 'its Chrome is up');
    assert.equal(await within(closeBrowser(), CLOSE_RETURNS_MS), 'returned', 'closeBrowser returned');
    assert.deepEqual(pids.filter(alive), [], 'every process of it was gone before closeBrowser returned');
    const next = await getStealthContext();
    assert.ok(chromeOn(dir).length > 0, 'the next launch is on the same profile: its lock was free');
    const page = await next.newPage();
    await page.close();
    await closeBrowser();
  } finally {
    chromium.launchPersistentContext = real;
    killAll(pids);
  }
});

// ── an unconfirmed close keeps the temp fallback profile (O12 item 1, F1) ──
// closeBrowser dropped this pid's temp fallback profile after every keepTemp=false close, even one
// whose Chrome could not be confirmed dead: that Chrome may still hold the profile. The process
// table is made unreadable (/proc only) for the close, so killBrowsersOn cannot confirm anything.

/** Make the Linux process table unreadable while `fn` runs: no snapshot, so no kill is confirmed. */
async function withoutProcTable(fn) {
  const real = fs.readdirSync;
  fs.readdirSync = function (p, ...rest) {
    if (p === '/proc') throw Object.assign(new Error('EIO: /proc unreadable (test)'), { code: 'EIO' });
    return real.call(this, p, ...rest);
  };
  try {
    return await fn();
  } finally {
    fs.readdirSync = real;
  }
}
const tempFetchProfile = () => path.join(os.tmpdir(), `pwmcp-fetch-${process.pid}`);
/** A hung launch that reached Chrome's profile (launchDir is set), as in the O11 test above. */
async function hungLaunch() {
  const real = chromium.launchPersistentContext;
  let calls = 0;
  chromium.launchPersistentContext = () => {
    calls += 1;
    return new Promise(() => {});
  };
  void getStealthContext().catch(() => {});
  await waitFor(() => calls === 1, 10_000, 'the launch reached Chrome');
  return () => (chromium.launchPersistentContext = real);
}

test('F1: a shutdown close that cannot confirm its Chrome dead keeps the temp fallback profile; a confirmed one removes it', { skip: process.platform !== 'linux' && 'the /proc table is Linux only' }, async () => {
  process.env.XDG_CACHE_HOME = tmp('f1');
  const temp = tempFetchProfile();
  let restore;
  try {
    fs.mkdirSync(temp, { recursive: true });
    fs.writeFileSync(path.join(temp, 'marker'), 'held');
    restore = await hungLaunch();
    assert.equal(await within(withoutProcTable(() => closeBrowser()), CLOSE_RETURNS_MS), 'returned', 'closeBrowser returned');
    restore();
    assert.ok(fs.existsSync(path.join(temp, 'marker')), 'the temp profile a live Chrome may hold was left in place');

    restore = await hungLaunch();
    assert.equal(await within(closeBrowser(), CLOSE_RETURNS_MS), 'returned', 'closeBrowser returned');
    restore();
    assert.equal(fs.existsSync(temp), false, 'a confirmed close still removes the temp profile');
  } finally {
    restore?.();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('F1: a confirmed close never removes a temp fallback profile a live Chrome holds (its SingletonLock names a live pid)', { skip: NO_SYMLINKS }, async () => {
  process.env.XDG_CACHE_HOME = tmp('f1lock');
  const temp = tempFetchProfile();
  try {
    fs.mkdirSync(temp, { recursive: true });
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(temp, 'SingletonLock'));
    await closeBrowser();
    assert.ok(fs.lstatSync(path.join(temp, 'SingletonLock')).isSymbolicLink(), 'the held temp profile is still there');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// ── a retained unconfirmed entry never steals the current context (O12 item 2a, N8) ──
// After an unconfirmed close the entry stays registered, so the shutdown kill still finds its
// Chrome. Its close used to be closeBrowser itself, so every later idle sweep closed whatever
// context was CURRENT. Now it re-checks its own pid and is released once that Chrome is gone.

test('N8: a retained unconfirmed entry never closes the current context; it stays tracked until its Chrome is confirmed gone, then is released', { skip: (!BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1') || (process.platform !== 'linux' && 'the /proc table is Linux only') }, async () => {
  const { sweepIdle, trackedBrowsers, idleMs } = await import('../dist/lifetime.js');
  const cache = tmp('n8');
  process.env.XDG_CACHE_HOME = cache;
  const dir1 = path.join(cache, 'e2e-proof-mcp', 'profile');
  const ctx1 = await getStealthContext();
  const pids1 = chromeOn(dir1);
  const isTracked = (id) => trackedBrowsers().some((b) => b.id === id);
  try {
    const e1 = trackedBrowsers().find((b) => b.kind === 'web_fetch' && b.userDataDir === dir1);
    assert.ok(e1?.pid && pids1.length > 0, 'the first context is up and tracked with its pid');
    ctx1.close = () => new Promise(() => {});
    // Its idle close cannot confirm the Chrome dead: kept registered.
    await within(withoutProcTable(() => sweepIdle(Date.now() + idleMs() * 10)), CLOSE_RETURNS_MS);
    assert.ok(isTracked(e1.id), 'the unconfirmed entry stays registered for the shutdown kill');
    assert.ok(pids1.some(alive), 'its Chrome is still alive');

    const ctx2 = await getStealthContext();
    assert.notEqual(ctx2, ctx1);
    let ctx2Closed = false;
    ctx2.once('close', () => (ctx2Closed = true));
    const e2 = trackedBrowsers().find((b) => b.kind === 'web_fetch' && b.id !== e1.id);
    assert.ok(e2, 'the current context is tracked');
    // A sweep at which the retained entry is due and the current one is not.
    const now = Date.parse(e2.lastUsedAt) + idleMs() - 1;
    assert.ok(now - Date.parse(e1.lastUsedAt) >= idleMs(), 'the retained entry is due');
    await within(withoutProcTable(() => sweepIdle(now)), CLOSE_RETURNS_MS);
    assert.equal(ctx2Closed, false, 'the retained entry did not close the current context');
    assert.ok(isTracked(e1.id), 'still registered: its Chrome is not confirmed gone');

    await within(sweepIdle(now), CLOSE_RETURNS_MS);
    assert.deepEqual(pids1.filter(alive), [], 'its Chrome is gone');
    assert.equal(isTracked(e1.id), false, 'released once its Chrome is confirmed gone: it no longer counts toward the cap');
    assert.equal(ctx2Closed, false, 'the current context is still up');
    assert.ok(isTracked(e2.id));
  } finally {
    killAll(pids1);
    await within(closeBrowser(), CLOSE_RETURNS_MS);
  }
});

// ── a pid-less unconfirmed entry never takes the next launch's Chrome (O12 L1) ──
// An entry marked unconfirmed before pid discovery found its Chrome could later be matched by
// discovery to the NEXT launch's Chrome on the same profile, and its close would then kill the
// current context. Run in a child: it needs startLifetime's discovery tick.

function runPidlessChild(mode) {
  const r = spawnSync(process.execPath, [new URL('./fixtures/unconfirmed-pidless-child.mjs', import.meta.url).pathname, mode], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, XDG_CACHE_HOME: tmp(`l1${mode}`), E2E_PROOF_MCP_BROWSER_REGISTRY: path.join(tmp(`l1reg${mode}`), 'browsers') },
  });
  assert.equal(r.status, 0, `child: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('L1: a pid-less unconfirmed entry never claims the next launch\'s Chrome on its profile; the current context stays open', { skip: (!BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1') || (process.platform !== 'linux' && 'the /proc table is Linux only') }, () => {
  const out = runPidlessChild('steal');
  assert.equal(out.e1HadNoPid && out.chrome1Up && out.e1Kept, true, `setup: an unconfirmed entry with no pid, kept (${JSON.stringify(out)})`);
  assert.equal(out.chrome1Gone && out.ctx2SameProfile, true, `setup: the next launch is on the same profile (${JSON.stringify(out)})`);
  assert.equal(out.e1TookCurrentChrome, false, `the retained entry never took the current Chrome's pid (${JSON.stringify(out)})`);
  assert.equal(out.ctx2Closed, false, 'the current context was not closed');
  assert.equal(out.chrome2Alive, true, 'its Chrome is still up');
  assert.notEqual(out.e2Pid, null, 'the current entry has its own Chrome\'s pid');
});

test('L1: the shutdown kill still reaches the Chrome of a pid-less unconfirmed entry', { skip: (!BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1') || (process.platform !== 'linux' && 'the /proc table is Linux only') }, () => {
  const out = runPidlessChild('shutdown');
  assert.equal(out.e1HadNoPid && out.chrome1Up && out.e1Kept, true, `setup: an unconfirmed entry with no pid, kept (${JSON.stringify(out)})`);
  assert.equal(out.chrome1GoneAfterShutdown, true, 'closeAllBrowsers killed its Chrome');
});

// An entry marked unconfirmed while the tick's discovery waits on its snapshot was still in that
// tick's list, so the same tick could give it a pid (off Linux, a later launch's Chrome) (O12 L-R1).
// No browser: stand-in Chrome roots, matched by discovery as its own children.
test('L-R1: an entry marked unconfirmed while discovery awaits its snapshot is never given a pid by that tick', { skip: process.platform !== 'linux' && 'the /proc table is Linux only' }, () => {
  const r = spawnSync(process.execPath, [new URL('./fixtures/unconfirmed-midsnapshot-child.mjs', import.meta.url).pathname], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, XDG_CACHE_HOME: tmp('lr1'), E2E_PROOF_MCP_BROWSER_REGISTRY: path.join(tmp('lr1reg'), 'browsers') },
  });
  assert.equal(r.status, 0, `child: ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(out.noPidsAtTrack && out.standinsUp && out.fired, true, `setup: two pid-less entries, their stand-ins up, the mark made mid-snapshot (${JSON.stringify(out)})`);
  assert.equal(out.e2Pid, out.s2Pid, `control: that tick gave the unmarked entry its stand-in's pid (${JSON.stringify(out)})`);
  assert.equal(out.e1Pid, null, `the entry marked mid-snapshot got no pid (${JSON.stringify(out)})`);
});

// eBay/Akamai, 2026-11-23: a session earned in headed Chrome was replayed by a
// context whose Accept-Language, header order, time zone and plugin list each
// differed from that same browser's own. The disguise must change none of them.
test('stealth context: wire headers, zone and plugins match the browser\'s own', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async () => {
  const { chromium } = await import('playwright');
  const { STEALTH_LAUNCH, stealthContextOptions } = await import('../dist/stealth.js');
  const seen = {};
  const server = http.createServer((req, res) => {
    seen[new URL(req.url, 'http://x').searchParams.get('l')] = req.rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase());
    res.setHeader('content-type', 'text/html');
    res.end('<title>t</title>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, ...STEALTH_LAUNCH });
  try {
    const probe = async (label, opts, init) => {
      const ctx = await browser.newContext(opts);
      if (init) await ctx.addInitScript(init);
      const page = await ctx.newPage();
      const resp = await page.goto(`http://127.0.0.1:${server.address().port}/?l=${label}`);
      const js = await page.evaluate(() => ({
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        languages: navigator.languages,
        plugins: Object.prototype.toString.call(navigator.plugins),
      }));
      const lang = (await resp.request().allHeaders())['accept-language'];
      await ctx.close();
      return { ...js, lang, order: seen[label] };
    };
    const own = await probe('own', {});
    const disguised = await probe('stealth', stealthContextOptions, STEALTH_INIT);
    assert.deepEqual(disguised, own);
  } finally {
    await browser.close();
    server.close();
  }
});

// Issue i1, 2026-12-01: STEALTH_INIT redefined navigator.webdriver, which put an own
// `webdriver` property on navigator and a getter whose source reads `() => false`.
// Real Chrome has neither; the launch arg alone already reports false. Pins that a
// stealth page reads webdriver false from the prototype, as the real browser does.
test('stealth context: navigator.webdriver is false with no own property', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, async () => {
  const { chromium } = await import('playwright');
  const { STEALTH_LAUNCH, stealthContextOptions } = await import('../dist/stealth.js');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>t</title>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, ...STEALTH_LAUNCH });
  try {
    const ctx = await browser.newContext(stealthContextOptions);
    await ctx.addInitScript(STEALTH_INIT);
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const seen = await page.evaluate(() => ({
      webdriver: navigator.webdriver,
      own: Object.prototype.hasOwnProperty.call(navigator, 'webdriver'),
    }));
    await ctx.close();
    assert.deepEqual(seen, { webdriver: false, own: false });
  } finally {
    await browser.close();
    server.close();
  }
});
