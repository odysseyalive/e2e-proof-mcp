/**
 * project_convert — move a project's own files off the pre-rename server name.
 *
 * After the rename (plan Stage 7), every `mcp__playwright-mcp…` tool name a
 * project still carries stops matching: an agent's `tools:` line loses its web
 * tools, and a permission rule or hook matcher no longer covers the server. This
 * finds those names in a FIXED set of places under the project root and renames
 * the prefix to `mcp__e2e-proof-mcp`, nothing else.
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
 * when its parsed JSON after the edit equals the parsed JSON before with every
 * string renamed (same lists, same lengths, same order), and no decoded string
 * still names the old server (an escaped form the textual pass cannot see).
 * Renaming a deny DOES weaken it if the project still registers a server named
 * playwright-mcp (.mcp.json, .codex/config.toml), because that old server keeps
 * running unguarded, so such a registration is reported and blocks apply.
 *
 * The rename pattern is the one scripts/merge-claude.mjs uses for hook matchers
 * (its MATCHER_RE): duplicated, not shared, because that file is a script outside
 * this rootDir. scripts/test-project-convert.mjs runs both on the same vectors.
 *
 * Stdio only: it writes into the user's project. The handler refuses any other
 * surface itself; ALWAYS_DENIED in src/index.ts strips it from the HTTP tiers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ProofError, resolveProject } from '../proof.js';
import type { ToolContext } from '../tools.js';
import { parse as parseToml } from 'smol-toml';

const OLD_PREFIX = 'mcp__playwright-mcp';
const NEW_PREFIX = 'mcp__e2e-proof-mcp';
/** The old server name as a whole name: never mcp__playwright-mcp-x. */
const TOKEN_RE = /(^|[^A-Za-z0-9_-])mcp__playwright-mcp(?=$|__|[^A-Za-z0-9_-])/g;
const SHOWN_RE = /^mcp__playwright-mcp(__[A-Za-z0-9_*-]+)?/;
const PROSE_RE = /(^|[^A-Za-z0-9_-])playwright-mcp(?![A-Za-z0-9_-])/;
const MAX_BYTES = 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
// Non-blocking open: a FIFO or device in place of a config file returns at once
// instead of hanging the call; the fd's fstat then refuses it.
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export const rename = (s: string): string => s.replace(TOKEN_RE, `$1${NEW_PREFIX}`);

/* ------------------------------------------------------------------ */
/* where to look                                                       */
/* ------------------------------------------------------------------ */

/** Root-relative (posix) path → in scope? The fixed list from the plan. */
function inScope(rel: string): boolean {
  const ext = path.posix.extname(rel);
  if (rel === 'CLAUDE.md' || rel === 'AGENTS.md' || rel === '.claude/CLAUDE.md') return true;
  if (/^\.claude\/settings[^/]*\.json$/.test(rel)) return true;
  if ((rel.startsWith('.claude/agents/') || rel.startsWith('.claude/skills/') || rel.startsWith('.agents/skills/')) && ext === '.md') return true;
  return rel.startsWith('.codex/') && (ext === '.toml' || ext === '.json');
}

/** Whole-segment skips: history, dependencies, backups, run records, ledgers, personnel files. */
function skipped(rel: string): boolean {
  if (rel.startsWith('.claude/workforce/work/')) return true;
  const segs = rel.split('/');
  const base = segs[segs.length - 1];
  if (base.endsWith('.bak') || base.endsWith('.orig') || /ledger.*\.jsonl$/i.test(base)) return true;
  return segs.some((s) => s === '.git' || s === 'node_modules' || s === 'jobs' || s === 'ledger' ||
    s === 'ledgers' || s === 'personnel' || /backup/i.test(s));
}

