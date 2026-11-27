#!/usr/bin/env node
/**
 * gate.mjs — the anti-loosening gate and the coverage check for this project's tests
 * (e2e-proof-mcp, plan Stage 6). Node built-ins only: it runs where e2e-proof-mcp is not
 * installed (CI, a /ship watch, a plain clone), as tests/e2e-slot.mjs does.
 *
 *   node gate.mjs loosen   BASE HEAD [--message-file F] [--no-product-escape]
 *   node gate.mjs coverage BASE HEAD [--message-file F]
 *   node gate.mjs coverage --worktree             HEAD against the working tree, names only
 *
 * BASE and HEAD are tree-ishes (a commit, a tree id, HEAD^{tree}). Run from the repository.
 * Exit 0 = pass, 1 = findings, 2 = internal error. Each finding is one JSON object on its own
 * line of stdout, { kind, path, line } plus `waived` when it is waived; callers word them.
 *
 * loosen: a change in the test set that makes a test weaker. The signals are FIXED and narrow:
 *   - dropped check: the file's count of `expect(`, `check `, `golden `, `settle `, `twins`
 *     falls; a test file is deleted (after rename pairing); `.skip`, `.fixme` or `|| true` added
 *   - widened regex: in a regex literal (/…/flags, or RegExp('…')) on a changed line, an anchor
 *     (^ or $) removed, `.*` or `.+` added, an `i` flag added, or `|` added
 *   - longer timeout: a number on a timeout / tries / retries line goes up
 *   - a loosened e2e-suite.config.json, read from BASE: a new mask, a lower integrity.mode, a
 *     new integrity.allow or errorCapture entry, fail4xx turned off, a name dropped from
 *     sandbox.refuseIfSet, any change to proof.suiteFiles, a surface dropped from
 *     changes.surfaces, or the config deleted
 * A product change in the same diff waives a finding (kind self-disable excepted: the gate's
 * own scope is not explained by a product change), unless --no-product-escape. A
 * `Test-Loosening-OK:` trailer in the message waives any.
 *
 * coverage: the diff touched a user-visible surface (a path matching changes.surfaces, git
 * pathspecs) and no test-set file changed. A `No-Test-Needed:` trailer waives it. No config,
 * or no surfaces: nothing to check, exit 0 with no output.
 *
 * A waived finding is still printed: the trailer is an audit mark written by whoever
 * commits, not an authentication.
 *
 * Test set: proof.suiteFiles (prefixes) or, when the key is absent, DEFAULT_SUITE, plus
 * e2e-suite.config.json, playwright.config.*, .claude/skills/test-suite/** and
 * .agents/skills/test-suite/**. Product source: every other path. Keep DEFAULT_SUITE equal to
 * e2e-proof-mcp's own (a parity test checks it).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_NAME = 'e2e-suite.config.json';
export const DEFAULT_SUITE = /(^|\/)(tests?|e2e|specs?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const FIXED_TEST_SET = [/^e2e-suite\.config\.json$/, /^playwright\.config\.[^/]+$/, /^\.claude\/skills\/test-suite\//, /^\.agents\/skills\/test-suite\//];

/** proof.suiteFiles as prefixes, or undefined when the key is absent or not a list. */
export function suiteFilesOf(cfg) {
  const v = cfg?.proof?.suiteFiles;
  if (!Array.isArray(v)) return undefined;
  return v.filter((p) => typeof p === 'string' && p).map((p) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, ''));
}

/** 'test' or 'product', for a repository-relative path with forward slashes. */
export function classify(p, suiteFiles) {
  if (FIXED_TEST_SET.some((r) => r.test(p))) return 'test';
  const inSuite = suiteFiles ? suiteFiles.some((s) => p === s || p.startsWith(`${s}/`)) : DEFAULT_SUITE.test(p);
  return inSuite ? 'test' : 'product';
}

class GateError extends Error {}

function git(args, { input, allowFail = false } = {}) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', ...args], {
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    if (allowFail) return null;
    throw new GateError(`git ${args[0]} failed (${r.error ? r.error.message : `exit ${r.status}`})`);
  }
  return r.stdout;
}

const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '-M'];

