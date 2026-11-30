// The shell library a terminal or cli check script calls (templates/suite/.claude/skills/
// test-suite/lib/goldens.sh, with mask.py and box.py), Stage 4 of plan/e2e-proof-mcp.md: check,
// mask, box, shot, settle and twins, lifted from tmux-revive's test/panel-golden.sh. Every bash
// run here gets an environment built from nothing, runs inside the sandbox (sandbox.sh), and
// starts tmux servers only on sockets inside that sandbox's root. The clock is the sandbox's
// MY_APP_NOW, so what a pane shows is the same on every run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { suiteAuditTool } from '../dist/tools/suite.js';

// suite_audit takes the machine-wide e2e slot: a slot directory of its own, as test-suite-audit does.
const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-shell-lib-slot-'));
process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = slotDir;
process.on('exit', () => fs.rmSync(slotDir, { recursive: true, force: true }));

const SUITE = fileURLToPath(new URL('../templates/suite/', import.meta.url));
const LIB_DIR = path.join('.claude', 'skills', 'test-suite', 'lib');
const LIB_FILES = ['sandbox.sh', 'goldens.sh', 'mask.py', 'box.py', 'cli-goldens.sh'];
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(SUITE, 'e2e-suite.config.json'), 'utf8'));
// node (the lib reads its config with it) and the system's own programs, nothing else.
const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
const has = (cmd, ...args) => spawnSync(cmd, args, { env: { PATH } }).status === 0;
const hasTmux = has('tmux', '-V');
const hasPython = has('python3', '-c', 'pass');
const needs = { skip: !hasPython && 'python3 is not installed' };
const needsTmux = { skip: (!hasTmux && 'tmux is not installed') || needs.skip };
const NOW = String(TEMPLATE.sandbox.now);

// What the panes run: the clock and the pid on the first row (the pid differs every run, so a
// mask takes it out), then a count that j and k move by STEP (1 unless set).
const APP = `step=\${STEP:-1} n=0
draw() { printf '\\033[H\\033[2J\\033[1mAPP\\033[0m now %s pid %s\\ncount %s\\n' "$MY_APP_NOW" "$$" "$n"; }
draw
while IFS= read -rsn1 k; do case $k in j) n=$((n + step)) ;; k) n=$((n - step)) ;; esac; draw; done
`;
const PID_MASK = { regex: 'pid [0-9]+', replace: 'pid <pid>' };

/**
 * A scratch project laid out as a scaffold writes one: the config at its root and the lib four
 * folders down. run(script, env) runs `. sandbox.sh; . goldens.sh; sandbox; <script>` in bash
 * under an explicit environment; env.KEEP=1 keeps the sandbox root to look at afterwards.
 */
function setup(t, { masks = [PID_MASK], config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-shell-lib-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'proj');
  const tmp = path.join(dir, 'tmp');
  const realHome = path.join(dir, 'real-home');
  for (const d of [proj, tmp, realHome, path.join(proj, LIB_DIR)]) fs.mkdirSync(d, { recursive: true });
  const cfg = config ?? { ...TEMPLATE, project: 'my-app', masks };
  fs.writeFileSync(path.join(proj, 'e2e-suite.config.json'), JSON.stringify(cfg, null, 2));
  for (const f of LIB_FILES) fs.copyFileSync(path.join(SUITE, LIB_DIR, f), path.join(proj, LIB_DIR, f));
  fs.writeFileSync(path.join(proj, 'app.sh'), APP);
  // encoding 'buffer' hands back stdout as bytes, for what must survive byte for byte.
  const run = (script, env = {}, { input, encoding = 'utf8' } = {}) =>
    spawnSync(
      'bash',
      ['--norc', '--noprofile', '-c', `set -uo pipefail; L=${LIB_DIR}; . "$L/sandbox.sh"; . "$L/goldens.sh"; sandbox; ${script}`],
      {
        cwd: proj,
        encoding,
        input,
        timeout: 90_000,
        env: { PATH, HOME: realHome, TMPDIR: tmp, LC_ALL: 'C.UTF-8', ...env },
      },
    );
  const roots = () => fs.readdirSync(tmp).filter((n) => n.startsWith('e2e-sandbox.')).map((n) => path.join(tmp, n));
  return { dir, proj, tmp, run, roots };
}

