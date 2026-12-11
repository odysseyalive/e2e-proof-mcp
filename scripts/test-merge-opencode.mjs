// T1 tests for scripts/merge-opencode.mjs — registering e2e-proof-mcp with
// OpenCode. Every case runs the script as the installers do, against a temp
// XDG_CONFIG_HOME, never the real ~/.config/opencode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'merge-opencode.mjs');

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-opencode-'));
  try {
    fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function run(home, entry, mode, extraEnv = {}) {
  const env = { ...process.env, XDG_CONFIG_HOME: home, HOME: home, ...extraEnv };
  return spawnSync(process.execPath, [SCRIPT, 'node', entry, mode], { env, encoding: 'utf8' });
}

const configPath = (home) => path.join(home, 'opencode', 'opencode.json');
const steerPath = (home) => path.join(home, 'opencode', 'e2e-proof-mcp.md');
const backupsIn = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.bak'));

test('no config: creates mcp.servers and the steering note, then a re-run changes nothing', () => {
  withHome((home) => {
    const p = run(home, '/opt/e2e/dist/index.js', '--print');
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /mcp\.servers\.e2e-proof-mcp \(after\)/);
    assert.equal(fs.existsSync(configPath(home)), false, 'preview writes nothing');
    assert.equal(fs.existsSync(steerPath(home)), false, 'preview writes nothing');
    assert.equal(run(home, '/opt/e2e/dist/index.js', '--write').status, 0);
    const config = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    assert.deepEqual(config.mcp.servers['e2e-proof-mcp'], {
      type: 'local', command: ['node', '/opt/e2e/dist/index.js'], protocol: 'legacy',
    });
    assert.deepEqual(config.instructions, [steerPath(home)]);
    assert.match(fs.readFileSync(steerPath(home), 'utf8'), /^<!-- >>> e2e-proof-mcp steering/);
    assert.match(fs.readFileSync(steerPath(home), 'utf8'), /Use its web_fetch instead of the built-in webfetch/);
    assert.equal(run(home, '/opt/e2e/dist/index.js', '--print').stdout, '', 'a second run must report no change');
  });
});

test('JSONC: other settings survive, comments are lost with a note, and the exact original is backed up', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    const raw = `{
  // the theme I picked
  "theme": "system",
  "mcp": {
    "railway": { "type": "local", "command": ["railway", "mcp"], "enabled": true, },
    "servers": { "keepme": { "type": "local", "command": ["echo", "hi"] }, },
  },
  "instructions": ["~/notes.md"],
}
`;
    fs.writeFileSync(configPath(home), raw);
    const p = run(home, '/new/dist/index.js', '--print');
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /comments and formatting will be reset/);
    assert.equal(fs.readFileSync(configPath(home), 'utf8'), raw, 'preview never writes');
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    const config = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    assert.equal(config.theme, 'system');
    assert.deepEqual(config.mcp.railway, { type: 'local', command: ['railway', 'mcp'], enabled: true });
    assert.deepEqual(config.mcp.servers.keepme, { type: 'local', command: ['echo', 'hi'] });
    assert.deepEqual(config.instructions, ['~/notes.md', steerPath(home)]);
    const backups = backupsIn(path.dirname(configPath(home)));
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(path.dirname(configPath(home)), backups[0]), 'utf8'), raw);
  });
});

test('a comment-free config with a // URL does not claim comments will be lost', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      theme: 'system',
    }, null, 2) + '\n');
    const p = run(home, '/new/dist/index.js', '--print');
    assert.equal(p.status, 0, p.stderr);
    assert.doesNotMatch(p.stdout, /comments and formatting will be reset/);
  });
});