function treeOf(rev) {
  if (typeof rev !== 'string' || !rev || rev.startsWith('-')) throw new GateError(`not a tree-ish: ${rev}`);
  return git(['rev-parse', '--verify', '-q', '--end-of-options', `${rev}^{tree}`]).trim();
}

/** A file's text at a tree, or null when it is not there or is binary. */
function blob(tree, p) {
  const t = git(['cat-file', 'blob', `${tree}:${p}`], { allowFail: true });
  return t === null || t.includes('\0') ? null : t;
}

function configAt(tree) {
  const t = blob(tree, CONFIG_NAME);
  if (t === null) return { cfg: undefined, text: '' };
  try {
    const cfg = JSON.parse(t);
    return { cfg: cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}, text: t };
  } catch {
    throw new GateError(`${CONFIG_NAME} at ${tree} does not parse as JSON`);
  }
}

/** Changed paths between two trees: { status, old, path }, renames paired. */
function changedPaths(base, head) {
  const parts = git(['diff', '--name-status', '-z', ...DIFF_FLAGS, base, head, '--']).split('\0');
  const out = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const st = parts[i++][0];
    if (st === 'R' || st === 'C') out.push({ status: st, old: parts[i++], path: parts[i++] });
    else {
      const p = parts[i++];
      out.push({ status: st, old: p, path: p });
    }
  }
  return out;
}

/** -U0 hunks of one file: removed lines (old numbers) and added lines (new numbers). */
function hunks(base, head, c) {
  if (c.status === 'A') {
    const t = blob(head, c.path);
    return t === null ? [] : [{ at: 1, removed: [], added: t.split('\n').map((text, i) => ({ n: i + 1, text })) }];
  }
  const t = git(['diff', '-U0', ...DIFF_FLAGS, `${base}:${c.old}`, `${head}:${c.path}`]);
  const out = [];
  let h;
  for (const line of t.split('\n')) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) {
      h = { at: +m[2], removed: [], added: [], o: +m[1], n: +m[2] };
      out.push(h);
    } else if (h && line.startsWith('-')) h.removed.push({ n: h.o++, text: line.slice(1) });
    else if (h && line.startsWith('+')) h.added.push({ n: h.n++, text: line.slice(1) });
  }
  return out;
}

