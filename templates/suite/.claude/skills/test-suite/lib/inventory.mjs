#!/usr/bin/env node
/**
 * inventory.mjs — the feature inventory: features by area, the tests that cover them, and the
 * tests to run and to review after a change (e2e-proof-mcp, plan feature-inventory-2026-11-29).
 * Node built-ins only, beside gate.mjs, whose git helpers it imports rather than copies.
 *
 *   node inventory.mjs propose [--json]                 a draft inventory; writes nothing
 *   node inventory.mjs select BASE HEAD [--json]        the tests a change between two trees selects
 *   node inventory.mjs select --worktree [--json]       the same, HEAD against the working tree
 *   node inventory.mjs check                            the inventory against the files on disk
 *   node inventory.mjs foreign                          only check's no-live-check findings
 *
 * Runs at the git repository's top level, whatever the cwd. The inventory is e2e-features.json
 * there, read from disk in both select modes. Exit 0 = clean, 1 = findings, 2 = usage, parse or
 * git error. It maps a project's EXISTING tests where they are, in whatever runner they use.
 *
 * propose: lists each detected runner's test files with their titles (runner config files:
 *   playwright/cypress/jest/vitest.config.*, pytest.ini, conftest.py, pyproject.toml with
 *   [tool.pytest]; a runner claims matching files under its config's folder, Playwright under
 *   testDir when its config names one), the top-level source folders, and a draft with one area
 *   per source folder. A test it cannot place (claimed by two runners, or matched only by
 *   DEFAULT_SUITE) goes in unmapped.tests with runner "unknown". Exits 0.
 * select: a changed path (renames count both sides) matching an area's `sources` pathspecs puts
 *   every test of that area's `working` features in the run set. When none of those test files
 *   changed too, they also go in the review set. A changed path matching no area, and not a
 *   listed test or the inventory itself, is unmapped. Exit 1 when review or unmapped is non-empty.
 * check: one JSON object per line, { kind, path } plus area/feature where it applies:
 *   missing-test (a listed test file is gone), dead-source (a pathspec matches no file),
 *   untested-feature (a working feature with no test), unlisted-test (a test propose would
 *   detect that the inventory does not mention; when the inventory lists a test with runner
 *   "node", also a node:test file named as `node --test` finds one by default, such as
 *   scripts/test-*.mjs, that it does not mention), no-live-check (a feature marked `foreignInput`
 *   that lists tests, none of them `live: true`; it also carries `program`). Exit 1 when there is any.
 * foreign: the no-live-check findings alone, reading only the inventory (suite_audit runs it).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { DEFAULT_SUITE, git, treeOf, changedPaths, statusPaths, regularText, vendored } from './gate.mjs';

export const INVENTORY_NAME = 'e2e-features.json';
const STATUSES = ['working', 'broken', 'planned'];

class InventoryError extends Error {}

/* ---- the inventory file ---------------------------------------------- */

/** A repository-relative file path, or a parse error: no absolute path, no `..`, no option. */
function relFile(v, where) {
  if (typeof v !== 'string' || !v) throw new InventoryError(`${where} must be a non-empty string`);
  const p = v.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.startsWith('-') || p.split('/').includes('..')) {
    throw new InventoryError(`${where} must be a path inside the repository: ${v}`);
  }
  return path.posix.normalize(p);
}

function specs(v, where) {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || !s)) throw new InventoryError(`${where} must be a list of git pathspecs`);
  return v;
}

/**
 * A listed test: { runner, file, grep?, live? }. `live: true` names the test as the feature's live
 * check (it drives the real installed program a `foreignInput` feature parses). Like `grep`, it is
 * carried only when set, so an inventory that does not use it reads exactly as before.
 */
