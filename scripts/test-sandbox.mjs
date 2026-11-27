// The sandbox guard (templates/suite/.claude/skills/test-suite/lib/sandbox.sh), Stage 3 of
// plan/e2e-proof-mcp.md. Every bash run here gets an environment built from nothing: the
// ambient one (TMUX inside tmux, the gate's XDG_*) never reaches it, and no test starts a
// tmux server anywhere but on a socket inside its own sandbox root.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SUITE = fileURLToPath(new URL('../templates/suite/', import.meta.url));
const LIB_REL = path.join('.claude', 'skills', 'test-suite', 'lib', 'sandbox.sh');
const TEMPLATE = JSON.parse(fs.readFileSync(path.join(SUITE, 'e2e-suite.config.json'), 'utf8'));
// node (the lib reads its config with it) and the system's own programs, nothing else.
const PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
const hasTmux = spawnSync('tmux', ['-V'], { env: { PATH } }).status === 0;

/**
 * A scratch project laid out as a scaffold writes one: the config at its root and the lib four
 * folders down. `sandbox` overrides fields of the template's sandbox section; `project` names it.
 * run(script, env) runs `. lib; <script>` in bash under an explicit environment.
 */
function setup(t, { project = 'my-app', sandbox = {}, config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sandbox-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const proj = path.join(dir, 'proj');
  const tmp = path.join(dir, 'tmp');
  const realHome = path.join(dir, 'real-home');
  for (const d of [proj, tmp, realHome]) fs.mkdirSync(d, { recursive: true });
  const cfg = config ?? { ...TEMPLATE, project, sandbox: { ...TEMPLATE.sandbox, ...sandbox } };
  fs.writeFileSync(path.join(proj, 'e2e-suite.config.json'), JSON.stringify(cfg, null, 2));
  const lib = path.join(proj, LIB_REL);
  fs.mkdirSync(path.dirname(lib), { recursive: true });
  fs.copyFileSync(path.join(SUITE, LIB_REL), lib);
  const run = (script, env = {}) =>
    spawnSync('bash', ['--norc', '--noprofile', '-c', `set -u; . "$LIB"; ${script}`], {
      cwd: proj,
      encoding: 'utf8',
      timeout: 20_000,
      env: { PATH, HOME: realHome, TMPDIR: tmp, LIB: lib, ...env },
    });
  const roots = () => fs.readdirSync(tmp).filter((n) => n.startsWith('e2e-sandbox.'));
  return { dir, proj, tmp, realHome, run, roots };
}

test('the template config carries the sandbox schema the lib reads, with a _doc for each field', () => {
  assert.deepEqual(TEMPLATE.sandbox.refuseIfSet, [
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMUX', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  ]);
  // logind sets XDG_RUNTIME_DIR on most Linux desktops; listing it would refuse every run there.
  assert.ok(!TEMPLATE.sandbox.refuseIfSet.includes('XDG_RUNTIME_DIR'));
  assert.ok(Number.isSafeInteger(TEMPLATE.sandbox.now));
  for (const key of ['sandbox.refuseIfSet', 'sandbox.now']) assert.equal(typeof TEMPLATE._doc[key], 'string', key);
  assert.equal(TEMPLATE.project, '__PROJECT_NAME__', 'placeholders stay for the scaffold');
  assert.equal(TEMPLATE.driver, '__DRIVER__');
});

test('Verification (a): a sandbox run with CLAUDE_CONFIG_DIR set refuses to start', (t) => {
  const s = setup(t);
  const script = 'sandbox; echo started';
  const refused = s.run(script, { CLAUDE_CONFIG_DIR: path.join(s.realHome, '.claude') });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing to start: CLAUDE_CONFIG_DIR is set/);
  assert.doesNotMatch(refused.stdout, /started/);
  assert.deepEqual(s.roots(), [], 'a refused run makes no root');
  // Control: the same run without it starts, so the refusal above was CLAUDE_CONFIG_DIR's.
  const ok = s.run(script);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /started/);
});

test('every default refuseIfSet entry refuses alone, even set empty, and all set ones are named', (t) => {
  const s = setup(t);
  for (const v of TEMPLATE.sandbox.refuseIfSet) {
    const r = s.run('sandbox; echo started', { [v]: '' });
    assert.notEqual(r.status, 0, v);
    assert.match(r.stderr, new RegExp(`refusing to start: ${v} is set`), v);
  }
  const both = s.run('sandbox', { TMUX: '/tmp/tmux-1000/default,1,0', CODEX_HOME: '/x' });
  assert.match(both.stderr, /CODEX_HOME, TMUX are set/);
  assert.match(both.stderr, /env -u CODEX_HOME -u TMUX/);
  assert.deepEqual(s.roots(), []);
});

test('the list is the project\'s: a name taken out no longer refuses, and TMUX is still never inherited', (t) => {
  const s = setup(t, { sandbox: { refuseIfSet: ['CLAUDE_CONFIG_DIR'] } });
  const r = s.run('sandbox; echo "tmux=${TMUX-unset} pane=${TMUX_PANE-unset}"', { TMUX: '/x,1,0', TMUX_PANE: '%1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /tmux=unset pane=unset/);
});

test('a config the lib cannot use refuses (fails closed), naming what is wrong', (t) => {
  const cases = [
    [{ project: 'a', driver: 'terminal' }, /needs sandbox\.refuseIfSet/],
    [{ project: 'a', sandbox: { refuseIfSet: ['OK', 'x;rm -rf /'], now: 1 } }, /needs sandbox\.refuseIfSet/],
    [{ project: 'a', sandbox: { refuseIfSet: [], now: '1795000000' } }, /needs sandbox\.now/],
    [{ project: '1app', sandbox: { refuseIfSet: [], now: 1 } }, /1APP_NOW, which is not a variable name/],
  ];
  for (const [config, why] of cases) {
    const s = setup(t, { config });
    const r = s.run('sandbox; echo started');
    assert.notEqual(r.status, 0, JSON.stringify(config));
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stdout, /started/);
    assert.deepEqual(s.roots(), []);
  }
  const s = setup(t);
  fs.writeFileSync(path.join(s.proj, 'e2e-suite.config.json'), '{ not json');
  assert.match(s.run('sandbox').stderr, /refusing to start: cannot read/);
});

test('box 1: the root is its own (fake HOME, private socket, shims first on PATH) and goes at exit unless KEEP', (t) => {
  const s = setup(t);
  const r = s.run('sandbox; printf "%s\\n" "$SANDBOX_ROOT" "$HOME" "$SANDBOX_SOCKET" "$TMUX_TMPDIR" "${PATH%%:*}"');
  assert.equal(r.status, 0, r.stderr);
  const [root, home, sock, tmuxTmp, firstPath] = r.stdout.trim().split('\n');
  assert.equal(path.dirname(root), s.tmp);
  assert.match(path.basename(root), /^e2e-sandbox\./);
  assert.equal(home, path.join(root, 'home'));
  assert.notEqual(home, s.realHome);
  assert.equal(sock, path.join(root, 'tmux.sock'));
  assert.equal(tmuxTmp, root);
  assert.equal(firstPath, path.join(root, 'shims'));
  assert.equal(fs.existsSync(root), false, 'the root goes when the script exits');
  // Removed on a failing exit too, and kept (only) with KEEP set.
  assert.equal(s.run('sandbox; exit 3').status, 3, 'the trap keeps the script\'s exit status');
  assert.deepEqual(s.roots(), []);
  const kept = s.run('sandbox; echo "$SANDBOX_ROOT"', { KEEP: '1' });
  assert.ok(fs.existsSync(kept.stdout.trim()), 'KEEP=1 keeps the root');
  assert.deepEqual(fs.readdirSync(s.realHome), [], 'nothing was written to the real HOME');
});

test('box 1: sandbox_sh is bash with no rc files, and no BASH_ENV', (t) => {
  const s = setup(t);
  const bashEnv = path.join(s.dir, 'bash-env');
  fs.writeFileSync(bashEnv, 'FROM_BASH_ENV=leaked\n');
  const r = s.run(
    'sandbox; echo "FROM_RC=leaked" >"$HOME/.bashrc"; ' +
      'echo "control=$(bash -i -c \'echo ${FROM_RC:-none}\' 2>/dev/null)"; ' +
      'echo "rc=$(sandbox_sh -i -c \'echo ${FROM_RC:-none}\' 2>/dev/null)"; ' +
      'echo "env=$(sandbox_sh -c \'echo ${FROM_BASH_ENV:-none}\')"',
    { BASH_ENV: bashEnv },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /control=leaked/, 'an interactive bash reads the fake HOME\'s .bashrc');
  assert.match(r.stdout, /rc=none/);
  assert.match(r.stdout, /env=none/);
});

test('box 1: cleanup ends the tmux servers on its own sockets, a bare tmux included', { skip: !hasTmux && 'no tmux' }, (t) => {
  const s = setup(t);
  // The test's own TMUX_TMPDIR, so a lib that stopped overriding it still could not reach the
  // default tmux server: the bare tmux would land here, fail the socket assertion, and be ended.
  // Its own folder, not under s.dir: the server is ended here before the folder goes.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sandbox-tmux-'));
  t.after(() => {
    for (const sub of fs.readdirSync(outside)) {
      for (const sock of fs.readdirSync(path.join(outside, sub))) {
        spawnSync('tmux', ['-S', path.join(outside, sub, sock), 'kill-server'], { env: { PATH } });
      }
    }
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const r = s.run(
    'sandbox; ' +
      'tmux -S "$SANDBOX_SOCKET" -f /dev/null new-session -d "sleep 600"; ' +
      'tmux -f /dev/null new-session -d "sleep 600"; ' +
      'tmux -S "$SANDBOX_SOCKET" display -p "#{pid}"; tmux display -p "#{pid} #{socket_path}"; echo "$SANDBOX_ROOT"',
    { TMUX_TMPDIR: outside },
  );
  assert.equal(r.status, 0, r.stderr);
  const [pidA, line, root] = r.stdout.trim().split('\n');
  const [pidB, bareSocket] = line.split(' ');
  assert.ok(bareSocket.startsWith(root + path.sep), `a bare tmux used ${bareSocket}, outside the root`);
  for (const pid of [pidA, pidB]) {
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(Number(pid), 0); spawnSync('sleep', ['0.1']); } catch { alive = false; }
    }
    assert.equal(alive, false, `tmux server ${pid} outlived its sandbox`);
  }
  assert.equal(fs.existsSync(root), false);
});

test('Verification (b): with an ssh shim, a check that calls ssh is caught, one that does not passes', (t) => {
  const s = setup(t);
  // The program under test is a child process, as a real one is: it finds ssh on PATH.
  const prog = path.join(s.dir, 'prog.sh');
  fs.writeFileSync(prog, '[ "$1" = remote ] && ssh -o BatchMode=yes far.example "uptime --pretty"\nexit 0\n');
  const check = (mode) =>
    `sandbox; shim ssh false; sandbox_sh ${JSON.stringify(prog)} ${mode}; ` +
    'if never_ran ssh; then echo "pass never ran ssh"; else echo "FAIL never ran ssh"; fi; cat "$SANDBOX_ROOT/shims/ssh.log"';
  const caught = s.run(check('remote'));
  assert.equal(caught.status, 0, caught.stderr);
  assert.match(caught.stdout, /FAIL never ran ssh/);
  assert.match(caught.stdout, /-o BatchMode=yes far\.example uptime\\ --pretty/, 'the log holds the call\'s arguments');
  const clean = s.run(check('local'));
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /pass never ran ssh/);
});

test('shim: the fake runs instead of the real command, no FAKE runs the real one, and never_ran needs a shim', (t) => {
  const s = setup(t);
  const real = spawnSync('uname', ['-s'], { env: { PATH }, encoding: 'utf8' }).stdout;
  const r = s.run(
    'sandbox; shim ssh false; ssh far.example; echo "fake=$?"; ' +
      'shim uname; echo "real=$(uname -s)"; ' +
      'shim no-such-command-here; no-such-command-here; echo "missing=$?"; ' +
      'never_ran never-shimmed && echo "vacuous" || echo "no shim, no pass"; ' +
      'shim "../x" || echo "bad name refused"; shim ssh no-such-fake || echo "bad fake refused"',
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fake=1/, 'shim ssh false runs false, never the real ssh');
  assert.ok(r.stdout.includes(`real=${real}`), 'with no FAKE the real command runs');
  assert.match(r.stdout, /missing=127/);
  assert.match(r.stdout, /no shim, no pass/);
  assert.match(r.stdout, /bad name refused/);
  assert.match(r.stdout, /bad fake refused/);
});

test('Verification (c): <PROJECT>_NOW is set from sandbox.now, and a run reads its time from it', (t) => {
  // A program under test that follows the convention: the injected clock, else the real one.
  const reads = 'sandbox; sandbox_sh -c \'echo "now=${MY_APP_NOW:-$(date +%s)}"\'';
  const s = setup(t, { project: 'my-app', sandbox: { now: 1795000000 } });
  const r = s.run(reads, { MY_APP_NOW: '5' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^now=1795000000$/m, 'the sandbox\'s clock, not the ambient one');
  // Read from the config, not built in: another value there is another time.
  const other = setup(t, { project: 'my-app', sandbox: { now: 42 } }).run(reads);
  assert.match(other.stdout, /^now=42$/m);
  // The name comes from the project: uppercased, other characters to _, then _NOW.
  const named = setup(t, { project: 'Shop.front-2', sandbox: { now: 7 } }).run('sandbox; echo "$SHOP_FRONT_2_NOW"');
  assert.equal(named.stdout.trim(), '7');
});
