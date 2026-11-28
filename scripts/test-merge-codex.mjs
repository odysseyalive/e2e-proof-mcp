import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';

const script = new URL('./merge-codex.mjs', import.meta.url);
function setup(t, raw) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-codex-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'config.toml');
  if (raw !== undefined) fs.writeFileSync(file, raw);
  const run = (mode = '--write', entry = '/opt/playwright/dist/index.js') => spawnSync(process.execPath,
    [fileURLToPath(script), process.execPath, entry, mode], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: home }, timeout: 10_000 });
  const backups = () => fs.readdirSync(home).filter((n) => n.endsWith('.bak'));
  return { home, file, run, backups, read: () => structuredClone(parse(fs.readFileSync(file, 'utf8'))) };
}

test('Codex registration: CODEX_HOME, long-tool budget, private file, repeat is a byte-identical no-op', (t) => {
  const s = setup(t);
  assert.equal(s.run('--print').status, 0);
  assert.equal(fs.existsSync(s.file), false, 'preview never writes');
  assert.equal(s.run().status, 0);
  assert.deepEqual(s.read().mcp_servers['e2e-proof-mcp'], {
    command: process.execPath, args: ['/opt/playwright/dist/index.js'], tool_timeout_sec: 1860,
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(s.file, 'utf8');
  assert.equal(s.run('--print').stdout, '');
  assert.equal(s.run().status, 0);
  assert.equal(fs.readFileSync(s.file, 'utf8'), raw);
  assert.deepEqual(s.backups(), []);
});

test('Codex registration preserves user options, other servers and quoted/dotted TOML values', (t) => {
  const raw = `# user comment\nmodel = "gpt-6"\n[mcp_servers."e2e-proof-mcp"]\ncommand = 'old-node'\nargs = [\n  '/old/server.js',\n]\ntool_timeout_sec = 42\nenabled = false\ndisabled_tools = ['browser_evaluate']\nstartup_timeout_sec = 27\n[mcp_servers."e2e-proof-mcp".env]\nTOKEN = 'secret-value'\n[mcp_servers.other]\nurl = 'https://example.com/mcp'\n[projects."/home/a.b"]\ntrust_level = 'trusted'\n`;
  const s = setup(t, raw);
  const preview = s.run('--print');
  assert.equal(preview.status, 0, preview.stderr);
  assert.doesNotMatch(preview.stdout, /secret-value/);
  assert.deepEqual(s.backups(), []);
  const result = s.run();
  assert.equal(result.status, 0, result.stderr);
  const expected = structuredClone(parse(raw));
  expected.mcp_servers['e2e-proof-mcp'].command = process.execPath;
  expected.mcp_servers['e2e-proof-mcp'].args = ['/opt/playwright/dist/index.js'];
  assert.deepEqual(s.read(), expected);
  assert.equal(s.backups().length, 1);
  const backup = path.join(s.home, s.backups()[0]);
  assert.equal(fs.readFileSync(backup, 'utf8'), raw);
  if (process.platform !== 'win32') assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
  assert.equal(s.run('--write', '/new/server.js').status, 0);
  assert.equal(s.backups().length, 2, 'later updates never overwrite an earlier backup');
  assert.equal(fs.readFileSync(backup, 'utf8'), raw);
});

test('Codex registration accepts inline TOML and Windows paths without shell expansion', (t) => {
  const s = setup(t, `mcp_servers = { "e2e-proof-mcp" = {command = "old", args = ["x"], env = { SAFE = "yes" }} }\n`);
  const entry = "C:\\My Apps\\o'brien\\$HOME\\`literal`\\dist\\index.js";
  const result = s.run('--write', entry);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(s.read().mcp_servers['e2e-proof-mcp'].args[0], entry);
  assert.deepEqual(s.read().mcp_servers['e2e-proof-mcp'].env, { SAFE: 'yes' });
});

for (const [label, raw] of [
  ['malformed TOML', '[mcp_servers.'],
  ['wrong table type', 'mcp_servers = 1\n'],
  ['wrong server type', '[mcp_servers]\ne2e-proof-mcp = 1\n'],
  ['existing HTTP transport', '[mcp_servers.e2e-proof-mcp]\nurl = "https://example.com/mcp"\n'],
]) test(`Codex registration refuses ${label} without changing any file`, (t) => {
  const s = setup(t, raw);
  assert.equal(s.run().status, 1);
  assert.equal(fs.readFileSync(s.file, 'utf8'), raw);
  assert.deepEqual(s.backups(), []);
});

// ── Stage 7 cut-over: the pre-rename playwright-mcp entry becomes e2e-proof-mcp ──

test('cut-over: a playwright-mcp entry is renamed, its options carry over, a re-run changes nothing', (t) => {
  const raw = `model = "m"\n[mcp_servers.playwright-mcp]\ncommand = "node"\nargs = ["/old/dist/index.js"]\ntool_timeout_sec = 900\ndefault_tools_approval_mode = "approve"\n[mcp_servers.playwright-mcp.env]\nTOKEN = "secret-value"\n[mcp_servers.other]\ncommand = "x"\n`;
  const s = setup(t, raw);
  const preview = s.run('--print');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /playwright-mcp/);
  assert.doesNotMatch(preview.stdout, /secret-value/);
  assert.equal(fs.readFileSync(s.file, 'utf8'), raw, 'preview never writes');
  const result = s.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /changed .*config\.toml \(backup: .*\.bak\)/);
  const cfg = s.read();
  assert.equal(cfg.mcp_servers['playwright-mcp'], undefined, 'the old entry is gone');
  assert.deepEqual(cfg.mcp_servers['e2e-proof-mcp'], {
    command: process.execPath, args: ['/opt/playwright/dist/index.js'], tool_timeout_sec: 900,
    default_tools_approval_mode: 'approve', env: { TOKEN: 'secret-value' },
  });
  assert.deepEqual(cfg.mcp_servers.other, { command: 'x' });
  assert.equal(s.backups().length, 1);
  assert.equal(fs.readFileSync(path.join(s.home, s.backups()[0]), 'utf8'), raw);
  const after = fs.readFileSync(s.file, 'utf8');
  assert.equal(s.run('--print').stdout, '');
  assert.equal(s.run().status, 0);
  assert.equal(fs.readFileSync(s.file, 'utf8'), after, 'idempotent');
  assert.equal(s.backups().length, 1);
});

