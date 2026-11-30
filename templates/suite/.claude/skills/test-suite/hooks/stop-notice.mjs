#!/usr/bin/env node
/**
 * stop-notice.mjs — a Stop hook for Claude Code or Codex. When the working tree touches a
 * user-visible surface (changes.surfaces in e2e-suite.config.json) and no test file changed,
 * it prints ONE line, {"systemMessage": "..."}: a notice to the user in both tools, which
 * neither blocks nor continues the turn. Otherwise, and on any error, it prints nothing.
 * It always exits 0. It reads file NAMES only (git status, through lib/gate.mjs coverage
 * --worktree); it runs no test and stages nothing. Wiring: stop-notice.json.sample.
 * With the config's optional `features` key set, gate.mjs reports per area of e2e-features.json,
 * and the notice names the tests to run and the tests to review instead.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'gate.mjs');

/**
 * Text from the repository (an area id, a path, a test file, a grep) as quoted data: control,
 * line-separator and bidi characters become spaces and < > are escaped (src/exfil.ts plainText's
 * rule), then it is cut to `n` and JSON-quoted, so a name can neither end the sentence around it
 * nor pass for markup or an instruction.
 */
function quoted(v, n) {
  const plain = String(v)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return JSON.stringify(plain.slice(0, n));
}

/** A list of tests as `"file" (grep "...")`, at most 8 named, each cut to 200 characters. */
function testList(tests) {
  const names = [...new Set((Array.isArray(tests) ? tests : []).map((t) => `${quoted(t?.file, 200)}${t?.grep ? ` (grep ${quoted(t.grep, 80)})` : ''}`))];
  if (!names.length) return 'none listed';
  return names.length > 8 ? `${names.slice(0, 8).join(', ')} and ${names.length - 8} more` : names.join(', ');
}

/** The notice for per-area findings (gate.mjs coverage with `features` set); `surface` is a finding outside every area. */
function areaNotice(areas, surface) {
  const ids = areas.map((a) => quoted(a.area, 80));
  const one = ids.length === 1;
  return (
    `Test notice: ${one ? 'area' : 'areas'} ${ids.slice(0, 8).join(', ')} changed (${quoted(areas[0].path, 200)}) with none of ${one ? 'its' : 'their'} tests changed. ` +
    `Tests to run: ${testList(areas[0].run)}. ` +
    `Tests to review, as they may now be out of date: ${testList(areas.flatMap((a) => (Array.isArray(a.review) ? a.review : [])))}. ` +
    (surface ? `${quoted(surface.path, 200)} is a user-visible surface no area lists, and no test file changed. ` : '') +
    'Update or add a test before you commit; the commit-msg check will ask for one (or a "No-Test-Needed: <why>" trailer).'
  );
}

try {
  let cwd;
  try {
    cwd = JSON.parse(fs.readFileSync(0, 'utf8')).cwd;
  } catch {
    /* no hook input: the current folder */
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) cwd = process.cwd();
  const r = spawnSync(process.execPath, [GATE, 'coverage', '--worktree'], { cwd, encoding: 'utf8', timeout: 4000, maxBuffer: 1 << 20, windowsHide: true });
  if (r.status === 1) {
    const all = r.stdout
      .split('\n')
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((x) => x && x.kind === 'coverage' && !x.waived);
    const areas = all.filter((x) => typeof x.area === 'string');
    const f = all.find((x) => typeof x.area !== 'string');
    let systemMessage;
    if (areas.length) systemMessage = areaNotice(areas, f);
    else if (f) {
      systemMessage =
        `Test notice: ${quoted(f.path, 200)} is a user-visible surface and it changed with no test file changed. ` +
        'Add or update a test before you commit; the commit-msg check will ask for one (or a "No-Test-Needed: <why>" trailer).';
    }
    if (systemMessage) process.stdout.write(`${JSON.stringify({ systemMessage })}\n`);
  }
} catch {
  /* a notice, never a failure */
}
process.exit(0);
