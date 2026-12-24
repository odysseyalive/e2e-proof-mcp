#!/usr/bin/env node
// T1 acceptance — session_login / session_status round-trip vs a fake-login
// localhost app. Deterministic (localhost, headless, no external network).
// Asserts: storageState written at mode 600, tokens never echoed, fresh / stale
// / missing / unreachable, and that retired credKeys/envFile auto-login is refused
// before anything starts. Run: node --test
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { withPlatformSync } from './fixtures/platform.mjs';

// Isolate config dirs BEFORE importing the module (it reads env at call time).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-sess-'));
process.env.E2E_PROOF_MCP_SESSIONS = path.join(TMP, 'sessions');
process.env.E2E_PROOF_MCP_SECRETS = path.join(TMP, 'secrets.env');
process.env.E2E_PROOF_MCP_LOGIN_PROFILES = path.join(TMP, 'login-profiles');
process.env.E2E_PROOF_MCP_READ_PROFILES = path.join(TMP, 'read-profiles');
// A secrets.env left over from before credKeys was retired: nothing may read a
// login out of it, and the retirement refusal must never echo or delete it.
fs.writeFileSync(
  process.env.E2E_PROOF_MCP_SECRETS,
  'DEMO_USER=demo\nDEMO_PASS=secret\nDEMO_BADPASS=wrong\n',
);

const { sessionLogin, sessionStatus, leftLoginPage, scopeStorageState, scopeToHost, challengeCleared, challengeVerdict, flatRefusal, readOutVerdict, readOutDue, MIN_READOUT_GAP_MS, clearanceSummary, wallUp, newCookies, siteCookies, isInfraCookieName, resolveHumanWait, CAPPED_HUMAN_WAIT_MS, makeWindowClosedWatch, makeEndpointWatch, devtoolsUnreachable, LoginCancelledError, captureProgress, sessionLoginTool, sessionSolveChallengeTool, sessionAttach, CREDKEYS_RETIRED, NOT_HEADED, queueTurn } =
  await import('../dist/tools/session.js');
const { parseReadOut, READ_OUT_EXPR } = await import('../dist/tools/session.js');
const { ownerOnlyAclArgs, parseWhoamiSid, ownerOnlyFile, ownerOnlyDir, reassertOwnerOnly, OwnerOnlyError, sessionFilePath } =
  await import('../dist/secrets.js');
// Every top-level await stays here, above the first test. node:test ends the root, running
// test.after (which closes the app server and deletes TMP), whenever the tests registered so
// far have all finished. A filtered run finishes them at once, so an await further down
// ran test.after before test.before's server was up, and the open server kept the process alive.
const { validateProfileDirectory, copyProfileEssentials, sqliteCopyIntact, DEFAULT_PROFILE_DIRECTORY } =
  await import('../dist/tools/session.js');
const { DatabaseSync } = await import('node:sqlite');
const { attachSingletonDir, removeAttachSingletonDir } = await import('../dist/tools/session.js');
const { isOwnSingletonDir } = await import('../dist/lifetime.js');
const { startWallServer, CAPTCHA_403, ODD_TITLE_403 } = await import('./fixtures/fake-wall-server.mjs');

/** Read once, before any test fakes it, so a leaked fake is detectable. */
const REAL_PLATFORM = process.platform;
const IS_WIN32 = REAL_PLATFORM === 'win32';

// ── owner-only verification on win32 (the REAL ACL, not .mode) ─────────────────
// On Windows fs.statSync().mode derives only from the read-only attribute, so a
// `.mode & 0o777` check cannot see an ACL at all. What the capture promises there
// is: the DACL is PROTECTED (no inherited ACEs can apply), it holds exactly ONE
// ACE, and that ACE allows the current account's SID. Read with Get-Acl asking
// for SIDs rather than names (icacls prints resolved, localized account names and
// has no protected flag to show). Tools run by absolute System32 path, argument
// array, no shell; the target path travels in an environment variable, never in
// the command text. NOT VERIFIED ON WINDOWS — this repo has no Windows host; the
// judge (daclProblems) is exercised on every OS against canned dumps below.

const system32 = (...rel) =>
  path.win32.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', ...rel);

const DACL_DUMP_SCRIPT = [
  '$acl = Get-Acl -LiteralPath $env:PWMCP_ACL_TARGET',
  '"protected=$($acl.AreAccessRulesProtected)"',
  '$acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {',
  '  "ace=$($_.IdentityReference.Value)|$($_.AccessControlType)|$($_.IsInherited)|$($_.FileSystemRights)" }',
].join('\n');

/** The current account's SID from `whoami /user /fo csv /nh`, parsed here, independently of src/secrets.ts. */
function whoamiSid() {
  const r = spawnSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(r.status, 0, `whoami failed: ${r.error?.message ?? r.stderr}`);
  const sid = r.stdout.trim().match(/,"(S-1-\d+(?:-\d+)+)"$/)?.[1];
  assert.ok(sid, 'whoami printed no SID');
  return sid;
}

/** `protected=<bool>` then one `ace=<SID>|<type>|<inherited>|<rights>` line per ACE. */
function daclDump(target) {
  const r = spawnSync(
    system32('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', DACL_DUMP_SCRIPT],
    { encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, PWMCP_ACL_TARGET: target } },
  );
  assert.equal(r.status, 0, `Get-Acl failed: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

/**
 * Everything wrong with a DACL dump for an owner-only artifact; [] when it is
 * right. Pure, so it is tested on every OS — including that it CAN fail.
 */
function daclProblems(dump, sid) {
  const lines = dump.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const problems = [];
  const prot = lines.find((l) => l.startsWith('protected='));
  if (prot !== 'protected=True') problems.push(`DACL not protected (${prot ?? 'no protected= line'}), so inherited ACEs apply`);
  const aces = lines.filter((l) => l.startsWith('ace=')).map((l) => l.slice(4).split('|'));
  if (aces.length !== 1) problems.push(`expected exactly one ACE, found ${aces.length}`);
  for (const [grantee, type, inherited, rights] of aces) {
    if (grantee !== sid) problems.push(`an ACE grants ${grantee}, not the current account ${sid}`);
    if (type !== 'Allow') problems.push(`the ACE for ${grantee} is ${type}, not Allow`);
    if (inherited !== 'False') problems.push(`the ACE for ${grantee} is inherited`);
    if (rights !== 'FullControl') problems.push(`the ACE for ${grantee} grants ${rights}, not FullControl`);
  }
  return problems;
}

/** Assert the artifact is readable by its owner alone, by whatever this OS enforces. */
function assertOwnerOnly(file) {
  if (IS_WIN32) {
    const problems = daclProblems(daclDump(file), whoamiSid()); // NOT VERIFIED ON WINDOWS
    assert.deepEqual(problems, [], `artifact is not owner-only:\n${problems.join('\n')}`);
  } else {
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `mode ${mode.toString(8)} === 600`);
  }
}

async function withProjectDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-proj-'));
  try {
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── fake-login app ────────────────────────────────────────────────────────────
function startApp() {
  const server = http.createServer((req, res) => {
    const cookie = req.headers.cookie ?? '';
    const authed = /(?:^|;\s*)sid=ok(?:;|$)/.test(cookie);
    // An Akamai-style wall (eBay, 2026-11-23): a 403 "SORRY" page that also rewrites
    // the bot-manager cookie, which is what the write-back used to save.
    if (req.url === '/walled') {
      res.writeHead(403, { 'Content-Type': 'text/html', 'Set-Cookie': 'bm_s=flagged; Path=/; Max-Age=3600' });
      res.end('<!DOCTYPE html><html><head><title>Error Page</title></head><body><h1>SORRY</h1><p>Something went wrong on our end. Please go back and try again.</p></body></html>');
      return;
    }
    // A logged-in page behind a bot manager: every response re-mints Akamai's cookies
    // (as eBay's did for each headless read, 2026-11-23) and rolls an auth cookie
    // forward, and the page's own script counts visits in localStorage.
    if (req.url?.startsWith('/botapp')) {
      if (!authed) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': ['bm_s=headless; Path=/; Max-Age=3600', '_abck=headless; Path=/; Max-Age=3600', 'roll=2; Path=/; Max-Age=3600'],
      });
      res.end(
        '<!DOCTYPE html><html><head><title>Account</title></head><body><h1>Welcome demo</h1>' +
          '<script>localStorage.setItem("visits", String(Number(localStorage.getItem("visits") || 0) + 1))</script></body></html>',
      );
      return;
    }
    // What a finished human login leaves behind, minted with no form at all: the
    // headless-chrome fixture loads this and presses the save button. Nothing types.
    if (req.url === '/autologin') {
      res.writeHead(302, { 'Set-Cookie': 'sid=ok; Path=/', Location: '/app' });
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/login') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const p = new URLSearchParams(body);
        if (p.get('username') === 'demo' && p.get('password') === 'secret') {
          res.writeHead(302, { 'Set-Cookie': 'sid=ok; Path=/', Location: '/app' });
          res.end();
        } else {
          res.writeHead(302, { Location: '/login' });
          res.end();
        }
      });
      return;
    }
    // A silent re-login (i1 F2): a saved session the site sends through its SSO sign-in
    // step, which sets a cookie and 302s straight back, so the probe lands on the page.
    if (req.url === '/hopapp') {
      if (!authed || !/(?:^|;\s*)hop=1(?:;|$)/.test(cookie)) {
        res.writeHead(302, { Location: '/signin/sso?next=%2Fhopapp' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'roll=2; Path=/; Max-Age=3600' });
      res.end('<!DOCTYPE html><html><head><title>Account</title></head><body><h1>Welcome demo</h1></body></html>');
      return;
    }
    if (req.url === '/signin/sso?next=%2Fhopapp') {
      res.writeHead(302, { 'Set-Cookie': 'hop=1; Path=/', Location: '/hopapp' });
      res.end();
      return;
    }
    if (req.url?.startsWith('/app')) {
      if (!authed) {
        res.writeHead(302, { Location: '/login' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!DOCTYPE html><html><body><h1>Welcome demo</h1></body></html>');
      return;
    }
    // Same-origin SPA login (the iCloud class): submitting does NOT navigate — the
    // pathname stays /spa throughout — so the URL-change heuristic can never fire.
    // On success the password form is removed and an auth-NAMED cookie is set.
    if (req.url?.startsWith('/spa')) {
      if (req.method === 'POST' && req.url === '/spa-login') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const p = new URLSearchParams(body);
          if (p.get('username') === 'demo' && p.get('password') === 'secret') {
            // Mimic iCloud's first-party auth cookie name (contains "token").
            res.writeHead(200, {
              'Set-Cookie': 'X-APPLE-WEBAUTH-TOKEN=ok; Path=/',
              'Content-Type': 'text/plain',
            });
            res.end('ok');
          } else {
            res.writeHead(401);
            res.end('no');
          }
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<!DOCTYPE html><html><body>' +
          '<form id="f"><input name="username" type="text"><input name="password" type="password">' +
          '<button type="submit">Login</button></form><div id="app"></div>' +
          '<script>document.getElementById("f").addEventListener("submit",async function(e){' +
          'e.preventDefault();var f=e.target;' +
          'var b=new URLSearchParams(new FormData(f)).toString();' +
          'var r=await fetch("/spa-login",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:b});' +
          'if(r.ok){f.remove();document.getElementById("app").textContent="Signed in";}' +
          '});</script></body></html>',
      );
      return;
    }
    // /login (and default)
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(
      '<!DOCTYPE html><html><body><form method="POST" action="/login">' +
        '<input name="username" type="text"><input name="password" type="password">' +
        '<button type="submit">Login</button></form></body></html>',
    );
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let server;
let base;
test.before(async () => {
  server = await startApp();
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── a SAVED capture, end to end, with the human's press and no credentials ─────
// scripts/fixtures/headless-chrome.mjs is a real headless Chromium launched with the
// attach arguments; it loads /autologin (which sets the cookie a finished login
// leaves) and presses "I'm signed in, save it". Replaces the retired credKeys path
// these tests used to mint a session with. POSIX only (the fixture's shebang).
const HEADLESS_CHROME = fileURLToPath(new URL('./fixtures/headless-chrome.mjs', import.meta.url));
const skipNoShebang = process.platform === 'win32' ? 'POSIX only: win32 cannot exec the fixture\'s shebang' : false;

async function withHeadlessChrome(fn) {
  const prevPath = process.env.E2E_PROOF_MCP_CHROME_PATH;
  const prevPress = process.env.PWMCP_HEADLESS_PRESS_ON;
  process.env.E2E_PROOF_MCP_CHROME_PATH = HEADLESS_CHROME;
  process.env.PWMCP_HEADLESS_PRESS_ON = '/app';
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.E2E_PROOF_MCP_CHROME_PATH;
    else process.env.E2E_PROOF_MCP_CHROME_PATH = prevPath;
    if (prevPress === undefined) delete process.env.PWMCP_HEADLESS_PRESS_ON;
    else process.env.PWMCP_HEADLESS_PRESS_ON = prevPress;
  }
}

/** One human-pressed capture of the test app, saved under `name`. Bounded: a broken fixture fails in 30s. */
const humanCapture = (name) =>
  withHeadlessChrome(() =>
    sessionAttach({ name, loginUrl: `${base}/autologin`, attach: true, profile: 'temp', trust: 'stdio', timeoutMs: 30_000 }),
  );

test('session_login captures an owner-only session (mode 600; win32: one-ACE protected owner DACL) without echoing tokens', { skip: skipNoShebang }, async () => {
  const r = await humanCapture('demo');
  assert.equal(r.ok, true, r.error ?? 'login ok');
  assert.equal(r.mode, 'attach');
  assert.ok(fs.existsSync(r.path), 'storageState file written');
  assertOwnerOnly(r.path);
  // Tool result must never echo cookie/token values.
  assert.ok(!JSON.stringify(r).includes('sid'), 'no cookie token in tool result');
  // The captured artifact does contain the cookie (that is its job).
  assert.match(fs.readFileSync(r.path, 'utf8'), /sid/);
});

// ── the win32 owner-only contract, exercised on every OS ────────────────────────
// src/secrets.ts's win32 branch never runs on the Linux gate. These pin its
// deterministic seams: the exact icacls argv, the whoami SID parse, and the
// failure path. NOT VERIFIED ON WINDOWS: icacls/whoami themselves never ran here.

test('win32 contract: the DACL judge accepts only a protected, single, owner-SID, non-inherited ACE', () => {
  const sid = 'S-1-5-21-111-222-333-1001';
  const good = `protected=True\r\nace=${sid}|Allow|False|FullControl\r\n`;
  assert.deepEqual(daclProblems(good, sid), []);
  // Every way it can be wrong is caught (the judge is not vacuous).
  assert.match(daclProblems(good.replace('True', 'False'), sid).join(), /not protected/);
  assert.match(daclProblems(`${good}ace=S-1-5-18|Allow|False|FullControl\n`, sid).join(), /exactly one ACE, found 2/);
  assert.match(daclProblems(good.replace('|False|', '|True|'), sid).join(), /inherited/);
  assert.match(daclProblems(good, 'S-1-5-21-111-222-333-1002').join(), /not the current account/);
  assert.match(daclProblems(good.replace('Allow', 'Deny'), sid).join(), /not Allow/);
  assert.match(daclProblems(good.replace('FullControl', 'ReadAndExecute, Synchronize'), sid).join(), /not FullControl/);
  assert.equal(daclProblems('', sid).length, 2, 'an empty dump fails twice: no protected line, zero ACEs');
});

test('win32 contract: ownerOnlyAclArgs is the exact icacls argv for a file and for the dir', () => {
  const sid = 'S-1-5-21-1-2-3-1001';
  assert.deepEqual(ownerOnlyAclArgs('C:\\s\\demo.json', sid, 'file'), [
    'C:\\s\\demo.json',
    '/inheritance:r',
    '/grant:r',
    `*${sid}:(F)`,
  ]);
  assert.deepEqual(ownerOnlyAclArgs('C:\\s', sid, 'dir'), ['C:\\s', '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(F)`]);
  // A malformed SID never reaches an argument.
  for (const bad of ['', 'Everyone', 'S-1-5-21-1 /grant Everyone:F', 'S-1-5-21-1:(F) *S-1-1-0']) {
    assert.throws(() => ownerOnlyAclArgs('C:\\s', bad, 'file'), OwnerOnlyError, JSON.stringify(bad));
  }
});

test('win32 contract: parseWhoamiSid takes the SID field and rejects anything that is not one', () => {
  assert.equal(parseWhoamiSid('"desktop-x\\francis","S-1-5-21-111-222-333-1001"\r\n'), 'S-1-5-21-111-222-333-1001');
  assert.equal(parseWhoamiSid('"CORP\\a,b","S-1-5-21-9-9-9-500"'), 'S-1-5-21-9-9-9-500', 'a comma in the name');
  for (const bad of [
    '',
    '"desktop-x\\francis"',
    '"x","not-a-sid"',
    '"x","S-1-5-21-1 /grant Everyone:F"', // injection-shaped last field
    '"x","S-1-5-21-1-1001:(F)"',
    '"x","S-1-5-21-1-1001" & calc',
  ]) {
    assert.throws(() => parseWhoamiSid(bad), OwnerOnlyError, JSON.stringify(bad));
  }
});

const WIN32_FAILURE_PATH_SKIP = IS_WIN32
  ? 'real win32: the path guard passes and icacls runs for real, so this failure is only reachable by ' +
    'faking the platform on POSIX; the success path is asserted by the capture test above'
  : false;

test('win32 contract (faked platform): ownerOnlyFile/ownerOnlyDir refuse, with OwnerOnlyError, before any tool runs', { skip: WIN32_FAILURE_PATH_SKIP }, () => {
  const file = path.join(TMP, 'acl-refuse.json');
  fs.writeFileSync(file, '{}');
  const caught = (fn) => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    return undefined;
  };
  // Synchronous calls: the fake cannot outlive them, and no other code runs under it.
  const fileErr = withPlatformSync('win32', () => caught(() => ownerOnlyFile(file)));
  const dirErr = withPlatformSync('win32', () => caught(() => ownerOnlyDir(path.join(TMP, 'acl-refuse-dir'))));
  for (const err of [fileErr, dirErr]) {
    assert.ok(err instanceof OwnerOnlyError, `expected OwnerOnlyError, got ${err}`);
    // The path guard, not a failed spawn: no whoami or icacls was attempted.
    assert.match(err.message, /refusing to run icacls on an unexpected path/);
  }
  assert.equal(process.platform, REAL_PLATFORM, 'the platform was restored');
});

