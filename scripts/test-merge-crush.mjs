// T1 tests for scripts/merge-crush.mjs — registering e2e-proof-mcp with Crush.
// Every case runs the script as the installers do, against a temp config home
// (XDG_CONFIG_HOME / CRUSH_GLOBAL_CONFIG), never the real ~/.config/crush.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'merge-crush.mjs');

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-crush-'));
  try {
    fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function run(home, entry, mode, extraEnv = {}) {
  const env = { ...process.env, XDG_CONFIG_HOME: home, ...extraEnv };
  if (!('CRUSH_GLOBAL_CONFIG' in extraEnv)) delete env.CRUSH_GLOBAL_CONFIG;
  return spawnSync(process.execPath, [SCRIPT, 'node', entry, mode], { env, encoding: 'utf8' });
}

const rcPath = (home) => path.join(home, 'crush', 'crushrc');
const jsonPath = (home) => path.join(home, 'crush', 'crush.json');

test('no config: appends one marked block to crushrc, and a re-run changes nothing', () => {
  withHome((home) => {
    assert.equal(run(home, '/opt/pw/dist/index.js', '--write').status, 0);
    const rc = fs.readFileSync(rcPath(home), 'utf8');
    assert.match(rc, /^mcp add e2e-proof-mcp --type stdio --command 'node' --args '\/opt\/pw\/dist\/index.js' --timeout 300$/m);
    const again = run(home, '/opt/pw/dist/index.js', '--print');
    assert.equal(again.status, 0);
    assert.equal(again.stdout, '', 'a second run must report no change');
  });
});

test('moved install: the block is replaced, not duplicated, and user lines stay', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(rcPath(home)), { recursive: true });
    fs.writeFileSync(rcPath(home), 'option progress false\n');
    run(home, '/old/dist/index.js', '--write');
    fs.appendFileSync(rcPath(home), 'permissions allow view\n');
    run(home, '/new/dist/index.js', '--write');
    const rc = fs.readFileSync(rcPath(home), 'utf8');
    assert.equal(rc.match(/mcp add e2e-proof-mcp/g).length, 1);
    assert.ok(rc.includes("'/new/dist/index.js'") && !rc.includes('/old/'));
    assert.ok(rc.startsWith('option progress false\n'));
    assert.ok(rc.includes('permissions allow view'));
  });
});

test('existing crush.json entry: updated in place, other keys kept, no crushrc block added', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    const before = {
      providers: { openrouter: { api_key: '$OPENROUTER_API_KEY' } },
      mcp: { 'e2e-proof-mcp': { type: 'stdio', command: 'node', args: ['/old/dist/index.js'], timeout: 120, env: { A: '1' } } },
    };
    fs.writeFileSync(jsonPath(home), JSON.stringify(before));
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    const after = JSON.parse(fs.readFileSync(jsonPath(home), 'utf8'));
    assert.deepEqual(after.providers, before.providers);
    assert.deepEqual(after.mcp['e2e-proof-mcp'], {
      type: 'stdio', command: 'node', args: ['/new/dist/index.js'], timeout: 120, env: { A: '1' },
    });
    assert.equal(fs.existsSync(rcPath(home)), false, 'crush.json already registers it; no crushrc block');
  });
});

test('CRUSH_GLOBAL_CONFIG decides where crush.json is read', () => {
  withHome((home) => {
    const alt = path.join(home, 'alt');
    fs.mkdirSync(alt);
    fs.writeFileSync(path.join(alt, 'crush.json'), JSON.stringify({ mcp: { 'e2e-proof-mcp': { type: 'stdio', command: 'node', args: ['/x'] } } }));
    run(home, '/y/dist/index.js', '--write', { CRUSH_GLOBAL_CONFIG: alt });
    const cfg = JSON.parse(fs.readFileSync(path.join(alt, 'crush.json'), 'utf8'));
    assert.deepEqual(cfg.mcp['e2e-proof-mcp'].args, ['/y/dist/index.js']);
    assert.equal(cfg.mcp['e2e-proof-mcp'].timeout, 300, 'a missing timeout gets the installer default');
  });
});

