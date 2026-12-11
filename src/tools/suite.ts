/**
 * suite.ts (tools) — the test-suite-builder trio. Everything an AI needs to
 * CREATE, EDIT, and AUDIT project e2e suites with this server, kept strictly
 * project-agnostic: templates + methodology ship here; fixtures, selectors,
 * credentials, and env commands stay in the target repo.
 *
 *   suite_scaffold    — write templates/suite/* (methodology pack + a
 *                       project-local test-suite skill, in .claude/skills for
 *                       Claude Code and .agents/skills for Codex; Crush reads
 *                       either) into a target project. Superset of
 *                       session_scaffold_tests.
 *   suite_audit       — run a project's Playwright suite, or parse a report it
 *                       already has (Playwright JSON, TAP, or a check()-style
 *                       pass/FAIL log), and return per-failure dossiers + the
 *                       TEST-DEFECT / PRODUCT-BUG / UPSTREAM-DRIFT adjudication
 *                       rubric, and any no-live-check feature from the
 *                       project's e2e-features.json. The
 *                       judgment stays with the calling model.
 *   suite_methodology — return the shipped playbook (single source: the same
 *                       reference files suite_scaffold writes).
 *   suite_select      — read-only: run the server's own lib/inventory.mjs
 *                       `select` on a project and return the tests a change
 *                       selects from its e2e-features.json. Runs no test.
 *
 * Spec: /session-method (Consumer 2 extension). DEC-2026-07-04-suite-builder-tools.
 */

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { productHasLiteral, readSuiteFilesLenient } from '../change-paths.js';
import { SlotError, acquireSlot, capWorkers, heldByAncestor, holderEnv, type SlotHandle } from '../e2e-slot.js';
import { plainText, wrapUntrusted } from '../exfil.js';
import { runEnv } from '../run-env.js';
import {
  addE2eScripts,
  checkForeignSuites,
  DRIVERS,
  foreignSuiteNote,
  scaffold,
  SUITE_TEMPLATE_DIR,
  E2E_RUN_NOTE,
  type Driver,
} from '../scaffold.js';
import type { ToolContext } from '../tools.js';

const SKILL_REFS = path.join(SUITE_TEMPLATE_DIR, '.claude', 'skills', 'test-suite');

const ADJUDICATION_RUBRIC = `
ADJUDICATION RUBRIC (apply per failure, ONE at a time, evidence first):
- TEST-DEFECT — the software is right, the script is wrong: stale target reference vs the
  live system, wrong/stale fixture or test data, environment not established (login gate in
  the failure snapshot), session-shape violation (a shared session on a session-mutating
  test; an "anonymous" test inheriting a shared session), too-tight timing budget,
  mis-declared expectation. → FIX THE SCRIPT, re-run in isolation to green.
- PRODUCT-BUG — the app violates its own contract (error text rendered, wrong totals,
  missing records, 5xx) while the expectation matches intended behavior, reproduced under
  a correct freshly-verified setup. → Spec stays byte-for-byte untouched; report evidence +
  reproduction and hand off. NEVER relax an assertion or add a skip to go green.
- UPSTREAM-DRIFT — a program the product parses but does not own (a CLI, a TUI, another
  tool's output) changed its screen or output, and the product's parser no longer finds what
  it needs: a real capture (term_shot) differs from the typed fixture while the parser is
  unchanged, and/or the feature's live check fails. Not the app breaking its own contract
  (PRODUCT-BUG), not a script error (TEST-DEFECT). → Fix the PARSER and refresh the fixture
  from a real capture, as a deliberate, handed-off product change. NEVER weaken, skip or
  delete the live check, and never hand-type the fixture to match.
- AMBIGUOUS — evidence supports both. → Present both readings to a human; never default
  toward the side you are allowed to edit.
Classify by EVIDENCE (attachments, server state, clean-condition repro), never by error
text alone — unrelated bugs can share one banner. Full workflow: suite_methodology
{ topic: "audit" }.`.trim();

/* ------------------------------------------------------------------ */
/* suite_scaffold                                                      */
/* ------------------------------------------------------------------ */

const scaffoldDefinition: Tool = {
  name: 'suite_scaffold',
  description:
    'Scaffold a full e2e TEST SUITE + methodology pack into a project. Use when a project has no e2e ' +
    'tests. The driver parameter chooses what the suite drives: "browser" (the default) writes a ' +
    'Playwright config (captured-session reuse, setup guard), enforcing page-integrity gate, ' +
    'report-only error capture, session-isolation rules, and test:e2e / test:e2e:direct npm scripts; ' +
    '"terminal" and "cli" write the driver-neutral test-suite skill, the methodology ' +
    'and audit references, e2e-suite.config.json, the sandbox (lib/sandbox.sh), the shell ' +
    'library (lib/goldens.sh, lib/cli-goldens.sh, lib/mask.py, lib/box.py) and CLI goldens. ' +
    'Every driver writes an environment guard (project-defined test-mode commands in ' +
    'e2e-suite.config.json) and a project-local test-suite skill that teaches an AI to ' +
    'run/author/audit the suite, written to both .claude/skills/ (Claude Code) and ' +
    '.agents/skills/ (Codex; Crush reads either). ' +
    'If the project already has a non-Playwright e2e setup (Cypress, Jest, pytest, etc.), ' +
    'this tool refuses by default: use suite_audit to work within the existing suite, or ' +
    'suite_select to pick tests from it after a change. ' +
    'Writes only templates — no session data, no credentials; all project specifics stay in the target repo.',
  inputSchema: {
    type: 'object',
    properties: {
      outDir: {
        type: 'string',
        description:
          "Target project directory. Defaults to the server's working directory — pass " +
          'the project path explicitly to be sure.',
      },
      project: {
        type: 'string',
        description:
          'Project name baked into the generated skill/docs (letters, digits, . _ - only; ' +
          'default "app").',
      },
      session: {
        type: 'string',
        description: 'The session_login name the suite reuses (default "default").',
      },
      driver: {
        type: 'string',
        enum: [...DRIVERS],
        description:
          'What the suite drives (default "browser": the Playwright suite above). "terminal" and ' +
          '"cli" write the driver-neutral test-suite skill, its methodology and audit ' +
          'references, e2e-suite.config.json, the sandbox and the shell library (goldens.sh, cli-goldens.sh, mask.py, box.py); ' +
          'their MCP driver is the term_* tools (stdio only).',
      },
      force: {
        type: 'boolean',
        description:
          'Overwrite existing files instead of refusing, and scaffold beside a non-Playwright suite ' +
          '(a Cypress, Jest, Vitest or pytest config) instead of refusing. WARNING: rewrites the whole template ' +
          'set, including files you have customized since scaffolding. Default false.',
      },
    },
  },
};