test('win32 contract (faked platform): reassertOwnerOnly warns on stderr and never throws', { skip: WIN32_FAILURE_PATH_SKIP }, () => {
  const file = path.join(TMP, 'acl-reassert.json');
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  const lines = [];
  const realError = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  try {
    assert.doesNotThrow(() => withPlatformSync('win32', () => reassertOwnerOnly(file)));
  } finally {
    console.error = realError;
  }
  const warning = lines.join('\n');
  assert.match(warning, /warning: rewrote .*acl-reassert\.json but could NOT restrict it/);
  assert.match(warning, /not confirmed owner-only/);
  // The chmod half ran before the ACL half refused.
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

// The capture policy (src/tools/session.ts restrictCapturedArtifact): when the
// owner-only step fails, the artifact is DELETED and the capture reports ok:false
// with "session not saved". Driven through a real sessionLogin, with the
// win32 branch forced for one synchronous stretch only:
//   fs.chmodSync(<artifact>)  — patched: does the real chmod, THEN fakes win32
//   ownerOnlyFile → restrictAclToOwner → path guard throws OwnerOnlyError
//   fs.rmSync(<artifact>)     — patched: restores the platform, THEN deletes
// Nothing between those two calls awaits, so no Playwright code (which reads
// process.platform at call time for its own launch and close paths) ever runs
// under the fake. Faking the platform around the whole sessionLogin would be
// unsound for exactly that reason. The counters prove the window opened and
// closed once, where claimed.
test('capture fails LOUD when the owner-only step fails: artifact deleted, ok:false, "session not saved"', { skip: WIN32_FAILURE_PATH_SKIP || skipNoShebang }, async () => {
  const name = 'aclfail';
  const artifact = path.join(process.env.E2E_PROOF_MCP_SESSIONS, `${name}.json`);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const { chmodSync, rmSync } = fs;
  let opened = 0;
  let closed = 0;
  fs.chmodSync = function (p, ...rest) {
    const out = chmodSync.call(this, p, ...rest);
    if (path.resolve(String(p)) === artifact) {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      opened++;
    }
    return out;
  };
  fs.rmSync = function (p, ...rest) {
    if (opened > closed && path.resolve(String(p)) === artifact) {
      Object.defineProperty(process, 'platform', platform);
      closed++;
    }
    return rmSync.call(this, p, ...rest);
  };
  let r;
  try {
    r = await humanCapture(name);
  } finally {
    fs.chmodSync = chmodSync;
    fs.rmSync = rmSync;
    Object.defineProperty(process, 'platform', platform);
  }

  assert.equal(opened, 1, 'the win32 branch was forced exactly once, on the artifact');
  assert.equal(closed, 1, 'the fake closed at the artifact delete, before any await');
  assert.equal(r.ok, false, 'a capture that could not be restricted is not a success');
  assert.match(r.error ?? '', /^session not saved — the captured file could not be restricted to your account/);
  assert.match(r.error ?? '', /refusing to run icacls/, 'the reason is the win32 owner-only step');
  assert.match(r.error ?? '', /so it was deleted rather than left readable by others/);
  assert.equal(fs.existsSync(artifact), false, 'the unrestricted artifact is gone');
  assert.ok(!JSON.stringify(r).includes('sid=ok'), 'no cookie token in the failure either');
});

test('attach: leftLoginPage detects login-complete (host change or path off the login page)', () => {
  const login = 'https://signin.carsforsale.com/';
  // Still on the Cloudflare challenge / login page → not done.
  assert.equal(leftLoginPage('https://signin.carsforsale.com/', login), false);
  assert.equal(leftLoginPage('https://signin.carsforsale.com/?ReturnUrl=x', login), false);
  // Redirected to the app on a different host → done.
  assert.equal(leftLoginPage('https://dealer.carsforsale.com/dashboard', login), true);
  assert.equal(leftLoginPage('https://www.carsforsale.com/account/', login), true);
  // Same host but path left the login page → done.
  const login2 = 'https://app.example.com/login';
  assert.equal(leftLoginPage('https://app.example.com/login', login2), false);
  assert.equal(leftLoginPage('https://app.example.com/home', login2), true);
});

// Regression: the capture used to report ok:true after an anonymous visit.
// An app URL redirects to the IdP (apps.docusign.com/send → account.docusign.com),
// and the IdP's first screen asks only for an email — so the URL moved AND no
// password field is present, satisfying both wait heuristics before the human has
// typed anything. Cookies are the backstop: no new cookie ⇒ no login.
test('newCookies: only genuinely new (domain,name) pairs count as auth evidence', () => {
  const before = {
    cookies: [
      { domain: 'apps.docusign.com', name: '_ga' },
      { domain: '.apps.docusign.com', name: 'consent' },
    ],
  };

  // Anonymous visit: same cookies re-observed (one with a leading-dot domain
  // variant, which must NOT read as new) ⇒ nothing gained.
  assert.deepEqual(
    newCookies(before, {
      cookies: [
        { domain: '.apps.docusign.com', name: '_ga' },
        { domain: 'apps.docusign.com', name: 'consent' },
      ],
    }),
    [],
    'unchanged jar must yield no auth evidence',
  );

  // Real login: a session cookie appears on the IdP host.
  const gained = newCookies(before, {
    cookies: [
      { domain: 'apps.docusign.com', name: '_ga' },
      { domain: '.apps.docusign.com', name: 'consent' },
      { domain: 'account.docusign.com', name: 'AUTH_SESSION' },
    ],
  });
  assert.equal(gained.length, 1, 'exactly the new cookie is reported');
  assert.equal(gained[0].name, 'AUTH_SESSION');

  // Empty/missing jars must not throw.
  assert.deepEqual(newCookies({}, {}), []);
  assert.equal(newCookies({}, { cookies: [{ domain: 'x.test', name: 's' }] }).length, 1);
});

// Regression (attach/challenge): the export path wrote the artifact and returned
// ok:true with no evidence check at all for attach LOGIN — clearanceSummary only
// ran for challenge captures. attach has no before/after delta (it connects after
// the human finishes), so the invariant both profile modes share is "the target
// site issued something".
test('siteCookies: target-site evidence, matching scopeStorageState host rules', () => {
  const state = {
    cookies: [
      { domain: 'account.docusign.com', name: 'AUTH' },   // subdomain of target
      { domain: '.docusign.com', name: 'shared' },        // leading dot, apex
      { domain: 'evil.example', name: 'x' },              // unrelated site
    ],
  };
  assert.equal(siteCookies(state, 'docusign.com').length, 2, 'subdomain + apex count');
  assert.equal(siteCookies(state, 'example.com').length, 0, 'no partial-suffix match');
  assert.equal(siteCookies({ cookies: [] }, 'docusign.com').length, 0, 'empty jar = no evidence');
  assert.equal(siteCookies({}, 'docusign.com').length, 0, 'missing jar = no evidence');
  // A capture scoped to the site must never pass the check while being empty:
  // the two helpers share one host rule so they cannot disagree.
  const scoped = scopeStorageState(state, 'docusign.com');
  assert.equal(siteCookies(scoped, 'docusign.com').length, scoped.cookies.length);
});

// Regression: an OAuth login page embeds its own callback in the query string,
// so a post-login marker naming the app host was already present ON the login
// page and matched instantly. Markers describe where you LAND, not what is
// embedded in the URL of where you are.
// Analytics, CDN and sign-in FLOW cookies are pre-login infrastructure: session_status's
// offline verdict never reads one as the login (measured on chatgpt.com 2026-09-14:
// the login page sets `__Host-next-auth.csrf-token` before anyone types).
test('isInfraCookieName: analytics, CDN and sign-in flow cookies are infrastructure, a login ticket is not', () => {
  assert.equal(isInfraCookieName('_mkto_trk'), true);
  assert.equal(isInfraCookieName('__cfruid'), true);
  assert.equal(isInfraCookieName('AuthToken'), false);
  for (const flow of ['__Host-next-auth.csrf-token', '__Secure-next-auth.callback-url', 'XSRF-TOKEN', 'g_state', 'oauth_nonce']) {
    assert.equal(isInfraCookieName(flow), true, `${flow} is pre-login infrastructure`);
  }
  assert.equal(isInfraCookieName('__Secure-next-auth.session-token'), false, 'the real session ticket is not');
});

// attach must never hold a CDP connection while the human signs in (measured on
// chatgpt.com 2026-09-14: a held connection broke auth.openai.com's password step).
// The gate that decides when a brief read is allowed.
// Measured on chatgpt.com 2026-09-14: past the 15s settle window, pre-login cookies
// (`oai-asli`, `precise_location_permission`) appeared on the still-logged-out login
// page and the un-gated fallback saved a logged-out session. A weak signal now needs
// the URL to have left the login page; only a strong auth cookie completes alone.
// Measured on Chrome 153, 2026-09-14: `--remote-debugging-port=0` makes every page
// report navigator.webdriver=true (a fixed port reports false), and chatgpt.com's
// sign-in failed with "Route Error (400 Invalid content type: text/html)" in the
// supposedly plain attach window. The launch must never use port 0.
test('attachChromeArgs: attach never launches Chrome with debugging port 0', async () => {
  const { attachChromeArgs } = await import('../dist/tools/session.js');
  const args = attachChromeArgs('/tmp/pwmcp-attach-x', 40123, 'https://chatgpt.com/auth/login');
  assert.ok(args.includes('--remote-debugging-port=40123'));
  assert.ok(!args.includes('--remote-debugging-port=0'));
  assert.equal(args.at(-1), 'https://chatgpt.com/auth/login');
  // A host's policy-forced extensions must not install and open onboarding tabs beside the login.
  assert.ok(args.includes('--host-resolver-rules=MAP clients2.google.com ~NOTFOUND'));
  assert.throws(() => attachChromeArgs('/tmp/pwmcp-attach-x', 0, 'https://x.test/'), /port 0/);
});

// Both capture modes write the same kind of artifact to the same store, so both
// must leave browser_* able to use it. A cleared wall the interactive tools
// cannot see is as useless as a login they cannot see. Assert the two handlers
// share ONE bind path rather than each carrying their own copy to drift.
test('session_login and session_solve_challenge share one bind path', async () => {
  const src = fs.readFileSync(new URL('../src/tools/session.ts', import.meta.url), 'utf8');

  // Each handler's own body, start to closing brace (not a fixed character count).
  const body = (marker) => {
    const at = src.indexOf(marker);
    return src.slice(at, src.indexOf('\n}\n', at));
  };
  assert.match(body('async function loginHandler'), /return bindAndReport\(/, 'login binds via the shared helper');
  assert.match(body('async function solveChallengeHandler'), /return bindAndReport\(/, 'challenge binds via the shared helper');

  // Exactly one implementation of the bind, so the modes cannot diverge.
  const impls = src.match(/async function bindAndReport\(/g) ?? [];
  assert.equal(impls.length, 1, 'exactly one bindAndReport implementation');

  // ...and it is the ONLY place bindSession is called from the tool handlers,
  // aside from session_attach's own explicit re-bind.
  const callers = src.match(/await bindSession\(/g) ?? [];
  assert.ok(callers.length <= 2, `bindSession called from ${callers.length} sites; expected <= 2`);
});

// The wall states every capture mode must agree on. Both modes compose wallUp(),
// so this corpus is the shared contract between them — extend it, never fork it.
const WALLED = [
  ['https://docs.example.com/guide', 'Just a moment...'],
  ['https://docs.example.com/guide', 'Attention Required! | Cloudflare'],
  ['https://docs.example.com/guide', 'Checking your browser before accessing'],
  ['https://docs.example.com/guide', 'Verifying you are human'],
  ['https://docs.example.com/guide', 'Access denied'],
  ['https://docs.example.com/cdn-cgi/challenge-platform/h/b', 'Guide'],
  ['https://www.google.com/sorry/index', 'Google'],
  // eBay's Akamai wall, 2026-11-23: a 403 served in place on the search URL. The
  // title is all /json/list shows of it, and a solve window once saved on it.
  ['https://www.ebay.com/sch/i.html?_nkw=x', 'Error Page'],
  // Imperva's block page, gs1uk.org 2026-11-25: served in place on the page asked
  // for, so only its title tells a solve window that the wall is still up.
  ['https://docs.example.com/guide', 'Pardon Our Interruption'],
  // eBay's splashui challenge, ebay.de 2026-12-04: its own path, under a title in no wall
  // list and text in German. WALL_PATH caught /splashui/captcha only.
  ['https://www.ebay.de/splashui/challenge?ap=1&appName=orch', 'eBay'],
];

test('DRIFT GUARD: wallUp() is the ONLY definition of a wall — no second inline check exists', () => {
  // Two notions of "is the wall still up" is the failure mode this feature is most
  // prone to: login mode had its own inline /just a moment/i before wallUp() existed.
  // Catch a reintroduced literal at build time rather than by field bug report.
  const src = fs.readFileSync(new URL('../src/tools/session.ts', import.meta.url), 'utf8');
  const wallRegexLiterals = src.match(/\/[^/\n]*(just a moment|challenge-platform|verifying you are human)[^/\n]*\/i/gi) ?? [];
  assert.equal(
    wallRegexLiterals.length,
    2, // WALL_TITLE and WALL_PATH — nothing else may pattern-match a wall
    `expected exactly the WALL_TITLE + WALL_PATH constants, found ${wallRegexLiterals.length}:\n${wallRegexLiterals.join('\n')}`,
  );
});

// discovery-pp.ucl.ac.uk, 2026-12-23: Cloudflare's block page kept a window open for hours.
test('flatRefusal: a block page with nothing to solve, never a page that may be a challenge', () => {
  const block = '<title>Attention Required! | Cloudflare</title><div id="cf-error-details"><h1>Sorry, you have been blocked</h1></div>';
  assert.equal(flatRefusal(403, block), true);
  assert.equal(flatRefusal(200, block), false);
  assert.equal(flatRefusal(undefined, block), false);
  assert.equal(flatRefusal(403, undefined), false);
  // As served live: a comment names a captcha the page does not have (hls-dhs-dss.ch, 2026-12-23).
  assert.equal(flatRefusal(403, `${block}<div class="cf-section cf-highlight"><span class="cf-no-screenshot error"></span></div><!-- /.captcha-container -->`), true);
  assert.equal(flatRefusal(403, `<div class="cf-captcha-container"><div class="h-captcha"></div>${block}</div>`), false);
  assert.equal(flatRefusal(403, `<div class="cf-captcha-container"><form id="challenge-form"></form>${block}</div>`), false);
  assert.equal(flatRefusal(403, '<title>Access Denied</title>'), false, 'unsure: keep waiting');
  for (const m of ['<script>window._cf_chl_opt={}</script>', '<div class="cf-turnstile"></div>', '<div class="g-recaptcha"></div>'])
    assert.equal(flatRefusal(403, block + m), false, m);
});

test('DRIFT GUARD: both capture modes agree on every walled state (shared wallUp corpus)', () => {
  const loginUrl = 'https://docs.example.com/guide';
  for (const [url, title] of WALLED) {
    assert.equal(wallUp(url, title), true, `wallUp missed a wall: ${title} @ ${url}`);
    // Challenge mode must not complete...
    assert.equal(challengeCleared(url, loginUrl, title), false, `challenge mode completed on a wall: ${title}`);
    // ...and neither may login mode, which composes the same predicate. A page that
    // navigated away but still shows a wall is NOT a finished login.
    assert.equal(
      leftLoginPage(url, 'https://docs.example.com/login') && !wallUp(url, title),
      false,
      `login mode completed on a wall: ${title}`,
    );
  }
  // A cleared page is cleared for both modes.
  assert.equal(wallUp('https://docs.example.com/guide', 'Getting Started'), false);
});

test('challenge: cleared only when the markers vanish on the SAME url (a solve never navigates away)', () => {
  const walled = 'https://docs.example.com/guide';
  // The wall is still up — every one of these must keep waiting.
  assert.equal(challengeCleared(walled, walled, 'Just a moment...'), false);
  assert.equal(challengeCleared(walled, walled, 'Attention Required! | Cloudflare'), false);
  assert.equal(challengeCleared(walled, walled, 'Verifying you are human'), false);
  // A blank title is the challenge shell mid-load, not a cleared page.
  assert.equal(challengeCleared(walled, walled, ''), false);
  assert.equal(challengeCleared(walled, walled, '   '), false);
  // Parked on a dedicated challenge path → still walled, whatever the title says.
  assert.equal(challengeCleared('https://docs.example.com/cdn-cgi/challenge-platform/x', walled, 'Guide'), false);
  assert.equal(challengeCleared('https://www.google.com/sorry/index', 'https://www.google.com/search?q=x', 'Google'), false);
  // Another tab the human opened proves nothing about our wall.
  assert.equal(challengeCleared('https://mail.example.com/inbox', walled, 'Inbox'), false);
  // Cleared: same host, real title, no challenge path — the whole point of the mode.
  assert.equal(challengeCleared(walled, walled, 'Getting Started — Example Docs'), true);
  // Query/fragment churn on the same page still counts as cleared.
  assert.equal(challengeCleared(walled + '?ref=1', walled, 'Getting Started'), true);
  // A clear that lands one redirect away on the same site still counts (atergolupi.com,
  // 2026-11-08: the apex redirects to www, and the exact-host test never cleared).
  assert.equal(challengeCleared('https://www.atergolupi.com/', 'https://atergolupi.com/', 'Ater Go Lupi'), true);
  assert.equal(challengeCleared('https://atergolupi.com/', 'https://www.atergolupi.com/', 'Ater Go Lupi'), true);
  // ...but a different site, or a lookalike that merely ends in the same letters, does not.
  assert.equal(challengeCleared('https://www.example.org/', 'https://atergolupi.com/', 'Example'), false);
  assert.equal(challengeCleared('https://notatergolupi.com/', 'https://atergolupi.com/', 'Lookalike'), false);
  assert.equal(challengeCleared('http://127.0.0.1:9/x', 'http://127.0.0.1:8/x', 'Other port'), false);
  // Garbage in never reads as success.
  assert.equal(challengeCleared('not a url', walled, 'Guide'), false);
  // eBay's "SORRY" page is still the wall, on the very url it walled; a page that
  // only mentions an error page in a longer title is not.
  const ebay = 'https://www.ebay.com/sch/i.html?_nkw=lamp';
  assert.equal(challengeCleared(ebay, ebay, 'Error Page'), false);
  assert.equal(challengeCleared(ebay, ebay, 'lamp | eBay'), true);
  assert.equal(challengeCleared(walled, walled, 'How to write a 404 error page — Example Docs'), true);
});

// Reddit, 2026-12-03: its 403 "blocked by network security" page has a title in no wall
// list, so a window called it cleared on title alone and saved a jar with no clearance.
// The read-out judges the page with web_fetch's own classifier (DIAGNOSIS §4).
test('challenge: a 403 or 429 with nothing to solve is the real Chrome refused; a CAPTCHA keeps waiting', () => {
  const page = '<html><head><title>Guide</title></head><body><p>' + 'Real text. '.repeat(200) + '</p></body></html>';
  assert.equal(challengeVerdict(200, page, 'Real text. '.repeat(200)), 'cleared');
  // Title-clean (it would pass challengeCleared), yet the real browser was refused.
  assert.equal(challengeCleared('https://docs.example.com/guide', 'https://docs.example.com/guide', 'Blocked'), true);
  assert.equal(challengeVerdict(403, ODD_TITLE_403, "You've been blocked by network security."), 'blocked');
  assert.equal(challengeVerdict(429, ODD_TITLE_403, ''), 'rate-limited');
  // A CAPTCHA served as a 403 under an ordinary title (DataDome's shape): still a wall to solve.
  assert.equal(challengeVerdict(403, CAPTCHA_403, 'Please verify you are human.'), 'wall');
  // A 200 page that still shows challenge prose is not cleared either.
  assert.equal(challengeVerdict(200, CAPTCHA_403, 'Please verify you are human.'), 'wall');
});

// engineering-security O2 review, F2: a read-out whose reads failed decides nothing. A
// failed content() during a solve's reload used to read as a refusal (window closed, 7-day
// record), and a failed status read as a 200 (a worthless jar saved).
test('challenge read-out: a failed or spoofed read is a wall, read again; never blocked, never cleared', () => {
  const url = 'https://docs.example.com/guide';
  const page = '<html><head><title>Guide</title></head><body><p>' + 'Real text. '.repeat(200) + '</p></body></html>';
  assert.equal(readOutVerdict(200, page, url), 'cleared');
  assert.equal(readOutVerdict(403, ODD_TITLE_403, url), 'blocked');
  assert.equal(readOutVerdict(429, ODD_TITLE_403, url), 'rate-limited');
  // The status read failed, or the page's main world rewrote performance.
  for (const status of [undefined, 0, null, '403', '200', 403.5, 99, 600, 1e9, NaN, { s: 403 }]) {
    assert.equal(readOutVerdict(status, page, url), 'wall', `status ${String(status)}`);
    assert.equal(readOutVerdict(status, ODD_TITLE_403, url), 'wall', `status ${String(status)}`);
  }
  // content() failed (the solve is reloading the page).
  assert.equal(readOutVerdict(403, undefined, url), 'wall');
  assert.equal(readOutVerdict(200, undefined, url), 'wall');
  // A clean 200 page still on eBay's challenge path is no clearance, whatever it says (ebay.de, 2026-12-04).
  const splash = 'https://www.ebay.de/splashui/challenge?ap=1&appName=orch';
  assert.equal(readOutVerdict(200, page, splash), 'wall');
  assert.equal(challengeCleared(splash, 'https://www.ebay.de/itm/336205838302', 'eBay'), false);
});

// engineering-security O2 re-review (carried into O3): the status and the HTML were two reads, so a
// solve's reload between them paired the old 403 with the new page (a false 'blocked').
test('challenge read-out: status and HTML come from ONE evaluate, and only a well-formed pair is read', () => {
  assert.deepEqual(parseReadOut([403, '<html></html>']), { status: 403, html: '<html></html>' });
  assert.deepEqual(parseReadOut([200, { toString: () => 'x' }]), { status: 200, html: undefined });
  for (const bad of [undefined, null, '<html>', [403], [403, '<a>', 'extra'], { 0: 403, 1: '<a>' }]) {
    assert.deepEqual(parseReadOut(bad), { status: undefined, html: undefined }, JSON.stringify(bad));
  }
  assert.match(READ_OUT_EXPR, /^\[performance\.getEntriesByType\('navigation'\)\[0\]\?\.responseStatus, /);
  assert.match(READ_OUT_EXPR, /outerHTML/);
});

// engineering-security O2 review, 3e3: the url/title key is the page's to change, so the
// gap between read-outs (CDP attaches) is bounded whatever the page does.
test('challenge read-out: at most one attach per MIN_READOUT_GAP_MS, and the same page not for 30s', () => {
  assert.ok(MIN_READOUT_GAP_MS >= 5_000);
  const t0 = 1_000_000;
  assert.equal(readOutDue(undefined, 'a', t0), true);
  const last = { key: 'a', at: t0 };
  // A page that changes its title every second cannot drive an attach inside the gap.
  for (let dt = 0; dt < MIN_READOUT_GAP_MS; dt += 1000) assert.equal(readOutDue(last, `title-${dt}`, t0 + dt), false);
  assert.equal(readOutDue(last, 'b', t0 + MIN_READOUT_GAP_MS), true);
  // The same page is read again only after 30s.
  assert.equal(readOutDue(last, 'a', t0 + MIN_READOUT_GAP_MS), false);
  assert.equal(readOutDue(last, 'a', t0 + 30_000), true);
  // A read-out that found no page (key '') paces the next one too.
  assert.equal(readOutDue({ key: '', at: t0 }, 'a', t0 + 1000), false);
});

// Fixture (i), end to end: a real headless Chromium (scripts/fixtures/headless-chrome.mjs)
// stands in for the window's Chrome. No human, no press: the challenge capture decides alone.
const challengeCapture = (name, loginUrl) =>
  withHeadlessChrome(() =>
    sessionAttach({ name, loginUrl, attach: true, challenge: true, profile: 'temp', trust: 'stdio', timeoutMs: 30_000 }),
  );

test('challenge window: an odd-title 403 ends refusedInRealBrowser and saves nothing; a 429 is a rate limit; a real page saves', { skip: skipNoShebang }, async (t) => {
  const wall = await startWallServer();
  t.after(() => wall.close());
  const refused = await challengeCapture('wall-refused.test', `${wall.base}/odd-title/r/x/search.json`);
  assert.equal(refused.ok, false);
  assert.equal(refused.refusedInRealBrowser, 'blocked', refused.error);
  assert.match(refused.error, /refused that browser too/);
  assert.doesNotMatch(refused.error, /network security|127\.0\.0\.1/, 'server-authored only');
  assert.equal(fs.existsSync(refused.path), false, 'no clearance saved');
  const limited = await challengeCapture('wall-limited.test', `${wall.base}/rate/a.json`);
  assert.equal(limited.ok, false);
  assert.equal(limited.refusedInRealBrowser, 'rate-limited', limited.error);
  assert.equal(fs.existsSync(limited.path), false, 'no clearance saved');
  // The same window on a page that is really there still saves, as before.
  const cleared = await challengeCapture('wall-cleared.test', `${wall.base}/fine/`);
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(cleared.refusedInRealBrowser, undefined);
  assert.ok(fs.existsSync(cleared.path));
});

// 2026-12-23: two windows that sat open for hours with nothing left to do in them.
test('challenge window: an open PDF is cleared, and a vendor block page is a refusal', { skip: skipNoShebang }, async (t) => {
  const pdf =
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
  const srv = http.createServer((q, r) => {
    const port = q.headers.host.split(':')[1];
    if (q.url === '/moved') r.writeHead(302, { location: `http://files.site.localhost:${port}/paper.pdf`, 'set-cookie': 'cf_clearance=x; Path=/' }).end();
    else if (q.url === '/elsewhere') r.writeHead(302, { location: `http://files.site.localhost:${port}/page` }).end();
    else if (q.url === '/page') r.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'x=1' }).end('<!doctype html><title>Another page</title><p>hello</p>');
    else if (q.url === '/denied.xml') r.writeHead(403, { 'content-type': 'application/xml' }).end('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
    else if (q.url === '/paper.pdf') r.writeHead(200, { 'content-type': 'application/pdf', 'set-cookie': 'cf_clearance=x; Path=/' }).end(pdf);
    else r.writeHead(403, { 'content-type': 'text/html' }).end('<!doctype html><title>Attention Required! | Cloudflare</title><div id="cf-error-details"><h1>Sorry, you have been blocked</h1></div><!-- /.captcha-container -->');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const paper = await challengeCapture('wall-pdf.test', `${base}/paper.pdf`);
  assert.equal(paper.ok, true, paper.error);
  const blocked = await challengeCapture('wall-block.test', `${base}/blocked`);
  assert.equal(blocked.refusedInRealBrowser, 'blocked', blocked.error);
  assert.equal(fs.existsSync(blocked.path), false);
  const denied = await challengeCapture('wall-denied.test', `${base}/denied.xml`);
  assert.equal(denied.refusedInRealBrowser, 'blocked', denied.error);
  // media.suub.uni-bremen.de, 2026-12-23: the PDF opened on media-api., a sister host.
  const at = `http://www.site.localhost:${srv.address().port}`;
  const moved = await challengeCapture('wall-moved.test', `${at}/moved`);
  assert.equal(moved.ok, true, moved.error);
  assert.deepEqual(JSON.parse(fs.readFileSync(moved.path, 'utf8')).cookies.map((c) => c.domain), ['www.site.localhost'], 'only the walled host\'s cookies');
  // A web page there is not taken for the cleared one.
  const elsewhere = await withHeadlessChrome(() =>
    sessionAttach({ name: 'wall-elsewhere.test', loginUrl: `${at}/elsewhere`, attach: true, challenge: true, profile: 'temp', trust: 'stdio', timeoutMs: 9_000 }),
  );
  assert.equal(elsewhere.ok, false);
  assert.equal(elsewhere.timedOut, true, elsewhere.error);
});

// engineering-security review of 62194de, F1: a site scope taken from the host's last two
// labels can be a public suffix (x.github.io -> github.io, foo.example.co.uk -> co.uk), and
// a challenge save is bound into browser_* on its own. It keeps what the host is sent.
test('challenge save scope (F1): only cookies the walled host is sent, and only its own origins', () => {
  const state = {
    cookies: [
      { domain: 'victim.co.localhost', name: 'cf_clearance' }, // host-only, the host
      { domain: '.co.localhost', name: 'shared' },             // a Domain= parent: sent to the host
      { domain: 'bank.co.localhost', name: 'BANK' },           // a sibling under the suffix
      { domain: 'co.localhost', name: 'apex' },                // host-only on a parent: never sent
      { domain: '.victim.co.localhost', name: 'd' },
      { domain: 'api.victim.co.localhost', name: 'child' },    // a child host's own cookie
    ],
    origins: [{ origin: 'http://victim.co.localhost:8080' }, { origin: 'http://bank.co.localhost:8080' }, { origin: 'not a url' }],
  };
  const scoped = scopeToHost(state, 'victim.co.localhost');
  assert.deepEqual(scoped.cookies.map((c) => c.name).sort(), ['cf_clearance', 'd', 'shared']);
  assert.deepEqual(scoped.origins, [{ origin: 'http://victim.co.localhost:8080' }]);
  // A trailing dot is the same host, never a scope of `com.`.
  const dotted = scopeToHost({ cookies: [{ domain: '.example.com', name: 'cf' }, { domain: 'evil.com', name: 'x' }] }, 'www.example.com.');
  assert.deepEqual(dotted.cookies.map((c) => c.name), ['cf']);
  assert.deepEqual(scopeToHost({ cookies: [{ domain: 'y.github.io', name: 'o' }, { domain: 'x.github.io', name: 'm' }] }, 'x.github.io').cookies.map((c) => c.name), ['m']);
  assert.deepEqual(scopeToHost(state, ''), { cookies: [], origins: [] }, 'no host: nothing is kept');
});

test('challenge window (F1): the save never keeps a sibling site\'s cookie set in that window under a shared suffix', { skip: skipNoShebang }, async (t) => {
  const wall = await startWallServer();
  t.after(() => wall.close());
  const port = new URL(wall.base).port;
  const r = await challengeCapture('wall-victim.co.localhost', `http://victim.co.localhost:${port}/sibling/start`);
  assert.equal(r.ok, true, r.error);
  assert.equal(wall.hitsOn('/sibling/bank'), 1, 'the window did pass through the sibling, which set BANK');
  const saved = JSON.parse(fs.readFileSync(r.path, 'utf8'));
  const got = saved.cookies.map((c) => `${c.domain}|${c.name}`);
  assert.ok(got.includes('victim.co.localhost|cf_clearance'), got.join(', '));
  assert.ok(!saved.cookies.some((c) => c.name === 'BANK' || /bank/.test(c.domain)), `no sibling cookie: ${got.join(', ')}`);
  assert.ok(saved.origins.every((o) => new URL(o.origin).hostname === 'victim.co.localhost'), JSON.stringify(saved.origins));
});

test('challenge: clearanceSummary reports expiry, and WARNS when nothing was actually cleared', () => {
  const soon = Math.floor(Date.now() / 1000) + 1800; // a cf_clearance is minutes, not days
  const later = soon + 86_400;
  // Earliest clearance expiry wins — that is when the artifact really dies.
  const ok = clearanceSummary({
    cookies: [
      { name: 'cf_clearance', expires: later },
      { name: '__cf_bm', expires: soon },
      { name: 'unrelated', expires: 1 },
    ],
  });
  assert.equal(ok.expiresAt, new Date(soon * 1000).toISOString());
  assert.equal(ok.warning, undefined);
  // A capture with no clearance cookie "succeeded" but is empty — must not pass silently.
  const none = clearanceSummary({ cookies: [{ name: 'lang', expires: later }] });
  assert.equal(none.expiresAt, undefined);
  assert.match(none.warning, /no clearance cookie/i);
  assert.match(clearanceSummary({}).warning, /no clearance cookie/i);
  // Playwright encodes a session cookie as expires:-1 — it dies with the browser we kill.
  const sess = clearanceSummary({ cookies: [{ name: 'cf_clearance', expires: -1 }] });
  assert.equal(sess.expiresAt, undefined);
  assert.match(sess.warning, /SESSION cookie/);
});

test('attach (profile:system): scopeStorageState keeps ONLY the login domain — never the whole cookie jar', () => {
  const state = {
    cookies: [
      { name: 'cf_clearance', domain: '.carsforsale.com' },
      { name: 'sess', domain: 'dealer.carsforsale.com' },
      { name: 'ga', domain: '.google.com' }, // unrelated site — must be dropped
      { name: 'ftsession', domain: '.ft.com' }, // unrelated site — must be dropped
    ],
    origins: [
      { origin: 'https://signin.carsforsale.com' },
      { origin: 'https://mail.google.com' }, // dropped
    ],
  };
  const scoped = scopeStorageState(state, 'carsforsale.com');
  const domains = scoped.cookies.map((c) => c.domain).sort();
  assert.deepEqual(domains, ['.carsforsale.com', 'dealer.carsforsale.com']);
  assert.equal(scoped.origins.length, 1);
  assert.equal(scoped.origins[0].origin, 'https://signin.carsforsale.com');
  // The privacy invariant: nothing from an unrelated site survives.
  assert.ok(!JSON.stringify(scoped).includes('google.com'));
  assert.ok(!JSON.stringify(scoped).includes('ft.com'));
});

test('session_status: fresh for a valid saved session', async () => {
  // Its own artifact, so this never depends on a capture test having run (or on win32, where they skip).
  writeArtifact('fresh-demo', { cookies: [{ name: 'sid', value: 'ok', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 86_400, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] });
  const s = await sessionStatus({ name: 'fresh-demo', probeUrl: `${base}/app`, loginIndicator: '/login' });
  assert.equal(s.state, 'fresh');
  // Live-path guard: a real probeUrl must NOT take the offline branch.
  assert.equal(s.check, undefined);
  assert.equal(s.artifact, undefined);
});

test('session_status: a bot wall is unreachable + walled, never fresh, and the jar is not rewritten', async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'walled.json');
  const jar = JSON.stringify({
    cookies: [{ name: 'sid', value: 'ok', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  });
  fs.writeFileSync(file, jar, { mode: 0o600 });
  const s = await sessionStatus({ name: 'walled', probeUrl: `${base}/walled` });
  assert.equal(s.state, 'unreachable');
  assert.equal(s.walled, true);
  assert.equal(fs.readFileSync(file, 'utf8'), jar, 'the captured jar is left exactly as it was');
});

// engineering-security i1 F2, the session_status half: the probe judged sign-in by the URL
// it landed on, so a chain through the site's sign-in step that came back to the page was
// 'fresh' and rolled its jar forward. Where it was sent on the way counts now.
test('session_status: a probe sent through a sign-in step and back is stale, and the jar is not rewritten', async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'hopstatus.json');
  const jar = JSON.stringify({
    cookies: [{ name: 'sid', value: 'ok', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [],
  });
  fs.writeFileSync(file, jar, { mode: 0o600 });
  const s = await sessionStatus({ name: 'hopstatus', probeUrl: `${base}/hopapp` });
  assert.equal(s.state, 'stale');
  assert.equal(fs.readFileSync(file, 'utf8'), jar, 'the captured jar is left exactly as it was');
});

const jarCookie = (name, value) => ({
  name,
  value,
  domain: '127.0.0.1',
  path: '/',
  expires: Math.floor(Date.now() / 1000) + 86_400,
  httpOnly: false,
  secure: false,
  sameSite: 'Lax',
});
const cookieValue = (state, name) => state.cookies.find((c) => c.name === name)?.value;

// eBay, 2026-11-23: every headless read re-minted the Akamai/Radware cookies, a read
// that came back as content wrote them over the human's, and the flagged ones were
// replayed from then on.
test('session_status write-back: auth rolls forward, bot-manager cookies stay the human\'s, the capture is kept once', async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'botjar.json');
  const jar = JSON.stringify({ cookies: [jarCookie('sid', 'ok'), jarCookie('bm_s', 'human')], origins: [] });
  fs.writeFileSync(file, jar, { mode: 0o600 });
  const s = await sessionStatus({ name: 'botjar', probeUrl: `${base}/botapp`, loginIndicator: '/login' });
  assert.equal(s.state, 'fresh');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cookieValue(after, 'roll'), '2', 'the refreshed auth cookie is written back');
  assert.equal(cookieValue(after, 'sid'), 'ok');
  assert.equal(cookieValue(after, 'bm_s'), 'human', 'a saved bot-manager cookie is never replaced');
  assert.equal(cookieValue(after, '_abck'), undefined, 'nor is one the headless read was handed added');
  const human = `${file}.human`;
  assert.equal(fs.readFileSync(human, 'utf8'), jar, 'the human capture is kept before the first write-back');
  assertOwnerOnly(human);
  // The second read rolls the file again but keeps the FIRST copy, and reads in the
  // same profile: its localStorage carried over.
  await sessionStatus({ name: 'botjar', probeUrl: `${base}/botapp`, loginIndicator: '/login' });
  assert.equal(fs.readFileSync(human, 'utf8'), jar);
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cookieValue(again, 'bm_s'), 'human');
  const visits = again.origins.find((o) => o.origin === base)?.localStorage.find((i) => i.name === 'visits')?.value;
  assert.equal(visits, '2');
  assert.ok(
    fs.existsSync(path.join(process.env.E2E_PROOF_MCP_READ_PROFILES, 'botjar', '.pwmcp-session-seed')),
    'read in its own persistent read profile',
  );
});

test('session_status: a re-capture replaces the profile\'s storage, and concurrent probes take turns', async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'botjar.json');
  // A new capture: different cookies and a localStorage of its own.
  const recaptured = {
    cookies: [jarCookie('sid', 'ok'), jarCookie('bm_s', 'human2')],
    origins: [{ origin: base, localStorage: [{ name: 'visits', value: '40' }] }],
  };
  fs.writeFileSync(file, JSON.stringify(recaptured), { mode: 0o600 });
  const both = await Promise.all([
    sessionStatus({ name: 'botjar', probeUrl: `${base}/botapp`, loginIndicator: '/login' }),
    sessionStatus({ name: 'botjar', probeUrl: `${base}/botapp`, loginIndicator: '/login' }),
  ]);
  assert.deepEqual(both.map((s) => s.state), ['fresh', 'fresh']);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cookieValue(after, 'bm_s'), 'human2');
  const visits = after.origins.find((o) => o.origin === base)?.localStorage.find((i) => i.name === 'visits')?.value;
  assert.equal(visits, '42', 'the new capture\'s storage, then one visit per probe, one probe at a time');
});

test('session_status: a read profile another process holds falls back to an ephemeral read', { skip: IS_WIN32 && 'POSIX SingletonLock symlink' }, async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'held.json');
  fs.writeFileSync(file, JSON.stringify({ cookies: [jarCookie('sid', 'ok')], origins: [] }), { mode: 0o600 });
  const dir = path.join(process.env.E2E_PROOF_MCP_READ_PROFILES, 'held');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A live lock, as a running Chrome leaves it: "<host>-<pid>" of a process that exists.
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(dir, 'SingletonLock'));
  try {
    const s = await sessionStatus({ name: 'held', probeUrl: `${base}/botapp`, loginIndicator: '/login' });
    assert.equal(s.state, 'fresh');
    assert.equal(fs.existsSync(path.join(dir, '.pwmcp-session-seed')), false, 'the held profile was not touched');
    assert.equal(cookieValue(JSON.parse(fs.readFileSync(file, 'utf8')), 'roll'), '2', 'the ephemeral read still wrote back');
  } finally {
    fs.rmSync(path.join(dir, 'SingletonLock'), { force: true });
  }
});

