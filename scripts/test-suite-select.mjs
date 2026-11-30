// suite_select (src/tools/suite.ts), plan feature-inventory-2026-11-29 Step 5: the read-only tool that
// runs the server's own lib/inventory.mjs `select`. It calls the BUILT handler (dist/tools/suite.js) in
// process, on `git init -b main` scratch repos under a temp dir of this file's own. HOME, XDG and the
// session dirs are pointed at that temp dir BEFORE dist/ is imported, so the handler and the helper it
// spawns see only them. Covers both argument shapes, the Playwright specs list, the read-only promise,
// exit 1 as a result, and every input refusal at the trust boundary (cwd, base, head).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-select-')));
for (const d of ['home', 'cache', 'config', 'state', 'sessions']) fs.mkdirSync(path.join(TMP, d));
Object.assign(process.env, {
  HOME: path.join(TMP, 'home'),
  XDG_CACHE_HOME: path.join(TMP, 'cache'),
  XDG_CONFIG_HOME: path.join(TMP, 'config'),
  XDG_STATE_HOME: path.join(TMP, 'state'),
  PLAYWRIGHT_MCP_SESSIONS: path.join(TMP, 'sessions'),
  E2E_PROOF_MCP_SESSIONS: path.join(TMP, 'sessions'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig'),
  GIT_AUTHOR_NAME: 'select test',
  GIT_AUTHOR_EMAIL: 'select@test.invalid',
  GIT_COMMITTER_NAME: 'select test',
  GIT_COMMITTER_EMAIL: 'select@test.invalid',
});
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { suiteSelectTool } = await import(path.join(REPO, 'dist', 'tools', 'suite.js'));
const call = (args) => suiteSelectTool.handler(args);
const text = (r) => r.content.map((c) => c.text).join('\n');

function git(dir, ...args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
const write = (dir, rel, body) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};

/** The JSON inside the result's one untrusted-content fence. */
function payload(r) {
  assert.equal(r.isError, undefined, text(r));
  const m = /<untrusted-content[^>]*>\n([\s\S]*?)\n<\/untrusted-content>/.exec(text(r));
  assert.ok(m, `no fenced body in: ${text(r)}`);
  return JSON.parse(m[1]);
}

const INVENTORY = {
  version: 1,
  areas: [
    { id: 'cart', sources: ['src/cart'], features: [{ id: 'add-to-cart', status: 'working', tests: [{ runner: 'playwright', file: 'tests/cart.spec.ts' }] }] },
    { id: 'auth', sources: ['src/auth'], features: [{ id: 'login', status: 'working', tests: [{ runner: 'playwright', file: 'tests/login.spec.ts', grep: 'logs in' }] }] },
  ],
};

let n = 0;
/** A committed repo with two areas; returns its path. */
function repo() {
  const dir = path.join(TMP, `repo-${++n}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, 'playwright.config.ts', 'export default {};\n');
  write(dir, 'src/cart/cart.ts', 'export const cart = 1;\n');
  write(dir, 'src/auth/login.ts', 'export const login = 1;\n');
  write(dir, 'tests/cart.spec.ts', "test('adds to cart', () => {});\n");
  write(dir, 'tests/login.spec.ts', "test('logs in', () => {});\n");
  write(dir, 'e2e-features.json', `${JSON.stringify(INVENTORY, null, 2)}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  return dir;
}
/** The change every selection test makes: one cart source edit, one path no area claims. */
function change(dir) {
  write(dir, 'src/cart/cart.ts', 'export const cart = 2;\n');
  write(dir, 'README.md', 'hi\n');
}
const CART = { area: 'cart', feature: 'add-to-cart', runner: 'playwright', file: 'tests/cart.spec.ts' };

test('worktree mode: run set by runner, review set, unmapped, and Playwright specs', async () => {
  const dir = repo();
  change(dir);
  const r = await call({ cwd: dir, worktree: true });
  const p = payload(r);
  assert.equal(p.repository, dir);
  assert.match(p.mode, /^worktree/);
  assert.equal(p.changed, 2);
  assert.deepEqual(p.run, { playwright: [CART] });
  assert.deepEqual(p.review, [CART]);
  assert.deepEqual(p.unmapped, ['README.md']);
  assert.deepEqual(p.specs, ['tests/cart.spec.ts']);
  assert.equal(p.specsOutsideCwd, undefined);
  assert.match(text(r), /run 1 test\(s\) across 1 runner\(s\); review 1; unmapped 1; 1 Playwright spec\(s\)/);
});

test('exit 1 from the helper (review and unmapped non-empty) is a result, and exit 0 is one too', async () => {
  const dir = repo();
  change(dir);
  // The helper itself exits 1 here: the tool must still return the selection, not an error.
  const helper = path.join(REPO, 'templates', 'suite', '.claude', 'skills', 'test-suite', 'lib', 'inventory.mjs');
  const h = spawnSync(process.execPath, [helper, 'select', '--worktree', '--json'], { cwd: dir, encoding: 'utf8' });
  assert.equal(h.status, 1, h.stderr);
  assert.equal(payload(await call({ cwd: dir, worktree: true })).review.length, 1);
  // A clean tree: exit 0, empty sets.
  const clean = repo();
  const p = payload(await call({ cwd: clean, worktree: true }));
  assert.deepEqual([p.changed, p.run, p.review, p.unmapped, p.specs], [0, {}, [], [], []]);
});

test('commits mode: base and head resolve to full commit names and select the same change', async () => {
  const dir = repo();
  change(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'change cart');
  const [b, h] = [git(dir, 'rev-parse', 'HEAD~1'), git(dir, 'rev-parse', 'HEAD')];
  const p = payload(await call({ cwd: dir, base: 'HEAD~1', head: 'main' }));
  assert.equal(p.mode, `commits: ${b} to ${h}`);
  assert.deepEqual(p.run, { playwright: [CART] });
  assert.deepEqual(p.review, [CART]);
  assert.deepEqual(p.unmapped, ['README.md']);
  assert.deepEqual(p.specs, ['tests/cart.spec.ts']);
});

test('cwd in a subfolder: the helper still works at the top, and specs it cannot name go to specsOutsideCwd', async () => {
  const dir = repo();
  change(dir);
  const p = payload(await call({ cwd: path.join(dir, 'src'), worktree: true }));
  assert.equal(p.repository, dir);
  assert.deepEqual(p.run, { playwright: [CART] });
  assert.deepEqual(p.specs, []);
  assert.deepEqual(p.specsOutsideCwd, ['../tests/cart.spec.ts']);
});

test('read-only: a call leaves .git/index and git status exactly as they were', async () => {
  const dir = repo();
  change(dir);
  // Refresh the index once with this test's own git, so only the tool could change it after this.
  const before = git(dir, 'status', '--porcelain');
  const mtime = fs.statSync(path.join(dir, '.git', 'index')).mtimeMs;
  payload(await call({ cwd: dir, worktree: true }));
  payload(await call({ cwd: dir, base: 'HEAD', head: 'HEAD' }));
  assert.equal(fs.statSync(path.join(dir, '.git', 'index')).mtimeMs, mtime);
  assert.equal(git(dir, 'status', '--porcelain'), before);
});

test('cwd refusals: missing, relative, outside a git work tree, a file', async () => {
  const dir = repo();
  write(dir, 'README.md', 'hi\n');
  const outside = fs.mkdtempSync(path.join(TMP, 'no-git-'));
  const cases = [
    [{ worktree: true }, /^cwd is required/],
    [{ cwd: '', worktree: true }, /^cwd is required/],
    [{ cwd: 'src', worktree: true }, /^cwd must be an absolute path/],
    [{ cwd: outside, worktree: true }, /^cwd is not inside a git work tree/],
    [{ cwd: path.join(dir, 'README.md'), worktree: true }, /^cwd is not a directory/],
    [{ cwd: path.join(dir, 'no-such-dir'), worktree: true }, /^cwd is not a directory/],
  ];
  for (const [args, re] of cases) {
    const r = await call(args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), re, JSON.stringify(args));
  }
});

test('cwd refusal: a bare-repository directory inside the project is never the repository (safe.bareRepository=explicit)', async () => {
  // A plain bare repo is already refused by `rev-parse --show-toplevel` (no work tree). This one is not:
  // bare layout, core.bare=false and core.worktree pointing back at the project, so only the flag stops it.
  const dir = repo();
  const bare = path.join(dir, 'vendor', 'evil');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(dir, 'init', '-q', '--bare', bare);
  git(bare, 'config', 'core.bare', 'false');
  git(bare, 'config', 'core.worktree', '../..');
  write(dir, 'README.md', 'hi\n');
  const r = await call({ cwd: bare, worktree: true });
  assert.equal(r.isError, true, text(r));
  assert.match(text(r), /^cwd is not inside a git work tree/);
  // A linked worktree (a .git file, not a bare directory) is still a work tree under the flag.
  const linked = path.join(TMP, `linked-${++n}`);
  git(dir, 'worktree', 'add', '-q', linked);
  change(linked);
  assert.deepEqual(payload(await call({ cwd: linked, worktree: true })).run, { playwright: [CART] });
});

test('shape refusals: both shapes, neither shape, a non-boolean worktree', async () => {
  const dir = repo();
  for (const args of [{ cwd: dir, worktree: true, base: 'HEAD', head: 'HEAD' }, { cwd: dir }, { cwd: dir, worktree: false }]) {
    const r = await call(args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(text(r), /^pass either \{ cwd, base, head \} or \{ cwd, worktree: true \}/);
  }
  const r = await call({ cwd: dir, worktree: 'yes' });
  assert.equal(r.isError, true);
  assert.match(text(r), /^worktree must be true or false/);
});

test('base/head refusals: an option, a tree, a path, an unknown name, a control character, a missing head', async () => {
  const dir = repo();
  const marker = path.join(TMP, 'option-injected');
  const cases = [
    [`--output=${marker}`, /^base is not a commit: --output=/],
    ['HEAD^{tree}', /^base is not a commit in /],
    ['HEAD:README.md', /^base is not a commit in /],
    ['no-such-branch', /^base is not a commit in /],
    ['HEAD\n--all', /^base is not a commit: "HEAD\\n--all"/],
    ['', /^base must be a non-empty string/],
    ['x'.repeat(300), /^base is not a commit: /],
  ];
  for (const [base, re] of cases) {
    const r = await call({ cwd: dir, base, head: 'HEAD' });
    assert.equal(r.isError, true, JSON.stringify(base));
    assert.match(text(r), re, JSON.stringify(base));
  }
  const r = await call({ cwd: dir, base: 'HEAD' });
  assert.equal(r.isError, true);
  assert.match(text(r), /^head must be a non-empty string/);
  assert.equal(fs.existsSync(marker), false, 'an option-shaped base must never reach git');
});

test('a helper refusal (no e2e-features.json) is an error with its message fenced', async () => {
  const dir = repo();
  fs.rmSync(path.join(dir, 'e2e-features.json'));
  const r = await call({ cwd: dir, worktree: true });
  assert.equal(r.isError, true);
  assert.match(text(r), /^suite_select: the inventory helper refused \(exit 2\)/);
  assert.match(text(r), /<untrusted-content[^>]*>[\s\S]*no e2e-features\.json[\s\S]*<\/untrusted-content>/);
});
