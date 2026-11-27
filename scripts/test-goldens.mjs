// CLI goldens (templates/suite/.claude/skills/test-suite/lib/cli-goldens.sh), Stage 4 of
// plan/e2e-proof-mcp.md: golden NAME -- COMMAND... captures a command's stdout, stderr and exit
// code, masks the two streams with goldens.sh's mask, and compares the three with stored goldens,
// reporting through check. A difference FAILs and leaves the goldens byte for byte as they were;
// they are written only when the run starts with GOLDENS_UPDATE=1 in its environment. Every bash
// run here gets an environment built from nothing and runs inside the sandbox (sandbox.sh). No
// tmux server is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { suiteAuditTool } from '../dist/tools/suite.js';

// suite_audit takes the machine-wide e2e slot: a slot directory of its own, as test-suite-audit does.
const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-goldens-slot-'));
process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = slotDir;
process.on('exit', () => fs.rmSync(slotDir, { recursive: true, force: true }));

const SUITE = fileURLToPath(new URL('../templates/suite/', import.meta.url));
const LIB_DIR = path.join('.claude', 'skills', 'test-suite', 'lib');
const LIB_FILES = ['sandbox.sh', 'goldens.sh', 'mask.py', 'box.py', 'cli-goldens.sh'];
const GOLDENS = path.join('.claude', 'skills', 'test-suite', 'goldens');
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(SUITE, 'e2e-suite.config.json'), 'utf8'));
const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
const hasPython = spawnSync('python3', ['-c', 'pass'], { env: { PATH } }).status === 0;
const needs = { skip: !hasPython && 'python3 is not installed' };
const PID_MASK = { regex: 'pid [0-9]+', replace: 'pid <pid>' };
const source = (lib) => `L=${lib}; . "$L/sandbox.sh"; . "$L/goldens.sh"; . "$L/cli-goldens.sh"`;

// The program under test: what it prints and how it exits come from its arguments, and the pid
// differs every run, so only a mask makes two runs the same.
const CLI = `out=$1 err=$2 code=$3
printf '%s pid %s\\n' "$out" "$$"
printf '%s\\n' "$err" >&2
[ -n "\${GOLDENS_UPDATE+x}" ] && echo "the command saw GOLDENS_UPDATE"
exit "$code"
`;

/**
 * A scratch project laid out as a scaffold writes one. run(script, env) runs bash with an
 * explicit environment: the lib sourced, sandbox called, then script (opts.pre runs before the
 * lib is sourced, opts.noSandbox leaves sandbox out, opts.lib sources another copy of the lib).
 * Nothing from this process's env goes in.
 */
function setup(t, { masks = [PID_MASK] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-goldens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'proj');
  const tmp = path.join(dir, 'tmp');
  const home = path.join(dir, 'home');
  for (const d of [proj, tmp, home, path.join(proj, LIB_DIR)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(proj, 'e2e-suite.config.json'), JSON.stringify({ ...TEMPLATE, project: 'my-app', masks }, null, 2));
  for (const f of LIB_FILES) fs.copyFileSync(path.join(SUITE, LIB_DIR, f), path.join(proj, LIB_DIR, f));
  fs.writeFileSync(path.join(proj, 'cli.sh'), CLI);
  const run = (script, env = {}, { pre = '', noSandbox = false, lib = LIB_DIR } = {}) =>
    spawnSync(
      'bash',
      ['--norc', '--noprofile', '-c', `set -uo pipefail; ${pre}\n${source(lib)}; ${noSandbox ? '' : 'sandbox; '}${script}`],
      { cwd: proj, encoding: 'utf8', timeout: 60_000, env: { PATH, HOME: home, TMPDIR: tmp, LC_ALL: 'C.UTF-8', ...env } },
    );
  const gdir = path.join(proj, GOLDENS);
  const file = (name, s) => path.join(gdir, `${name}.${s}`);
  /** Store goldens by hand, as literal bytes. */
  const store = (name, { out, err, exit }) => {
    fs.mkdirSync(gdir, { recursive: true });
    fs.writeFileSync(file(name, 'out'), out);
    fs.writeFileSync(file(name, 'err'), err);
    fs.writeFileSync(file(name, 'exit'), exit);
  };
  /** The three goldens' bytes and mtimes, to compare before and after. */
  const snap = (name) =>
    Object.fromEntries(['out', 'err', 'exit'].map((s) => [s, { bytes: fs.readFileSync(file(name, s)), mtimeMs: fs.statSync(file(name, s)).mtimeMs }]));
  return { proj, gdir, run, store, snap, file };
}

const ok = (r) => assert.equal(r.status, 0, `exit ${r.status}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
const failed = (r, n = 1) => {
  assert.equal(r.status, 1, `exit ${r.status}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.match(r.stdout, new RegExp(`\\n\\d+ passed, ${n} failed\\n$`));
};
// mask prints each line with its newline, so a capture's last newline gives one empty line more
// (as tmux-revive's mask.py does): "hello pid <pid>\n" is stored as "hello pid <pid>\n\n".
const GOLD = { out: 'hello pid <pid>\n\n', err: 'warn\n\n', exit: '3\n' };
const CMD = 'golden greet -- bash --norc --noprofile cli.sh';
const PASS = '\x1b[32mpass\x1b[0m golden greet: stdout, stderr and exit code';
const FAIL = '\x1b[31mFAIL\x1b[0m golden greet: stdout, stderr and exit code';

/** suite_audit on a check log, written to a throwaway file. */
async function auditLog(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-goldens-rep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'check.log'), body);
  const res = await suiteAuditTool.handler({ cwd: dir, reportPath: 'check.log' });
  return { isError: Boolean(res.isError), text: res.content[0].text };
}