test('an existing entry is updated in place: env, timeout, disabled and an explicit protocol survive', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({
      mcp: { servers: { 'e2e-proof-mcp': {
        type: 'local', command: ['node', '/old/dist/index.js'], protocol: 'auto',
        environment: { A: '1' }, timeout: { startup: 45000 }, disabled: false, codemode: false,
      } } },
    }, null, 2) + '\n');
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    const entry = JSON.parse(fs.readFileSync(configPath(home), 'utf8')).mcp.servers['e2e-proof-mcp'];
    assert.deepEqual(entry, {
      type: 'local', command: ['node', '/new/dist/index.js'], protocol: 'auto',
      environment: { A: '1' }, timeout: { startup: 45000 }, disabled: false, codemode: false,
    });
    assert.equal(run(home, '/new/dist/index.js', '--print').stdout, '', 'idempotent');
  });
});

test('cut-over: a mcp.servers.playwright-mcp entry is renamed, its options carried over', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({ mcp: { servers: {
      'playwright-mcp': { type: 'local', command: ['node', '/old/dist/index.js'], environment: { A: '1' }, timeout: { startup: 1000 } },
      other: { type: 'local', command: ['x'] },
    } } }, null, 2) + '\n');
    const p = run(home, '/new/dist/index.js', '--print');
    assert.match(p.stdout, /mcp\.servers\.playwright-mcp \(renamed; its options carry over\)/);
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    const servers = JSON.parse(fs.readFileSync(configPath(home), 'utf8')).mcp.servers;
    assert.equal(servers['playwright-mcp'], undefined);
    assert.deepEqual(servers['e2e-proof-mcp'], {
      type: 'local', command: ['node', '/new/dist/index.js'],
      environment: { A: '1' }, timeout: { startup: 1000 }, protocol: 'legacy',
    });
    assert.deepEqual(servers.other, { type: 'local', command: ['x'] });
  });
});

test('cut-over: a V1 direct mcp.playwright-mcp entry moves under mcp.servers, options kept', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({
      mcp: { 'playwright-mcp': { type: 'local', command: ['node', '/old/dist/index.js'], environment: { TOKEN: 'secret-value' } } },
    }, null, 2) + '\n');
    const p = run(home, '/new/dist/index.js', '--print');
    assert.match(p.stdout, /mcp\.playwright-mcp \(renamed; its options carry over\)/);
    assert.doesNotMatch(p.stdout, /secret-value/, 'a preview never prints env values');
    assert.match(p.stdout, /"TOKEN":"<redacted>"/);
    assert.equal(run(home, '/new/dist/index.js', '--write').status, 0);
    const config = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    assert.equal(config.mcp['playwright-mcp'], undefined);
    assert.deepEqual(config.mcp.servers['e2e-proof-mcp'], {
      type: 'local', command: ['node', '/new/dist/index.js'],
      environment: { TOKEN: 'secret-value' }, protocol: 'legacy',
    });
  });
});

test('an HTTP playwright-mcp entry is left alone with a note; the local server is still registered', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({ mcp: {
      'playwright-mcp': { type: 'http', url: 'https://example.com/mcp' },
    } }, null, 2) + '\n');
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /mcp\.playwright-mcp is not a local stdio server; left alone/);
    const config = JSON.parse(fs.readFileSync(configPath(home), 'utf8'));
    assert.deepEqual(config.mcp['playwright-mcp'], { type: 'http', url: 'https://example.com/mcp' });
    assert.equal(config.mcp.servers['e2e-proof-mcp'].type, 'local');
  });
});

test('a remote server already using the name refuses, writes nothing, creates no steering note', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    const raw = JSON.stringify({ mcp: { servers: { 'e2e-proof-mcp': { type: 'remote', url: 'https://example.com/mcp' } } } }, null, 2) + '\n';
    fs.writeFileSync(configPath(home), raw);
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /is not a local stdio server; left unchanged/);
    assert.equal(fs.readFileSync(configPath(home), 'utf8'), raw);
    assert.equal(fs.existsSync(steerPath(home)), false);
  });
});

test('an unparseable config refuses and writes nothing', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    const raw = '{ "mcp": { "servers": { ';
    fs.writeFileSync(configPath(home), raw);
    const r = run(home, '/new/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot parse .* as JSON\/JSONC/);
    assert.equal(fs.readFileSync(configPath(home), 'utf8'), raw);
    assert.equal(fs.existsSync(steerPath(home)), false);
  });
});