test('a new capture drops the copy kept of the last one', { skip: skipNoShebang }, async () => {
  const human = `${sessionFilePath('demo')}.human`;
  fs.writeFileSync(human, '{"cookies":[],"origins":[]}', { mode: 0o600 });
  const r = await humanCapture('demo');
  assert.equal(r.ok, true, r.error ?? 'login ok');
  assert.equal(fs.existsSync(human), false);
});

test('session_status: missing when no file exists', async () => {
  const s = await sessionStatus({ name: 'nope', probeUrl: `${base}/app` });
  assert.equal(s.state, 'missing');
  assert.equal(s.check, undefined);
});

test('session_status: stale when the saved session has no valid cookie', async () => {
  const stalePath = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'staley.json');
  fs.writeFileSync(stalePath, JSON.stringify({ cookies: [], origins: [] }));
  const s = await sessionStatus({ name: 'staley', probeUrl: `${base}/app`, loginIndicator: '/login' });
  assert.equal(s.state, 'stale');
});

test('session_status: unreachable when the probe cannot complete (not stale)', async () => {
  // .invalid is reserved (RFC 2606): resolution always fails, no external network.
  writeArtifact('unreachable-demo', { cookies: [{ name: 'sid', value: 'ok', domain: '127.0.0.1', path: '/', expires: Math.floor(Date.now() / 1000) + 86_400, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] });
  const s = await sessionStatus({ name: 'unreachable-demo', probeUrl: 'http://nonexistent.invalid/' });
  assert.equal(s.state, 'unreachable');
});

test('session_status: stale (recapture) for a corrupt storageState file', async () => {
  const corruptPath = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'corrupt.json');
  fs.writeFileSync(corruptPath, 'not json');
  const s = await sessionStatus({ name: 'corrupt', probeUrl: `${base}/app` });
  assert.equal(s.state, 'stale');
});

