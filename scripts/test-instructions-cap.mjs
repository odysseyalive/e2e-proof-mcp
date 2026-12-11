// T1 guard — the server's instructions stay inside Claude Code's 4096-character
// cut, with room for the next one-off tool. The generated `Tools (N):` line is the
// only part that grows with the registry; toolCountLine (src/index.ts) folds
// every single-tool prefix into one "other (n)" count, so a new one-off tool must
// not lengthen the instructions past the cap. scripts/smoke.mjs checks the cap on
// the live text; this checks the headroom.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CAP = 4096;

// The server's start-up cleanup (Issue i3) deletes stale browser_* profiles and
// clears web_fetch caches; the stdio transport passes on only HOME, PATH and a few
// others, so the server gets a cache and a browser_* root of this file's own.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-cap-'));
const SERVER_ENV = {
  ...getDefaultEnvironment(),
  XDG_CACHE_HOME: path.join(TMP, 'cache'),
  PWMCP_PROFILES_DIR_FOR_TEST: path.join(TMP, 'msp'),
};
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('instructions fit the cap now, and still fit with one more single-tool prefix', async () => {
  const { toolCountLine } = await import(pathToFileURL(path.join(REPO, 'dist', 'index.js')).href);
  const client = new Client({ name: 'cap-test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(REPO, 'dist', 'index.js')], env: SERVER_ENV, stderr: 'ignore' }));
  try {
    const text = client.getInstructions() ?? '';
    const names = (await client.listTools()).tools.map((t) => t.name);
    const line = toolCountLine(names);
    assert.ok(text.includes(line), 'the live instructions carry the generated count line');
    assert.match(line, new RegExp(`^Tools \\(${names.length}\\): `), 'the count is exact');
    assert.ok(names.includes('playwright_mcp_migrate'), 'measured with playwright_mcp_migrate registered');
    assert.ok(names.includes('wall_report') && names.includes('wall_rules'), 'measured with the wall tools registered (O6)');
    assert.ok(text.length <= CAP, `instructions are ${text.length} chars`);
    // i7: the instructions point at the rubric generically, so a third verdict (UPSTREAM-DRIFT)
    // leaves no stale two-verdict list behind and costs the cap nothing.
    assert.match(text, /suite_audit returns per-failure dossiers plus the adjudication rubric\./);
    assert.ok(!/TEST-DEFECT vs PRODUCT-BUG/.test(text), 'no stale two-verdict enumeration');
    const grown = text.replace(line, toolCountLine([...names, 'zzzz_next_tool']));
    assert.ok(grown.length <= CAP, `one more single-tool prefix: ${grown.length} chars`);
    assert.match(toolCountLine([...names, 'zzzz_next_tool']), new RegExp(`^Tools \\(${names.length + 1}\\): `));
  } finally {
    await client.close();
  }
});

test('toolCountLine: multi-tool prefixes by count, single ones folded, N exact', async () => {
  const { toolCountLine } = await import(pathToFileURL(path.join(REPO, 'dist', 'index.js')).href);
  assert.equal(toolCountLine(['a_x', 'a_y', 'b_z', 'c_w']), 'Tools (4): a_* (2), other (2)');
  assert.equal(toolCountLine(['a_x', 'a_y']), 'Tools (2): a_* (2)');
});
