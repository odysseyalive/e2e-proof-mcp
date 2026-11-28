#!/usr/bin/env node
// Issue i3 guard — every script that starts the real server (dist/index.js) gives it
// a cache and a browser_* profile root of its own.
//
// Why: the server's start-up cleanup (src/browser.ts cleanStaleProfiles) deletes
// browser_* profiles unused for 14 days and clears web_fetch's caches. The MCP
// stdio transport passes on only HOME, PATH and a few others, so a test that sets
// XDG_CACHE_HOME or PWMCP_PROFILES_DIR_FOR_TEST in its OWN environment has not set
// them for the server it spawns. Run under a real HOME (anyone's `npm run gate`),
// such a server cleaned the machine's real profiles. engineering-security found
// test-instructions-cap.mjs doing exactly that after smoke.mjs had been fixed, so
// this checks the class, not one file.
//
// The rule, per file: a script with a launch site (a spawn, exec, fork or stdio
// transport whose arguments name this repo's dist/index.js, within a few lines)
// must name BOTH XDG_CACHE_HOME and PWMCP_PROFILES_DIR_FOR_TEST. A fixture path
// such as '/opt/x/dist/index.js' in a config under test is not a launch. Static,
// so it reads files and runs nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER = /\b(spawn|spawnSync|execFile|execFileSync|fork|StdioClientTransport)\b/;
/** This repo's entry: a relative 'dist/index.js', or a path.join(…, 'dist', 'index.js'). Never an absolute fixture path. */
const ENTRY = /['"`]dist\/index\.js['"`]|['"`]dist['"`]\s*,\s*['"`]index\.js['"`]/;
const WINDOW = 4;
const NEEDS = ['XDG_CACHE_HOME', 'PWMCP_PROFILES_DIR_FOR_TEST'];

/** The 1-based lines where `text` starts the real server. */
export function launchSites(text) {
  const lines = text.split('\n');
  const sites = [];
  lines.forEach((line, i) => {
    if (!LAUNCHER.test(line)) return;
    if (lines.slice(i, i + WINDOW + 1).some((l) => ENTRY.test(l))) sites.push(i + 1);
  });
  return sites;
}

const files = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.mjs')).sort();

test('the detector sees a launch and ignores a fixture path', () => {
  assert.deepEqual(launchSites("spawn(process.execPath, [path.join(ROOT, 'dist/index.js')], {"), [1]);
  assert.deepEqual(launchSites("new StdioClientTransport({\n  command: process.execPath,\n  args: ['dist/index.js'],"), [1]);
  assert.deepEqual(launchSites("new StdioClientTransport({ args: [path.join(REPO, 'dist', 'index.js')] })"), [1]);
  assert.deepEqual(launchSites("spawnSync(process.execPath, [merge, '/opt/pw/dist/index.js', '--write'])"), []);
  assert.deepEqual(launchSites("const { x } = await import('../dist/index.js');"), []);
});

test('every script that starts dist/index.js isolates the cache and the browser_* root', () => {
  const launching = files.filter((f) => launchSites(fs.readFileSync(path.join(SCRIPTS, f), 'utf8')).length);
  // Not vacuous: the known launchers are found.
  for (const known of ['smoke.mjs', 'test-instructions-cap.mjs', 'test-browser-ownership.mjs'])
    assert.ok(launching.includes(known), `${known} is seen as a launcher (found: ${launching.join(', ')})`);
  const missing = [];
  for (const f of launching) {
    const text = fs.readFileSync(path.join(SCRIPTS, f), 'utf8');
    for (const v of NEEDS) if (!text.includes(v)) missing.push(`${f} (line ${launchSites(text).join(', ')}): no ${v}`);
  }
  assert.deepEqual(missing, [], 'a spawned server would clean the real cache');
});
