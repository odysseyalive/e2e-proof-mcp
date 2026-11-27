/**
 * proof.ts — the proof loop (plan/e2e-proof-mcp.md, Stage 5, Part A): run the
 * project's suite, audit it, stop for adjudication, route each verdict, and write
 * a proof record only for a run that really passed.
 *
 *   round  = the slot → env.up → verifyUrl → the configured run command → env.down
 *            (in a finally) → release → suite_audit on the report the run wrote
 *   result = GREEN (record written) | NEEDS_ADJUDICATION | NOT_GREEN | FLAKY
 *
 * WHO DECIDES WHAT. The run command, env.up/down, verifyUrl/verifyAbsent, the
 * report path and the two route switches come ONLY from the project's
 * e2e-suite.config.json, which the project's author wrote. The caller (a model
 * over MCP, a person on the command line) passes the project folder and, on a
 * follow-up, verdicts. Nothing it passes reaches a command, an environment, a
 * working folder or a path. The run id, the failure ids, the folder and every
 * file name are made here.
 *
 * VERDICTS ROUTE; THEY NEVER DECIDE GREEN. A verdict is one of TEST_DEFECT,
 * PRODUCT_BUG, FLAKE, given per server-made failure id. It never changes a count,
 * never edits a test and never runs anything outward:
 *   - PRODUCT_BUG goes to the run report (the only route built). The two other
 *     routes, a GitHub issue and an agent-say message, are config switches that
 *     default off; one turned on is a FAILED step, "not built in this version".
 *   - TEST_DEFECT is REPORT-AND-STOP: the loop never edits a test: fix the script,
 *     then start a new run. Every round first runs the anti-loosening gate (the
 *     package's own templates/suite/.claude/skills/test-suite/lib/gate.mjs, `loosen`,
 *     HEAD against the working tree, no product-change escape), so a fix that
 *     weakens a test is a FAILED step and the suite does not run.
 *   - FLAKE means "rerun unchanged". It is recorded as a flake only when that
 *     rerun passes as a whole, and a flaky run earns no proof record.
 * So the only path to a proof record is a round with no failure at all in a run
 * that had no earlier failure (proofRecordAllowed, below).
 *
 * THE PROOF RECORD IS EVIDENCE, NOT ATTESTATION. It holds the commit, the tested
 * tree's git tree id, the suite files' git blob ids, the counts, the duration and
 * whether the tree was clean, and no output text. A model running as the same
 * user can write that file by hand, so a record proves nothing on its own, and
 * nothing in this package re-checks one. To rely on a record, recompute the tree
 * id (git write-tree of the tree, `.e2e-proof/` excluded; for a clean tree it
 * equals HEAD^{tree}) and re-run the suite. The Stage 6 commit-msg hook and CI
 * sample judge test diffs for loosening; they do not read proof records. Signing
 * is out of scope.
 *
 * WHERE FILES GO. Only under <project>/.e2e-proof/: runs/<run-id>/report.md, the
 * run's logs and reports, state.json (the CLI's pending run), and
 * proof/<run-id>.json. Every folder from the project down is lstat'd and a
 * symlink is refused; files are written to a temp name and renamed over a target
 * that must be absent or a regular file, with the mode set explicitly. A
 * same-user process can still race a check (TOCTOU), as src/file-roots.ts says
 * of its own: this is a guardrail, not a sandbox.
 *
 * THE RUN ENVIRONMENT. runEnv(): this process's environment minus every
 * E2E_PROOF_MCP_* and PLAYWRIGHT_MCP_* variable (this server's switches,
 * DISABLE_EXFIL_GUARD, ALLOW_NOAUTH and FETCH_LIMIT among them) and minus every
 * secrets.env key and every variable whose value equals one (whole values; see
 * runEnv). That also drops the slot's holder marker (src/e2e-slot.ts holderEnv),
 * so a run command that called the slot wrapper again would queue behind this
 * loop's own ticket: loadConfig refuses a slot-wrapped proof.run up front.
 *
 * IMPORTANT: never log to stdout (MCP stdio stream). Use stderr.
 */

