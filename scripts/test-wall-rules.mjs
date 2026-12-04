#!/usr/bin/env node
// T1 — the bot-wall rules store (src/wall-rules.ts, DESIGN botwall-research-20261203
// §7.1, §7.2, §11.1): strict schema, layer merge, host and path matching, budgets
// with hard caps no rule can raise, the per-host lock, and fail-closed on a corrupt
// learned file. No browser, no network. Every test has its own walls directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-walls-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
let n = 0;
/** A fresh walls dir for one test. */
function freshWalls() {
  const dir = path.join(work, `w${++n}`);
  process.env.E2E_PROOF_MCP_WALLS = dir;
  return dir;
}
freshWalls();

const W = await import('../dist/wall-rules.js');

const SHIPPED = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'wall-rules', 'defaults.json'), 'utf8'));

test('the shipped defaults validate, resolve from dist, and ship in the package', () => {
  assert.equal(W.SHIPPED_RULES_PATH, path.join(ROOT, 'templates', 'wall-rules', 'defaults.json'));
  const c = W.checkRules(SHIPPED, 'shipped');
  assert.ok(c.ok, c.reason);
  assert.equal(c.rules.ladder[0], 'baseline');
  assert.ok(!c.rules.ladder.includes('host-headers'), 'host-headers is never in the shipped ladder');
  // The user chose "let the system learn" (DESIGN §13a): no host policy ships.
  assert.deepEqual(c.rules.hosts, {});
  // npm packs by .gitignore when package.json has no `files`: templates/ is not ignored.
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.doesNotMatch(ignore, /^\/?templates/m);
  const set = W.loadRuleSet();
  assert.deepEqual(set.shipped, c.rules);
  assert.equal(set.user, undefined);
});

test('strict schema: an unknown key or value rejects the whole file', () => {
  const bad = [
    [{ schema: 2 }, 'shipped'],
    [{ schema: 1, extra: 1 }, 'user'],
    [{ schema: 1, budgets: { autoRungsPerFetch: 3, typo: 1 } }, 'user'],
    [{ schema: 1, budgets: { autoRungsPerFetch: -1 } }, 'user'],
    [{ schema: 1, budgets: { autoRungsPerFetch: 1.5 } }, 'user'],
    [{ schema: 1, budgets: { cooldownMs: '60' } }, 'user'],
    [{ schema: 1, ladder: ['gpu', 'baseline'] }, 'shipped'],
    [{ schema: 1, ladder: ['baseline', 'teleport'] }, 'shipped'],
    [{ schema: 1, ladder: ['baseline', 'host-headers'] }, 'shipped'],
    [{ schema: 1, ladder: ['baseline'] }, 'user'],
    [{ schema: 1, hosts: { 'Bad Host': {} } }, 'user'],
    [{ schema: 1, hosts: { '../etc': {} } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { class: 'blocked' } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { advice: 'login' } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { class: 'policy', advice: 'say anything' } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { why: 'prose' } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { pin: 'teleport' } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { paths: [{ match: 'no-slash' }] } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { paths: [{ match: '/x', gate: 'prose' }] } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { headers: { set: { Accept: 'x' } } } } }, 'shipped'],
    [{ schema: 1, hosts: { 'a.test': { headers: { set: { Cookie: 'sid=1' } } } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { headers: { set: { 'X-A': 'a\r\nb' } } } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { headers: { remove: ['Authorization'] } } } }, 'user'],
    [{ schema: 1, hosts: { 'a.test': { pacing: { minIntervalMs: 1, extra: 1 } } } }, 'user'],
    ['not an object', 'user'],
  ];
  for (const [raw, layer] of bad) {
    const c = W.checkRules(raw, layer);
    assert.equal(c.ok, false, JSON.stringify(raw));
    assert.equal(typeof c.reason, 'string');
  }
  const good = W.checkRules(
    {
      schema: 1,
      budgets: { windowsPerHostPerDay: 1 },
      hosts: {
        'www.reddit.com': { paths: [{ match: '/**/*.json', class: 'policy', advice: 'html-page-or-login' }] },
        '*.example.org': { headers: { set: { Accept: 'application/json' }, remove: ['Referer'] }, pin: 'host-headers', pacing: { minIntervalMs: 5000 }, gpu: false },
        '[::1]': { class: 'auto' },
      },
    },
    'user',
  );
  assert.ok(good.ok, good.reason);
});

