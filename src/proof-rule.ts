/**
 * proof-rule.ts — the proof rule (plan/e2e-proof-mcp.md Stage 6, box 2), on demand from the
 * command line only: `e2e-proof --prove-tests [--commit REV]`. Not part of proof_run, not run
 * at pre-commit, not in CI.
 *
 * A test added or changed in commit C must FAIL on C's parent and PASS on C; that is what shows
 * it tests the change. The rule:
 *   - the tests are the Added and Modified test-set paths of C^..C (src/change-paths.ts, with
 *     C's proof.suiteFiles); a root commit has no parent and is NOT PROVEN;
 *   - two detached worktrees under a fresh os.tmpdir() folder, OUTSIDE the project: the parent
 *     side is C^ with C's version of every changed test-set path (and C's config) laid over it,
 *     the HEAD side is C, so both sides run in the same kind of checkout;
 *   - the project's configured suite (proof.run) runs on both sides through the same proof
 *     loop as e2e-proof. There is no per-test selector (proof.run is a bare argv), so the whole
 *     suite runs and a failure is tied to a changed test by its dossier `location:` file. Only a
 *     Playwright JSON report names a file; a TAP or check() log does not, so it is NOT PROVEN
 *     with the coarse sentence;
 *   - VACUOUS-PROOF GUARD: the parent side counts only when its round had no failed step, has
 *     counts, and at least one failure names a changed test file; the HEAD side only when its
 *     round had no failed step, 0 failed and more than 0 passed. Anything else is NOT PROVEN.
 *   - the run reports are copied to <project>/.e2e-proof/runs/<id>/ and the worktrees are
 *     removed (git worktree remove --force, then prune) in a finally, on success and failure.
 *
 * LIMIT, stated in the output too: a fresh worktree holds the commit's tracked files and
 * nothing else: no node_modules, no build output, no ignored local config. Proving needs the
 * suite to be runnable from a clean detached checkout. When the project has a node_modules
 * folder it is symlinked into both worktrees as a bridge; nothing is installed or built.
 *
 * The parent side's round skips the anti-loosening gate (LoopOptions.skipLoosenGate): laying
 * C's tests over C^ differs from C^ on purpose. Nothing a caller passes can set that.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isTestSet, normalizeSuiteEntry, normalizeSuiteFiles, SUITE_CONFIG_NAME } from './change-paths.js';
import { git, MemoryStore, PROOF_DIR, ProofError, proofLoop, writeServerFile, type RunState } from './proof.js';

export const PROOF_RULE_LIMIT =
  'Limit: each side runs in a fresh detached worktree that has only the commit\'s tracked files (no node_modules, ' +
  'no build output, no ignored local config). The project\'s node_modules, if any, is linked in; nothing is installed ' +
  'or built. A suite that needs a build step first cannot be proven this way.';

export interface ProveResult {
  proven: boolean;
  lines: string[];
}

interface Side {
  state?: RunState;
  error?: string;
  report?: string;
}

const short = (id: string) => id.slice(0, 12);

/** Run the configured suite in one worktree, in this process, with the cwd there (file-roots is cwd-rooted). */
async function runSide(wt: string, skipLoosenGate: boolean, signal?: AbortSignal, progress?: (p: string) => void): Promise<Side> {
  const back = process.cwd();
  try {
    process.chdir(wt);
    const state = await proofLoop({ project: wt, store: new MemoryStore(), signal, progress, skipLoosenGate });
    let report: string | undefined;
    try {
      report = fs.readFileSync(path.join(wt, PROOF_DIR, 'runs', state.runId, 'report.md'), 'utf8');
    } catch {
      /* no report: said below */
    }
    return { state, report };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    process.chdir(back);
  }
}

function describe(name: string, side: Side): string {
  if (side.error) return `${name}: the suite could not run (${side.error})`;
  const s = side.state!;
  const r = s.rounds[s.rounds.length - 1];
  const c = r?.counts ? `${r.counts.passed} passed, ${r.counts.failed} failed of ${r.counts.total}` : 'no counts';
  return `${name}: ${s.status}, ${c}${r?.problems.length ? `; failed step: ${r.problems[0]}` : ''}`;
}

/** The changed test files a parent-side failure names (Playwright `location:` file, matched as a path suffix). */
function attributed(s: RunState, changed: string[]): string[] {
  const hit = new Set<string>();
  for (const f of Object.values(s.failures)) {
    const loc = f.header.find((h) => h.startsWith('location:'))?.replace(/^location:\s*/, '').replace(/:\d+:\d+$/, '');
    if (!loc) continue;
    for (const c of changed) if (c === loc || c.endsWith(`/${loc}`)) hit.add(c);
  }
  return [...hit];
}

