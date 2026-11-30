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
 *   - dropped check: the file's count of `expect(`, a node:assert call (`assert(`, `assert.x(`,
 *     `t.assert.x(`), `check `, `golden `, `settle `, `twins` falls; a test file is deleted
 *     (after rename pairing); `.skip`, `.fixme` or `|| true` added
 *   - widened regex: in a regex literal (/…/flags, or RegExp('…')) on a changed line, an anchor
 *     (^ or $) removed, `.*` or `.+` added, an `i` flag added, or `|` added
 *   - longer timeout: a number on a timeout / tries / retries line goes up
 *   - a loosened e2e-suite.config.json, read from BASE: a new mask, a lower integrity.mode, a
 *     new integrity.allow or errorCapture entry, fail4xx turned off, a name dropped from
 *     sandbox.refuseIfSet, any change to proof.suiteFiles (a widening too: coverage passes on any
 *     test-set change, so a wider set can silence it) or an entry in it this gate cannot read
 *     (flagged on every commit until it is gone), a surface dropped from
 *     changes.surfaces, the `features` key changed to anything but e2e-features.json (unset or
 *     pointed elsewhere) or left pointing off the root (any other non-empty string, in HEAD), or
 *     the config deleted
 *   - a shrunk e2e-features.json (self-disable): a `working` feature, or a test of one, that
 *     BASE lists and HEAD does not (dropped, renamed, or no longer `working`), an area's `sources`
 *     entry dropped, or the file gone
 * A product change in the same diff waives a finding (kind self-disable excepted: the gate's
 * own scope is not explained by a product change), unless --no-product-escape. A
 * `Test-Loosening-OK:` trailer in the message waives any.
 *
 * coverage: the diff touched a user-visible surface (a path matching changes.surfaces, git
 * pathspecs) and no test-set file changed. A `No-Test-Needed:` trailer waives it. No config,
 * or no surfaces: nothing to check, exit 0 with no output.
 *   With the optional `features` key set to e2e-features.json (the root inventory, the only one
 *   read; any other value is treated as unset) and BASE holding it, the rule is per area
 *   instead: an area whose `sources` changed while none of its own tests
 *   (its `working` features' tests, as BASE or HEAD lists them) did is a finding
 *   { kind, path, line, area, run, review }: run is every test of every area the diff touched,
 *   review is this area's tests, which may now be out of date. A surface path no area claims
 *   keeps the global rule above.
 *
 * A waived finding is still printed: the trailer is an audit mark written by whoever
 * commits, not an authentication.
 *
 * Test set: proof.suiteFiles or, when the key is absent, DEFAULT_SUITE, plus
 * e2e-suite.config.json, e2e-features.json, playwright.config.*, .claude/skills/test-suite/** and
 * .agents/skills/test-suite/**. Product source: every other path. A suiteFiles entry is a plain
 * path (the path itself and everything under it) or a git glob pathspec, `:(glob)<pattern>`
 * (`*` and `?` within a folder, `**` across folders, as git reads it; for example
 * `:(glob)scripts/test-*.mjs`). Any other pathspec magic (`:(exclude)`, `:!`, `:(icase)`, ...),
 * a glob with `[`, `\`, `.`/`..` or an empty segment, and a plain entry holding `*`, `?` or `[`
 * (git would read it as a glob; write it as `:(glob)<pattern>`) matches nothing and is flagged
 * (see suiteEntry). Keep DEFAULT_SUITE and this rule equal to e2e-proof-mcp's own src/change-paths.ts
 * (a parity test checks them).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_NAME = 'e2e-suite.config.json';
export const DEFAULT_SUITE = /(^|\/)(tests?|e2e|specs?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const INVENTORY_NAME = 'e2e-features.json';
const FIXED_TEST_SET = [/^e2e-suite\.config\.json$/, /^e2e-features\.json$/, /^playwright\.config\.[^/]+$/, /^\.claude\/skills\/test-suite\//, /^\.agents\/skills\/test-suite\//];

/** A path inside a node_modules folder: never a project file, so a work-tree listing leaves it out. */
export const vendored = (p) => p.split('/').includes('node_modules');

const NOFOLLOW = fs.constants.O_NOFOLLOW;

/**
 * A file's text when it is a regular file under 1 MB, null when it is anything else (a symlink, a
 * FIFO, a device, a folder, too big); throws when it is not there. Where O_NOFOLLOW exists the
 * check is on the open fd (O_NONBLOCK, so a FIFO does not block the open), with no window between
 * check and read; elsewhere (Windows) it is lstat, then read.
 */
export function regularText(p) {
  const ok = (st) => st.isFile() && st.size < 1 << 20;
  if (NOFOLLOW === undefined) return ok(fs.lstatSync(p)) ? fs.readFileSync(p, 'utf8') : null;
  let fd;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | NOFOLLOW | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') return null; // a symlink (EMLINK on FreeBSD)
    throw err;
  }
  try {
    return ok(fs.fstatSync(fd)) ? fs.readFileSync(fd, 'utf8') : null;
  } finally {
    fs.closeSync(fd);
  }
}


