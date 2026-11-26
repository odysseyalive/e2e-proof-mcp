#!/usr/bin/env node
// Regression cover for the playwright-mcp → e2e-proof-mcp rename (plan/e2e-proof-mcp.md,
// Stage 1). Three promises the rename makes, each of which a later edit could
// silently break:
//
//   1. Env: E2E_PROOF_MCP_<NAME> wins whenever it is set (even to ''), and the old
//      PLAYWRIGHT_MCP_<NAME> is still honoured when the new one is unset (src/env.ts).
//   2. State: a login saved under playwright-mcp's dir is still found after the new
//      dir exists (the server creates it on its first write), the exfil inventory
//      guards both, and nothing under the old dir is moved, rewritten or deleted
//      (src/state-path.ts, src/secrets.ts).
//   3. Slot: the machine-wide e2e queue stays on the OLD playwright-mcp directory,
//      and only the old override name moves it, so both packages share one queue
//      (src/e2e-slot.ts slotDir).
//
// Pure: temp dirs only, no browser, no network. Run: node --test scripts/test-rename-fallback.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { env, envBoth } from '../dist/env.js';
import { sessionFilePath, sessionWritePath, sessionsDir, secretInventory } from '../dist/secrets.js';
import { slotDir } from '../dist/e2e-slot.js';

/** Run `fn` with these env vars set (undefined = deleted), restored however it exits. */
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('rename env fallback: the new E2E_PROOF_MCP_ name wins when set (even empty), the old PLAYWRIGHT_MCP_ name is honoured when it is unset', () => {
  const from = { E2E_PROOF_MCP_FETCH_LIMIT: '7', PLAYWRIGHT_MCP_FETCH_LIMIT: '99' };
  assert.equal(env('FETCH_LIMIT', from), '7', 'both set: the new name wins');
  assert.equal(env('FETCH_LIMIT', { PLAYWRIGHT_MCP_FETCH_LIMIT: '99' }), '99', 'only the old name set: it is honoured');
  assert.equal(env('FETCH_LIMIT', {}), undefined, 'neither set: undefined, so a call site default applies');

  // A boolean hatch set to '' under the new name must NOT fall through to an old '1'.
  const flag = { E2E_PROOF_MCP_DISABLE_EXFIL_GUARD: '', PLAYWRIGHT_MCP_DISABLE_EXFIL_GUARD: '1' };
  assert.equal(env('DISABLE_EXFIL_GUARD', flag), '', 'set-but-empty new name wins');
  assert.equal(env('DISABLE_EXFIL_GUARD', flag) === '1', false, 'so the guard stays ON');

  // Defaults to process.env, read per call.
  withEnv({ E2E_PROOF_MCP_ALLOW_NOAUTH: undefined, PLAYWRIGHT_MCP_ALLOW_NOAUTH: '1' }, () => {
    assert.equal(env('ALLOW_NOAUTH'), '1', 'old name honoured from process.env');
  });
  withEnv({ E2E_PROOF_MCP_ALLOW_NOAUTH: '0', PLAYWRIGHT_MCP_ALLOW_NOAUTH: '1' }, () => {
    assert.equal(env('ALLOW_NOAUTH'), '0', 'new name wins from process.env');
  });

  // What a slot holder sets on its command carries both names, for playwright-mcp-scaffolded suites.
  assert.deepEqual(envBoth('E2E_SLOT_HELD', 't-1'), { E2E_PROOF_MCP_E2E_SLOT_HELD: 't-1', PLAYWRIGHT_MCP_E2E_SLOT_HELD: 't-1' });
});

