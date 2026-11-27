// The anti-loosening gate and coverage check (templates/suite/.claude/skills/test-suite/lib/gate.mjs)
// and the inert hook samples beside it (hooks/), plan/e2e-proof-mcp.md Stage 6, boxes 1, 3 and 4.
// Every repository is a `git init -b main` scratch repo under a temp dir of this file's own, with
// a temp HOME and XDG dirs; a hook is installed only into such a scratch repo (G4). The gate is
// run from a copy inside the scratch repo, away from the package, as CI and a hook run it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scaffold, SUITE_TEMPLATE_DIR } from '../dist/scaffold.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SKILL = path.join(REPO, 'templates', 'suite', '.claude', 'skills', 'test-suite');
const GATE_SRC = path.join(SKILL, 'lib', 'gate.mjs');
const HOOKS = path.join(SKILL, 'hooks');
const GATE_REL = '.claude/skills/test-suite/lib/gate.mjs';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-')));
for (const d of ['home', 'cache', 'config', 'state']) fs.mkdirSync(path.join(TMP, d));
const ENV = {
  ...process.env,
  HOME: path.join(TMP, 'home'),
  XDG_CACHE_HOME: path.join(TMP, 'cache'),
  XDG_CONFIG_HOME: path.join(TMP, 'config'),
  XDG_STATE_HOME: path.join(TMP, 'state'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(TMP, 'gitconfig'),
  GIT_AUTHOR_NAME: 'gate test',
  GIT_AUTHOR_EMAIL: 'gate@test.invalid',
  GIT_COMMITTER_NAME: 'gate test',
  GIT_COMMITTER_EMAIL: 'gate@test.invalid',
  NODE_TEST_CONTEXT: '',
};
fs.writeFileSync(ENV.GIT_CONFIG_GLOBAL, '');
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function sh(dir, cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: ENV, ...opts });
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
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const edit = (dir, rel, from, to) => {
  const t = read(dir, rel);
  assert.ok(t.includes(from), `${rel} has no ${from}`);
  write(dir, rel, t.replace(from, to));
};

const CONFIG = {
  project: 'demo',
  integrity: { mode: 'enforce', allow: [] },
  errorCapture: { urlAllowlist: [], fail4xx: true },
  sandbox: { refuseIfSet: ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] },
  masks: [],
  changes: { surfaces: [':(glob)src/cli/**'] },
  proof: { run: ['node', 'tests/run.mjs'], suiteFiles: ['tests'] },
};
const SPEC = `test('greets', async () => {
  expect(out).toMatch(/^Hello world$/);
  expect(n).toBe(2);
  await page.waitForTimeout(1000);
});
`;
const CHECKS = `check "the help prints" "my-cli --help | grep -q Usage"
x=$HOME
`;

let count = 0;
/** A committed scratch repo with the gate copied in, as a scaffolded project has it. */
function repo({ config = CONFIG } = {}) {
  const dir = path.join(TMP, `r${++count}`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  if (config) write(dir, 'e2e-suite.config.json', `${JSON.stringify(config, null, 2)}\n`);
  write(dir, 'tests/a.spec.js', SPEC);
  write(dir, 'tests/run.sh', CHECKS);
  write(dir, 'src/cli/main.js', 'export const main = () => "Hello world";\n');
  write(dir, 'src/lib.js', 'export const two = 2;\n');
  write(dir, GATE_REL, fs.readFileSync(GATE_SRC));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}
const commit = (dir, msg = 'change') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
};
const gate = (dir, ...args) => sh(dir, process.execPath, [path.join(dir, GATE_REL), ...args]);
const findings = (r) => r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const msgFile = (body) => {
  const f = path.join(TMP, `msg-${++count}`);
  fs.writeFileSync(f, body);
  return f;
};

/* ---- loosen ---------------------------------------------------------- */

