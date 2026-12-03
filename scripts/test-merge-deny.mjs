#!/usr/bin/env node
// merge-deny.mjs — the routing deny rules, and the OPT-IN allow rules for the
// three session tools (i3, 2026-12-03: Claude Code's auto mode denied
// session_solve_challenge and session_attach until the user added an allow rule).
//
// Pinned: without --allow-session-tools permissions.allow is never touched; with
// it the three rules are added once, everything else kept, a backup made; --print
// writes nothing; a rule the user put in deny or ask is not overridden, and is
// reported; --allow-hint names the three rules and both places they can go.
// Each case runs the real script on a temp settings.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'merge-deny.mjs');
const RULES = [
  'mcp__e2e-proof-mcp__session_solve_challenge',
  'mcp__e2e-proof-mcp__session_login',
  'mcp__e2e-proof-mcp__session_attach',
];

function fixture(t, settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-merge-deny-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  if (settings !== undefined) fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return { dir, file };
}
const run = (file, ...args) => spawnSync(process.execPath, [SCRIPT, file, ...args], { encoding: 'utf8', timeout: 10_000 });
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('without --allow-session-tools, --write adds the routing denies and never touches permissions.allow', (t) => {
  const { file } = fixture(t, { model: 'x', permissions: { allow: ['Bash(ls)'] } });
  const r = run(file, '--write');
  assert.equal(r.status, 0, r.stderr);
  const s = read(file);
  assert.deepEqual(s.permissions.allow, ['Bash(ls)']);
  assert.deepEqual(s.permissions.deny, ['WebFetch', 'mcp__claude-in-chrome']);
  assert.equal(s.model, 'x');
});

test('with --allow-session-tools, --write adds exactly the three rules, keeps the rest, backs up, and a re-run changes nothing', (t) => {
  const { dir, file } = fixture(t, { model: 'x', permissions: { allow: ['Bash(ls)'], deny: ['WebFetch', 'mcp__claude-in-chrome'] } });
  const r = run(file, '--write', '--allow-session-tools');
  assert.equal(r.status, 0, r.stderr);
  const s = read(file);
  assert.deepEqual(s.permissions.allow, ['Bash(ls)', ...RULES]);
  assert.deepEqual(s.permissions.deny, ['WebFetch', 'mcp__claude-in-chrome']);
  assert.equal(s.model, 'x');
  assert.ok(fs.readdirSync(dir).length > 1, `a backup sits beside the file: ${fs.readdirSync(dir)}`);
  const bytes = fs.readFileSync(file);
  const listing = fs.readdirSync(dir).sort();
  assert.equal(run(file, '--print', '--allow-session-tools').stdout, '', 'a re-run previews no change');
  assert.equal(run(file, '--write', '--allow-session-tools').status, 0);
  assert.ok(fs.readFileSync(file).equals(bytes), 'a re-run leaves the bytes as they were');
  assert.deepEqual(fs.readdirSync(dir).sort(), listing, 'and makes no second backup');
});

test('--print with --allow-session-tools previews the allow change and writes nothing', (t) => {
  const { file } = fixture(t, { permissions: { deny: ['WebFetch', 'mcp__claude-in-chrome'] } });
  const bytes = fs.readFileSync(file);
  const r = run(file, '--print', '--allow-session-tools');
  assert.equal(r.status, 0, r.stderr);
  for (const rule of RULES) assert.ok(r.stdout.includes(rule), `preview names ${rule}: ${r.stdout}`);
  assert.match(r.stdout, /permissions\.allow \(after\)/);
  assert.ok(fs.readFileSync(file).equals(bytes), 'nothing written');
  const { file: absent } = fixture(t);
  assert.equal(run(absent, '--print', '--allow-session-tools').status, 0);
  assert.ok(!fs.existsSync(absent), 'a missing settings.json is not created by --print');
});

test('a session rule already in deny or ask, or a server-wide deny, is not overridden: it is left out and reported', (t) => {
  const { file } = fixture(t, {
    permissions: { deny: ['WebFetch', 'mcp__claude-in-chrome', 'mcp__e2e-proof-mcp__session_login'], ask: ['mcp__e2e-proof-mcp__session_attach'] },
  });
  const r = run(file, '--write', '--allow-session-tools');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(read(file).permissions.allow, ['mcp__e2e-proof-mcp__session_solve_challenge']);
  assert.match(r.stderr, /not allowing mcp__e2e-proof-mcp__session_login: permissions\.deny/);
  assert.match(r.stderr, /not allowing mcp__e2e-proof-mcp__session_attach: permissions\.ask/);
  const { file: wide } = fixture(t, { permissions: { deny: ['WebFetch', 'mcp__claude-in-chrome', 'mcp__e2e-proof-mcp'] } });
  const w = run(wide, '--write', '--allow-session-tools');
  assert.equal(read(wide).permissions.allow, undefined, 'nothing allowed under a server-wide deny');
  assert.equal((w.stderr.match(/not allowing/g) ?? []).length, 3);
});

test('--allow-hint names the three rules, both places they go and the flag; it is empty once all are allowed', (t) => {
  const { file } = fixture(t, {});
  const r = run(file, '--allow-hint');
  assert.equal(r.status, 0, r.stderr);
  for (const want of [...RULES, '~/.claude/settings.json', '.claude/settings.local.json', '--allow-session-tools', '-AllowSessionTools', 'E2E_PROOF_MCP_ALLOW_SESSION_TOOLS=1'])
    assert.ok(r.stdout.includes(want), `hint names ${want}: ${r.stdout}`);
  assert.ok(!fs.existsSync(file) || fs.readFileSync(file, 'utf8') === '{}\n', 'the hint writes nothing');
  const { file: done } = fixture(t, { permissions: { allow: RULES } });
  assert.equal(run(done, '--allow-hint').stdout, '');
});
