/**
 * playwright_mcp_migrate — move a project's own files off the pre-rename server name.
 *
 * After the rename (plan Stage 7), a project that still says `playwright-mcp`
 * is out of date in two ways: an `mcp__playwright-mcp…` tool name stops matching
 * (an agent's `tools:` line loses its web tools, a permission rule or hook
 * matcher no longer covers the server), and plain mentions (prose, the config
 * and cache paths, the source checkout) point at a name and folders the server
 * no longer writes. This finds every such mention in the project's LIVE files
 * and converts it, so plan → apply leaves the user nothing to do by hand.
 *
 * Rules, by the FORM of each occurrence (classifyLine):
 *   1. `mcp__playwright-mcp…` → `mcp__e2e-proof-mcp…`.
 *   2. the bare server name in prose, a table cell or a quote → `e2e-proof-mcp`.
 *   3. a path segment (`~/.config/playwright-mcp/`, `~/.cache/…`, a checkout) →
 *      the new segment: src/state-path.ts and src/secrets.ts write there now.
 *   4. a member of a regex alternation inside (…) or quotes (`(a|playwright-mcp)`)
 *      → the new name is ADDED beside the old, as hook matchers do. Beats 1-3.
 *   Left on purpose, each listed with its reason: upstream names (`.playwright-mcp/`
 *   output folder, `microsoft/playwright-mcp`, the `playwright-mcp@…` npm package;
 *   `@playwright/mcp`, `playwright-core` and "Playwright MCP" never match), the e2e
 *   slot folder (kept on the old name, src/state-path.ts), and a line that already
 *   names e2e-proof-mcp beside the old name (a rename note or a fallback list).
 *
 * Live files: CLAUDE.md, AGENTS.md, text files under .claude and .agents/skills
 * (markdown, scripts, a workforce bin/), .codex config, and the project's own
 * tests/ and e2e/ suites. History is not scanned (run records, worktrees, plans,
 * archives, personnel files, ledgers, backups); see skipped().
 *
 *   plan  (default) — return the table of file, line, old, new and a plan id.
 *                     Writes nothing and keeps no state: the id is a hash of the
 *                     root, every file's bytes and every edit.
 *   apply           — recompute the plan; refuse unless its id is the one shown
 *                     (so only what the user saw is applied, and a file changed
 *                     since is caught); back each file up beside itself, then
 *                     rename the new bodies into place, settings first. No git.
 *
 * A deny rule is never dropped or weakened: a settings file is rewritten only
 * when its parsed JSON after the edit equals convertSettings(before) exactly
 * (same lists, same lengths, same order, every old deny/ask kept beside its new
 * form). Renaming a deny DOES weaken it if the project still registers a server
 * named playwright-mcp (.mcp.json, .codex/config.toml), because that old server
 * keeps running unguarded, so such a registration is reported and blocks apply.
 * So does a mention inside a user's immutable workforce block (its words are
 * never rewritten). A workforce handbook whose stamped contract (## Procedure,
 * ## Verification, or a script its checks run) changes is listed so the skill
 * re-stamps it through the workforce's own authorized path; this tool never
 * writes a stamp.
 *
 * The token rename is the one scripts/merge-claude.mjs uses for hook matchers
 * (its MATCHER_RE): duplicated, not shared, because that file is a script outside
 * this rootDir. scripts/test-playwright-mcp-migrate.mjs runs both on the same vectors.
 *
 * Stdio only: it writes into the user's project. The handler refuses any other
 * surface itself; ALWAYS_DENIED in src/index.ts strips it from the HTTP tiers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ProofError, resolveProject } from '../proof.js';
import type { ToolContext } from '../tools.js';
import { parse as parseToml } from 'smol-toml';

const TOOL = 'playwright_mcp_migrate';
const OLD = 'playwright-mcp';
const NEW = 'e2e-proof-mcp';
const OLD_PREFIX = 'mcp__playwright-mcp';
const NEW_PREFIX = 'mcp__e2e-proof-mcp';
/** The old server name as a whole name: never mcp__playwright-mcp-x. */
const TOKEN_RE = /(^|[^A-Za-z0-9_-])mcp__playwright-mcp(?=$|__|[^A-Za-z0-9_-])/g;
const SHOWN_RE = /^mcp__playwright-mcp(__[A-Za-z0-9_*-]+)?/;
const MAX_BYTES = 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// Non-blocking open: a FIFO or device in place of a config file returns at once
// instead of hanging the call; the fd's fstat then refuses it.
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export const rename = (s: string): string => s.replace(TOKEN_RE, `$1${NEW_PREFIX}`);

/* ------------------------------------------------------------------ */
/* the form rules                                                      */
/* ------------------------------------------------------------------ */

/** Why an old name stays. Fixed wording: no text from the file is ever quoted. */
const KEEP = {
  upstreamDir: '`.playwright-mcp` is the upstream @playwright/mcp output folder (or a dotted key), not this server',
  upstreamRepo: 'microsoft/playwright-mcp is the upstream Microsoft project, not this server',
  npm: 'an npm package reference: playwright-mcp on npm is a different package (this server is @francis/e2e-proof-mcp), so it is never renamed',
  slot: 'the e2e slot is a machine-wide queue shared with playwright-mcp; kept on the old folder on purpose (src/state-path.ts)',
  beside: 'the line already names e2e-proof-mcp beside it (a rename note, a fallback list, or a pattern covering both)',
  pattern: 'kept beside the new name in a pattern, so both names match',
  guard: 'kept beside the new path in a guardrail: the server still reads the old folder as a fallback, so both stay guarded',
  sacred: "inside a user's immutable workforce block; its words are never rewritten",
  deny: 'a deny or ask rule keeps its old name beside the new one (the installer drops it once nothing registers playwright-mcp)',
  matcher: 'a hook matcher covers both names as old|new',
  consent: 'a project MCP server approval is never moved to another name; Claude Code asks about e2e-proof-mcp itself',
  link: 'a link is never written through; its target is converted where it lives',
} as const;
/** Why a name blocks apply instead: no safe edit exists, so the line must be made to cover both names first. */
const BLOCK = {
  matcher: 'matches on playwright-mcp in code; renaming it would stop matching the old name and keeping it would miss the new one',
  guard: 'names an old config/cache path in a guard script; the server still reads the old folder, so the script must cover both',
} as const;

type Kind = 'token' | 'name' | 'path' | 'pattern' | 'guard';
/** One change inside a line or string: `del` characters at `at` replaced by `ins`; `from` is the old name's index. */
interface Occ { at: number; del: number; ins: string; from: number; kind: Kind; shown: string; shownNew: string }
interface Kept { from: number; reason: string }
/** How to read a line: `code` for a script or test file, `guard` for a script under a bin/ or hooks/ folder. */
export interface LineCtx { code?: boolean; guard?: boolean; protective?: boolean }

