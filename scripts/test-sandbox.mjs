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
  // Its real path: the lib makes its root with pwd -P, so a symlinked tmpdir still compares equal.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sandbox-test-')));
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

// Stage-4 hardening: engineering-security's F1-F7 and the denylist gaps, each probe a test that
// failed on the Stage-3 library. Every probe that executes the old bug is aimed at something
// inside the test's own scratch folder (a decoy folder, a decoy tmux server on a private socket).

/** A tmux server on a private socket outside any sandbox root, standing in for the real one. */
function decoyServer(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sandbox-decoy-')));
  const sock = path.join(dir, 'decoy.sock');
  const env = { PATH, HOME: dir, SHELL: '/bin/sh' };
  const st = spawnSync('tmux', ['-S', sock, '-f', '/dev/null', 'new-session', '-d', 'sleep 600'], { env });
  assert.equal(st.status, 0, String(st.stderr));
  t.after(() => {
    spawnSync('tmux', ['-S', sock, 'kill-server'], { env });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, sock, alive: () => spawnSync('tmux', ['-S', sock, 'has-session'], { env }).status === 0 };
}

test('F1: cleanup removes the root mktemp made, even when the script reassigns SANDBOX_ROOT', (t) => {
  const s = setup(t);
  const decoy = path.join(s.dir, 'decoy');
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, 'keep'), 'x');
  const r = s.run(`sandbox; echo "$SANDBOX_ROOT"; SANDBOX_ROOT=${JSON.stringify(decoy)}`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(decoy, 'keep')), 'cleanup removed the folder SANDBOX_ROOT was reassigned to');
  assert.equal(fs.existsSync(r.stdout.trim()), false, 'the root mktemp made still goes');
  assert.deepEqual(s.roots(), []);
});

test('F2: a relative TMPDIR still gives an absolute root, so a cd neither bypasses a shim nor leaks the root', (t) => {
  const s = setup(t);
  const relTmp = path.join(s.proj, 'rel-tmp');
  fs.mkdirSync(relTmp);
  const away = path.join(s.dir, 'away');
  fs.mkdirSync(away);
  const r = s.run(
    `sandbox; echo "$SANDBOX_ROOT"; shim uname false; cd ${JSON.stringify(away)}; uname >/dev/null; echo "uname=$?"`,
    { TMPDIR: 'rel-tmp' },
  );
  assert.equal(r.status, 0, r.stderr);
  const root = r.stdout.trim().split('\n')[0];
  assert.ok(path.isAbsolute(root), `the root is ${root}`);
  assert.equal(path.dirname(root), relTmp);
  assert.match(r.stdout, /^uname=1$/m, 'after a cd the shim still stands in for uname');
  assert.deepEqual(fs.readdirSync(relTmp), [], 'the root goes at exit, after the cd');
});

test('F3: cleanup never follows a link planted in the root to a tmux server outside it', { skip: !hasTmux && 'no tmux' }, (t) => {
  const plants = {
    'the socket is a link': 'ln -s "$DECOY" "$SANDBOX_ROOT/tmux.sock"',
    'a socket in tmux-* is a link': 'mkdir "$SANDBOX_ROOT/tmux-x"; ln -s "$DECOY" "$SANDBOX_ROOT/tmux-x/default"',
    'the tmux-* folder is a link': 'ln -s "$DECOY_DIR" "$SANDBOX_ROOT/tmux-x"',
  };
  for (const [why, plant] of Object.entries(plants)) {
    const s = setup(t);
    const d = decoyServer(t);
    const r = s.run(`sandbox; ${plant}`, { DECOY: d.sock, DECOY_DIR: d.dir });
    assert.equal(r.status, 0, `${why}: ${r.stderr}`);
    assert.ok(d.alive(), `${why}: cleanup ended a tmux server outside the root`);
    assert.ok(fs.existsSync(d.sock), `${why}: the decoy socket is still there`);
    assert.deepEqual(s.roots(), [], why);
  }
});

