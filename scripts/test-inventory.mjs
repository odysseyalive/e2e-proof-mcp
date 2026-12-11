// The feature inventory helper (templates/suite/.claude/skills/test-suite/lib/inventory.mjs), plan
// feature-inventory-2026-11-29 Steps 1-2. Every repository is a `git init -b main` scratch repo under
// a temp dir of this file's own, with a temp HOME and XDG dirs. The helper runs from the server's
// template folder with cwd set to the scratch repo (as suite_select runs it), and once as a project
// copy beside gate.mjs (as a scaffolded project runs it). Nothing here imports dist/.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const LIB = path.join(REPO, 'templates', 'suite', '.claude', 'skills', 'test-suite', 'lib');
const INVENTORY = path.join(LIB, 'inventory.mjs');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-')));
for (const d of ['home', 'cache', 'config', 'state']) fs.mkdirSync(path.join(TMP, d));
const ENV = {
  ...process.env,
  HOME: path.join(TMP, 'home'),
  XDG_CACHE_HOME: path.join(TMP, 'cache'),
  XDG_CONFIG_HOME: path.join(TMP, 'config'),
  XDG_STATE_HOME: path.join(TMP, 'state'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig'),
  GIT_AUTHOR_NAME: 'inventory test',
  GIT_AUTHOR_EMAIL: 'inventory@test.invalid',
  GIT_COMMITTER_NAME: 'inventory test',
  GIT_COMMITTER_EMAIL: 'inventory@test.invalid',
  NODE_TEST_CONTEXT: '',
};
fs.writeFileSync(ENV.GIT_CONFIG_GLOBAL, '');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function sh(dir, cmd, args) {
  return spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: ENV });
}
function git(dir, ...args) {
  const r = sh(dir, 'git', args);
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const write = (dir, rel, body) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};
const commit = (dir, msg = 'change') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
};
const inventory = (dir, ...args) => sh(dir, process.execPath, [INVENTORY, ...args]);
const json = (r) => JSON.parse(r.stdout);
const lines = (r) => r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));