import { spawn, spawnSync, type StdioOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { SlotError, acquireSlot, heldByAncestor, type SlotHandle } from './e2e-slot.js';
import { DEFAULT_SUITE } from './change-paths.js';
import { assertEgressAllowed, egressRestricted } from './egress.js';
import { env } from './env.js';
import { guardOutbound, wrapUntrusted } from './exfil.js';
import { pathRefusal, realLanding } from './file-roots.js';
import { SUITE_TEMPLATE_DIR } from './scaffold.js';
import { taskkillTree } from './proctable.js';
import { runEnv } from './run-env.js';
import { secretInventory } from './secrets.js';
import { suiteAuditTool } from './tools/suite.js';
import type { ToolContext } from './tools.js';

/* ------------------------------------------------------------------ */
/* names and caps (all server-side)                                    */
/* ------------------------------------------------------------------ */

export const PROOF_DIR = '.e2e-proof';
export const CONFIG_NAME = 'e2e-suite.config.json';
/** The variable the run command reads the server-chosen report path from. Not a stripped prefix. */
export const REPORT_ENV = 'E2E_PROOF_REPORT';
export const VERDICTS = ['TEST_DEFECT', 'PRODUCT_BUG', 'FLAKE'] as const;
export type Verdict = (typeof VERDICTS)[number];
export type Status = 'GREEN' | 'NEEDS_ADJUDICATION' | 'NOT_GREEN' | 'FLAKY';

export const RUN_ID_RE = /^run-[0-9a-f]{16}$/;
export const FAIL_ID_RE = /^fail-[0-9a-f]{16}$/;
/** A server-made folder or file name: nothing else is ever joined under .e2e-proof. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

const CONFIG_MAX_BYTES = 256 * 1024;
export const VERDICT_FILE_MAX_BYTES = 64 * 1024;
const STATE_MAX_BYTES = 8 * 1024 * 1024;
const REPORT_MAX_BYTES = 64 * 1024 * 1024;
const ARGV_MAX = 256;
const ARG_MAX_BYTES = 4096;
const VERDICTS_MAX = 500;
/** The model-written reason: data only, cut to this. */
export const REASON_MAX = 500;
/** One failure's quarantined text, cut to this BEFORE it is fenced. */
const DOSSIER_MAX = 1500;
/** Dossiers shown in full in one result; the rest are listed by id and header. */
const DOSSIERS_SHOWN = 50;
/** One rerun per run: the FLAKE rerun. Server-side, never an argument. */
const MAX_RERUNS = 1;
const VERIFY_TIMEOUT_MS = 15_000;
const VERIFY_BODY_MAX = 1024 * 1024;
const KILL_GRACE_MS = 3_000;
const HEARTBEAT_MS = 8_000; // under the client's 30 s idle cut, as suite_audit's slot wait
/**
 * The anti-loosening gate a round runs before the suite: the PACKAGE's copy, resolved from this
 * module as SUITE_TEMPLATE_DIR is, never the project's editable copy of it.
 */
export const LOOSEN_GATE = path.join(SUITE_TEMPLATE_DIR, '.claude', 'skills', 'test-suite', 'lib', 'gate.mjs');
const GATE_TIMEOUT_MS = 60_000;
const GATE_OUT_MAX = 64 * 1024;

/** A number from THIS process's environment (E2E_PROOF_MCP_<name>), never from a tool argument. */
function envNumber(name: string, fallback: number): number {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const roundTimeoutMs = () => envNumber('PROOF_ROUND_TIMEOUT_MS', 30 * 60_000);
const totalTimeMs = () => envNumber('PROOF_TOTAL_MS', 2 * 3_600_000);
const envStepTimeoutMs = () => envNumber('PROOF_ENV_TIMEOUT_MS', 5 * 60_000);
const slotWaitMs = () => envNumber('PROOF_SLOT_WAIT_MS', 30 * 60_000);

/** KEEP_ENV / SKIP_ENV_GUARD: the CLI's or the server's own environment, never an argument. */
const keepEnv = () => process.env.KEEP_ENV === '1';
const skipEnvGuard = () => process.env.SKIP_ENV_GUARD === '1';

export class ProofError extends Error {}

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:proof]', ...args);

/* ------------------------------------------------------------------ */
/* the project and its config                                          */
/* ------------------------------------------------------------------ */

/**
 * The project folder, as term_start resolves it: through file-roots (the stdio
 * roots), realpath'd, a directory. The CLI is the person's own shell, so it is
 * judged as stdio too.
 */
export function resolveProject(raw: unknown): string {
  if (raw !== undefined && typeof raw !== 'string') throw new ProofError('project must be a path.');
  const asked = raw || process.cwd();
  if (asked.includes('\0')) throw new ProofError('project may not contain a NUL byte.');
  const refusal = pathRefusal(asked, 'stdio');
  if (refusal) throw new ProofError(refusal);
  const project = realLanding(path.resolve(process.cwd(), asked));
  if (!project || !fs.existsSync(project) || !fs.statSync(project).isDirectory())
    throw new ProofError('project is not a directory.');
  return project;
}

export interface ProofConfig {
  run: string[];
  /** Project-relative, when the suite writes its report to a fixed place. */
  report?: string;
  /** Project-relative files or folders hashed into the proof record (default: test-looking paths). */
  suiteFiles?: string[];
  routes: { githubIssue: boolean; agentSay: boolean };
  env: { up: string; down: string; verifyUrl: string; verifyAbsent: string };
}

/**
 * The `proof` section of e2e-suite.config.json (the shipped template carries it):
 *
 *   "proof": {
 *     "run": ["npx", "playwright", "test"],      argv, never a shell string; required
 *     "report": "test-results/last-run.json",    optional; else $E2E_PROOF_REPORT
 *     "suiteFiles": ["tests"],                   optional
 *     "routes": { "githubIssue": false, "agentSay": false }
 *   }
 *
 * Strict: an unknown key in `proof` or `proof.routes` is an error, so a misspelt
 * switch is never silently read as off.
 */
export function loadConfig(project: string): ProofConfig {
  const file = path.join(project, CONFIG_NAME);
  const refusal = pathRefusal(file, 'stdio');
  if (refusal) throw new ProofError(refusal);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new ProofError(`the project has no ${CONFIG_NAME} (suite_scaffold writes one).`);
  }
  if (!st.isFile()) throw new ProofError(`the project's ${CONFIG_NAME} is not a regular file (a symlink is refused).`);
  if (st.size > CONFIG_MAX_BYTES) throw new ProofError(`the project's ${CONFIG_NAME} is over ${CONFIG_MAX_BYTES} bytes.`);
  let cfg: Record<string, unknown>;
  try {
    cfg = JSON.parse(readNoFollow(file, CONFIG_MAX_BYTES)) as Record<string, unknown>;
  } catch {
    // JSON.parse's own message quotes the file, so it is not passed on.
    throw new ProofError(`the project's ${CONFIG_NAME} does not parse as JSON.`);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new ProofError(`${CONFIG_NAME} is not a JSON object.`);

  const proof = cfg.proof as Record<string, unknown> | undefined;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof))
    throw new ProofError(`${CONFIG_NAME} has no "proof" section: set proof.run to the suite's command as an argv array.`);
  const unknownKey = Object.keys(proof).find((k) => !['run', 'report', 'suiteFiles', 'routes'].includes(k));
  if (unknownKey) throw new ProofError(`${CONFIG_NAME}: proof has an unknown key (${clip(unknownKey)}); allowed: run, report, suiteFiles, routes.`);

  const run = proof.run;
  if (!Array.isArray(run) || !run.length || run.length > ARGV_MAX)
    throw new ProofError(`${CONFIG_NAME}: proof.run must be a non-empty argv array (at most ${ARGV_MAX} items).`);
  for (const a of run) {
    if (typeof a !== 'string' || a.includes('\0') || Buffer.byteLength(a) > ARG_MAX_BYTES)
      throw new ProofError(`${CONFIG_NAME}: every proof.run item must be a string with no NUL, at most ${ARG_MAX_BYTES} bytes.`);
  }
  if (!run[0]) throw new ProofError(`${CONFIG_NAME}: proof.run[0] (the program) may not be empty.`);
  // runEnv() strips the slot's holder marker, so a command that takes the slot
  // again would queue behind this loop's own ticket until the round times out.
  // Refused here, before anything runs.
  const program = path.basename(run[0] as string).replace(/\.(cmd|exe|js|mjs)$/i, '');
  if (program === 'e2e-proof-mcp-slot' || program === 'slot-bin' || (run as string[]).some((a) => a.startsWith('--slot')))
    throw new ProofError(
      `${CONFIG_NAME}: proof.run must be the BARE test command, not wrapped in the e2e slot ` +
        '(e2e-proof-mcp-slot or --slot): the loop runs it under the slot itself.',
    );

  let report: string | undefined;
  if (proof.report !== undefined && proof.report !== '') {
    if (typeof proof.report !== 'string' || /[\u0000-\u001f\u007f]/.test(proof.report) || path.isAbsolute(proof.report))
      throw new ProofError(`${CONFIG_NAME}: proof.report must be a project-relative path with no control characters.`);
    report = proof.report;
  }

  let suiteFiles: string[] | undefined;
  if (proof.suiteFiles !== undefined) {
    if (!Array.isArray(proof.suiteFiles) || proof.suiteFiles.some((p) => typeof p !== 'string' || !p || path.isAbsolute(p) || /[\u0000-\u001f]/.test(p)))
      throw new ProofError(`${CONFIG_NAME}: proof.suiteFiles must be a list of project-relative paths.`);
    suiteFiles = (proof.suiteFiles as string[]).map((p) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/\/+$/, ''));
    if (suiteFiles.some((p) => p === '..' || p.startsWith('../')))
      throw new ProofError(`${CONFIG_NAME}: proof.suiteFiles may not leave the project.`);
  }

  const routes = { githubIssue: false, agentSay: false };
  if (proof.routes !== undefined) {
    const r = proof.routes as Record<string, unknown>;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ProofError(`${CONFIG_NAME}: proof.routes must be an object.`);
    for (const [k, v] of Object.entries(r)) {
      if (k !== 'githubIssue' && k !== 'agentSay')
        throw new ProofError(`${CONFIG_NAME}: proof.routes has an unknown switch (${clip(k)}); the switches are githubIssue and agentSay.`);
      if (typeof v !== 'boolean') throw new ProofError(`${CONFIG_NAME}: proof.routes.${k} must be true or false.`);
      routes[k] = v;
    }
  }

  const e = (cfg.env ?? {}) as Record<string, unknown>;
  if (typeof e !== 'object' || Array.isArray(e)) throw new ProofError(`${CONFIG_NAME}: env must be an object.`);
  const str = (k: string): string => {
    const v = e[k];
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string' || v.includes('\0')) throw new ProofError(`${CONFIG_NAME}: env.${k} must be a string.`);
    return v;
  };
  return {
    run: run as string[],
    report,
    suiteFiles,
    routes,
    env: { up: str('up'), down: str('down'), verifyUrl: str('verifyUrl'), verifyAbsent: str('verifyAbsent') },
  };
}