async function scaffoldHandler(args: Record<string, unknown>): Promise<CallToolResult> {
  const session = args.session ? String(args.session) : 'default';
  const project = args.project ? String(args.project) : 'app';
  const out = path.resolve(args.outDir ? String(args.outDir) : process.cwd());
  const force = Boolean(args.force);
  // Only an absent driver defaults; anything else is checked against DRIVERS in scaffold().
  const driver = (args.driver === undefined ? 'browser' : args.driver) as Driver;

  try {
    // Never clash with a suite the project already has: refused unless force (src/scaffold.ts).
    const foreign = await checkForeignSuites(out, force);
    const beside = foreign.length ? `Scaffolded beside the existing suite (force: true). ${foreignSuiteNote(out, foreign)}\n\n` : '';
    const written = scaffold({ session, project, out, force, driver, templateDir: SUITE_TEMPLATE_DIR });
    if (driver !== 'browser') {
      // No Playwright install, login, or npm scripts: none of those files were written.
      const text =
        beside +
        `Scaffolded the ${driver} test-suite skill + config into ${out}:\n` +
        written.map((rel) => `  ${rel}`).join('\n') +
        `\n\nNext steps:\n` +
        `  1. Fill e2e-suite.config.json (env.up/down = what "test mode" means for this project; may stay empty).\n` +
        `  2. The sandbox and the shell helper library ship with the suite: a check script sources\n` +
        `     .claude/skills/test-suite/lib/sandbox.sh, then lib/goldens.sh, then lib/cli-goldens.sh, and\n` +
        `     calls sandbox first (mask, box and golden need python3). To drive the program live, use this\n` +
        `     server's term_* tools (term_start, term_keys, term_shot, term_settle, term_stop), which run it\n` +
        `     in that same sandbox; no test files or npm scripts were written for the ${driver} driver.\n` +
        `     Run check scripts with the project's own test runner and hand its report (TAP, or\n` +
        `     "pass"/"FAIL" lines ending "N passed, M failed") to suite_audit({ reportPath }).\n` +
        `  3. The generated test-suite skill documents the run/author/audit discipline —\n` +
        `     fill its "Project blanks" section with this project's fixtures and conventions.\n` +
        `     It is written twice, .claude/skills/test-suite/ (Claude Code) and .agents/skills/test-suite/\n` +
        `     (Codex); keep the two copies identical when you edit either.`;
      return { content: [{ type: 'text', text }] };
    }
    const scripts = addE2eScripts(out);
    const text =
      beside +
      `Scaffolded the e2e suite + methodology pack into ${out}:\n` +
      written.map((rel) => `  ${rel}`).join('\n') +
      `\n\nNext steps:\n` +
      `  1. Fill e2e-suite.config.json (env.up/down = what "test mode" means for this app; may stay empty).\n` +
      `  2. Capture the login once: session_login({ name: "${session}", loginUrl: …, headed: true }).\n` +
      `  3. npm i -D @playwright/test && npx playwright install chromium, then BASE_URL=… npm run test:e2e.\n` +
      `     ${scripts}\n     ${E2E_RUN_NOTE}\n` +
      `  4. The generated test-suite skill documents the run/author/audit discipline —\n` +
      `     fill its "Project blanks" section with this project's fixtures and conventions.\n` +
      `     It is written twice, .claude/skills/test-suite/ (Claude Code) and .agents/skills/test-suite/\n` +
      `     (Codex); keep the two copies identical when you edit either.`;
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  }
}

/* ------------------------------------------------------------------ */
/* suite_audit                                                         */
/* ------------------------------------------------------------------ */

const auditDefinition: Tool = {
  name: 'suite_audit',
  description:
    "Audit a project's e2e suite: run its Playwright suite (run: true), or parse an existing " +
    'report (reportPath) — Playwright JSON, TAP (node --test, TAP 13/14), or a check()-style ' +
    'log of "pass"/"FAIL" lines ending "N passed, M failed" — and get back per-failure dossiers (test, location, error, ' +
    'attachment paths) plus the adjudication rubric (TEST-DEFECT, PRODUCT-BUG, UPSTREAM-DRIFT). Use after a code ' +
    'change to find out whether failures are caused by the change (PRODUCT-BUG), by stale test ' +
    'scripts (TEST-DEFECT), or by a program the product parses but does not own changing its output ' +
    '(UPSTREAM-DRIFT), when tests fail and you need to decide whether to fix the script or ' +
    'report a real bug. The audit discipline fixes e2e scripts only and never papers over product ' +
    'bugs or upstream drift. It also names any e2e-features.json feature marked foreignInput that has ' +
    'tests but no live check, even on a clean run. Works alongside any existing test suite through reportPath (hand it the suite\'s own ' +
    'report in any supported format). A run takes the ' +
    "machine-wide e2e slot first (one suite at a time across every session; the result says how long it waited) " +
    'and caps an explicit --workers in specs at the slot\'s workers cap. Do not run it while a run you started ' +
    'yourself (e2e-proof-mcp-slot) still holds the slot: it would wait behind you.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: {
        type: 'string',
        description: 'Project root (required). Run mode needs a playwright.config.* here; reportPath mode uses it only to resolve the path.',
      },
      reportPath: {
        type: 'string',
        description:
          'Parse this existing report (relative to cwd) instead of running. The format is read ' +
          'from the content: Playwright JSON, TAP, or a check()-style pass/FAIL log; anything ' +
          'else, an empty file, or an incomplete run is an error, never a clean audit. ' +
          'Suite-scaffolded projects write test-results/last-run.json on every run.',
      },
      run: {
        type: 'boolean',
        description:
          'Explicitly run `playwright test` in cwd (required when no reportPath — the ' +
          'tool never executes silently by default). Runs Playwright only; TAP and check() ' +
          'logs are read through reportPath.',
      },
      specs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional spec files / filters passed to playwright test (run mode).',
      },
      timeoutMs: {
        type: 'number',
        description: 'Run-mode timeout in ms (default 600000, max 1800000).',
      },
      slotWaitMs: {
        type: 'number',
        description:
          'Run mode: how long to wait for the machine-wide e2e slot before giving up with the holder named ' +
          '(default 1800000, max 14400000). Nothing runs on a timeout.',
      },
    },
    required: ['cwd'],
  },
};

interface FailureDossier {
  /**
   * The header fields (test, location, project, status, attachments) are printed
   * OUTSIDE the fence. TAP and check logs fill them with server-authored text and
   * put the suite's own name for the test in `error`. The Playwright parser fills
   * them from the report, so it passes each value through headerText(), finite()
   * or playwrightStatus() first.
   */
  test: string;
  location: string;
  project: string;
  status: string;
  /** Playwright only: TAP and check logs record neither. */
  retries?: number;
  durationMs?: number;
  /** Suite-authored text, ANSI-stripped and already truncated. Quarantined when it is rendered. */
  error: string;
  /**
   * The `source` label of the quarantine fence. Server-authored for TAP and check
   * logs. For Playwright it carries the spec's file, line and column, neutralized as
   * the header's `location` is.
   */
  fence: string;
  attachments: { name: string; path: string }[];
}

/** What every parser hands the handler: the verdict is `failed`, never `failures.length`. */
interface ParsedReport {
  /** Counted tests. Zero is an error, never a clean audit: nothing ran, so nothing is proven. */
  total: number;
  /**
   * Tests that ACTUALLY passed, never `total - failed`: a skipped or todo test is
   * counted in `total` but proves nothing, so a run of only those is not clean.
   */
  passed: number;
  /**
   * Counted failures. Can exceed `failures.length`: a check() log's footer counts a
   * failure the script recorded outside check(), which has no line to make a dossier from.
   */
  failed: number;
  failures: FailureDossier[];
  /** A server-authored count line. Absent for Playwright JSON, which keeps its x/y line. */
  counts?: string;
}

/** CSI (colour, cursor) and OSC (title, hyperlink) escapes: none of them is text. */
const stripAnsi = (s: string) =>
  s.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');

/** The cap on one failure's quarantined text, applied BEFORE the fence (see auditHandler). */
const ERROR_MAX = 1200;

/** The cap on one report-derived header value. */
const HEADER_MAX = 300;

/**
 * A report-derived value for a dossier HEADER, which is printed outside the fence.
 * Control characters, line separators and bidi overrides become spaces, so a value
 * cannot start a line of its own and forge a `--- FAILURE` marker or a rubric line.
 * `<` and `>` are entity-encoded, so no spelling of the fence delimiter survives.
 */
const headerText = (v: unknown): string => {
  const s = plainText(stripAnsi(String(v ?? '')));
  // A cut value says so: a silently shortened attachment path names a file that is not there.
  return s.length > HEADER_MAX ? `${s.slice(0, HEADER_MAX)}\u2026 (cut)` : s;
};

/** A report-derived number: anything that is not a finite number is 0. */
const finite = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Every status a Playwright JSON report gives a test or a result. */
const PLAYWRIGHT_STATUSES = new Set([
  'expected', 'unexpected', 'flaky', 'skipped', 'passed', 'failed', 'timedOut', 'interrupted',
]);

/** A report-derived status, kept only when it is one Playwright writes. */
const playwrightStatus = (s: unknown): string =>
  typeof s === 'string' && PLAYWRIGHT_STATUSES.has(s) ? s : 'unknown';