function testRef(t, where) {
  if (typeof t === 'string') return { runner: 'unknown', file: relFile(t, where) };
  if (!t || typeof t !== 'object') throw new InventoryError(`${where} must be { runner, file, grep?, live? }`);
  if (typeof t.runner !== 'string' || !t.runner) throw new InventoryError(`${where}.runner must be a string`);
  if (t.grep !== undefined && typeof t.grep !== 'string') throw new InventoryError(`${where}.grep must be a string`);
  if (t.live !== undefined && typeof t.live !== 'boolean') throw new InventoryError(`${where}.live must be true or false`);
  return { runner: t.runner, file: relFile(t.file, `${where}.file`), ...(t.grep ? { grep: t.grep } : {}), ...(t.live ? { live: true } : {}) };
}

/**
 * A feature's `foreignInput`: the program whose screen or output the feature parses and does not
 * own (methodology § 11), as a non-empty string naming it. Carried only when present.
 */
function foreignInput(v, where) {
  if (v === undefined) return {};
  if (typeof v !== 'string' || !v.trim()) throw new InventoryError(`${where}.foreignInput must be a non-empty string naming the program`);
  return { foreignInput: v };
}

/**
 * e2e-features.json, checked against the version 1 shape. Read only as a regular file (never
 * through a symlink) under 1 MB, as text() reads: a link out of the repository would put the
 * target's text in a parse error, and a FIFO or device would block the read.
 */
export function readInventory(file = INVENTORY_NAME) {
  const missing = () => new InventoryError(`no ${INVENTORY_NAME} at the repository root; run \`inventory.mjs propose\` for a draft`);
  let text;
  try {
    text = regularText(file);
  } catch {
    throw missing();
  }
  if (text === null) throw new InventoryError(`${INVENTORY_NAME} is not a regular file under 1 MB, so it is not read`);
  let inv;
  try {
    inv = JSON.parse(text);
  } catch (err) {
    throw new InventoryError(`${INVENTORY_NAME} does not parse as JSON (${err.message})`);
  }
  if (!inv || typeof inv !== 'object' || inv.version !== 1) throw new InventoryError(`${INVENTORY_NAME}: version must be 1`);
  if (!Array.isArray(inv.areas)) throw new InventoryError(`${INVENTORY_NAME}: areas must be a list`);
  const areas = inv.areas.map((a, i) => {
    const w = `areas[${i}]`;
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) throw new InventoryError(`${w}.id must be a string`);
    if (!Array.isArray(a.features)) throw new InventoryError(`${w}.features must be a list`);
    return {
      id: a.id,
      sources: specs(a.sources ?? [], `${w}.sources`),
      features: a.features.map((f, j) => {
        const fw = `${w}.features[${j}]`;
        if (!f || typeof f !== 'object' || typeof f.id !== 'string' || !f.id) throw new InventoryError(`${fw}.id must be a string`);
        if (!STATUSES.includes(f.status)) throw new InventoryError(`${fw}.status must be working, broken or planned`);
        if (!Array.isArray(f.tests ?? [])) throw new InventoryError(`${fw}.tests must be a list`);
        return {
          id: f.id,
          status: f.status,
          ...foreignInput(f.foreignInput, fw),
          tests: (f.tests ?? []).map((t, k) => testRef(t, `${fw}.tests[${k}]`)),
        };
      }),
    };
  });
  const um = inv.unmapped ?? {};
  if (typeof um !== 'object') throw new InventoryError(`${INVENTORY_NAME}: unmapped must be { tests, sources }`);
  if (!Array.isArray(um.tests ?? [])) throw new InventoryError('unmapped.tests must be a list');
  return {
    areas,
    unmapped: {
      tests: (um.tests ?? []).map((t, k) => testRef(t, `unmapped.tests[${k}]`)),
      sources: specs(um.sources ?? [], 'unmapped.sources'),
    },
  };
}

/* ---- runner detection (propose, and check's unlisted-test) ------------ */