test('cut-over: an up-to-date new entry beside a leftover old one still removes the old one', (t) => {
  // The trap: the new entry alone needs no change, so an early "no change" exit
  // would leave the old server registered beside it.
  const raw = `[mcp_servers.e2e-proof-mcp]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["/opt/playwright/dist/index.js"]\ntool_timeout_sec = 1860\n[mcp_servers.playwright-mcp]\ncommand = "node"\nargs = ["/old/dist/index.js"]\n`;
  const s = setup(t, raw);
  assert.notEqual(s.run('--print').stdout, '', 'the leftover is a change');
  assert.equal(s.run().status, 0);
  assert.deepEqual(Object.keys(s.read().mcp_servers), ['e2e-proof-mcp']);
  assert.equal(s.run('--print').stdout, '');
});

test('cut-over: an HTTP playwright-mcp entry is not ours and is left alone, with a note', (t) => {
  const raw = `[mcp_servers.playwright-mcp]\nurl = "https://example.com/mcp"\n`;
  const s = setup(t, raw);
  const result = s.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /playwright-mcp uses HTTP; left alone/);
  const cfg = s.read();
  assert.deepEqual(cfg.mcp_servers['playwright-mcp'], { url: 'https://example.com/mcp' });
  assert.deepEqual(cfg.mcp_servers['e2e-proof-mcp'].args, ['/opt/playwright/dist/index.js']);
});