const SCAN_DIRS = ['.claude', '.agents/skills', '.codex'];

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
interface FilePlan { rel: string; sha: string; edits: Edit[]; prose: number[] }
interface Plan {
  id: string;
  root: string;
  files: FilePlan[];
  blocking: string[];
  skippedFiles: string[];
  links: string[];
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

/**
 * Decoded strings: a hook matcher is a regex, so `playwright\-mcp` (an escaped
 * hyphen) is the same server name. Same pattern as scripts/merge-claude.mjs MATCHER_RE.
 */
const OLD_DECODED = /(^|[^A-Za-z0-9_-])mcp__playwright\\?-mcp(?=$|__|[^A-Za-z0-9_-])/g;
const renameDecoded = (s: string): string => s.replace(OLD_DECODED, `$1${NEW_PREFIX}`);

/** Where a string sits in a settings file, as a FIXED label: never the file's own key text. */
type Place = 'permissions.allow' | 'permissions.deny' | 'permissions.ask' | 'hooks matcher' | 'key' | 'value';
interface Spot { place: Place; s: string; list?: unknown[] }

function placeOf(at: (string | number)[]): Place {
  if (at.length === 3 && at[0] === 'permissions' && typeof at[2] === 'number' && (at[1] === 'allow' || at[1] === 'deny' || at[1] === 'ask'))
    return `permissions.${at[1]}`;
  if (at.length === 4 && at[0] === 'hooks' && typeof at[2] === 'number' && at[3] === 'matcher') return 'hooks matcher';
  return 'value';
}

/** Every string (keys first, in document order) under a parsed JSON value, with its place. */
function spots(v: unknown, at: (string | number)[], out: Spot[], parent?: unknown[]): void {
  if (typeof v === 'string') out.push({ place: placeOf(at), s: v, list: parent });
  else if (Array.isArray(v)) v.forEach((x, i) => spots(x, [...at, i], out, v));
  else if (isObject(v)) for (const [k, x] of Object.entries(v)) { out.push({ place: 'key', s: k }); spots(x, [...at, k], out); }
}

/**
 * What a settings file must parse to after the conversion (exported for the tests):
 * every key and string renamed, EXCEPT that a deny/ask rule is KEPT and its new
 * form added right after it (unless already listed), and a hook matcher becomes
 * `old|new`. project_convert cannot see the user-scope registrations in
 * ~/.claude.json, so it never removes a rule that guards the old server; the
 * installer, which can, removes the old rule once nothing registers it.
 */
export function convertSettings(v: unknown, at: (string | number)[] = []): unknown {
  if (typeof v === 'string') {
    if (placeOf(at) !== 'hooks matcher') return renameDecoded(v);
    const n = renameDecoded(v);
    return n === v || v.includes(NEW_PREFIX) ? v : `${v}|${n}`;
  }
  if (Array.isArray(v)) {
    const p = at.length === 2 && at[0] === 'permissions' ? at[1] : null;
    if (p !== 'deny' && p !== 'ask') return v.map((x, i) => convertSettings(x, [...at, i]));
    const out: unknown[] = [];
    for (const r of v) {
      out.push(r);
      if (typeof r !== 'string') continue;
      const n = renameDecoded(r);
      if (n !== r && !v.includes(n) && !out.includes(n)) out.push(n);
    }
    return out;
  }
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [at.length === 0 && k === 'permissions' ? k : renameDecoded(k), convertSettings(x, [...at, k])]));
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
    if (x.some((r) => typeof r === 'string' && renameDecoded(r) !== r && !y.includes(renameDecoded(r))))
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

const applyEdits = (text: string, edits: Edit[]) =>
  [...edits].sort((x, y) => y.at - x.at).reduce((t, e) => t.slice(0, e.at) + e.ins + t.slice(e.at + e.del), text);

/** True when a parsed Codex config registers a server named playwright-mcp. */
function codexRegisters(text: string): boolean | null {
  try {
    const cfg = parseToml(text) as Record<string, unknown>;
    return isObject(cfg.mcp_servers) && Object.hasOwn(cfg.mcp_servers, 'playwright-mcp');
  } catch {
    return null;
  }
}