const LOOSENINGS = [
  ['a dropped check', (d) => edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', ''), 'dropped-check'],
  ['a dropped check() line in a shell suite', (d) => edit(d, 'tests/run.sh', 'check "the help prints" "my-cli --help | grep -q Usage"\n', ''), 'dropped-check'],
  ['an added .skip', (d) => edit(d, 'tests/a.spec.js', "test('greets'", "test.skip('greets'"), 'dropped-check'],
  ['an added || true', (d) => edit(d, 'tests/run.sh', 'grep -q Usage"', 'grep -q Usage || true"'), 'dropped-check'],
  ['a deleted test file', (d) => fs.rmSync(path.join(d, 'tests/a.spec.js')), 'dropped-check'],
  ['a removed anchor', (d) => edit(d, 'tests/a.spec.js', '/^Hello world$/', '/Hello world$/'), 'widened-regex'],
  ['an added .*', (d) => edit(d, 'tests/a.spec.js', '/^Hello world$/', '/^Hello.*world$/'), 'widened-regex'],
  ['an added i flag', (d) => edit(d, 'tests/a.spec.js', '/^Hello world$/', '/^Hello world$/i'), 'widened-regex'],
  ['an added |', (d) => edit(d, 'tests/a.spec.js', '/^Hello world$/', '/^Hello world$|^Bye$/'), 'widened-regex'],
  ['a longer timeout', (d) => edit(d, 'tests/a.spec.js', 'waitForTimeout(1000)', 'waitForTimeout(5000)'), 'longer-timeout'],
  ['a new mask', (d) => edit(d, 'e2e-suite.config.json', '"masks": []', '"masks": [{ "regex": ".*", "replace": "" }]'), 'mask'],
  ['integrity turned to report', (d) => edit(d, 'e2e-suite.config.json', '"mode": "enforce"', '"mode": "report"'), 'mask'],
  ['fail4xx turned off', (d) => edit(d, 'e2e-suite.config.json', '"fail4xx": true', '"fail4xx": false'), 'mask'],
  ['a name dropped from sandbox.refuseIfSet', (d) => edit(d, 'e2e-suite.config.json', '"CLAUDE_CONFIG_DIR",', ''), 'mask'],
  ['proof.suiteFiles changed', (d) => edit(d, 'e2e-suite.config.json', '"suiteFiles": [\n      "tests"\n    ]', '"suiteFiles": []'), 'self-disable'],
  ['a surface dropped', (d) => edit(d, 'e2e-suite.config.json', '":(glob)src/cli/**"', ''), 'self-disable'],
];

test('loosen: each fixed signal, with no product change, is a finding (exit 1)', () => {
  for (const [what, change, kind] of LOOSENINGS) {
    const d = repo();
    change(d);
    commit(d);
    const r = gate(d, 'loosen', 'HEAD~1', 'HEAD');
    assert.equal(r.status, 1, `${what}: ${r.stdout}${r.stderr}`);
    const f = findings(r);
    assert.ok(f.some((x) => x.kind === kind && !x.waived), `${what}: ${r.stdout}`);
    for (const x of f) assert.deepEqual(Object.keys(x).sort(), ['kind', 'line', 'path'], `${what}: ${JSON.stringify(x)}`);
  }
});

test('loosen: a Test-Loosening-OK trailer waives the finding, which is still printed', () => {
  const d = repo();
  edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '');
  commit(d);
  const r = gate(d, 'loosen', 'HEAD~1', 'HEAD', '--message-file', msgFile('drop a check\n\nTest-Loosening-OK: the field is gone\n'));
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(findings(r), [{ kind: 'dropped-check', path: 'tests/a.spec.js', line: 2, waived: 'Test-Loosening-OK' }]);
  // A trailer key with no value, or the key in the body, is not a trailer.
  const r2 = gate(d, 'loosen', 'HEAD~1', 'HEAD', '--message-file', msgFile('Test-Loosening-OK: fine\n\nbody text\n'));
  assert.equal(r2.status, 1);
});

test('loosen: a product change in the same diff explains it, except self-disable and under --no-product-escape', () => {
  const d = repo();
  edit(d, 'tests/a.spec.js', 'waitForTimeout(1000)', 'waitForTimeout(5000)');
  edit(d, 'src/lib.js', '2', '3');
  commit(d);
  const r = gate(d, 'loosen', 'HEAD~1', 'HEAD');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(findings(r), [{ kind: 'longer-timeout', path: 'tests/a.spec.js', line: 4, waived: 'product-change' }]);
  const strict = gate(d, 'loosen', 'HEAD~1', 'HEAD', '--no-product-escape');
  assert.equal(strict.status, 1);
  assert.ok(findings(strict).every((x) => !x.waived));

  const s = repo();
  edit(s, 'e2e-suite.config.json', '":(glob)src/cli/**"', '');
  edit(s, 'src/lib.js', '2', '3');
  commit(s);
  const rs = gate(s, 'loosen', 'HEAD~1', 'HEAD');
  assert.equal(rs.status, 1, 'a product change does not explain shrinking the gate itself');
});