const JS = String.raw`[cm]?[jt]sx?`;
const RUNNERS = [
  { runner: 'playwright', config: new RegExp(String.raw`^playwright\.config\.[cm]?[jt]s$`), test: new RegExp(String.raw`\.(spec|test)\.${JS}$`) },
  { runner: 'cypress', config: new RegExp(String.raw`^cypress\.config\.[cm]?[jt]s$|^cypress\.json$`), test: new RegExp(String.raw`\.cy\.${JS}$`) },
  { runner: 'jest', config: new RegExp(String.raw`^jest\.config\.([cm]?[jt]s|json)$`), test: new RegExp(String.raw`(^|/)__tests__/[^/]+\.${JS}$|\.(spec|test)\.${JS}$`) },
  { runner: 'vitest', config: new RegExp(String.raw`^vitest\.config\.[cm]?[jt]s$`), test: new RegExp(String.raw`\.(spec|test)\.${JS}$`) },
  { runner: 'pytest', config: /^(pytest\.ini|conftest\.py|pyproject\.toml)$/, test: /(^|\/)(test_[^/]*|[^/]*_test)\.py$/ },
];
/** What DEFAULT_SUITE matches that could be a test script, not a fixture or a golden. */
const SCRIPT = /\.([cm]?[jt]sx?|py|sh|bash|rb|go)$/;
/**
 * `node --test` has no config file to detect, so check claims its files only when the inventory
 * lists a test with runner "node": a file named as node --test finds one by default (test.js,
 * test-*.js, *.test.js, *-test.js, *_test.js, anything under a test/ folder; .cjs/.mjs and the
 * TypeScript forms too) whose text imports node:test.
 *
 * The file name and the folder names are tested apart, never by one regex over the whole path: a
 * `test/(.+/)?…$` pattern backtracks from every `test/` segment, so a path of many of them took time
 * in the square of its length (v0.20.7 security review F1, CWE-1333).
 */