/* ------------------------------------------------------------------ */
/* files: server-fixed, path-safe                                      */
/* ------------------------------------------------------------------ */

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** Read a regular file without following a final symlink, up to `max` bytes. */
function readNoFollow(file: string, max: number): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ProofError(`${path.basename(file)} is not a regular file.`);
    if (st.size > max) throw new ProofError(`${path.basename(file)} is over ${max} bytes.`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * <project>/<segs…>, each lstat'd from the project down: a symlink or a
 * non-directory anywhere is refused, a missing one is made (one level at a time,
 * mode 0700) only when `create`. The project itself is a realpath already.
 */
export function safeDir(project: string, segs: string[], create: boolean): string {
  if (pathRefusal(project, 'stdio')) throw new ProofError('the project is outside the allowed roots.');
  if (realLanding(project) !== project) throw new ProofError('the project folder is not a plain realpath.');
  let cur = project;
  for (const seg of segs) {
    if (!NAME_RE.test(seg) && seg !== PROOF_DIR) throw new ProofError('refused: not a server-made folder name.');
    cur = path.join(cur, seg);
    const rel = path.relative(project, cur);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (!st) {
      if (!create) throw new ProofError(`${rel} does not exist.`);
      fs.mkdirSync(cur, { mode: 0o700 });
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink()) throw new ProofError(`refused: ${rel} is a symlink; the proof loop writes only into real folders inside the project.`);
    if (!st.isDirectory()) throw new ProofError(`refused: ${rel} is not a folder.`);
  }
  if (fs.realpathSync(cur) !== cur) throw new ProofError(`refused: ${path.relative(project, cur)} does not resolve to itself.`);
  return cur;
}

/**
 * Write <project>/<segs…>/<name>: temp file (O_EXCL, no-follow, `mode`), then a
 * rename over a target that is absent or a regular file. A symlink, a folder or
 * anything else at the target is refused and nothing is written.
 */
export function writeServerFile(project: string, segs: string[], name: string, data: string, mode = 0o600): string {
  if (!NAME_RE.test(name)) throw new ProofError('refused: not a server-made file name.');
  const dir = safeDir(project, segs, true);
  const target = path.join(dir, name);
  const targetOk = () => {
    try {
      const st = fs.lstatSync(target);
      if (!st.isFile()) throw new ProofError(`refused: ${path.relative(project, target)} exists and is not a regular file.`);
    } catch (err) {
      if (err instanceof ProofError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  };
  targetOk();
  const tmp = path.join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode);
  try {
    try {
      fs.writeSync(fd, data);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    safeDir(project, segs, false);
    targetOk();
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return target;
}

/** A new file, opened for the run's output: O_EXCL and no-follow, so nothing planted is written through. */
function openNewFile(dir: string, name: string): number {
  if (!NAME_RE.test(name)) throw new ProofError('refused: not a server-made file name.');
  return fs.openSync(path.join(dir, name), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
}

/**
 * The config-named report path: project-relative, through file-roots, landing
 * inside the project, and no symlink on any component from the project down.
 */
function configReportPath(project: string, rel: string): string {
  const abs = path.resolve(project, rel);
  const refusal = pathRefusal(abs, 'stdio');
  if (refusal) throw new ProofError(`proof.report: ${refusal}`);
  const inside = (p: string) => p === project || p.startsWith(project + path.sep);
  if (!inside(abs)) throw new ProofError('proof.report leaves the project.');
  const real = realLanding(abs);
  if (!real || !inside(real)) throw new ProofError('proof.report resolves outside the project.');
  let cur = project;
  for (const seg of path.relative(project, abs).split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) throw new ProofError('refused: proof.report passes through a symlink.');
    } catch (err) {
      if (err instanceof ProofError) throw err;
      break; // not there yet: the run writes it
    }
  }
  return abs;
}

/* ------------------------------------------------------------------ */
/* the run environment                                                 */
/* ------------------------------------------------------------------ */

// runEnv(), the environment of every command the loop runs, lives in src/run-env.ts (a leaf
// module, so src/change-paths.ts can use it too) and is re-exported here.
export { runEnv };

/* ------------------------------------------------------------------ */
/* running a command: argv, its own process group, a deadline          */
/* ------------------------------------------------------------------ */

interface ProcResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

const winQuote = (a: string) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`);

function killGroup(pid: number, sig: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    taskkillTree(pid);
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    /* the group is gone */
  }
}

/**
 * Run `argv` (or a shell command, for env.up/down) as src/slot-cli.ts runs a
 * command: a group leader of its own (POSIX `detached`), so a timeout or an abort
 * ends the whole tree; the Windows side goes through the shell as slot-cli's does
 * (UNVERIFIED ON WINDOWS). Output goes to the run's log fd, never this process's
 * stdout (the MCP stream). Resolves; never rejects.
 */
function runProc(
  cmd: { argv: string[] } | { shell: string },
  opts: { cwd: string; env: NodeJS.ProcessEnv; out: number; timeoutMs: number; signal?: AbortSignal; onSpawn?: (pid: number) => void },
): Promise<ProcResult> {
  return new Promise((resolve) => {
    const stdio: StdioOptions = ['ignore', opts.out, opts.out];
    let child: ReturnType<typeof spawn>;
    try {
      if ('shell' in cmd) {
        child =
          process.platform === 'win32'
            ? spawn(cmd.shell, { shell: true, cwd: opts.cwd, env: opts.env, stdio, windowsHide: true })
            : spawn('/bin/sh', ['-c', cmd.shell], { cwd: opts.cwd, env: opts.env, stdio, detached: true });
      } else {
        child =
          process.platform === 'win32'
            ? spawn(cmd.argv.map(winQuote).join(' '), { shell: true, cwd: opts.cwd, env: opts.env, stdio, windowsHide: true })
            : spawn(cmd.argv[0], cmd.argv.slice(1), { cwd: opts.cwd, env: opts.env, stdio, detached: true });
      }
    } catch (err) {
      resolve({ code: 127, signal: null, timedOut: false, aborted: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let hardKill: NodeJS.Timeout | undefined;
    const stop = (why: 'timeout' | 'abort') => {
      if (settled || !child.pid) return;
      if (why === 'timeout') timedOut = true;
      else aborted = true;
      killGroup(child.pid, 'SIGTERM');
      hardKill = setTimeout(() => child.pid && killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => stop('timeout'), Math.max(1, opts.timeoutMs));
    const onAbort = () => stop('abort');
    if (opts.signal?.aborted) queueMicrotask(onAbort);
    else opts.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (r: ProcResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      opts.signal?.removeEventListener('abort', onAbort);
      // A timed-out or cancelled command's whole group goes. A command that exited on
      // its own keeps what it started (env.up may start a server env.down stops), as
      // slot-cli's runChild does.
      if ((timedOut || aborted) && child.pid && process.platform !== 'win32') killGroup(child.pid, 'SIGKILL');
      resolve(r);
    };
    child.once('spawn', () => child.pid && opts.onSpawn?.(child.pid));
    child.once('error', (err) => finish({ code: 127, signal: null, timedOut, aborted, error: err.message }));
    child.once('exit', (code, sig) => finish({ code, signal: sig, timedOut, aborted }));
  });
}

const procText = (r: ProcResult) =>
  r.timedOut ? 'timed out' : r.aborted ? 'was cancelled' : r.error ? `could not start (${clip(r.error)})` : r.signal ? `died of ${r.signal}` : `exited ${r.code}`;

/* ------------------------------------------------------------------ */
/* verifyUrl: through the exfil guard, the one outward request         */
/* ------------------------------------------------------------------ */

/**
 * Fetch the configured verifyUrl after env.up and compare verifyAbsent locally.
 * The ONE network call in this module: the URL passes guardOutbound (the shared
 * exfil guard, src/exfil.ts) first, and the egress guard when this process is a
 * remote instance. Redirects are refused, not followed; the body is capped.
 * Returns why the environment is not up, or null.
 */
async function fetchVerifyUrl(url: string, absent: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'env.verifyUrl is not a URL.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'env.verifyUrl must be http or https.';
  const guard = guardOutbound(url, secretInventory());
  if (!guard.ok) return `env.verifyUrl refused by the exfil guard: ${guard.reason}`;
  if (egressRestricted()) {
    try {
      await assertEgressAllowed(url);
    } catch (err) {
      return `env.verifyUrl refused by the egress guard: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
  } catch {
    return 'env.verifyUrl is unreachable.';
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return `env.verifyUrl answered a redirect (HTTP ${res.status}); it must answer directly.`;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return `env.verifyUrl answered HTTP ${res.status}.`;
  }
  if (!absent) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  try {
    while (reader && size < VERIFY_BODY_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  } catch {
    return 'env.verifyUrl body could not be read.';
  } finally {
    await reader?.cancel().catch(() => {});
  }
  const body = Buffer.concat(chunks).subarray(0, VERIFY_BODY_MAX).toString('utf8');
  return body.includes(absent) ? 'env.verifyAbsent text is present at env.verifyUrl: test mode did not take effect.' : null;
}

/* ------------------------------------------------------------------ */
/* git: the commit, the tested tree, the suite files                   */
/* ------------------------------------------------------------------ */

interface TreeFacts {
  commit: string | null;
  tree: string;
  clean: boolean;
  suiteFiles: Record<string, string>;
}

// DEFAULT_SUITE (paths a suite lives in when the config names none) is single-sourced in
// src/change-paths.ts.

export function git(project: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: project,
    env: runEnv({ GIT_OPTIONAL_LOCKS: '0', ...extraEnv }),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) throw new ProofError(`git ${args[0]} failed${r.error ? ` (${clip(r.error.message)})` : ` (exit ${r.status})`}.`);
  return r.stdout;
}

/**
 * The tree as it is on disk, as a git tree id: a temporary index (in a temp
 * folder, removed after) seeded from HEAD, `git add -A` of the project with
 * .e2e-proof excluded, `git write-tree`. Ignored files are not part of it. This
 * writes blob objects into the repo's object store (git gc collects them) and
 * touches neither the real index nor the work tree. Suite files are read off the
 * same index, so their ids are git blob ids.
 */
function treeFacts(project: string, suite: string[] | undefined): TreeFacts {
  const commit = (() => {
    try {
      return git(project, ['rev-parse', '--verify', '-q', 'HEAD']).trim() || null;
    } catch {
      return null;
    }
  })();
  git(project, ['rev-parse', '--git-dir']); // not a repository: throws
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-proof-idx-'));
  try {
    const idx = { GIT_INDEX_FILE: path.join(tmp, 'index') };
    if (commit) git(project, ['read-tree', 'HEAD'], idx);
    git(project, ['add', '-A', '--', '.', `:(exclude)${PROOF_DIR}`], idx);
    const tree = git(project, ['write-tree'], idx).trim();
    const suiteFiles: Record<string, string> = {};
    for (const entry of git(project, ['ls-files', '-s', '-z'], idx).split('\0')) {
      const m = /^\d+ ([0-9a-f]{40,64}) \d\t(.+)$/s.exec(entry);
      if (!m) continue;
      const p = m[2];
      const wanted =
        p === CONFIG_NAME ||
        (suite ? suite.some((s) => p === s || p.startsWith(`${s}/`)) : DEFAULT_SUITE.test(p));
      if (wanted) suiteFiles[p] = m[1];
    }
    const status = git(project, ['status', '--porcelain', '-z', '--untracked-files=normal', '--', '.', `:(exclude)${PROOF_DIR}`]);
    return { commit, tree, clean: status.length === 0, suiteFiles };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* reading the audit                                                   */
/* ------------------------------------------------------------------ */

export interface Counts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

interface ParsedDossier {
  header: string[];
  body: string;
}

interface AuditRead {
  counts?: Counts;
  dossiers: ParsedDossier[];
  problem?: string;
}

/** A line printed outside a fence: no control characters, no markup. */
const plain = (s: string) =>
  s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s: string, n = 200) => {
  const p = plain(s);
  return p.length > n ? `${p.slice(0, n)}… (cut)` : p;
};

/**
 * suite_audit's result is text. Read it line by line with every fenced span set
 * aside first: the fence body is suite-authored and may hold anything, a fake
 * count line or a fake `--- FAILURE` marker included, but it cannot hold the
 * close tag (wrapUntrusted escapes it). Counts and markers are read only from
 * the server-authored lines outside the fences.
 */
function readAudit(result: CallToolResult): AuditRead {
  const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
  if (result.isError) return { dossiers: [], problem: 'suite_audit could not audit the report (see the quarantined text in the run report).' };
  const outside: string[] = [];
  const dossiers: ParsedDossier[] = [];
  let cur: ParsedDossier | undefined;
  let fence: string[] | undefined;
  for (const line of text.split('\n')) {
    if (fence) {
      if (line === '</untrusted-content>') {
        if (cur && !cur.body) cur.body = fence.join('\n');
        fence = undefined;
      } else fence.push(line);
      continue;
    }
    if (line.startsWith('<untrusted-content source="')) {
      fence = [];
      continue;
    }
    outside.push(line);
    const marker = /^--- FAILURE (\d+)\/(\d+) ---$/.exec(line);
    if (marker) {
      cur = { header: [], body: '' };
      dossiers.push(cur);
      continue;
    }
    if (cur && /^(test|location|status|attachments|hint):\s/.test(line)) cur.header.push(plain(line));
  }
  if (fence) return { dossiers: [], problem: 'suite_audit returned an unclosed quarantine fence.' };

  let counts: Counts | undefined;
  let clean = false;
  for (const line of outside) {
    let m: RegExpExecArray | null;
    if ((m = /^AUDIT CLEAN: (\d+)\/(\d+) tests passing\./.exec(line))) {
      clean = true;
      counts ??= { total: +m[2], passed: +m[1], failed: 0, skipped: +m[2] - +m[1] };
    } else if ((m = /^TAP: (\d+) tests — (\d+) pass, (\d+) fail, (\d+) skipped, (\d+) todo(?:; plus (\d+) failing suite)?/.exec(line))) {
      counts = { total: +m[1], passed: +m[2], failed: +m[3] + +(m[6] ?? 0), skipped: +m[4] + +m[5] };
    } else if ((m = /^check log: (\d+) passed, (\d+) failed \(its own footer\)\./.exec(line))) {
      counts = { total: +m[1] + +m[2], passed: +m[1], failed: +m[2], skipped: 0 };
    } else if ((m = /^(\d+)\/(\d+) passing, (\d+) failing\.$/.exec(line))) {
      counts = { total: +m[2], passed: +m[1], failed: +m[3], skipped: Math.max(0, +m[2] - +m[1] - +m[3]) };
    }
  }
  if (!counts) return { dossiers: [], problem: 'suite_audit returned no count line this loop can read.' };
  if (clean && counts.failed !== 0) return { dossiers: [], problem: 'suite_audit said clean but counted failures.' };
  if (dossiers.length > counts.failed) return { dossiers: [], problem: 'suite_audit returned more dossiers than failures.' };
  if (!clean && counts.failed === 0) return { dossiers: [], problem: 'suite_audit returned no clean line for a run with no failure.' };
  return { counts, dossiers };
}

/** A Playwright JSON report's own `stats.flaky`: a test that passed only on a retry. 0 for any other format. */
function playwrightFlaky(report: string): number {
  if (!/^\s*\{/.test(report)) return 0;
  try {
    const n = Number((JSON.parse(report) as { stats?: { flaky?: unknown } }).stats?.flaky);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/* ------------------------------------------------------------------ */
/* run state                                                           */
/* ------------------------------------------------------------------ */

export interface Round {
  n: number;
  startedAt: string;
  durationMs: number;
  /** What the run command did, in this server's words. */
  outcome: string;
  exitCode: number | null;
  counts?: Counts;
  failIds: string[];
  /** Failures the report counted with no dossier to give an id to (a check() log's unnamed ones). */
  unnamed: number;
  /** Playwright retries that passed. */
  flaky: number;
  problems: string[];
  log: string;
}

export interface FailureEntry {
  round: number;
  header: string[];
  body: string;
}

export interface VerdictEntry {
  verdict: Verdict;
  /** Model-written. Data only: cut, then fenced when rendered; never in a path, command or request. */
  reason?: string;
}

export interface RunState {
  runId: string;
  project: string;
  createdAt: number;
  updatedAt: number;
  status: Status;
  summary: string;
  rounds: Round[];
  failures: Record<string, FailureEntry>;
  verdicts: Record<string, VerdictEntry>;
  flakes: string[];
  problems: string[];
  /** Project-relative path of the proof record, once written. */
  record?: string;
  /** suite_audit's error text, kept for the run report (fenced there). */
  auditError?: string;
  routes: { githubIssue: boolean; agentSay: boolean };
}

/** Where runs live between calls. MCP: this process's memory. CLI: runs/<id>/state.json. */
export interface RunStore {
  get(project: string, runId: string): RunState | undefined;
  put(s: RunState): void;
  /** The run a failure id belongs to, when this store knows. */
  owner(failId: string): string | undefined;
}

export class MemoryStore implements RunStore {
  private runs = new Map<string, RunState>();
  private ids = new Map<string, string>();
  get(_project: string, runId: string) {
    return this.runs.get(runId);
  }
  put(s: RunState) {
    this.runs.set(s.runId, s);
    for (const id of Object.keys(s.failures)) this.ids.set(id, s.runId);
  }
  owner(failId: string) {
    return this.ids.get(failId);
  }
}

/**
 * The CLI's store. The file is server-written (mode 600) and validated on read,
 * but a same-user process can edit it. That is harmless by construction: loaded
 * state can only route verdicts. Green and the record come only from counts of a
 * round THIS process just ran.
 */
export class FileStore implements RunStore {
  get(project: string, runId: string): RunState | undefined {
    if (!RUN_ID_RE.test(runId)) return undefined;
    let dir: string;
    try {
      dir = safeDir(project, [PROOF_DIR, 'runs', runId], false);
    } catch {
      return undefined;
    }
    let raw: string;
    try {
      raw = readNoFollow(path.join(dir, 'state.json'), STATE_MAX_BYTES);
    } catch {
      return undefined;
    }
    let s: RunState;
    try {
      s = JSON.parse(raw) as RunState;
    } catch {
      throw new ProofError(`the saved state of ${runId} does not parse; start a new run.`);
    }
    const bad =
      !s ||
      s.runId !== runId ||
      s.project !== project ||
      typeof s.createdAt !== 'number' ||
      !['GREEN', 'NEEDS_ADJUDICATION', 'NOT_GREEN', 'FLAKY'].includes(s.status) ||
      !Array.isArray(s.rounds) ||
      !s.failures ||
      typeof s.failures !== 'object' ||
      !s.verdicts ||
      typeof s.verdicts !== 'object' ||
      Object.keys(s.failures).some((k) => !FAIL_ID_RE.test(k)) ||
      Object.entries(s.verdicts).some(([k, v]) => !FAIL_ID_RE.test(k) || !VERDICTS.includes(v?.verdict)) ||
      s.rounds.some((r) => !Array.isArray(r?.failIds) || r.failIds.some((k) => !FAIL_ID_RE.test(k)));
    if (bad) throw new ProofError(`the saved state of ${runId} is not one this loop wrote; start a new run.`);
    return s;
  }
  put(s: RunState) {
    writeServerFile(s.project, [PROOF_DIR, 'runs', s.runId], 'state.json', JSON.stringify(s));
  }
  owner() {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* verdicts                                                            */
/* ------------------------------------------------------------------ */

export interface VerdictInput {
  run: string;
  items: { id: string; verdict: string; reason?: string }[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The MCP shape: `{ run, items: [{ id, verdict, reason? }] }`. A list, so a duplicate id stays visible. */
export function parseVerdictArg(v: unknown): VerdictInput {
  if (!isObj(v)) throw new ProofError('verdicts must be an object: { run, items: [{ id, verdict, reason? }] }.');
  const extra = Object.keys(v).find((k) => k !== 'run' && k !== 'items');
  if (extra) throw new ProofError(`verdicts has an unknown key (${clip(extra, 40)}); allowed: run, items.`);
  if (typeof v.run !== 'string') throw new ProofError('verdicts.run must be the run id proof_run returned.');
  if (!Array.isArray(v.items) || !v.items.length || v.items.length > VERDICTS_MAX)
    throw new ProofError(`verdicts.items must be a list of 1 to ${VERDICTS_MAX} entries.`);
  const items = v.items.map((it, i) => {
    if (!isObj(it)) throw new ProofError(`verdicts.items[${i}] must be an object.`);
    const bad = Object.keys(it).find((k) => !['id', 'verdict', 'reason'].includes(k));
    if (bad) throw new ProofError(`verdicts.items[${i}] has an unknown key (${clip(bad, 40)}); allowed: id, verdict, reason.`);
    if (typeof it.id !== 'string' || typeof it.verdict !== 'string')
      throw new ProofError(`verdicts.items[${i}] needs a string id and a string verdict.`);
    if (it.reason !== undefined && typeof it.reason !== 'string') throw new ProofError(`verdicts.items[${i}].reason must be a string.`);
    return { id: it.id, verdict: it.verdict, ...(it.reason !== undefined ? { reason: it.reason as string } : {}) };
  });
  return { run: v.run, items };
}

/**
 * The CLI's verdict file: exactly `{ "run": "<run id>", "verdicts": { "<fail id>":
 * "<VERDICT>" | { "verdict": "<VERDICT>", "reason": "…" } } }`. JSON.parse keeps
 * the last of two equal keys, so the raw text is counted for repeats first.
 */
export function parseVerdictFile(raw: string): VerdictInput {
  if (Buffer.byteLength(raw) > VERDICT_FILE_MAX_BYTES) throw new ProofError(`the verdict file is over ${VERDICT_FILE_MAX_BYTES} bytes.`);
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new ProofError('the verdict file does not parse as JSON.');
  }
  if (!isObj(v)) throw new ProofError('the verdict file must be a JSON object: { "run": …, "verdicts": { … } }.');
  const extra = Object.keys(v).find((k) => k !== 'run' && k !== 'verdicts');
  if (extra || !('run' in v) || !('verdicts' in v))
    throw new ProofError('the verdict file must have exactly two keys: "run" and "verdicts".');
  if (typeof v.run !== 'string') throw new ProofError('"run" must be the run id the loop printed.');
  if (!isObj(v.verdicts)) throw new ProofError('"verdicts" must be an object of failure id → verdict.');
  const seen = new Map<string, number>();
  for (const m of raw.matchAll(/(?<!\\)"(fail-[^"\\]*)"\s*:/g)) seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
  const dup = [...seen].find(([, n]) => n > 1);
  if (dup) throw new ProofError(`the verdict file names ${clip(dup[0], 40)} more than once.`);
  const items = Object.entries(v.verdicts).map(([id, val]) => {
    if (typeof val === 'string') return { id, verdict: val };
    if (!isObj(val)) throw new ProofError(`the verdict for ${clip(id, 40)} must be a string or { verdict, reason }.`);
    const bad = Object.keys(val).find((k) => k !== 'verdict' && k !== 'reason');
    if (bad || typeof val.verdict !== 'string' || (val.reason !== undefined && typeof val.reason !== 'string'))
      throw new ProofError(`the verdict for ${clip(id, 40)} must be { "verdict": string, "reason"?: string }.`);
    return { id, verdict: val.verdict, ...(val.reason !== undefined ? { reason: val.reason as string } : {}) };
  });
  if (!items.length || items.length > VERDICTS_MAX) throw new ProofError(`"verdicts" must hold 1 to ${VERDICTS_MAX} entries.`);
  return { run: v.run, items };
}

/** Model-written text, kept as data: control characters out, cut to REASON_MAX. */
const cleanReason = (s: string) => {
  const flat = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ');
  return flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX)}… (cut)` : flat;
};

/**
 * Check a whole batch before any of it is applied: the run is this one and still
 * open; every id is one of the CURRENT round's ids (an id that is unknown, of
 * another run, of a closed round, already adjudicated or repeated is refused);
 * every verdict is exactly one of VERDICTS. Throws on the first refusal, having
 * applied nothing.
 */
function checkVerdicts(s: RunState, input: VerdictInput, store: RunStore): VerdictEntry[] {
  const open = new Set(s.rounds[s.rounds.length - 1]?.failIds ?? []);
  const seen = new Set<string>();
  return input.items.map(({ id, verdict, reason }) => {
    const shown = clip(id, 40);
    if (!FAIL_ID_RE.test(id)) throw new ProofError(`refused: ${shown} is not a failure id (fail-<16 hex>). Nothing was applied.`);
    if (seen.has(id)) throw new ProofError(`refused: ${id} appears twice. Nothing was applied.`);
    seen.add(id);
    if (!s.failures[id]) {
      const other = store.owner(id);
      throw new ProofError(
        other && other !== s.runId
          ? `refused: ${id} belongs to another run, not ${s.runId}. Nothing was applied.`
          : `refused: ${id} is unknown to run ${s.runId}. Nothing was applied.`,
      );
    }
    if (!open.has(id)) throw new ProofError(`refused: ${id} is from an earlier, closed round of ${s.runId}. Nothing was applied.`);
    if (s.verdicts[id]) throw new ProofError(`refused: ${id} already has a verdict (${s.verdicts[id].verdict}). Nothing was applied.`);
    if (!(VERDICTS as readonly string[]).includes(verdict))
      throw new ProofError(`refused: the verdict for ${id} must be exactly one of ${VERDICTS.join(', ')}. Nothing was applied.`);
    return { verdict: verdict as Verdict, ...(reason ? { reason: cleanReason(reason) } : {}) };
  });
}

/* ------------------------------------------------------------------ */
/* one round                                                           */
/* ------------------------------------------------------------------ */

interface RoundOut {
  round: Round;
  dossiers: ParsedDossier[];
  /** Tree facts read BEFORE the run, when they could be read. */
  before?: TreeFacts;
  treeProblem?: string;
  /** The tree id read AFTER the run. */
  afterTree?: string;
  auditError?: string;
}

/**
 * The anti-loosening gate for one round: `gate.mjs loosen HEAD^{tree} <the tree on disk>
 * --no-product-escape`, run as an argv under runEnv() with a deadline, its output in
 * runs/<id>/round-<n>.gate. HEAD is the baseline, so only UNCOMMITTED loosening stops the
 * loop; a committed one is the commit-msg hook's and CI's to judge (with its trailer).
 * Returns why the suite may not run, or null. Anything but a clean pass is a reason: a
 * finding, an internal error, a timeout (fail closed).
 */
async function loosenGate(project: string, dir: string, runId: string, n: number, tree: string, signal?: AbortSignal): Promise<string | null> {
  const name = `round-${n}.gate`;
  const where = path.posix.join(PROOF_DIR, 'runs', runId, name);
  const gfd = openNewFile(dir, name);
  let r: ProcResult;
  try {
    r = await runProc(
      { argv: [process.execPath, LOOSEN_GATE, 'loosen', 'HEAD^{tree}', tree, '--no-product-escape'] },
      { cwd: project, env: runEnv({ GIT_OPTIONAL_LOCKS: '0' }), out: gfd, timeoutMs: GATE_TIMEOUT_MS, signal },
    );
  } finally {
    fs.closeSync(gfd);
  }
  if (r.code === 0 && !r.timedOut && !r.aborted && !r.error) return null;
  if (r.code !== 1 || r.timedOut || r.aborted || r.error) return `the gate ${procText(r)} (fail closed; see ${where}).`;
  const buf = Buffer.alloc(GATE_OUT_MAX);
  let got = 0;
  try {
    const fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | NOFOLLOW);
    try {
      got = fs.readSync(fd, buf, 0, GATE_OUT_MAX, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* the reason below still stops the round */
  }
  const found: string[] = [];
  for (const line of buf.subarray(0, got).toString('utf8').split('\n')) {
    let f: { kind?: unknown; path?: unknown; line?: unknown; waived?: unknown };
    try {
      f = JSON.parse(line);
    } catch {
      continue;
    }
    if (f && typeof f.kind === 'string' && !f.waived) found.push(`${clip(f.kind, 40)} at ${clip(String(f.path), 200)}:${Number(f.line) || 0}`);
  }
  return (
    `the working tree weakens a test against HEAD (${found.slice(0, 10).join('; ') || `see ${where}`}). ` +
    'Restore the check, or commit the change with the product change that explains it (or a Test-Loosening-OK trailer) and run again.'
  );
}

async function runRound(
  project: string,
  cfg: ProofConfig,
  s: RunState,
  deadline: number,
  signal: AbortSignal | undefined,
  progress: (phase: string) => void,
  skipLoosenGate = false,
): Promise<RoundOut> {
  const n = s.rounds.length + 1;
  const segs = [PROOF_DIR, 'runs', s.runId];
  const dir = safeDir(project, segs, false);
  const logName = `round-${n}.log`;
  const round: Round = {
    n,
    startedAt: new Date().toISOString(),
    durationMs: 0,
    outcome: 'did not run',
    exitCode: null,
    failIds: [],
    unnamed: 0,
    flaky: 0,
    problems: [],
    log: path.posix.join(PROOF_DIR, 'runs', s.runId, logName),
  };
  const out: RoundOut = { round, dossiers: [] };
  const reportAbs = cfg.report ? configReportPath(project, cfg.report) : path.join(dir, `round-${n}.report`);
  const sig = (p: string): string | null => {
    try {
      const st = fs.lstatSync(p);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  };
  const reportBefore = sig(reportAbs);

  try {
    out.before = treeFacts(project, cfg.suiteFiles);
  } catch (err) {
    out.treeProblem = err instanceof Error ? err.message : String(err);
  }

  const fd = openNewFile(dir, logName);
  const childEnv = runEnv({ [REPORT_ENV]: reportAbs, PLAYWRIGHT_JSON_OUTPUT_NAME: reportAbs, PLAYWRIGHT_JSON_OUTPUT: reportAbs });
  const guard = !skipEnvGuard();
  let slot: SlotHandle | undefined;
  const started = Date.now();
  let spawnAt = 0;
  try {
    // Before the slot: a round whose working tree weakens a test against HEAD does not
    // run. No HEAD (or no tree): no baseline, so no gate.
    if (!skipLoosenGate && out.before?.commit) {
      progress('the anti-loosening gate');
      const why = await loosenGate(project, dir, s.runId, n, out.before.tree, signal);
      if (why) {
        round.problems.push(`FAILED step: loosening gate: ${why} The suite did not run.`);
        return out;
      }
    }
    const parent = await heldByAncestor();
    if (!parent) {
      progress('waiting for the machine-wide e2e slot');
      try {
        slot = await acquireSlot({
          command: `proof_run: ${cfg.run.join(' ')}`,
          cwd: project,
          via: 'proof_run',
          maxWaitMs: Math.max(1, Math.min(slotWaitMs(), deadline - Date.now())),
          signal,
        });
      } catch (err) {
        round.outcome = 'did not run: the e2e slot was not free';
        round.problems.push(err instanceof SlotError ? clip(err.message, 400) : `slot: ${clip(String(err))}`);
        return out;
      }
    }
    try {
      if (guard && cfg.env.up) {
        progress('env.up');
        const r = await runProc({ shell: cfg.env.up }, { cwd: project, env: childEnv, out: fd, timeoutMs: envStepTimeoutMs(), signal });
        if (r.code !== 0 || r.timedOut || r.aborted) {
          round.problems.push(`FAILED step: env.up ${procText(r)}; the suite did not run.`);
          return out;
        }
      }
      if (guard && cfg.env.verifyUrl) {
        progress('env.verifyUrl');
        const why = await fetchVerifyUrl(cfg.env.verifyUrl, cfg.env.verifyAbsent);
        if (why) {
          round.problems.push(`FAILED step: ${why} The suite did not run.`);
          return out;
        }
      }
      if (signal?.aborted) {
        round.problems.push('cancelled before the suite ran.');
        return out;
      }
      progress('running the suite');
      spawnAt = Date.now();
      const r = await runProc(
        { argv: cfg.run },
        {
          cwd: project,
          env: childEnv,
          out: fd,
          timeoutMs: Math.max(1, Math.min(roundTimeoutMs(), deadline - Date.now())),
          signal,
          onSpawn: (pid) => void slot?.attachChild(pid),
        },
      );
      round.exitCode = r.code;
      round.outcome = `the run command ${procText(r)}`;
      if (r.timedOut) round.problems.push(`the run command timed out (round cap ${Math.round(roundTimeoutMs() / 1000)} s or the run's total cap).`);
      if (r.aborted) round.problems.push('the run was cancelled.');
      if (r.error) round.problems.push(`the run command could not start: ${clip(r.error)}`);
    } finally {
      // env.down runs after a failing, timed-out or cancelled round alike, with its
      // own deadline and no abort signal: a cancel must still restore the site.
      if (guard && !keepEnv() && cfg.env.down) {
        progress('env.down');
        const d = await runProc({ shell: cfg.env.down }, { cwd: project, env: childEnv, out: fd, timeoutMs: envStepTimeoutMs() });
        if (d.code !== 0 || d.timedOut) round.problems.push(`FAILED step: env.down ${procText(d)}; the site may still be in test mode.`);
      }
    }
  } finally {
    slot?.release();
    fs.closeSync(fd);
    round.durationMs = Date.now() - started;
  }
  if (!spawnAt) return out;

  // The report the run wrote: a fresh regular file, no symlink.
  progress('auditing the report');
  let reportText: string;
  try {
    const st = fs.lstatSync(reportAbs);
    if (!st.isFile()) throw new ProofError('refused: the report is not a regular file (a symlink is refused).');
    if (sig(reportAbs) === reportBefore || st.mtimeMs < spawnAt - 1000)
      throw new ProofError('the run wrote no fresh report: the file is the one from before the run.');
    reportText = readNoFollow(reportAbs, REPORT_MAX_BYTES);
  } catch (err) {
    round.problems.push(
      err instanceof ProofError
        ? err.message
        : `the run wrote no report at ${cfg.report ? 'proof.report' : `$${REPORT_ENV}`}; nothing can be audited.`,
    );
    return out;
  }
  round.flaky = playwrightFlaky(reportText);
  const audit = await suiteAuditTool.handler({ cwd: project, reportPath: reportAbs });
  const read = readAudit(audit);
  if (read.problem) {
    round.problems.push(read.problem);
    out.auditError = audit.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n').slice(0, 4000);
    return out;
  }
  round.counts = read.counts;
  round.unnamed = Math.max(0, (read.counts?.failed ?? 0) - read.dossiers.length);
  out.dossiers = read.dossiers;
  try {
    out.afterTree = treeFacts(project, cfg.suiteFiles).tree;
  } catch {
    /* treeProblem already says why, or the record check refuses on a missing id */
  }
  return out;
}

const newId = (prefix: string) => `${prefix}-${randomBytes(8).toString('hex')}`;

/* ------------------------------------------------------------------ */
/* the loop                                                            */
/* ------------------------------------------------------------------ */

export interface LoopOptions {
  project: string;
  verdicts?: VerdictInput;
  store: RunStore;
  signal?: AbortSignal;
  progress?: (phase: string) => void;
  /**
   * INTERNAL: only the proof rule (src/proof-rule.ts) sets it, for the PARENT side, whose
   * working tree is the parent commit with the new tests laid over it on purpose. No CLI
   * flag or MCP argument reaches it.
   */
  skipLoosenGate?: boolean;
}

/**
 * Whether a proof record may be written. All of: the run command exited 0, not
 * timed out or cancelled; 0 failed (a cancelled test is a failure in every format
 * suite_audit reads), passed > 0; no Playwright retry passed; no earlier failure
 * in this run (so "every earlier-failing id now passes" holds with nothing to
 * pass: any earlier failure ends the run NOT_GREEN or FLAKY, neither of which
 * earns a record); the tree read before the run equals the tree after it.
 */
function proofRecordAllowed(s: RunState, out: RoundOut): string | null {
  const r = out.round;
  if (r.problems.length) return 'the round had a failed step';
  if (r.exitCode !== 0) return `the run command exited ${r.exitCode}`;
  if (!r.counts || r.counts.failed !== 0) return 'the round had failures';
  if (r.counts.passed <= 0) return 'nothing passed';
  if (r.flaky > 0) return `${r.flaky} test(s) passed only on a Playwright retry: a flaky run earns no record`;
  if (Object.keys(s.failures).length || s.flakes.length) return 'this run had earlier failures';
  if (out.treeProblem || !out.before) return `the tree could not be read (${out.treeProblem ?? 'unknown'})`;
  if (out.afterTree !== out.before.tree) return 'the tree changed during the run (does the suite write a file git does not ignore?)';
  return null;
}

function absorbRound(s: RunState, out: RoundOut): void {
  s.rounds.push(out.round);
  for (const d of out.dossiers) {
    const id = newId('fail');
    out.round.failIds.push(id);
    s.failures[id] = { round: out.round.n, header: d.header, body: d.body.slice(0, DOSSIER_MAX) };
  }
  if (out.auditError) s.auditError = out.auditError;
}

/**
 * Run the loop for one call: a fresh run (no verdicts), or the verdicts for a run
 * that stopped at NEEDS_ADJUDICATION. Writes the run report every time.
 */
export async function proofLoop(o: LoopOptions): Promise<RunState> {
  const progress = o.progress ?? (() => {});
  const { project } = o;
  const cfg = loadConfig(project);
  // Every folder is checked before anything runs; each write checks again.
  for (const segs of [[PROOF_DIR], [PROOF_DIR, 'runs'], [PROOF_DIR, 'proof']]) safeDir(project, segs, true);

  let s: RunState;
  if (!o.verdicts) {
    const runId = newId('run');
    safeDir(project, [PROOF_DIR, 'runs', runId], true);
    s = {
      runId,
      project,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'NOT_GREEN',
      summary: '',
      rounds: [],
      failures: {},
      verdicts: {},
      flakes: [],
      problems: [],
      routes: cfg.routes,
    };
  } else {
    if (!RUN_ID_RE.test(o.verdicts.run)) throw new ProofError('refused: verdicts.run is not a run id (run-<16 hex>). Nothing was applied.');
    const found = o.store.get(project, o.verdicts.run);
    if (!found || found.project !== project) throw new ProofError(`refused: ${o.verdicts.run} is not a run of this project. Nothing was applied.`);
    if (found.status !== 'NEEDS_ADJUDICATION')
      throw new ProofError(`refused: ${found.runId} is closed (${found.status}); start a new run. Nothing was applied.`);
    s = found;
    s.routes = cfg.routes;
  }

  // The two outward routes are switches in the config, default off, and neither is
  // built in this version. One turned on is a FAILED step before anything runs:
  // never a silent pass, and never a fallback to some other sender.
  const on = (Object.keys(cfg.routes) as (keyof ProofConfig['routes'])[]).filter((k) => cfg.routes[k]);
  if (on.length) {
    for (const k of on)
      s.problems.push(
        `FAILED step: route ${k === 'githubIssue' ? 'proof.routes.githubIssue (a GitHub issue)' : 'proof.routes.agentSay (an agent-say message)'} is on, ` +
          'but this route is not built in this version. Turn it off: the run report is the only route.',
      );
    s.status = 'NOT_GREEN';
    s.summary = 'a route switch is on that this version does not build; nothing ran.';
    return finish(s, o.store);
  }

  const deadline = s.createdAt + totalTimeMs();
  if (!o.verdicts) {
    const out = await runRound(project, cfg, s, deadline, o.signal, progress, o.skipLoosenGate);
    absorbRound(s, out);
    const r = out.round;
    if (r.problems.length || !r.counts) {
      s.status = 'NOT_GREEN';
      s.summary = 'the round had a failed step or no auditable result (see Failed steps in the run report).';
    } else if (r.counts.failed === 0) {
      const why = proofRecordAllowed(s, out);
      if (why) {
        s.status = 'NOT_GREEN';
        s.summary = `no failures, but no proof record: ${why}.`;
      } else {
        s.status = 'GREEN';
        s.summary = `${r.counts.passed}/${r.counts.total} passed, 0 failed.`;
        writeRecord(s, out);
      }
    } else if (!r.failIds.length) {
      s.status = 'NOT_GREEN';
      s.summary = `${r.counts.failed} failure(s) with no dossier to adjudicate.`;
    } else {
      s.status = 'NEEDS_ADJUDICATION';
      s.summary = `${r.counts.failed} failure(s); give each id a verdict.`;
    }
    return finish(s, o.store);
  }

  // Verdicts: check the whole batch, then apply. Applying only records and routes.
  const entries = checkVerdicts(s, o.verdicts, o.store);
  o.verdicts.items.forEach(({ id }, i) => (s.verdicts[id] = entries[i]));
  const last = s.rounds[s.rounds.length - 1];
  const pending = last.failIds.filter((id) => !s.verdicts[id]);
  if (pending.length) {
    s.status = 'NEEDS_ADJUDICATION';
    s.summary = `${pending.length} failure(s) still need a verdict.`;
    return finish(s, o.store);
  }
  const given = last.failIds.map((id) => s.verdicts[id].verdict);
  if (given.some((v) => v !== 'FLAKE') || last.unnamed > 0) {
    s.status = 'NOT_GREEN';
    const td = given.filter((v) => v === 'TEST_DEFECT').length;
    const pb = given.filter((v) => v === 'PRODUCT_BUG').length;
    s.summary =
      [
        pb && `${pb} product bug(s) routed to the run report`,
        td && `${td} test defect(s) reported; the loop does not edit tests: fix the script, then start a new run`,
        last.unnamed && `${last.unnamed} failure(s) with no dossier`,
      ]
        .filter(Boolean)
        .join('; ') + '.';
    if (given.includes('FLAKE')) s.summary += ' FLAKE verdicts were not rerun: the run cannot be green.';
    return finish(s, o.store);
  }

  // Every failure is called a FLAKE: rerun unchanged, once.
  if (s.rounds.length - 1 >= MAX_RERUNS) {
    s.status = 'NOT_GREEN';
    s.summary = 'the rerun cap is reached.';
    return finish(s, o.store);
  }
  if (Date.now() >= deadline) {
    s.status = 'NOT_GREEN';
    s.summary = "the run's total time cap is reached; nothing was rerun.";
    return finish(s, o.store);
  }
  const prev = last.counts!;
  const out = await runRound(project, cfg, s, deadline, o.signal, progress, o.skipLoosenGate);
  absorbRound(s, out);
  const r = out.round;
  const wholeClean =
    !r.problems.length && r.exitCode === 0 && !!r.counts && r.counts.failed === 0 && r.counts.passed >= prev.passed + prev.failed;
  if (wholeClean) {
    s.flakes = [...last.failIds];
    s.status = 'FLAKY';
    s.summary = `the unchanged rerun passed (${r.counts!.passed}/${r.counts!.total}); ${s.flakes.length} flake(s) recorded. A flaky run earns no proof record.`;
  } else {
    s.status = 'NOT_GREEN';
    s.summary = 'FLAKE refuted: the unchanged rerun did not pass, so no failure is recorded as a flake.';
  }
  return finish(s, o.store);
}

function writeRecord(s: RunState, out: RoundOut): void {
  const before = out.before!;
  const r = out.round;
  // NO output text: only these fields. EVIDENCE, NOT ATTESTATION (see the head of this file).
  const record = {
    commit: before.commit,
    tree: before.tree,
    suiteFiles: before.suiteFiles,
    counts: r.counts,
    durationMs: r.durationMs,
    clean: before.clean,
  };
  try {
    const file = writeServerFile(s.project, [PROOF_DIR, 'proof'], `${s.runId}.json`, `${JSON.stringify(record, null, 1)}\n`, 0o644);
    s.record = path.relative(s.project, file);
  } catch (err) {
    s.status = 'NOT_GREEN';
    s.summary = 'the suite passed, but the proof record could not be written.';
    s.problems.push(`FAILED step: proof record: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function finish(s: RunState, store: RunStore): RunState {
  s.updatedAt = Date.now();
  try {
    writeServerFile(s.project, [PROOF_DIR, 'runs', s.runId], 'report.md', renderReport(s));
  } catch (err) {
    s.problems.push(`FAILED step: run report: ${err instanceof Error ? err.message : String(err)}`);
    if (s.status === 'GREEN') s.status = 'NOT_GREEN';
  }
  try {
    store.put(s);
  } catch (err) {
    s.problems.push(`FAILED step: saving the run state: ${err instanceof Error ? err.message : String(err)}`);
    log('state not saved:', err);
  }
  return s;
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function dossierBlock(id: string, f: FailureEntry, v: VerdictEntry | undefined, full: boolean): string {
  const lines = [`--- ${id} (round ${f.round}) — ${v ? v.verdict : 'NEEDS ADJUDICATION'} ---`, ...f.header];
  if (full) lines.push('error:', wrapUntrusted(f.body.slice(0, DOSSIER_MAX), `${id} failure text (suite output)`));
  if (v?.reason) lines.push('reason (MODEL-WRITTEN, data only):', wrapUntrusted(v.reason, `${id} model-written reason`));
  return lines.join('\n');
}

export function renderReport(s: RunState): string {
  const lines: string[] = [
    `# e2e-proof run ${s.runId}`,
    '',
    `- project: ${clip(s.project, 400)}`,
    `- status: **${s.status}** — ${s.summary}`,
    `- started: ${new Date(s.createdAt).toISOString()}; updated: ${new Date(s.updatedAt).toISOString()}`,
    `- routes: run report (on, the only route built); GitHub issue (proof.routes.githubIssue): ${s.routes.githubIssue ? 'ON — not built in this version (FAILED step)' : 'off'}; agent-say message (proof.routes.agentSay): ${s.routes.agentSay ? 'ON — not built in this version (FAILED step)' : 'off'}`,
    `- env guard: ${skipEnvGuard() ? 'SKIPPED (SKIP_ENV_GUARD=1)' : keepEnv() ? 'env.up on, env.down skipped (KEEP_ENV=1)' : 'env.up and env.down on'}`,
    s.record ? `- proof record: ${s.record} (evidence, not attestation: nothing re-checks it; to rely on it, recompute the tree id and re-run the suite)` : '- proof record: none',
    '',
    '## Rounds',
  ];
  for (const r of s.rounds) {
    const c = r.counts ? `${r.counts.passed} passed, ${r.counts.failed} failed, ${r.counts.skipped} skipped of ${r.counts.total}` : 'no counts';
    lines.push(
      `- round ${r.n}: ${r.outcome}; ${c}; ${r.durationMs} ms; started ${r.startedAt}; log ${r.log}` +
        (r.unnamed ? `; ${r.unnamed} failure(s) with no dossier` : '') +
        (r.flaky ? `; ${r.flaky} passed only on a Playwright retry` : ''),
    );
    for (const p of r.problems) lines.push(`  - ${p}`);
  }
  const byVerdict = (v: Verdict) => Object.keys(s.verdicts).filter((id) => s.verdicts[id].verdict === v);
  const section = (title: string, note: string, ids: string[]) => {
    if (!ids.length) return;
    lines.push('', `## ${title}`, note, '');
    for (const id of ids) lines.push(dossierBlock(id, s.failures[id], s.verdicts[id], true), '');
  };
  section('Product bugs (routed here: the run report)', 'The loop never touches these. The spec stays byte-for-byte as it is.', byVerdict('PRODUCT_BUG'));
  section(
    'Test defects (reported; the loop stopped)',
    'The loop never edits a test: fix the script, then start a new run. That run\'s anti-loosening gate checks the fix against HEAD before the suite runs.',
    byVerdict('TEST_DEFECT'),
  );
  section('Called FLAKE', s.flakes.length ? 'Confirmed: the unchanged rerun passed.' : 'NOT confirmed as flakes.', byVerdict('FLAKE'));
  if (s.flakes.length) {
    const r1 = s.rounds[0];
    const r2 = s.rounds[1];
    lines.push(`Flake timing: failed in round 1 (${r1?.durationMs} ms), passed on the unchanged rerun, round 2 (${r2?.durationMs} ms).`);
  }
  section(
    'Needs adjudication',
    `Give each id exactly one of ${VERDICTS.join(', ')}.`,
    Object.keys(s.failures).filter((id) => !s.verdicts[id] && s.rounds[s.rounds.length - 1]?.failIds.includes(id) && s.status === 'NEEDS_ADJUDICATION'),
  );
  const rest = Object.keys(s.failures).filter(
    (id) => !s.verdicts[id] && !(s.status === 'NEEDS_ADJUDICATION' && s.rounds[s.rounds.length - 1]?.failIds.includes(id)),
  );
  section('Other failures (not adjudicated)', 'Reported for the record.', rest);
  if (s.problems.length) lines.push('', '## Failed steps', ...s.problems.map((p) => `- ${p}`));
  if (s.auditError) lines.push('', '## suite_audit said', wrapUntrusted(s.auditError, 'suite_audit result'));
  return `${lines.join('\n')}\n`;
}

/** What the caller sees: the state, the ids with their fenced dossiers, and what to do next. */
export function renderResult(s: RunState, how: 'mcp' | 'cli'): string {
  const lines = [
    `proof run ${s.runId}: ${s.status} — ${s.summary}`,
    `run report: ${path.join(s.project, PROOF_DIR, 'runs', s.runId, 'report.md')}`,
  ];
  if (s.record) lines.push(`proof record: ${path.join(s.project, s.record)}`);
  for (const r of s.rounds.slice(-1)) for (const p of r.problems) lines.push(`- ${p}`);
  for (const p of s.problems) lines.push(`- ${p}`);
  if (s.status === 'NEEDS_ADJUDICATION') {
    const last = s.rounds[s.rounds.length - 1];
    const ids = last.failIds.filter((id) => !s.verdicts[id]);
    lines.push('', `${ids.length} failure(s) need a verdict, each exactly one of ${VERDICTS.join(', ')}:`, '');
    ids.forEach((id, i) => lines.push(dossierBlock(id, s.failures[id], undefined, i < DOSSIERS_SHOWN), ''));
    lines.push(
      'A verdict only routes: it never changes a count, never edits a test, and can never make this run green.',
      '- TEST_DEFECT: reported, and the run stops (the loop does not edit tests): fix the script, then start a new run.',
      '- PRODUCT_BUG: written to the run report for a human.',
      '- FLAKE: the suite is rerun unchanged, once; it is a flake only if that rerun passes, and a flaky run earns no proof record.',
      'Classify by evidence (suite_methodology { topic: "audit" }), never by error text alone.',
      how === 'mcp'
        ? `Reply with proof_run { project, verdicts: { run: "${s.runId}", items: [{ id, verdict, reason? }] } }.`
        : `Write a verdict file { "run": "${s.runId}", "verdicts": { "<id>": "<VERDICT>" } } and run: e2e-proof --verdicts <file>`,
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* proof_run (MCP)                                                     */
/* ------------------------------------------------------------------ */

const mcpStore = new MemoryStore();
/** One loop per project at a time in this process. */
const busy = new Set<string>();

export const proofRunDefinition: Tool = {
  name: 'proof_run',
  description:
    "Run the project's e2e suite to an end and prove it: the configured command (e2e-suite.config.json proof.run) " +
    'through the machine-wide e2e slot, env.up/env.down around it, suite_audit on its report. A clean run writes a ' +
    'proof record under .e2e-proof/proof/. Failures come back as ids with quarantined dossiers; call again with ' +
    'verdicts (TEST_DEFECT, PRODUCT_BUG, FLAKE) to route them. A verdict never makes a run green. Stdio only: it runs code.',
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'The project folder (default: the server cwd). Its e2e-suite.config.json decides what runs.' },
      verdicts: {
        type: 'object',
        description: 'Follow-up only: { run: "<run id>", items: [{ id: "<fail id>", verdict: "TEST_DEFECT" | "PRODUCT_BUG" | "FLAKE", reason?: string }] }.',
        properties: {
          run: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                verdict: { type: 'string', enum: [...VERDICTS] },
                reason: { type: 'string', description: `Optional, data only, cut to ${REASON_MAX} characters.` },
              },
              required: ['id', 'verdict'],
              additionalProperties: false,
            },
          },
        },
        required: ['run', 'items'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
};

const resultText = (t: string, isError = false): CallToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError } : {}) });

export async function proofRunHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  // CODE EXECUTION: the run command and env.up/down are the project's shell. An
  // omitted ctx is an unknown surface, never stdio. Checked HERE, whatever the
  // registry or the denylist say, so the tool stays shut if it reaches another surface.
  if (ctx?.trust !== 'stdio') return resultText('proof_run runs only on the local stdio surface: it runs the project\'s commands.', true);
  let key: string | undefined;
  let beat: NodeJS.Timeout | undefined;
  try {
    const extra = Object.keys(args ?? {}).find((k) => k !== 'project' && k !== 'verdicts');
    if (extra)
      throw new ProofError(
        `refused: proof_run takes only project and verdicts (got ${clip(extra, 40)}). The command, environment, folder and report path come from the project's config.`,
      );
    const project = resolveProject(args.project);
    const verdicts = args.verdicts === undefined ? undefined : parseVerdictArg(args.verdicts);
    if (busy.has(project)) throw new ProofError('a proof run for this project is already going in this server; wait for it.');
    busy.add(project);
    key = project;
    let phase = 'starting';
    if (ctx.progress) {
      beat = setInterval(() => ctx.progress!(`proof_run: ${phase}`), HEARTBEAT_MS);
      beat.unref();
    }
    const s = await proofLoop({ project, verdicts, store: mcpStore, signal: ctx.signal, progress: (p) => (phase = p) });
    return resultText(renderResult(s, 'mcp'));
  } catch (err) {
    return resultText(`proof_run: ${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    if (beat) clearInterval(beat);
    if (key) busy.delete(key);
  }
}

export const proofRunTool = { definition: proofRunDefinition, handler: proofRunHandler };
