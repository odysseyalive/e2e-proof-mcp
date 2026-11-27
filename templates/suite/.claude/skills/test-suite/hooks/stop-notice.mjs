#!/usr/bin/env node
/**
 * stop-notice.mjs — a Stop hook for Claude Code or Codex. When the working tree touches a
 * user-visible surface (changes.surfaces in e2e-suite.config.json) and no test file changed,
 * it prints ONE line, {"systemMessage": "..."}: a notice to the user in both tools, which
 * neither blocks nor continues the turn. Otherwise, and on any error, it prints nothing.
 * It always exits 0. It reads file NAMES only (git status, through lib/gate.mjs coverage
 * --worktree); it runs no test and stages nothing. Wiring: stop-notice.json.sample.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'gate.mjs');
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
    const f = r.stdout
      .split('\n')
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .find((x) => x && x.kind === 'coverage' && !x.waived);
    if (f) {
      const systemMessage =
        `Test notice: ${String(f.path).slice(0, 200)} is a user-visible surface and it changed with no test file changed. ` +
        'Add or update a test before you commit; the commit-msg check will ask for one (or a "No-Test-Needed: <why>" trailer).';
      process.stdout.write(`${JSON.stringify({ systemMessage })}\n`);
    }
  }
} catch {
  /* a notice, never a failure */
}
process.exit(0);