const GLOB = ':(glob)';

/**
 * One proof.suiteFiles entry, normalized: a plain path (slashes forward, `.`/`..` folded, no
 * trailing slash) or `:(glob)<pattern>` kept as written. null when this gate cannot read it the
 * way git does: any other pathspec magic (`:(exclude)`, `:!`, `:^`, `:/`, `:(icase)`, a
 * combination), a plain path that folds to one starting with `:` or holds `*`, `?` or `[` (git
 * reads those as a glob, this gate as a literal path that matches nothing), or a glob pattern that is
 * empty, absolute, holds `\`, `[` or a control character, or has an empty, `.` or `..` segment.
 */
export function suiteEntry(raw) {
  if (raw.startsWith(':')) {
    const g = raw.slice(GLOB.length);
    const ok = raw.startsWith(GLOB) && g && !/[\\[\u0000-\u001f\u007f]/.test(g) && g.split('/').every((s) => s && s !== '.' && s !== '..');
    return ok ? raw : null;
  }
  const p = path.posix.normalize(raw.replace(/\\/g, '/')).replace(/\/+$/, '');
  return p.startsWith(':') || /[*?[]/.test(p) ? null : p;
}

/** proof.suiteFiles normalized (an entry suiteEntry cannot read is left out), or undefined when the key is absent or not a list. */
export function suiteFilesOf(cfg) {
  const v = cfg?.proof?.suiteFiles;
  if (!Array.isArray(v)) return undefined;
  return v.filter((p) => typeof p === 'string' && p).map(suiteEntry).filter((p) => p !== null);
}

/** One path segment against one pattern segment: `*` any run, `?` one byte, the rest literal. */
function segmentMatch(pat, s) {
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
 * git's `:(glob)` pathspec (wildmatch with WM_PATHNAME, the pattern as suiteEntry admits it):
 * the path equals the pattern or is under it, or it matches segment by segment, where `*` and `?`
 * stay inside a segment and a segment of only `*`s (`**`) is zero or more folders (one or more at
 * the end). Bytes, as git compares them. No regex: two pointers, no backtracking blow-up.
 */
export function globMatch(pattern, p) {
  if (p === pattern || p.startsWith(`${pattern}/`)) return true;
  const bytes = (s) => Buffer.from(s, 'utf8').toString('latin1').split('/');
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
export function inSuiteFiles(p, suiteFiles) {
  return suiteFiles.some((s) => (s.startsWith(GLOB) ? globMatch(s.slice(GLOB.length), p) : p === s || p.startsWith(`${s}/`)));
}

/** 'test' or 'product', for a repository-relative path with forward slashes. */
export function classify(p, suiteFiles) {
  if (FIXED_TEST_SET.some((r) => r.test(p))) return 'test';
  const inSuite = suiteFiles ? inSuiteFiles(p, suiteFiles) : DEFAULT_SUITE.test(p);
  return inSuite ? 'test' : 'product';
}

class GateError extends Error {}

export function git(args, { input, allowFail = false } = {}) {
  // safe.bareRepository=explicit: a bare-repository directory committed inside the project (its own
  // config, hooks and objects) is never picked up as the repository just because the gate runs in it.
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'safe.bareRepository=explicit', ...args], {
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

export function treeOf(rev) {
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
export function changedPaths(base, head) {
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
// node:assert counts as a call only: `assert(`, `assert.equal(`, `t.assert.ok(` once each; `import assert from …` never.
// At most three `.name` links after `assert` (assert.strict.deepEqual( needs two): an unbounded chain is quadratic
// on a crafted line (`.assert` repeated), since every `assert` in it would rescan the rest of the line.
export const CHECK_TOKENS = /expect\(|\bassert(?:\.[A-Za-z_$][\w$]*){0,3}\s*\(|\bcheck |\bgolden |\bsettle |\btwins\b/g;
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
  // ANY change, a widening too: coverage passes when any test-set file changed, so a wider set can silence it. An entry
  // suiteEntry cannot read matches nothing and is flagged on every commit until it is gone, as an off-root `features` is.
  const sf = get(b, 'proof.suiteFiles');
  const unread = Array.isArray(sf) && sf.some((p) => typeof p === 'string' && p && suiteEntry(p) === null);
  if (unread || JSON.stringify(get(a, 'proof.suiteFiles')) !== JSON.stringify(sf)) f.push(at('self-disable', 'proof.suiteFiles'));
  if (shrank(get(a, 'changes.surfaces'), get(b, 'changes.surfaces'))) f.push(at('self-disable', 'changes.surfaces'));
  // Only the root inventory is watched (FIXED_TEST_SET, inventoryFindings) or read (coverage): unset or pointed elsewhere, per-area
  // coverage is off. A value left off the root (grandfathered, or kept after a waived move) is flagged on every commit until it is
  // the root; an empty one, the template's default, is unset.
  const offRoot = typeof b.features === 'string' && b.features !== '' && b.features !== INVENTORY_NAME;
  if (b.features !== INVENTORY_NAME && (offRoot || JSON.stringify(a.features) !== JSON.stringify(b.features))) f.push(at('self-disable', 'features'));
  return f;
}

/** The working coverage an e2e-features.json lists: one key per `working` feature, per test of one, and per area source. */
function coverageKeys(inv) {
  const keys = new Set();
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  for (const area of list(inv?.areas)) {
    // A source dropped narrows the changes that select the area's tests.
    for (const s of Array.isArray(area.sources) ? area.sources : []) if (typeof s === 'string' && s) keys.add(JSON.stringify([area.id, 'sources', s]));
    for (const ft of list(area.features)) {
      if (ft.status !== 'working') continue;
      keys.add(JSON.stringify([ft.id]));
      for (const t of list(ft.tests)) keys.add(JSON.stringify([ft.id, t.runner, t.file, t.grep ?? null]));
    }
  }
  return keys;
}

/** Removed coverage in e2e-features.json is the gate's own scope shrinking: self-disable. */
function inventoryFindings(base, head) {
  const a = blob(base, INVENTORY_NAME);
  if (a === null) return [];
  let was;
  try {
    was = coverageKeys(JSON.parse(a));
  } catch {
    return [];
  }
  const b = blob(head, INVENTORY_NAME);
  if (b === null) return [{ kind: 'self-disable', path: INVENTORY_NAME, line: 1 }];
  let now;
  try {
    now = coverageKeys(JSON.parse(b));
  } catch {
    throw new GateError(`${INVENTORY_NAME} at ${head} does not parse as JSON`);
  }
  const lost = [...was].find((k) => !now.has(k));
  if (lost === undefined) return [];
  const i = b.split('\n').findIndex((l) => l.includes(JSON.stringify(JSON.parse(lost)[0])));
  return [{ kind: 'self-disable', path: INVENTORY_NAME, line: i < 0 ? 1 : i + 1 }];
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
  const findings = [...configFindings(baseCfg, headCfg), ...inventoryFindings(base, head)];
  for (const c of changes) {
    if (classify(c.old, suite) !== 'test' && classify(c.path, suite) !== 'test') continue;
    if ([c.path, c.old].some((p) => p === CONFIG_NAME || p === INVENTORY_NAME)) continue;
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
export function statusPaths(extra = []) {
  const parts = git(['status', '--porcelain', '-z', '--untracked-files=normal', '--', ...extra]).split('\0');
  const out = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const e = parts[i++];
    out.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') out.push(parts[i++]);
  }
  return out;
}

/** The root e2e-features.json, parsed from `text`, or null: absent or not an inventory. */
function inventoryOf(text) {
  if (text === null) return null;
  try {
    const inv = JSON.parse(text);
    return inv && typeof inv === 'object' && Array.isArray(inv.areas) ? inv : null;
  } catch {
    return null;
  }
}

/** The tests of an area's `working` features, as { runner, file, grep? }. */
function areaTests(area) {
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  return list(area?.features)
    .filter((ft) => ft.status === 'working')
    .flatMap((ft) => (Array.isArray(ft.tests) ? ft.tests : []).map((t) => (typeof t === 'string' ? { runner: 'unknown', file: t } : t)))
    .filter((t) => t && typeof t.file === 'string' && t.file)
    .map((t) => ({ runner: typeof t.runner === 'string' ? t.runner : 'unknown', file: t.file, ...(typeof t.grep === 'string' && t.grep ? { grep: t.grep } : {}) }));
}

/** coverage with `features` set to the root: one finding per area whose sources changed and whose own tests did not. */
function areaCoverage(base, cfg, inv, args, opts) {
  const suite = suiteFilesOf(cfg);
  let changed;
  let matching;
  let later;
  if (opts.worktree) {
    // From the top, so pathspecs and ls-files paths are repository-relative, as git status's are.
    process.chdir(git(['rev-parse', '--show-toplevel']).trim());
    // Untracked files one by one: git status names a new folder as `dir/`, and a test inside it must count.
    const others = (s) => git(['ls-files', '-z', '--others', '--exclude-standard', '--', ...s]).split('\0').filter(Boolean);
    // Nothing under node_modules (vendored): an un-ignored one would put every file in the set.
    matching = (s) => [...new Set([...statusPaths(s).filter((p) => !p.endsWith('/')), ...others(s)])].filter((p) => !vendored(p));
    changed = new Set(matching([]));
    // Never through a symlink, as inventory.mjs reads it: null (a link, a FIFO, too big) is BASE's list alone.
    let text = null;
    try {
      text = regularText(INVENTORY_NAME);
    } catch {
      /* gone from the work tree: BASE's list alone */
    }
    later = inventoryOf(text);
  } else {
    const head = treeOf(args[1]);
    changed = new Set(changedPaths(base, head).flatMap((c) => [c.old, c.path]));
    matching = (s) => git(['diff', '--name-only', '-z', ...DIFF_FLAGS, base, head, '--', ...s]).split('\0').filter(Boolean);
    later = inventoryOf(blob(head, INVENTORY_NAME));
  }
  // Sources come from BASE only; HEAD may add tests to an area (a new test listed with the change), never move them out.
  const headAreas = new Map((later?.areas ?? []).filter((a) => a && typeof a === 'object').map((a) => [a.id, a]));
  const key = (t) => JSON.stringify([t.runner, t.file, t.grep ?? null]);
  const run = new Map();
  const claimed = new Set();
  const findings = [];
  for (const a of inv.areas) {
    if (!a || typeof a !== 'object') continue;
    const sources = Array.isArray(a.sources) ? a.sources.filter((s) => typeof s === 'string' && s) : [];
    if (!sources.length) continue; // an empty pathspec list would match every path
    const hit = matching(sources).filter((p) => changed.has(p));
    if (!hit.length) continue;
    for (const p of hit) claimed.add(p);
    const tests = [...new Map([...areaTests(a), ...areaTests(headAreas.get(a.id))].map((t) => [key(t), t])).values()];
    for (const t of tests) run.set(key(t), t);
    if (!tests.some((t) => changed.has(t.file))) findings.push({ kind: 'coverage', path: hit[0], line: 0, area: String(a.id), review: tests });
  }
  const surfaces = get(cfg, 'changes.surfaces');
  const specs = Array.isArray(surfaces) ? surfaces.filter((s) => typeof s === 'string' && s) : [];
  const outside = specs.length ? matching(specs).filter((p) => changed.has(p) && !claimed.has(p)) : [];
  if (outside.length && ![...changed].some((p) => classify(p, suite) === 'test')) findings.push({ kind: 'coverage', path: outside[0], line: 0 });
  if (!findings.length) return 0;
  const waived = trailers(opts.messageFile).has('no-test-needed');
  const out = findings.map(({ review, ...f }) => ({ ...f, ...(review ? { run: [...run.values()], review } : {}), ...(waived ? { waived: 'No-Test-Needed' } : {}) }));
  return emit(out);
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
  // Only the root inventory: a `features` value off the root is unset here, and loosen reports it (configFindings).
  const inv = cfg?.features === INVENTORY_NAME ? inventoryOf(blob(base, INVENTORY_NAME)) : null;
  if (inv) return areaCoverage(base, cfg, inv, args, opts);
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