test('a run that matches the stored goldens passes, and the goldens are not touched', needs, async (t) => {
  const { run, store, snap } = setup(t);
  store('greet', GOLD);
  const before = snap('greet');
  const r = run(`${CMD} hello warn 3; check_footer`);
  ok(r);
  assert.equal(r.stdout, `  ${PASS}\n\n1 passed, 0 failed\n`);
  assert.deepEqual(snap('greet'), before);
  assert.match((await auditLog(t, r.stdout)).text, /AUDIT CLEAN: 1\/1 tests passing/);
});

for (const [what, args, shown] of [
  ['stdout', 'bye warn 3', /-hello pid <pid>\n {6}\+bye pid <pid>/],
  ['stderr', 'hello oops 3', /-warn\n {6}\+oops/],
  ['exit code', 'hello warn 4', /golden greet\.exit \(- stored, \+ this run\):\n {6}@@ -1 \+1 @@\n {6}-3\n {6}\+4\n/],
]) {
  test(`a run whose ${what} differs FAILs, shows the diff, and leaves every golden byte-unchanged`, needs, async (t) => {
    const { run, store, snap } = setup(t);
    store('greet', GOLD);
    const before = snap('greet');
    const r = run(`${CMD} ${args}; check_footer`);
    failed(r);
    assert.match(r.stdout, shown);
    assert.match(r.stdout, /golden: greet differs; a human rewrites it with GOLDENS_UPDATE=1\n {2}\x1b\[31mFAIL/, 'the diff comes before its FAIL line');
    assert.ok(r.stdout.includes(FAIL));
    const after = snap('greet');
    for (const s of ['out', 'err', 'exit']) {
      assert.ok(after[s].bytes.equals(before[s].bytes), `${s}: ${JSON.stringify(before[s].bytes.toString())} -> ${JSON.stringify(after[s].bytes.toString())}`);
      assert.equal(after[s].mtimeMs, before[s].mtimeMs, `${s} was not rewritten`);
    }
    assert.ok(after.out.bytes.equals(Buffer.from(GOLD.out)) && after.err.bytes.equals(Buffer.from(GOLD.err)) && after.exit.bytes.equals(Buffer.from(GOLD.exit)));
    const audited = await auditLog(t, r.stdout);
    assert.match(audited.text, /check log: 0 passed, 1 failed \(its own footer\)/);
    assert.match(audited.text, /FAIL golden greet/);
    assert.match(audited.text, shown.source.includes('exit') ? /\+4/ : /\+(bye|oops)/, 'the diff is in the dossier');
  });
}

test('all three differ, with long many-line output: each diff still reaches the dossier', needs, async (t) => {
  const { run, store } = setup(t);
  const many = (tag) => Array.from({ length: 30 }, (_, i) => `${tag} ${i} ${'x'.repeat(150)}`).join('\n') + '\n\n';
  store('greet', { out: many('old-out'), err: many('old-err'), exit: '0\n' });
  const r = run(`golden greet -- bash --norc --noprofile -c 'for i in $(seq 0 29); do printf "new-out %s %0150d\\n" $i 0; printf "new-err %s\\n" $i >&2; done; exit 9'; check_footer`);
  failed(r);
  const audited = await auditLog(t, r.stdout);
  for (const want of [/-old-out 0 x/, /\+new-out 0 0/, /-old-err 0 x/, /\+new-err 0/, /-0\n\s*\+9/, /FAIL golden greet/])
    assert.match(audited.text, want);
});

test('a script that sources the .agents mirror of the lib uses the same goldens folder', needs, (t) => {
  const { run, store, proj } = setup(t);
  const mirror = path.join('.agents', 'skills', 'test-suite', 'lib');
  fs.mkdirSync(path.join(proj, mirror), { recursive: true });
  for (const f of LIB_FILES) fs.copyFileSync(path.join(SUITE, LIB_DIR, f), path.join(proj, mirror, f));
  fs.rmSync(path.join(proj, LIB_DIR), { recursive: true });
  store('greet', GOLD);
  const r = run(`${CMD} hello warn 3; check_footer`, {}, { lib: mirror });
  ok(r);
  assert.ok(r.stdout.includes(PASS));
  assert.ok(!fs.existsSync(path.join(proj, '.agents', 'skills', 'test-suite', 'goldens')));
});

test('masking: a pid that differs every run is masked, so two runs match; without the mask they do not', needs, (t) => {
  const { run, store } = setup(t);
  store('greet', GOLD);
  const one = run(`${CMD} hello warn 3; check_footer`);
  const two = run(`${CMD} hello warn 3; check_footer`);
  ok(one);
  ok(two);
  const pids = new Set();
  for (let i = 0; i < 2; i++) pids.add(run('bash --norc --noprofile cli.sh hello warn 3').stdout.match(/pid (\d+)/)[1]);
  assert.equal(pids.size, 2, 'the raw output really differs between runs');

  const bare = setup(t, { masks: [] });
  bare.store('greet', GOLD);
  const unmasked = bare.run(`${CMD} hello warn 3; check_footer`);
  failed(unmasked);
  assert.match(unmasked.stdout, /\+hello pid [0-9]+\n/);
});

test('the gate unset: a missing golden FAILs and writes nothing, not even the folder', needs, (t) => {
  const { run, gdir } = setup(t);
  const r = run(`${CMD} hello warn 3; check_footer`);
  failed(r);
  assert.match(r.stdout, /golden greet\.out \(- stored, \+ this run\):\n {6}@@ -0,0 \+1,2 @@\n {6}\+hello pid <pid>\n {6}\+\n/);
  assert.ok(!fs.existsSync(gdir), 'no goldens folder');
});

test('the gate set: GOLDENS_UPDATE=1 in the starting environment writes the goldens and says so', needs, (t) => {
  const { run, store, snap, file, gdir } = setup(t);
  const first = run(`${CMD} hello warn 3; check_footer`, { GOLDENS_UPDATE: '1' });
  ok(first);
  assert.match(first.stdout, /golden: greet rewritten, as GOLDENS_UPDATE=1 asked\n {2}\x1b\[32mpass\x1b\[0m golden greet: rewritten \(GOLDENS_UPDATE=1\)/);
  for (const s of ['out', 'err', 'exit']) assert.equal(fs.readFileSync(file('greet', s), 'utf8'), GOLD[s], s);
  assert.deepEqual(fs.readdirSync(gdir).sort(), ['greet.err', 'greet.exit', 'greet.out'], 'no temp file left');
  assert.doesNotMatch(fs.readFileSync(file('greet', 'out'), 'utf8'), /saw GOLDENS_UPDATE/, 'the command never sees the gate');

  // A golden that already matches is left alone, even with the gate set.
  const before = snap('greet');
  const same = run(`${CMD} hello warn 3; check_footer`, { GOLDENS_UPDATE: '1' });
  ok(same);
  assert.ok(same.stdout.includes(PASS));
  assert.deepEqual(snap('greet'), before);

  // A changed output is rewritten with the gate, and then passes without it.
  store('greet', GOLD);
  const rewrite = run(`${CMD} bye oops 0; check_footer`, { GOLDENS_UPDATE: '1' });
  ok(rewrite);
  assert.match(rewrite.stdout, /-hello pid <pid>\n {6}\+bye pid <pid>/, 'the rewrite shows what changed');
  assert.equal(fs.readFileSync(file('greet', 'out'), 'utf8'), 'bye pid <pid>\n\n');
  assert.equal(fs.readFileSync(file('greet', 'exit'), 'utf8'), '0\n');
  ok(run(`${CMD} bye oops 0; check_footer`));

  // Only the value 1 is the request.
  const yes = run(`${CMD} hello warn 3; check_footer`, { GOLDENS_UPDATE: 'yes' });
  failed(yes);
  assert.equal(fs.readFileSync(file('greet', 'out'), 'utf8'), 'bye pid <pid>\n\n');
});

test('nothing a script passes or sets after sourcing the lib turns the gate on', needs, (t) => {
  const { run, store, snap, gdir } = setup(t);
  const attempts = {
    'an argument before --': { script: 'golden greet --update -- bash --norc --noprofile cli.sh bye oops 0' },
    'an argument that names the gate': { script: 'golden greet GOLDENS_UPDATE=1 -- bash --norc --noprofile cli.sh bye oops 0' },
    'a prefix assignment on the call': { script: `GOLDENS_UPDATE=1 ${CMD} bye oops 0` },
    'an export after sourcing': { script: `export GOLDENS_UPDATE=1; ${CMD} bye oops 0` },
    // bash ends the script on an assignment to a read-only variable: status 1, nothing run.
    'the internal copy assigned after sourcing': { script: `_CLI_GOLDENS_UPDATE=1; ${CMD} bye oops 0`, stops: true },
    'the internal copy assigned before sourcing': { pre: '_CLI_GOLDENS_UPDATE=1', script: `${CMD} bye oops 0` },
    'the lib sourced again after an export': { script: `export GOLDENS_UPDATE=1; . "$L/cli-goldens.sh"; ${CMD} bye oops 0` },
  };
  for (const [what, { script, pre = '', stops = false }] of Object.entries(attempts)) {
    store('greet', GOLD);
    const before = snap('greet');
    const r = run(`${script}; check_footer`, {}, { pre });
    if (stops) {
      assert.equal(r.status, 1, what);
      assert.match(r.stderr, /_CLI_GOLDENS_UPDATE: readonly variable/, what);
    } else failed(r);
    assert.ok(!r.stdout.includes('rewritten'), what);
    assert.deepEqual(snap('greet'), before, `${what}: the goldens are byte-unchanged`);
    assert.deepEqual(fs.readdirSync(gdir).sort(), ['greet.err', 'greet.exit', 'greet.out'], what);
  }
  // Not even with no golden at all.
  fs.rmSync(gdir, { recursive: true });
  failed(run(`export GOLDENS_UPDATE=1; ${CMD} bye oops 0; check_footer`));
  assert.ok(!fs.existsSync(gdir));
});

test('golden refuses a bad name, a missing --, no sandbox and a failing mask, and writes nothing', needs, (t) => {
  const { run, proj, gdir } = setup(t);
  for (const name of ['../escape', '.hidden', '-n', 'a/b', '']) {
    const r = run(`golden '${name}' -- true; check_footer`, { GOLDENS_UPDATE: '1' });
    failed(r);
    assert.match(r.stdout, /golden: not a golden name/, name);
  }
  failed(run('golden greet true; check_footer', { GOLDENS_UPDATE: '1' }));
  failed(run('golden greet --; check_footer', { GOLDENS_UPDATE: '1' }));
  const outside = run(`${CMD} hello warn 3; check_footer`, { GOLDENS_UPDATE: '1' }, { noSandbox: true });
  failed(outside);
  assert.match(outside.stdout, /golden: call sandbox first/);
  assert.ok(!fs.existsSync(gdir));
  assert.ok(!fs.existsSync(path.join(proj, '.claude', 'skills', 'escape.out')));

  const badMask = setup(t, { masks: [{ regex: '(', replace: '' }] });
  const r = badMask.run(`${CMD} hello warn 3; check_footer`, { GOLDENS_UPDATE: '1' });
  failed(r);
  assert.match(r.stdout, /golden: mask failed, so nothing was compared or written/);
  assert.match(r.stderr, /is not a Python pattern/);
  assert.ok(!fs.existsSync(badMask.gdir));
});

test('a golden that is a link is never written through', needs, (t) => {
  const { run, store, file, proj } = setup(t);
  store('greet', GOLD);
  const target = path.join(proj, 'elsewhere');
  fs.writeFileSync(target, 'keep me\n');
  fs.rmSync(file('greet', 'out'));
  fs.symlinkSync(target, file('greet', 'out'));
  const r = run(`${CMD} bye oops 0; check_footer`, { GOLDENS_UPDATE: '1' });
  failed(r);
  assert.match(r.stdout, /greet\.out is not a plain file, so nothing was written/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep me\n');
  assert.equal(fs.readFileSync(file('greet', 'exit'), 'utf8'), GOLD.exit, 'no golden of the three was written');
});

test('the command gets no stdin and runs as given, with no eval', needs, (t) => {
  const { run, store } = setup(t);
  store('cat', { out: '\n', err: '\n', exit: '0\n' });
  ok(run('golden cat -- cat; check_footer'));
  store('argv', { out: 'a b;$(echo no)\n\n', err: '\n', exit: '0\n' });
  ok(run(`golden argv -- printf '%s\\n' 'a b;$(echo no)'; check_footer`));
});