test('loosen: pure tightening, shell pipes, $VARs, a rename and a new test are no finding', () => {
  const d = repo();
  edit(d, 'tests/a.spec.js', '/^Hello world$/', '/^Hello world!$/');
  edit(d, 'tests/a.spec.js', 'waitForTimeout(1000)', 'waitForTimeout(500)');
  edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '  expect(n).toBe(2);\n  expect(n).toBeGreaterThan(1);\n');
  edit(d, 'tests/run.sh', 'grep -q Usage"', 'grep -q Usage | cat"');
  edit(d, 'tests/run.sh', 'x=$HOME', 'x=$HOME2');
  write(d, 'tests/b.spec.js', "test('new', () => { expect(1).toBe(1); });\n");
  edit(d, 'e2e-suite.config.json', '"CODEX_HOME"', '"CODEX_HOME", "TMUX"');
  commit(d);
  const r = gate(d, 'loosen', 'HEAD~1', 'HEAD');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
  git(d, 'mv', 'tests/a.spec.js', 'tests/renamed.spec.js');
  commit(d);
  const rn = gate(d, 'loosen', 'HEAD~1', 'HEAD');
  assert.equal(rn.status, 0, `a moved spec is not "all checks dropped": ${rn.stdout}`);
});

test('gate: a bad tree-ish or bad usage is an internal error (exit 2), never a finding', () => {
  const d = repo();
  for (const args of [['loosen', 'HEAD', 'nope'], ['loosen', 'HEAD'], ['frob', 'HEAD', 'HEAD'], ['loosen', '--worktree', 'HEAD', 'HEAD'], ['loosen', 'HEAD', 'HEAD', '--bogus']]) {
    const r = gate(d, ...args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '');
  }
});

/* ---- coverage -------------------------------------------------------- */

test('coverage: a surface change with no test change is a finding; with a test change, clean; No-Test-Needed waives', () => {
  const d = repo();
  edit(d, 'src/cli/main.js', 'Hello world', 'Hello there');
  commit(d);
  const r = gate(d, 'coverage', 'HEAD~1', 'HEAD');
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(findings(r), [{ kind: 'coverage', path: 'src/cli/main.js', line: 0 }]);
  const w = gate(d, 'coverage', 'HEAD~1', 'HEAD', '--message-file', msgFile('reword\n\nNo-Test-Needed: copy only\n'));
  assert.equal(w.status, 0);
  assert.deepEqual(findings(w), [{ kind: 'coverage', path: 'src/cli/main.js', line: 0, waived: 'No-Test-Needed' }]);

  edit(d, 'src/cli/main.js', 'Hello there', 'Hello again');
  edit(d, 'tests/a.spec.js', '/^Hello world$/', '/^Hello again$/');
  commit(d);
  const c = gate(d, 'coverage', 'HEAD~1', 'HEAD');
  assert.equal(c.status, 0);
  assert.equal(c.stdout, '');
  // A change outside the surfaces is not asked about.
  edit(d, 'src/lib.js', '2', '3');
  commit(d);
  assert.equal(gate(d, 'coverage', 'HEAD~1', 'HEAD').stdout, '');
});

test('coverage: unset surfaces never fires; no config at all is exit 0 and silent', () => {
  const { changes, ...noSurfaces } = CONFIG;
  for (const config of [noSurfaces, { ...CONFIG, changes: { surfaces: [] } }, null]) {
    const d = repo({ config });
    edit(d, 'src/cli/main.js', 'Hello world', 'Hello there');
    commit(d);
    for (const r of [gate(d, 'coverage', 'HEAD~1', 'HEAD'), gate(d, 'coverage', '--worktree')]) {
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '');
    }
  }
});