/** Recursively collect failure dossiers + totals from a Playwright JSON report. */
function parseReport(report: unknown): { total: number; passed: number; failures: FailureDossier[] } {
  let total = 0;
  let passed = 0;
  const failures: FailureDossier[] = [];

  const walkSuites = (suites: any[]): void => {
    for (const suite of suites ?? []) {
      walkSuites(suite.suites);
      for (const spec of suite.specs ?? []) {
        for (const t of spec.tests ?? []) {
          total++;
          const results: any[] = Array.isArray(t.results) ? t.results : [];
          const last = results[results.length - 1];
          // Passed means a result that ran: no results, or a skipped last result, is not a pass.
          if (last && last.status !== 'skipped' && (last.status === 'passed' || t.status === 'expected')) passed++;
          const ok = t.status === 'expected' || t.status === 'skipped' || last?.status === 'passed';
          // Fail closed: a test that is not positively ok is a failure even with no
          // result to quote. Skipping it counted it in `total` and nowhere else.
          if (ok) continue;
          const err = last?.errors?.[0] ?? last?.error;
          // Every header value is report-derived here: headerText() keeps each one
          // a single line with no markup, before it reaches the dossier header.
          const location = `${headerText(spec.file)}:${finite(spec.line)}:${finite(spec.column)}`;
          failures.push({
            test: headerText([suite.title, spec.title].filter(Boolean).join(' › ') || spec.title),
            location,
            project: headerText(t.projectName),
            status: playwrightStatus(last?.status ?? t.status),
            retries: Math.max(0, results.length - 1),
            durationMs: finite(last?.duration),
            error: last
              ? stripAnsi(String(err?.message ?? err?.value ?? 'unknown error')).slice(0, ERROR_MAX)
              : 'The report records no result for this test, so there is no failure message to quote. ' +
                'It was interrupted, never ran, or the report was cut. It is not a pass.',
            fence: `playwright failure: ${location}`,
            attachments: (Array.isArray(last?.attachments) ? last.attachments : [])
              .filter((a: any) => a?.path)
              .map((a: any) => ({ name: headerText(a.name), path: headerText(a.path) })),
          });
        }
      }
    }
  };
  walkSuites((report as any)?.suites ?? []);
  return { total, passed, failures };
}

/*
 * The two text formats below are PARSE-ONLY. suite_audit reads them from a
 * reportPath a run already wrote; it never starts a TAP or check() runner (run
 * mode stays `playwright test`, see auditHandler).
 *
 * Every error message thrown from here is in this server's own words. A report
 * line is suite-authored text, and the handler's catch returns `err.message`
 * as-is, so no plan line, bail-out reason, or garbage line is interpolated into
 * one unfenced.
 */

/** A TAP test point: `ok`/`not ok`, then an optional number, `-`, and description. */
const TAP_POINT = /^([ \t]*)(not ok|ok)(?:\s|$)/;
const TAP_PLAN = /^([ \t]*)1\.\.(\d+)(?:\s|$)/;
const TAP_BAIL = /^[ \t]*Bail out!/;
const TAP_VERSION = /^TAP version \d+\s*$/;
/** node:test's footer: `# tests 8`, `# pass 2`, … at the top level only. */
const TAP_FOOTER = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/;
/** An unescaped `#` starts a directive; only SKIP and TODO mean anything. */
const TAP_DIRECTIVE = /(?:^|[^\\])#\s*(SKIP|TODO)\b/i;

/**
 * Parse a TAP 13/14 stream (node --test --test-reporter=tap is the reference
 * producer). Counts follow node's footer so the two can be compared:
 *
 *   - every test point at every depth is a test, a parent whose subtests
 *     failed included (node counts it in `# fail`), EXCEPT a point whose YAML
 *     says `type: 'suite'` (a describe block: node counts it under `# suites`);
 *   - `# SKIP` on an `ok` is skipped, `# TODO` is todo — neither passes, and a
 *     TODO `not ok` is not a failure; a `not ok # SKIP` IS a failure;
 *   - each depth's `1..N` plan must equal the points at that depth, and the
 *     top level must have one: a missing or wrong plan is an incomplete run.
 *
 * `Bail out!` anywhere is an aborted run. A suite whose own body failed with
 * no failing child is still a failure, counted outside node's buckets.
 */