test('an invalid rules file on disk is ignored whole, with a log line naming no value', () => {
  const dir = freshWalls();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ schema: 1, hosts: { 'a.test': { class: 'policy', secret: 'hunter2' } } }));
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(' '));
  try {
    assert.equal(W.loadRuleSet().user, undefined);
    fs.writeFileSync(path.join(dir, 'rules.json'), '{not json');
    assert.equal(W.loadRuleSet().user, undefined);
  } finally {
    console.error = orig;
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0], /user wall rules rejected .*ignored/);
  assert.doesNotMatch(lines.join('\n'), /hunter2/);
});

test('globs match the pathname only: * within a segment, ** across, /**/ may be empty', () => {
  const g = (p, s) => W.globRegExp(p).test(s);
  assert.ok(g('/**/*.json', '/r/mcp/search.json'));
  assert.ok(g('/**/*.json', '/new.json'));
  assert.ok(!g('/**/*.json', '/r/mcp/search.json.html'));
  assert.ok(g('/r/*/new/', '/r/forhire/new/'));
  assert.ok(!g('/r/*/new/', '/r/a/b/new/'));
  assert.ok(g('/**', '/anything/at/all'));
  assert.ok(g('/itm/?', '/itm/7'));
  assert.ok(!g('/a.b', '/aXb'), 'a dot is literal');
  // The query never reaches the matcher: the rule is matched on new URL(url).pathname.
  const set = { shipped: W.checkRules({ schema: 1, hosts: { 'x.test': { paths: [{ match: '/**/*.json', class: 'policy' }] } } }, 'shipped').rules };
  assert.equal(W.effectiveRule(set, 'https://x.test/a/b.json?q=1').class, 'policy');
  assert.equal(W.effectiveRule(set, 'https://x.test/a/b?f=c.json').class, undefined);
});

test('hosts: exact, or *.suffix for subdomains (longest wins, exact beats it)', () => {
  assert.ok(W.hostMatches('*.example.org', 'a.example.org'));
  assert.ok(W.hostMatches('*.example.org', 'a.b.example.org'));
  assert.ok(!W.hostMatches('*.example.org', 'example.org'));
  assert.ok(!W.hostMatches('*.example.org', 'badexample.org'));
  assert.ok(W.hostMatches('example.org', 'example.org'));
  const set = {
    shipped: W.checkRules(
      { schema: 1, hosts: { '*.example.org': { gpu: false }, '*.b.example.org': { gpu: true }, 'c.b.example.org': { identity: 'host' } } },
      'shipped',
    ).rules,
  };
  assert.equal(W.effectiveRule(set, 'https://a.example.org/').gpu, false);
  assert.equal(W.effectiveRule(set, 'https://x.b.example.org/').gpu, true);
  assert.deepEqual(W.effectiveRule(set, 'https://c.b.example.org/'), { identity: 'host' });
  assert.deepEqual(W.effectiveRule(set, 'https://other.test/'), {});
});

test('merge: shipped < user, field by field; the first matching path wins; a user auto drops a shipped policy', () => {
  const shipped = W.checkRules(
    {
      schema: 1,
      hosts: {
        'www.reddit.com': {
          gpu: true,
          paths: [
            { match: '/**/*.json', class: 'policy', advice: 'html-page-or-login' },
            { match: '/**', identity: 'host' },
          ],
        },
      },
    },
    'shipped',
  ).rules;
  const set = { shipped };
  assert.deepEqual(W.effectiveRule(set, 'https://www.reddit.com/r/mcp/search.json'), {
    gpu: true,
    class: 'policy',
    advice: 'html-page-or-login',
    classFrom: 'shipped',
  });
  assert.deepEqual(W.effectiveRule(set, 'https://www.reddit.com/r/forhire/new/'), { gpu: true, identity: 'host' });
  const user = W.checkRules({ schema: 1, hosts: { 'www.reddit.com': { gpu: false, paths: [{ match: '/**/*.json', class: 'auto', pin: 'gpu' }] } } }, 'user').rules;
  const both = W.effectiveRule({ shipped, user }, 'https://www.reddit.com/r/mcp/search.json');
  assert.equal(both.class, 'auto');
  assert.equal(both.classFrom, 'user');
  assert.equal(both.advice, undefined);
  assert.equal(both.gpu, false);
  assert.equal(both.pin, 'gpu');
});