const count = (lines, re) => lines.reduce((k, l) => k + (l.text.match(re) ?? []).length, 0);
const CHECK_TOKENS = /expect\(|\bcheck |\bgolden |\bsettle |\btwins\b/g;
const DISABLERS = /\.(skip|fixme)\b|\|\|\s*true\b/g;
const TIMEOUT_LINE = /timeout|tries|retries/i;

/** Regex literals on a line, in order: { src, flags }. Shell text (pipes, $VAR) is not one. */
function regexes(line) {
  const out = [];
  const lit = /(?:^|[=(,:!&|?{};[]|\breturn)\s*\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([dgimsuyv]*)/g;
  for (const m of line.matchAll(lit)) out.push({ at: m.index, src: m[1], flags: m[2] });
  const ctor = /RegExp\(\s*(['"`])((?:\\.|(?!\1).)*)\1(?:\s*,\s*(['"`])([a-z]*)\3)?/g;
  for (const m of line.matchAll(ctor)) out.push({ at: m.index, src: m[2], flags: m[4] ?? '' });
  return out.sort((a, b) => a.at - b.at);
}
const n = (s, re) => (s.match(re) ?? []).length;
function widened(a, b) {
  if (a.src.startsWith('^') && !b.src.startsWith('^')) return true;
  if (/(^|[^\\])\$$/.test(a.src) && !/(^|[^\\])\$$/.test(b.src)) return true;
  if (n(b.src, /(?<!\\)\.[*+]/g) > n(a.src, /(?<!\\)\.[*+]/g)) return true;
  if (b.flags.includes('i') && !a.flags.includes('i')) return true;
  return n(b.src, /(?<!\\)\|/g) > n(a.src, /(?<!\\)\|/g);
}
const numbers = (s) => (s.match(/\d[\d_]*(?:\.\d+)?/g) ?? []).map((x) => Number(x.replace(/_/g, '')));

function fileFindings(c, hs) {
  const f = [];
  const removed = hs.flatMap((h) => h.removed.map((r) => ({ ...r, at: h.at })));
  const added = hs.flatMap((h) => h.added);
  if (count(removed, CHECK_TOKENS) > count(added, CHECK_TOKENS)) {
    f.push({ kind: 'dropped-check', path: c.path, line: removed.find((r) => r.text.match(CHECK_TOKENS))?.at ?? 1 });
  }
  if (count(added, DISABLERS) > count(removed, DISABLERS)) {
    f.push({ kind: 'dropped-check', path: c.path, line: added.find((a) => a.text.match(DISABLERS))?.n ?? 1 });
  }
  for (const h of hs) {
    for (let i = 0; i < Math.min(h.removed.length, h.added.length); i++) {
      const a = h.removed[i].text;
      const b = h.added[i];
      const ra = regexes(a);
      const rb = regexes(b.text);
      for (let k = 0; k < Math.min(ra.length, rb.length); k++) {
        if (widened(ra[k], rb[k])) {
          f.push({ kind: 'widened-regex', path: c.path, line: b.n });
          break;
        }
      }
      if (TIMEOUT_LINE.test(a) && TIMEOUT_LINE.test(b.text)) {
        const na = numbers(a);
        const nb = numbers(b.text);
        for (let k = 0; k < Math.min(na.length, nb.length); k++) {
          if (nb[k] > na[k]) {
            f.push({ kind: 'longer-timeout', path: c.path, line: b.n });
            break;
          }
        }
      }
    }
  }
  return f;
}

const get = (o, key) => key.split('.').reduce((a, k) => (a && typeof a === 'object' ? a[k] : undefined), o);
const items = (v) => (Array.isArray(v) ? v.map((x) => JSON.stringify(x)) : []);
const grew = (a, b) => items(b).some((x) => !items(a).includes(x));
const shrank = (a, b) => items(a).some((x) => !items(b).includes(x));
const RANK = { enforce: 2, report: 1, off: 0 };
const rank = (v) => (v === undefined ? 2 : RANK[v] ?? 0);

function configFindings(base, head) {
  if (!base.cfg) return [];
  const line = (key) => {
    const i = head.text.split('\n').findIndex((l) => l.includes(`"${key.split('.').pop()}"`));
    return i < 0 ? 1 : i + 1;
  };
  const at = (kind, key) => ({ kind, path: CONFIG_NAME, line: line(key) });
  if (!head.cfg) return [{ kind: 'self-disable', path: CONFIG_NAME, line: 1 }];
  const a = base.cfg;
  const b = head.cfg;
  const f = [];
  if (grew(get(a, 'masks'), get(b, 'masks'))) f.push(at('mask', 'masks'));
  if (rank(get(b, 'integrity.mode')) < rank(get(a, 'integrity.mode'))) f.push(at('mask', 'integrity.mode'));
  if (grew(get(a, 'integrity.allow'), get(b, 'integrity.allow'))) f.push(at('mask', 'integrity.allow'));
  const ea = get(a, 'errorCapture') ?? {};
  const eb = get(b, 'errorCapture') ?? {};
  for (const k of new Set([...Object.keys(ea), ...Object.keys(eb)])) {
    if (grew(ea[k], eb[k]) || (ea[k] === true && eb[k] !== true)) f.push(at('mask', `errorCapture.${k}`));
  }
  if (shrank(get(a, 'sandbox.refuseIfSet'), get(b, 'sandbox.refuseIfSet'))) f.push(at('mask', 'sandbox.refuseIfSet'));
  if (JSON.stringify(get(a, 'proof.suiteFiles')) !== JSON.stringify(get(b, 'proof.suiteFiles'))) f.push(at('self-disable', 'proof.suiteFiles'));
  if (shrank(get(a, 'changes.surfaces'), get(b, 'changes.surfaces'))) f.push(at('self-disable', 'changes.surfaces'));
  return f;
}

/** Trailer keys (lower case) with a non-empty value, from a commit message file. */
function trailers(file) {
  if (!file) return new Set();
  const text = fs.readFileSync(file, 'utf8');
  const out = git(['interpret-trailers', '--parse'], { input: text }) ?? '';
  const keys = new Set();
  for (const l of out.split('\n')) {
    const m = /^([A-Za-z0-9-]+)\s*:\s*(\S.*)$/.exec(l);
    if (m) keys.add(m[1].toLowerCase());
  }
  return keys;
}

function emit(findings) {
  for (const f of findings) process.stdout.write(`${JSON.stringify(f)}\n`);
  return findings.some((f) => !f.waived) ? 1 : 0;
}

function loosen(baseRev, headRev, opts) {
  const base = treeOf(baseRev);
  const head = treeOf(headRev);
  const baseCfg = configAt(base);
  const headCfg = configAt(head);
  const suite = suiteFilesOf(baseCfg.cfg);
  const changes = changedPaths(base, head);
  const findings = configFindings(baseCfg, headCfg);
  for (const c of changes) {
    if (classify(c.old, suite) !== 'test' && classify(c.path, suite) !== 'test') continue;
    if (c.path === CONFIG_NAME || c.old === CONFIG_NAME) continue;
    if (c.status === 'D') findings.push({ kind: 'dropped-check', path: c.path, line: 0 });
    else findings.push(...fileFindings(c, hunks(base, head, c)));
  }
  if (!findings.length) return 0;
  const product = !opts.noProductEscape && changes.some((c) => classify(c.path, suite) === 'product' || classify(c.old, suite) === 'product');
  const ok = trailers(opts.messageFile).has('test-loosening-ok');
  for (const f of findings) {
    if (ok) f.waived = 'Test-Loosening-OK';
    else if (product && f.kind !== 'self-disable') f.waived = 'product-change';
  }
  return emit(findings);
}

/** `git status --porcelain -z` paths (both sides of a rename). */
function statusPaths(extra = []) {
  const parts = git(['status', '--porcelain', '-z', '--untracked-files=normal', '--', ...extra]).split('\0');
  const out = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const e = parts[i++];
    out.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') out.push(parts[i++]);
  }
  return out;
}

function coverage(args, opts) {
  let base;
  let changed;
  let touched;
  if (opts.worktree) {
    const head = git(['rev-parse', '--verify', '-q', 'HEAD^{tree}'], { allowFail: true });
    if (!head) return 0;
    base = head.trim();
  } else {
    base = treeOf(args[0]);
  }
  const { cfg } = configAt(base);
  const surfaces = get(cfg, 'changes.surfaces');
  if (!Array.isArray(surfaces)) return 0;
  const specs = surfaces.filter((s) => typeof s === 'string' && s);
  if (!specs.length) return 0;
  const suite = suiteFilesOf(cfg);
  if (opts.worktree) {
    changed = statusPaths();
    touched = statusPaths(specs);
  } else {
    const head = treeOf(args[1]);
    changed = changedPaths(base, head).flatMap((c) => [c.old, c.path]);
    touched = git(['diff', '--name-only', '-z', ...DIFF_FLAGS, base, head, '--', ...specs]).split('\0').filter(Boolean);
  }
  if (!touched.length || changed.some((p) => classify(p, suite) === 'test')) return 0;
  const f = { kind: 'coverage', path: touched[0], line: 0 };
  if (trailers(opts.messageFile).has('no-test-needed')) f.waived = 'No-Test-Needed';
  return emit([f]);
}

const USAGE = 'usage: gate.mjs loosen BASE HEAD [--message-file F] [--no-product-escape] | coverage BASE HEAD [--message-file F] | coverage --worktree';

export function main(argv) {
  const [sub, ...rest] = argv;
  const pos = [];
  const opts = { messageFile: undefined, noProductEscape: false, worktree: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--message-file') {
      if (i + 1 >= rest.length) throw new GateError('--message-file needs a value');
      opts.messageFile = rest[++i];
    } else if (a === '--no-product-escape') opts.noProductEscape = true;
    else if (a === '--worktree') opts.worktree = true;
    else if (a.startsWith('-')) throw new GateError(`unknown option ${a}`);
    else pos.push(a);
  }
  if (sub === 'loosen' && pos.length === 2 && !opts.worktree) return loosen(pos[0], pos[1], opts);
  if (sub === 'coverage' && (opts.worktree ? pos.length === 0 : pos.length === 2)) return coverage(pos, opts);
  throw new GateError(USAGE);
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
    process.stderr.write(`gate: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