function parseTap(text: string): ParsedReport {
  const lines = text.split('\n');
  const levels = new Map<number, { points: number; plan?: number }>();
  /** depth → a failure was recorded below it since its last point. */
  const childFailed = new Map<number, boolean>();
  /** depth → the `# Subtest:` name announced there (node names the parent before its children). */
  const subtest = new Map<number, string>();
  const tally = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 };
  const footer: Record<string, number> = {};
  const failures: FailureDossier[] = [];
  let suiteFailures = 0;

  const level = (depth: number) => {
    let l = levels.get(depth);
    if (!l) levels.set(depth, (l = { points: 0 }));
    return l;
  };
  /** Close every level deeper than `depth`, checking its plan. */
  const closeBelow = (depth: number, lineNo: number) => {
    for (const [d, l] of [...levels]) {
      if (d <= depth) continue;
      if (l.plan === undefined) {
        throw new Error(
          `the TAP report has a nested test block with no 1..N plan (ending at report line ${lineNo}): ` +
            'the run is incomplete or the report was cut, so it proves nothing.',
        );
      }
      if (l.plan !== l.points) {
        throw new Error(
          `the TAP report's ${d === 0 ? 'plan' : 'nested plan'} promises ${l.plan} tests but ${l.points} reported ` +
            `(block ending at report line ${lineNo}): the run is incomplete or the report was altered, so it proves nothing.`,
        );
      }
      levels.delete(d);
      childFailed.delete(d);
      subtest.delete(d);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (TAP_BAIL.test(line)) {
      throw new Error(
        `the TAP report bails out at report line ${lineNo} ("Bail out!"): the run aborted, so it proves nothing. ` +
          'Read the report for the reason and re-run.',
      );
    }
    const sub = /^([ \t]*)# Subtest: (.*)$/.exec(line);
    if (sub) {
      subtest.set(sub[1].length, sub[2]);
      continue;
    }
    const foot = TAP_FOOTER.exec(line);
    if (foot) {
      footer[foot[1]] = Number(foot[2]);
      continue;
    }
    const plan = TAP_PLAN.exec(line);
    if (plan) {
      const depth = plan[1].length;
      closeBelow(depth, lineNo);
      const l = level(depth);
      if (l.plan !== undefined) {
        throw new Error(`the TAP report has a second 1..N plan at report line ${lineNo}: it is two runs or a corrupt one.`);
      }
      l.plan = Number(plan[2]);
      continue;
    }
    const point = TAP_POINT.exec(line);
    if (!point) continue; // comments, pragmas and anything else TAP says to ignore

    const depth = point[1].length;
    const failedOk = point[2] === 'not ok';
    closeBelow(depth, lineNo);
    level(depth).points++;

    // The YAML diagnostic block: `---` indented under the point, through `...`.
    const yaml: string[] = [];
    const open = /^([ \t]*)---\s*$/.exec(lines[i + 1] ?? '');
    if (open && open[1].length > depth) {
      let j = i + 2;
      for (; j < lines.length && !/^[ \t]*\.\.\.\s*$/.test(lines[j]); j++) yaml.push(lines[j]);
      if (j >= lines.length) {
        throw new Error(
          `the TAP report's diagnostic block opened under report line ${lineNo} never closes ("..."): the report was cut, so it proves nothing.`,
        );
      }
      i = j;
    }

    const directive = TAP_DIRECTIVE.exec(line.slice(depth))?.[1]?.toUpperCase();
    const isSuite = yaml.some((y) => /^\s*type:\s*['"]?suite['"]?\s*$/.test(y));
    const hadChildFailure = childFailed.get(depth) === true;
    childFailed.set(depth, false);

    let isFailure = false;
    if (isSuite) {
      // A describe block. Its children already carry their own failures; a
      // failing suite with none (its body threw) would otherwise vanish.
      isFailure = failedOk && directive !== 'TODO' && !hadChildFailure;
      if (isFailure) suiteFailures++;
    } else {
      tally.tests++;
      if (directive === 'TODO') tally.todo++;
      else if (failedOk) {
        tally.fail++;
        isFailure = true;
      } else if (directive === 'SKIP') tally.skipped++;
      else tally.pass++;
    }
    if (!isFailure) continue;

    for (let d = 0; d < depth; d++) childFailed.set(d, true);
    const ancestors = [...subtest].filter(([d]) => d < depth).sort(([a], [b]) => a - b).map(([, name]) => name);
    const name = [...ancestors, subtest.get(depth) ?? ''].filter(Boolean).join(' › ');
    failures.push({
      test: `TAP ${isSuite ? 'suite' : 'test point'} (its name and diagnostics are in the quarantined block below)`,
      location: `report line ${lineNo}`,
      project: '',
      status: 'not ok',
      error: stripAnsi([name && `name: ${name}`, line.trim(), ...yaml].filter(Boolean).join('\n')).slice(0, ERROR_MAX),
      fence: `tap failure: report line ${lineNo}`,
      attachments: [],
    });
  }
  // End of stream. The top-level plan is the run's promise of how many tests it
  // would report; without one the stream cannot say it finished.
  if (levels.get(0)?.plan === undefined) {
    throw new Error(
      'the TAP report has no top-level 1..N plan: the run did not finish or the report was cut, so it proves nothing.',
    );
  }
  closeBelow(-1, lines.length);

  // node:test's footer is a second count of the same run. When it is there it
  // must agree; `# cancelled` is counted with `# fail`, because a cancelled
  // test is a `not ok` point in the stream.
  if (footer.tests !== undefined) {
    const expected: [string, number, number][] = [
      ['tests', footer.tests, tally.tests],
      ['pass', footer.pass, tally.pass],
      ['fail', (footer.fail ?? 0) + (footer.cancelled ?? 0), tally.fail],
      ['skipped', footer.skipped, tally.skipped],
      ['todo', footer.todo, tally.todo],
    ];
    const off = expected.filter(([, said, counted]) => said !== undefined && said !== counted);
    if (off.length) {
      throw new Error(
        'the TAP report\'s footer disagrees with its own test points (' +
          off.map(([k, said, counted]) => `# ${k} says ${said}, the stream has ${counted}`).join('; ') +
          '): the report is corrupt or two runs were joined, so it proves nothing.',
      );
    }
  }

  const failed = tally.fail + suiteFailures;
  return {
    total: tally.tests,
    passed: tally.pass,
    failed,
    failures,
    counts:
      `TAP: ${tally.tests} tests — ${tally.pass} pass, ${tally.fail} fail, ${tally.skipped} skipped, ${tally.todo} todo` +
      (suiteFailures ? `; plus ${suiteFailures} failing suite${suiteFailures === 1 ? '' : 's'} with no failing test inside` : '') +
      '.',
  };
}

/**
 * A check() result line, after ANSI is stripped: `pass` or `FAIL` (exactly that
 * case), a space, the check's name. The reference shape is tmux-revive's
 * test/panel-golden.sh, `printf '  \033[32mpass\033[0m %s\n'`; its test/panel.sh
 * appends a ` [live]`/` [once]` tag, which stays part of the name.
 */
const CHECK_RESULT = /^[ \t]*(pass|FAIL)[ \t]+(\S.*)$/;
/** The footer both shapes print: `printf '\n%d passed, %d failed\n'` and `echo "$pass passed, $fail failed"`. */
const CHECK_FOOTER = /^[ \t]*(\d+) passed, (\d+) failed[ \t]*$/;

/**
 * Parse a check()-style log. The footer is the script's own count and decides
 * the verdict; the result lines must agree with it:
 *
 *   - no footer: the script never reached its end — an error, never clean;
 *   - more than one footer, or a result line after it: two runs in one log;
 *   - `pass` lines ≠ the footer's passed, or more `FAIL` lines than its failed:
 *     the log and its own count disagree;
 *   - fewer `FAIL` lines than its failed is real: panel-golden.sh does
 *     `((fail++))` outside check() when a stage cannot start. Those failures
 *     have no name, so they are counted but get no dossier.
 *
 * A FAIL dossier carries the FAIL line and the output printed since the
 * previous result line: check() prints AFTER it runs the test, so that output
 * is this check's own.
 */
function parseCheck(text: string): ParsedReport {
  const lines = text.split('\n');
  let passLines = 0;
  let footer: { passed: number; failed: number; lineNo: number } | undefined;
  let output: string[] = [];
  const failures: FailureDossier[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const foot = CHECK_FOOTER.exec(line);
    if (foot) {
      if (footer) {
        throw new Error(
          `the check log has a second "N passed, M failed" footer at report line ${lineNo}: it is two runs in one file. Audit one run.`,
        );
      }
      footer = { passed: Number(foot[1]), failed: Number(foot[2]), lineNo };
      continue;
    }
    const result = CHECK_RESULT.exec(line);
    if (!result) {
      if (line.trim()) output.push(line);
      continue;
    }
    if (footer) {
      throw new Error(
        `the check log has a result line at report line ${lineNo}, after its footer at line ${footer.lineNo}: ` +
          'it is two runs in one file or an altered one. Audit one run.',
      );
    }
    if (result[1] === 'pass') passLines++;
    else {
      // The tail is kept: the FAIL line itself must survive the cut.
      const body = [...output, line.trim()].join('\n');
      failures.push({
        test: 'check (its name and output are in the quarantined block below)',
        location: `report line ${lineNo}`,
        project: '',
        status: 'FAIL',
        error: stripAnsi(body).slice(-ERROR_MAX),
        fence: `check failure: report line ${lineNo}`,
        attachments: [],
      });
    }
    output = [];
  }

  if (!footer) {
    throw new Error(
      'the check log has no "N passed, M failed" footer: the script did not finish or the log was cut, so it proves nothing.',
    );
  }
  if (passLines !== footer.passed || failures.length > footer.failed) {
    throw new Error(
      `the check log disagrees with its own footer (footer: ${footer.passed} passed, ${footer.failed} failed; ` +
        `lines: ${passLines} pass, ${failures.length} FAIL): the log is incomplete or altered, so it proves nothing.`,
    );
  }
  const unnamed = footer.failed - failures.length;
  return {
    total: footer.passed + footer.failed,
    passed: footer.passed,
    failed: footer.failed,
    failures,
    counts:
      `check log: ${footer.passed} passed, ${footer.failed} failed (its own footer).` +
      (unnamed
        ? ` ${unnamed} of the failures ${unnamed === 1 ? 'has' : 'have'} no FAIL line: the script counted ` +
          `${unnamed === 1 ? 'it' : 'them'} outside check(), so there is no name to give. Read the log around the stage that could not start.`
        : ''),
  };
}

/** A Playwright JSON report, or an error in this server's words. Run mode reads only this. */
function parsePlaywrightJson(raw: string): ParsedReport {
  if (!raw.trim()) {
    throw new Error('the report is empty: nothing ran, or the file was cut before anything was written. It proves nothing.');
  }
  let report: unknown;
  try {
    report = JSON.parse(raw);
  } catch {
    // JSON.parse's own message quotes the input, so it is not passed on.
    throw new Error('the report does not parse as JSON: it was cut, or it is not a Playwright JSON report.');
  }
  if (!report || typeof report !== 'object' || !Array.isArray((report as { suites?: unknown }).suites)) {
    throw new Error('the report is JSON but not a Playwright JSON report (no top-level "suites" array).');
  }
  const { total, passed, failures } = parseReport(report);
  return { total, passed, failed: failures.length, failures };
}

/** The report formats reportPath accepts, with how each is recognized. */
type ReportFormat = 'Playwright JSON' | 'TAP' | 'check() log';

/**
 * Pick the parser from the report's CONTENT, in this order, first match wins:
 *
 *   1. empty or whitespace only          → error (nothing ran, or the file was cut)
 *   2. starts with `{` or `[`            → Playwright JSON: must parse, and must be
 *                                          an object with a `suites` array
 *   3. a `TAP version N` first line, or a top-level `1..N` plan beside an
 *      `ok`/`not ok` point               → TAP
 *   4. a `pass`/`FAIL` result line, or an `N passed, M failed` footer
 *                                        → check() log (the footer is then required)
 *   5. anything else                     → error: no format matches
 *
 * TAP goes before check() because a TAP diagnostic block may hold a line that
 * starts with `pass` or `FAIL`; a check() log has no plan line.
 */
function detectAndParse(raw: string): { format: ReportFormat; why: string; parsed: ParsedReport } {
  if (!raw.trim()) {
    throw new Error('the report is empty: nothing ran, or the file was cut before anything was written. It proves nothing.');
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return { format: 'Playwright JSON', why: 'a JSON object with a "suites" array', parsed: parsePlaywrightJson(raw) };
  }

  const text = stripAnsi(raw).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const first = lines.find((l) => l.trim()) ?? '';
  if (TAP_VERSION.test(first)) {
    return { format: 'TAP', why: 'a "TAP version" first line', parsed: parseTap(text) };
  }
  if (lines.some((l) => /^1\.\.\d+(?:\s|$)/.test(l)) && lines.some((l) => TAP_POINT.test(l))) {
    return { format: 'TAP', why: 'a 1..N plan and ok/not ok test points', parsed: parseTap(text) };
  }
  if (lines.some((l) => CHECK_RESULT.test(l) || CHECK_FOOTER.test(l))) {
    return { format: 'check() log', why: 'pass/FAIL result lines or an "N passed, M failed" footer', parsed: parseCheck(text) };
  }
  throw new Error(
    'the report matches no format suite_audit reads: Playwright JSON (an object with a "suites" array), ' +
      'TAP (a "TAP version" line, or a 1..N plan with ok/not ok lines), or a check() log ' +
      '("pass"/"FAIL" lines ending "N passed, M failed"). Nothing was audited.',
  );
}

/** Packages that ship the `playwright` test-runner bin, in the order they are preferred. */
const PLAYWRIGHT_CLI_PACKAGES = ['@playwright/test', 'playwright'] as const;

/**
 * The project's OWN Playwright CLI, resolved from `cwd` with Node's module
 * resolution — the same node_modules walk that finds a local bin, never a
 * download. Returns the absolute path of the package's `bin.playwright` script.
 *
 * Why not `npx playwright`: on Windows npx is `npx.cmd`, and a .cmd can be
 * neither found (libuv's command search tries only the literal name, .com and
 * .exe) nor launched (Node refuses a .bat/.cmd without a shell since
 * CVE-2024-27980) by execFile. A shell is not an option either — `specs` is
 * tool-supplied, and cmd.exe argument parsing is the BatBadBut injection path.
 * Running the CLI script under this process's own node binary (an .exe) needs
 * no shell on any platform, so ONE launch path serves every OS.
 *
 * Resolved through `<pkg>/package.json` + its `bin` field because both packages
 * export `./package.json`, while `playwright` does not export `./cli`.
 */
export function resolvePlaywrightCli(cwd: string): string {
  const requireFromProject = createRequire(path.join(cwd, 'package.json'));
  for (const pkg of PLAYWRIGHT_CLI_PACKAGES) {
    let manifest: string;
    try {
      manifest = requireFromProject.resolve(`${pkg}/package.json`);
    } catch {
      continue; // not installed here — try the next package
    }
    let bin: unknown;
    try {
      bin = (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { bin?: unknown }).bin;
    } catch (err) {
      throw new Error(`cannot read ${manifest}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rel = typeof bin === 'string' ? bin : (bin as Record<string, unknown> | undefined)?.playwright;
    if (typeof rel !== 'string') continue;
    const cli = path.resolve(path.dirname(manifest), rel);
    if (fs.existsSync(cli)) return cli;
  }
  throw new Error(
    `no Playwright test runner is installed for ${cwd} (neither ${PLAYWRIGHT_CLI_PACKAGES.join(' nor ')} ` +
      'resolves from it). suite_audit runs the project\'s own copy and never downloads one — install it ' +
      'in the project: npm i -D @playwright/test',
  );
}

function runPlaywright(
  cli: string,
  cwd: string,
  specs: string[],
  reportFile: string,
  timeoutMs: number,
  ticketId: string,
): Promise<{ stderrTail: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, 'test', ...specs, '--reporter=json'],
      {
        cwd,
        shell: false, // explicit: specs are tool-supplied and must never reach a shell
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          // Both spellings: --reporter=json honors PLAYWRIGHT_JSON_OUTPUT_NAME;
          // suite-scaffolded configs also read PLAYWRIGHT_JSON_OUTPUT.
          PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
          PLAYWRIGHT_JSON_OUTPUT: reportFile,
          // Inside the slot: a project script that calls the wrapper again passes
          // through, and a generated config reads the workers cap.
          ...holderEnv(ticketId),
        },
      },
      (err, _stdout, stderr) => {
        // Non-zero exit just means test failures — the report file is still the
        // source of truth. Only a missing report is a real execution error.
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`could not start ${process.execPath} (ENOENT)`));
          return;
        }
        if (err && String((err as Error & { killed?: boolean }).killed) === 'true') {
          reject(new Error(`playwright run timed out after ${timeoutMs}ms`));
          return;
        }
        resolve({ stderrTail: stripAnsi(stderr ?? '').slice(-2000) });
      },
    );
    void child;
  });
}

/*
 * The stale-literal hint (plan Stage 6, box 5). A failing step that waited for a literal
 * text, when no product file has that text, most likely waits for something the product no
 * longer says: tmux-revive's twins tier waited two days for "be folded" after the panel
 * stopped printing it. The hint is a HEADER line on that failing dossier only. It is never a
 * verdict and never changes a count: the caller still adjudicates.
 *
 * Where a literal is read from, in the suite-authored failure text (fixed, narrow). Every
 * pattern is anchored to a WHOLE LINE that the spec's own assertion prints, so text a page
 * puts in the call log ("locator resolved to <…>", which quotes the page's HTML) never
 * matches:
 *   - `settle: waited for TEXT`             lib/goldens.sh settle, when it times out
 *   - `Expected string: "TEXT"`             Playwright toHaveText / toContainText
 *   - `Expected substring: "TEXT"`
 *   - `Locator: getByText('TEXT')`          Playwright's locator line, or its call-log line
 *   - `- waiting for getByText('TEXT')`     (an options object after the text is allowed)
 * The literal is untrusted. productHasLiteral (src/change-paths.ts) greps for it as one
 * fixed-string argv item after -e, and the hint NEVER quotes it: the header line is a fixed
 * server sentence, and the literal stays in the fenced error body below it.
 */
const AWAITED = [
  /^[ \t]*settle: waited for (.+)$/gm,
  /^[ \t]*Expected (?:string|substring): "((?:[^"\\\n]|\\.)*)"[ \t]*$/gm,
  /^[ \t]*(?:Locator:[ \t]+|-[ \t]+waiting for[ \t]+)getByText\((['"])((?:(?!\1)[^\\\n]|\\.)*)\1(?:,[ \t]*\{[^}\n]*\})?\)[ \t]*$/gm,
];
const AWAITED_MAX = 3;
/** Failures given a hint, and the time all their greps may take together: synchronous work, bounded. */
const HINT_FAILURES_MAX = 20;
const HINT_BUDGET_MS = 15_000;
const STALE_LITERAL_HINT =
  'TEST-DEFECT HINT (not a verdict): this step waits for text that no product file has (tracked files ' +
  'outside the test set; the text is in the error below). The test may wait for text the product no longer shows.';

function awaitedLiterals(error: string): string[] {
  const out = new Set<string>();
  for (const re of AWAITED) {
    for (const m of error.matchAll(re)) {
      const raw = m[m.length - 1] ?? '';
      out.add(re === AWAITED[0] ? raw : raw.replace(/\\(["'\\])/g, '$1'));
    }
  }
  return [...out].slice(0, AWAITED_MAX);
}

/**
 * The header hint for one failing dossier, or '' (no literal, all present, not a repository,
 * or past the deadline). A fixed sentence: it never carries the suite's text.
 */
function staleLiteralHint(cwd: string, error: string, suiteFiles: string[] | undefined, deadline: number): string {
  for (const lit of awaitedLiterals(error)) {
    const left = deadline - Date.now();
    if (left <= 0) return '';
    if (productHasLiteral(cwd, lit, suiteFiles, left) === false) return STALE_LITERAL_HINT;
  }
  return '';
}

const SLOT_WAIT_DEFAULT_MS = 30 * 60_000;
const SLOT_WAIT_MAX_MS = 4 * 3_600_000;
const SLOT_HEARTBEAT_MS = 8_000; // under the client's 30 s idle cut (see startHeartbeat, src/tools/session.ts)

/**
 * Take the machine-wide e2e slot for one suite_audit run (src/e2e-slot.ts). The
 * ticket's pid is this long-lived server, so the dead-pid rule would never free
 * it: release is the caller's `finally`, and an aborted request leaves the queue.
 * The heartbeat keeps the call open while it waits, saying who it waits behind.
 */
async function takeSuiteSlot(
  cwd: string,
  command: string,
  waitMs: number,
  ctx?: ToolContext,
): Promise<{ handle?: SlotHandle; ticketId: string; note: string }> {
  const parent = await heldByAncestor();
  if (parent) return { ticketId: parent.id, note: 'E2E slot: already held by this server\'s parent run; no wait.' };
  let latest = 'waiting for the machine-wide e2e slot';
  const timer = ctx?.progress ? setInterval(() => ctx.progress!(latest), SLOT_HEARTBEAT_MS) : undefined;
  timer?.unref();
  try {
    const handle = await acquireSlot({
      command,
      cwd,
      via: 'suite_audit',
      maxWaitMs: waitMs,
      signal: ctx?.signal,
      onProgress: (line) => (latest = `e2e slot ${line}`),
    });
    const waited = Math.round(handle.waitedMs / 1000);
    return {
      handle,
      ticketId: handle.ticket.id,
      note: waited >= 1 ? `E2E slot: waited ${waited < 120 ? `${waited}s` : `${Math.round(waited / 60)}m`} (last: ${latest}).` : 'E2E slot: free, no wait.',
    };
  } finally {
    if (timer) clearInterval(timer);
  }
}

async function auditHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  let slot: SlotHandle | undefined;
  // The run's JSON report is read into the result and then removed: one of these
  // was left in the temp directory per run until 2026-11-25.
  let reportDir: string | undefined;
  try {
    const cwd = path.resolve(String(args.cwd ?? ''));
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new Error(`cwd is not a directory: ${cwd}`);
    }

    let parsed: ParsedReport;
    let ranNote = '';
    let slotNote = '';

    if (args.reportPath) {
      // The ONLY way into the TAP and check() parsers. The format is read from
      // the content (detectAndParse) and named in the result.
      const p = path.resolve(cwd, String(args.reportPath));
      if (!fs.existsSync(p)) throw new Error(`report not found: ${p}`);
      const detected = detectAndParse(fs.readFileSync(p, 'utf8'));
      parsed = detected.parsed;
      ranNote = `Parsed existing report: ${p}\nFormat: ${detected.format} (recognized by ${detected.why}).`;
    } else if (args.run === true) {
      // RUN MODE IS PLAYWRIGHT ONLY. It executes the project's own
      // `playwright test` and reads the JSON report that run wrote, never
      // through format detection. TAP and check() logs are parse-only through
      // reportPath: this tool starts no other runner.
      const hasConfig = fs
        .readdirSync(cwd)
        .some((f) => /^playwright\.config\.(ts|js|mjs|cjs)$/.test(f));
      if (!hasConfig) throw new Error(`no playwright.config.* in ${cwd} — wrong project root?`);

      const cli = resolvePlaywrightCli(cwd); // throws the install hint before anything is created
      // An explicit --workers/-j above the slot's cap is lowered to it, as the wrapper does.
      const capped = capWorkers(['playwright', 'test', ...(Array.isArray(args.specs) ? args.specs.map(String) : [])]);
      const specs = capped.argv.slice(2);
      const timeoutMs = Math.min(Number(args.timeoutMs) || 600_000, 1_800_000);
      const slotWaitMs = Math.min(Number(args.slotWaitMs) || SLOT_WAIT_DEFAULT_MS, SLOT_WAIT_MAX_MS);
      const taken = await takeSuiteSlot(cwd, `suite_audit: playwright test ${specs.join(' ')}`.trim(), slotWaitMs, ctx);
      slot = taken.handle;
      reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-audit-'));
      const reportFile = path.join(reportDir, 'report.json');
      const { stderrTail } = await runPlaywright(cli, cwd, specs, reportFile, timeoutMs, taken.ticketId);
      slot?.release();
      slotNote = `\n${taken.note} ${capped.note}`;
      if (!fs.existsSync(reportFile)) {
        // Two provenances, two parts. The sentence is this server's; the tail is
        // a subprocess's stderr, which carries whatever a spec printed — page
        // text included — so it rides in a fence. Already truncated at the
        // resolve above: truncate first, wrap second, so no slice can cut a
        // delimiter in half.
        throw new Error(
          'playwright produced no JSON report. The stderr tail is quarantined below.\n' +
            wrapUntrusted(stderrTail, `playwright stderr (cwd ${cwd})`),
        );
      }
      parsed = parsePlaywrightJson(fs.readFileSync(reportFile, 'utf8'));
      ranNote = `Ran: playwright test${specs.length ? ` ${specs.join(' ')}` : ''} via the project's own CLI ${cli} (cwd ${cwd})${slotNote}`;
    } else {
      throw new Error(
        'Pass reportPath (parse the last run) or run: true (execute the suite) — ' +
          'the tool never executes silently.',
      );
    }

    const { total, passed, failed, failures, counts } = parsed;
    // No false green: a report in which nothing passed proved nothing, whatever
    // its format — no tests at all ("AUDIT CLEAN: 0/0" until O3), or only
    // skipped/todo tests ("AUDIT CLEAN: N/N" until O6). total === 0 implies passed === 0.
    if (failed === 0 && passed === 0) {
      throw new Error(
        `${ranNote}\n\n${counts ? `${counts}\n` : ''}` +
          (total === 0
            ? 'The report counts no tests at all: nothing ran'
            : `The report counts ${total} test${total === 1 ? '' : 's'} and not one passed: every one was skipped or todo`) +
          ', so nothing is proven. This is not a clean audit.',
      );
    }

    // Inputs you don't own (methodology § 11): '' unless a marked feature lacks a live check, so
    // the audit of a project with no such feature is byte-identical to before. Clean runs too.
    const foreign = await foreignNote(cwd, ctx?.signal);

    if (failed === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `${ranNote}\n\n${counts ? `${counts}\n` : ''}AUDIT CLEAN: ${passed}/${total} tests passing. Nothing to adjudicate.${foreign ? `\n\n${foreign}` : ''}`,
          },
        ],
      };
    }

    const suiteFiles = readSuiteFilesLenient(cwd);
    const hintDeadline = Date.now() + HINT_BUDGET_MS;
    const hints = failures.map((f, i) => (i < HINT_FAILURES_MAX ? staleLiteralHint(cwd, f.error, suiteFiles, hintDeadline) : ''));
    const dossiers = failures
      .map(
        (f, i) =>
          `--- FAILURE ${i + 1}/${failures.length} ---\n` +
          `test:        ${f.test}\n` +
          `location:    ${f.location}\n` +
          `status:      ${f.status}${f.retries === undefined ? '' : ` (retries: ${f.retries}, ${Math.round(f.durationMs ?? 0)}ms)`}\n` +
          `attachments: ${f.attachments.map((a) => `${a.name} → ${a.path}`).join('; ') || '(none)'}\n` +
          // Only when it fires, so a dossier without a hint is byte-identical to before.
          (hints[i] ? `hint:        ${hints[i]}\n` : '') +
          // The dossier headers above are one line each and carry no markup. For TAP
          // and check() logs they are this server's own words. For Playwright the
          // values come from the report, so parseReport neutralized them first:
          // headerText() for text, finite() for numbers, an allow-list for status.
          // A value can say anything, but it cannot end its line, forge a marker,
          // or close a fence. `f.error` is
          // a Playwright failure message (page content, DOM fragments and
          // selectors that the site under test chose), or a TAP point with its
          // YAML diagnostics, or a check() FAIL line with the output before it:
          // in every format, text the suite chose. It is quarantined because
          // ADJUDICATION_RUBRIC follows immediately below — server-authored
          // instructions telling the model to take action on what it just read.
          // Unfenced page text directly in front of those is the shape a
          // crafted failure message would exploit.
          //
          // Wrapped HERE and not at the `error:` assignment in each parser: the
          // stripAnsi().slice() there must stay the outermost operation, so a
          // truncation can never cut a delimiter in half. `f.fence` is the
          // parser's label: server-authored for TAP and check, and for Playwright
          // the spec's location, neutralized as the header's location is.
          `error:\n` +
          wrapUntrusted(f.error, f.fence),
      )
      .join('\n\n');

    const summary = counts ?? `${passed}/${total} passing, ${failures.length} failing.`;
    const text = `${ranNote}\n\n${summary}\n\n${foreign ? `${foreign}\n\n` : ''}${dossiers ? `${dossiers}\n\n` : ''}${ADJUDICATION_RUBRIC}`;
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return {
      content: [
        {
          type: 'text',
          text: err instanceof SlotError ? `${err.message} (suite_audit ran nothing.)` : err instanceof Error ? err.message : String(err),
        },
      ],
      isError: true,
    };
  } finally {
    slot?.release();
    if (reportDir) fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* suite_select                                                        */
/* ------------------------------------------------------------------ */

/*
 * suite_select runs the SERVER'S OWN lib/inventory.mjs (plan feature-inventory-2026-11-29,
 * Step 5 and decision Q4), never the project's copy: a project needs nothing installed, and a
 * project file can never choose the code that runs. The helper reads the project's git and its
 * e2e-features.json and writes nothing; this tool adds the input checks below, a git
 * environment that takes no optional locks, and the grouping. It starts no test runner.
 *
 * TRUST BOUNDARY. cwd, base and head come from the caller. PATH_ARGS (src/file-roots.ts)
 * covers only filename/paths, so cwd is checked here. base/head are checked as commits the way
 * gate.mjs treeOf checks a tree-ish, and only the resolved object names reach the helper.
 */
const INVENTORY_HELPER = path.join(SKILL_REFS, 'lib', 'inventory.mjs');
const SELECT_TIMEOUT_MS = 60_000;
const REV_MAX = 256;
/** A full object name as `git rev-parse --verify` prints it: SHA-1 or SHA-256. */
const OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** No optional locks: `git status` must not refresh and rewrite the project's index. */
const SELECT_GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', PAGER: 'cat' };

const selectDefinition: Tool = {
  name: 'suite_select',
  description:
    "Read-only: which of a project's tests a change selects, from its e2e-features.json (features by area " +
    'and the tests that cover them; build it with suite_methodology { topic: "inventory" }). Pass { cwd, base, ' +
    'head } for the change between two commits, or { cwd, worktree: true } for HEAD against the working tree. ' +
    "Runs this server's own copy of the inventory helper, so nothing needs installing. Returns the run set " +
    'grouped by runner, the review set (tests of an area that changed while none of its tests did), the ' +
    'changed paths no area claims, and for Playwright a ready `specs` list for suite_audit (relative to cwd). ' +
    'Runs no test and writes nothing. A selected run is fast feedback, not proof: the full suite stays the proof.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: {
        type: 'string',
        description:
          "Absolute path to a directory inside the project's git work tree (required). The helper works at the " +
          'repository top level and reads e2e-features.json there, from disk, in both modes.',
      },
      base: {
        type: 'string',
        description: 'The commit the change starts from (a SHA, branch or tag naming a commit). With head; not with worktree.',
      },
      head: {
        type: 'string',
        description: 'The commit the change ends at. With base; not with worktree.',
      },
      worktree: {
        type: 'boolean',
        description: 'true: select for HEAD against the working tree (tracked changes plus untracked files). Not with base/head.',
      },
    },
    required: ['cwd'],
  },
};

