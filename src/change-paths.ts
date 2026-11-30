/**
 * change-paths.ts — which of a project's paths are its TEST SET and which are its PRODUCT
 * SOURCE (plan/e2e-proof-mcp.md Stage 6). A leaf module: node built-ins only, so src/proof.ts
 * and src/tools/suite.ts both import it with no cycle (proof.ts imports suite.ts; suite.ts must
 * never import proof.ts).
 *
 * Test set: proof.suiteFiles, or DEFAULT_SUITE when the key is absent, plus FIXED inclusions:
 * e2e-suite.config.json, e2e-features.json, playwright.config.*, .claude/skills/test-suite/**
 * and .agents/skills/test-suite/**. Product source: every other tracked path. A suiteFiles
 * entry is a plain path (the path itself and everything under it) or a git glob pathspec,
 * `:(glob)<pattern>` (`*` and `?` within a folder, `**` across folders, as git reads it); any
 * other pathspec magic, a glob with `[`, a backslash, `.`/`..` or an empty segment, or a plain
 * entry holding `*`, `?` or `[` (write it as `:(glob)<pattern>`), matches nothing
 * (normalizeSuiteEntry). The scaffolded gate
 * (templates/suite/.claude/skills/test-suite/lib/gate.mjs) carries the same rule for runs with
 * no package installed; scripts/test-stale-literal.mjs checks the two agree.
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

const GLOB = ':(glob)';

/**
 * One proof.suiteFiles entry, normalized: a plain path (slashes forward, `.`/`..` folded, no
 * trailing slash) or `:(glob)<pattern>` kept as written. null when it cannot be read the way git
 * reads it: any other pathspec magic (`:(exclude)`, `:!`, `:^`, `:/`, `:(icase)`, a combination),
 * a plain path that folds to one starting with `:` or holds `*`, `?` or `[` (git reads those as a
 * glob, this rule as a literal path), or a glob pattern that is empty, absolute,
 * holds a backslash, `[` or a control character, or has an empty, `.` or `..` segment.
 * The same rule as gate.mjs suiteEntry.
 */
export function normalizeSuiteEntry(raw: string): string | null {
  if (raw.startsWith(':')) {
    const g = raw.slice(GLOB.length);
    const ok = raw.startsWith(GLOB) && !!g && !/[\\[\u0000-\u001f\u007f]/.test(g) && g.split('/').every((s) => s && s !== '.' && s !== '..');
    return ok ? raw : null;
  }
  const p = path.posix.normalize(raw.replace(/\\/g, '/')).replace(/\/+$/, '');
  return p.startsWith(':') || /[*?[]/.test(p) ? null : p;
}

/** proof.suiteFiles normalized (an entry normalizeSuiteEntry cannot read is left out), or undefined when it is absent or not a list. */
export function normalizeSuiteFiles(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v
    .filter((p): p is string => typeof p === 'string' && !!p)
    .map(normalizeSuiteEntry)
    .filter((p): p is string => p !== null);
}

/** One path segment against one pattern segment: `*` any run, `?` one byte, the rest literal. */
function segmentMatch(pat: string, s: string): boolean {
  let p = 0;
  let i = 0;
  let star = -1;
  let mark = 0;
  while (i < s.length) {
    if (pat[p] === '*') {
      star = p++;
      mark = i;
    } else if (p < pat.length && (pat[p] === '?' || pat[p] === s[i])) {
      p++;
      i++;
    } else if (star >= 0) {
      p = star + 1;
      i = ++mark;
    } else return false;
  }
  while (pat[p] === '*') p++;
  return p === pat.length;
}

/**
 * git's `:(glob)` pathspec (wildmatch with WM_PATHNAME, the pattern as normalizeSuiteEntry admits
 * it): the path equals the pattern or is under it, or it matches segment by segment, where `*` and
 * `?` stay inside a segment and a segment of only `*`s (`**`) is zero or more folders (one or more
 * at the end). Bytes, as git compares them. No regex: two pointers, no backtracking blow-up.
 * The same code as gate.mjs globMatch.
 */
export function globMatch(pattern: string, p: string): boolean {
  if (p === pattern || p.startsWith(`${pattern}/`)) return true;
  const bytes = (s: string): string[] => Buffer.from(s, 'utf8').toString('latin1').split('/');
  const pat = bytes(pattern).map((s) => (/^\*{2,}$/.test(s) ? '**' : s));
  if (pat[pat.length - 1] === '**') pat.splice(-1, 1, '*', '**');
  const segs = bytes(p);
  let k = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < segs.length) {
    if (pat[k] === '**') {
      star = k++;
      mark = j;
    } else if (k < pat.length && segmentMatch(pat[k], segs[j])) {
      k++;
      j++;
    } else if (star >= 0) {
      k = star + 1;
      j = ++mark;
    } else return false;
  }
  while (pat[k] === '**') k++;
  return k === pat.length;
}

/** Whether a path is named by a normalized suiteFiles list: equal to or under a plain entry, or matching a glob. */
export function inSuiteFiles(p: string, suiteFiles: string[]): boolean {
  return suiteFiles.some((s) => (s.startsWith(GLOB) ? globMatch(s.slice(GLOB.length), p) : p === s || p.startsWith(`${s}/`)));
}

/** Whether a project-relative path (forward slashes) is in the test set. */
export function isTestSet(p: string, suiteFiles: string[] | undefined): boolean {
  if (FIXED_TEST_SET.some((r) => r.test(p))) return true;
  return suiteFiles ? inSuiteFiles(p, suiteFiles) : DEFAULT_SUITE.test(p);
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