const WORD = /[A-Za-z0-9_-]/;
/** The new name in its own right, not inside mcp__e2e-proof-mcp. */
const BARE_NEW_RE = /(^|[^A-Za-z0-9_-])e2e-proof-mcp(?![A-Za-z0-9_])/;
/** The e2e slot: …/e2e-slot or …/state after the name, or a state base before it (src/e2e-slot.ts slotDir). */
const SLOT_AFTER = /^(?:[\\/]state)?[\\/]e2e-slot(?![A-Za-z0-9_-])|^[\\/]state(?![A-Za-z0-9_-])|^['"]\s*,\s*(?:['"]state['"]|['"]e2e-slot['"])/;
const SLOT_BEFORE = /(?:(?:^|[\\/])state|XDG_STATE_HOME\}?|%LOCALAPPDATA%|LOCALAPPDATA\}?|AppData[\\/]Local)[\\/]$|\bstate\w*\s*,\s*['"]$/i;
/** An npm package reference: an install/run command, a module specifier, or a dependency key. */
const NPM_BEFORE = /(?:\b(?:npx|bunx|pnpx)|\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|remove|rm|uninstall|view|info|exec|dlx))\b[^\n|;&`]*\s$|(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|\bimport\s+)['"]$/;
const NPM_AFTER = /^['"]\s*:\s*['"](?:[\^~<>=*]|\d|latest|next|npm:|file:|git|https?:|workspace:)/;
/** A config/cache root just before the name: where secrets, sessions and profiles live. */
const ROOT_BEFORE = /(?:\.config|\.cache|XDG_(?:CONFIG|CACHE)_HOME\}?|%APPDATA%|APPDATA\}?|AppData[\\/]Roaming|Library[\\/](?:Caches|Application Support))[\\/]$/;
const PROTECTIVE = /\b(?:never|do not|don't|must not|deny|denied|refuse|block|forbid(?:den)?)\b/i;
/** A line of code that matches on text (bash, JS/TS, Python). */
const CODE_MATCH = /\b(?:grep|egrep|rg|pgrep|pkill|case|fnmatch)\b|\bRegExp\(|\.(?:test|match|matchAll|search|includes|indexOf|startsWith|endsWith|startswith|endswith)\(|\bre\.\w+\(|=~|==|!=|['"]\s+(?:not\s+)?in\s/;
const MEMBER_STOP = /[\s|()'"`,;{}<>]/;
const COMMENT = /^\s*(?:#|\/\/|\/?\*|"""|''')/;

/**
 * Every `playwright-mcp` in one line, as an edit, a reason to keep it, or a reason
 * it blocks apply. `addBeside: false` renames a pattern member in place: the NEW
 * form of a deny rule or matcher, whose old form the caller keeps whole beside it.
 */
export function classifyLine(line: string, addBeside = true, ctx: LineCtx = {}): { edits: Occ[]; kept: Kept[]; blocks: Kept[] } {
  const edits: Occ[] = [];
  const kept: Kept[] = [];
  const blocks: Kept[] = [];
  const beside = BARE_NEW_RE.test(line);
  for (let i = line.indexOf(OLD); i !== -1; i = line.indexOf(OLD, i + 1)) {
    const token = i >= 5 && line.startsWith('mcp__', i - 5);
    const start = token ? i - 5 : i;
    const before = start > 0 ? line[start - 1] : '';
    const prefix = line.slice(0, start);
    const after = line.slice(i + OLD.length);
    if (before && WORD.test(before)) continue; // part of another name
    if (token ? !/^($|__|[^A-Za-z0-9_-])/.test(after) : /^([A-Za-z0-9_]|-[A-Za-z0-9])/.test(after)) continue;
    const shown = token ? (SHOWN_RE.exec(line.slice(start))?.[0] ?? OLD_PREFIX) : OLD;
    const shownNew = token ? NEW_PREFIX + shown.slice(OLD_PREFIX.length) : NEW;
    if (token) {
      // Already paired with its new token on this line: renaming would only duplicate it.
      if (new RegExp(`(^|[^A-Za-z0-9_-])${shownNew.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_*-])`).test(line)) { kept.push({ from: i, reason: KEEP.beside }); continue; }
    } else {
      if (before === '.') { kept.push({ from: i, reason: KEEP.upstreamDir }); continue; }
      if (/microsoft\/$/i.test(line.slice(Math.max(0, i - 10), i))) { kept.push({ from: i, reason: KEEP.upstreamRepo }); continue; }
      if (SLOT_AFTER.test(after) || SLOT_BEFORE.test(prefix)) { kept.push({ from: i, reason: KEEP.slot }); continue; }
      if ((after.startsWith('@') && before !== '/') || NPM_BEFORE.test(prefix) || NPM_AFTER.test(after)) { kept.push({ from: i, reason: KEEP.npm }); continue; }
      if (beside) { kept.push({ from: i, reason: KEEP.beside }); continue; }
    }
    if (addBeside) {
      const p = patternEdit(line, start, i, ctx);
      if (p === 'kept') { kept.push({ from: i, reason: KEEP.pattern }); continue; }
      if (p) {
        edits.push({ at: p.at, del: 0, ins: p.ins, from: i, kind: 'pattern', shown, shownNew: `${shownNew} (added as |…; old kept)` });
        kept.push({ from: i, reason: KEEP.pattern });
        continue;
      }
    }
    const isPath = !token && (/[\\/]/.test(before) || /^[\\/]/.test(after));
    const isRoot = isPath && ROOT_BEFORE.test(prefix);
    const comment = COMMENT.test(line);
    if (addBeside && ctx.code && !comment && CODE_MATCH.test(line)) { blocks.push({ from: i, reason: BLOCK.matcher }); continue; }
    if (addBeside && isRoot && (PROTECTIVE.test(line) || ctx.protective || ctx.guard)) {
      if (ctx.code && !comment) { blocks.push({ from: i, reason: BLOCK.guard }); continue; }
      // Prose guardrail: the new path is added beside the old one (`old` or `new`).
      let ts = start;
      while (ts > 0 && !/[\s'"`(]/.test(line[ts - 1])) ts--;
      let te = i + OLD.length;
      while (te < line.length && !/[\s'"`),;]/.test(line[te])) te++;
      while (te > i + OLD.length && /[.:]/.test(line[te - 1])) te--;
      const tick = ts > 0 && line[ts - 1] === '`' && line[te] === '`';
      const fresh = line.slice(ts, i) + NEW + line.slice(i + OLD.length, te);
      edits.push({ at: tick ? te + 1 : te, del: 0, ins: ` or ${tick ? `\`${fresh}\`` : fresh}`, from: i, kind: 'guard', shown, shownNew: `${NEW} (added beside; old kept)` });
      kept.push({ from: i, reason: KEEP.guard });
      continue;
    }
    edits.push({ at: i, del: OLD.length, ins: NEW, from: i, kind: token ? 'token' : isPath ? 'path' : 'name', shown, shownNew });
  }
  return { edits, kept, blocks };
}

/**
 * A pattern member that gains the new name beside it: `(a|old)`, `'a|old'`, a
 * backticked matcher, a regex literal `/a|old/`, or a bash `=~ a|old`. Returns the
 * insertion, 'kept' when the group already names the new one, or null.
 */
function patternEdit(line: string, start: number, i: number, ctx: LineCtx): { at: number; ins: string } | 'kept' | null {
  const member = (end: number) => { const m = line.slice(start, end); const off = i - start; return `|${m.slice(0, off)}${NEW}${m.slice(off + OLD.length)}`; };
  // A regex literal: the member stops at `/`, the group is bounded by `/` on both sides.
  let le = i + OLD.length;
  while (le < line.length && !MEMBER_STOP.test(line[le]) && line[le] !== '/') le++;
  let ls = start;
  while (ls > 0 && !/[\s'"`(/]/.test(line[ls - 1])) ls--;
  let lge = le;
  while (lge < line.length && !/[\s'"`)/]/.test(line[lge])) lge++;
  if ((line[start - 1] === '|' || line[le] === '|') && ls > 0 && line[ls - 1] === '/' && line[lge] === '/' && /^[dgimsuyv]*(?:$|[^A-Za-z0-9_.~/-])/.test(line.slice(lge + 1))) {
    if (line.slice(ls, lge).includes(NEW)) return 'kept';
    return { at: le, ins: member(le) };
  }
  let end = i + OLD.length;
  while (end < line.length && !MEMBER_STOP.test(line[end])) end++;
  if (line[start - 1] !== '|' && line[end] !== '|') return null;
  // The group runs back to ( or a quote and on to ) or a quote. An unquoted shell
  // pipe (`grep x|head`) is not one; an unquoted bash `[[ $x =~ a|b ]]` in code is.
  let gs = start;
  while (gs > 0 && !/[\s'"`(]/.test(line[gs - 1])) gs--;
  let ge = end;
  while (ge < line.length && !/[\s'"`)]/.test(line[ge])) ge++;
  const bounded = gs > 0 && '(\'"`'.includes(line[gs - 1]) && ge < line.length && ')\'"`'.includes(line[ge]);
  const bashRe = !!ctx.code && /=~\s*$/.test(line.slice(0, gs)) && (ge === line.length || /[\s\]]/.test(line[ge]));
  if (!bounded && !bashRe) return null;
  if (line.slice(gs, ge).includes(NEW)) return 'kept';
  return { at: end, ins: member(end) };
}

/** classifyLine over a string that may hold several lines; offsets are into the whole string. */
function classifyText(s: string, addBeside = true, ctx: LineCtx = {}): { edits: Occ[]; kept: Kept[]; blocks: Kept[] } {
  const edits: Occ[] = [];
  const kept: Kept[] = [];
  const blocks: Kept[] = [];
  const lines = s.split('\n');
  // In prose a guardrail can wrap: the protective word is read over the whole list
  // item or paragraph, so a path on its continuation line is guarded too. Code keeps
  // the per-line reading (a guard script is protective as a whole: ctx.guard).
  const guarded = ctx.code ? lines.map(() => false) : protectiveBlocks(lines);
  let offset = 0;
  lines.forEach((line, n) => {
    const r = classifyLine(line, addBeside, guarded[n] ? { ...ctx, protective: true } : ctx);
    for (const e of r.edits) edits.push({ ...e, at: e.at + offset, from: e.from + offset });
    for (const k of r.kept) kept.push({ ...k, from: k.from + offset });
    for (const b of r.blocks) blocks.push({ ...b, from: b.from + offset });
    offset += line.length + 1;
  });
  return { edits, kept, blocks };
}

const ITEM_START = /^\s*(?:[-*+]|\d+[.)])\s/;
/** Per line: does its list item (with its indented continuation) or paragraph (to the next blank line) carry a protective word? */
function protectiveBlocks(lines: string[]): boolean[] {
  const out = lines.map(() => false);
  let start = 0;
  const close = (end: number) => {
    if (lines.slice(start, end).some((l) => PROTECTIVE.test(l))) for (let k = start; k < end; k++) out[k] = true;
  };
  lines.forEach((line, n) => {
    // A list item continues only on indented lines; a paragraph runs to the next blank line.
    const itemEnds = ITEM_START.test(lines[start]) && !/^\s/.test(line);
    if (n > start && (!line.trim() || ITEM_START.test(line) || !lines[n - 1].trim() || itemEnds)) { close(n); start = n; }
  });
  close(lines.length);
  return out;
}

const applyOcc = (s: string, edits: { at: number; del: number; ins: string }[]) =>
  [...edits].sort((x, y) => y.at - x.at).reduce((t, e) => t.slice(0, e.at) + e.ins + t.slice(e.at + e.del), s);

/**
 * Decoded strings: a hook matcher is a regex, so `playwright\-mcp` (an escaped
 * hyphen) is the same server name. Same pattern as scripts/merge-claude.mjs MATCHER_RE.
 */
const OLD_DECODED = /(^|[^A-Za-z0-9_-])mcp__playwright\\?-mcp(?=$|__|[^A-Za-z0-9_-])/g;
/** A settings string converted in place (allow, keys, other values): patterns gain the new name beside the old. */
export const convertString = (s: string): string => { const t = s.replace(OLD_DECODED, `$1${NEW_PREFIX}`); return applyOcc(t, classifyText(t).edits); };
/** The new form of a deny/ask rule or a hook matcher: every name renamed, nothing added beside. */
export const renameString = (s: string): string => { const t = s.replace(OLD_DECODED, `$1${NEW_PREFIX}`); return applyOcc(t, classifyText(t, false).edits); };

/* ------------------------------------------------------------------ */
/* where to look                                                       */
/* ------------------------------------------------------------------ */

const SETTINGS_RE = /^\.claude\/settings[^/]*\.json$/;
const CODE_EXT = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.sh', '.bash']);
const TEXT_EXT = new Set(['.md', '.py', '.js', '.mjs', '.cjs', '.ts', '.mts', '.sh', '.bash', '.yaml', '.yml']);
const SUITE_EXT = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs', '.md']);

/** Root-relative (posix) path → in scope? */
function inScope(rel: string): boolean {
  const ext = path.posix.extname(rel);
  if (rel === 'CLAUDE.md' || rel === 'AGENTS.md') return true;
  if (SETTINGS_RE.test(rel) || rel === OWNED) return true;
  if (rel.startsWith('.claude/') || rel.startsWith('.agents/skills/')) {
    if (TEXT_EXT.has(ext)) return true;
    // A workforce or skill bin/ script with no extension (a shebang file).
    return ext === '' && path.posix.basename(path.posix.dirname(rel)) === 'bin';
  }
  if (rel.startsWith('.codex/')) return ext === '.toml' || ext === '.json';
  if (rel.startsWith('tests/') || rel.startsWith('e2e/')) return SUITE_EXT.has(ext);
  return false;
}

/** History, never scanned: kept as written, listed once by class in the plan. */
const HISTORY = ['.claude/workforce/work/', '.claude/worktrees/', '.claude/plans/', '.claude/workforce/reports-archive/',
  '.claude/workforce/retired/', '.claude/workforce/telemetry/', '.claude/workforce/issues/', '.claude/workforce/carried-memory/'];
const NOT_SCANNED = 'run records (.claude/workforce/work, telemetry, retired, reports-archive, issues, carried-memory), .claude/worktrees, .claude/plans, ' +
  'generated JSON records (census.json and the like; settings files and .settings-owned.json are converted), ' +
  'workforce staging undo trees, personnel files, ledgers, jobs, backups (*.bak, *.orig, *.wf-bak, backup*), and in tests/ and e2e/: ' +
  'node_modules, test-results, playwright-report and saved logins (.auth, storage state; never read)';

/** Whole-segment skips: history, dependencies, backups, run records, ledgers, personnel files, test output, saved logins. */
function skipped(rel: string): boolean {
  if (HISTORY.some((h) => rel.startsWith(h) || `${rel}/` === h)) return true;
  if (/^\.claude\/workforce\/staging\/[^/]+\/tree(\/|$)/.test(rel)) return true;
  const segs = rel.split('/');
  const base = segs[segs.length - 1];
  if (base.endsWith('.bak') || base.endsWith('.orig') || base.endsWith('.wf-bak') || /ledger.*\.jsonl$/i.test(base)) return true;
  if (/storage-?state/i.test(base)) return true;
  return segs.some((s) => s === '.git' || s === 'node_modules' || s === 'jobs' || s === 'ledger' ||
    s === 'ledgers' || s === 'personnel' || /backup/i.test(s) || s === 'test-results' || s === 'playwright-report' || s === '.auth');
}

const SCAN_DIRS = ['.claude', '.agents/skills', '.codex', 'tests', 'e2e'];

interface Found { files: string[]; links: { rel: string; target: string; inside: boolean }[] }

/** lstat walk of the scan dirs plus the root files; never follows a link. */
function walk(root: string): Found {
  const found: Found = { files: [], links: [] };
  const visit = (rel: string) => {
    if (skipped(rel)) return;
    const abs = path.join(root, rel);
    let st: fs.Stats;
    try { st = fs.lstatSync(abs); } catch { return; }
    if (st.isSymbolicLink()) {
      if (!inScope(rel)) return;
      let target = '';
      try { target = fs.realpathSync(abs); } catch { /* dangling */ }
      found.links.push({ rel, target, inside: !!target && (target + path.sep).startsWith(root + path.sep) });
      return;
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) visit(`${rel}/${name}`);
      return;
    }
    if (st.isFile() && inScope(rel)) found.files.push(rel);
  };
  for (const f of ['CLAUDE.md', 'AGENTS.md']) visit(f);
  for (const d of SCAN_DIRS) visit(d);
  return found;
}

/* ------------------------------------------------------------------ */
/* the plan                                                            */
/* ------------------------------------------------------------------ */

/** One change: shown as line/old/new; applied as `del` characters at `at` replaced by `ins`. */
interface Edit { line: number; offset: number; old: string; new: string; where?: string; at: number; del: number; ins: string }
interface FilePlan { rel: string; sha: string; edits: Edit[] }
interface Plan {
  id: string;
  root: string;
  files: FilePlan[];
  kept: { rel: string; line: number; reason: string }[];
  blocking: string[];
  skippedFiles: string[];
  links: string[];
  stamps: string[];
}

function readFile(abs: string): Buffer {
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ProofError('not a regular file');
    if (st.size > MAX_BYTES) throw new ProofError(`over ${MAX_BYTES} bytes`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** For a yes/no detection only: read THROUGH a link, non-blocking, a regular file under the cap, or throw. */
function readThrough(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) throw new ProofError('not a regular file under the size cap');
    return fs.readFileSync(fd).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Paths as shown: control characters out, length bounded. */
export const shownPath = (p: string) => p.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, 300);

/** Where a string sits in a settings file, as a FIXED label: never the file's own key text. */
type Place = 'permissions.allow' | 'permissions.deny' | 'permissions.ask' | 'hooks matcher' | 'key' | 'value';
interface Spot { place: Place; s: string; list?: unknown[]; top?: string | number }

function placeOf(at: (string | number)[]): Place {
  if (at.length === 3 && at[0] === 'permissions' && typeof at[2] === 'number' && (at[1] === 'allow' || at[1] === 'deny' || at[1] === 'ask'))
    return `permissions.${at[1]}`;
  if (at.length === 4 && at[0] === 'hooks' && typeof at[2] === 'number' && at[3] === 'matcher') return 'hooks matcher';
  return 'value';
}

/** Every string (keys first, in document order) under a parsed JSON value, with its place. */
function spots(v: unknown, at: (string | number)[], out: Spot[], parent?: unknown[]): void {
  if (typeof v === 'string') out.push({ place: placeOf(at), s: v, list: parent, top: at[0] });
  else if (Array.isArray(v)) v.forEach((x, i) => spots(x, [...at, i], out, v));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) { out.push({ place: 'key', s: k }); spots(x, [...at, k], out); }
}

/**
 * What a settings file must parse to after the conversion (exported for the tests):
 * every allow rule converted in place, every deny/ask rule KEPT with its new
 * form added right after it (unless already listed), and every hook matcher made
 * `old|new`. Every other key and string keeps its form: a hook command or other
 * value naming the old server blocks apply instead (planSettings), because a guard
 * there would lose the old folder it guards, and a project-server approval
 * (enabledMcpjsonServers and the like) is never moved to another name. The tool cannot see the user-scope registrations in ~/.claude.json,
 * so it never removes a rule that guards the old server; the installer, which
 * can, removes the old rule once nothing registers it.
 */
export function convertSettings(v: unknown, at: (string | number)[] = []): unknown {
  if (typeof v === 'string') {
    const place = placeOf(at);
    if (place === 'permissions.allow') return convertString(v);
    if (place !== 'hooks matcher') return v; // a hook command or any other value is never renamed in place
    const n = renameString(v);
    return n === v || v.includes(NEW) ? v : `${v}|${n}`;
  }
  if (Array.isArray(v)) {
    const p = at.length === 2 && at[0] === 'permissions' ? at[1] : null;
    if (p !== 'deny' && p !== 'ask') return v.map((x, i) => convertSettings(x, [...at, i]));
    const out: unknown[] = [];
    for (const r of v) {
      out.push(r);
      if (typeof r !== 'string') continue;
      const n = renameString(r);
      if (n !== r && !v.includes(n) && !out.includes(n)) out.push(n);
    }
    return out;
  }
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, convertSettings(x, [...at, k])]));
  return v;
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The deny-preservation check for a settings file, before anything is written:
 * returns why the edit is unsafe, or null. The text after must parse to exactly
 * convertSettings(before): no rule dropped, moved between lists or reordered, and
 * every old deny/ask still there beside its new form. Fixed wording only: no key
 * or value from the file is quoted. Exported for the tests.
 */
export function settingsEditRefusal(before: string, after: string): string | null {
  let a: unknown;
  let b: unknown;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return 'not valid JSON'; }
  const pa = isObject(a) && isObject(a.permissions) ? a.permissions : {};
  const pb = isObject(b) && isObject(b.permissions) ? b.permissions : {};
  for (const list of ['deny', 'ask'] as const) {
    const x = Array.isArray(pa[list]) ? (pa[list] as unknown[]) : [];
    const y = Array.isArray(pb[list]) ? (pb[list] as unknown[]) : [];
    let j = 0;
    for (const r of x) { while (j < y.length && y[j] !== r) j++; if (j++ >= y.length) return `permissions.${list} would lose or reorder a rule`; }
    if (x.some((r) => typeof r === 'string' && renameString(r) !== r && !y.includes(renameString(r))))
      return `permissions.${list} would not carry a rule's new name`;
  }
  if (!deepEqual(b, convertSettings(a)))
    return 'the edit would not match the expected conversion (an escaped name, or a form this cannot rewrite)';
  return null;
}

/** The closing quote of the JSON string literal that `at` sits inside. */
function literalEnd(text: string, at: number): number {
  let i = at;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i;
}

const applyEdits = (text: string, edits: Edit[]) => applyOcc(text, edits);

/** The next step for a project that still registers the old server. Never done here: a project file is often committed. */
const REG_NEXT = ' (it is a dead entry once the e2e-proof-mcp installer has run: re-run the installer, which registers e2e-proof-mcp for your account, then delete that playwright-mcp entry from the project file, and plan again)';

/** True when a parsed Codex config registers a server named playwright-mcp. */
function codexRegisters(text: string): boolean | null {
  try {
    const cfg = parseToml(text) as Record<string, unknown>;
    return isObject(cfg.mcp_servers) && Object.hasOwn(cfg.mcp_servers, 'playwright-mcp');
  } catch {
    return null;
  }
}

/** Line number (1-based) of each offset, by a sorted list of line starts. */
function lineAt(text: string): (at: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (at) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}

/** A user's immutable workforce block: the marker grammar wf-stamp and wf-protect-directives read (column 0). */
const SACRED_RE = /^<!--\s*origin:\s*user\b[^>]*immutable:\s*true[^>]*-->$[\s\S]*?^<!--\s*\/origin\s*-->$/gm;
/** A handbook section (line-anchored), to the next `## ` heading or the end: the wf-stamp section() grammar. */
const sectionRanges = (text: string, heading: string): [number, number][] =>
  [...text.matchAll(new RegExp(`^${heading}[ \\t]*[^\\n]*$[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'gm'))].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]);
const HANDBOOK_RE = /^\.claude\/(agents|workforce\/staging\/agents)\/[^/]+\.md$/;

/** The edits and kept names for one non-settings text, with sacred-block mentions blocking. */
function planText(rel: string, text: string, plan: Plan): Edit[] {
  const at = lineAt(text);
  const base = path.posix.basename(rel);
  const ext = path.posix.extname(rel);
  const guard = /(^|\/)(bin|hooks)\//.test(rel);
  const ctx: LineCtx = { code: CODE_EXT.has(ext) || (ext === '' && guard) || rel.startsWith('.claude/hooks/'), guard: guard && base !== 'README.md' && ext !== '.md' };
  const { edits: occ, kept, blocks } = classifyText(text, true, ctx);
  for (const b of blocks) plan.blocking.push(`${shownPath(rel)} line ${at(b.from)} ${b.reason}. Make that line cover both names (keep playwright-mcp and add e2e-proof-mcp), then plan again`);
  const sacred = rel.endsWith('.md') ? [...text.matchAll(SACRED_RE)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length]) : [];
  const inSacred = (i: number) => sacred.some(([s, e]) => i >= s && i < e);
  const edits: Edit[] = [];
  for (const o of occ) {
    if (inSacred(o.from)) {
      plan.blocking.push(`${shownPath(rel)} line ${at(o.from)} names playwright-mcp ${KEEP.sacred}. Ask the user to amend that block through /workforce amend, then plan again`);
      continue;
    }
    edits.push({ line: at(o.from), offset: o.from, old: o.shown, new: o.shownNew, where: o.kind === 'token' ? undefined : o.kind, at: o.at, del: o.del, ins: o.ins });
  }
  for (const k of kept) plan.kept.push({ rel, line: at(k.from), reason: k.reason });
  if (rel.endsWith('.md')) for (const e of repairEdits(text)) if (!inSacred(e.at)) edits.push({ ...e, line: at(e.at) });
  return edits;
}

/** One of e2e-proof-mcp's own names, exactly: what a repair may collapse. Never another server's. */
const OWN_NAME = /^mcp__e2e-proof-mcp(?:__[A-Za-z0-9_*-]+)?$/;
/** The old build's self-reference once both names are the same: "`X`, or with `X` (the same server under its earlier name)". */
const SELF_REF_RE = /`(mcp__e2e-proof-mcp(?:__[A-Za-z0-9_*-]+)?)`(, or with `\1` \(the same server under its earlier name\))/g;

/**
 * Repair what an earlier build of this tool left in a markdown file, so a re-run
 * leaves nothing extra: an exact duplicate of one of e2e-proof-mcp's own names in a
 * frontmatter `tools:` or `disallowedTools:` line (the later copy goes, every other
 * entry stays in place), and the self-referential "or with the same name (the same
 * server under its earlier name)" clause when both names are byte-identical. A pair
 * that still differs is the rename or add-beside case, never a collapse. Settings
 * files never reach this: a deny/ask list keeps old and new by design.
 */
function repairEdits(text: string): Omit<Edit, 'line'>[] {
  const out: Omit<Edit, 'line'>[] = [];
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (fm) {
    let offset = fm[0].indexOf(fm[1]);
    for (const line of fm[1].split('\n')) {
      const m = /^((?:tools|disallowedTools):[ \t]*)(.*?)\r?$/.exec(line);
      if (m && !m[2].startsWith('[')) {
        const seen = new Set<string>();
        let pos = offset + m[1].length;
        m[2].split(',').forEach((raw, k) => {
          const name = raw.trim();
          if (k > 0 && OWN_NAME.test(name) && seen.has(name))
            out.push({ offset: pos - 1, old: name, new: '(removed: listed twice)', where: 'duplicate', at: pos - 1, del: raw.length + 1, ins: '' });
          seen.add(name);
          pos += raw.length + 1;
        });
      }
      offset += line.length + 1;
    }
  }
  for (const m of text.matchAll(SELF_REF_RE)) {
    const at = (m.index ?? 0) + m[1].length + 2;
    out.push({ offset: at, old: m[1], new: '(clause removed: both names are now the same)', where: 'duplicate', at, del: m[2].length, ins: '' });
  }
  return out;
}

/** The edits for a settings file, or null when it must be left (the reason is already recorded). */
function planSettings(rel: string, text: string, plan: Plan): Edit[] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    if (text.includes('playwright')) plan.blocking.push(`${shownPath(rel)} is not valid JSON and names playwright-mcp; fix the JSON, then plan again`);
    return null;
  }
  const at = lineAt(text);
  // Pair each raw `playwright-mcp` in the text with the decoded string it sits in (document order).
  const found: Spot[] = [];
  spots(parsed, [], found);
  const owners = found.flatMap((sp) => {
    const out: { sp: Spot; d: number; first: boolean }[] = [];
    for (let d = sp.s.indexOf(OLD); d !== -1; d = sp.s.indexOf(OLD, d + 1)) out.push({ sp, d, first: out.length === 0 });
    return out;
  });
  const raw: number[] = [];
  for (let r = text.indexOf(OLD); r !== -1; r = text.indexOf(OLD, r + 1)) raw.push(r);
  const edits: Edit[] = [];
  const added = new Map<unknown[], string[]>();
  if (raw.length === owners.length) {
    const inPlace = new Map<Spot, ReturnType<typeof classifyText>>();
    raw.forEach((r, i) => {
      const { sp, d, first } = owners[i];
      const line = at(r);
      const shown = (sp.s.startsWith('mcp__', d - 5) && d >= 5) ? (SHOWN_RE.exec(sp.s.slice(d - 5))?.[0] ?? OLD_PREFIX) : OLD;
      const shownNew = shown.startsWith('mcp__') ? NEW_PREFIX + shown.slice(OLD_PREFIX.length) : NEW;
      const base = { line, offset: r, old: shown, where: sp.place };
      if (sp.place === 'permissions.deny' || sp.place === 'permissions.ask') {
        const n = renameString(sp.s);
        if (n === sp.s) return;
        plan.kept.push({ rel, line, reason: KEEP.deny });
        if (!first) return;
        const list = sp.list ?? [];
        const seen = added.get(list) ?? [];
        if (list.includes(n) || seen.includes(n)) return;
        added.set(list, [...seen, n]);
        edits.push({ ...base, new: `${shownNew} (added; old kept)`, at: literalEnd(text, r) + 1, del: 0, ins: `, ${JSON.stringify(n)}` });
      } else if (sp.place === 'hooks matcher') {
        const n = renameString(sp.s);
        if (n === sp.s) return;
        plan.kept.push({ rel, line, reason: KEEP.matcher });
        if (!first || sp.s.includes(NEW)) return;
        edits.push({ ...base, new: `${shownNew} (added as |…; old kept)`, at: literalEnd(text, r), del: 0, ins: JSON.stringify(`|${n}`).slice(1, -1) });
      } else if (sp.place !== 'permissions.allow') {
        if (convertString(sp.s) === sp.s && renameString(sp.s) === sp.s) return;
        if (typeof sp.top === 'string' && CONSENT.has(sp.top)) { plan.kept.push({ rel, line, reason: KEEP.consent }); return; }
        if (!first) return;
        plan.blocking.push(`${shownPath(rel)} line ${line} names playwright-mcp in a hook command, key or other setting that is not a permission rule or matcher; a guard there is never renamed in place. Make it cover both names (keep the old form and add the e2e-proof-mcp one), then plan again`);
      } else {
        if (!inPlace.has(sp)) inPlace.set(sp, classifyText(sp.s));
        const c = inPlace.get(sp)!;
        for (const k of c.kept) if (k.from === d) plan.kept.push({ rel, line, reason: k.reason });
        for (const o of c.edits) if (o.from === d)
          edits.push({ ...base, old: o.shown, new: o.shownNew, where: o.kind === 'token' || o.kind === 'name' ? sp.place : `${sp.place} ${o.kind}`, at: r + (o.at - d), del: o.del, ins: o.ins });
      }
    });
  }
  const after = applyEdits(text, edits);
  const refusal = edits.length || !deepEqual(parsed, convertSettings(parsed)) ? settingsEditRefusal(text, after) : null;
  if (refusal) { plan.blocking.push(`${shownPath(rel)}: ${refusal}; it was not changed`); return null; }
  return edits;
}

/**
 * `.claude/workforce/.settings-owned.json` records which settings rows the workforce
 * added. An allow row is renamed in settings, so its record is renamed with it; a
 * deny/ask row is kept in settings beside its new form, so its record stays as is.
 */
const OWNED = '.claude/workforce/.settings-owned.json';
/** Project MCP server approvals in a settings file: never carried to another name. */
const CONSENT = new Set(['enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers']);
const ownedExpected = (v: unknown): unknown => isObject(v)
  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'permissions.allow' && Array.isArray(x) ? x.map((r) => typeof r === 'string' ? convertString(r) : r) : x]))
  : v;
function planOwned(rel: string, text: string, plan: Plan): Edit[] | null {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    plan.blocking.push(`${shownPath(rel)} is not valid JSON and names playwright-mcp; fix the JSON, then plan again`);
    return null;
  }
  const at = lineAt(text);
  const found: Spot[] = [];
  spots(parsed, [], found);
  const owners = found.flatMap((sp) => {
    const out: { sp: Spot; d: number }[] = [];
    for (let d = sp.s.indexOf(OLD); d !== -1; d = sp.s.indexOf(OLD, d + 1)) out.push({ sp, d });
    return out;
  });
  const raw: number[] = [];
  for (let r = text.indexOf(OLD); r !== -1; r = text.indexOf(OLD, r + 1)) raw.push(r);
  const edits: Edit[] = [];
  if (raw.length === owners.length) raw.forEach((r, i) => {
    const { sp, d } = owners[i];
    const line = at(r);
    if (sp.place === 'key' || sp.top !== 'permissions.allow') { plan.kept.push({ rel, line, reason: 'the workforce record of a rule it added; that rule is kept in settings, so its record is too' }); return; }
    const c = classifyText(sp.s);
    for (const k of c.kept) if (k.from === d) plan.kept.push({ rel, line, reason: k.reason });
    for (const o of c.edits) if (o.from === d)
      edits.push({ line, offset: r, old: o.shown, new: o.shownNew, where: 'workforce-owned allow', at: r + (o.at - d), del: o.del, ins: o.ins });
  });
  let after: unknown = null;
  try { after = JSON.parse(applyEdits(text, edits)); } catch { /* refused below */ }
  if (!deepEqual(after, ownedExpected(parsed))) {
    plan.blocking.push(`${shownPath(rel)}: the edit would not match the expected conversion (an escaped name, or a form this cannot rewrite); it was not changed`);
    return null;
  }
  return edits;
}

function planFile(root: string, rel: string, plan: Plan, texts: Map<string, string>): void {
  const isCodexToml = rel.startsWith('.codex/') && rel.endsWith('.toml');
  let bytes: Buffer;
  try { bytes = readFile(path.join(root, rel)); } catch (err) {
    plan.skippedFiles.push(`${shownPath(rel)}: ${err instanceof ProofError ? err.message : 'unreadable'}`);
    if (isCodexToml) plan.blocking.push(`${shownPath(rel)} cannot be read, so it may register playwright-mcp`);
    return;
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    plan.skippedFiles.push(`${shownPath(rel)}: not valid UTF-8`);
    if (isCodexToml) plan.blocking.push(`${shownPath(rel)} cannot be read, so it may register playwright-mcp`);
    return;
  }
  if (HANDBOOK_RE.test(rel)) texts.set(rel, text);
  if (isCodexToml) {
    const reg = codexRegisters(text);
    if (reg) plan.blocking.push(`${shownPath(rel)} registers a server named playwright-mcp${REG_NEXT}`);
    else if (reg === null && text.includes('playwright-mcp')) plan.blocking.push(`${shownPath(rel)} cannot be parsed and names playwright-mcp`);
  }
  // A settings file is checked parsed too: an escaped name (\u002d) is not in the raw text.
  if (!text.includes(OLD) && !(SETTINGS_RE.test(rel) && text.includes('playwright')) && !(rel.endsWith('.md') && text.includes(NEW_PREFIX))) return;
  const edits = SETTINGS_RE.test(rel) ? planSettings(rel, text, plan) : rel === OWNED ? planOwned(rel, text, plan) : planText(rel, text, plan);
  if (edits?.length) plan.files.push({ rel, sha: sha(bytes), edits });
}

/**
 * Workforce handbooks whose stamped contract this plan changes: an edit inside
 * `## Procedure` or `## Verification` of a handbook carrying `contract-stamp:`, or
 * an edit to a file a handbook's `## Verification` names (a check script). Listed
 * only; the skill re-stamps them through the workforce's own authorized path.
 */
function touchedStamps(root: string, plan: Plan, texts: Map<string, string>): string[] {
  if (!fs.existsSync(path.join(root, '.claude', 'workforce'))) return [];
  const out = new Set<string>();
  const stamped = [...texts].filter(([, t]) => /contract-stamp:/.test(t));
  for (const f of plan.files) {
    const t = texts.get(f.rel);
    if (t && /contract-stamp:/.test(t)) {
      const ranges = [...sectionRanges(t, '## Procedure'), ...sectionRanges(t, '## Verification')];
      if (f.edits.some((e) => ranges.some(([s, en]) => e.offset >= s && e.offset < en))) out.add(f.rel);
    }
    if (f.rel.endsWith('.md')) continue;
    for (const [hb, ht] of stamped)
      if (sectionRanges(ht, '## Verification').some(([s, en]) => ht.slice(s, en).includes(f.rel))) out.add(hb);
  }
  // A staged draft is stamped only while no handbook of its name is registered (wf-stamp select_targets).
  const registered = (rel: string) => rel.startsWith('.claude/workforce/staging/') && fs.existsSync(path.join(root, '.claude', 'agents', path.posix.basename(rel)));
  return [...out].filter((r) => !registered(r)).sort();
}

/** Build the plan for a resolved root. Reads only; writes nothing. */
export function buildPlan(root: string): Plan {
  const plan: Plan = { id: '', root, files: [], kept: [], blocking: [], skippedFiles: [], links: [], stamps: [] };
  const found = walk(root);
  const texts = new Map<string, string>();
  for (const rel of found.files) planFile(root, rel, plan, texts);
  for (const l of found.links) {
    // A link is never written through. One whose target is scanned anyway is
    // covered there; any other that names the old server is listed as left.
    const targetRel = l.inside ? path.relative(root, l.target).split(path.sep).join('/') : '';
    if (l.rel.startsWith('.codex/') && l.rel.endsWith('.toml')) {
      // Registration detection reads THROUGH the link (a yes/no, nothing written); unreadable blocks.
      let reg: boolean | null = null;
      try { reg = codexRegisters(readThrough(l.target)); } catch { /* unreadable: blocks below */ }
      if (reg !== false) plan.blocking.push(`${shownPath(l.rel)} ${reg ? `registers a server named playwright-mcp${REG_NEXT}` : 'cannot be read or parsed, so it may register playwright-mcp'}`);
    }
    if (l.inside && found.files.includes(targetRel)) continue;
    if (!l.inside) { plan.links.push(`${shownPath(l.rel)} is a link to outside the project, not read; it is converted where it lives, not here`); continue; }
    let names = false;
    try { names = readFile(l.target).toString('utf8').includes(OLD); } catch { /* unreadable */ }
    if (names) plan.links.push(`${shownPath(l.rel)} is a link to ${shownPath(targetRel)}, which is not scanned (${KEEP.link})`);
  }
  // .mcp.json is read THROUGH a link for this yes/no (nothing is written to it), and
  // one that exists but cannot be read or parsed blocks: unproven is not clean.
  const mcpFile = path.join(root, '.mcp.json');
  let present = true;
  try { fs.lstatSync(mcpFile); } catch { present = false; }
  if (present) {
    let mcp: unknown;
    let ok = false;
    try {
      mcp = JSON.parse(readThrough(mcpFile));
      ok = true;
    } catch { /* blocks below */ }
    if (!ok) plan.blocking.push('.mcp.json cannot be read or parsed, so it may register playwright-mcp');
    else if (isObject(mcp) && isObject(mcp.mcpServers) && Object.hasOwn(mcp.mcpServers, 'playwright-mcp'))
      plan.blocking.push(`.mcp.json registers a server named playwright-mcp${REG_NEXT}`);
  }
  plan.blocking.sort();
  plan.stamps = touchedStamps(root, plan, texts);
  const files = plan.files.map((f) => ({ rel: f.rel, sha: f.sha, edits: f.edits.map(({ line, offset, old, new: n, at, del, ins }) => ({ line, offset, old, new: n, at, del, ins })) }));
  plan.id = sha(JSON.stringify({ v: 2, root, files, blocking: plan.blocking })).slice(0, 16);
  return plan;
}

const editCount = (p: Plan) => p.files.reduce((n, f) => n + f.edits.length, 0);

const stampLine = (p: Plan) => p.stamps.length
  ? ['', 'Workforce contract stamps the skill will refresh (no user action; this tool never writes a stamp):',
    ...p.stamps.map((s) => `- ${shownPath(path.posix.basename(s, '.md'))} (${shownPath(s)})`)]
  : [];

/** The kept names, grouped by reason, each with its file:line list (bounded). */
function keptLines(p: Plan): string[] {
  if (!p.kept.length) return [];
  const by = new Map<string, string[]>();
  for (const k of p.kept) {
    const refs = by.get(k.reason) ?? [];
    const ref = `${shownPath(k.rel)}:${k.line}`;
    if (!refs.includes(ref)) refs.push(ref);
    by.set(k.reason, refs);
  }
  const out = ['', 'Left on purpose (no action needed): each still says playwright-mcp, for the reason given.'];
  for (const [reason, refs] of by) out.push(`- ${reason}: ${refs.slice(0, 40).join(', ')}${refs.length > 40 ? `, and ${refs.length - 40} more` : ''}`);
  return out;
}

export function renderPlan(p: Plan, projectArg?: string): string {
  const out: string[] = [];
  const n = editCount(p);
  if (n === 0) out.push(`${TOOL}: nothing to convert in ${shownPath(p.root)}.`);
  else {
    out.push(`${TOOL} plan ${p.id} for ${shownPath(p.root)}: ${n} change(s) in ${p.files.filter((f) => f.edits.length).length} file(s). Nothing has been written.`, '');
    out.push('| file | line | old | new |', '|---|---|---|---|');
    for (const f of p.files) for (const e of f.edits)
      out.push(`| ${shownPath(f.rel)} | ${e.line} | ${e.where ? `${e.where}: ` : ''}${e.old} | ${e.new} |`);
  }
  if (p.blocking.length)
    out.push('', 'BLOCKS APPLY: renaming now could leave the old server unguarded or rewrite words that must not change. Resolve each, then plan again:', ...p.blocking.map((b) => `- ${b}`));
  if (n) out.push(...stampLine(p));
  out.push(...keptLines(p));
  if (p.links.length) out.push('', 'Links (never written through):', ...p.links.map((l) => `- ${l}`));
  if (p.skippedFiles.length) out.push('', 'Not read (not a regular UTF-8 text file under the size cap):', ...p.skippedFiles.map((s) => `- ${s}`));
  out.push('', `Not scanned (history, kept as written): ${NOT_SCANNED}.`);
  if (n && !p.blocking.length) {
    const proj = projectArg ? `, project: ${JSON.stringify(shownPath(projectArg))}` : '';
    out.push('', `Show the user this table. Only on their yes: ${TOOL}({mode: "apply", plan: "${p.id}"${proj}}). Each changed file is backed up beside itself; nothing is committed.`);
  }
  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* apply                                                               */
/* ------------------------------------------------------------------ */

const stamp = () => new Date().toISOString().replace(/[-:]/g, '');

/** Same backup name as scripts/config-io.mjs: <file>.e2e-proof-mcp-<stamp>[-n].bak, 0600, never overwritten. */
function writeBackup(abs: string, bytes: Buffer): string {
  const base = `${abs}.e2e-proof-mcp-${stamp()}`;
  for (let n = 0; ; n++) {
    const name = n === 0 ? `${base}.bak` : `${base}-${n}.bak`;
    try {
      fs.writeFileSync(name, bytes, { mode: 0o600, flag: 'wx' });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 1000) throw err;
    }
  }
}

/** A POSIX shell word: single-quoted, so nothing in it ($(…), backticks, quotes) is ever run. */
export const shellWord = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
const proofHelper = () => fileURLToPath(new URL('../migrate-restamp-proof.js', import.meta.url));

/**
 * In a workforce project, the one command the skill runs after apply (no user action):
 * it re-stamps only a handbook whose wf-stamp digest proves it moved by this migration alone
 * (src/migrate-restamp-proof.ts). Every value is single-quoted; no handbook name is printed.
 */
function proofLine(root: string, id: string): string[] {
  if (!fs.existsSync(path.join(root, '.claude', 'workforce'))) return [];
  return ['', 'Workforce stamps: run this now, with no prompt; it re-stamps only a handbook wf-stamp itself proves moved by this migration alone (stamp-OK at git HEAD, same digest after the conversion), and lists every other as left on purpose:',
    `node ${shellWord(shownPath(proofHelper()))} prove --project ${shellWord(shownPath(root))} --plan ${id} --wf-stamp <workforce bin>/wf-stamp --execute`];
}

/**
 * For src/migrate-restamp-proof.ts only: convert a SCRATCH copy in place with every
 * planned edit, blocked or not, so its stamped text can be compared byte for byte.
 * Never reachable from the tool handler, and never given a user's project.
 */
export function convertTreeForProof(root: string): void {
  const plan = buildPlan(root);
  for (const f of plan.files) {
    const abs = path.join(root, f.rel);
    fs.writeFileSync(abs, applyEdits(readFile(abs).toString('utf8'), f.edits));
  }
}

/** A handbook's stamped sections (the wf-stamp section() grammar), as the proof compares them. */
export function stampedSections(text: string): { procedure: string; verification: string } {
  const pick = (h: string) => sectionRanges(text, h).map(([s, e]) => text.slice(s, e)).join('');
  return { procedure: pick('## Procedure'), verification: pick('## Verification') };
}

export function applyPlan(root: string, id: string): string {
  const plan = buildPlan(root);
  if (editCount(plan) === 0) return `${TOOL}: nothing to convert in ${shownPath(root)}; nothing was written.`;
  if (plan.id !== id) throw new ProofError('the project changed since that plan (or the id is not its plan); nothing was written. Run plan again and show the user the new table.');
  if (plan.blocking.length) throw new ProofError(`refused: ${plan.blocking.join('; ')}. Nothing was written.`);
  // Settings with deny/ask rules first: the guard moves before the names it guards.
  const todo = plan.files.filter((f) => f.edits.length)
    .sort((a, b) => Number(SETTINGS_RE.test(b.rel)) - Number(SETTINGS_RE.test(a.rel)) || a.rel.localeCompare(b.rel));
  const staged: { abs: string; temp: string; backup: string; rel: string }[] = [];
  try {
    for (const f of todo) {
      const abs = path.join(root, f.rel);
      if (fs.realpathSync(path.dirname(abs)) !== path.dirname(abs)) throw new ProofError(`${shownPath(f.rel)}: a folder on its path is now a link; nothing was written.`);
      const bytes = readFile(abs);
      if (sha(bytes) !== f.sha) throw new ProofError(`${shownPath(f.rel)} changed since the plan; nothing was written.`);
      const body = applyEdits(bytes.toString('utf8'), f.edits);
      const mode = fs.statSync(abs).mode & 0o777;
      const backup = writeBackup(abs, bytes);
      const temp = `${abs}.e2e-proof-mcp-${process.pid}-${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temp, body, { mode, flag: 'wx' });
      fs.chmodSync(temp, mode);
      staged.push({ abs, temp, backup, rel: f.rel });
    }
  } catch (err) {
    for (const s of staged) { fs.rmSync(s.temp, { force: true }); fs.rmSync(s.backup, { force: true }); }
    throw err;
  }
  const done: string[] = [];
  for (const s of staged) {
    try {
      fs.renameSync(s.temp, s.abs);
      done.push(`- ${shownPath(s.rel)} (backup: ${shownPath(path.basename(s.backup))})`);
    } catch (err) {
      for (const r of staged) fs.rmSync(r.temp, { force: true });
      throw new ProofError(`stopped at ${shownPath(s.rel)} (${(err as Error).message}). Already changed:\n${done.join('\n') || '(none)'}`);
    }
  }
  return [`${TOOL}: applied plan ${id} in ${shownPath(root)}. ${editCount(plan)} change(s); nothing was committed.`, ...done, ...stampLine(plan), ...proofLine(root, id)].join('\n');
}

/* ------------------------------------------------------------------ */
/* the tool                                                            */
/* ------------------------------------------------------------------ */

const definition: Tool = {
  name: TOOL,
  description:
    "Move a project's own files off the old playwright-mcp server name, so nothing is left to do by hand. Every " +
    'mcp__playwright-mcp tool name or rule becomes mcp__e2e-proof-mcp, and plain playwright-mcp in prose and in ' +
    'config/cache/checkout paths becomes e2e-proof-mcp, across CLAUDE.md, AGENTS.md, .claude (agents, skills and ' +
    'their scripts, settings*.json, workforce files), .agents/skills, .codex and the tests/ and e2e/ suites. A regex ' +
    'alternation gains the new name beside the old. Left on purpose, and listed with the reason: upstream names ' +
    '(.playwright-mcp/, microsoft/playwright-mcp, @playwright/mcp), the e2e slot folder, and history (run records, ' +
    'plans, worktrees, backups). Call it with no mode first: it returns a table of file, line, old, new and a plan id, ' +
    'and writes nothing. Show the user that table. Only on their yes, call it with mode "apply" and that plan id: it ' +
    'applies exactly what was shown, refuses if any file changed since, backs each file up as ' +
    '<file>.e2e-proof-mcp-<time>.bak and commits nothing. Run the installer first: it removes the machine-wide ' +
    'playwright-mcp registration this tool cannot see. A deny or ask rule is never dropped: its new name is added and ' +
    'the old rule kept. A project that still registers a server named playwright-mcp blocks apply. It lists workforce ' +
    'handbooks whose contract stamp the change moves, for the playwright-mcp-migrate skill to re-stamp. Local stdio only.',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: "Project root (default: this session's project)." },
      mode: { type: 'string', enum: ['plan', 'apply'], description: 'plan (default) or apply.' },
      plan: { type: 'string', description: 'For apply: the plan id the user approved.' },
    },
    additionalProperties: false,
  },
};

const resultText = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

export async function playwrightMcpMigrateHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  // It writes into the user's project: an omitted ctx is an unknown surface, never stdio.
  if (ctx?.trust !== 'stdio') return resultText(`${TOOL} runs only on the local stdio surface: it edits the project's files.`, true);
  try {
    const extra = Object.keys(args ?? {}).find((k) => !['project', 'mode', 'plan'].includes(k));
    if (extra) throw new ProofError(`refused: ${TOOL} takes only project, mode and plan (got ${shownPath(extra).slice(0, 40)}).`);
    const mode = args.mode ?? 'plan';
    if (mode !== 'plan' && mode !== 'apply') throw new ProofError('mode is "plan" or "apply".');
    if (mode === 'plan' && args.plan !== undefined) throw new ProofError('plan takes no plan id; call it with mode "apply" to apply one.');
    if (mode === 'apply' && (typeof args.plan !== 'string' || !/^[0-9a-f]{16}$/.test(args.plan)))
      throw new ProofError('apply needs the plan id the user approved (16 hex characters); run plan first.');
    const root = resolveProject(args.project);
    if (mode === 'plan') return resultText(renderPlan(buildPlan(root), typeof args.project === 'string' ? args.project : undefined));
    return resultText(applyPlan(root, args.plan as string));
  } catch (err) {
    return resultText(`${TOOL}: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

export const playwrightMcpMigrateTool = { definition, handler: playwrightMcpMigrateHandler };