// ── session_status OFFLINE artifact verdict (no browser, no network) ──────────
// The name-only call answers "do I already have access?" from the stored file
// alone, so a headless agent stops proposing a headed login for access it has.

const HOUR = 3600;
const SOON = Math.floor(Date.now() / 1000) + HOUR; // Unix SECONDS, as storageState records it

function writeArtifact(name, state) {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, `${name}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state));
  return file;
}

writeArtifact('offline-ok', {
  cookies: [
    { name: 'sid', value: 'TOP-SECRET-COOKIE-VALUE', domain: '.app.example.com', path: '/', expires: SOON + HOUR },
    { name: 'csrf', value: 'ANOTHER-SECRET', domain: 'example.com', path: '/', expires: SOON },
  ],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'tok', value: 'SECRET-LOCALSTORAGE' }] }],
});

test('session_status offline: reports present, covered domains, login expiry', async () => {
  const s = await sessionStatus({ name: 'offline-ok' });
  assert.equal(s.state, 'present'); // never 'fresh' — only a live probe can know that
  assert.equal(s.check, 'artifact');
  assert.deepEqual(s.artifact.domains, ['example.com']);
  assert.deepEqual(s.artifact.origins, ['https://app.example.com']);
  assert.equal(s.artifact.cookieCount, 2);
  assert.equal(s.artifact.sessionCookies, 0);
  // The sid's, not the earlier csrf's: a pre-login cookie is not the login (summariseArtifact).
  assert.equal(s.artifact.expiresAt, new Date((SOON + HOUR) * 1000).toISOString());
  assert.equal(s.artifact.expiryIgnored, 1);
  assert.equal(s.artifact.expired, false);
});

// eBay, 2026-11-24: a good login read expired:true three hours after capture, because
// the earliest of its 79 cookies was hCaptcha's 30-minute __cf_bm, with eBay's own
// 30-minute utag_main__* / cto_session behind it.
test('session_status offline: short-lived bot and tracker cookies do not expire a good login', async () => {
  const PAST = Math.floor(Date.now() / 1000) - HOUR;
  const YEAR = Math.floor(Date.now() / 1000) + 365 * 24 * HOUR;
  writeArtifact('offline-ebay-shape', {
    cookies: [
      { name: '__cf_bm', value: 'V', domain: '.hcaptcha.com', path: '/', expires: PAST },
      { name: 'utag_main__ss', value: 'V', domain: '.ebay.com', path: '/', expires: PAST },
      { name: 'cto_session', value: 'V', domain: '.ebay.com', path: '/', expires: PAST },
      { name: 'ak_bmsc', value: 'V', domain: '.ebay.com', path: '/', expires: SOON },
      { name: 's', value: 'V', domain: '.ebay.com', path: '/', expires: -1 },
      { name: 'ebaysid', value: 'V', domain: '.ebay.com', path: '/', expires: YEAR },
    ],
    origins: [],
  });
  const s = await sessionStatus({ name: 'offline-ebay-shape' });
  assert.equal(s.artifact.expired, false);
  assert.equal(s.artifact.expiresAt, new Date(YEAR * 1000).toISOString());
  assert.equal(s.artifact.expiryIgnored, 3, '__cf_bm, utag_main__ss, ak_bmsc');
  assert.equal(s.artifact.sessionCookies, 1);
  assert.equal(s.artifact.expiryNote, undefined);
});

test('session_status offline: a login whose own cookies are all past reads expired, whatever bots and trackers say', async () => {
  const PAST = Math.floor(Date.now() / 1000) - HOUR;
  const YEAR = Math.floor(Date.now() / 1000) + 365 * 24 * HOUR;
  writeArtifact('offline-login-gone', {
    cookies: [
      { name: 'auth_token', value: 'V', domain: 'gone.test', path: '/', expires: PAST - HOUR },
      { name: 'prefs', value: 'V', domain: 'gone.test', path: '/', expires: PAST },
      { name: '_ga', value: 'V', domain: '.gone.test', path: '/', expires: YEAR },
      { name: 'bm_s', value: 'V', domain: '.gone.test', path: '/', expires: YEAR },
    ],
    origins: [],
  });
  const s = await sessionStatus({ name: 'offline-login-gone' });
  assert.equal(s.artifact.expired, true);
  assert.equal(s.artifact.expiresAt, new Date(PAST * 1000).toISOString(), 'the latest of the login cookies');
  assert.equal(s.artifact.expiryIgnored, 2);
});

test('session_status offline: a jar of bot cookies only has no login expiry, and says why', async () => {
  writeArtifact('offline-bot-only', {
    cookies: [
      { name: 'cf_clearance', value: 'V', domain: '.botonly.test', path: '/', expires: 1_000_000 },
      { name: '_abck', value: 'V', domain: '.botonly.test', path: '/', expires: SOON },
    ],
    origins: [],
  });
  const s = await sessionStatus({ name: 'offline-bot-only' });
  assert.equal(s.artifact.expiresAt, null);
  assert.equal(s.artifact.expired, false);
  assert.equal(s.artifact.expiryIgnored, 2);
  assert.match(s.artifact.expiryNote, /bot-manager/);
  assert.doesNotMatch(s.artifact.expiryNote, /session cookies only/);
});

test('session_status offline: missing artifact is a clean verdict, not a throw', async () => {
  const s = await sessionStatus({ name: 'no-such-session-anywhere' });
  assert.equal(s.state, 'missing');
  assert.equal(s.check, 'artifact');
  assert.equal(s.artifact, undefined);
});

test('session_status offline: corrupt artifact reads stale (recapture), echoes nothing', async () => {
  fs.writeFileSync(path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'offline-corrupt.json'), '{ not json');
  const s = await sessionStatus({ name: 'offline-corrupt' });
  assert.equal(s.state, 'stale');
  assert.equal(s.check, 'artifact');
  assert.ok(!JSON.stringify(s).includes('not json'));
});

test('session_status offline: coverage matches the artifact domains (sessionAllowsUrl semantics)', async () => {
  const { sessionAllowsUrl } = await import('../dist/exfil.js');
  const state = JSON.parse(
    fs.readFileSync(path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'offline-ok.json'), 'utf8'),
  );
  const s = await sessionStatus({ name: 'offline-ok' });
  // Covered: the artifact's own registrable domain, including a subdomain of it.
  assert.ok(s.artifact.domains.includes('example.com'));
  assert.equal(sessionAllowsUrl(state, 'https://app.example.com/x'), true);
  // NOT covered: an unrelated host must be absent from the listing and refused.
  assert.ok(!s.artifact.domains.includes('evil.test'));
  assert.equal(sessionAllowsUrl(state, 'https://evil.test/x'), false);
});

test('session_status offline: a session cookie reports "no fixed expiry", never -1', async () => {
  writeArtifact('offline-sessioncookie', {
    cookies: [{ name: 'sid', value: 'V', domain: 'sessiononly.test', path: '/', expires: -1 }],
    origins: [],
  });
  const s = await sessionStatus({ name: 'offline-sessioncookie' });
  assert.equal(s.state, 'present');
  assert.equal(s.artifact.expiresAt, null); // NOT 1969 — -1 is "dies with the browser"
  assert.equal(s.artifact.sessionCookies, 1);
  assert.equal(s.artifact.expired, false);
  assert.match(s.artifact.expiryNote, /no fixed expiry/);
  assert.ok(!JSON.stringify(s.artifact).includes('-1')); // the raw sentinel never surfaces
});

test('session_status offline: an already-past expiry is flagged advisory, not "stale"', async () => {
  writeArtifact('offline-expired', {
    cookies: [{ name: 'sid', value: 'V', domain: 'old.test', path: '/', expires: 1_000_000 }],
    origins: [],
  });
  const s = await sessionStatus({ name: 'offline-expired' });
  // 'stale' is the live vocabulary for "the server rejected it"; offline we only
  // have capture-time metadata, and the keepalive rolls expiry forward server-side.
  assert.equal(s.state, 'present');
  assert.equal(s.artifact.expired, true);
});

test('session_status offline: no cookie or localStorage VALUE appears in the verdict', async () => {
  const s = await sessionStatus({ name: 'offline-ok' });
  const dumped = JSON.stringify(s);
  assert.ok(!dumped.includes('TOP-SECRET-COOKIE-VALUE'));
  assert.ok(!dumped.includes('ANOTHER-SECRET'));
  assert.ok(!dumped.includes('SECRET-LOCALSTORAGE'));
  assert.ok(!dumped.includes('"value"'));
});

test('session_status offline: does NOT write the artifact back (no keepalive path)', async () => {
  const file = path.join(process.env.E2E_PROOF_MCP_SESSIONS, 'offline-ok.json');
  const before = fs.readFileSync(file);
  await sessionStatus({ name: 'offline-ok' });
  assert.deepEqual(fs.readFileSync(file), before); // byte-identical: the live keepalive never ran
});

test('session_status handler: name-only, blank and whitespace probeUrl all go offline', async () => {
  const { callCustomTool } = await import('../dist/tools.js');
  for (const args of [
    { name: 'offline-ok' },
    { name: 'offline-ok', probeUrl: '' },
    { name: 'offline-ok', probeUrl: '   ' },
  ]) {
    const res = await callCustomTool('session_status', args);
    const verdict = JSON.parse(res.content[0].text);
    assert.equal(verdict.check, 'artifact', `expected offline branch for ${JSON.stringify(args)}`);
    assert.equal(verdict.state, 'present');
  }
});

test('session_status handler: a real probeUrl still takes the live branch', async () => {
  const { callCustomTool } = await import('../dist/tools.js');
  const res = await callCustomTool('session_status', { name: 'demo', probeUrl: `${base}/app`, loginIndicator: '/login' });
  const verdict = JSON.parse(res.content[0].text);
  assert.equal(verdict.check, undefined); // no offline marker ⇒ the probe ran
  assert.equal(verdict.state, 'fresh');
});

// ── credKeys / envFile auto-login: retired, refused before anything starts ───
// Retired 2026-11-28: every login is the human's, in a window. The schema still
// accepts both fields, so the call must reach a clear refusal rather than a
// validation error, and it must stop BEFORE a browser, a capture record or any read
// of the leftover secrets.env. Fake-chrome only for the attach case: nothing here
// needs PLAYWRIGHT_MCP_TEST_BROWSER, and nothing here can open a real window.

/** The refusal, the proof nothing started, and the proof the leftover file was neither echoed nor touched. */
function assertRetired(res, name) {
  assert.equal(res.isError, true, 'a refusal, not a silent default');
  const text = res.content.map((c) => c.text).join('\n');
  assert.match(text, /credKeys\/envFile auto-login is retired/);
  assert.match(text, /session_login\(\{name, loginUrl, headed:true\}\)/, 'it names the replacement');
  assert.match(text, /delete it yourself: it holds plaintext passwords/, 'it tells the human to delete the file');
  assert.equal(text, `Error: ${CREDKEYS_RETIRED}`, 'static text: nothing from the call or the file is in it');
  // The values in the temp secrets.env are demo / secret / wrong; "secret" may appear only inside the file's name.
  const bare = text.replaceAll('secrets.env', '');
  for (const value of ['DEMO_USER', 'demo', 'secret', 'wrong']) assert.ok(!bare.includes(value), `no secrets.env content (${value})`);
  assert.equal(captureProgress(name), undefined, 'no capture record: nothing was started');
  assert.ok(fs.existsSync(process.env.E2E_PROOF_MCP_SECRETS), 'the leftover secrets.env is never deleted by the server');
  assert.equal(fs.existsSync(sessionFilePath(name)), false, 'nothing saved');
}

test('retired: session_login with credKeys returns the retirement message before any browser launches', async () => {
  const name = 'retired-credkeys';
  assertRetired(
    await sessionLoginTool.handler({ name, loginUrl: `${base}/login`, credKeys: { user: 'DEMO_USER', pass: 'DEMO_PASS' } }, { trust: 'stdio' }),
    name,
  );
});

test('retired: session_login with envFile alone returns the retirement message before any browser launches', async () => {
  const name = 'retired-envfile';
  const envFile = path.join(TMP, 'project-creds.env');
  fs.writeFileSync(envFile, 'PROJ_PASS=hunter2-do-not-echo\n');
  const res = await sessionLoginTool.handler({ name, loginUrl: `${base}/login`, envFile }, { trust: 'stdio' });
  assertRetired(res, name);
  const text = res.content[0].text;
  assert.ok(!text.includes(envFile) && !text.includes('hunter2'), 'neither the envFile path nor its contents');
  assert.ok(fs.existsSync(envFile), 'and the envFile is left alone');
});

test('retired: credKeys is refused even beside a human mode (attach), before Chrome is spawned', { skip: skipNoShebang }, async () => {
  const name = 'retired-credkeys-attach';
  const prevPath = process.env.E2E_PROOF_MCP_CHROME_PATH;
  const report = path.join(TMP, `${name}.launch.json`);
  process.env.E2E_PROOF_MCP_CHROME_PATH = fileURLToPath(new URL('./fixtures/fake-chrome.mjs', import.meta.url));
  process.env.PWMCP_FAKE_CHROME_REPORT = report;
  try {
    assertRetired(
      await sessionLoginTool.handler(
        { name, loginUrl: `${base}/login`, attach: true, timeoutMs: 3000, credKeys: { user: 'DEMO_USER', pass: 'DEMO_PASS' } },
        { trust: 'stdio' },
      ),
      name,
    );
  } finally {
    if (prevPath === undefined) delete process.env.E2E_PROOF_MCP_CHROME_PATH;
    else process.env.E2E_PROOF_MCP_CHROME_PATH = prevPath;
    delete process.env.PWMCP_FAKE_CHROME_REPORT;
  }
  assert.equal(fs.existsSync(report), false, 'no Chrome was launched');
});

test('no unattended login: neither headed nor attach is an error pointing at headed:true, at the tool and in the engine', async () => {
  const name = 'not-headed';
  const res = await sessionLoginTool.handler({ name, loginUrl: `${base}/login` }, { trust: 'stdio' });
  assert.equal(res.isError, true);
  assert.equal(res.content[0].text, `Error: ${NOT_HEADED}`);
  assert.match(NOT_HEADED, /needs headed:true/);
  assert.equal(captureProgress(name), undefined, 'refused before a capture record');
  // A leftover successSignal/selectors from an old call does not turn it back on.
  const old = await sessionLoginTool.handler({ name, loginUrl: `${base}/login`, successSignal: 'h1', selectors: { user: '#u' } });
  assert.equal(old.content[0].text, `Error: ${NOT_HEADED}`);
  // The exported engine refuses too, before chromium.launch, whatever front door is used.
  await assert.rejects(sessionLogin({ name, loginUrl: `${base}/login` }), (err) => err.message === NOT_HEADED);
  assert.equal(fs.existsSync(sessionFilePath(name)), false);
});

// ── the human wait: no deadline, and what ends it instead ─────────────────────
// A human login has no honest duration (password only, password + TOTP, two SSO
// hops, a CAPTCHA mid-flow), so the 300s default was replaced rather than raised.
// Replaced, not merely lengthened, is what makes the END SIGNALS load-bearing:
// with no clock, a window that is gone and nothing noticing is a forever-hang.
// Everything below drives the injected seams — never a real timer.

test('resolveHumanWait: only the stdio surface gets an unbounded wait; an explicit timeoutMs still arms one', () => {
  // The tier rule. stdio is the LOCAL Claude Code process — a person is at this
  // display, so the window they opened is theirs to take as long as they need.
  assert.deepEqual(resolveHumanWait(undefined, 'stdio'), { deadline: 'none' });

  // No ToolContext is an unknown surface: it keeps the cap (fail closed).
  assert.equal(CAPPED_HUMAN_WAIT_MS, 300_000, 'the bounded default is unchanged where it still applies');
  assert.deepEqual(
    resolveHumanWait(undefined, undefined),
    { deadline: 'capped', ms: 300_000 },
    'an unknown surface must keep the 300s cap',
  );

  // THE OPT-IN CAP. Without this half a build that ignored timeoutMs entirely would
  // pass the row above: the caller who asks for a deadline must still get a real one,
  // on stdio as much as anywhere.
  assert.deepEqual(resolveHumanWait(2500, 'stdio'), { deadline: 'capped', ms: 2500 });
  assert.deepEqual(resolveHumanWait(2500, undefined), { deadline: 'capped', ms: 2500 });
  assert.deepEqual(resolveHumanWait(1, 'stdio'), { deadline: 'capped', ms: 1 });

  // Garbage asked for nothing, so the SURFACE decides — never Playwright's
  // "0 means forever", which would hand an unbounded wait to a capped surface.
  for (const junk of [0, -1, Number.NaN, Infinity, -Infinity]) {
    assert.deepEqual(resolveHumanWait(junk, undefined), { deadline: 'capped', ms: 300_000 }, `no surface, timeoutMs=${junk}`);
    assert.deepEqual(resolveHumanWait(junk, 'stdio'), { deadline: 'none' }, `stdio, timeoutMs=${junk}`);
  }
});

test('makeWindowClosedWatch: a closed window cancels, but an SSO popup must NOT', async () => {
  // Injected schedule: the grace is asserted as a NUMBER handed to the scheduler,
  // never waited out. graceMs stays the shipped default so a change to it is visible.
  const pending = [];
  const schedule = (fn, ms) => pending.push({ fn, ms });
  const run = () => {
    const due = pending.splice(0, pending.length);
    for (const p of due) p.fn();
  };

  // 1. The human closed the last window. Nothing is left to log in with → cancel.
  let pages = 1;
  const gone = makeWindowClosedWatch({ pagesOpen: () => pages, connected: () => true }, { schedule, message: 'closed-x' });
  pages = 0;
  gone.pageClosed();
  assert.equal(pending.length, 1, 'the decision is deferred by the grace, not taken inline');
  assert.equal(pending[0].ms, 3000, 'WINDOW_CLOSE_GRACE_MS');
  assert.equal(gone.cancelled(), false, 'not cancelled until the grace elapses');
  run();
  assert.equal(gone.cancelled(), true);
  await assert.rejects(gone.promise, (err) => {
    assert.ok(err instanceof LoginCancelledError, `named error, got ${err?.name}`);
    assert.equal(err.name, 'LoginCancelledError');
    assert.equal(err.message, 'closed-x');
    return true;
  });

  // 2. THE CASE THIS FEATURE EXISTS FOR. An identity provider opens a popup and
  // closes the original tab: a page closed, but a page is still OPEN. Cancelling
  // here would break the very SSO logins the unbounded wait was added to rescue.
  const sso = makeWindowClosedWatch({ pagesOpen: () => 1, connected: () => true }, { schedule, message: 'closed-sso' });
  sso.pageClosed();
  run();
  assert.equal(sso.cancelled(), false, 'an SSO popup must survive the original tab closing');
  // ...and it keeps surviving: a second hop closes another tab, one still open.
  sso.pageClosed();
  run();
  assert.equal(sso.cancelled(), false, 'still logging in after a second hop');
  // Only when the last one goes does it end.
  let ssoPages = 0;
  const ssoEnd = makeWindowClosedWatch({ pagesOpen: () => ssoPages, connected: () => true }, { schedule, message: 'closed-sso' });
  ssoEnd.pageClosed();
  run();
  assert.equal(ssoEnd.cancelled(), true, 'the last page closing does cancel');

  // 3. A disconnected browser cancels even while it still reports pages: nothing
  //    can complete after that, so waiting on it is the forever-hang.
  const dead = makeWindowClosedWatch({ pagesOpen: () => 2, connected: () => false }, { schedule });
  dead.pageClosed();
  run();
  assert.equal(dead.cancelled(), true, 'a disconnected browser is gone whatever it reports');
  await assert.rejects(dead.promise, /login cancelled: the window was closed/);

  // 4. The browser itself went away — no re-ask, it cannot come back.
  const bye = makeWindowClosedWatch({ pagesOpen: () => 5, connected: () => true }, { schedule });
  bye.browserGone();
  run();
  assert.equal(bye.cancelled(), true);

  // 5. Fires once. Two closes must not produce a second rejection to go unhandled.
  const once = makeWindowClosedWatch({ pagesOpen: () => 0, connected: () => true }, { schedule });
  once.pageClosed();
  once.browserGone();
  run();
  assert.equal(once.cancelled(), true);
  await assert.rejects(once.promise, /login cancelled/);
});

test('makeEndpointWatch: Chrome having EXITED cancels; a transient devtools miss never does', () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:40123'), { code: 'ECONNREFUSED' });
  const hangup = new Error('socket hang up');
  // What devtoolsJson actually throws on its own 4000ms read timeout, and what a
  // half-written /json/list body throws. Neither says the browser is gone: a busy
  // Chrome mid-navigation produces both, and treating them as gone would cancel a
  // LIVE login — with no deadline left, the wrong half of this split is fatal.
  const slow = new Error('devtools endpoint timeout');
  const garbage = new SyntaxError('Unexpected end of JSON input');
  assert.equal(devtoolsUnreachable(slow), false, 'a read timeout is a busy browser, not a dead one');
  assert.equal(devtoolsUnreachable(garbage), false, 'an unparseable body is not a dead browser');
  assert.equal(devtoolsUnreachable(refused), true);
  assert.equal(devtoolsUnreachable(hangup), true);

  // A transient miss, however often it repeats, never cancels — and it RESETS the
  // unreachable run, so alternating slow reads cannot accumulate into a cancel.
  const transient = makeEndpointWatch();
  for (let i = 0; i < 50; i += 1) {
    assert.equal(transient.failed(slow, false), false, `slow read #${i + 1} must not cancel`);
    assert.equal(transient.failed(garbage, false), false, `garbage read #${i + 1} must not cancel`);
  }
  assert.equal(transient.failed(refused, false), false, 'one refusal after a reset is still strike 1');

  // Unreachable reads need a RUN of DEVTOOLS_GONE_STRIKES: one refusal during
  // Chrome's own teardown of a tab is not proof.
  const flaky = makeEndpointWatch();
  assert.equal(flaky.failed(refused, false), false, 'strike 1');
  assert.equal(flaky.failed(refused, false), false, 'strike 2');
  assert.equal(flaky.failed(refused, false), true, 'strike 3 — gone on the endpoint\'s own evidence');

  // A success anywhere in the run clears it.
  const recovered = makeEndpointWatch();
  recovered.failed(refused, false);
  recovered.failed(refused, false);
  recovered.alive();
  assert.equal(recovered.failed(refused, false), false, 'the run restarted after a good read');
  assert.equal(recovered.failed(refused, false), false);
  assert.equal(recovered.failed(refused, false), true);

  // CHROME HAS EXITED: the child we spawned is gone AND the port refuses. One
  // strike is conclusive — this is what stops a closed window hanging forever.
  const exited = makeEndpointWatch();
  assert.equal(exited.failed(refused, true), true, 'exited child + refused port cancels at once');
  // But the ENDPOINT stays the authority: a launcher that execs and exits while the
  // browser lives on answers its reads, so a dead child alone is never a cancel.
  const wrapper = makeEndpointWatch();
  assert.equal(wrapper.failed(slow, true), false, 'a dead wrapper script with a live endpoint is not a cancel');
  assert.equal(wrapper.failed(garbage, true), false);

  // The other shape of gone: the endpoint answers while every window is closed.
  // A popup keeps the count >= 1, so it can never trip this.
  const windows = makeEndpointWatch();
  for (let i = 0; i < 40; i += 1) assert.equal(windows.targets(1), false, `one page open, poll ${i + 1}`);
  for (let i = 1; i <= 9; i += 1) assert.equal(windows.targets(0), false, `NO_TARGET_STRIKES not reached (${i})`);
  assert.equal(windows.targets(0), true, 'ten windowless polls — nothing left to log in with');
  // A single page reappearing resets it (an SSO popup arriving late).
  const late = makeEndpointWatch();
  for (let i = 0; i < 9; i += 1) late.targets(0);
  assert.equal(late.targets(1), false, 'a page came back');
  for (let i = 0; i < 9; i += 1) assert.equal(late.targets(0), false, `count restarted (${i + 1})`);
});