test('coverage --worktree: an uncommitted or untracked surface change with no test change', () => {
  const d = repo();
  assert.equal(gate(d, 'coverage', '--worktree').status, 0);
  write(d, 'src/cli/flag.js', 'export const flag = "--x";\n');
  const r = gate(d, 'coverage', '--worktree');
  assert.equal(r.status, 1);
  assert.deepEqual(findings(r), [{ kind: 'coverage', path: 'src/cli/flag.js', line: 0 }]);
  write(d, 'tests/flag.spec.js', "test('flag', () => expect(1).toBe(1));\n");
  assert.equal(gate(d, 'coverage', '--worktree').status, 0);
  // No HEAD yet: nothing to compare with, silent.
  const empty = path.join(TMP, 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q', '-b', 'main');
  write(empty, GATE_REL, fs.readFileSync(GATE_SRC));
  write(empty, 'src/cli/x.js', '1\n');
  const e = gate(empty, 'coverage', '--worktree');
  assert.equal(e.status, 0);
  assert.equal(e.stdout, '');
});

/* ---- the commit-msg hook sample, in a scratch repo only --------------- */

function withHook() {
  const d = repo();
  const hook = path.join(d, '.git', 'hooks', 'commit-msg');
  fs.copyFileSync(path.join(HOOKS, 'commit-msg.sample'), hook);
  fs.chmodSync(hook, 0o755);
  return d;
}
const head = (d) => git(d, 'rev-parse', 'HEAD');

test('commit-msg hook: blocks `git commit -a` loosening, lets a trailer or a product change through', () => {
  const d = withHook();
  const before = head(d);
  edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '');
  const r = sh(d, 'git', ['commit', '-q', '-a', '-m', 'drop a check']);
  assert.notEqual(r.status, 0, 'blocked');
  assert.match(r.stderr, /test gate \(loosen\): \{"kind":"dropped-check","path":"tests\/a\.spec\.js","line":2\}/);
  assert.match(r.stderr, /Test-Loosening-OK/);
  assert.equal(head(d), before);
  const ok = sh(d, 'git', ['commit', '-q', '-a', '-m', 'drop a check\n\nTest-Loosening-OK: the check was a duplicate']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stderr, /"waived":"Test-Loosening-OK"/, 'a waived finding is still printed');

  const p = withHook();
  edit(p, 'tests/a.spec.js', 'waitForTimeout(1000)', 'waitForTimeout(9000)');
  edit(p, 'src/lib.js', '2', '3');
  const prod = sh(p, 'git', ['commit', '-q', '-a', '-m', 'slower product, longer wait']);
  assert.equal(prod.status, 0, prod.stderr);
  assert.match(prod.stderr, /"waived":"product-change"/);
});

test('commit-msg hook: a pathspec commit is judged on what it commits, not on the work tree', () => {
  const d = withHook();
  const before = head(d);
  edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '');
  edit(d, 'src/lib.js', '2', '3'); // changed on disk, NOT part of this commit
  const r = sh(d, 'git', ['commit', '-q', '-m', 'drop a check', '--', 'tests/a.spec.js']);
  assert.notEqual(r.status, 0, `an uncommitted product change does not explain it: ${r.stderr}`);
  assert.equal(head(d), before);
  const both = sh(d, 'git', ['commit', '-q', '-m', 'both', '--', 'tests/a.spec.js', 'src/lib.js']);
  assert.equal(both.status, 0, both.stderr);
});

test('commit-msg hook: a surface change with no test is blocked until a test or No-Test-Needed comes with it', () => {
  const d = withHook();
  edit(d, 'src/cli/main.js', 'Hello world', 'Hello there');
  const r = sh(d, 'git', ['commit', '-q', '-a', '-m', 'reword']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /test gate \(coverage\): \{"kind":"coverage","path":"src\/cli\/main\.js","line":0\}/);
  const ok = sh(d, 'git', ['commit', '-q', '-a', '-m', 'reword\n\nNo-Test-Needed: wording only']);
  assert.equal(ok.status, 0, ok.stderr);
});

/* ---- the CI sample: the exact run block, against a scratch repo -------- */

