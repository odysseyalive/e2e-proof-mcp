#!/usr/bin/env node
/**
 * migrate-restamp-proof — after a playwright_mcp_migrate apply, re-stamp a workforce
 * handbook ONLY where wf-stamp ITSELF shows its contract moved by the migration alone.
 *
 *   node dist/migrate-restamp-proof.js prove --project <root> --plan <id> --wf-stamp <path> [--execute]
 *
 * The playwright-mcp-migrate skill runs this right after apply, with the command the
 * apply prints; no person reviews a handbook and no agent-written list is trusted.
 * The ONLY comparator is wf-stamp's own full-length contract digest, so the proof
 * covers exactly what wf-stamp hashes, by construction, and re-derives none of it:
 *
 *   1. git HEAD is materialized (git archive) into a private 0700 folder under
 *      .claude/workforce/work/ (skipped by the migration and by wf-census/wf-conform;
 *      removed on every exit). wf-stamp's report there must say the handbook is OK:
 *      its committed stamp matches its committed contract.
 *   2. The migration's own conversion (rename and repairs) is applied to that copy;
 *      the handbook's stamp line is set to a placeholder and `wf-stamp --execute`
 *      writes the full digest it computes there (D_head).
 *   3. The working tree (tracked and untracked files git does not ignore) is copied
 *      into a second private folder; the same placeholder, the same `wf-stamp
 *      --execute`, its digest (D_now).
 *   4. D_head == D_now, full length: re-stamp. Anything else is "left on purpose:
 *      drift not caused by the migration", never re-stamped.
 *
 * A check line naming a literal absolute path, `~`, `$HOME` or `$CLAUDE_CONFIG_DIR`
 * would make both copies read the SAME live file (a vacuous comparison), so such a
 * handbook is never proven. `$CLAUDE_PROJECT_DIR` is resolved by wf-census from
 * `--root` (wf-census resolve_hook_command), so it lands in each copy.
 *
 * With --execute it writes ONE authority record, AMD-<date>-playwright-mcp-migrate-<plan>.md
 * under .claude/workforce/personnel/ (never over an existing file), naming the
 * migration, the plan id, the git HEAD sha and each proven handbook with its digest,
 * then runs the workforce's own `wf-stamp --execute --restamp --authority` for exactly
 * those. Last guard: the stamp wf-stamp then writes in the project must equal the
 * proven D_head; if it does not, that handbook's file is put back as it was and the
 * row says so. This helper never writes a stamp itself.
 *
 * git runs only as `rev-parse`, `ls-tree`, `ls-files` and `archive`, with fsmonitor
 * and hooks off.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { convertTreeForProof, stampedSections } from './tools/playwright-mcp-migrate.js';

type Status = Record<string, string>;
interface Row { name: string; head: string; outcome: string; why: string; digest?: string }

const STATUS_RE = /^\s+\S+\s+(OK|MISMATCH|UNSTAMPED|STAMP-REMOVED|PRE-FOLD|NO-RECORD|n\/a|NO-SECTIONS|UNRELEASED)\s+(\S+)/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const STAMP_RE = /contract-stamp:\s*sha256:([0-9a-f]{64})/;
const LEFT = 'left on purpose: drift not caused by the migration';

export function parseStatus(report: string): Status {
  const out: Status = {};
  for (const line of report.split('\n')) {
    const m = STATUS_RE.exec(line);
    if (m && NAME_RE.test(m[2])) out[m[2]] = m[1];
  }
  return out;
}

function run(cmd: string, args: string[], cwd: string, input?: Buffer) {
  return spawnSync(cmd, args, { cwd, input, maxBuffer: 1024 * 1024 * 1024, timeout: 600_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}
const GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-pager'];

/**
 * A check line that wf-stamp would resolve OUTSIDE the copy it is run on: a literal
 * absolute path, `~`, `$HOME` or `$CLAUDE_CONFIG_DIR`. Over-refuses on purpose: any
 * `Check:`/`Negative:` line in `## Verification` carrying one makes the handbook
 * unprovable. Returns the reason, or null.
 */