// ── attach mode end to end, against a fake DevTools endpoint ──────────────────
// attach mode's human wait speaks to the browser through /json/version and
// /json/list ONLY (passively — attaching mid-solve is what makes a managed
// challenge loop), so scripts/fixtures/fake-chrome.mjs is a faithful stand-in
// for the whole wait. It exercises the real handler, the real cancel/timeout
// decisions, the real capture registry and the real artifact path — with no
// browser, no display and no wall-clock guess. POSIX only: the spawn goes
// through the fixture's shebang.
const FAKE_CHROME = fileURLToPath(new URL('./fixtures/fake-chrome.mjs', import.meta.url));
const FAKE_LOGIN_URL = 'https://app.fake.test/login';

async function withFakeChrome(mode, fn) {
  const prevPath = process.env.E2E_PROOF_MCP_CHROME_PATH;
  const prevMode = process.env.PWMCP_FAKE_CHROME_MODE;
  process.env.E2E_PROOF_MCP_CHROME_PATH = FAKE_CHROME;
  process.env.PWMCP_FAKE_CHROME_MODE = mode;
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.E2E_PROOF_MCP_CHROME_PATH;
    else process.env.E2E_PROOF_MCP_CHROME_PATH = prevPath;
    if (prevMode === undefined) delete process.env.PWMCP_FAKE_CHROME_MODE;
    else process.env.PWMCP_FAKE_CHROME_MODE = prevMode;
  }
}

/** The tool result's JSON envelope (bindAndReport writes exactly one text block). */
const envelopeOf = (res) => JSON.parse(res.content[0].text.split('\n<untrusted')[0]);

const skipOnWin32 = IS_WIN32 ? 'POSIX only: win32 cannot exec the fixture\'s shebang' : false;

test(
  'attach + stdio: an UNBOUNDED wait still ends when the window is gone — cancelled, nothing saved, recoverable via session_status',
  { skip: skipOnWin32 },
  async () => {
    // trust:'stdio' with no timeoutMs is the unbounded wait. If the end signals did
    // not work this call could never return, so the test finishing at all is half the
    // assertion; the other half is that it ends as a CANCEL and leaves no artifact.
    const name = 'attach-cancelled';
    const file = sessionFilePath(name);
    await withFakeChrome('die', async () => {
      const pending = sessionLoginTool.handler(
        { name, loginUrl: FAKE_LOGIN_URL, attach: true },
        { trust: 'stdio' },
      );

      // The recovery path, observed IN FLIGHT: beginCapture runs before the first
      // await, so an agent whose call was cut short can poll session_status right
      // now and be told a login is still under way rather than that it failed.
      const inFlight = await sessionStatus({ name });
      assert.equal(inFlight.state, 'missing', 'nothing on disk yet — that is what an in-flight capture looks like');
      assert.equal(inFlight.capture?.state, 'waiting');
      assert.equal(inFlight.capture?.mode, 'attach');
      assert.equal(inFlight.capture?.endedAt, undefined, 'a waiting record has no end time');
      assert.match(inFlight.capture?.note ?? '', /IN PROGRESS/, 'and it says so in the server\'s own words');
      assert.match(inFlight.capture?.note ?? '', /never tell the user it failed/);

      const env = envelopeOf(await pending);
      assert.equal(env.ok, false);
      assert.equal(env.cancelled, true, 'a closed window is a CANCEL, not a timeout');
      assert.equal(env.mode, 'attach');
      assert.match(env.error, /^login cancelled: the Chrome window was closed/);
      assert.match(env.error, /waits as long as you need/, 'the remedy, not a shorter clock');
    });

    assert.equal(fs.existsSync(file), false, 'a cancelled capture must leave NO artifact behind');

    // ...and the record now says so, for the agent that comes back to poll.
    const after = await sessionStatus({ name });
    assert.equal(after.state, 'missing');
    assert.equal(after.capture?.state, 'cancelled');
    assert.ok(after.capture?.endedAt, 'a closed record carries an end time');
    assert.match(after.capture?.note ?? '', /closed the window before the login finished/);
    assert.equal(after.capture?.savedTo, undefined, 'nothing was saved, so nothing is claimed');
  },
);

test(
  'attach + stdio: an EXPLICIT timeoutMs still arms a real deadline, and ends as a timeout — not a cancel',
  { skip: skipOnWin32 },
  async () => {
    // The discriminating half of the tier rule at the handler boundary: a build that
    // dropped timeoutMs and always waited unbounded would hang here forever, and a
    // build that mistook a live-but-unfinished login for a closed window would report
    // `cancelled`. Neither is what the caller asked for.
    const name = 'attach-opt-in-cap';
    const started = Date.now();
    await withFakeChrome('alive', async () => {
      const env = envelopeOf(
        await sessionLoginTool.handler(
          { name, loginUrl: FAKE_LOGIN_URL, attach: true, timeoutMs: 3000 },
          { trust: 'stdio' },
        ),
      );
      assert.equal(env.ok, false);
      assert.notEqual(env.cancelled, true, 'a live endpoint with a page open was never cancelled');
      assert.match(env.error, /was not pressed before the timeout/);
    });
    assert.ok(Date.now() - started < 120_000, 'the opt-in cap bounded the wait');
    assert.equal(fs.existsSync(sessionFilePath(name)), false, 'a timed-out capture saves nothing either');
    assert.equal(captureProgress(name)?.state, 'failed', 'a timeout is a failure, not a cancel');
  },
);

test(
  'attach: an SSO popup that closes the original tab must NOT cancel the login',
  { skip: skipOnWin32 },
  async () => {
    // THE CASE THIS WHOLE ORDER EXISTS FOR, on the attach path. The identity provider
    // pops a consent window and closes the tab Chrome was launched with. A page is
    // still open, so the human is still logging in — a cancel here would break exactly
    // the long SSO logins the unbounded wait was added to rescue. It must run to the
    // caller's own deadline instead, and say so.
    const name = 'attach-sso-popup';
    await withFakeChrome('popup', async () => {
      const env = envelopeOf(
        await sessionLoginTool.handler(
          { name, loginUrl: FAKE_LOGIN_URL, attach: true, timeoutMs: 4000 },
          { trust: 'stdio' },
        ),
      );
      assert.notEqual(env.cancelled, true, 'the original tab closing is not an abandoned login');
      assert.doesNotMatch(env.error ?? '', /cancelled/, 'never a cancel while a page is open');
      assert.match(env.error ?? '', /was not pressed before the timeout/);
    });
  },
);