test('budgets: a rule only lowers a ceiling; hard caps and floors hold whatever the files say', () => {
  const shipped = W.checkRules(SHIPPED, 'shipped').rules;
  const base = W.effectiveBudgets({ shipped });
  assert.deepEqual(base, {
    autoRungsPerFetch: 3,
    autoMsPerFetch: 60_000,
    attemptsPerKeyPerDay: 12,
    windowsPerHostPerDay: 2,
    cooldownMs: 1_800_000,
    minIntervalMs: 2_000,
  });
  // A user cannot raise anything past the shipped value, let alone the hard caps.
  const greedy = W.checkRules(
    { schema: 1, budgets: { autoRungsPerFetch: 99, autoMsPerFetch: 999_999, attemptsPerKeyPerDay: 999, windowsPerHostPerDay: 99, cooldownMs: 0, minIntervalMs: 0 } },
    'user',
  ).rules;
  const g = W.effectiveBudgets({ shipped, user: greedy });
  assert.equal(g.autoRungsPerFetch, 3);
  assert.equal(g.autoMsPerFetch, 60_000);
  assert.equal(g.attemptsPerKeyPerDay, 12);
  assert.equal(g.windowsPerHostPerDay, 2);
  assert.equal(g.cooldownMs, W.HARD_FLOORS.cooldownMs);
  assert.equal(g.minIntervalMs, W.HARD_FLOORS.minIntervalMs);
  // Even a shipped file cannot exceed the hard caps.
  const wild = W.checkRules({ schema: 1, budgets: { autoRungsPerFetch: 50, autoMsPerFetch: 600_000, attemptsPerKeyPerDay: 500, windowsPerHostPerDay: 9 } }, 'shipped').rules;
  const h = W.effectiveBudgets({ shipped: wild });
  assert.equal(h.autoRungsPerFetch, W.HARD_CAPS.autoRungsPerFetch);
  assert.equal(h.autoMsPerFetch, W.HARD_CAPS.autoMsPerFetch);
  assert.equal(h.attemptsPerKeyPerDay, W.HARD_CAPS.attemptsPerKeyPerDay);
  assert.equal(h.windowsPerHostPerDay, W.HARD_CAPS.windowsPerHostPerDay);
  // Lowering works; a host's own pacing still keeps the floor.
  const shy = W.checkRules({ schema: 1, budgets: { windowsPerHostPerDay: 0, attemptsPerKeyPerDay: 0 } }, 'user').rules;
  assert.equal(W.effectiveBudgets({ shipped, user: shy }).windowsPerHostPerDay, 0);
  assert.equal(W.effectiveBudgets({ shipped, user: shy }).attemptsPerKeyPerDay, 1, 'at least the one render a fetch is');
  assert.equal(W.effectiveBudgets({ shipped }, 10).minIntervalMs, 350);
  assert.equal(W.effectiveBudgets({ shipped }, 5000).minIntervalMs, 5000);
  // N2: no rule can raise one pacing wait past the hard cap.
  assert.equal(W.HARD_CAPS.minIntervalMs, 60_000);
  assert.equal(W.effectiveBudgets({ shipped }, 3_600_000).minIntervalMs, 60_000, 'a host pacing rule');
  const slow = W.checkRules({ schema: 1, budgets: { minIntervalMs: 7 * 86_400_000 } }, 'user').rules;
  assert.equal(W.effectiveBudgets({ shipped, user: slow }).minIntervalMs, 60_000, 'a user budget');
  // No shipped file at all: the strictest built-ins, never unbounded.
  const none = W.effectiveBudgets({});
  assert.equal(none.autoRungsPerFetch, 0);
  assert.equal(none.windowsPerHostPerDay, 1);
  assert.deepEqual(W.ladderOf({}), ['baseline', 'human-window']);
});