test('F4: a shim never resolves to itself, wherever the shim folder sits on PATH', (t) => {
  const s = setup(t);
  const real = spawnSync('uname', ['-s'], { env: { PATH }, encoding: 'utf8' }).stdout.trim();
  // timeout -s KILL inside the script bounds the old exec loop: the outer bash traps TERM.
  const reshims = {
    'the shim folder first twice': 'PATH="$SANDBOX_ROOT/shims:$PATH"; shim uname',
    'the shim folder not first': 'PATH="/nonexistent:$PATH"; shim uname',
  };
  for (const [why, reshim] of Object.entries(reshims)) {
    const r = s.run(`sandbox; shim uname; ${reshim}; timeout -s KILL 3 uname -s; echo "rc=$?"`);
    assert.equal(r.status, 0, `${why}: ${r.stderr}`);
    assert.match(r.stdout, /^rc=0$/m, `${why}: the shim ran itself until it was killed`);
    assert.ok(r.stdout.includes(`${real}\n`), `${why}: the real uname ran`);
  }
  const self = s.run('sandbox; shim uname; shim uname "$SANDBOX_ROOT/shims/uname" && echo installed || echo refused');
  assert.match(self.stdout, /^refused$/m, 'a FAKE that is the shim itself is refused');
  assert.match(self.stderr, /is in the shim folder, so uname would run a shim/);
});

test('F5: never_ran passes only for an installed shim, named as a command, whose log is empty', (t) => {
  const s = setup(t);
  const r = s.run(
    'sandbox; ' +
      'for n in . .. .x -x; do shim "$n" 2>/dev/null && echo "shim $n installed"; never_ran "$n" && echo "never_ran $n vacuous"; done; ' +
      'mkdir "$SANDBOX_ROOT/shims/uname"; shim uname false 2>/dev/null && echo "shim over a folder installed"; ' +
      'never_ran uname && echo "never_ran folder vacuous"; ' +
      'shim ssh false; rm "$SANDBOX_ROOT/shims/ssh"; never_ran ssh && echo "never_ran removed-shim vacuous"; ' +
      ': >"$HOME/x.log"; never_ran ../home/x && echo "never_ran outside-shims vacuous"; ' +
      'shim scp false; never_ran scp && echo "control passes"',
  );
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /installed|vacuous/);
  assert.match(r.stdout, /control passes/, 'a real shim with an empty log still passes');
});