class SelectInputError extends Error {}

/** One read-only git call in `dir`, with the flags gate.mjs's git() pins; null on any failure. */
function selectGit(dir: string, args: string[]): string | null {
  // safe.bareRepository=explicit defends against a bare-repository directory inside a project, chosen as cwd:
  // its own config (core.worktree, filters) would otherwise be read as the repository's.
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', 'safe.bareRepository=explicit', ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: runEnv(SELECT_GIT_ENV),
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/** The caller's cwd, checked: an absolute, existing directory inside a git work tree. */
function selectCwd(raw: unknown): { cwd: string; top: string } {
  // Defends against a missing or non-string cwd: path.resolve('') would quietly become the SERVER's cwd.
  if (typeof raw !== 'string' || !raw.trim()) throw new SelectInputError('cwd is required: an absolute path inside the project');
  // Defends against a relative cwd, which would resolve against the server process's cwd, not the caller's project.
  if (!path.isAbsolute(raw)) throw new SelectInputError(`cwd must be an absolute path: ${raw}`);
  // Defends against a NUL byte, which no real path has and which truncates a path at the OS boundary.
  if (raw.includes('\0')) throw new SelectInputError('cwd contains a NUL byte');
  // suite_audit's precedent: defends against a file or a dangling path posing as the project directory.
  const cwd = path.resolve(raw);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new SelectInputError(`cwd is not a directory: ${cwd}`);
  // Defends against a cwd outside a git work tree (also a bare repo or the inside of .git): the helper reads its git.
  const top = selectGit(cwd, ['rev-parse', '--show-toplevel'])?.trim();
  if (!top) throw new SelectInputError(`cwd is not inside a git work tree: ${cwd}`);
  return { cwd, top };
}

/** A caller's base/head, resolved to the full name of a COMMIT, or a SelectInputError. */
function selectCommit(top: string, raw: unknown, which: 'base' | 'head'): string {
  // Defends against a missing, non-string or empty value before git sees anything.
  if (typeof raw !== 'string' || !raw) throw new SelectInputError(`${which} must be a non-empty string naming a commit`);
  // Defends against option injection: a leading '-' is never read as a git option (treeOf's first guard).
  if (raw.startsWith('-')) throw new SelectInputError(`${which} is not a commit: ${raw}`);
  // Defends against control characters (NUL, newline) and an over-long value: no real revision has them.
  if (raw.length > REV_MAX || /[\x00-\x1f\x7f]/.test(raw)) {
    throw new SelectInputError(`${which} is not a commit: ${JSON.stringify(raw.slice(0, 80))}`);
  }
  // treeOf's resolution, with ^{commit} for ^{tree}: --verify -q names exactly one object, --end-of-options
  // keeps the value an argument, and ^{commit} refuses a tree, a blob or a path (`HEAD:file`).
  const sha = selectGit(top, ['rev-parse', '--verify', '-q', '--end-of-options', `${raw}^{commit}`])?.trim();
  // Defends against anything git did not resolve to one full object name: only that name reaches the helper.
  if (!sha || !OBJECT_NAME.test(sha)) throw new SelectInputError(`${which} is not a commit in ${top}: ${raw}`);
  return sha;
}

interface SelectEntry {
  area: string;
  feature: string;
  runner: string;
  file: string;
  grep?: string;
  /** The feature's live check (inventory.mjs carries it only when true). */
  live?: boolean;
}
interface SelectResult {
  changed: string[];
  run: SelectEntry[];
  review: SelectEntry[];
  unmapped: string[];
}

/** `inventory.mjs select ... --json` at the repository top. Exit 0 and 1 are results; 2 is an error. */
function runSelect(top: string, argv: string[], signal?: AbortSignal): Promise<SelectResult> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [INVENTORY_HELPER, 'select', ...argv, '--json'],
      {
        cwd: top,
        shell: false, // explicit: argv is a fixed subcommand plus verified object names, and no shell sees it
        windowsHide: true,
        timeout: SELECT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: runEnv(SELECT_GIT_ENV),
        signal,
      },
      (err, stdout, stderr) => {
        const code = err ? (err as NodeJS.ErrnoException).code : 0;
        // The helper's contract: 0 = clean, 1 = the review set or unmapped is non-empty. Both are results.
        if (!err || (code as unknown) === 1) {
          try {
            resolve(JSON.parse(stdout) as SelectResult);
          } catch {
            reject(new Error('suite_select: the inventory helper printed no JSON result'));
          }
          return;
        }
        if ((err as Error & { killed?: boolean }).killed) {
          reject(new Error(`suite_select: the inventory helper timed out after ${SELECT_TIMEOUT_MS}ms`));
          return;
        }
        // Exit 2 (usage, parse or git error) or a failed start. The message can quote the project's
        // e2e-features.json (a parse error names a value), so it rides in a fence.
        reject(
          new Error(
            `suite_select: the inventory helper refused (exit ${String(code)}). Its message is quarantined below.\n` +
              wrapUntrusted(stripAnsi(stderr ?? '').slice(-2000), `inventory.mjs select (repository ${top})`),
          ),
        );
      },
    );
  });
}