test('opencode.jsonc is used when it is the only config; opencode.json wins when both exist', () => {
  withHome((home) => {
    const dir = path.join(home, 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'opencode.jsonc'), '{}\n');
    assert.equal(run(home, '/a/dist/index.js', '--write').status, 0);
    assert.ok(fs.existsSync(path.join(dir, 'opencode.jsonc')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8')).mcp.servers['e2e-proof-mcp'].command[1], '/a/dist/index.js');
    fs.writeFileSync(path.join(dir, 'opencode.json'), '{}\n');
    assert.equal(run(home, '/b/dist/index.js', '--write').status, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8')).mcp.servers['e2e-proof-mcp'].command[1], '/b/dist/index.js');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'opencode.jsonc'), 'utf8')).mcp.servers['e2e-proof-mcp'].command[1], '/a/dist/index.js',
      'the shadowed .jsonc is left alone');
  });
});

test('XDG_CONFIG_HOME is honoured; without it the global path is ~/.config/opencode', () => {
  withHome((home) => {
    const xdg = path.join(home, 'xdg');
    assert.equal(run(home, '/x/dist/index.js', '--write', { XDG_CONFIG_HOME: xdg }).status, 0);
    assert.ok(fs.existsSync(path.join(xdg, 'opencode', 'opencode.json')));
    assert.equal(fs.existsSync(path.join(home, 'opencode')), false);
    assert.equal(run(home, '/y/dist/index.js', '--write', { XDG_CONFIG_HOME: '' }).status, 0);
    assert.ok(fs.existsSync(path.join(home, '.config', 'opencode', 'opencode.json')));
  });
});

test('the steering note is one managed block: outside text is kept and a changed block is replaced', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(steerPath(home)), { recursive: true });
    fs.writeFileSync(steerPath(home), '# my notes\n\nkeep me\n');
    assert.equal(run(home, '/a/dist/index.js', '--write').status, 0);
    let text = fs.readFileSync(steerPath(home), 'utf8');
    assert.match(text, /^# my notes\n\nkeep me\n\n<!-- >>> e2e-proof-mcp steering/);
    assert.equal(text.match(/<!-- >>> e2e-proof-mcp steering/g).length, 1);
    // A stale block is replaced, not duplicated.
    fs.writeFileSync(steerPath(home), text.replace('Use its web_fetch', 'OLD TEXT\nUse its web_fetch'));
    assert.equal(run(home, '/a/dist/index.js', '--write').status, 0);
    text = fs.readFileSync(steerPath(home), 'utf8');
    assert.doesNotMatch(text, /OLD TEXT/);
    assert.equal(text.match(/<!-- >>> e2e-proof-mcp steering/g).length, 1);
    assert.equal(run(home, '/a/dist/index.js', '--print').stdout, '', 'idempotent');
  });
});

test('an existing instructions entry is kept and the steering path is added once', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    fs.writeFileSync(configPath(home), JSON.stringify({ instructions: ['~/ones.md'] }, null, 2) + '\n');
    assert.equal(run(home, '/a/dist/index.js', '--write').status, 0);
    const first = JSON.parse(fs.readFileSync(configPath(home), 'utf8')).instructions;
    assert.deepEqual(first, ['~/ones.md', steerPath(home)]);
    assert.equal(run(home, '/a/dist/index.js', '--write').status, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath(home), 'utf8')).instructions, first);
  });
});

test('non-array instructions refuses rather than overwriting a setting it does not understand', () => {
  withHome((home) => {
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true });
    const raw = JSON.stringify({ instructions: '~/ones.md' }, null, 2) + '\n';
    fs.writeFileSync(configPath(home), raw);
    const r = run(home, '/a/dist/index.js', '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /instructions is not an array/);
    assert.equal(fs.readFileSync(configPath(home), 'utf8'), raw);
  });
});