test(
  'runCapture: a throw BEFORE the engine\'s own try never strands the record at "waiting"',
  { skip: skipOnWin32 },
  async () => {
    // The few lines that run before sessionAttach's try (resolveAttachProfile ->
    // mkdtempSync) can throw, and a stranded 'waiting' record would tell every later
    // session_status "a capture is IN PROGRESS, never tell the user it failed" for the
    // life of the process. An unwritable temp dir is the cheapest way to make that
    // throw happen for real. os.tmpdir() reads these at call time.
    const name = 'attach-early-throw';
    const bogus = path.join(TMP, 'no-such-tmpdir', 'deeper');
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    await withFakeChrome('die', async () => {
      process.env.TMPDIR = bogus;
      process.env.TEMP = bogus;
      process.env.TMP = bogus;
      try {
        await assert.rejects(
          // profile:'temp': a login's default is now the dedicated profile, which never touches TMPDIR.
          sessionLoginTool.handler({ name, loginUrl: FAKE_LOGIN_URL, attach: true, profile: 'temp' }, { trust: 'stdio' }),
          /ENOENT|no such file/i,
          'the throw propagates untouched',
        );
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
    const rec = captureProgress(name);
    assert.equal(rec?.state, 'failed', 'the record must never be left claiming a login is under way');
    assert.ok(rec?.endedAt, 'and it is closed, with an end time');
    assert.match(rec?.note ?? '', /the capture failed/);
    assert.doesNotMatch(rec?.note ?? '', /IN PROGRESS/);
  },
);

/** Everything the module logged while `fn` ran. `log` is console.error (session.ts:54). */
async function captureLog(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.error = real;
  }
  return lines.join('\n');
}

test(
  'the tier rule reaches the HANDLER: the same call is unbounded on stdio and capped with no surface',
  { skip: skipOnWin32 },
  async () => {
    // resolveHumanWait being right is worth nothing if the handler does not hand it
    // the surface. Only the tool handler knows the surface, so this is where the
    // feature is either live or dead — and `ctx.trust` is the server's own value,
    // never a tool argument, so a caller cannot ask for the unbounded wait.
    //
    // The budget itself has no exported getter; sessionAttach announces it
    // (session.ts:1451, `if (w.wait.deadline === 'none')`), so the log line is the
    // observable. 'die' mode makes BOTH surfaces finish in about a second — the
    // capped one never reaches its 300s deadline, it is cancelled long before.
    await withFakeChrome('die', async () => {
      const onStdio = await captureLog(() =>
        sessionLoginTool.handler(
          { name: 'tier-stdio', loginUrl: FAKE_LOGIN_URL, attach: true },
          { trust: 'stdio' },
        ),
      );
      assert.match(onStdio, /no time limit/, 'stdio: a person is at this display — no deadline');

      // An unknown surface must never resolve to the permissive tier.
      const noCtx = await captureLog(() =>
        sessionLoginTool.handler({ name: 'tier-noctx', loginUrl: FAKE_LOGIN_URL, attach: true }),
      );
      assert.doesNotMatch(noCtx, /no time limit/, 'no surface at all must not grant an unbounded wait');
    });
  },
);

test('DRIFT GUARD: the unbounded wait is granted by the SURFACE only, and fails closed', () => {
  // Two ways this feature turns into a vulnerability by accident: a handler that
  // defaults an unknown surface to 'stdio' (permissive), or a second hard-coded
  // 300_000 that quietly re-imposes the deadline the tier rule removed.
  const src = fs.readFileSync(new URL('../src/tools/session.ts', import.meta.url), 'utf8');

  const humanHandlers = ['async function loginHandler', 'async function solveChallengeHandler'];
  for (const marker of humanHandlers) {
    // Bounded by code, not a fixed character count: loginHandler's own body, and
    // solveChallengeHandler through the engine entry it calls (solveChallenge).
    const at = src.indexOf(marker);
    const end = marker.endsWith('loginHandler') ? src.indexOf('\n}\n', at) : src.indexOf('export const sessionLoginTool');
    const body = src.slice(at, end);
    assert.match(body, /resolveHumanWait\([^)]*ctx\?\.trust\)/, `${marker} must hand the wait the server's own surface`);
    assert.doesNotMatch(body, /\?\? 'stdio'/, `${marker} must never default to the permissive tier`);
  }

  // The tier rule is the ONLY place the human budget is decided.
  assert.equal((src.match(/\?\? 300_000|\?\? 300000/g) ?? []).length, 0, 'no hard-coded human deadline survives');
  assert.equal(
    (src.match(/CAPPED_HUMAN_WAIT_MS = 300_000/g) ?? []).length,
    1,
    'one named constant, read only by resolveHumanWait',
  );

  // The HEADED engine consuming that budget. Unreachable behaviourally (a headed
  // window needs a display the gate has not got), so the wiring is pinned here:
  // the branch must take the resolved budget AND arm the end signal, because with
  // no deadline the watch is the only thing that can end the wait.
  // Bounded by code that exists: sessionLogin's own body, from its declaration to
  // the attach section that follows it. Both anchors are asserted, so a renamed
  // marker fails here instead of widening the slice to the rest of the file.
  const headedStart = src.indexOf('export async function sessionLogin(');
  const headedEnd = src.indexOf('// ── session_login (attach mode)', headedStart);
  assert.ok(headedStart > 0 && headedEnd > headedStart, 'both anchors of the headed engine exist');
  const headedArm = src.slice(headedStart, headedEnd);
  assert.ok(headedArm.length < 8000, `the slice is sessionLogin alone (${headedArm.length} chars)`);
  assert.match(headedArm, /if \(!opts\.headed\) throw new Error\(NOT_HEADED\)/, 'a non-headed call is refused before any launch');
  assert.ok(headedArm.indexOf('throw new Error(NOT_HEADED)') < headedArm.indexOf('chromium.launch('), 'and the refusal comes first');
  assert.doesNotMatch(headedArm, /page\.fill|getSecret|credKeys/, 'no form-fill path is left');
  // The headed engine cannot run on the gate (no display), so its save tail is pinned
  // here: the no-new-cookies proof, then the owner-only write the attach tests exercise.
  for (const step of ['newCookies(before, after)', 'prepareSessionsDir()', 'restrictCapturedArtifact(out)', 'dropHumanCapture(out)'])
    assert.ok(headedArm.includes(step), `sessionLogin still runs ${step}`);
  assert.match(headedArm, /opts\.wait \?\? resolveHumanWait\(opts\.timeoutMs, undefined\)/, 'headed takes the resolved budget, capped for a direct caller');
  assert.match(headedArm, /watchDrivenWindow\(/, 'and arms the window-close end signal');
  assert.match(headedArm, /waitForButton\(button, cancel, wait\)/, 'the wait is raced against the cancel');

  // Every attach poll loop counts PAGE targets only. Counting devtools/webview/
  // service-worker targets as pages would make a windowless Chrome look alive;
  // counting a popup as not-a-page would cancel an SSO login mid-flow.
  for (const marker of ['async function pollAttached(']) {
    const body = src.slice(src.indexOf(marker), src.indexOf(marker) + 2600);
    assert.match(body, /p\.type === 'page'/, `${marker} must filter page targets`);
    assert.match(body, /endpoint\.targets\(/, `${marker} must consult the shared endpoint watch`);
  }
});

test(
  'session_solve_challenge: a closed window cancels the SOLVE too, with its own wording and no artifact',
  { skip: skipOnWin32 },
  async () => {
    // The third human path. It is a thin front door over the SAME attach engine, so
    // the end signals are shared by construction — but the tool the user actually
    // calls has to say the right thing, and it must not leave a half-cleared
    // artifact behind any more than a login does.
    const name = 'challenge-cancelled';
    await withFakeChrome('die', async () => {
      const env = envelopeOf(
        await sessionSolveChallengeTool.handler({ name, url: FAKE_LOGIN_URL }, { trust: 'stdio' }),
      );
      assert.equal(env.ok, false);
      assert.equal(env.cancelled, true);
      assert.equal(env.mode, 'challenge', 'reported as a challenge, not a login');
      assert.match(env.error, /^challenge cancelled: the Chrome window was closed/);
      assert.match(env.error, /stay on the page until the tool reports the session saved/);
    });
    assert.equal(fs.existsSync(sessionFilePath(name)), false, 'nothing saved');
    const rec = captureProgress(name);
    assert.equal(rec?.state, 'cancelled');
    assert.equal(rec?.mode, 'challenge');
    assert.match(rec?.note ?? '', /Nothing was saved; start a new capture/);
  },
);

test('session_status reports a COMPLETED capture, so an abandoned call is still recoverable', { skip: skipNoShebang }, async () => {
  // The other half of the recovery path: the capture outlives the call that started
  // it, so an agent whose call was cut short must be able to learn it SUCCEEDED —
  // "poll session_status" is worthless if a finished capture leaves no record.
  const name = 'capture-saved';
  const res = await withHeadlessChrome(() =>
    sessionLoginTool.handler(
      { name, loginUrl: `${base}/autologin`, attach: true, profile: 'temp', timeoutMs: 30_000 },
      { trust: 'stdio' },
    ),
  );
  const env = envelopeOf(res);
  assert.equal(env.ok, true, env.error ?? 'login ok');

  const status = await sessionStatus({ name });
  assert.equal(status.capture?.state, 'saved');
  assert.equal(status.capture?.savedTo, sessionFilePath(name), 'the record names the artifact on disk');
  assert.ok(status.capture?.cookiesGained > 0, 'and how much it got');
  assert.ok(status.capture?.endedAt, 'closed, with an end time');
  assert.match(status.capture?.note ?? '', /COMPLETED and the session was saved, even if the tool call/);
  assert.doesNotMatch(status.capture?.note ?? '', /IN PROGRESS/);
  assert.ok(fs.existsSync(status.capture.savedTo), 'the claim is true');

  // Server-authored values only — session_status is exempt from the untrusted-content
  // marking, so a capture record must never carry page text or the caller's own URL.
  const blob = JSON.stringify(status.capture);
  assert.ok(!blob.includes(base), 'no caller URL in the record');
  assert.ok(!blob.includes('secret'), 'no credential value in the record');
});

// ── profile:'system' — which real Chrome profile is copied, and how ───────────
// Every test here points E2E_PROOF_MCP_CHROME_USER_DATA_DIR at a FIXTURE user-data-
// dir, so nothing in this block ever reads the host's real Chrome profiles.

// validateProfileDirectory, copyProfileEssentials, sqliteCopyIntact, DEFAULT_PROFILE_DIRECTORY
// and DatabaseSync are imported at the top of the file: see the note there.

/** A tiny Chrome-shaped cookie DB whose one row names the profile it came from. */
function fakeCookieDb(file, marker) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB)');
  db.prepare('INSERT INTO cookies VALUES (?, ?, ?)').run('.site.test', marker, Buffer.from('v11xxxx'));
  db.close();
}
const cookieMarker = (file) => {
  const db = new DatabaseSync(file);
  try {
    return db.prepare('SELECT name FROM cookies').get().name;
  } finally {
    db.close();
  }
};

/** A user-data-dir with two profiles, a Local State that last used ANOTHER one, and a live Chrome's lock. */
function fakeUserDataDir({ locked = true } = {}) {
  const udd = fs.mkdtempSync(path.join(TMP, 'udd-'));
  fs.writeFileSync(path.join(udd, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 6' } }));
  fakeCookieDb(path.join(udd, 'Default', 'Cookies'), 'from-default');
  fs.writeFileSync(path.join(udd, 'Default', 'Preferences'), '{"who":"default"}');
  fakeCookieDb(path.join(udd, 'Profile 1', 'Cookies'), 'from-profile-1');
  fs.writeFileSync(path.join(udd, 'Profile 1', 'Preferences'), '{"who":"p1"}');
  fs.writeFileSync(path.join(udd, 'Profile 1', 'History'), 'not an essential');
  fs.writeFileSync(path.join(udd, 'stray-file'), '');
  fs.mkdirSync(path.join(udd, 'Elsewhere'));
  if (!IS_WIN32) fs.symlinkSync(path.join(udd, 'Elsewhere'), path.join(udd, 'Linked'));
  if (locked) fs.writeFileSync(path.join(udd, 'SingletonLock'), ''); // the user's Chrome is RUNNING
  return udd;
}

async function withUserDataDir(udd, fn) {
  const prev = process.env.E2E_PROOF_MCP_CHROME_USER_DATA_DIR;
  process.env.E2E_PROOF_MCP_CHROME_USER_DATA_DIR = udd;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.E2E_PROOF_MCP_CHROME_USER_DATA_DIR;
    else process.env.E2E_PROOF_MCP_CHROME_USER_DATA_DIR = prev;
  }
}

/**
 * Run `fn` with os.tmpdir() pointed at a private, empty dir (it reads the env at call
 * time), and return the pwmcp-attach-* copies left in it afterwards. Private, so a
 * concurrently running test file's captures can never show up here.
 */
async function leftoverAttachDirs(fn) {
  const priv = fs.mkdtempSync(path.join(TMP, 'tmpdir-'));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = priv;
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return fs.readdirSync(priv).filter((n) => n.startsWith('pwmcp-attach-'));
}

test('validateProfileDirectory: one plain folder directly in the user-data-dir, nothing else', () => {
  const udd = fakeUserDataDir();
  assert.equal(DEFAULT_PROFILE_DIRECTORY, 'Default');
  assert.equal(validateProfileDirectory(udd, 'Default'), path.join(udd, 'Default'));
  assert.equal(validateProfileDirectory(udd, 'Profile 1'), path.join(udd, 'Profile 1'));
  const refused = [
    ['', /non-empty/],
    ['   ', /non-empty/],
    [undefined, /non-empty/],
    [7, /non-empty/],
    ['.', /single folder name/],
    ['..', /single folder name/],
    ['../Default', /single folder name/],
    ['Default/..', /single folder name/],
    ['Profile 1/Cookies', /single folder name/],
    ['..\\Default', /single folder name/], // a Windows separator is refused on every OS
    ['/etc', /single folder name/],
    [path.join(udd, 'Default'), /single folder name/], // absolute, even when it exists
    ['C:\\Users', /single folder name/],
    ['C:', /single folder name/],
    ['Default\0', /single folder name/],
    ['x'.repeat(200), /too long/],
    ['Profile 9', /no such profile folder/],
    ['stray-file', /not a plain profile folder/],
  ];
  if (!IS_WIN32) refused.push(['Linked', /not a plain profile folder/]); // a symlink, even to a real dir
  for (const [name, why] of refused)
    assert.throws(() => validateProfileDirectory(udd, name), why, `must refuse ${JSON.stringify(name)}`);
  // The refusal never enumerates the user's real profiles.
  try {
    validateProfileDirectory(udd, 'Profile 9');
  } catch (err) {
    assert.doesNotMatch(err.message, /Profile 1|Default"/);
  }
});

test('copyProfileEssentials: copies ONLY the chosen profile, under its own name, while Chrome holds the lock', async () => {
  const udd = fakeUserDataDir({ locked: true });
  const dst = fs.mkdtempSync(path.join(TMP, 'copy-'));
  await copyProfileEssentials(udd, dst, 'Profile 1');
  assert.equal(cookieMarker(path.join(dst, 'Profile 1', 'Cookies')), 'from-profile-1');
  assert.equal(fs.readFileSync(path.join(dst, 'Profile 1', 'Preferences'), 'utf8'), '{"who":"p1"}');
  assert.ok(fs.existsSync(path.join(dst, 'Local State')), 'Local State rides along so the cookies still decrypt');
  assert.equal(fs.existsSync(path.join(dst, 'Default')), false, 'another profile\'s cookies never come along');
  assert.equal(fs.existsSync(path.join(dst, 'SingletonLock')), false, 'the live Chrome\'s lock is never copied');
  assert.equal(fs.existsSync(path.join(dst, 'Profile 1', 'History')), false, 'essentials only');
  // The default is Default.
  const dst2 = fs.mkdtempSync(path.join(TMP, 'copy-'));
  await copyProfileEssentials(udd, dst2);
  assert.equal(cookieMarker(path.join(dst2, 'Default', 'Cookies')), 'from-default');
  // The engine re-validates on its own: a traversal never reaches a path.
  await assert.rejects(copyProfileEssentials(udd, dst2, '../x'), /single folder name/);
});

test('copyProfileEssentials: a torn/corrupt cookie DB fails LOUDLY after retries — never launched on', async () => {
  const udd = fakeUserDataDir();
  const live = path.join(udd, 'Profile 1', 'Cookies');
  // What a copy taken mid-write looks like: a header, then garbage where pages should be.
  fs.writeFileSync(live, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 0xab)]));
  assert.equal(await sqliteCopyIntact(live), false, 'the integrity check sees the damage');
  const dst = fs.mkdtempSync(path.join(TMP, 'copy-'));
  await assert.rejects(copyProfileEssentials(udd, dst, 'Profile 1'), /could not take a consistent copy of Chrome's Profile 1\/Cookies after 5 tries/);
  // ...and a whole DB, journal sidecar included, passes.
  fakeCookieDb(path.join(udd, 'Default', 'Cookies2'), 'ok');
  assert.equal(await sqliteCopyIntact(path.join(udd, 'Default', 'Cookies2')), true);
});

test(
  'profile:system: runs WHILE the real Chrome holds its lock, copies the named profile, and opens it by name',
  { skip: skipOnWin32 },
  async () => {
    const udd = fakeUserDataDir({ locked: true });
    const report = path.join(TMP, 'fake-chrome-report.json');
    const run = async (extra) => {
      fs.rmSync(report, { force: true });
      process.env.PWMCP_FAKE_CHROME_REPORT = report;
      try {
        return envelopeOf(
          await withUserDataDir(udd, () =>
            withFakeChrome('die', () =>
              sessionLoginTool.handler(
                { name: 'sys-profile', loginUrl: FAKE_LOGIN_URL, attach: true, profile: 'system', ...extra },
                { trust: 'stdio' },
              ),
            ),
          ),
        );
      } finally {
        delete process.env.PWMCP_FAKE_CHROME_REPORT;
      }
    };

    let env;
    const left1 = await leftoverAttachDirs(async () => {
      env = await run({ profileDirectory: 'Profile 1' });
    });
    assert.deepEqual(left1, [], 'the copy is deleted afterwards');
    assert.doesNotMatch(env.error ?? '', /Chrome is running/, 'a running Chrome no longer blocks a COPY');
    assert.equal(env.cancelled, true, 'it got as far as launching and waiting for the human');
    const launched = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.ok(launched.argv.includes('--profile-directory=Profile 1'), 'Chrome is told which copied profile to open');
    assert.ok(launched.files.includes('Profile 1/Cookies'));
    assert.ok(launched.files.includes('Local State'));
    assert.ok(!launched.files.some((f) => f.startsWith('Default/')), 'only the chosen profile was copied');
    assert.ok(!launched.files.includes('SingletonLock'));

    // No profileDirectory → Default, named explicitly (the copied Local State last used "Profile 6").
    assert.deepEqual(await leftoverAttachDirs(() => run({})), []);
    const dflt = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.ok(dflt.argv.includes('--profile-directory=Default'));
    assert.ok(dflt.files.includes('Default/Cookies'));
  },
);

test('profile:<path> driven IN PLACE is still refused while a Chrome holds its lock', { skip: skipOnWin32 }, async () => {
  const udd = fakeUserDataDir({ locked: true });
  const env = envelopeOf(
    await withFakeChrome('die', () =>
      sessionLoginTool.handler({ name: 'path-profile', loginUrl: FAKE_LOGIN_URL, attach: true, profile: udd }, { trust: 'stdio' }),
    ),
  );
  assert.equal(env.ok, false);
  assert.match(env.error, /Chrome is running on .*driven in place/);
});

test('profileDirectory: refused at the handler — a clean tool error, no capture record, no temp dir', async () => {
  const udd = fakeUserDataDir();
  const left = await leftoverAttachDirs(() => withUserDataDir(udd, async () => {
    for (const [args, why] of [
      [{ profile: 'system', profileDirectory: '../Default' }, /single folder name/],
      [{ profile: 'system', profileDirectory: '/etc' }, /single folder name/],
      [{ profile: 'system', profileDirectory: 'Profile 9' }, /no such profile folder/],
      [{ profileDirectory: 'Profile 1' }, /only applies with profile:"system"/],
      [{ profile: 'temp', profileDirectory: 'Profile 1' }, /only applies with profile:"system"/],
    ]) {
      for (const tool of [sessionLoginTool, sessionSolveChallengeTool]) {
        const name = 'refused-profile-dir';
        const res = await tool.handler({ name, loginUrl: FAKE_LOGIN_URL, url: FAKE_LOGIN_URL, attach: true, ...args }, { trust: 'stdio' });
        assert.equal(res.isError, true, `${JSON.stringify(args)} must be refused`);
        assert.match(res.content[0].text, why);
        assert.equal(captureProgress(name), undefined, 'refused before any capture began');
      }
    }
  }));
  assert.deepEqual(left, [], 'refused before any temp copy existed');
});

// ── profile:'system' is stdio-only, and saves only on the human's press ───────
// 'system' copies the user's REAL Chrome cookies. A caller steered by page content
// must not be able to pull them into a session file on its own: off the stdio
// surface it is refused outright (fail closed on a missing/unknown surface), and
// even on stdio a challenge saves only when the human presses the save button,
// never on the passive wall-cleared harvest.

/** Run `fn` with the fake Chrome's launch report pointed at a fresh file; returns [result, report|null]. */
async function withLaunchReport(tag, fn) {
  const report = path.join(TMP, `fake-chrome-report-${tag}.json`);
  fs.rmSync(report, { force: true });
  process.env.PWMCP_FAKE_CHROME_REPORT = report;
  try {
    const out = await fn();
    return [out, fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null];
  } finally {
    delete process.env.PWMCP_FAKE_CHROME_REPORT;
  }
}
/** The URLs Chrome was launched with after --new-window: [site, button?]. */
const launchedUrls = (launched) => launched.argv.slice(launched.argv.indexOf('--new-window') + 1);

test('profile:system: refused off the stdio surface and on an UNKNOWN one, for both tools, before anything starts', async () => {
  const udd = fakeUserDataDir();
  const left = await leftoverAttachDirs(() => withUserDataDir(udd, () => withFakeChrome('die', async () => {
    for (const tool of [sessionLoginTool, sessionSolveChallengeTool]) {
      for (const ctx of [{ trust: 'local' }, { trust: 'cloud' }, {}, undefined, { trust: 'bogus' }]) {
        for (const extra of [
          { profile: 'system' },
          { profile: 'system', profileDirectory: 'Profile 1' },
          { profile: 'system', profileDirectory: 'Profile 9' }, // never reaches the lookup
          { profileDirectory: 'Profile 1' },
          { profile: ['system'] }, // coerces to "system" exactly as the engine would see it
        ]) {
          const name = 'system-off-stdio';
          const [res, launched] = await withLaunchReport(name, () =>
            tool.handler({ name, loginUrl: FAKE_LOGIN_URL, url: FAKE_LOGIN_URL, attach: true, ...extra }, ctx),
          );
          const what = `${tool.definition.name} ${JSON.stringify(ctx)} ${JSON.stringify(extra)}`;
          assert.equal(res.isError, true, `${what} must be refused`);
          assert.match(res.content[0].text, /accepted only on the local stdio surface/, what);
          assert.doesNotMatch(res.content[0].text, /Profile 1|Profile 9|no such profile/, `${what}: no profile oracle`);
          assert.ok(!res.content[0].text.includes(udd), `${what}: the user-data-dir path is never shown`);
          assert.equal(launched, null, `${what}: no Chrome launched`);
          assert.equal(captureProgress(name), undefined, `${what}: refused before any capture began`);
        }
      }
    }
  })));
  assert.deepEqual(left, [], 'refused before any profile copy existed');
});

test('profile:system: the ENGINE refuses it too without stdio, whatever front door is used', async () => {
  const { sessionAttach, solveChallenge } = await import('../dist/tools/session.js');
  const udd = fakeUserDataDir();
  const left = await leftoverAttachDirs(() => withUserDataDir(udd, () => withFakeChrome('die', async () => {
    for (const trust of [undefined, 'local', 'cloud']) {
      const [, launched] = await withLaunchReport('engine-system', async () => {
        await assert.rejects(
          sessionAttach({ name: 'engine-system', loginUrl: FAKE_LOGIN_URL, attach: true, profile: 'system', trust }),
          /accepted only on the local stdio surface/,
          `sessionAttach with trust ${trust}`,
        );
        await assert.rejects(
          sessionAttach({ name: 'engine-system', loginUrl: FAKE_LOGIN_URL, attach: true, challenge: true, profileDirectory: 'Default', trust }),
          /accepted only on the local stdio surface/,
        );
        await assert.rejects(
          solveChallenge('engine-system', FAKE_LOGIN_URL, trust ? { trust } : undefined, 'system', 5000),
          /accepted only on the local stdio surface/,
          `solveChallenge with trust ${trust}`,
        );
      });
      assert.equal(launched, null, 'no Chrome launched');
    }
  })));
  assert.deepEqual(left, [], 'refused before any profile copy existed');
});

test('web_fetch\'s automatic wall flow can never ask for profile:system', () => {
  const src = fs.readFileSync(new URL('../src/tools/web-fetch.ts', import.meta.url), 'utf8');
  const calls = src.match(/solveChallenge\([^;]*\)/g) ?? [];
  assert.equal(calls.length, 1, 'one call site');
  assert.match(calls[0], /^solveChallenge\(wall, opts\.url, \{ trust: ctx\.trust \}, undefined, /, 'profile is fixed to the default (temp)');
});

test(
  'profile:system challenge: an already-cleared page is NOT saved until the human presses the save button',
  { skip: skipOnWin32 },
  async () => {
    const udd = fakeUserDataDir();
    const name = 'system-challenge-nopress';
    const started = Date.now();
    const [res, launched] = await withUserDataDir(udd, () =>
      withFakeChrome('cleared', () =>
        withLaunchReport(name, () =>
          sessionSolveChallengeTool.handler({ name, url: FAKE_LOGIN_URL, profile: 'system', timeoutMs: 7000 }, { trust: 'stdio' }),
        ),
      ),
    );
    const env = envelopeOf(res);
    // The fake page is cleared from the very first poll: a passive harvest would have
    // fired at ~2-3s. Running to the 7s deadline is the proof it waited for a press.
    assert.ok(Date.now() - started >= 6500, 'it waited for the press, not for the wall');
    assert.equal(env.ok, false);
    assert.equal(env.mode, 'challenge');
    assert.match(env.error, /^challenge not saved — "I'm signed in, save it" was not pressed before the timeout/);
    assert.equal(fs.existsSync(sessionFilePath(name)), false, 'nothing saved without the press');
    const [site, button] = launchedUrls(launched);
    assert.equal(site, FAKE_LOGIN_URL);
    assert.match(button ?? '', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/, 'the save-button tab opened beside the site');
  },
);

test(
  'profile:system challenge: the press is what moves it on to the read-out',
  { skip: skipOnWin32 },
  async () => {
    const udd = fakeUserDataDir();
    const name = 'system-challenge-press';
    const started = Date.now();
    process.env.PWMCP_FAKE_CHROME_PRESS_MS = '4500';
    let env;
    try {
      env = envelopeOf(
        await withUserDataDir(udd, () =>
          withFakeChrome('cleared', () =>
            sessionSolveChallengeTool.handler({ name, url: FAKE_LOGIN_URL, profile: 'system', timeoutMs: 60_000 }, { trust: 'stdio' }),
          ),
        ),
      );
    } finally {
      delete process.env.PWMCP_FAKE_CHROME_PRESS_MS;
    }
    assert.ok(Date.now() - started >= 4500, 'nothing moved before the press');
    // The fixture speaks no CDP, so the read-out after the press fails — reaching it is the point.
    assert.match(env.error ?? '', /connectOverCDP/, 'the press ended the wait and the session read-out began');
    assert.doesNotMatch(env.error ?? '', /not pressed/);
  },
);

test(
  'profile:temp challenge: still harvested PASSIVELY once the wall is gone — no button, no press',
  { skip: skipOnWin32 },
  async () => {
    const name = 'temp-challenge-passive';
    const started = Date.now();
    const [res, launched] = await withFakeChrome('cleared', () =>
      withLaunchReport(name, () =>
        sessionSolveChallengeTool.handler({ name, url: FAKE_LOGIN_URL, timeoutMs: 60_000 }, { trust: 'stdio' }),
      ),
    );
    const env = envelopeOf(res);
    assert.ok(Date.now() - started < 30_000, 'it did not wait for anything but the wall');
    assert.match(env.error ?? '', /connectOverCDP/, 'the cleared wall alone moved it on to the read-out');
    assert.deepEqual(launchedUrls(launched), [FAKE_LOGIN_URL], 'no save-button tab for a temp challenge');
  },
);

test('explicit profile path: refused off stdio for both tools, like profile:system', async () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'path-profile-'));
  for (const trust of ['local', 'cloud', undefined]) {
    for (const [tool, args] of [
      [sessionSolveChallengeTool, { name: 'path-ch', url: FAKE_LOGIN_URL, profile: dir }],
      [sessionLoginTool, { name: 'path-login', loginUrl: FAKE_LOGIN_URL, headed: true, attach: true, profile: dir }],
    ]) {
      const res = await tool.handler(args, trust === undefined ? {} : { trust });
      assert.equal(res.isError, true, `${tool.definition?.name ?? 'tool'} with trust=${trust} must refuse`);
      assert.match(res.content[0].text, /explicit profile path/);
    }
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing launched into the refused profile');
});