function ciScript() {
  const lines = fs.readFileSync(path.join(HOOKS, 'ci-gate.yml.sample'), 'utf8').split('\n');
  const step = lines.findIndex((l) => l.trim() === '- name: anti-loosening gate');
  const run = lines.findIndex((l, i) => i > step && l.trim() === 'run: |');
  assert.ok(step > 0 && run > step, 'the yml has the gate step and its run block');
  const indent = lines[run + 1].match(/^ */)[0].length;
  const body = [];
  for (const l of lines.slice(run + 1)) {
    if (l.trim() && l.match(/^ */)[0].length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

test('CI sample: walks every commit with its own message, gate from BASE; loosening fails, a trailer passes and is summarized', () => {
  const script = ciScript();
  const d = repo();
  const base = head(d);
  const summary = path.join(TMP, `summary-${++count}`);
  const ci = (h, extra = {}) =>
    sh(d, 'bash', ['-c', script], { env: { ...ENV, BASE_SHA: base, HEAD_SHA: h, DEFAULT_BRANCH: 'main', GITHUB_STEP_SUMMARY: summary, ...extra } });

  edit(d, 'tests/run.sh', 'x=$HOME', 'x=$HOME # tidy');
  commit(d, 'tidy');
  const clean = ci(head(d));
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);

  edit(d, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '');
  commit(d, 'drop a check');
  // The PR also rewrites the gate to pass everything: the BASE copy still judges it.
  write(d, GATE_REL, 'process.exit(0);\n');
  commit(d, 'neuter the gate\n\nTest-Loosening-OK: no');
  const bad = ci(head(d));
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /loosen: \{"kind":"dropped-check","path":"tests\/a\.spec\.js","line":2\}/);
  assert.match(fs.readFileSync(summary, 'utf8'), /### test gate: loosen findings in [0-9a-f]+/);

  // The same loosening with its own trailer passes, and the waiver lands in the summary.
  const w = repo();
  const wbase = head(w);
  edit(w, 'tests/a.spec.js', '  expect(n).toBe(2);\n', '');
  commit(w, 'drop a duplicate check\n\nTest-Loosening-OK: duplicate of line 1');
  const wsum = path.join(TMP, `summary-${++count}`);
  const ok = sh(w, 'bash', ['-c', script], { env: { ...ENV, BASE_SHA: wbase, HEAD_SHA: head(w), DEFAULT_BRANCH: 'main', GITHUB_STEP_SUMMARY: wsum } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(fs.readFileSync(wsum, 'utf8'), /"waived":"Test-Loosening-OK"/);

  // An all-zeros `before` (a new branch) falls back to the merge-base with the default branch.
  git(w, 'update-ref', 'refs/remotes/origin/main', wbase);
  const zeros = sh(w, 'bash', ['-c', script], { env: { ...ENV, BASE_SHA: '0'.repeat(40), HEAD_SHA: head(w), DEFAULT_BRANCH: 'main', GITHUB_STEP_SUMMARY: wsum } });
  assert.equal(zeros.status, 0, zeros.stdout + zeros.stderr);
  // A BASE that is not in the checkout fails closed (2), never "no gate yet" (0).
  const gone = sh(w, 'bash', ['-c', script], { env: { ...ENV, BASE_SHA: 'deadbeef'.repeat(5), HEAD_SHA: head(w), DEFAULT_BRANCH: 'main', GITHUB_STEP_SUMMARY: wsum } });
  assert.equal(gone.status, 2, gone.stdout + gone.stderr);
  assert.match(gone.stdout, /base commit deadbeef[0-9a-f]* is not in this checkout/);
});

/* ---- the Stop notice -------------------------------------------------- */

test('Stop notice: one {"systemMessage"} line and exit 0 when the condition holds; silent exit 0 otherwise', () => {
  const stop = path.join(HOOKS, 'stop-notice.mjs');
  const d = repo();
  const run = (input) => sh(TMP, process.execPath, [stop], { input });
  const quiet = run(JSON.stringify({ cwd: d, hook_event_name: 'Stop' }));
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, '');
  edit(d, 'src/cli/main.js', 'Hello world', 'Hello there');
  const r = run(JSON.stringify({ cwd: d, hook_event_name: 'Stop' }));
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(out), ['systemMessage'], 'never decision or additionalContext');
  assert.match(out.systemMessage, /src\/cli\/main\.js/);
  assert.equal(git(d, 'status', '--porcelain'), 'M src/cli/main.js', 'nothing was staged');
  // Garbage input or a folder that is not a repository: still silent, still 0.
  for (const input of ['not json', JSON.stringify({ cwd: TMP })]) {
    const g = run(input);
    assert.equal(g.status, 0);
    assert.equal(g.stdout, '');
  }
});

/* ---- the scaffold writes nothing live ---------------------------------- */

test('scaffold (browser and terminal) writes no live hook, workflow or hook settings; the samples sit at the inert path', () => {
  for (const driver of ['browser', 'terminal']) {
    const out = fs.mkdtempSync(path.join(TMP, `scaffold-${driver}-`));
    const written = scaffold({ templateDir: SUITE_TEMPLATE_DIR, out, driver });
    for (const live of [path.join('.github', 'workflows'), path.join('.git', 'hooks'), path.join('.claude', 'settings.json'), path.join('.codex', 'hooks.json')]) {
      assert.equal(fs.existsSync(path.join(out, live)), false, `${driver}: ${live} exists`);
      assert.ok(!written.some((w) => w === live || w.startsWith(live + path.sep)), `${driver}: wrote ${live}`);
    }
    assert.equal(fs.existsSync(path.join(out, '.github')), false);
    assert.equal(fs.existsSync(path.join(out, '.codex')), false);
    for (const root of ['.claude', '.agents']) {
      for (const f of ['lib/gate.mjs', 'hooks/commit-msg.sample', 'hooks/ci-gate.yml.sample', 'hooks/stop-notice.mjs', 'hooks/stop-notice.json.sample'])
        assert.ok(fs.existsSync(path.join(out, root, 'skills', 'test-suite', f)), `${driver}: ${root} ${f}`);
    }
    const cfg = JSON.parse(fs.readFileSync(path.join(out, 'e2e-suite.config.json'), 'utf8'));
    assert.deepEqual(cfg.changes, { surfaces: [] });
    assert.ok(cfg._doc['changes.surfaces']);
  }
});