test('learned state: owner-only, by host, safe file names, read from disk every time', () => {
  const dir = freshWalls();
  const now = Date.now();
  assert.ok(W.learnedPath('www.reddit.com').startsWith(path.join(dir, 'learned') + path.sep));
  assert.equal(path.basename(W.learnedPath('www.reddit.com')), 'www.reddit.com.json');
  for (const host of ['[::1]', '..', 'a..b', 'x/../../etc', 'UPPER.test']) {
    const p = W.learnedPath(host);
    assert.equal(path.dirname(p), path.join(dir, 'learned'), host);
    if (host !== 'UPPER.test') assert.match(path.basename(p), /^_h-[0-9a-f]{32}\.json$/, host);
  }
  // F2 (security O3 review): a plain host that looks like a hash never shares a hashed host's file.
  const hashed = path.basename(W.learnedPath('[::1]:9'), '.json');
  assert.notEqual(W.learnedPath(hashed), W.learnedPath('[::1]:9'));
  assert.notEqual(W.learnedPath(hashed.slice(1)), W.learnedPath('[::1]:9'));
  assert.equal(path.basename(W.learnedPath('www.reddit.com:8443')), 'www.reddit.com_8443.json');
  const r = W.updateHostState('a.test', now, (s) => W.takeWindow(s, now, 2));
  assert.deepEqual(r, { ok: true, value: true });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(W.learnedPath('a.test')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(dir, 'learned')).mode & 0o777, 0o700);
  }
  // Another writer changes the file: the next read sees it (no memory cache).
  const raw = JSON.parse(fs.readFileSync(W.learnedPath('a.test'), 'utf8'));
  raw.windows.push(now);
  fs.writeFileSync(W.learnedPath('a.test'), JSON.stringify(raw));
  assert.equal(W.updateHostState('a.test', now, (s) => W.takeWindow(s, now, 2)).value, false, 'two windows: the budget is spent');
  // Rolling day: a window from 24 h ago no longer counts.
  assert.equal(W.updateHostState('a.test', now + W.DAY_MS, (s) => W.takeWindow(s, now + W.DAY_MS, 2)).value, true);
  // No temp or lock file is left behind.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'learned')), ['a.test.json']);
});

test('learned state is strict: unknown keys, bad shapes or labels make it corrupt', () => {
  const ok = { schema: 1, windows: [1], keys: { '*.json': { attempts: [1], failures: { baseline: 1 } } } };
  assert.ok(W.checkHostState(ok));
  const bad = [
    { ...ok, extra: 1 },
    { ...ok, keys: { 'no-slash': { attempts: [], failures: {} } } },
    { ...ok, keys: { '*.json': { attempts: ['x'], failures: {} } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: { teleport: 1 } } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, note: 'page text' } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, exhausted: { since: 1, until: 2, fp: 'f', cls: 'fingerprint', reason: 'windows-spent', vendor: 'Evil Co' } } } },
    // O6: the report's HTTP status is an integer in range, cf-mitigated a yes/no only (never the header's value).
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, lastStatus: 99 } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, lastStatus: 403.5 } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, lastStatus: '403' } } },
    { ...ok, keys: { '*.json': { attempts: [], failures: {}, cfMitigated: 'challenge' } } },
  ];
  for (const b of bad) assert.equal(W.checkHostState(b, ['Cloudflare']), undefined, JSON.stringify(b));
  const vend = { ...ok, keys: { '*.json': { attempts: [], failures: {}, exhausted: { since: 1, until: 2, fp: 'f', cls: 'challenge', reason: 'windows-spent', vendor: 'Cloudflare' } } } };
  assert.ok(W.checkHostState(vend, ['Cloudflare']));
  assert.ok(W.checkHostState({ ...ok, keys: { '*.json': { attempts: [], failures: {}, lastStatus: 403, cfMitigated: true } } }));
});