export function liveOnlyCheck(handbook: string): string | null {
  const v = stampedSections(handbook).verification;
  for (const line of v.split('\n')) {
    if (!/\b(?:check|negative)\s*:/i.test(line)) continue;
    // $CLAUDE_PROJECT_DIR (any quoting) is resolved from --root, so it lands in each copy.
    const rest = line.replace(/["']?\$\{?CLAUDE_PROJECT_DIR\}?["']?/g, 'P');
    if (/(^|[\s`'"(=:])(?:~|\$HOME\b|\$\{HOME\}|\$\{?CLAUDE_CONFIG_DIR\b|\/(?!\/))/.test(rest))
      return 'a check line names an absolute, ~, $HOME or $CLAUDE_CONFIG_DIR path, which both copies would read from the live project, so no comparison can prove it';
  }
  return null;
}

/** A private, owner-only folder in the project's workforce run area. */
function privateDir(root: string, name: string): string {
  const base = path.join(root, '.claude', 'workforce', 'work');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const d = path.join(base, name);
  fs.mkdirSync(d, { mode: 0o700 });
  fs.chmodSync(d, 0o700);
  return d;
}

/** A link copied into `to` that pointed into the live project by absolute path now points to the same place in the copy. */
function relink(root: string, to: string, rel: string, target: string): void {
  const dest = path.join(to, rel);
  let t = target;
  if (path.isAbsolute(t) && (t + path.sep).startsWith(root + path.sep)) t = path.relative(path.dirname(path.join(root, rel)), t) || '.';
  fs.symlinkSync(t, dest);
}

/** Every link under `dir` that points into the live project by absolute path is made to point into `dir` instead. */
function relinkTree(root: string, dir: string): void {
  const walk = (rel: string) => {
    for (const n of fs.readdirSync(path.join(dir, rel))) {
      const r = rel ? `${rel}/${n}` : n;
      const st = fs.lstatSync(path.join(dir, r));
      if (st.isSymbolicLink()) {
        const t = fs.readlinkSync(path.join(dir, r));
        if (path.isAbsolute(t) && (t + path.sep).startsWith(root + path.sep)) { fs.unlinkSync(path.join(dir, r)); relink(root, dir, r, t); }
      } else if (st.isDirectory()) walk(r);
    }
  };
  walk('');
}

/** git HEAD, whole tree, unpacked into `into`; or why there is none. */
function headCopy(root: string, into: string): { sha: string; none?: undefined } | { none: string; sha?: string } {
  const rev = run('git', [...GIT, 'rev-parse', '--verify', 'HEAD^{commit}'], root);
  if (rev.status !== 0) return { none: 'the project has no git HEAD' };
  const sha = rev.stdout.toString().trim();
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return { none: 'git HEAD is unreadable' };
  const ls = run('git', [...GIT, 'ls-tree', '-r', '--name-only', sha, '--', '.claude/agents'], root);
  if (ls.status !== 0 || !ls.stdout.toString().trim()) return { none: 'no handbook is committed at git HEAD', sha };
  const tar = run('git', [...GIT, 'archive', '--format=tar', sha], root);
  if (tar.status !== 0) return { none: 'git archive of HEAD failed', sha };
  fs.mkdirSync(into, { mode: 0o700 });
  const x = run('tar', ['-x', '-f', '-', '-C', into], into, tar.stdout);
  if (x.status !== 0) return { none: 'the HEAD archive could not be unpacked', sha };
  relinkTree(root, into);
  return { sha };
}

/** The working tree as git sees it (tracked, and untracked files it does not ignore), copied into `into`, links kept as links. */
function workingCopy(root: string, into: string): string | null {
  const ls = run('git', [...GIT, 'ls-files', '-z', '-c', '-o', '--exclude-standard'], root);
  if (ls.status !== 0) return 'git ls-files failed';
  fs.mkdirSync(into, { mode: 0o700 });
  const seen = new Set<string>();
  for (const rel of ls.stdout.toString().split('\0')) {
    if (!rel || seen.has(rel) || rel.startsWith('.claude/workforce/work/') || rel.startsWith('.claude/worktrees/') || rel.split('/').includes('..')) continue;
    seen.add(rel);
    const src = path.join(root, rel);
    let st: fs.Stats;
    try { st = fs.lstatSync(src); } catch { continue; } // listed but deleted
    fs.mkdirSync(path.dirname(path.join(into, rel)), { recursive: true, mode: 0o700 });
    if (st.isSymbolicLink()) relink(root, into, rel, fs.readlinkSync(src));
    else if (st.isFile()) { fs.copyFileSync(src, path.join(into, rel)); fs.chmodSync(path.join(into, rel), st.mode & 0o777); }
  }
  return null;
}

/**
 * wf-stamp's own full-length digest for each handbook in `names`, computed in `dir`:
 * the stamp line is set to a placeholder and `wf-stamp --execute` writes what it
 * computes there. Never the report column, never a local recomputation.
 */
function wfDigests(wfStamp: string, dir: string, names: string[]): Record<string, string> {
  for (const n of names) {
    const f = path.join(dir, '.claude', 'agents', `${n}.md`);
    const t = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f, t.replace(/contract-stamp:\s*sha256:[0-9a-f]{64}/, 'contract-stamp: sha256:<pending>'));
  }
  // In the COPY only: its stamp ledger would report the placeholder as a removed stamp
  // and refuse to write. The ledger decides nothing about the digest.
  fs.rmSync(path.join(dir, '.claude', 'workforce', 'stamp-ledger.jsonl'), { force: true });
  run(wfStamp, ['--root', dir, '--execute', ...names.flatMap((n) => ['--agent', n])], dir);
  const out: Record<string, string> = {};
  for (const n of names) {
    const m = STAMP_RE.exec(fs.readFileSync(path.join(dir, '.claude', 'agents', `${n}.md`), 'utf8'));
    if (m) out[n] = m[1];
  }
  return out;
}

export interface ProofArgs { project: string; plan: string; wfStamp: string; execute?: boolean }

const cleanups = new Set<string>();
const cleanAll = () => { for (const d of cleanups) fs.rmSync(d, { recursive: true, force: true }); cleanups.clear(); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { cleanAll(); process.exit(130); });
process.on('exit', cleanAll);

export function prove(a: ProofArgs): { rows: Row[]; record?: string; text: string } {
  const root = fs.realpathSync(a.project);
  if (!/^[0-9a-f]{16}$/.test(a.plan)) throw new Error('--plan is the 16-hex plan id the apply printed');
  const stamp = (args: string[]) => run(a.wfStamp, ['--root', root, ...args], root);
  const nowR = stamp([]);
  const now = parseStatus(nowR.stdout.toString());
  if (!Object.keys(now).length) throw new Error(`wf-stamp reported no handbook (exit ${nowR.status}); nothing was re-stamped`);
  const mismatch = Object.keys(now).filter((n) => now[n] === 'MISMATCH').sort();
  const rows: Row[] = mismatch.map((name) => ({ name, head: '-', outcome: LEFT, why: '' }));
  let headSha = '';
  const work = privateDir(root, `migrate-proof-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  cleanups.add(work);
  try {
    const headDir = path.join(work, 'head');
    const h = headCopy(root, headDir);
    if (h.sha) headSha = h.sha;
    if (h.none) for (const r of rows) { r.head = h.sha ? 'not committed' : 'none'; r.why = h.none; }
    else {
      const head = parseStatus(run(a.wfStamp, ['--root', headDir], headDir).stdout.toString());
      const live = (n: string) => fs.readFileSync(path.join(root, '.claude', 'agents', `${n}.md`), 'utf8');
      const candidates: string[] = [];
      for (const r of rows) {
        r.head = head[r.name] ?? 'not committed';
        const headFile = path.join(headDir, '.claude', 'agents', `${r.name}.md`);
        const lo = liveOnlyCheck(live(r.name)) ?? (fs.existsSync(headFile) ? liveOnlyCheck(fs.readFileSync(headFile, 'utf8')) : null);
        if (lo) { r.why = lo; continue; }
        if (head[r.name] !== 'OK') { r.why = head[r.name] ? `not stamp-OK at git HEAD ${headSha.slice(0, 12)} (${head[r.name]})` : `not committed at git HEAD ${headSha.slice(0, 12)}`; continue; }
        candidates.push(r.name);
      }
      if (candidates.length) {
        convertTreeForProof(headDir);
        const dHead = wfDigests(a.wfStamp, headDir, candidates);
        const nowDir = path.join(work, 'now');
        const wc = workingCopy(root, nowDir);
        const dNow = wc ? {} : wfDigests(a.wfStamp, nowDir, candidates);
        for (const r of rows) {
          if (!candidates.includes(r.name)) continue;
          const x = dHead[r.name];
          const y = dNow[r.name];
          if (wc) r.why = wc;
          else if (!x || !y) r.why = "wf-stamp wrote no digest for it in one of the copies";
          else if (x !== y) r.why = `after the migration's conversion of git HEAD ${headSha.slice(0, 12)}, wf-stamp's digest of it (${x.slice(0, 12)}…) is not its digest now (${y.slice(0, 12)}…)`;
          else { r.outcome = 're-stamp (proof)'; r.digest = x; r.why = `stamp-OK at git HEAD ${headSha.slice(0, 12)}, and wf-stamp's own digest of the migration's conversion of HEAD equals its digest now (${x})`; }
        }
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    cleanups.delete(work);
  }
  const chosen = rows.filter((r) => r.outcome === 're-stamp (proof)');
  let record: string | undefined;
  const done: string[] = [];
  if (a.execute && chosen.length) {
    const dir = path.join(root, '.claude', 'workforce', 'personnel');
    fs.mkdirSync(dir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    record = path.join(dir, `AMD-${date}-playwright-mcp-migrate-${a.plan}.md`);
    const lines = [
      `# AMD-${date}-playwright-mcp-migrate-${a.plan}`,
      '',
      `Authority: the playwright_mcp_migrate plan ${a.plan} (old server name playwright-mcp to e2e-proof-mcp). Every handbook below was re-stamped by migrate-restamp-proof, with no person in the loop, because wf-stamp itself showed it stamp-OK at git HEAD and computed the same full contract digest for the migration's conversion of HEAD as for the working tree.`,
      `git HEAD: ${headSha}`,
      '',
      'Every other MISMATCH handbook was left as it is, as drift not caused by the migration.',
      '',
      ...chosen.map((r) => `- .claude/agents/${r.name}.md: ${r.outcome}: proven digest sha256:${r.digest}`),
      '',
    ];
    fs.writeFileSync(record, lines.join('\n'), { flag: 'wx', mode: 0o644 });
    const rel = path.relative(root, record).split(path.sep).join('/');
    for (const r of chosen) {
      const file = path.join(root, '.claude', 'agents', `${r.name}.md`);
      const before = fs.readFileSync(file);
      const x = stamp(['--execute', '--restamp', '--authority', rel, '--agent', r.name]);
      const written = STAMP_RE.exec(fs.readFileSync(file, 'utf8'))?.[1];
      if (x.status !== 0) r.outcome = `re-stamp REFUSED by wf-stamp (exit ${x.status})`;
      else if (written !== r.digest) {
        // Last guard: the project's own stamp must be the digest that was proven.
        fs.writeFileSync(file, before);
        r.outcome = 're-stamp ROLLED BACK';
        r.why = `wf-stamp wrote ${written?.slice(0, 12) ?? 'nothing'}… in the project, not the proven ${r.digest?.slice(0, 12)}…; the file is back as it was`;
        fs.appendFileSync(record, `- .claude/agents/${r.name}.md: ROLLED BACK: ${r.why}\n`);
      }
      done.push(`${r.name}: wf-stamp exit ${x.status}`);
    }
  }
  const text = [
    `migrate-restamp-proof for plan ${a.plan}, git HEAD ${headSha ? headSha.slice(0, 12) : '(none)'}:`,
    '| handbook | at HEAD | outcome |',
    '|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${r.head} | ${r.outcome}: ${r.why} |`),
    rows.length ? '' : '(no handbook is MISMATCH: nothing to re-stamp)',
    record ? `Authority record: ${path.relative(root, record)}` : a.execute ? 'Nothing re-stamped.' : 'Report only (run with --execute to re-stamp the rows marked re-stamp).',
    ...done,
  ].filter((l) => l !== '').join('\n');
  return { rows, record, text };
}

function main(argv: string[]): number {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const project = get('--project');
  const plan = get('--plan');
  const wfStamp = get('--wf-stamp');
  if (argv[0] !== 'prove' || !project || !plan || !wfStamp) {
    console.error('usage: migrate-restamp-proof prove --project <root> --plan <id> --wf-stamp <path> [--execute]');
    return 2;
  }
  try {
    const r = prove({ project, plan, wfStamp, execute: argv.includes('--execute') });
    console.log(r.text);
    return r.rows.some((x) => /REFUSED|ROLLED BACK/.test(x.outcome)) ? 1 : 0;
  } catch (err) {
    console.error(`migrate-restamp-proof: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