/** suite_audit's no-live-check note: at most this many features are named, the rest counted. */
const FOREIGN_MAX = 10;
const FOREIGN_TIMEOUT_MS = 10_000;

/**
 * suite_audit's no-live-check note (methodology § 11), from the SERVER'S OWN inventory helper
 * (`inventory.mjs foreign`, as suite_select runs its copy), never the project's. '' when cwd is
 * not in a git work tree, there is no e2e-features.json, the helper fails, or nothing is found,
 * so an audit of a project with no marked feature is byte-identical to one before.
 *
 * Every value printed comes from the project's e2e-features.json and sits OUTSIDE the fence,
 * beside the server-authored rubric, so each passes through headerText() first, as parseReport's
 * header values do: it cannot end its line, forge a marker or rubric line, or spell a fence
 * delimiter. Every line starts with server text that proof.ts readAudit parses as nothing.
 */
function foreignNote(cwd: string, signal?: AbortSignal): Promise<string> {
  const top = selectGit(cwd, ['rev-parse', '--show-toplevel'])?.trim();
  if (!top || !fs.existsSync(path.join(top, 'e2e-features.json'))) return Promise.resolve('');
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [INVENTORY_HELPER, 'foreign'],
      {
        cwd: top,
        shell: false,
        windowsHide: true,
        timeout: FOREIGN_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: runEnv(SELECT_GIT_ENV),
        signal,
      },
      (err, stdout) => {
        // The helper's contract: exit 1 = findings. 0 (none), 2 (a parse error check reports
        // itself), a timeout or a failed start all leave the audit as it was.
        if (!err || (err as { code?: unknown }).code !== 1) return resolve('');
        const found: Record<string, unknown>[] = [];
        for (const line of String(stdout).split('\n')) {
          try {
            const x = JSON.parse(line);
            if (x && x.kind === 'no-live-check') found.push(x);
          } catch {
            // not a finding line
          }
        }
        if (!found.length) return resolve('');
        const lines = found
          .slice(0, FOREIGN_MAX)
          .map((x) => `- feature ${headerText(x.feature)} (area ${headerText(x.area)}) parses output from ${headerText(x.program)}: it lists tests, none marked "live": true.`);
        if (found.length > FOREIGN_MAX) lines.push(`- +${found.length - FOREIGN_MAX} more (inventory.mjs check lists them all).`);
        resolve(
          `NO LIVE CHECK (e2e-features.json): ${found.length} feature(s) parse a program the project does not own, ` +
            'with typed fixtures and no live check.\n' +
            `${lines.join('\n')}\n` +
            'Typed fixtures pin the parser, not the program\'s output: add a check that drives the real installed program ' +
            'and mark it "live": true (suite_methodology { topic: "methodology" }, § 11). A live-check failure is UPSTREAM-DRIFT.',
        );
      },
    );
  });
}