let count = 0;
/** A committed scratch repo holding `files` ({ rel: body }). */
function repo(files) {
  const dir = path.join(TMP, `r${++count}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, body] of Object.entries(files)) write(dir, rel, body);
  commit(dir, 'base');
  return dir;
}
const runnerOf = (out, file) => out.draft.unmapped.tests.find((t) => t.file === file)?.runner;

/* ---- propose: runner detection ----------------------------------------- */

test('propose: each runner is detected by its config file, scoped to its folder, and nothing is written', () => {
  const dir = repo({
    'playwright.config.ts': "export default { testDir: './e2e' };\n",
    'e2e/login.spec.ts': "test('logs in with a password', async () => {});\ntest.skip('logs out', () => {});\n",
    'vitest.config.ts': 'export default {};\n',
    'src/util.test.ts': "it('adds', () => {});\n",
    'src/util.ts': 'export const add = (a, b) => a + b;\n',
    'cypress.config.js': 'module.exports = {};\n',
    'cypress/e2e/home.cy.js': "describe('home', () => { it('loads', () => {}); });\n",
    'cypress/support/commands.js': '',
    'pkg/jest.config.js': 'module.exports = {};\n',
    'pkg/__tests__/sum.js': "test('sums', () => {});\n",
    'pkg/index.js': '',
    'tests/run.sh': 'check "help" "cli --help"\n',
    'tests/fixtures/page.html': '<p>fixture</p>\n',
    'README.md': '# demo\n',
  });
  const r = inventory(dir, 'propose', '--json');
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(runnerOf(out, 'e2e/login.spec.ts'), 'playwright');
  assert.equal(runnerOf(out, 'src/util.test.ts'), 'vitest', 'outside playwright testDir, so vitest alone claims it');
  assert.equal(runnerOf(out, 'cypress/e2e/home.cy.js'), 'cypress');
  assert.equal(runnerOf(out, 'pkg/__tests__/sum.js'), 'jest');
  assert.equal(runnerOf(out, 'tests/run.sh'), 'unknown', 'DEFAULT_SUITE pattern, no runner');
  assert.equal(runnerOf(out, 'tests/fixtures/page.html'), undefined, 'a fixture is not a test');
  assert.equal(runnerOf(out, 'cypress/support/commands.js'), undefined);
  assert.equal(runnerOf(out, 'playwright.config.ts'), undefined, 'a config file is not a test');
  const pw = out.runners.find((x) => x.runner === 'playwright');
  assert.deepEqual(pw.configs, ['playwright.config.ts']);
  assert.deepEqual(pw.files[0].titles, ['logs in with a password', 'logs out']);
  assert.deepEqual(out.sources, ['pkg', 'src'], 'source folders: not cypress/, e2e/ or tests/');
  assert.deepEqual(out.draft.areas.map((a) => a.sources), [[':(glob)pkg/**'], [':(glob)src/**']]);
  assert.equal(out.draft.version, 1);
  assert.equal(git(dir, 'status', '--porcelain', '--untracked-files=all'), '', 'propose writes nothing');
  assert.ok(!fs.existsSync(path.join(dir, 'e2e-features.json')));
  const t = inventory(dir, 'propose');
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^runner playwright \(playwright\.config\.ts\): 1 test file\(s\)$/m);
  assert.match(t.stdout, /^ {2}tests\/run\.sh \(DEFAULT_SUITE pattern\)$/m);
});

test('propose: a Playwright testDir written with a trailing slash still claims its files', () => {
  const out = json(inventory(repo({ 'playwright.config.ts': "export default { testDir: './e2e/' };\n", 'e2e/a.spec.ts': '' }), 'propose', '--json'));
  assert.equal(runnerOf(out, 'e2e/a.spec.ts'), 'playwright');
});

test('propose: pytest by pytest.ini, by conftest.py, and by pyproject.toml only with [tool.pytest]', () => {
  const py = { 'app/core.py': '', 'test_core.py': 'def test_adds():\n    pass\nclass TestCore:\n    pass\n', 'pkg/core_test.py': 'async def test_waits():\n    pass\n' };
  for (const cfg of [{ 'pytest.ini': '[pytest]\n' }, { 'conftest.py': '' }, { 'pyproject.toml': '[project]\nname = "x"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n' }]) {
    const out = json(inventory(repo({ ...py, ...cfg }), 'propose', '--json'));
    assert.equal(runnerOf(out, 'test_core.py'), 'pytest', Object.keys(cfg)[0]);
    assert.equal(runnerOf(out, 'pkg/core_test.py'), 'pytest', Object.keys(cfg)[0]);
    assert.deepEqual(out.runners[0].files.map((f) => f.titles), [['test_waits'], ['test_adds', 'TestCore']]);
  }
  const none = json(inventory(repo({ ...py, 'pyproject.toml': '[project]\nname = "x"\n' }), 'propose', '--json'));
  assert.deepEqual(none.runners, [], 'a pyproject.toml with no [tool.pytest] detects nothing');
  assert.equal(runnerOf(none, 'test_core.py'), undefined);
});

test('propose: two runners claiming one file at the same depth leave it unknown, naming both', () => {
  const out = json(inventory(repo({ 'playwright.config.ts': 'export default {};\n', 'vitest.config.ts': '', 'src/a.spec.ts': '' }), 'propose', '--json'));
  assert.equal(runnerOf(out, 'src/a.spec.ts'), 'unknown');
  assert.deepEqual(out.unknown[0].claimedBy, ['playwright', 'vitest']);
});

/* ---- select ------------------------------------------------------------ */

const INV = {
  version: 1,
  areas: [
    {
      id: 'checkout',
      title: 'Checkout',
      sources: [':(glob)src/checkout/**'],
      features: [
        { id: 'checkout.pay-card', title: 'Pay by card', status: 'working', tests: [{ runner: 'playwright', file: 'tests/checkout.spec.ts', grep: 'pays by card' }] },
        { id: 'checkout.pay-later', title: 'Pay later', status: 'planned', tests: [{ runner: 'playwright', file: 'tests/later.spec.ts' }] },
      ],
    },
    {
      id: 'account',
      title: 'Account',
      sources: [':(glob)src/account/**'],
      features: [{ id: 'account.login', title: 'Log in', status: 'working', tests: [{ runner: 'cypress', file: 'cypress/e2e/login.cy.js' }] }],
    },
  ],
  unmapped: { tests: [], sources: [] },
};
function shop() {
  return repo({
    'e2e-features.json': `${JSON.stringify(INV, null, 2)}\n`,
    'playwright.config.ts': "export default { testDir: './tests' };\n",
    'cypress.config.js': '',
    'src/checkout/pay.js': 'export const pay = 1;\n',
    'src/account/login.js': 'export const login = 1;\n',
    'tests/checkout.spec.ts': "test('pays by card', () => {});\n",
    'tests/later.spec.ts': '',
    'cypress/e2e/login.cy.js': '',
  });
}
const files = (entries) => entries.map((e) => e.file);

test('select BASE HEAD: a rename counts both paths; out of an area, and within one', () => {
  const dir = shop();
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(dir, 'lib'));
  git(dir, 'mv', 'src/checkout/pay.js', 'lib/pay.js');
  git(dir, 'mv', 'src/account/login.js', 'src/account/signin.js');
  const head = commit(dir, 'move pay, rename login');
  const r = inventory(dir, 'select', base, head, '--json');
  assert.equal(r.status, 1, r.stderr);
  const out = json(r);
  assert.deepEqual(out.changed, ['lib/pay.js', 'src/account/login.js', 'src/account/signin.js', 'src/checkout/pay.js']);
  assert.deepEqual(out.run, [
    { area: 'checkout', feature: 'checkout.pay-card', runner: 'playwright', file: 'tests/checkout.spec.ts', grep: 'pays by card' },
    { area: 'account', feature: 'account.login', runner: 'cypress', file: 'cypress/e2e/login.cy.js' },
  ]);
  assert.deepEqual(files(out.review), ['tests/checkout.spec.ts', 'cypress/e2e/login.cy.js'], 'the areas changed, their tests did not');
  assert.deepEqual(out.unmapped, ['lib/pay.js'], 'the old side of a rename within an area is mapped too');
});

test('select BASE HEAD: a planned feature is not regression coverage; an area whose test changed leaves review', () => {
  const dir = shop();
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'src/checkout/pay.js', 'export const pay = 2;\n');
  write(dir, 'tests/checkout.spec.ts', "test('pays by card', () => { expect(2); });\n");
  const head = commit(dir);
  const r = inventory(dir, 'select', base, head, '--json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = json(r);
  assert.deepEqual(files(out.run), ['tests/checkout.spec.ts'], 'tests/later.spec.ts is planned');
  assert.deepEqual(out.review, []);
  assert.deepEqual(out.unmapped, [], 'a listed test file is mapped');
});

test('select --worktree: new files in a new folder are matched exactly, from any cwd; a test edit empties review', () => {
  const dir = shop();
  write(dir, 'src/account/sso/google.js', 'export const g = 1;\n');
  write(dir, 'notes/todo.md', 'x\n');
  const r = inventory(path.join(dir, 'src'), 'select', '--worktree', '--json');
  assert.equal(r.status, 1, r.stderr);
  const out = json(r);
  assert.deepEqual(out.changed, ['notes/todo.md', 'src/account/sso/google.js']);
  assert.deepEqual(files(out.run), ['cypress/e2e/login.cy.js']);
  assert.deepEqual(files(out.review), ['cypress/e2e/login.cy.js']);
  assert.deepEqual(out.unmapped, ['notes/todo.md'], 'a changed path no area claims');
  fs.rmSync(path.join(dir, 'notes'), { recursive: true });
  write(dir, 'cypress/e2e/login.cy.js', "it('logs in with google', () => {});\n");
  const r2 = inventory(dir, 'select', '--worktree');
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /^review \(0\)/m);
  assert.match(r2.stdout, /^ {2}cypress cypress\/e2e\/login\.cy\.js {2}\(account \/ account\.login\)$/m);
  assert.match(r2.stdout, /^unmapped \(0\)/m);
});

test('select --worktree: files under an un-ignored node_modules are skipped, not listed one by one', () => {
  const dir = shop();
  write(dir, 'node_modules/left-pad/index.js', 'module.exports = 1;\n');
  write(dir, 'node_modules/left-pad/package.json', '{}\n');
  write(dir, 'src/checkout/node_modules/dep/index.js', 'module.exports = 1;\n');
  const r = inventory(dir, 'select', '--worktree', '--json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = json(r);
  assert.deepEqual(out.changed, []);
  assert.deepEqual(out.run, [], 'a vendored file inside an area\'s sources selects nothing');
  assert.deepEqual(out.unmapped, []);
  write(dir, 'src/checkout/pay.js', 'export const pay = 4;\n');
  const s = json(inventory(dir, 'select', '--worktree', '--json'));
  assert.deepEqual(s.changed, ['src/checkout/pay.js'], 'a real change beside them is still seen');
  assert.deepEqual(files(s.run), ['tests/checkout.spec.ts']);
});

test('select: runs as a project copy beside gate.mjs, as a scaffolded project has it', () => {
  const dir = shop();
  for (const f of ['gate.mjs', 'inventory.mjs']) write(dir, `.claude/skills/test-suite/lib/${f}`, fs.readFileSync(path.join(LIB, f)));
  commit(dir, 'skill');
  write(dir, 'src/checkout/pay.js', 'export const pay = 3;\n');
  const r = sh(dir, process.execPath, ['.claude/skills/test-suite/lib/inventory.mjs', 'select', '--worktree', '--json']);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(files(json(r).run), ['tests/checkout.spec.ts']);
});

/* ---- check ------------------------------------------------------------- */

test('check: clean inventory exits 0; a missing test, a dead pathspec, an untested feature and an unlisted test are found', () => {
  const dir = shop();
  const clean = inventory(dir, 'check');
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(clean.stdout, '');
  fs.rmSync(path.join(dir, 'tests/checkout.spec.ts'));
  write(dir, 'tests/refund.spec.ts', "test('refunds', () => {});\n");
  const inv = structuredClone(INV);
  inv.areas[1].sources.push(':(glob)src/billing/**');
  inv.areas[1].features.push({ id: 'account.sso', title: 'SSO', status: 'working', tests: [] });
  write(dir, 'e2e-features.json', JSON.stringify(inv));
  const r = inventory(dir, 'check');
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(lines(r), [
    { kind: 'missing-test', path: 'tests/checkout.spec.ts', area: 'checkout', feature: 'checkout.pay-card' },
    { kind: 'dead-source', path: ':(glob)src/billing/**', area: 'account' },
    { kind: 'untested-feature', path: 'e2e-features.json', area: 'account', feature: 'account.sso' },
    { kind: 'unlisted-test', path: 'tests/refund.spec.ts' },
  ]);
});

// Inputs you don't own (methodology § 11): a feature that parses a program it does not own needs a
// live check beside its typed fixtures; check and foreign name the gap, and an inventory that uses
// neither new field checks and selects byte for byte as before.
test('check: a foreignInput feature with tests but no live check is a no-live-check finding; foreign prints it alone', () => {
  const dir = shop();
  const inv = structuredClone(INV);
  inv.areas[0].features[0].foreignInput = 'tmux status line';
  inv.areas[0].features.push({ id: 'checkout.planned-parse', status: 'planned', foreignInput: 'git log', tests: [] });
  write(dir, 'e2e-features.json', JSON.stringify(inv));
  write(dir, 'tests/refund.spec.ts', "test('refunds', () => {});\n");
  const finding = { kind: 'no-live-check', path: 'e2e-features.json', area: 'checkout', feature: 'checkout.pay-card', program: 'tmux status line' };
  const r = inventory(dir, 'check');
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(lines(r), [finding, { kind: 'unlisted-test', path: 'tests/refund.spec.ts' }], 'a feature with no test is not flagged');
  const only = inventory(dir, 'foreign');
  assert.equal(only.status, 1, only.stderr);
  assert.deepEqual(lines(only), [finding], 'foreign prints the no-live-check findings alone');
});

test('check: a foreignInput feature whose tests include one marked live: true is clean; select carries the mark', () => {
  const dir = shop();
  const inv = structuredClone(INV);
  inv.areas[0].features[0].foreignInput = 'tmux status line';
  inv.areas[0].features[0].tests.push({ runner: 'playwright', file: 'tests/later.spec.ts', live: true });
  write(dir, 'e2e-features.json', JSON.stringify(inv));
  commit(dir);
  const r = inventory(dir, 'check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(inventory(dir, 'foreign').status, 0);
  write(dir, 'src/checkout/pay.js', 'export const pay = 9;\n');
  const s = json(inventory(dir, 'select', '--worktree', '--json'));
  assert.deepEqual(s.run.map((e) => e.live ?? false), [false, true]);
});

test('check/select: an inventory that uses neither foreignInput nor live reads byte for byte as before', () => {
  const dir = shop();
  write(dir, 'src/checkout/pay.js', 'export const pay = 7;\n');
  const plain = { check: inventory(dir, 'check').stdout, select: inventory(dir, 'select', '--worktree', '--json').stdout };
  const inv = structuredClone(INV);
  inv.areas[0].features[0].tests[0].live = false;
  write(dir, 'e2e-features.json', JSON.stringify(inv));
  assert.equal(inventory(dir, 'check').stdout, plain.check, 'live: false is the same as absent');
  const sel = inventory(dir, 'select', '--worktree', '--json').stdout;
  assert.deepEqual(json({ stdout: sel }).run, json({ stdout: plain.select }).run);
  assert.equal(plain.check, '');
  assert.ok(!plain.select.includes('live') && !plain.select.includes('foreignInput'));
});

test('exit 2: a foreignInput that is not a non-empty string, or a live that is not a boolean, is a parse error', () => {
  const dir = shop();
  for (const [mut, re] of [
    [(v) => (v.areas[0].features[0].foreignInput = ''), /foreignInput must be a non-empty string/],
    [(v) => (v.areas[0].features[0].foreignInput = true), /foreignInput must be a non-empty string/],
    [(v) => (v.areas[0].features[0].tests[0].live = 'yes'), /live must be true or false/],
  ]) {
    const v = structuredClone(INV);
    mut(v);
    write(dir, 'e2e-features.json', JSON.stringify(v));
    const r = inventory(dir, 'check');
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, re);
  }
});

// A project whose tests run under `node --test`: no runner config file names them, so only the
// inventory's own `runner: "node"` entries say the project uses that runner.
const NODE_TEST = "import test from 'node:test';\ntest('adds', () => {});\n";
const NODE_INV = {
  version: 1,
  areas: [{ id: 'core', title: 'Core', sources: [':(glob)src/**'], features: [{ id: 'core.add', title: 'Adds', status: 'working', tests: [{ runner: 'node', file: 'scripts/test-add.mjs' }] }] }],
  unmapped: { tests: [], sources: [] },
};
function nodeProject(inv) {
  return repo({
    'e2e-features.json': `${JSON.stringify(inv, null, 2)}\n`,
    'src/add.js': 'export const add = (a, b) => a + b;\n',
    'scripts/test-add.mjs': NODE_TEST,
    'scripts/test-sub.mjs': NODE_TEST,
    'lib/div_test.cjs': "const test = require(\"node:test\");\ntest('divides', () => {});\n",
    // Not node:test scripts: a helper named like one that imports no node:test, a script that is
    // not named like one, and fixtures that import node:test without being named like a test file.
    'scripts/test-helpers.mjs': 'export const near = (a, b) => Math.abs(a - b) < 1e-9;\n',
    'scripts/smoke.mjs': "import test from 'node:test';\n",
    'scripts/fixtures/platform.mjs': "import test from 'node:test';\n",
    'scripts/fixtures/suite/tap-oracle-suite.mjs': NODE_TEST,
  });
}

test('check: with a node runner in the inventory, an unlisted node:test script is found; smoke, fixtures and helpers are not', () => {
  const dir = nodeProject(NODE_INV);
  const r = inventory(dir, 'check');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(lines(r), [
    { kind: 'unlisted-test', path: 'lib/div_test.cjs' },
    { kind: 'unlisted-test', path: 'scripts/test-sub.mjs' },
  ]);
  // A node runner named only in unmapped.tests counts too, and listing a script there mentions it.
  const inv = structuredClone(NODE_INV);
  inv.areas[0].features[0].tests = [{ runner: 'mocha', file: 'scripts/test-add.mjs' }];
  inv.unmapped.tests = [{ runner: 'node', file: 'scripts/test-sub.mjs' }, { runner: 'node', file: 'lib/div_test.cjs' }];
  write(dir, 'e2e-features.json', JSON.stringify(inv));
  const clean = inventory(dir, 'check');
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(clean.stdout, '');
});

test('check: an inventory with no node runner finds nothing new in the same project (backward compatible)', () => {
  const inv = structuredClone(NODE_INV);
  inv.areas[0].features[0].tests = ['scripts/test-add.mjs'];
  const dir = nodeProject(inv);
  const r = inventory(dir, 'check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
});

test('check: a symlinked node:test script is never read through the link, so it is not found', () => {
  const dir = nodeProject(NODE_INV);
  const outside = path.join(TMP, `outside-${++count}-test.mjs`);
  fs.writeFileSync(outside, NODE_TEST);
  fs.symlinkSync(outside, path.join(dir, 'scripts', 'test-link.mjs'));
  const r = inventory(dir, 'check');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(lines(r).map((x) => x.path), ['lib/div_test.cjs', 'scripts/test-sub.mjs']);
});

// The names node --test finds by default. Checked on the predicate itself: through check, every
// script under a tests?/ folder is already claimed by DEFAULT_SUITE, so check's output cannot show
// the test/-folder rule on its own.
test('nodeTestName: the names node --test finds by default, and near misses', async () => {
  const { nodeTestName } = await import(pathToFileURL(INVENTORY).href);
  const yes = ['test.js', 'test.mjs', 'sub/test.cjs', 'test-x.mjs', 'a.test.js', 'a-test.ts', 'a_test.mts', 'lib/div_test.cjs', 'test/a.mjs', 'src/test/deep/b.js', 'test/c.ts', 'test/test/d.cts', 'a/test/b/test/e.js'];
  const no = ['contest/x.mjs', 'latest/x.js', 'tests/y.mjs', 'test-data/z.mjs', 'mytest/a.js', 'test/x.txt', 'test/x.tsx', 'test/.mjs', 'test', 'test/', 'atest.js', 'test.json', 'src/add.js', `${'test/'.repeat(100)}x`];
  assert.deepEqual(yes.filter((p) => !nodeTestName(p)), []);
  assert.deepEqual(no.filter((p) => nodeTestName(p)), []);
});

// v0.20.7 security review F1 (CWE-1333): the test/-folder name test was a regex that backtracked
// over the whole path from every `test/` segment, so a path of many `test/` segments made check's
// time grow with the square of its length (about 10 s for one 130 KB path). The paths go into the
// index only (git keeps a path longer than the file system allows), as a hostile repository's would.
test('check: deep test/test/... paths in the index are named in linear time (F1, CWE-1333)', () => {
  const dir = repo({
    'e2e-features.json': `${JSON.stringify(NODE_INV, null, 2)}\n`,
    'src/add.js': 'export const add = (a, b) => a + b;\n',
    'scripts/test-add.mjs': NODE_TEST,
  });
  const blob = git(dir, 'hash-object', '-w', 'src/add.js');
  const deep = [1, 2, 3].map((i) => `${'test/'.repeat(26000)}x${i}`);
  const add = spawnSync('git', ['update-index', '--index-info'], { cwd: dir, env: ENV, encoding: 'utf8', input: deep.map((p) => `100644 ${blob}\t${p}\n`).join('') });
  assert.equal(add.status, 0, add.stderr);
  assert.equal(git(dir, 'ls-files').split('\n').filter((p) => p.startsWith('test/')).length, 3);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [INVENTORY, 'check'], { cwd: dir, env: ENV, encoding: 'utf8', timeout: 10_000 });
  const ms = Date.now() - t0;
  assert.equal(r.signal, null, `check was still running after ${ms} ms`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
});

test("check: this repository's own inventory is clean, so an unlisted scripts/test-*.mjs fails the release gate", (t) => {
  // The gate may run in a plain copy (no .git) or a copy inside another repository: there is no
  // checkout of this repository to check then, and the test says so instead of checking another one.
  const top = sh(REPO, 'git', ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(REPO)) {
    t.skip('not a git checkout of this repository');
    return;
  }
  const r = inventory(REPO, 'check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
});

test('check: a draft from propose, written as is, checks clean', () => {
  const dir = shop();
  fs.rmSync(path.join(dir, 'e2e-features.json'));
  write(dir, 'e2e-features.json', JSON.stringify(json(inventory(dir, 'propose', '--json')).draft));
  const r = inventory(dir, 'check');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

/* ---- usage and parse errors: exit 2 ------------------------------------ */

test('exit 2: usage, an option as a revision, no inventory, bad JSON, a bad status, a path outside the repository', () => {
  const dir = shop();
  assert.equal(inventory(dir).status, 2);
  assert.equal(inventory(dir, 'select', 'HEAD').status, 2);
  assert.equal(inventory(dir, 'select', '--worktree', 'HEAD').status, 2);
  assert.equal(inventory(dir, 'check', '--json').status, 2);
  assert.equal(inventory(dir, 'propose', '--bogus').status, 2);
  const opt = inventory(dir, 'select', 'HEAD', '--output=x');
  assert.equal(opt.status, 2);
  const outside = path.join(TMP, 'not-a-repo');
  fs.mkdirSync(outside);
  assert.match(inventory(outside, 'check').stderr, /not inside a git repository/);
  const bad = (body, re) => {
    write(dir, 'e2e-features.json', body);
    const r = inventory(dir, 'select', '--worktree');
    assert.equal(r.status, 2, `${body}: ${r.stdout}`);
    assert.match(r.stderr, re);
  };
  bad('{', /does not parse as JSON/);
  bad('{"version":2,"areas":[]}', /version must be 1/);
  const inv = structuredClone(INV);
  inv.areas[0].features[0].status = 'done';
  bad(JSON.stringify(inv), /status must be working, broken or planned/);
  for (const file of ['../outside.spec.ts', '/etc/passwd', 'tests/../../x.ts', '--exec=x']) {
    const v = structuredClone(INV);
    v.areas[0].features[0].tests[0].file = file;
    bad(JSON.stringify(v), /must be a path inside the repository/);
  }
  fs.rmSync(path.join(dir, 'e2e-features.json'));
  const none = inventory(dir, 'check');
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no e2e-features\.json/);
  const r = inventory(dir, 'select', '-x', 'HEAD');
  assert.equal(r.status, 2);
});

/* ---- the inventory is read only as a regular file: exit 2, content-free --- */

const REFUSED = /e2e-features\.json is not a regular file under 1 MB, so it is not read/;

test('exit 2: a symlinked inventory is refused without reading it; the target content never reaches the output', () => {
  const dir = shop();
  const secretDir = path.join(TMP, `secret-${++count}`);
  fs.mkdirSync(secretDir);
  const SECRET = 'SECRET-k3y';
  const target = path.join(secretDir, 'token.txt');
  fs.writeFileSync(target, SECRET);
  fs.rmSync(path.join(dir, 'e2e-features.json'));
  fs.symlinkSync(target, path.join(dir, 'e2e-features.json'));
  const outputs = [];
  for (const args of [['select', '--worktree'], ['select', '--worktree', '--json'], ['select', 'HEAD', 'HEAD'], ['check']]) {
    const r = inventory(dir, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), `${args.join(' ')} leaked the target: ${r.stdout}${r.stderr}`);
    assert.ok(!r.stderr.includes(target), `${args.join(' ')} named the target path`);
    assert.match(r.stderr, REFUSED);
    outputs.push(r.stderr);
  }
  // A dangling link reads the same as a live one: the refusal says nothing of the target.
  fs.rmSync(target);
  const dangling = inventory(dir, 'check');
  assert.equal(dangling.status, 2);
  assert.equal(dangling.stderr, outputs[3]);
});

test('propose: a symlinked test file is never read through the link; a regular one still gives its titles', () => {
  const SECRET = 'SECRET-t1tle';
  const outside = path.join(TMP, `outside-${++count}.spec.ts`);
  fs.writeFileSync(outside, `test('${SECRET}', () => {});\n`);
  const dir = repo({ 'playwright.config.ts': 'export default {};\n', 'tests/real.spec.ts': "test('visible title', () => {});\n" });
  fs.symlinkSync(outside, path.join(dir, 'tests', 'linked.spec.ts'));
  const r = inventory(dir, 'propose', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('visible title'), `a regular test file's title is read: ${r.stdout}`);
  assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), `the link's target was read: ${r.stdout}`);
});