test('rename state-path fallback: a session in the old playwright-mcp dir is found while the new dir exists but lacks it, both are guarded, the old dir is untouched', () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rename-'));
  try {
    withEnv({ XDG_CONFIG_HOME: cfg, APPDATA: cfg, E2E_PROOF_MCP_SESSIONS: undefined, PLAYWRIGHT_MCP_SESSIONS: undefined }, () => {
      const oldDir = path.join(cfg, 'playwright-mcp', 'sessions');
      const newDir = path.join(cfg, 'e2e-proof-mcp', 'sessions');
      fs.mkdirSync(oldDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(newDir, { recursive: true, mode: 0o700 }); // exists, and empty: the second-run case
      const oldFile = path.join(oldDir, 'legacy.json');
      const oldBytes = JSON.stringify({ cookies: [{ name: 'sid', value: 'old-secret-4f1c9a', domain: 'example.com' }], origins: [] });
      fs.writeFileSync(oldFile, oldBytes, { mode: 0o600 });
      const past = new Date(Date.now() - 3_600_000);
      fs.utimesSync(oldFile, past, past);
      const before = { mtime: fs.statSync(oldFile).mtimeMs, dirMtime: fs.statSync(oldDir).mtimeMs, names: fs.readdirSync(oldDir) };

      assert.equal(sessionsDir(), newDir, 'captures are written under the new name');
      assert.equal(sessionFilePath('legacy'), oldFile, 'the old login is STILL found though the new dir exists');
      assert.equal(sessionWritePath('legacy'), path.join(newDir, 'legacy.json'), 'a re-capture goes to the new dir, never over the old file');
      assert.equal(sessionFilePath('absent'), path.join(newDir, 'absent.json'), 'a name in neither dir resolves to the new dir');

      // A session only in the new dir, then the inventory lists both.
      fs.writeFileSync(path.join(newDir, 'fresh.json'), JSON.stringify({ cookies: [{ name: 'sid', value: 'new-secret-8d2e7b' }] }), { mode: 0o600 });
      assert.equal(sessionFilePath('fresh'), path.join(newDir, 'fresh.json'));
      const inv = secretInventory();
      const values = Object.values(inv);
      assert.ok(values.includes('old-secret-4f1c9a'), 'the old dir session is guarded by the exfil inventory');
      assert.ok(values.includes('new-secret-8d2e7b'), 'the new dir session is guarded by the exfil inventory');
      assert.equal(inv['session(playwright-mcp):legacy/sid'], 'old-secret-4f1c9a');
      assert.equal(inv['session:fresh/sid'], 'new-secret-8d2e7b');

      // Nothing under the old dir moved, changed or went away.
      assert.equal(fs.readFileSync(oldFile, 'utf8'), oldBytes, 'old file bytes unchanged');
      assert.equal(fs.statSync(oldFile).mtimeMs, before.mtime, 'old file mtime unchanged');
      assert.equal(fs.statSync(oldDir).mtimeMs, before.dirMtime, 'old dir mtime unchanged (nothing added or removed)');
      assert.deepEqual(fs.readdirSync(oldDir), before.names, 'old dir listing unchanged');
    });
  } finally {
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test('rename slot pin: slotDir() stays on the old playwright-mcp directory, and only the old override name moves it', { skip: process.platform === 'win32' && 'the POSIX state-dir branch' }, () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-rename-state-'));
  try {
    const pinned = path.join(state, 'playwright-mcp', 'e2e-slot');
    withEnv({ XDG_STATE_HOME: state, PLAYWRIGHT_MCP_E2E_SLOT_DIR: undefined, E2E_PROOF_MCP_E2E_SLOT_DIR: undefined }, () => {
      assert.equal(slotDir(), pinned, 'default: the one machine-wide queue under playwright-mcp');
      fs.mkdirSync(path.join(state, 'e2e-proof-mcp', 'e2e-slot'), { recursive: true });
      assert.equal(slotDir(), pinned, 'a new-named dir on disk does not pull the queue over');
    });
    withEnv({ XDG_STATE_HOME: state, PLAYWRIGHT_MCP_E2E_SLOT_DIR: undefined, E2E_PROOF_MCP_E2E_SLOT_DIR: path.join(state, 'split') }, () => {
      assert.equal(slotDir(), pinned, 'the new override name is ignored, so it can never split the queue');
    });
    withEnv({ XDG_STATE_HOME: state, PLAYWRIGHT_MCP_E2E_SLOT_DIR: path.join(state, 'shared'), E2E_PROOF_MCP_E2E_SLOT_DIR: undefined }, () => {
      assert.equal(slotDir(), path.join(state, 'shared'), 'the old override, which both packages read, still moves it');
    });
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});
