// Every browser launch must leave nothing behind in TMPDIR (Issue i1). MEASURED 2026-12-04 (run
// i1-tmp-leftovers): /tmp held over 1,200 Chrome singleton dirs (com.google.Chrome.XXXXXX and
// .org.chromium.Chromium.XXXXXX) and some 200 playwright-artifacts-XXXXXX dirs. Chrome removes its
// singleton dir only on a clean close, so every kill left one; Playwright leaves its artifacts dir
// when a launch fails on an unusable profile path. Each case runs in a child process under its OWN
// fresh private TMPDIR and counts what is left there (dot-dirs included). A pre-existing look-alike
// in that TMPDIR must survive: the fix removes only the dir it read back from its own profile.
import './fixtures/browser-tmpdir-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const POSIX = process.platform !== 'win32';
const REPO = fileURLToPath(new URL('..', import.meta.url));
const LIFETIME = path.join(REPO, 'dist', 'lifetime.js');
const BROWSER = path.join(REPO, 'dist', 'browser.js');
const STEALTH = path.join(REPO, 'dist', 'stealth.js');

const KINDS = ['playwright-artifacts-', 'com.google.Chrome.', '.com.google.Chrome.', 'org.chromium.Chromium.', '.org.chromium.Chromium.'];
/** What is left in `tmp` of the kinds a launch makes, look-alikes planted by the test excepted. */
const leftovers = (tmp, planted = []) =>
  fs.readdirSync(tmp).filter((n) => KINDS.some((k) => n.startsWith(k)) && !planted.includes(n));

/** A fresh, short, private TMPDIR (Chrome's socket path must fit: fixtures/socket-path.mjs). */
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));

/** Plant look-alikes a live server's Chrome could own: each must still be there afterwards. */
function plantDecoys(tmp) {
  const names = ['com.google.Chrome.Decoy1', '.org.chromium.Chromium.Decoy2'];
  for (const n of names) {
    fs.mkdirSync(path.join(tmp, n), { mode: 0o700 });
    fs.writeFileSync(path.join(tmp, n, 'SingletonCookie'), '1');
  }
  return names;
}

/** Run `body` (an ES module) in a child whose TMPDIR is `tmp`. */
function child(tmp, body, extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(tmp, '..', `${path.basename(tmp)}-h`));
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    env: {
      ...process.env,
      TMPDIR: tmp,
      HOME: home,
      XDG_CACHE_HOME: path.join(home, 'cache'),
      PWMCP_PROFILES_DIR_FOR_TEST: path.join(home, 'profiles'),
      E2E_PROOF_MCP_BROWSER_REGISTRY: path.join(home, 'registry'),
      ...extraEnv,
    },
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { ...r, home };
}

const launchBody = (end) => `
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { trackBrowser, closeAllBrowsers, killBrowsersOn } from ${JSON.stringify(LIFETIME)};
import { STEALTH_LAUNCH } from ${JSON.stringify(STEALTH)};
const udd = path.join(process.env.HOME, 'profile');
const ctx = await chromium.launchPersistentContext(udd, { headless: true, channel: STEALTH_LAUNCH.channel });
await (await ctx.newPage()).setContent('<p>up</p>');
if (!fs.readlinkSync(path.join(udd, 'SingletonSocket')).startsWith(process.env.TMPDIR)) throw new Error('singleton not under TMPDIR');
${end}
// Let Playwright see the death and clear its own artifacts dir, as a server's event loop would.
await new Promise((r) => setTimeout(r, 1000));
process.exit(0);
`;

test('a server shutdown that has to kill its browser leaves no Chrome or Playwright dir in TMPDIR', { skip: (!BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1') || (!POSIX && 'POSIX singleton dir') }, () => {
  const tmp = scratch();
  const planted = plantDecoys(tmp);
  // A close that never settles: closeAllBrowsers falls through to its kill (killEverythingNow).
  const r = child(tmp, launchBody(`trackBrowser({ kind: 'other', userDataDir: udd, close: () => new Promise(() => {}) });\nawait closeAllBrowsers(500);`));
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(leftovers(tmp, planted), [], 'nothing of the killed launch is left in its TMPDIR');
    for (const n of planted) assert.ok(fs.existsSync(path.join(tmp, n, 'SingletonCookie')), `${n} was not ours and is untouched`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(r.home, { recursive: true, force: true });
  }
});

test('a close that runs out of time (killBrowsersOn) leaves no Chrome or Playwright dir in TMPDIR', { skip: (!BROWSER_TESTS && 'set E2E_PROOF_MCP_TEST_BROWSER=1') || (!POSIX && 'POSIX singleton dir') }, () => {
  const tmp = scratch();
  const planted = plantDecoys(tmp);
  // The bounded close's kill (src/browser.ts closeWithin), with no tracked handle: a launch that never settled.
  const r = child(tmp, launchBody(`if (!(await killBrowsersOn(udd))) throw new Error('not confirmed dead');`));
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(leftovers(tmp, planted), [], 'nothing of the killed launch is left in its TMPDIR');
    for (const n of planted) assert.ok(fs.existsSync(path.join(tmp, n, 'SingletonCookie')), `${n} was not ours and is untouched`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(r.home, { recursive: true, force: true });
  }
});

test('a launch that fails on an unusable profile path leaves no playwright-artifacts dir in TMPDIR', () => {
  const tmp = scratch();
  // XDG_CACHE_HOME is a FILE, so the pool profile under it can never be a dir (test-browser-lifecycle's breakProfile).
  const r = child(
    tmp,
    `import fs from 'node:fs';
import { getStealthContext, closeBrowser } from ${JSON.stringify(BROWSER)};
fs.writeFileSync(process.env.XDG_CACHE_HOME, '');
let failed = false;
await getStealthContext().catch(() => (failed = true));
await closeBrowser();
if (!failed) throw new Error('the launch did not fail');
process.exit(0);`,
  );
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(leftovers(tmp), [], 'the failed launch left nothing in its TMPDIR');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(r.home, { recursive: true, force: true });
  }
});