test('CRUSH_GLOBAL_CONFIG also decides where crushrc is written (Crush reads it there)', () => {
  withHome((home) => {
    const alt = path.join(home, 'alt');
    run(home, '/y/dist/index.js', '--write', { CRUSH_GLOBAL_CONFIG: alt });
    assert.match(fs.readFileSync(path.join(alt, 'crushrc'), 'utf8'), /mcp add e2e-proof-mcp/);
    assert.equal(fs.existsSync(rcPath(home)), false, 'nothing under XDG_CONFIG_HOME when the override is set');
  });
});

test('unparseable crush.json that names the server: refuses, writes nothing', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    const raw = '{ "mcp": { "e2e-proof-mcp": { "command": "node", }, }, }';
    fs.writeFileSync(jsonPath(home), raw);
    const r = run(home, '/z/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /could not be parsed/);
    assert.equal(fs.readFileSync(jsonPath(home), 'utf8'), raw);
    assert.equal(fs.existsSync(rcPath(home)), false);
  });
});

test('awkward paths survive bash quoting byte-for-byte', () => {
  withHome((home) => {
    const entry = "/home/o'brien/My Apps/$HOME/`x`/dist/index.js";
    run(home, entry, '--write');
    // Source the crushrc under a stub `mcp` that prints its arguments.
    const out = execFileSync('bash', ['-c', `mcp() { printf '%s\\n' "$@"; }; source "$1"`, '_', rcPath(home)], {
      encoding: 'utf8',
    });
    const argv = out.trimEnd().split('\n');
    assert.equal(argv[argv.indexOf('--args') + 1], entry);
  });
});

// ── Stage 7 cut-over: the pre-rename playwright-mcp registration becomes e2e-proof-mcp ──

const backupsIn = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.bak'));
const OLD_BLOCK = [
  '# >>> playwright-mcp (written by its installer; a re-run replaces this block) >>>',
  "mcp add playwright-mcp --type stdio --command 'node' --args '/old/dist/index.js' --timeout 300",
  '# <<< playwright-mcp <<<',
].join('\n');

test('cut-over: a crush.json playwright-mcp entry is renamed in place, backed up, and no crushrc block is added', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    const before = {
      providers: { p: { api_key: '$KEY' } },
      mcp: { 'playwright-mcp': { type: 'stdio', command: 'node', args: ['/old/dist/index.js'], timeout: 120, env: { A: '1' } }, other: { type: 'stdio', command: 'x' } },
    };
    const raw = JSON.stringify(before, null, 2) + '\n';
    fs.writeFileSync(jsonPath(home), raw);
    const preview = run(home, '/new/dist/index.js', '--print');
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /playwright-mcp/);
    assert.equal(fs.readFileSync(jsonPath(home), 'utf8'), raw, 'preview never writes');
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /changed .*crush\.json \(backup: .*\.bak\)/);
    const after = JSON.parse(fs.readFileSync(jsonPath(home), 'utf8'));
    assert.equal(after.mcp['playwright-mcp'], undefined);
    assert.deepEqual(after.mcp['e2e-proof-mcp'], { type: 'stdio', command: 'node', args: ['/new/dist/index.js'], timeout: 120, env: { A: '1' } });
    assert.deepEqual(after.mcp.other, before.mcp.other);
    assert.deepEqual(after.providers, before.providers);
    assert.equal(fs.existsSync(rcPath(home)), false, 'one registration only: no crushrc block beside the JSON entry');
    const dir = path.dirname(jsonPath(home));
    assert.equal(backupsIn(dir).length, 1);
    assert.equal(fs.readFileSync(path.join(dir, backupsIn(dir)[0]), 'utf8'), raw);
    const again = run(home, '/new/dist/index.js', '--print');
    assert.equal(again.stdout, '', 'a second run changes nothing');
  });
});