function planFile(root: string, rel: string, plan: Plan): void {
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
  if (isCodexToml) {
    const reg = codexRegisters(text);
    if (reg) plan.blocking.push(`${shownPath(rel)} registers a server named playwright-mcp`);
    else if (reg === null && text.includes('playwright-mcp')) plan.blocking.push(`${shownPath(rel)} cannot be parsed and names playwright-mcp`);
  }
  const edits: Edit[] = [];
  const prose: number[] = [];
  const lines = text.split('\n');
  let offset = 0;
  lines.forEach((line, i) => {
    for (const m of line.matchAll(TOKEN_RE)) {
      const at = offset + (m.index ?? 0) + m[1].length;
      const old = SHOWN_RE.exec(line.slice(at - offset))?.[0] ?? OLD_PREFIX;
      edits.push({ line: i + 1, offset: at, old, new: NEW_PREFIX + old.slice(OLD_PREFIX.length), at, del: OLD_PREFIX.length, ins: NEW_PREFIX });
    }
    if (PROSE_RE.test(line.replace(TOKEN_RE, '$1'))) prose.push(i + 1);
    offset += line.length + 1;
  });
  if (rel.startsWith('.claude/settings')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      if (edits.length || text.includes('playwright')) plan.skippedFiles.push(`${shownPath(rel)}: not valid JSON; edit it by hand`);
      return;
    }
    // Pair each textual match with the decoded string it sits in (document order).
    const found: Spot[] = [];
    spots(parsed, [], found);
    const owners = found.flatMap((sp, k) => [...sp.s.matchAll(TOKEN_RE)].map((_, n) => ({ sp, k, first: n === 0 })));
    const added = new Map<unknown[], string[]>();
    const kept: Edit[] = [];
    edits.forEach((e, i) => {
      const o = owners[i];
      if (!o) { kept.push(e); return; }
      e.where = o.sp.place;
      if (o.sp.place === 'permissions.deny' || o.sp.place === 'permissions.ask') {
        if (!o.first) return;
        const n = renameDecoded(o.sp.s);
        const list = o.sp.list ?? [];
        const seen = added.get(list) ?? [];
        if (list.includes(n) || seen.includes(n)) return;
        added.set(list, [...seen, n]);
        kept.push({ ...e, new: `${e.new} (added; old kept)`, at: literalEnd(text, e.at) + 1, del: 0, ins: `, ${JSON.stringify(n)}` });
      } else if (o.sp.place === 'hooks matcher') {
        if (!o.first || o.sp.s.includes(NEW_PREFIX)) return;
        kept.push({ ...e, new: `${e.new} (added as |…; old kept)`, at: literalEnd(text, e.at), del: 0, ins: JSON.stringify(`|${renameDecoded(o.sp.s)}`).slice(1, -1) });
      } else kept.push(e);
    });
    const after = applyEdits(text, kept);
    const refusal = kept.length || found.some((sp) => renameDecoded(sp.s) !== sp.s) ? settingsEditRefusal(text, after) : null;
    if (refusal) { plan.skippedFiles.push(`${shownPath(rel)}: ${refusal}; edit it by hand`); return; }
    edits.splice(0, edits.length, ...kept);
  }
  if (edits.length || prose.length) plan.files.push({ rel, sha: sha(bytes), edits, prose });
}

/** Build the plan for a resolved root. Reads only; writes nothing. */
export function buildPlan(root: string): Plan {
  const plan: Plan = { id: '', root, files: [], blocking: [], skippedFiles: [], links: [] };
  const found = walk(root);
  for (const rel of found.files) planFile(root, rel, plan);
  for (const l of found.links) {
    // A link is never written through. One whose target is scanned anyway is
    // covered there; any other that names the old server is the user's to edit.
    const targetRel = l.inside ? path.relative(root, l.target).split(path.sep).join('/') : '';
    if (l.rel.startsWith('.codex/') && l.rel.endsWith('.toml')) {
      // Registration detection reads THROUGH the link (a yes/no, nothing written); unreadable blocks.
      let reg: boolean | null = null;
      try { reg = codexRegisters(readThrough(l.target)); } catch { /* unreadable: blocks below */ }
      if (reg !== false) plan.blocking.push(`${shownPath(l.rel)} ${reg ? 'registers a server named playwright-mcp' : 'cannot be read or parsed, so it may register playwright-mcp'}`);
    }
    if (l.inside && found.files.includes(targetRel)) continue;
    if (!l.inside) { plan.links.push(`${shownPath(l.rel)} is a link to outside the project, not read; edit at its source`); continue; }
    let names = false;
    try { names = new RegExp(TOKEN_RE.source).test(readFile(l.target).toString('utf8')); } catch { /* unreadable */ }
    if (names) plan.links.push(`${shownPath(l.rel)} is a link; edit at its source (${shownPath(targetRel)})`);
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
      plan.blocking.push('.mcp.json registers a server named playwright-mcp');
  }
  plan.blocking.sort();
  const files = plan.files.map((f) => ({ rel: f.rel, sha: f.sha, edits: f.edits.map(({ line, offset, old, new: n, at, del, ins }) => ({ line, offset, old, new: n, at, del, ins })) }));
  plan.id = sha(JSON.stringify({ v: 1, root, files, blocking: plan.blocking })).slice(0, 16);
  return plan;
}

const editCount = (p: Plan) => p.files.reduce((n, f) => n + f.edits.length, 0);