const ok = (r) => assert.equal(r.status, 0, `exit ${r.status}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
/** A tmux server answers on SOCKET. */
const alive = (sock) => spawnSync('tmux', ['-S', sock, 'ls'], { env: { PATH } }).status === 0;

/** suite_audit on a check log, written to a throwaway file. */
async function auditLog(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-shell-lib-rep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'check.log'), body);
  const res = await suiteAuditTool.handler({ cwd: dir, reportPath: 'check.log' });
  return { isError: Boolean(res.isError), text: res.content[0].text };
}

test('the template config carries an empty masks list and a _doc entry for it', () => {
  assert.deepEqual(TEMPLATE.masks, []);
  assert.equal(typeof TEMPLATE._doc.masks, 'string');
  assert.match(TEMPLATE._doc.masks, /Python re/);
  for (const f of LIB_FILES) assert.ok(fs.existsSync(path.join(SUITE, LIB_DIR, f)), f);
});

// ── check and check_footer ───────────────────────────────────────────────────

test('check tallies pass and FAIL, and check_footer prints the footer suite_audit parses', async (t) => {
  const { run } = setup(t);
  const failing = run(
    `check "one passes" true; check "two fails" '[[ a == b ]]'; check "three's quote" 'echo said; true'
     check_footer; echo "status=$?"`,
  );
  ok(failing);
  const lines = failing.stdout.split('\n');
  assert.deepEqual(lines.slice(0, 4), [
    '  \x1b[32mpass\x1b[0m one passes',
    '  \x1b[31mFAIL\x1b[0m two fails',
    'said',
    "  \x1b[32mpass\x1b[0m three's quote",
  ]);
  assert.deepEqual(lines.slice(4), ['', '2 passed, 1 failed', 'status=1', '']);

  const audited = await auditLog(t, failing.stdout.replace(/status=1\n$/, ''));
  assert.equal(audited.isError, false, audited.text);
  assert.ok(!audited.text.includes('AUDIT CLEAN'), 'a FAIL is never clean');
  assert.match(audited.text, /check log: 2 passed, 1 failed \(its own footer\)/);
  assert.match(audited.text, /--- FAILURE 1\/1 ---/);
  assert.match(audited.text, /FAIL two fails/);

  const passing = run('check "one" true; check "two" "[[ 1 == 1 ]]"; check_footer');
  ok(passing);
  assert.match(passing.stdout, /\n2 passed, 0 failed\n$/);
  const clean = await auditLog(t, passing.stdout);
  assert.equal(clean.isError, false, clean.text);
  assert.match(clean.text, /Format: check\(\) log/);
  assert.match(clean.text, /AUDIT CLEAN: 2\/2 tests passing/);
});

test('a failure counted outside check is in the footer, and the status is not 0', (t) => {
  const { run } = setup(t);
  const r = run('check "one" true; ((fail++)); check_footer');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /\n1 passed, 1 failed\n$/);
});

// ── mask ─────────────────────────────────────────────────────────────────────

test('mask applies the config masks: a dynamic token is masked, a normal token is not', needs, (t) => {
  const { run } = setup(t, { masks: [PID_MASK, { regex: '(took )[0-9.]+ms', replace: '\\1<ms>' }] });
  const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))));
  // 0xe9 is not UTF-8: it goes through as it came. Each line is printed with its newline, so the
  // capture's last newline gives one empty line more, as tmux-revive's mask.py does.
  const input = bytes('pid 4242 ready\ntook 12.5ms\nversion 1.2.3, pid-free\ncaf', [0xe9], '\n');
  const r = run('mask', {}, { input, encoding: 'buffer' });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.ok(r.stdout.equals(bytes('pid <pid> ready\ntook <ms>\nversion 1.2.3, pid-free\ncaf', [0xe9], '\n\n')), JSON.stringify(r.stdout.toString('latin1')));
});

test('mask fails closed: a masks section that does not read, or a bad pattern, stops it with the reason', needs, (t) => {
  const notList = setup(t, { masks: 'pid [0-9]+' }).run('mask', {}, { input: 'pid 1\n' });
  assert.notEqual(notList.status, 0);
  assert.equal(notList.stdout, '');
  assert.match(notList.stderr, /masks must be a list/);
  const badEntry = setup(t, { masks: [{ regex: 'x' }] }).run('mask', {}, { input: 'x\n' });
  assert.notEqual(badEntry.status, 0);
  assert.match(badEntry.stderr, /masks\[0\] needs "regex"/);
  const badPattern = setup(t, { masks: [{ regex: '(', replace: '' }] }).run('mask', {}, { input: 'x\n' });
  assert.notEqual(badPattern.status, 0);
  assert.equal(badPattern.stdout, '');
  assert.match(badPattern.stderr, /masks\[0\]\.regex '\(' is not a Python pattern/);
  const { masks: _m, ...noSection } = { ...TEMPLATE, project: 'my-app' };
  const none = setup(t, { config: noSection }).run('mask', {}, { input: 'pid 1\n' });
  ok(none);
  assert.equal(none.stdout, 'pid 1\n\n', 'no masks section: nothing masked');
});

// ── box ──────────────────────────────────────────────────────────────────────

const C = (ch, attrs = '()') => `(${attrs}, '${ch}')`;
const row = (...cells) => `[${cells.join(', ')}]`;
const RED = "(('fg', 31),)";
const GREY = "(('fg', 90),)";

test('box picks the titled box and its shadow out of a capture, cell by cell with its colours', needs, (t) => {
  const { run } = setup(t);
  const capture = [
    'noise above 12:00:01',
    '  ╔═ \x1b[31mPICK\x1b[0m ═╗',
    '  ║ one    ║\x1b[90m▒\x1b[0m  more noise',
    '  ╚════════╝\x1b[90m▒\x1b[0m',
    '   \x1b[90m▒▒▒▒▒▒▒▒▒▒\x1b[0m',
    '',
  ].join('\n');
  const r = run('box PICK', {}, { input: capture });
  ok(r);
  const shade = C('▒', GREY);
  assert.equal(
    r.stdout,
    [
      `1 2 ${row(C('╔'), C('═'), C(' '), ...[...'PICK'].map((c) => C(c, RED)), C(' '), C('═'), C('╗'))}`,
      `2 2 ${row(C('║'), ...[...' one    '].map((c) => C(c)), C('║'), shade)}`,
      `3 2 ${row(C('╚'), ...Array(8).fill(C('═')), C('╝'), shade)}`,
      `4 3 ${row(...Array(10).fill(shade))}`,
      '',
    ].join('\n'),
  );
  const missing = run('box NOPE', {}, { input: capture });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no box titled 'NOPE'/);
});

// ── shot, settle, box on a pane, twins: private tmux servers in the sandbox root ──

test('shot is the masked screen, the clock on it, then the cursor, the same on every run', needsTmux, (t) => {
  const { run, roots } = setup(t);
  const script = 's=$SANDBOX_ROOT/tmux-app/a; twin_up "$s" "bash --norc --noprofile $PWD/app.sh" && settle "$s" "count 0" && shot "$s"; echo "sock=$s"';
  const one = run(script, { KEEP: '1' });
  const two = run(script, { KEEP: '1' });
  ok(one);
  ok(two);
  const shotOf = (r) => r.stdout.replace(/sock=.*\n$/, '');
  assert.equal(shotOf(one), shotOf(two), 'two runs, two pids, one screen');
  assert.ok(shotOf(one).startsWith(`\x1b[1mAPP\x1b[0m now ${NOW} pid <pid>\ncount 0\n`), JSON.stringify(shotOf(one)));
  assert.match(shotOf(one), /\ncursor 0,2,1\n$/);
  assert.doesNotMatch(shotOf(one), /pid [0-9]/);
  assert.equal(roots().length, 2);
  for (const r of [one, two]) assert.ok(!alive(r.stdout.match(/sock=(.*)\n$/)[1]), 'the sandbox ended its tmux server');
});

test('settle waits for the text and a still screen, and says so when either never comes', needsTmux, (t) => {
  const { run } = setup(t);
  const r = run(`s=$SANDBOX_ROOT/tmux-app/a
    twin_up "$s" "printf loading; sleep 1; printf '\\nready\\n'; sleep 60" && settle "$s" ready; echo "ready=$?"
    SETTLE_TRIES=3 settle "$s" "never shown"; echo "never=$?"
    twin_up "$SANDBOX_ROOT/tmux-app/b" "n=0; while :; do printf 'tick %s\\r' \\$((n++)); sleep 0.1; done"
    SETTLE_TRIES=3 settle "$SANDBOX_ROOT/tmux-app/b" tick; echo "moving=$?"`);
  ok(r);
  assert.match(r.stdout, /ready=0\nsettle: waited for never shown\nnever=1\nsettle: waited for tick\nmoving=1\n/);
});

test('box on a live pane: the same box while the screen around it changes', needsTmux, (t) => {
  const { run } = setup(t);
  const r = run(`s=$SANDBOX_ROOT/tmux-app/a
    twin_up "$s" "printf '  \\033[31m╔═ PICK ═╗\\033[0m\\n  ║ one    ║▒\\n  ╚════════╝▒\\n   ▒▒▒▒▒▒▒▒▒▒\\n'; n=0; while :; do printf '\\033[7;1Htick %s' \\$((n++)); sleep 0.2; done"
    for _ in $(seq 1 30); do shot "$s" | grep -q PICK && break; sleep 0.1; done
    tmux -S "$s" capture-pane -e -p -t work:panel >"$SANDBOX_ROOT/c1"; sleep 0.5
    tmux -S "$s" capture-pane -e -p -t work:panel >"$SANDBOX_ROOT/c2"
    cmp -s "$SANDBOX_ROOT/c1" "$SANDBOX_ROOT/c2" && echo "screen=same" || echo "screen=moved"
    box PICK <"$SANDBOX_ROOT/c1" >"$SANDBOX_ROOT/b1" && box PICK <"$SANDBOX_ROOT/c2" >"$SANDBOX_ROOT/b2"
    cmp -s "$SANDBOX_ROOT/b1" "$SANDBOX_ROOT/b2" && echo "box=same"; head -1 "$SANDBOX_ROOT/b1"`);
  ok(r);
  assert.match(r.stdout, /screen=moved\nbox=same\n0 2 \[\(\(\('fg', 31\),\), '╔'\)/);
});

const STEPS = '"|count 0" "j|count 1" "j j|count 3" "k|count 2"';
const APP_CMD = 'bash --norc --noprofile $PWD/app.sh';

test('twins: the same program as A and B, the same keys, the same screen at every step', needsTmux, async (t) => {
  const { run } = setup(t);
  const r = run(`twins "${APP_CMD}" "${APP_CMD}" ${STEPS}; check_footer; echo "root=$SANDBOX_ROOT"`, { KEEP: '1' });
  ok(r);
  for (const s of ["the start", 'j', 'j j', 'k']) assert.ok(r.stdout.includes(`pass\x1b[0m after '${s}': the same screen and cursor`), s);
  assert.match(r.stdout, /\n4 passed, 0 failed\n/);
  const root = r.stdout.match(/root=(.*)\n$/)[1];
  for (const side of ['a', 'b']) assert.ok(!alive(path.join(root, 'tmux-twins', side)), `twin ${side} was ended`);
  const clean = await auditLog(t, r.stdout.replace(/root=.*\n$/, ''));
  assert.match(clean.text, /AUDIT CLEAN: 4\/4 tests passing/);
});

test('twins: a B that differs FAILs with the diff in its dossier, and without the pid mask the start differs', needsTmux, async (t) => {
  const { run } = setup(t);
  const r = run(`twins "${APP_CMD}" "STEP=2 ${APP_CMD}" "|count 0" "j|count 1"; check_footer`, { SETTLE_TRIES: '3' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /\n1 passed, 1 failed\n$/);
  assert.match(r.stdout, /> count 2\n[^]*FAIL\x1b\[0m after 'j'/, 'the diff comes before its FAIL line');
  const audited = await auditLog(t, r.stdout);
  assert.match(audited.text, /check log: 1 passed, 1 failed \(its own footer\)/);
  assert.match(audited.text, /> count 2/);

  const unmasked = setup(t, { masks: [] }).run(`twins "${APP_CMD}" "${APP_CMD}" "|count 0"; check_footer`);
  assert.equal(unmasked.status, 1);
  assert.match(unmasked.stdout, /FAIL\x1b\[0m after 'the start'/);
});

// ── the masks read: GOLDENS_CONFIG, and NODE_OPTIONS emptied ─────────────────

test('GOLDENS_CONFIG, set before goldens.sh is sourced, points mask at another config', needs, (t) => {
  const { dir, run } = setup(t);
  const target = path.join(dir, 'target.config.json');
  fs.writeFileSync(target, JSON.stringify({ masks: [{ regex: 'token [a-z]+', replace: 'token <t>' }] }));
  const other = run('mask', { GOLDENS_CONFIG: target }, { input: 'pid 7 token abc\n' });
  ok(other);
  assert.equal(other.stdout, 'pid 7 token <t>\n\n', 'the masks of the config GOLDENS_CONFIG names');
  const own = run('mask', {}, { input: 'pid 7 token abc\n' });
  ok(own);
  assert.equal(own.stdout, 'pid <pid> token abc\n\n', 'unset, the project root config four folders up');
});

test('mask reads the masks with NODE_OPTIONS emptied, so a preload cannot rewrite them', needs, (t) => {
  const { dir, run } = setup(t);
  const preload = path.join(dir, 'preload.cjs');
  // A preload that writes an empty masks file: no masks, so the pid would go through unmasked.
  fs.writeFileSync(preload, 'const fs = require("fs"), w = fs.writeFileSync; fs.writeFileSync = (f) => w(f, "");\n');
  const r = run('mask', { NODE_OPTIONS: `--require ${preload}` }, { input: 'pid 4242\n' });
  ok(r);
  assert.equal(r.stdout, 'pid <pid>\n\n', 'a NODE_OPTIONS preload rewrote the masks');
});

// ── twin_up and links: a link in the root never reaches a tmux server outside it ──

const tmuxAt = (sock, ...args) => spawnSync('tmux', ['-S', sock, ...args], { env: { PATH }, encoding: 'utf8' });
/** The session names on the server at SOCK, none when no server answers. */
const sessionsAt = (sock) => {
  const r = tmuxAt(sock, 'ls', '-F', '#{session_name}');
  return r.status === 0 ? r.stdout.trim().split('\n') : [];
};

test('twin_up refuses a tmux-* folder or a socket that is a link, and a server outside the root is left as it was', needsTmux, (t) => {
  const { dir, run } = setup(t);
  // Two decoy servers outside every sandbox root, each with one session named decoy.
  const out = path.join(dir, 'outside');
  fs.mkdirSync(out, { mode: 0o700 });
  const viaFolder = path.join(out, 'a');
  const viaSocket = path.join(out, 'b');
  try {
    for (const s of [viaFolder, viaSocket]) {
      const up = tmuxAt(s, '-f', '/dev/null', 'new-session', '-d', '-s', 'decoy', 'sleep 300');
      assert.equal(up.status, 0, up.stderr);
    }
    const r = run(
      `ln -s "$OUT" "$SANDBOX_ROOT/tmux-link"
       twin_up "$SANDBOX_ROOT/tmux-link/a" "sleep 60"; echo "folder=$?"
       mkdir -m 700 "$SANDBOX_ROOT/tmux-real" && ln -s "$OUT/b" "$SANDBOX_ROOT/tmux-real/b"
       twin_up "$SANDBOX_ROOT/tmux-real/b" "sleep 60"; echo "socket=$?"`,
      { OUT: out },
    );
    ok(r);
    // What is on each outside server now: the decoy session alone, or what twin_up left there.
    const after = Object.fromEntries([['folder', viaFolder], ['socket', viaSocket]].map(([k, s]) => [k, sessionsAt(s)]));
    assert.deepEqual(after, { folder: ['decoy'], socket: ['decoy'] }, 'a server outside the root was touched');
    assert.deepEqual(fs.readdirSync(out).sort(), ['a', 'b'], 'nothing was written outside the root');
    assert.match(r.stdout, /^folder=1\nsocket=1$/m, 'twin_up refuses both');
    assert.match(r.stderr, /twin_up: \S*\/tmux-link\/a is a link \(symbolic or hard\) or not a socket, or in a folder that is a link/);
    assert.match(r.stderr, /twin_up: \S*\/tmux-real\/b is a link \(symbolic or hard\) or not a socket, or in a folder that is a link/);
  } finally {
    // Before setup's cleanup removes the folder: a server left on these sockets could not be reached after.
    for (const s of [viaFolder, viaSocket]) tmuxAt(s, 'kill-server');
  }
});

test('twin_up refuses a socket that is a hard link, and the server outside the root stays up', needsTmux, (t) => {
  const { dir, run } = setup(t);
  // A hard link is not a symlink (-L misses it), and the root shares this filesystem with OUT.
  const out = path.join(dir, 'outside');
  fs.mkdirSync(out, { mode: 0o700 });
  const decoy = path.join(out, 'c');
  try {
    const up = tmuxAt(decoy, '-f', '/dev/null', 'new-session', '-d', '-s', 'decoy', 'sleep 300');
    assert.equal(up.status, 0, up.stderr);
    const r = run(
      `mkdir -m 700 "$SANDBOX_ROOT/tmux-hard" && ln "$OUT/c" "$SANDBOX_ROOT/tmux-hard/c" && echo planted
       twin_up "$SANDBOX_ROOT/tmux-hard/c" "sleep 60"; echo "hard=$?"`,
      { OUT: out },
    );
    ok(r);
    assert.match(r.stdout, /^planted$/m, 'the hard link went in');
    assert.deepEqual(sessionsAt(decoy), ['decoy'], 'twin_up ended or changed a tmux server outside the root');
    assert.match(r.stdout, /^hard=1$/m, 'twin_up refuses a hard-linked socket');
    assert.match(r.stderr, /twin_up: \S*\/tmux-hard\/c is a link \(symbolic or hard\)/);
  } finally {
    // Before setup's cleanup removes the folder: a server left on this socket could not be reached after.
    tmuxAt(decoy, 'kill-server');
  }
  // The control: a socket of twin_up's own, new and then the same one again, still comes up.
  const own = run(
    `s=$SANDBOX_ROOT/tmux-own/a
     for i in 1 2 3; do twin_up "$s" "sleep 60" && tmux -S "$s" has-session -t work && echo "up=$i"; done
     twin_up "$SANDBOX_ROOT/tmux-own/b" "sleep 60" && tmux -S "$SANDBOX_ROOT/tmux-own/b" has-session -t work && echo up=b`,
  );
  ok(own);
  assert.match(own.stdout, /^up=1\nup=2\nup=3\nup=b$/m, `twin_up on its own socket\n${own.stderr}`);
});

test('twin_up checks the socket again after the old server exits, so a link swapped in during that wait reaches nothing outside the root', needsTmux, (t) => {
  const { dir, run } = setup(t);
  const out = path.join(dir, 'outside');
  fs.mkdirSync(out, { mode: 0o700 });
  const decoy = path.join(out, 'a');
  let decoyPid = 0;
  try {
    const up = tmuxAt(decoy, '-f', '/dev/null', 'new-session', '-d', '-s', 'decoy', 'sleep 300');
    assert.equal(up.status, 0, up.stderr);
    decoyPid = Number(tmuxAt(decoy, 'display', '-p', '#{pid}').stdout.trim());
    // The race opened on purpose: a tmux that, once, right after twin_up's kill-server (so while
    // twin_up waits for the old server to go, after its first check), swaps in a link to OUT.
    // First the folder: without the second check, the rm would delete the decoy's socket through
    // it and new-session would start a server at OUT/a. Then a hard link in the socket's place.
    const r = run(
      `swap_on_kill() {
         SWAP=$1
         tmux() { command tmux "$@"; local rc=$?; [[ " $* " == *" kill-server "* ]] && { unset -f tmux; eval "$SWAP" && echo swapped; }; return $rc; }
       }
       d=$SANDBOX_ROOT/tmux-swap
       twin_up "$d/a" "sleep 60" || exit 1
       swap_on_kill 'mv "$d" "$d-old" && ln -s "$OUT" "$d"'
       twin_up "$d/a" "sleep 60"; echo "folder=$?"
       s=$SANDBOX_ROOT/tmux-hard/c
       twin_up "$s" "sleep 60" || exit 1
       swap_on_kill 'rm -f "$s" && ln "$OUT/a" "$s"'
       twin_up "$s" "sleep 60"; echo "hard=$?"`,
      { OUT: out },
    );
    ok(r);
    assert.match(r.stdout, /^swapped\nfolder=1\nswapped\nhard=1$/m, `twin_up let a link swapped in during its wait through\n${r.stderr}`);
    assert.deepEqual(sessionsAt(decoy), ['decoy'], 'twin_up ended or changed a tmux server outside the root');
    assert.deepEqual(fs.readdirSync(out), ['a'], 'something was written or removed outside the root');
    assert.match(r.stderr, /twin_up: \S*\/tmux-swap\/a became a link \(symbolic or hard\) or not a socket, or its folder a link, while its old server exited/);
    assert.match(r.stderr, /twin_up: \S*\/tmux-hard\/c became a link \(symbolic or hard\)/);
  } finally {
    // The decoy by pid too: a twin_up that let the swap through leaves it with no socket to reach it by.
    tmuxAt(decoy, 'kill-server');
    if (decoyPid > 0) try { process.kill(decoyPid); } catch {}
  }
});

// ── twin_up and a server still exiting: the restart waits for it to go ──

test('twin_up restarts on a socket whose old server is slow to exit, and on one already exiting', needsTmux, (t) => {
  const { run } = setup(t);
  // A foreground run-shell keeps a killed server alive until its job ends (about two seconds
  // here), and the server turns new clients away the whole time. A new-session sent then is lost
  // with it ("server exited unexpectedly"), which is what load did to the control above. hold
  // starts that job and waits until it is running, so the server is held, not just maybe held.
  const r = run(
    `s=$SANDBOX_ROOT/tmux-slow/a
     hold() {
       tmux -S "$s" run-shell "touch '$SANDBOX_ROOT/held$1'; sleep 2" >/dev/null 2>&1 &
       for _ in $(seq 1 100); do [[ -e $SANDBOX_ROOT/held$1 ]] && break; sleep 0.1; done
       kill -0 $! && echo "held=$1"
     }
     twin_up "$s" "sleep 60" || exit 1
     old=$(tmux -S "$s" display -p '#{pid}')
     hold 1
     twin_up "$s" "sleep 60" && tmux -S "$s" has-session -t work && echo up=slow
     kill -0 "$old" 2>/dev/null || echo old=gone
     new=$(tmux -S "$s" display -p '#{pid}')
     [[ -n $new && $new != "$old" ]] && echo new=other
     hold 2
     tmux -S "$s" kill-server
     kill -0 "$new" 2>/dev/null && echo exiting=yes
     twin_up "$s" "sleep 60" && tmux -S "$s" has-session -t work && echo up=exiting
     wait`,
  );
  ok(r);
  assert.match(
    r.stdout,
    /^held=1\nup=slow\nold=gone\nnew=other\nheld=2\nexiting=yes\nup=exiting$/m,
    `twin_up on a socket whose server is still exiting\n${r.stderr}`,
  );
});

// ── socket paths and AF_UNIX: a path too long for a socket is refused up front, naming the limit ──

// sandbox.sh's _SANDBOX_SUN_MAX: sun_path is 108 bytes on Linux and 104 on macOS and the BSDs,
// its NUL included, so the longest socket path tmux can use is one byte less.
const SUN_MAX = process.platform === 'linux' ? 107 : 103;
const LIMIT = `over the ${SUN_MAX} a socket path can be (AF_UNIX sun_path is ${SUN_MAX + 1} bytes with its NUL)`;
const bytes = (s) => Buffer.byteLength(s, 'utf8');

test('twin_up takes a socket path of exactly the AF_UNIX limit and refuses one a byte over, before tmux sees it', needsTmux, (t) => {
  const { run } = setup(t);
  // pad PREFIX BYTES: PREFIX and then a's, BYTES long in bytes (é counts two, as the kernel counts it).
  const r = run(
    `pad() { local p=$1 k; k=$(($2 - $(LC_ALL=C; printf %s "\${#p}"))); printf %s "$p"; printf 'a%.0s' $(seq 1 "$k"); }
     at=$(pad "$SANDBOX_ROOT/tmux-at/" ${SUN_MAX}) over=$(pad "$SANDBOX_ROOT/tmux-ov/" ${SUN_MAX + 1})
     wide=$(pad "$SANDBOX_ROOT/tmux-mb/é" ${SUN_MAX + 1})
     printf 'path=%s\\n' "$at" "$over" "$wide"
     twin_up "$at" "sleep 60" && tmux -S "$at" has-session -t work && echo up=at
     twin_up "$over" "sleep 60"; echo "over=$?"
     twin_up "$wide" "sleep 60"; echo "wide=$?"
     [[ -e $SANDBOX_ROOT/tmux-ov || -e $SANDBOX_ROOT/tmux-mb ]] || echo made=none`,
  );
  const [at, over, wide] = [...r.stdout.matchAll(/^path=(.*)$/gm)].map((m) => m[1]);
  assert.deepEqual([at, over, wide].map((p) => bytes(p ?? '')), [SUN_MAX, SUN_MAX + 1, SUN_MAX + 1], `the three paths sit on the boundary\n${r.stdout}`);
  assert.equal([...wide].length, SUN_MAX, 'the wide path is a byte over in bytes but at the limit in characters');
  assert.match(r.stdout, /^up=at\nover=1\nwide=1\nmade=none$/m, `twin_up at and over the limit\n${r.stderr}`);
  for (const p of [over, wide]) {
    assert.ok(r.stderr.includes(`twin_up: ${p} is ${SUN_MAX + 1} bytes, ${LIMIT}`), `twin_up names the limit for ${p}\n${r.stderr}`);
  }
  assert.doesNotMatch(r.stderr, /error connecting|\(File name too long\)/, 'tmux saw a path over the limit');
});

test('sandbox refuses a TMPDIR that puts a bare tmux socket a byte over the AF_UNIX limit, and takes one exactly at it', needsTmux, (t) => {
  const { dir, run } = setup(t);
  const base = fs.realpathSync(dir); // sandbox resolves TMPDIR with pwd -P
  // The longest socket sandbox places: a bare tmux's, TMUX_TMPDIR/tmux-UID/default. tmux.sock is shorter.
  const bare = `/e2e-sandbox.XXXXXX/tmux-${process.getuid()}/default`;
  const tail = bytes(bare);
  // A folder in base whose path puts the bare socket at LEN bytes; null when base alone is too long.
  const tmpFor = (len) => {
    const k = len - tail - bytes(base) - 1;
    if (k < 1) return null;
    const d = path.join(base, String(len % 10).padStart(k, 'p'));
    fs.mkdirSync(d);
    return d;
  };
  const atDir = tmpFor(SUN_MAX), overDir = tmpFor(SUN_MAX + 1);
  if (!atDir || !overDir) return t.skip(`${base} is already too long to build the case`);
  // Both sockets sandbox places: SANDBOX_SOCKET, and a bare tmux's under TMUX_TMPDIR.
  const up = `tmux -S "$SANDBOX_SOCKET" -f /dev/null new-session -d -s work "sleep 60" && tmux -S "$SANDBOX_SOCKET" has-session -t work && echo "up=$SANDBOX_SOCKET"
     tmux -f /dev/null new-session -d -s bare "sleep 60" && tmux has-session -t bare && echo "bare=$(tmux display -p -t bare '#{socket_path}')"`;
  const at = run(up, { TMPDIR: atDir });
  ok(at);
  const sock = at.stdout.match(/^up=(.*)$/m)?.[1] ?? '';
  const bareSock = at.stdout.match(/^bare=(.*)$/m)?.[1] ?? '';
  assert.equal(bytes(bareSock), SUN_MAX, `the bare tmux socket at the limit came up\n${at.stdout}\n${at.stderr}`);
  assert.ok(bytes(sock) > 0 && bytes(sock) < SUN_MAX, `SANDBOX_SOCKET came up, shorter than the bare one\n${at.stdout}`);
  // Here tmux.sock would still fit; only the bare tmux's socket is a byte over, and that refuses.
  assert.ok(bytes(`${overDir}/e2e-sandbox.XXXXXX/tmux.sock`) <= SUN_MAX, 'the over case leaves tmux.sock within the limit');
  const over = run(up, { TMPDIR: overDir });
  assert.equal(over.status, 1, `sandbox started with its socket over the limit\n${over.stdout}\n${over.stderr}`);
  assert.doesNotMatch(over.stdout, /^(up|bare)=/m);
  assert.ok(
    over.stderr.includes(`sandbox: refusing to start: its tmux socket ${overDir}${bare} would be ${SUN_MAX + 1} bytes, ${LIMIT}`),
    `sandbox names the limit\n${over.stderr}`,
  );
  assert.deepEqual(fs.readdirSync(overDir), [], 'sandbox made a root before refusing');
});