const NODE_FILE = /^(test|test-[^/]*|[^/]*[._-]test)\.[cm]?[jt]s$/;
const NODE_SCRIPT = /^[^/]+\.[cm]?[jt]s$/;
export function nodeTestName(p) {
  const dirs = p.split('/');
  const name = dirs.pop();
  return NODE_FILE.test(name) || (NODE_SCRIPT.test(name) && dirs.includes('test'));
}
const NODE_IMPORT = /(['"`])node:test\1/;

/** Tracked and untracked-but-not-ignored files, sorted. */
function projectFiles() {
  const out = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  return [...new Set(out)].filter((p) => !vendored(p)).sort();
}

/** A file's text when it is a regular file (never through a symlink) under 1 MB, else ''. */
function text(p) {
  try {
    return regularText(p) ?? '';
  } catch {
    return '';
  }
}

const under = (dir, p) => !dir || p === dir || p.startsWith(`${dir}/`);

/** Runner configs present: { runner, config, dir, testDir? }. */
function configsOf(files) {
  const out = [];
  for (const f of files) {
    const base = path.posix.basename(f);
    const r = RUNNERS.find((x) => x.config.test(base));
    if (!r) continue;
    if (base === 'pyproject.toml' && !/^\s*\[tool\.pytest/m.test(text(f))) continue;
    const dir = path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f);
    const c = { runner: r.runner, config: f, dir };
    const td = r.runner === 'playwright' && /\btestDir\s*:\s*(['"`])([^'"`]+)\1/.exec(text(f));
    if (td) c.testDir = path.posix.normalize(path.posix.join(dir, td[2])).replace(/\/+$/, '').replace(/^\.$/, '');
    out.push(c);
  }
  return out;
}

/**
 * Every test file propose would list: { file, runner } where runner is 'unknown' for a file two
 * runners claim at the same depth (`claimedBy` names them) or one only DEFAULT_SUITE matches.
 */
export function detect(files = projectFiles()) {
  const configs = configsOf(files);
  const configFiles = new Set(configs.map((c) => c.config));
  const tests = [];
  for (const f of files) {
    if (configFiles.has(f)) continue;
    const claims = configs.filter((c) => under(c.testDir ?? c.dir, f) && RUNNERS.find((r) => r.runner === c.runner).test.test(f));
    // The deepest claiming folder wins: a config's own folder, or the testDir it names.
    const depth = (c) => (c.testDir ?? c.dir).length;
    const deepest = Math.max(...claims.map(depth));
    const runners = [...new Set(claims.filter((c) => depth(c) === deepest).map((c) => c.runner))];
    if (runners.length === 1) tests.push({ file: f, runner: runners[0] });
    else if (runners.length > 1) tests.push({ file: f, runner: 'unknown', claimedBy: runners });
    else if (DEFAULT_SUITE.test(f) && SCRIPT.test(f)) tests.push({ file: f, runner: 'unknown' });
  }
  return { configs, tests };
}

const JS_TITLE = /\b(?:test|it|describe|context|specify)(?:\.(?:only|skip|fixme|serial|parallel|describe|each\([^)]*\)))*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const PY_TITLE = /^\s*(?:async\s+)?def\s+(test_\w+)|^\s*class\s+(Test\w*)/gm;

/** Test titles in a file, at most 50: the feature hints propose shows. */
function titles(f) {
  const t = text(f);
  const re = f.endsWith('.py') ? PY_TITLE : JS_TITLE;
  return [...t.matchAll(re)].map((m) => (f.endsWith('.py') ? m[1] ?? m[2] : m[2])).slice(0, 50);
}

function propose(opts) {
  const files = projectFiles();
  const { configs, tests } = detect(files);
  const testFiles = new Set(tests.map((t) => t.file));
  const dirs = new Map();
  for (const f of files) {
    const i = f.indexOf('/');
    if (i < 0) continue;
    const d = f.slice(0, i);
    if (d.startsWith('.') || d === 'node_modules') continue;
    if (!dirs.has(d)) dirs.set(d, false);
    if (!testFiles.has(f) && !DEFAULT_SUITE.test(f) && !configs.some((c) => c.config === f)) dirs.set(d, true);
  }
  if (configs.some((c) => c.runner === 'cypress')) dirs.delete('cypress');
  const sources = [...dirs].filter(([, src]) => src).map(([d]) => d);
  const draft = {
    version: 1,
    areas: sources.map((d) => ({ id: d.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'), title: d, sources: [`:(glob)${d}/**`], features: [] })),
    unmapped: { tests: tests.map((t) => ({ runner: t.runner, file: t.file })), sources: [] },
  };
  const runners = [...new Set(configs.map((c) => c.runner))].map((runner) => ({
    runner,
    configs: configs.filter((c) => c.runner === runner).map((c) => c.config),
    files: tests.filter((t) => t.runner === runner).map((t) => ({ file: t.file, titles: titles(t.file) })),
  }));
  const unknown = tests.filter((t) => t.runner === 'unknown').map((t) => ({ file: t.file, ...(t.claimedBy ? { claimedBy: t.claimedBy } : {}), titles: titles(t.file) }));
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ runners, unknown, sources, draft }, null, 2)}\n`);
    return 0;
  }
  const out = [];
  if (!runners.length) out.push('runners: none detected by config file');
  for (const r of runners) {
    out.push(`runner ${r.runner} (${r.configs.join(', ')}): ${r.files.length} test file(s)`);
    for (const f of r.files) out.push(`  ${f.file}${f.titles.length ? `  — ${f.titles.join(' | ')}` : ''}`);
  }
  if (unknown.length) {
    out.push(`runner unknown: ${unknown.length} test file(s)`);
    for (const f of unknown) out.push(`  ${f.file}${f.claimedBy ? ` (claimed by ${f.claimedBy.join(' and ')})` : ' (DEFAULT_SUITE pattern)'}`);
  }
  out.push(`source folders: ${sources.join(', ') || '(none)'}`);
  out.push(`draft ${INVENTORY_NAME} (not written; name the features, place the tests, and confirm with the human first):`);
  out.push(JSON.stringify(draft, null, 2));
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

/* ---- select ----------------------------------------------------------- */

const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];

/**
 * Working-tree changes as exact file paths: tracked from statusPaths, untracked from ls-files.
 * Nothing under a node_modules folder, as projectFiles: an un-ignored one would list every file.
 */
function worktreeChanged(pathspecs = []) {
  const out = new Set(statusPaths(pathspecs).filter((p) => !p.endsWith('/') && !vendored(p)));
  for (const p of git(['ls-files', '-z', '--others', '--exclude-standard', '--', ...pathspecs]).split('\0')) if (p && !vendored(p)) out.add(p);
  return out;
}

function select(args, opts) {
  const inv = readInventory();
  let changed;
  let matching;
  if (opts.worktree) {
    changed = worktreeChanged();
    matching = (s) => worktreeChanged(s);
  } else {
    const base = treeOf(args[0]);
    const head = treeOf(args[1]);
    changed = new Set(changedPaths(base, head).flatMap((c) => [c.old, c.path]));
    // --no-renames: a rename is a delete and an add, so a pathspec sees both of its sides.
    matching = (s) => new Set(git(['diff', '--name-only', '-z', ...DIFF_FLAGS, base, head, '--', ...s]).split('\0').filter(Boolean));
  }
  const mapped = new Set([INVENTORY_NAME, ...inv.areas.flatMap((a) => a.features.flatMap((f) => f.tests.map((t) => t.file)))]);
  const run = [];
  const review = [];
  const key = (e) => JSON.stringify([e.area, e.feature, e.runner, e.file, e.grep ?? '']);
  const seen = new Set();
  for (const a of inv.areas) {
    if (!a.sources.length) continue; // an empty pathspec list would match every path
    const hit = [...matching(a.sources)].filter((p) => changed.has(p));
    if (!hit.length) continue;
    for (const p of hit) mapped.add(p);
    const entries = a.features
      .filter((f) => f.status === 'working')
      .flatMap((f) => f.tests.map((t) => ({ area: a.id, feature: f.id, ...t })))
      .filter((e) => !seen.has(key(e)) && seen.add(key(e)));
    run.push(...entries);
    if (!entries.some((e) => changed.has(e.file))) review.push(...entries);
  }
  const unmapped = [...changed].filter((p) => !mapped.has(p)).sort();
  const result = { changed: [...changed].sort(), run, review, unmapped };
  if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else {
    const line = (e) => `  ${e.runner} ${e.file}${e.grep ? ` --grep ${JSON.stringify(e.grep)}` : ''}  (${e.area} / ${e.feature})`;
    const out = [`changed: ${result.changed.length} path(s)`, `run (${run.length}): the regression tests of the areas that changed`, ...run.map(line)];
    out.push(`review (${review.length}): tests of an area that changed while none of its tests did`, ...review.map(line));
    out.push(`unmapped (${unmapped.length}): changed paths no area claims`, ...unmapped.map((p) => `  ${p}`));
    process.stdout.write(`${out.join('\n')}\n`);
  }
  return review.length || unmapped.length ? 1 : 0;
}

/* ---- check ------------------------------------------------------------ */

export const NO_LIVE_CHECK = 'no-live-check';

/**
 * The no-live-check findings of an inventory: a feature marked `foreignInput` that lists at least
 * one test, none of them `live: true`. Its tests pin the parser against typed fixtures; nothing
 * drives the real program, so a change upstream passes them all (methodology § 11). Any status: a
 * listed test is a fixture whatever the feature's status. `check` and `foreign` share this one rule.
 */
export function noLiveCheck(inv) {
  const out = [];
  for (const a of inv.areas) {
    for (const ft of a.features) {
      if (ft.foreignInput === undefined || !ft.tests.length || ft.tests.some((t) => t.live)) continue;
      out.push({ kind: NO_LIVE_CHECK, path: INVENTORY_NAME, area: a.id, feature: ft.id, program: ft.foreignInput });
    }
  }
  return out;
}

/** `foreign`: only the no-live-check findings. Reads the inventory and no other file. */
function foreign() {
  const f = noLiveCheck(readInventory());
  for (const x of f) process.stdout.write(`${JSON.stringify(x)}\n`);
  return f.length ? 1 : 0;
}

function check() {
  const inv = readInventory();
  const f = [];
  const live = new Map(noLiveCheck(inv).map((x) => [JSON.stringify([x.area, x.feature]), x]));
  const mentioned = new Set(inv.unmapped.tests.map((t) => t.file));
  const exists = (p) => fs.existsSync(p);
  for (const t of inv.unmapped.tests) if (!exists(t.file)) f.push({ kind: 'missing-test', path: t.file });
  for (const a of inv.areas) {
    for (const s of a.sources) {
      if (!git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', s])) f.push({ kind: 'dead-source', path: s, area: a.id });
    }
    for (const ft of a.features) {
      if (ft.status === 'working' && !ft.tests.length) f.push({ kind: 'untested-feature', path: INVENTORY_NAME, area: a.id, feature: ft.id });
      const nl = live.get(JSON.stringify([a.id, ft.id]));
      if (nl) f.push(nl);
      for (const t of ft.tests) {
        mentioned.add(t.file);
        if (!exists(t.file)) f.push({ kind: 'missing-test', path: t.file, area: a.id, feature: ft.id });
      }
    }
  }
  for (const s of inv.unmapped.sources) {
    if (!git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', s])) f.push({ kind: 'dead-source', path: s });
  }
  const files = projectFiles();
  const detected = new Set(detect(files).tests.map((t) => t.file));
  const node = [...inv.unmapped.tests, ...inv.areas.flatMap((a) => a.features.flatMap((ft) => ft.tests))].some((t) => t.runner === 'node');
  // In file order, as detect lists them; a node:test file is read (as text() reads) only when the
  // inventory names the node runner, so an inventory without one checks exactly as before.
  for (const p of files) {
    if (mentioned.has(p)) continue;
    if (detected.has(p) || (node && nodeTestName(p) && NODE_IMPORT.test(text(p)))) f.push({ kind: 'unlisted-test', path: p });
  }
  for (const x of f) process.stdout.write(`${JSON.stringify(x)}\n`);
  return f.length ? 1 : 0;
}

/* ---- entry ------------------------------------------------------------ */

const USAGE = 'usage: inventory.mjs propose [--json] | select BASE HEAD [--json] | select --worktree [--json] | check | foreign';

export function main(argv) {
  const [sub, ...rest] = argv;
  const pos = [];
  const opts = { json: false, worktree: false };
  for (const a of rest) {
    if (a === '--json') opts.json = true;
    else if (a === '--worktree') opts.worktree = true;
    else if (a.startsWith('-')) throw new InventoryError(`unknown option ${a}`);
    else pos.push(a);
  }
  const ok =
    (sub === 'propose' && !pos.length && !opts.worktree) ||
    (sub === 'select' && (opts.worktree ? !pos.length : pos.length === 2)) ||
    ((sub === 'check' || sub === 'foreign') && !pos.length && !opts.worktree && !opts.json);
  if (!ok) throw new InventoryError(USAGE);
  const top = git(['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!top) throw new InventoryError('not inside a git repository');
  process.chdir(top.trim());
  if (sub === 'propose') return propose(opts);
  if (sub === 'select') return select(pos, opts);
  if (sub === 'foreign') return foreign();
  return check();
}

const self = (() => {
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1] ?? '')).href;
  } catch {
    return '';
  }
})();
if (self === import.meta.url) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`inventory: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