export async function proveTests(project: string, rev: string, signal?: AbortSignal, progress?: (p: string) => void): Promise<ProveResult> {
  if (!rev || rev.startsWith('-') || rev.includes('\0')) throw new ProofError('--commit must name a commit.');
  let commit: string;
  try {
    commit = git(project, ['rev-parse', '--verify', '-q', '--end-of-options', `${rev}^{commit}`]).trim();
  } catch {
    throw new ProofError('--commit does not name a commit in this repository.');
  }
  const lines = [`proof rule for ${short(commit)}: a changed test must fail on the parent and pass on this commit.`];
  const notProven = (why: string): ProveResult => ({ proven: false, lines: [...lines, `NOT PROVEN: ${why}`, PROOF_RULE_LIMIT] });

  const parents = git(project, ['rev-list', '--parents', '-n', '1', commit]).trim().split(/\s+/).slice(1);
  if (!parents.length) return notProven('this is a root commit; there is no parent for a test to fail on.');
  const parent = parents[0];

  let suiteFiles: string[] | undefined;
  let configAtC = false;
  let unread = false;
  try {
    const raw = git(project, ['cat-file', 'blob', `${commit}:${SUITE_CONFIG_NAME}`]);
    configAtC = true;
    const listed = (JSON.parse(raw) as { proof?: { suiteFiles?: unknown } })?.proof?.suiteFiles;
    suiteFiles = normalizeSuiteFiles(listed);
    unread = Array.isArray(listed) && listed.some((p) => typeof p === 'string' && !!p && normalizeSuiteEntry(p) === null);
  } catch {
    /* no config, or not JSON: DEFAULT_SUITE; the loop itself refuses a missing config */
  }
  // An entry that cannot be read leaves the test set unknown: never a step toward PROVEN.
  if (unread) return notProven('proof.suiteFiles has an entry that is neither a path nor a :(glob) pattern; the test set is unknown.');
  const parts = git(project, ['-c', 'core.quotepath=off', 'diff', '--name-status', '-z', '-M', '--no-ext-diff', '--no-textconv', parent, commit, '--']).split('\0');
  const changed: string[] = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const st = parts[i++][0];
    if (st === 'R' || st === 'C') {
      i += 2;
      continue;
    }
    const p = parts[i++];
    if ((st === 'A' || st === 'M') && p !== SUITE_CONFIG_NAME && isTestSet(p, suiteFiles)) changed.push(p);
  }
  if (!changed.length) return notProven('this commit adds or changes no test file.');
  lines.push(`changed tests: ${changed.join(', ')}`);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-proof-rule-')));
  const wtParent = path.join(tmp, 'parent');
  const wtHead = path.join(tmp, 'head');
  const made: string[] = [];
  let parentSide: Side = {};
  let headSide: Side = {};
  try {
    git(project, ['worktree', 'add', '--detach', '-q', wtParent, parent]);
    made.push(wtParent);
    git(project, ['worktree', 'add', '--detach', '-q', wtHead, commit]);
    made.push(wtHead);
    git(wtParent, ['checkout', commit, '--', ...changed, ...(configAtC ? [SUITE_CONFIG_NAME] : [])]);
    const modules = path.join(project, 'node_modules');
    if (fs.existsSync(modules) && fs.statSync(modules).isDirectory()) {
      for (const wt of made) if (!fs.existsSync(path.join(wt, 'node_modules'))) fs.symlinkSync(modules, path.join(wt, 'node_modules'), 'dir');
    }
    progress?.('the parent side (the parent commit with the changed tests over it)');
    parentSide = await runSide(wtParent, true, signal, progress);
    progress?.('the HEAD side');
    headSide = await runSide(wtHead, false, signal, progress);
  } finally {
    for (const wt of made) {
      try {
        git(project, ['worktree', 'remove', '--force', wt]);
      } catch {
        /* prune and the rm below finish the job */
      }
    }
    try {
      git(project, ['worktree', 'prune']);
    } catch {
      /* nothing to prune */
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const keep = `run-${randomBytes(8).toString('hex')}`;
  for (const [name, side] of [['parent', parentSide], ['head', headSide]] as const) {
    if (!side.report) continue;
    try {
      writeServerFile(project, [PROOF_DIR, 'runs', keep], `${name}-report.md`, side.report);
    } catch (err) {
      lines.push(`the ${name} report could not be kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (parentSide.report || headSide.report) lines.push(`run reports: ${path.join(project, PROOF_DIR, 'runs', keep)}/`);
  lines.push(describe(`parent ${short(parent)} + changed tests`, parentSide), describe(`HEAD ${short(commit)}`, headSide));

  const pr = parentSide.state?.rounds[parentSide.state.rounds.length - 1];
  const hr = headSide.state?.rounds[headSide.state.rounds.length - 1];
  if (!hr || hr.problems.length || !hr.counts || hr.counts.failed !== 0 || hr.counts.passed <= 0)
    return notProven('the suite does not pass cleanly on this commit.');
  if (!pr || pr.problems.length || !pr.counts) return notProven('the parent side had a failed step or no result, so its failure proves nothing.');
  if (pr.counts.failed <= 0) return notProven('the changed tests pass on the parent too, so they do not test this change.');
  const tied = attributed(parentSide.state!, changed);
  if (!tied.length)
    return notProven(
      'the suite failed on the parent and is clean on this commit, but no parent failure names a changed test file ' +
        '(only a Playwright JSON report names one; a TAP or check() log does not), so the failure cannot be tied to the changed tests.',
    );
  return { proven: true, lines: [...lines, `PROVEN: ${tied.join(', ')} fail on the parent and pass on this commit.`, PROOF_RULE_LIMIT] };
}