// ── the guards on what may be removed (no browser) ──────────────────────────

test('removeSingletonDir takes only a private, real, own dir by Chrome\'s name under TMPDIR, and only Chrome\'s files in it', { skip: !POSIX && 'POSIX singleton dir' }, async () => {
  const { isOwnSingletonDir, removeSingletonDir, singletonDirOf } = await import(LIFETIME);
  const tmp = scratch();
  const outside = scratch();
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const mk = (name, mode = 0o700) => {
      const d = path.join(tmp, name);
      fs.mkdirSync(d, { mode });
      fs.chmodSync(d, mode);
      fs.writeFileSync(path.join(d, 'SingletonCookie'), '1');
      return d;
    };
    const good = mk('com.google.Chrome.AbC123');
    assert.equal(isOwnSingletonDir(good), true);
    // Refused: group/other bits, a name that is not Chrome's, a symlink by Chrome's name, a dir outside TMPDIR, a relative path.
    assert.equal(isOwnSingletonDir(mk('.org.chromium.Chromium.Open01', 0o755)), false);
    assert.equal(isOwnSingletonDir(mk('pwmcp-attach-Xy12Zq')), false);
    const target = path.join(outside, 'com.google.Chrome.Target');
    fs.mkdirSync(target, { mode: 0o700 });
    fs.writeFileSync(path.join(target, 'SingletonCookie'), 'keep');
    fs.symlinkSync(target, path.join(tmp, 'com.google.Chrome.Link01'));
    assert.equal(isOwnSingletonDir(path.join(tmp, 'com.google.Chrome.Link01')), false);
    removeSingletonDir(path.join(tmp, 'com.google.Chrome.Link01'));
    assert.ok(fs.existsSync(path.join(target, 'SingletonCookie')), 'nothing behind a symlink is touched');
    assert.equal(isOwnSingletonDir(path.join(outside, 'com.google.Chrome.Target')), false);
    assert.equal(isOwnSingletonDir('com.google.Chrome.AbC123'), false);

    // Read back from a profile's SingletonSocket link.
    const profile = path.join(outside, 'profile');
    fs.mkdirSync(profile);
    fs.symlinkSync(path.join(good, 'SingletonSocket'), path.join(profile, 'SingletonSocket'));
    fs.symlinkSync(`${os.hostname()}-424242`, path.join(profile, 'SingletonLock'));
    assert.equal(singletonDirOf(profile, [424242]), good, 'the lock names the root being killed');
    // The lock names another pid (a sibling server took the profile): its live dir is never recorded.
    assert.equal(singletonDirOf(profile, [424243]), undefined);
    assert.equal(singletonDirOf(path.join(outside, 'no-profile'), [424242]), undefined);

    // A TMPDIR others can write to without the sticky bit is refused; with the sticky bit it is fine.
    fs.chmodSync(tmp, 0o777);
    assert.equal(isOwnSingletonDir(good), false, 'world-writable TMPDIR without sticky');
    fs.chmodSync(tmp, 0o1777);
    assert.equal(isOwnSingletonDir(good), true, 'sticky TMPDIR');
    fs.chmodSync(tmp, 0o700);

    // A dir holding anything but Chrome's names is emptied of those names only, and stays.
    const busy = mk('.com.google.Chrome.Busy01');
    fs.writeFileSync(path.join(busy, 'other'), 'x');
    removeSingletonDir(busy);
    assert.deepEqual(fs.readdirSync(busy), ['other']);
    removeSingletonDir(good);
    assert.equal(fs.existsSync(good), false, 'a recorded, valid singleton dir is removed');
  } finally {
    process.env.TMPDIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ── one closer per signal (no browser) ───────────────────────────────────────
// Playwright's own SIGTERM/SIGHUP/SIGINT handler and the server's shutdown both closed the same
// browser; Playwright's second close is a SIGKILL, and a killed Chrome leaves its singleton dir
// (MEASURED 2026-12-04: test-browser-ownership's SIGTERM case). Every launch turns them off.

test('every Playwright launch in src/ turns Playwright\'s own signal handlers off', async () => {
  const { OWN_SIGNALS, STEALTH_LAUNCH } = await import(STEALTH);
  const { upstreamLaunch } = await import(path.join(REPO, 'dist', 'upstream.js'));
  const off = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
  assert.deepEqual({ ...OWN_SIGNALS }, off);
  for (const [name, opts] of [['STEALTH_LAUNCH', { ...STEALTH_LAUNCH }], ['upstreamLaunch', upstreamLaunch().launchOptions]])
    for (const [k, v] of Object.entries(off)) assert.equal(opts[k], v, `${name}.${k}`);
  // Each launch call site spreads one of them (or upstream's launchOptions) into its options.
  const SRC = path.join(REPO, 'src');
  const files = fs.readdirSync(SRC, { recursive: true }).filter((f) => f.endsWith('.ts'));
  let sites = 0;
  for (const f of files) {
    const text = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const m of text.matchAll(/chromium\.(?:launch|launchPersistentContext)\(/g)) {
      const line = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index).trim();
      if (line.startsWith('*') || line.startsWith('//')) continue; // a comment naming the API
      sites += 1;
      const call = text.slice(m.index, m.index + 600);
      assert.match(call, /\.\.\.(?:OWN_SIGNALS|STEALTH_LAUNCH)\b|\blaunchOptions\b/, `${f}: a launch without OWN_SIGNALS`);
    }
  }
  assert.ok(sites >= 6, `found the launch sites (${sites})`);
});