test(
  'explicit profile path challenge on stdio: waits for the save press, never a passive harvest',
  { skip: skipOnWin32 },
  async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'path-profile-'));
    const name = 'path-challenge-nopress';
    const started = Date.now();
    const [res, launched] = await withFakeChrome('cleared', () =>
      withLaunchReport(name, () =>
        sessionSolveChallengeTool.handler({ name, url: FAKE_LOGIN_URL, profile: dir, timeoutMs: 7000 }, { trust: 'stdio' }),
      ),
    );
    const env = envelopeOf(res);
    assert.ok(Date.now() - started >= 6500, 'it waited for the press, not for the wall');
    assert.equal(env.ok, false);
    assert.match(env.error, /"I'm signed in, save it" was not pressed/);
    assert.equal(fs.existsSync(sessionFilePath(name)), false, 'nothing saved without the press');
    const [, button] = launchedUrls(launched);
    assert.match(button ?? '', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/, 'the save-button tab opened');
  },
);

// ── profile:'dedicated' — playwright-mcp's own login profile, kept per name ───
// MEASURED 2026-11-22 on eBay (Akamai + hCaptcha): plain Chrome with no debugging
// port and no save tab, on a cold profile, got 403 on the sign-in page's first GET
// and a captcha on relaunch. What the user's own Chrome had was earned trust, which
// a throwaway profile discards after every capture. So a LOGIN now defaults to a
// persistent profile per session name; a challenge stays throwaway.

/** Run one attach capture against the fake Chrome and return [envelope, what Chrome was launched with]. */
async function launchReport(tool, args, mode = 'die') {
  const report = path.join(TMP, `fake-chrome-report-${args.name}.json`);
  fs.rmSync(report, { force: true });
  process.env.PWMCP_FAKE_CHROME_REPORT = report;
  try {
    const env = envelopeOf(await withFakeChrome(mode, () => tool.handler(args, { trust: 'stdio' })));
    return [env, fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null];
  } finally {
    delete process.env.PWMCP_FAKE_CHROME_REPORT;
  }
}
/**
 * What Chrome was launched with. No report means Chrome never started: fail with the tool's own envelope,
 * which carries the real start error, instead of a bare "not ok" or a TypeError on null further down.
 */
function launchedOr(env, launched) {
  assert.ok(launched, `Chrome was never launched; the tool returned: ${JSON.stringify(env)}`);
  return launched;
}
const uddOf = (launched) => (launched.argv.find((a) => a.startsWith('--user-data-dir=')) ?? '').slice('--user-data-dir='.length);

test(
  'attach login, no profile named: Chrome runs on playwright-mcp\'s OWN profile for that name, and it outlives the capture',
  { skip: skipOnWin32 },
  async () => {
    const { loginProfilesDir } = await import('../dist/tools/session.js');
    const name = 'dedicated-ebay';
    const dir = path.join(loginProfilesDir(), name);
    // An earned-trust marker from a previous login in this profile.
    fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Default', 'Cookies'), 'earned');

    const left = await leftoverAttachDirs(async () => {
      const [env, launched] = await launchReport(sessionLoginTool, { name, loginUrl: FAKE_LOGIN_URL, attach: true });
      launchedOr(env, launched);
      assert.equal(env.cancelled, true, 'it launched and waited for the human');
      assert.equal(uddOf(launched), dir, 'the dedicated profile, not a temp dir, and never the user\'s Chrome');
      assert.ok(launched.files.includes('Default/Cookies'), 'Chrome starts WITH what the last login earned');
      assert.ok(launched.argv.some((a) => a.startsWith('--remote-debugging-port=') && !a.endsWith('=0')));
    });
    assert.deepEqual(left, [], 'no throwaway profile was made');
    assert.equal(fs.readFileSync(path.join(dir, 'Default', 'Cookies'), 'utf8'), 'earned', 'kept after the capture ended');
    if (!IS_WIN32) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'owner-only');

    // A different name never shares it.
    const [otherEnv, other] = await launchReport(sessionLoginTool, { name: 'dedicated-other', loginUrl: FAKE_LOGIN_URL, attach: true });
    assert.equal(uddOf(launchedOr(otherEnv, other)), path.join(loginProfilesDir(), 'dedicated-other'));
  },
);

test('attach challenge, no profile named: still a throwaway profile, deleted afterwards', { skip: skipOnWin32 }, async () => {
  const { loginProfilesDir } = await import('../dist/tools/session.js');
  let launched;
  let env;
  const left = await leftoverAttachDirs(async () => {
    [env, launched] = await launchReport(sessionSolveChallengeTool, { name: 'dedicated-challenge', url: FAKE_LOGIN_URL });
  });
  assert.ok(launched, `the challenge launched Chrome; the tool returned: ${JSON.stringify(env)}`);
  assert.match(path.basename(uddOf(launched)), /^pwmcp-attach-/);
  assert.deepEqual(left, [], 'and removed it');
  assert.equal(fs.existsSync(path.join(loginProfilesDir(), 'dedicated-challenge')), false);
});

test('a challenge for a host with its own identity (O4) solves in that host\'s kept wall- profile; without one it stays throwaway', { skip: skipOnWin32 }, async () => {
  const { solveChallenge, loginProfilesDir, wallProfileDir } = await import('../dist/tools/session.js');
  const run = async (internal) => {
    const report = path.join(TMP, `fake-chrome-report-identity-${internal.identity ?? 'none'}.json`);
    fs.rmSync(report, { force: true });
    process.env.PWMCP_FAKE_CHROME_REPORT = report;
    try {
      const r = await withFakeChrome('die', () => solveChallenge('wall-app.fake.test', FAKE_LOGIN_URL, { trust: 'stdio' }, undefined, undefined, undefined, internal));
      return [r, fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')) : null];
    } finally {
      delete process.env.PWMCP_FAKE_CHROME_REPORT;
    }
  };
  const dir = path.join(loginProfilesDir(), 'wall-app.fake.test');
  assert.equal(wallProfileDir('wall-app.fake.test'), undefined, 'no profile until a solve makes one');
  let launched;
  const left = await leftoverAttachDirs(async () => {
    const [r, l] = await run({ identity: 'wall-app.fake.test' });
    launched = launchedOr(r, l);
  });
  assert.equal(uddOf(launched), dir, 'the host\'s identity profile, not a temp dir');
  assert.deepEqual(left, [], 'no throwaway profile was made');
  assert.ok(fs.existsSync(dir), 'kept after the window ended');
  if (!IS_WIN32) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'owner-only');
  assert.equal(wallProfileDir('wall-app.fake.test'), dir);
  assert.equal(wallProfileDir('app.fake.test'), undefined, 'only a wall- name is an identity profile');
  for (const flag of ['--password-store=basic', '--use-mock-keychain']) assert.ok(launched.argv.includes(flag), `${flag}: the headless rung can read what the window wrote`);

  // Any other host: the window is throwaway, as before, with Chrome's own defaults.
  let other;
  const leftOther = await leftoverAttachDirs(async () => {
    const [r, l] = await run({});
    other = launchedOr(r, l);
  });
  assert.match(path.basename(uddOf(other)), /^pwmcp-attach-/);
  assert.deepEqual(leftOther, [], 'and removed it');
  assert.ok(!other.argv.includes('--password-store=basic'), 'only the identity window changes its cookie store');

  // The session_solve_challenge tool never reaches it: no argument carries an identity.
  const [env2, viaTool] = await launchReport(sessionSolveChallengeTool, { name: 'identity-tool', url: FAKE_LOGIN_URL, identity: 'wall-app.fake.test' });
  assert.match(path.basename(uddOf(launchedOr(env2, viaTool))), /^pwmcp-attach-/, 'a tool argument named identity is ignored');
});

test('profile:"temp" on a login still opts back into a throwaway profile', { skip: skipOnWin32 }, async () => {
  let launched;
  const left = await leftoverAttachDirs(async () => {
    const [env, l] = await launchReport(sessionLoginTool, { name: 'temp-optout', loginUrl: FAKE_LOGIN_URL, attach: true, profile: 'temp' });
    launched = launchedOr(env, l);
  });
  assert.match(path.basename(uddOf(launched)), /^pwmcp-attach-/);
  assert.deepEqual(left, []);
});

test('liveChromeOn: a stale SingletonLock does not block the dedicated profile; a live one does', { skip: skipOnWin32 }, async () => {
  const { liveChromeOn, loginProfilesDir } = await import('../dist/tools/session.js');
  const dir = fs.mkdtempSync(path.join(TMP, 'lock-'));
  assert.equal(liveChromeOn(dir), null, 'no lock: nothing running');
  // What Chrome leaves behind after a kill: a symlink to "<host>-<pid>" of a dead pid,
  // plus a SingletonSocket the old presence test alone would have read as "running".
  fs.symlinkSync(`${os.hostname()}-2147483646`, path.join(dir, 'SingletonLock'));
  fs.writeFileSync(path.join(dir, 'SingletonSocket'), '');
  assert.equal(liveChromeOn(dir), null, 'a dead pid is a stale lock');
  fs.rmSync(path.join(dir, 'SingletonLock'));
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(dir, 'SingletonLock'));
  assert.equal(liveChromeOn(dir), process.pid);

  // ...and at the handler: an open window for the same name refuses, a stale one does not.
  const name = 'dedicated-locked';
  const prof = path.join(loginProfilesDir(), name);
  fs.mkdirSync(prof, { recursive: true });
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(prof, 'SingletonLock'));
  const [busy, none] = await launchReport(sessionLoginTool, { name, loginUrl: FAKE_LOGIN_URL, attach: true });
  assert.equal(busy.ok, false);
  assert.match(busy.error, /login window for "dedicated-locked" is already open/);
  assert.equal(none, null, 'no second Chrome was started on it');
  fs.rmSync(path.join(prof, 'SingletonLock'));
  fs.symlinkSync(`${os.hostname()}-2147483646`, path.join(prof, 'SingletonLock'));
  const [stale] = await launchReport(sessionLoginTool, { name, loginUrl: FAKE_LOGIN_URL, attach: true });
  assert.equal(stale.cancelled, true, 'a stale lock launches normally');
});

test('reaper: an orphaned dedicated-profile Chrome record is dropped, and its profile is KEPT', { skip: skipOnWin32 }, async () => {
  const { loginProfilesDir } = await import('../dist/tools/session.js');
  const prof = path.join(loginProfilesDir(), 'dedicated-orphan');
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, 'keepme'), 'x');
  const outside = fs.mkdtempSync(path.join(TMP, 'not-ours-'));
  const reg = path.join(process.env.E2E_PROOF_MCP_SESSIONS, '.attach-chromes.json');
  fs.mkdirSync(path.dirname(reg), { recursive: true });
  // Dead pids and a dead owner: both records are orphans.
  fs.writeFileSync(
    reg,
    JSON.stringify([
      { pid: 2147483645, profile: prof, startedAt: new Date().toISOString(), owner: 2147483644, keep: true },
      // keep:true on a dir that is NOT under the login-profiles root is not trusted as ours.
      { pid: 2147483643, profile: outside, startedAt: new Date().toISOString(), owner: 2147483644, keep: true },
    ]),
  );
  await launchReport(sessionLoginTool, { name: 'dedicated-reap-trigger', loginUrl: FAKE_LOGIN_URL, attach: true });
  assert.equal(fs.readFileSync(path.join(prof, 'keepme'), 'utf8'), 'x', 'the dedicated profile survives the reap');
  assert.ok(fs.existsSync(outside), 'a dir outside the root is never touched');
  const left = JSON.parse(fs.readFileSync(reg, 'utf8'));
  assert.ok(!left.some((r) => r.profile === prof), 'the orphan record is gone');
});

// queueTurn is the one way every queued call site (the browser_* proxy, both rebinds,
// the lease tools) hands a label to the browser queue, which echoes it to OTHER callers
// in browser_status and wait messages. A rebind's label carries the session name.
test('queueTurn: every label, a rebind\'s session name included, enters the queue as the slug', () => {
  assert.equal(queueTurn(undefined, 'rebind to "work"').label, 'rebind-to-work');
  assert.equal(queueTurn(undefined, 'rebind to "a b</x>\u0007\n"').label, 'rebind-to-a-b-x', 'punctuation, markup and controls in a session name');
  assert.equal(queueTurn(undefined, 'session_attach rebind').label, 'session_attach-rebind');
  assert.equal(queueTurn(undefined, '"<>"').label, 'tool', 'nothing left after cleaning is the fallback, never empty');
  assert.equal(queueTurn(undefined, 'browser_navigate').label, 'browser_navigate', 'a real tool name is untouched');
  assert.equal(queueTurn(undefined, 'browser_lease_acquire', 'tok').lease, 'tok');
});