test('exit 2: a folder or an oversized file named e2e-features.json is refused; a regular one still reads', () => {
  const dir = shop();
  const file = path.join(dir, 'e2e-features.json');
  assert.equal(inventory(dir, 'check').status, 0);
  fs.writeFileSync(file, `${JSON.stringify(INV)}${' '.repeat(1 << 20)}\n`);
  const over = inventory(dir, 'check');
  assert.equal(over.status, 2, over.stdout + over.stderr);
  assert.match(over.stderr, REFUSED);
  fs.rmSync(file);
  fs.mkdirSync(file);
  const folder = inventory(dir, 'select', '--worktree');
  assert.equal(folder.status, 2, folder.stdout + folder.stderr);
  assert.match(folder.stderr, REFUSED);
  fs.rmdirSync(file);
  fs.writeFileSync(file, `${JSON.stringify(INV, null, 2)}\n`);
  assert.equal(inventory(dir, 'check').status, 0);
});

test('exit 2: a FIFO named e2e-features.json is refused at once, never opened', { skip: process.platform === 'win32' && 'no mkfifo on Windows' }, () => {
  const dir = shop();
  const file = path.join(dir, 'e2e-features.json');
  fs.rmSync(file);
  const mk = sh(dir, 'mkfifo', [file]);
  assert.equal(mk.status, 0, `mkfifo: ${mk.stderr}`);
  // Opening a FIFO blocks until a writer comes; the timeout turns that hang into a failure.
  const r = spawnSync(process.execPath, [INVENTORY, 'check'], { cwd: dir, encoding: 'utf8', env: ENV, timeout: 10_000 });
  assert.equal(r.error, undefined, `the helper hung on the FIFO: ${r.error}`);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, REFUSED);
});