test('F6: the run\'s shells inherit no startup state: ZDOTDIR, ENV, SHELLOPTS, BASHOPTS, exported functions, SHELL', (t) => {
  const s = setup(t);
  const r = s.run(
    'sandbox; echo "root=$SANDBOX_ROOT"; echo "FROM_RC=leaked" >"$HOME/.bashrc"; ' +
      'sandbox_sh -c \'echo "zdotdir=${ZDOTDIR-unset} env=${ENV-unset} fn=$(type -t leak || echo none)"; ' +
      'shopt -qo physical && echo phys=on || echo phys=off; shopt -q cdable_vars && echo cdv=on || echo cdv=off\'; ' +
      'echo "libfn=$(type -t leak || echo none)"; echo "shell=$SHELL"; ' +
      'echo "rc=$("$SHELL" -i -c \'echo ${FROM_RC:-none}\' 2>/dev/null)"',
    {
      ZDOTDIR: path.join(s.realHome, 'zdot'),
      ENV: path.join(s.realHome, '.shrc'),
      SHELLOPTS: 'physical',
      BASHOPTS: 'cdable_vars',
      'BASH_FUNC_leak%%': '() { echo leaked; }',
      SHELL: '/bin/bash',
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const root = r.stdout.match(/^root=(.*)$/m)[1];
  assert.match(r.stdout, /^zdotdir=unset env=unset fn=none$/m);
  assert.match(r.stdout, /^phys=off$/m, 'SHELLOPTS does not reach a child bash');
  assert.match(r.stdout, /^cdv=off$/m, 'BASHOPTS does not reach a child bash');
  assert.match(r.stdout, /^libfn=none$/m, 'an exported function cannot stand in front of a shim');
  assert.match(r.stdout, new RegExp(`^shell=${root}/`, 'm'), 'SHELL is a stub inside the root');
  assert.match(r.stdout, /^rc=none$/m, 'the SHELL stub is bash with no rc files');
});

test('F6: a bare tmux pane\'s shell (tmux starts it from SHELL) reads no rc or profile', { skip: !hasTmux && 'no tmux' }, (t) => {
  const s = setup(t);
  const tm = 'tmux -S "$SANDBOX_SOCKET"';
  const r = s.run(
    'sandbox; ' +
      'printf \': >"%s/read-rc"\\n\' "$SANDBOX_ROOT" | tee "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile" >/dev/null; ' +
      `${tm} -f /dev/null new-session -d; ` +
      `echo "default-shell=$(${tm} show -gv default-shell)"; echo "root=$SANDBOX_ROOT"; ` +
      `${tm} send-keys "touch $SANDBOX_ROOT/pane-up" Enter; ` +
      'for i in $(seq 50); do [[ -e $SANDBOX_ROOT/pane-up ]] && break; sleep 0.1; done; ' +
      '[[ -e $SANDBOX_ROOT/pane-up ]] && echo pane=up; [[ -e $SANDBOX_ROOT/read-rc ]] && echo rc=read || echo rc=none',
    { SHELL: '/bin/bash' },
  );
  assert.equal(r.status, 0, r.stderr);
  const root = r.stdout.match(/^root=(.*)$/m)[1];
  assert.match(r.stdout, new RegExp(`^default-shell=${root}/`, 'm'), 'tmux took the stub from SHELL');
  assert.match(r.stdout, /^pane=up$/m, 'the pane\'s shell ran a command');
  assert.match(r.stdout, /^rc=none$/m, 'the pane\'s shell read an rc or profile from HOME');
});

test('F7: the clock line is checked before it is exported, and NODE_OPTIONS cannot rewrite it', (t) => {
  const s = setup(t, { project: 'my-app', sandbox: { now: 1795000000 } });
  const evil = path.join(s.dir, 'evil-bash-env');
  fs.writeFileSync(evil, 'echo leaked-bash-env\n');
  const fakeBin = path.join(s.dir, 'fake-bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'node'), `#!/bin/sh\necho 'BASH_ENV=${evil}'\n`, { mode: 0o755 });
  const junk = s.run('sandbox; sandbox_sh -c "echo started"', { PATH: `${fakeBin}:${PATH}` });
  assert.notEqual(junk.status, 0, 'a config read that prints something other than the clock refuses');
  assert.doesNotMatch(junk.stdout, /started|leaked/);
  assert.match(junk.stderr, /refusing to start/);
  assert.deepEqual(s.roots(), []);
  const preload = path.join(s.dir, 'preload.cjs');
  fs.writeFileSync(preload, 'console.log = () => process.stdout.write("MY_APP_NOW=1\\n");\n');
  const r = s.run('sandbox; echo "now=$MY_APP_NOW"', { NODE_OPTIONS: `--require ${preload}` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^now=1795000000$/m, 'a NODE_OPTIONS preload rewrote the clock');
  // Emptied, not removed: a project that lists NODE_OPTIONS in refuseIfSet is still refused.
  const listed = setup(t, { sandbox: { refuseIfSet: ['NODE_OPTIONS'] } });
  for (const value of ['--no-warnings', '']) {
    const refused = listed.run('sandbox; echo started', { NODE_OPTIONS: value });
    assert.notEqual(refused.status, 0, JSON.stringify(value));
    assert.match(refused.stderr, /refusing to start: NODE_OPTIONS is set/);
    assert.doesNotMatch(refused.stdout, /started/);
  }
  assert.match(listed.run('sandbox; echo started').stdout, /started/, 'unset, it starts');
});

test('denylist gaps: XDG_RUNTIME_DIR is a mode-700 folder in the root; SSH_AUTH_SOCK, DBUS_SESSION_BUS_ADDRESS never reach the run', (t) => {
  const s = setup(t);
  const realRun = path.join(s.dir, 'run-user');
  const r = s.run(
    'sandbox; echo "$SANDBOX_ROOT"; ' +
      'sandbox_sh -c \'echo "$XDG_RUNTIME_DIR"; echo "ssh=${SSH_AUTH_SOCK-unset} dbus=${DBUS_SESSION_BUS_ADDRESS-unset}"\'',
    {
      KEEP: '1',
      XDG_RUNTIME_DIR: realRun,
      SSH_AUTH_SOCK: path.join(realRun, 'ssh.sock'),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${realRun}/bus`,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  const [root, runtime, socks] = r.stdout.trim().split('\n');
  assert.equal(runtime, path.join(root, 'run'));
  assert.equal(fs.statSync(runtime).mode & 0o777, 0o700);
  assert.equal(socks, 'ssh=unset dbus=unset');
});

test('SANDBOX_CONFIG, when set, names the config sandbox reads; unset, it is the one four folders up', (t) => {
  const s = setup(t, { project: 'my-app', sandbox: { now: 7 } });
  const alt = path.join(s.dir, 'other.json');
  fs.writeFileSync(alt, JSON.stringify({ ...TEMPLATE, project: 'other', sandbox: { refuseIfSet: ['FOO'], now: 99 } }));
  const show = 'sandbox; echo "other=${OTHER_NOW-unset} mine=${MY_APP_NOW-unset}"';
  const r = s.run(show, { SANDBOX_CONFIG: alt });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^other=99 mine=unset$/m);
  assert.match(s.run('sandbox', { SANDBOX_CONFIG: alt, FOO: '' }).stderr, /refusing to start: FOO is set/);
  assert.match(s.run(show).stdout, /^other=unset mine=7$/m, 'unset, the default config is read');
});

// Stage-4 re-review: engineering-security's three findings still open on the hardened library,
// each probe a test that failed on it. Every probe is aimed inside the test's own scratch folder.

test('F4: a shim refuses a command that is a link into the shim folder, so a linked ssh cannot loop', (t) => {
  const s = setup(t);
  const links = path.join(s.dir, 'links');
  fs.mkdirSync(links);
  // timeout -s KILL inside the script bounds the old exec loop: the outer bash traps TERM.
  const r = s.run(
    'sandbox; shim ssh false; ln -s "$SANDBOX_ROOT/shims/ssh" "$LINKS/ssh"; PATH="$LINKS:$PATH"; ' +
      'shim ssh && echo installed || echo refused; ' +
      'shim scp "$LINKS/ssh" && echo fake-installed || echo fake-refused; ' +
      'timeout -s KILL 3 ssh far.example; echo "rc=$?"; echo "log=$(wc -l <"$SANDBOX_ROOT/shims/ssh.log")"',
    { LINKS: links },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^refused$/m, 'a real ssh that links to the installed shim is refused');
  assert.match(r.stderr, /links into the shim folder, so ssh would run a shim/);
  assert.match(r.stdout, /^fake-refused$/m, 'a FAKE that links to a shim is refused');
  assert.match(r.stdout, /^rc=1$/m, 'the ssh false shim still stands, and ran once instead of looping');
  assert.match(r.stdout, /^log=1$/m, 'one call, one log line');
  // A link left at the stand-in's own name ends at a real program when shim looks, and is replaced
  // by the stand-in when shim writes it: the PATH link then ends at the stand-in.
  const planted = setup(t);
  const links2 = path.join(planted.dir, 'links');
  fs.mkdirSync(links2);
  // Once shim refuses and removes the stand-in, ssh is whatever comes next on PATH. A local
  // ssh there keeps that call off /usr/bin/ssh, which would look far.example up over DNS (and
  // read the real user's ~/.ssh/config): a slow resolver then read as a stand-in loop.
  const next = path.join(planted.dir, 'next');
  fs.mkdirSync(next);
  fs.writeFileSync(path.join(next, 'ssh'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const p = planted.run(
    'sandbox; ln -s "$(type -P true)" "$SANDBOX_ROOT/shims/ssh"; ln -s "$SANDBOX_ROOT/shims/ssh" "$LINKS/ssh"; ' +
      'PATH="$LINKS:$NEXT:$PATH"; shim ssh && echo installed || echo refused; ' +
      'timeout -s KILL 3 ssh far.example; echo "rc=$?"; never_ran ssh && echo "never_ran vacuous"; true',
    { LINKS: links2, NEXT: next },
  );
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /^refused$/m, 'a command that is the stand-in once it is written is refused');
  assert.match(p.stderr, /so ssh would run itself/);
  assert.doesNotMatch(p.stdout, /^rc=137$/m, 'the stand-in ran itself until it was killed');
  assert.match(p.stdout, /^rc=3$/m, 'with the stand-in removed, ssh is the local one next on PATH, never the network');
  assert.doesNotMatch(p.stdout, /vacuous/, 'a refused shim leaves nothing never_ran would pass');
});

test('cleanup never ends a tmux server through a hard link planted in the root', { skip: !hasTmux && 'no tmux' }, (t) => {
  // A hard link is not a symlink, and the root usually shares a filesystem with the real socket.
  const plants = {
    'the socket is a hard link': 'ln "$DECOY" "$SANDBOX_ROOT/tmux.sock"',
    'a socket in tmux-* is a hard link': 'mkdir "$SANDBOX_ROOT/tmux-x" && ln "$DECOY" "$SANDBOX_ROOT/tmux-x/default"',
  };
  for (const [why, plant] of Object.entries(plants)) {
    const s = setup(t);
    const d = decoyServer(t);
    const r = s.run(`sandbox; ${plant} && echo planted`, { DECOY: d.sock });
    assert.equal(r.status, 0, `${why}: ${r.stderr}`);
    assert.match(r.stdout, /^planted$/m, `${why}: the hard link went in`);
    assert.ok(d.alive(), `${why}: cleanup ended a tmux server outside the root`);
    assert.deepEqual(s.roots(), [], why);
  }
  // The control that this is not every socket skipped: "box 1: cleanup ends the tmux servers on
  // its own sockets" above still sees both of the sandbox's own servers ended.
});

test('a bare tmux pane writes its history under the sandbox HOME and runs no inherited PROMPT_COMMAND', { skip: !hasTmux && 'no tmux' }, (t) => {
  const s = setup(t);
  const tm = 'tmux -S "$SANDBOX_SOCKET"';
  const r = s.run(
    'sandbox; ' +
      `${tm} -f /dev/null new-session -d; ` +
      `${tm} send-keys "touch $SANDBOX_ROOT/pane-up # history-marker" Enter; ` +
      'for i in $(seq 50); do [[ -e $SANDBOX_ROOT/pane-up ]] && break; sleep 0.1; done; ' +
      '[[ -e $SANDBOX_ROOT/pane-up ]] && echo pane=up; ' +
      `${tm} send-keys exit Enter; ` +
      `for i in $(seq 50); do ${tm} has-session 2>/dev/null || break; sleep 0.1; done; ` +
      `${tm} has-session 2>/dev/null || echo pane=gone; ` +
      'grep -q history-marker "$HOME/.bash_history" 2>/dev/null && echo hist=sandbox-home || echo hist=elsewhere',
    {
      HISTFILE: path.join(s.realHome, '.bash_history'),
      PROMPT_COMMAND: `touch ${path.join(s.realHome, 'prompt-ran')}`,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^pane=up$/m, 'the pane\'s shell ran a command, so a prompt was drawn');
  assert.match(r.stdout, /^pane=gone$/m, 'the pane\'s shell exited, so its history was written');
  assert.deepEqual(fs.readdirSync(s.realHome), [], 'the pane wrote history or ran PROMPT_COMMAND outside the root');
  assert.match(r.stdout, /^hist=sandbox-home$/m, 'the history went to the sandbox HOME');
});