export function renderPlan(p: Plan, projectArg?: string): string {
  const out: string[] = [];
  const n = editCount(p);
  if (n === 0) out.push(`project_convert: nothing to convert in ${shownPath(p.root)}.`);
  else {
    out.push(`project_convert plan ${p.id} for ${shownPath(p.root)}: ${n} name(s) in ${p.files.filter((f) => f.edits.length).length} file(s). Nothing has been written.`, '');
    out.push('| file | line | old | new |', '|---|---|---|---|');
    for (const f of p.files) for (const e of f.edits)
      out.push(`| ${shownPath(f.rel)} | ${e.line} | ${e.where ? `${e.where}: ` : ''}${e.old} | ${e.new} |`);
  }
  if (p.blocking.length)
    out.push('', 'BLOCKS APPLY: the project still registers the old server, so renaming its deny rules would leave that server unguarded. Remove or rename the registration first:', ...p.blocking.map((b) => `- ${b}`));
  const prose = p.files.filter((f) => f.prose.length);
  if (prose.length)
    out.push('', 'Review by hand (plain "playwright-mcp" in prose; not changed):', ...prose.map((f) => `- ${shownPath(f.rel)}: line ${f.prose.join(', ')}`));
  if (p.links.length) out.push('', 'Not changed (links are never written through):', ...p.links.map((l) => `- ${l}`));
  if (p.skippedFiles.length) out.push('', 'Skipped (edit by hand):', ...p.skippedFiles.map((s) => `- ${s}`));
  if (n && !p.blocking.length) {
    const proj = projectArg ? `, project: ${JSON.stringify(shownPath(projectArg))}` : '';
    out.push('', `Show the user this table. Only on their yes: project_convert({mode: "apply", plan: "${p.id}"${proj}}). Each changed file is backed up beside itself; nothing is committed.`);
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

export function applyPlan(root: string, id: string): string {
  const plan = buildPlan(root);
  if (editCount(plan) === 0) return `project_convert: nothing to convert in ${shownPath(root)}; nothing was written.`;
  if (plan.id !== id) throw new ProofError('the project changed since that plan (or the id is not its plan); nothing was written. Run plan again and show the user the new table.');
  if (plan.blocking.length) throw new ProofError(`refused: ${plan.blocking.join('; ')}. Nothing was written.`);
  // Settings with deny/ask rules first: the guard moves before the names it guards.
  const todo = plan.files.filter((f) => f.edits.length)
    .sort((a, b) => Number(b.rel.startsWith('.claude/settings')) - Number(a.rel.startsWith('.claude/settings')) || a.rel.localeCompare(b.rel));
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
  return [`project_convert: applied plan ${id} in ${shownPath(root)}. ${editCount(plan)} name(s) renamed; nothing was committed.`, ...done].join('\n');
}

/* ------------------------------------------------------------------ */
/* the tool                                                            */
/* ------------------------------------------------------------------ */

const definition: Tool = {
  name: 'project_convert',
  description:
    "Find the old server name in a project's own files and rename it: every mcp__playwright-mcp tool name or rule " +
    '(bare, __<tool>, hook matchers) in .claude/agents, .claude/settings*.json allow/deny/ask, CLAUDE.md, AGENTS.md, ' +
    '.claude/skills, .agents/skills and .codex becomes mcp__e2e-proof-mcp. Call it with no mode first: it returns a ' +
    'table of file, line, old, new and a plan id, and writes nothing. Show the user that table. Only on their yes, call ' +
    'it with mode "apply" and that plan id: it applies exactly what was shown, refuses if any file changed since, backs ' +
    'each file up as <file>.e2e-proof-mcp-<time>.bak and commits nothing. Run the installer first: it removes the ' +
    'machine-wide playwright-mcp registration this tool cannot see. A deny or ask rule is never dropped: its new name is ' +
    'added and the old rule kept. A project that still registers a server named playwright-mcp blocks apply. Local stdio only.',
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

export async function projectConvertHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  // It writes into the user's project: an omitted ctx is an unknown surface, never stdio.
  if (ctx?.trust !== 'stdio') return resultText("project_convert runs only on the local stdio surface: it edits the project's files.", true);
  try {
    const extra = Object.keys(args ?? {}).find((k) => !['project', 'mode', 'plan'].includes(k));
    if (extra) throw new ProofError(`refused: project_convert takes only project, mode and plan (got ${shownPath(extra).slice(0, 40)}).`);
    const mode = args.mode ?? 'plan';
    if (mode !== 'plan' && mode !== 'apply') throw new ProofError('mode is "plan" or "apply".');
    if (mode === 'plan' && args.plan !== undefined) throw new ProofError('plan takes no plan id; call it with mode "apply" to apply one.');
    if (mode === 'apply' && (typeof args.plan !== 'string' || !/^[0-9a-f]{16}$/.test(args.plan)))
      throw new ProofError('apply needs the plan id the user approved (16 hex characters); run plan first.');
    const root = resolveProject(args.project);
    if (mode === 'plan') return resultText(renderPlan(buildPlan(root), typeof args.project === 'string' ? args.project : undefined));
    return resultText(applyPlan(root, args.plan as string));
  } catch (err) {
    return resultText(`project_convert: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

export const projectConvertTool = { definition, handler: projectConvertHandler };