// ── human-harvest (O5): the cleared page, read from the window itself ──────────
const { harvestOf, harvestable } = await import('../dist/tools/session.js');

test('human-harvest (O5): only the exact page the fetch asked for is harvestable', () => {
  const asked = 'https://www.example.com/r/forhire/new/?q=1';
  assert.equal(harvestable('https://www.example.com/r/forhire/new/?q=1', asked), true);
  assert.equal(harvestable('https://www.example.com/r/forhire/new?q=1', asked), true, 'a trailing slash aside');
  assert.equal(harvestable('https://www.example.com/r/forhire/new/?x=2', asked), false, 'another query is another page (F2)');
  assert.equal(harvestable('https://www.example.com/r/forhire/new/', asked), false, 'a dropped query is another page (F2)');
  assert.equal(harvestable('https://example.com/r/forhire/new/', asked), false, 'a parent host on the same site line');
  assert.equal(harvestable('https://old.example.com/r/forhire/new/', asked), false, 'a sibling host');
  assert.equal(harvestable('https://evil.test/r/forhire/new/', asked), false, 'another site');
  assert.equal(harvestable('http://www.example.com/r/forhire/new/', asked), false, 'another scheme');
  assert.equal(harvestable('https://www.example.com:8443/r/forhire/new/', asked), false, 'another port');
  assert.equal(harvestable('https://www.example.com/r/forhire/top/', asked), false, 'another page');
  assert.equal(harvestable('not a url', asked), false);
});

test('human-harvest (O5): a cleared window yields its page beside the result, never on it; none unasked, none for a window that ended on another page', { skip: skipNoShebang }, async (t) => {
  const wall = await startWallServer();
  t.after(() => wall.close());
  const cap = (name, loginUrl, harvest) =>
    withHeadlessChrome(() =>
      sessionAttach({ name, loginUrl, attach: true, challenge: true, profile: 'temp', trust: 'stdio', timeoutMs: 30_000, ...(harvest ? { harvest: true } : {}) }),
    );
  const r = await cap('wall-harvest.test', `${wall.base}/fine/`, true);
  assert.equal(r.ok, true, r.error);
  const h = harvestOf(r);
  assert.ok(h, 'the cleared page was read from the window');
  assert.equal(h.status, 200);
  assert.match(h.html, /<html/i);
  assert.ok(!('html' in r) && !JSON.stringify(r).includes('<html'), 'never a field of the tool result');
  const unasked = await cap('wall-harvest2.test', `${wall.base}/fine/`, false);
  assert.equal(unasked.ok, true, unasked.error);
  assert.equal(harvestOf(unasked), undefined, 'no harvest unless web_fetch asks for one');
  // The window clears on the walled host, but on /sibling/fine, not the page asked for.
  const port = new URL(wall.base).port;
  const moved = await cap('wall-harvest3.test', `http://victim.co.localhost:${port}/sibling/start`, true);
  assert.equal(moved.ok, true, moved.error);
  assert.equal(harvestOf(moved), undefined, 'a window that ended on another page harvests nothing');
});

// ── i1 item 3: a capture's killed Chrome leaves no singleton dir in TMPDIR ──────
// Chrome keeps its ProcessSingleton socket in <TMPDIR>/org.chromium.Chromium.XXXXXX and
// removes it only on a clean close; a capture ends its Chrome with a kill. Measured
// 2026-12-05 (run i1-test-session-chromium): one dir left per headless capture, 11 per
// run of this file. headless-chrome.mjs runs Chromium as its CHILD, so the lock names
// a pid below the one sessionAttach spawned: the tree is what owns the dir, as with a
// launcher script in front of a real Chrome.

/** A dir that passes every isOwnSingletonDir check, made by the test, not by any Chrome. */
function plantSingletonDir(parent, suffix) {
  const dir = path.join(parent, `org.chromium.Chromium.${suffix}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'SingletonSocket'), '');
  fs.writeFileSync(path.join(dir, 'SingletonCookie'), '');
  return dir;
}

/** A profile whose SingletonLock names `pid` on this host and whose SingletonSocket links into `dir`. */
function plantLockedProfile(dir, pid, prefix = 'lk-') {
  const profile = fs.mkdtempSync(path.join(TMP, prefix));
  fs.symlinkSync(`${os.hostname()}-${pid}`, path.join(profile, 'SingletonLock'));
  fs.symlinkSync(path.join(dir, 'SingletonSocket'), path.join(profile, 'SingletonSocket'));
  return profile;
}

/** A live process that is no Chrome, standing in for one. Killed by the caller. */
const liveStandIn = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });

/** Run `fn` with os.tmpdir() pointed at `dir` (read at call time; Chrome inherits it). */
async function withTmpdir(dir, fn) {
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Remove what plantSingletonDir made, by name, then the dir; never recursively. */
function unplant(dir) {
  for (const name of ['SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(dir, name), { force: true });
  fs.rmdirSync(dir);
}

test('a capture and a challenge remove their own Chrome\'s singleton dir from TMPDIR, and nothing else there', { skip: skipNoShebang }, async (t) => {
  const wall = await startWallServer();
  t.after(() => wall.close());
  const priv = fs.mkdtempSync(path.join(TMP, 'sg-'));
  // A look-alike made before the captures: Chrome's name, mode 0700, Chrome's files inside.
  const decoy = plantSingletonDir(priv, 'Decoy1');
  // A live process's dir: its profile's lock names a pid outside any capture's tree.
  const holder = liveStandIn();
  t.after(() => holder.kill('SIGKILL'));
  const held = plantSingletonDir(priv, 'Held01');
  const heldProfile = plantLockedProfile(held, holder.pid);
  await withTmpdir(priv, async () => {
    assert.equal(isOwnSingletonDir(decoy), true, 'the decoy passes every ownership check: only its path tells it apart');
    assert.equal(isOwnSingletonDir(held), true);
    const login = await humanCapture('singleton-login');
    assert.equal(login.ok, true, login.error);
    const solved = await challengeCapture('singleton-wall.test', `${wall.base}/fine/`);
    assert.equal(solved.ok, true, solved.error);
  });
  assert.deepEqual(fs.readdirSync(priv).sort(), [path.basename(decoy), path.basename(held)].sort(), 'no Chrome singleton dir and no temp profile left');
  for (const dir of [decoy, held]) assert.deepEqual(fs.readdirSync(dir).sort(), ['SingletonCookie', 'SingletonSocket'], `${dir} untouched`);
  assert.equal(fs.readlinkSync(path.join(heldProfile, 'SingletonLock')), `${os.hostname()}-${holder.pid}`);
  unplant(decoy);
  unplant(held);
  fs.rmdirSync(priv);
});

test('attachSingletonDir: only a lock held inside the spawned tree; removed only once that tree is confirmed gone', { skip: IS_WIN32 && 'POSIX singleton dir' }, async (t) => {
  const priv = fs.mkdtempSync(path.join(TMP, 'sl-'));
  const chrome = liveStandIn(); // stands in for the Chrome a capture spawned
  const outsider = liveStandIn(); // a live root whose tree does not hold the lock
  t.after(() => {
    chrome.kill('SIGKILL');
    outsider.kill('SIGKILL');
  });
  const dir = plantSingletonDir(priv, 'Stand1');
  const profile = plantLockedProfile(dir, chrome.pid);
  await withTmpdir(priv, async () => {
    assert.equal(await attachSingletonDir(profile, outsider.pid), undefined, 'a lock naming a live pid outside the tree is not ours');
    assert.equal(await attachSingletonDir(path.join(TMP, 'no-such-profile'), chrome.pid), undefined);
    const rec = await attachSingletonDir(profile, chrome.pid);
    assert.equal(rec?.dir, dir, 'the lock names a pid in the spawned tree');
    assert.equal(await removeAttachSingletonDir(rec, 300), false, 'never removed while that Chrome lives');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['SingletonCookie', 'SingletonSocket']);
    chrome.kill('SIGKILL');
    assert.equal(await removeAttachSingletonDir(rec, 5_000), true, 'removed once it is gone');
    assert.equal(fs.existsSync(dir), false);
  });
  fs.rmdirSync(priv);
});

// ── i1: the orphan reaper and a shutdown mid-capture leave no singleton dir either ─
// Two more ways a capture's Chrome is killed rather than closed: reapOrphans (the next
// capture kills a Chrome whose server died) and the tracker's close (this server shuts
// down mid-capture, and the capture's `finally` is abandoned at process.exit).

/** Chrome's own names for its singleton dir (lifetime.ts SINGLETON_DIR_RE). */
const SINGLETON_NAME = /^\.?(?:com\.google\.Chrome|org\.chromium\.Chromium)\.[A-Za-z0-9]{6}$/;
const singletonDirsIn = (dir) => fs.readdirSync(dir).filter((n) => SINGLETON_NAME.test(n)).sort();
/** Above pid_max: never a live process. */
const DEAD_PID = 2147483644;

/** A free localhost port for a fixture Chrome's DevTools (the fixture refuses port 0). */
async function freeLocalPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** Resolves true once `cond()` holds, false after `ms`. */
async function until(cond, ms) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

const lockedAndLinked = (profile) => () => {
  try {
    fs.readlinkSync(path.join(profile, 'SingletonLock'));
    fs.readlinkSync(path.join(profile, 'SingletonSocket'));
    return true;
  } catch {
    return false;
  }
};

/**
 * A real Chromium left running on `profile` by a server that is gone: the headless fixture spawned
 * detached, as sessionAttach spawns it, so the lock names the launcher's CHILD. Its singleton dir lands
 * in `tmpdir`. Returns once Chromium holds the profile.
 */
async function orphanChrome(profile, tmpdir) {
  const port = await freeLocalPort();
  const env = { ...process.env, TMPDIR: tmpdir, TEMP: tmpdir, TMP: tmpdir };
  delete env.PWMCP_HEADLESS_PRESS_ON;
  const child = spawn(HEADLESS_CHROME, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--new-window', 'about:blank'], {
    stdio: 'ignore',
    detached: true,
    env,
  });
  const exited = new Promise((r) => child.once('exit', () => r(true)));
  assert.ok(await until(lockedAndLinked(profile), 20_000), `the orphan Chrome never took ${profile}`);
  return { child, exited };
}

const killGroupOf = (child) => {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    /* gone */
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the orphan reaper removes each killed orphan Chrome\'s singleton dir (temp and dedicated), and nothing else', { skip: skipNoShebang }, async (t) => {
  const { loginProfilesDir } = await import('../dist/tools/session.js');
  const priv = fs.mkdtempSync(path.join(TMP, 'ro-'));
  // A registry of our own: only the records planted here can be reaped, by this test's capture.
  const savedSessions = process.env.E2E_PROOF_MCP_SESSIONS;
  process.env.E2E_PROOF_MCP_SESSIONS = fs.mkdtempSync(path.join(TMP, 'ro-sessions-'));
  t.after(() => {
    process.env.E2E_PROOF_MCP_SESSIONS = savedSessions;
  });
  const reg = path.join(process.env.E2E_PROOF_MCP_SESSIONS, '.attach-chromes.json');

  // Two real orphans whose server is dead: a temp profile's and a dedicated profile's.
  const tempProfile = fs.mkdtempSync(path.join(TMP, 'pwmcp-attach-'));
  const dedicatedProfile = path.join(loginProfilesDir(), 'reap-orphan-singleton');
  fs.mkdirSync(dedicatedProfile, { recursive: true });
  const tempOrphan = await orphanChrome(tempProfile, priv);
  t.after(() => killGroupOf(tempOrphan.child));
  const dedicatedOrphan = await orphanChrome(dedicatedProfile, priv);
  t.after(() => killGroupOf(dedicatedOrphan.child));
  const realDirs = singletonDirsIn(priv);
  assert.equal(realDirs.length, 2, `each orphan Chrome made its singleton dir in the private TMPDIR: ${realDirs}`);

  // (c) a look-alike nobody's lock points at.
  const decoy = plantSingletonDir(priv, 'Decoy2');
  // (a) a record whose server is alive: it closes its own Chrome.
  const owner = liveStandIn();
  const ownedChrome = liveStandIn();
  t.after(() => {
    owner.kill('SIGKILL');
    ownedChrome.kill('SIGKILL');
  });
  const ownedDir = plantSingletonDir(priv, 'Owned1');
  const ownedProfile = plantLockedProfile(ownedDir, ownedChrome.pid, 'pwmcp-attach-');
  // (b) a dead server's record whose pid now runs something else (no profile on its command line).
  const reused = liveStandIn();
  t.after(() => reused.kill('SIGKILL'));
  const reusedDir = plantSingletonDir(priv, 'Reuse1');
  const reusedProfile = plantLockedProfile(reusedDir, reused.pid, 'pwmcp-attach-');

  const startedAt = new Date().toISOString();
  fs.writeFileSync(
    reg,
    JSON.stringify([
      { pid: tempOrphan.child.pid, profile: tempProfile, startedAt, owner: DEAD_PID },
      { pid: dedicatedOrphan.child.pid, profile: dedicatedProfile, startedAt, owner: DEAD_PID, keep: true },
      { pid: ownedChrome.pid, profile: ownedProfile, startedAt, owner: owner.pid },
      { pid: reused.pid, profile: reusedProfile, startedAt, owner: DEAD_PID },
    ]),
  );

  // Any capture reaps first.
  await withTmpdir(priv, () => launchReport(sessionLoginTool, { name: 'reap-singleton-trigger', loginUrl: FAKE_LOGIN_URL, attach: true }));
  const bounded = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), 10_000))]);
  assert.equal(await bounded(tempOrphan.exited), true, 'the temp orphan was killed');
  assert.equal(await bounded(dedicatedOrphan.exited), true, 'the dedicated orphan was killed');

  const planted = [decoy, ownedDir, reusedDir].map((d) => path.basename(d)).sort();
  assert.deepEqual(singletonDirsIn(priv), planted, 'no killed orphan\'s singleton dir is left, and every other dir is');
  for (const dir of [decoy, ownedDir, reusedDir]) assert.deepEqual(fs.readdirSync(dir).sort(), ['SingletonCookie', 'SingletonSocket'], `${dir} untouched`);
  assert.equal(alive(ownedChrome.pid), true, '(a) a live server\'s Chrome is not killed');
  assert.equal(alive(reused.pid), true, '(b) a reused pid is not killed');
  assert.equal(fs.readlinkSync(path.join(ownedProfile, 'SingletonLock')), `${os.hostname()}-${ownedChrome.pid}`);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(reg, 'utf8')).map((r) => r.pid),
    [ownedChrome.pid],
    '(a) only the live server\'s record is kept',
  );
  assert.ok(fs.existsSync(dedicatedProfile), 'the dedicated profile is kept');
  assert.equal(fs.existsSync(tempProfile), false, 'the temp profile is reaped');

  for (const dir of [decoy, ownedDir, reusedDir]) unplant(dir);
  fs.rmSync(ownedProfile, { recursive: true, force: true });
  fs.rmSync(reusedProfile, { recursive: true, force: true });
  fs.rmdirSync(priv);
});

test('a server shutting down mid-capture removes its capture Chrome\'s singleton dir (temp and dedicated), and nothing else', { skip: skipNoShebang }, async (t) => {
  const priv = fs.mkdtempSync(path.join(TMP, 'sd-'));
  const sessions = fs.mkdtempSync(path.join(TMP, 'sd-sessions-'));
  const decoy = plantSingletonDir(priv, 'Decoy3');
  const holder = liveStandIn();
  t.after(() => holder.kill('SIGKILL'));
  const held = plantSingletonDir(priv, 'Held02');
  const heldProfile = plantLockedProfile(held, holder.pid);

  // A server of its own, shut down the way src/index.ts does it: closeAllBrowsers, then exit.
  // Two captures wait on a press that never comes (the fixture presses nothing without
  // PWMCP_HEADLESS_PRESS_ON), so each is mid-capture when the shutdown lands.
  const sessionJs = new URL('../dist/tools/session.js', import.meta.url).href;
  const lifetimeJs = new URL('../dist/lifetime.js', import.meta.url).href;
  const script = `
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { sessionAttach } = await import(${JSON.stringify(sessionJs)});
    const { closeAllBrowsers, trackedBrowsers } = await import(${JSON.stringify(lifetimeJs)});
    const loginUrl = ${JSON.stringify(`${base}/login`)};
    const common = { loginUrl, attach: true, trust: 'stdio', timeoutMs: 60_000 };
    void sessionAttach({ ...common, name: 'shutdown-temp', profile: 'temp' });
    void sessionAttach({ ...common, name: 'shutdown-dedicated' });
    const held = (dir) => { try { fs.readlinkSync(path.join(dir, 'SingletonLock')); fs.readlinkSync(path.join(dir, 'SingletonSocket')); return true; } catch { return false; } };
    const end = Date.now() + 30_000;
    for (;;) {
      const caps = trackedBrowsers().filter((b) => b.kind === 'capture');
      if (caps.length === 2 && caps.every((b) => held(b.userDataDir))) break;
      if (Date.now() >= end) { console.error('captures never took their profiles'); process.exit(3); }
      await new Promise((r) => setTimeout(r, 100));
    }
    await closeAllBrowsers();
    process.exit(0);
  `;
  const env = { ...process.env, TMPDIR: priv, TEMP: priv, TMP: priv, E2E_PROOF_MCP_SESSIONS: sessions, E2E_PROOF_MCP_CHROME_PATH: HEADLESS_CHROME };
  delete env.PWMCP_HEADLESS_PRESS_ON;
  const server = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => server.kill('SIGKILL'));
  let stderr = '';
  server.stderr.on('data', (d) => (stderr += d));
  const code = await Promise.race([
    new Promise((r) => server.once('exit', (c) => r(c))),
    new Promise((r) => setTimeout(() => r('timeout'), 60_000)),
  ]);
  assert.equal(code, 0, `the stand-in server shut down cleanly: ${stderr}`);

  assert.deepEqual(singletonDirsIn(priv), [path.basename(decoy), path.basename(held)].sort(), 'no capture Chrome\'s singleton dir is left, and every other dir is');
  for (const dir of [decoy, held]) assert.deepEqual(fs.readdirSync(dir).sort(), ['SingletonCookie', 'SingletonSocket'], `${dir} untouched`);
  assert.equal(alive(holder.pid), true);
  assert.equal(fs.readlinkSync(path.join(heldProfile, 'SingletonLock')), `${os.hostname()}-${holder.pid}`);

  // The temp profile the abandoned `finally` would have removed is the next capture's to reap
  // (its record names a dead server); this test made it, so it removes it by name.
  for (const name of fs.readdirSync(priv)) if (name.startsWith('pwmcp-attach-')) fs.rmSync(path.join(priv, name), { recursive: true, force: true });
  unplant(decoy);
  unplant(held);
  fs.rmSync(heldProfile, { recursive: true, force: true });
  fs.rmSync(sessions, { recursive: true, force: true });
  fs.rmdirSync(priv);
});