test('a corrupt learned file fails closed for a day after it was written, then is replaced', () => {
  freshWalls();
  const now = Date.now();
  fs.mkdirSync(W.learnedDir(), { recursive: true });
  fs.writeFileSync(W.learnedPath('c.test'), '{"schema":1,"windows":[');
  const read = W.readHostState('c.test', now);
  assert.equal(read.corrupt, true);
  let ran = false;
  const r = W.updateHostState('c.test', now, (s) => ((ran = true), W.takeWindow(s, now, 2)));
  assert.deepEqual(r, { ok: false }, 'no window can be reserved');
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(W.learnedPath('c.test'), 'utf8'), '{"schema":1,"windows":[', 'left as it is');
  // A day after it was written it is no state, and the next write replaces it.
  const later = now + W.DAY_MS + 1000;
  assert.equal(W.readHostState('c.test', later).corrupt, false);
  assert.equal(W.updateHostState('c.test', later, (s) => W.takeWindow(s, later, 2)).value, true);
  assert.ok(W.checkHostState(JSON.parse(fs.readFileSync(W.learnedPath('c.test'), 'utf8'))));
});

test('attempts: a rolling-day cap per key; pruning drops only what aged out', () => {
  freshWalls();
  const t0 = Date.now();
  const got = [];
  for (let i = 0; i < 5; i++) got.push(W.updateHostState('p.test', t0 + i, (s) => W.takeAttempt(s, '*.json', t0 + i, 3)).value);
  assert.deepEqual(got, [true, true, true, false, false]);
  assert.equal(W.updateHostState('p.test', t0 + 10, (s) => W.takeAttempt(s, '/r/', t0 + 10, 3)).value, true, 'another shape has its own budget');
  assert.equal(W.updateHostState('p.test', t0 + W.DAY_MS, (s) => W.takeAttempt(s, '*.json', t0 + W.DAY_MS, 3)).value, true, 'a day on, the first ones aged out');
  const s = W.emptyHostState();
  s.keys['/x/'] = { attempts: [t0 - 2 * W.DAY_MS], failures: { gpu: t0 - 2 * W.DAY_MS }, exhausted: { since: t0 - 8 * W.DAY_MS, until: t0 - W.DAY_MS, fp: 'f', cls: 'fingerprint', reason: 'windows-spent' } };
  s.keys['/y/'] = { attempts: [], failures: {}, policy: { since: t0, until: t0 + 7 * W.DAY_MS, fp: 'f' } };
  W.pruneHostState(s, t0);
  assert.deepEqual(Object.keys(s.keys), ['/y/']);
});

test('the lock: concurrent processes never exceed a cap; a stale lock is taken over, a live one is waited for', async () => {
  const dir = freshWalls();
  const now = Date.now();
  // Eight processes race to reserve windows for one host, with a cap of 3.
  const script = `
    const W = await import(${JSON.stringify(path.join(ROOT, 'dist', 'wall-rules.js'))});
    const out = [];
    for (let i = 0; i < 5; i++) out.push(W.updateHostState('race.test', ${now}, (s) => W.takeWindow(s, ${now}, 3)).value);
    process.stdout.write(JSON.stringify(out));
  `;
  const runs = await Promise.all(
    Array.from({ length: 8 }, () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, E2E_PROOF_MCP_WALLS: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))));
      }),
    ),
  );
  const granted = runs.flat().filter((v) => v === true).length;
  assert.equal(granted, 3, `exactly the cap was granted across processes: ${JSON.stringify(runs)}`);
  assert.equal(JSON.parse(fs.readFileSync(W.learnedPath('race.test'), 'utf8')).windows.length, 3);

  // A lock left by a dead process (or older than 30 s) is taken over.
  const lock = `${W.learnedPath('stale.test')}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: now }));
  const old = new Date(Date.now() - W.LOCK_STALE_MS - 5000);
  fs.utimesSync(lock, old, old);
  assert.equal(W.updateHostState('stale.test', now, (s) => W.takeWindow(s, now, 1)).value, true);
  assert.equal(fs.existsSync(lock), false);
  // A fresh lock held by a live process is not broken: the update gives up and fails closed.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
  const t = Date.now();
  assert.deepEqual(W.updateHostState('stale.test', now, (s) => W.takeWindow(s, now, 5)), { ok: false });
  assert.ok(Date.now() - t >= 2000, 'it waited before giving up');
  assert.ok(fs.existsSync(lock), 'the live lock is left alone');
  fs.rmSync(lock);
});