async function selectHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  try {
    const { cwd, top } = selectCwd(args.cwd);
    // Defends against a mixed or empty call: exactly one of { cwd, base, head } or { cwd, worktree: true }.
    if (args.worktree !== undefined && typeof args.worktree !== 'boolean') {
      throw new SelectInputError('worktree must be true or false');
    }
    const worktree = args.worktree === true;
    const hasRange = args.base !== undefined || args.head !== undefined;
    if (worktree === hasRange) throw new SelectInputError('pass either { cwd, base, head } or { cwd, worktree: true }');
    const argv = worktree ? ['--worktree'] : [selectCommit(top, args.base, 'base'), selectCommit(top, args.head, 'head')];
    const result = await runSelect(top, argv, ctx?.signal);

    const byRunner: Record<string, SelectEntry[]> = {};
    for (const e of result.run) (byRunner[e.runner] ??= []).push(e);
    // Playwright run-set files as suite_audit takes them: relative to the caller's cwd, which is where
    // its playwright.config.* must be. A file outside cwd cannot be named from there, so it is listed apart.
    const realCwd = fs.realpathSync(cwd);
    const specs: string[] = [];
    const outsideCwd: string[] = [];
    for (const e of byRunner.playwright ?? []) {
      const rel = path.relative(realCwd, path.join(top, e.file)).split(path.sep).join('/');
      const into = rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) ? outsideCwd : specs;
      if (!into.includes(rel)) into.push(rel);
    }
    const payload = {
      repository: top,
      mode: worktree ? 'worktree: HEAD against the working tree' : `commits: ${argv[0]} to ${argv[1]}`,
      changed: result.changed.length,
      run: byRunner,
      review: result.review,
      unmapped: result.unmapped,
      specs,
      ...(outsideCwd.length ? { specsOutsideCwd: outsideCwd } : {}),
    };
    const summary =
      `suite_select: ${result.changed.length} changed path(s); run ${result.run.length} test(s) across ` +
      `${Object.keys(byRunner).length} runner(s); review ${result.review.length}; unmapped ${result.unmapped.length}; ` +
      `${specs.length} Playwright spec(s) for suite_audit { cwd, run: true, specs }. Nothing was run or written.\n` +
      'A selected run is fast feedback, not proof: the full suite stays the proof. Read every test in the review ' +
      'set and place every unmapped path in e2e-features.json. Area, feature, grep and file names below come from the project.';
    // The body carries the project's own strings (area/feature ids, grep, paths), so it rides in a fence.
    const body = wrapUntrusted(JSON.stringify(payload, null, 2), `suite_select (repository ${top})`);
    return { content: [{ type: 'text', text: `${summary}\n\n${body}` }] };
  } catch (err) {
    return { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
  }
}