test('cut-over: an old crushrc block is replaced in place, user lines kept, then idempotent', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(rcPath(home)), { recursive: true });
    fs.writeFileSync(rcPath(home), `option progress false\n${OLD_BLOCK}\npermissions allow view\n`);
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 0, r.stderr);
    const rc = fs.readFileSync(rcPath(home), 'utf8');
    assert.doesNotMatch(rc, /playwright-mcp/);
    assert.equal(rc.match(/mcp add e2e-proof-mcp/g).length, 1);
    assert.ok(rc.startsWith('option progress false\n# >>> e2e-proof-mcp '));
    assert.ok(rc.endsWith("--timeout 300\n# <<< e2e-proof-mcp <<<\npermissions allow view\n"));
    assert.equal(backupsIn(path.dirname(rcPath(home))).length, 1);
    assert.equal(run(home, '/new/dist/index.js', '--print').stdout, '');
  });
});

test('cut-over: an old crushrc block is removed when crush.json already registers the server', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(rcPath(home)), { recursive: true });
    fs.writeFileSync(rcPath(home), `${OLD_BLOCK}\n`);
    fs.writeFileSync(jsonPath(home), JSON.stringify({ mcp: { 'e2e-proof-mcp': { type: 'stdio', command: 'node', args: ['/new/dist/index.js'], timeout: 300 } } }, null, 2) + '\n');
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    assert.doesNotMatch(fs.readFileSync(rcPath(home), 'utf8'), /mcp add/);
  });
});

test('cut-over: an old opening marker with no closing one refuses and writes nothing', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(rcPath(home)), { recursive: true });
    const raw = OLD_BLOCK.split('\n').slice(0, 2).join('\n') + '\n';
    fs.writeFileSync(rcPath(home), raw);
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no closing one/);
    assert.equal(fs.readFileSync(rcPath(home), 'utf8'), raw);
  });
});

test('cut-over: unparseable crush.json that names only the OLD server refuses too', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    const raw = '{ "mcp": { "playwright-mcp": { "command": "node", }, }, }';
    fs.writeFileSync(jsonPath(home), raw);
    const r = run(home, '/z/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /could not be parsed/);
    assert.equal(fs.readFileSync(jsonPath(home), 'utf8'), raw);
    assert.equal(fs.existsSync(rcPath(home)), false, 'no second registration in crushrc');
  });
});

test('cut-over: an HTTP playwright-mcp entry in crush.json is left alone with a note', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    fs.writeFileSync(jsonPath(home), JSON.stringify({ mcp: { 'playwright-mcp': { type: 'http', url: 'https://example.com/mcp' } } }));
    const r = run(home, '/z/dist/index.js', '--write');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /uses HTTP; left alone/);
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonPath(home), 'utf8')).mcp['playwright-mcp'], { type: 'http', url: 'https://example.com/mcp' });
    assert.match(fs.readFileSync(rcPath(home), 'utf8'), /mcp add e2e-proof-mcp/, 'the local server is still registered');
  });
});

test('a preview never prints env values (they can be secrets)', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(jsonPath(home)), { recursive: true });
    fs.writeFileSync(jsonPath(home), JSON.stringify({ mcp: {
      'playwright-mcp': { type: 'stdio', command: 'node', args: ['/old'], env: { TOKEN: 'secret-value' } },
    } }));
    const p = run(home, '/new/dist/index.js', '--print');
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /"TOKEN":"<redacted>"/);
    assert.doesNotMatch(p.stdout, /secret-value/);
    run(home, '/new/dist/index.js', '--write');
    assert.equal(JSON.parse(fs.readFileSync(jsonPath(home), 'utf8')).mcp['e2e-proof-mcp'].env.TOKEN, 'secret-value', 'only the display is redacted');
  });
});
