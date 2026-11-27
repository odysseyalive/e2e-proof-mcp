/**
 * proof-cli.ts — `e2e-proof`, the proof loop (src/proof.ts) from the command line.
 * The same loop proof_run drives over MCP, with no /ship and no model in it, so
 * it works the same from Claude Code, Codex or a plain shell:
 *
 *   e2e-proof [--project DIR]                    run the suite; stop at failures with ids
 *   e2e-proof [--project DIR] --verdicts FILE    route the verdicts for that run
 *   e2e-proof [--project DIR] --prove-tests [--commit REV]
 *                                                the proof rule (src/proof-rule.ts): the tests
 *                                                REV (default HEAD) adds or changes fail on its
 *                                                parent and pass on REV; exit 0 PROVEN, 1 NOT PROVEN
 *
 * The verdict file is the person's own: exactly { "run": "<run id>", "verdicts":
 * { "<fail id>": "TEST_DEFECT" | "PRODUCT_BUG" | "FLAKE" | { "verdict": …,
 * "reason": "…" } } }, at most 64 KiB. The pending run lives in
 * <project>/.e2e-proof/runs/<run id>/state.json between the two calls.
 *
 * Exit codes: 0 ONLY when the run is green AND a proof record was written; 1 not
 * green (product bug, test defect, refuted or confirmed flake, failed step);
 * 3 failures need a verdict; 2 usage, config or refusal; 128+n a signal (the
 * suite's process group is ended and env.down still runs first).
 *
 * KEEP_ENV=1 skips env.down; SKIP_ENV_GUARD=1 skips env.up, verifyUrl and
 * env.down. Both are read from this process's environment only.
 */

import fs from 'node:fs';
import os from 'node:os';

import { FileStore, VERDICT_FILE_MAX_BYTES, parseVerdictFile, proofLoop, renderResult, resolveProject } from './proof.js';
import { proveTests } from './proof-rule.js';

const USAGE = `usage:
  e2e-proof [--project DIR]                   run the project's e2e suite (e2e-suite.config.json proof.run) to an end
  e2e-proof [--project DIR] --verdicts FILE   route the verdicts for the run that stopped at "needs adjudication"
  e2e-proof [--project DIR] --prove-tests [--commit REV]
                                              the proof rule: the tests REV (default HEAD) adds or changes must fail
                                              on its parent and pass on REV, each side in a temporary git worktree

verdict file: { "run": "<run id>", "verdicts": { "<fail id>": "TEST_DEFECT" | "PRODUCT_BUG" | "FLAKE" } }
exit: 0 green with a proof record; 1 not green; 3 needs a verdict; 2 usage, config or refusal; 128+n a signal.
--prove-tests exit: 0 PROVEN; 1 NOT PROVEN; 2 usage, config or refusal.
`;

interface CliOptions {
  project?: string;
  verdicts?: string;
  proveTests: boolean;
  commit?: string;
  help: boolean;
}

export function parseProofArgs(argv: string[]): CliOptions {
  const o: CliOptions = { help: false, proveTests: false };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    const [flag, inline] = tok.includes('=') ? [tok.slice(0, tok.indexOf('=')), tok.slice(tok.indexOf('=') + 1)] : [tok, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
      return argv[++i];
    };
    if (flag === '--project') o.project = value();
    else if (flag === '--verdicts') o.verdicts = value();
    else if (flag === '--prove-tests' && inline === undefined) o.proveTests = true;
    else if (flag === '--commit') o.commit = value();
    else if (flag === '-h' || flag === '--help') o.help = true;
    else throw new Error(`unknown argument ${tok}`);
  }
  if (o.commit !== undefined && !o.proveTests) throw new Error('--commit goes with --prove-tests');
  if (o.proveTests && o.verdicts !== undefined) throw new Error('--prove-tests and --verdicts do not go together');
  return o;
}

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** Read the person's verdict file with its size cap applied on the open descriptor. */
function readVerdictFile(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('the verdict file is not a regular file');
    if (st.size > VERDICT_FILE_MAX_BYTES) throw new Error(`the verdict file is over ${VERDICT_FILE_MAX_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** The whole CLI. Resolves with the exit code; never calls process.exit itself. */
export async function proofMain(argv: string[]): Promise<number> {
  const say = (s: string) => process.stderr.write(`e2e-proof: ${s}\n`);
  let o: CliOptions;
  try {
    o = parseProofArgs(argv);
  } catch (err) {
    process.stderr.write(`e2e-proof: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const ac = new AbortController();
  let got: NodeJS.Signals | undefined;
  const on = (sig: NodeJS.Signals) => {
    got ??= sig;
    ac.abort();
  };
  for (const sig of SIGNALS) process.on(sig, on);
  const signalCode = () => (got ? 128 + (os.constants.signals[got] ?? 0) : 1);
  try {
    const project = resolveProject(o.project);
    if (o.proveTests) {
      const res = await proveTests(project, o.commit ?? 'HEAD', ac.signal, say);
      process.stdout.write(`${res.lines.join('\n')}\n`);
      if (got) return signalCode();
      return res.proven ? 0 : 1;
    }
    const verdicts = o.verdicts ? parseVerdictFile(readVerdictFile(o.verdicts)) : undefined;
    const s = await proofLoop({ project, verdicts, store: new FileStore(), signal: ac.signal, progress: say });
    process.stdout.write(`${renderResult(s, 'cli')}\n`);
    if (got) return signalCode();
    if (s.status === 'GREEN' && s.record) return 0;
    return s.status === 'NEEDS_ADJUDICATION' ? 3 : 1;
  } catch (err) {
    say(err instanceof Error ? err.message : String(err));
    return got ? signalCode() : 2;
  } finally {
    for (const sig of SIGNALS) process.removeListener(sig, on);
  }
}