/* ------------------------------------------------------------------ */
/* suite_methodology                                                   */
/* ------------------------------------------------------------------ */

const methodologyDefinition: Tool = {
  name: 'suite_methodology',
  description:
    'Return the e2e test-suite playbook this server ships (single source: the same files ' +
    'suite_scaffold installs). Topics: "overview" (the suite skill front page), ' +
    '"methodology" (the driver-neutral lessons, inputs you don\'t own included), "web" (the browser-only lessons: session ' +
    'reuse, the page-integrity gate, live-page evidence), "authoring" (create/edit a spec), ' +
    '"audit" (classify failures TEST-DEFECT, PRODUCT-BUG or UPSTREAM-DRIFT; scripts-only fixes), "inventory" (build and keep ' +
    'e2e-features.json, the map of working features by area to the tests that cover them, ' +
    'alongside any existing suite), "all". Use BEFORE creating, editing, or ' +
    'auditing e2e tests in any project.',
  inputSchema: {
    type: 'object',
    properties: {
      topic: {
        type: 'string',
        enum: ['overview', 'methodology', 'web', 'authoring', 'audit', 'inventory', 'all'],
        description: 'Which section to return (default "all").',
      },
    },
  },
};

const TOPIC_FILES: Record<string, string[]> = {
  overview: ['SKILL.md'],
  methodology: ['references/methodology.md'],
  web: ['references/web-driver.md'],
  authoring: ['references/authoring-workflow.md'],
  audit: ['references/audit-workflow.md'],
  inventory: ['references/inventory-workflow.md'],
  all: [
    'SKILL.md',
    'references/methodology.md',
    'references/web-driver.md',
    'references/authoring-workflow.md',
    'references/audit-workflow.md',
    'references/inventory-workflow.md',
  ],
};

async function methodologyHandler(args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    const topic = String(args.topic ?? 'all');
    const files = TOPIC_FILES[topic];
    if (!files) throw new Error(`unknown topic: ${topic} (overview|methodology|web|authoring|audit|inventory|all)`);
    const text = files
      .map((rel) =>
        fs
          .readFileSync(path.join(SKILL_REFS, rel), 'utf8')
          .split('__PROJECT_NAME__')
          .join('<project>')
          .split('__SESSION_NAME__')
          .join('<session>'),
      )
      .join('\n\n---\n\n');
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    return {
      content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      isError: true,
    };
  }
}

export const suiteScaffoldTool = { definition: scaffoldDefinition, handler: scaffoldHandler };
export const suiteAuditTool = { definition: auditDefinition, handler: auditHandler };
export const suiteMethodologyTool = { definition: methodologyDefinition, handler: methodologyHandler };
export const suiteSelectTool = { definition: selectDefinition, handler: selectHandler };
