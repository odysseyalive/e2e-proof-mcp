/**
 * change-paths.ts — which of a project's paths are its TEST SET and which are its PRODUCT
 * SOURCE (plan/e2e-proof-mcp.md Stage 6). A leaf module: node built-ins only, so src/proof.ts
 * and src/tools/suite.ts both import it with no cycle (proof.ts imports suite.ts; suite.ts must
 * never import proof.ts).
 *
 * Test set: proof.suiteFiles as prefixes (a path equal to one, or under it), or DEFAULT_SUITE
 * when the key is absent, plus FIXED inclusions: e2e-suite.config.json, e2e-features.json,
 * playwright.config.*, .claude/skills/test-suite/** and .agents/skills/test-suite/**. Product
 * source: every other tracked path. The scaffolded gate (templates/suite/.claude/skills/test-suite/lib/gate.mjs)
 * carries the same rule for runs with no package installed; scripts/test-stale-literal.mjs
 * checks the two agree.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { runEnv } from './run-env.js';

export const SUITE_CONFIG_NAME = 'e2e-suite.config.json';

/** Paths a test suite lives in, when the config names none. */
export const DEFAULT_SUITE = /(^|\/)(tests?|e2e|specs?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

const FIXED_TEST_SET = [/^e2e-suite\.config\.json$/, /^e2e-features\.json$/, /^playwright\.config\.[^/]+$/, /^\.claude\/skills\/test-suite\//, /^\.agents\/skills\/test-suite\//];

const CONFIG_MAX_BYTES = 256 * 1024;

/** proof.suiteFiles as normalized prefixes, or undefined when it is absent or not a list. */
export function normalizeSuiteFiles(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .filter((p): p is string => typeof p === 'string' && !!p)
    .map((p) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, ''));
}

/** Whether a project-relative path (forward slashes) is in the test set. */
export function isTestSet(p: string, suiteFiles: string[] | undefined): boolean {
  if (FIXED_TEST_SET.some((r) => r.test(p))) return true;
  return suiteFiles ? suiteFiles.some((s) => p === s || p.startsWith(`${s}/`)) : DEFAULT_SUITE.test(p);
}

/**
 * proof.suiteFiles from the project's config, read leniently: a missing, oversized, symlinked
 * or unparsable config, or no list there, gives undefined (DEFAULT_SUITE). It never throws and
 * never needs the rest of the proof config (loadConfig refuses an empty proof.run).
 */
export function readSuiteFilesLenient(project: string): string[] | undefined {
  try {
    const file = path.join(project, SUITE_CONFIG_NAME);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > CONFIG_MAX_BYTES) return undefined;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { proof?: { suiteFiles?: unknown } } | null;
    return normalizeSuiteFiles(cfg?.proof?.suiteFiles);
  } catch {
    return undefined;
  }
}

/** The longest literal searched for; a longer one is cut to this. */
export const LITERAL_MAX = 200;
const LITERAL_MIN = 3;

/**
 * Whether `literal` appears in the product source of the git work tree at `cwd` (tracked
 * files under cwd, minus the test set): true, false, or undefined when it cannot be told (not
 * a repository, git failed or ran past `timeoutMs`, the literal is too short). The literal is
 * UNTRUSTED suite output:
 * it goes to git as one argv item after `-e`, so it is always a fixed-string pattern, never an
 * option, and no shell sees it. Cut at its first newline (with -F a newline would make several
 * patterns) and to LITERAL_MAX.
 */
export function productHasLiteral(cwd: string, literal: string, suiteFiles: string[] | undefined, timeoutMs = 10_000): boolean | undefined {
  const lit = literal.split(/\r?\n/)[0].slice(0, LITERAL_MAX);
  if (lit.length < LITERAL_MIN || lit.includes('\0')) return undefined;
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', 'grep', '-l', '-z', '-F', '-I', '--no-color', '-e', lit, '--'], {
    cwd,
    encoding: 'utf8',
    env: runEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat' }),
    timeout: Math.max(1, Math.min(10_000, timeoutMs)),
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) return undefined;
  if (r.status === 1) return false;
  if (r.status !== 0) return undefined;
  return r.stdout.split('\0').some((p) => p && !isTestSet(p, suiteFiles));
}
