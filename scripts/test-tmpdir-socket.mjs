// The browser tests' TMPDIR must leave room for Chrome's singleton socket (scripts/fixtures/socket-path.mjs).
// With PLAYWRIGHT_MCP_TEST_BROWSER=1 a TMPDIR too long for it fails HERE, by name and with the cause, as
// soon as the gate starts; before this, every Chrome launch aborted with a FATAL deep in another file's
// failure text, and the run then stalled. Every browser test file also imports fixtures/browser-tmpdir-guard.mjs
// first, so it fails at once instead of launching (the release gate also bounds each test: package.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { socketPathProblem, SUN_PATH_MAX } from './fixtures/socket-path.mjs';

const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const POSIX = process.platform !== 'win32' || 'no unix socket for the singleton on Windows';

test('socketPathProblem: a short TMPDIR is fine; one that pushes the socket past the limit is named with the fix', { skip: POSIX === true ? false : POSIX }, () => {
  assert.equal(socketPathProblem('/tmp'), null);
  const long = `/tmp/${'x'.repeat(SUN_PATH_MAX)}`;
  const why = socketPathProblem(long);
  assert.match(why ?? '', /TMPDIR is too long for Chrome/);
  assert.match(why ?? '', /Socket path too long/);
  assert.ok(why?.includes(long), 'the offending path is shown');
  // The 106-byte TMPDIR measured to abort Chrome on 2026-11-30.
  assert.notEqual(socketPathProblem(`/tmp/gfr.1buecx/${'x'.repeat(90)}`), null);
});

test('this run\'s TMPDIR leaves room for Chrome\'s singleton socket', { skip: !BROWSER_TESTS && 'set PLAYWRIGHT_MCP_TEST_BROWSER=1' }, () => {
  assert.equal(socketPathProblem(), null, socketPathProblem() ?? '');
});

test('the release gate bounds every test, so a hung test is a named failure, and never force-exits a file', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(fileURLToPath(new URL('..', import.meta.url)), 'package.json'), 'utf8'));
  const run = pkg.scripts.test;
  const m = /--test-timeout=(\d+)/.exec(run);
  assert.ok(m && Number(m[1]) > 0, `npm test sets a per-test timeout: ${run}`);
  // Sized from the slowest legitimate unit measured with the browser on (34.5 s, web_fetch PDFs and slow pages).
  assert.ok(Number(m[1]) >= 120_000, 'room for the slowest browser test under load');
  // --test-force-exit MEASURED to end a file early with rc 0 and its later tests never reported (test-exfil.mjs:
  // 19 of 64 in one of four runs, 2026-11-30, Node v26.12.0), so a gate with it can pass on tests that never ran.
  assert.doesNotMatch(run, /--test-force-exit/);
});
