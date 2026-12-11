---
name: test-suite
description: "E2E regression suite for __PROJECT_NAME__ (scaffolded by e2e-proof-mcp suite_scaffold). Modes: run [spec|grep], author <what to cover>, audit [spec] (run e2e + fix test scripts only), inventory [propose|select|check] (features by area -> tests to run after a change). Usage: /test-suite [mode] [args]"
when_to_use: "After changing code, before claiming a fix works, when tests fail, when adding a feature with no test coverage, when a test failure needs TEST-DEFECT, PRODUCT-BUG or UPSTREAM-DRIFT classification"
---

# Test Suite — __PROJECT_NAME__

Playwright e2e suite built on the e2e-proof-mcp methodology pack: captured-session
reuse (`__SESSION_NAME__`), an environment guard on every invocation, report-only
error capture, and an ENFORCING page-integrity gate.

This skill exists in two copies, `.claude/skills/test-suite/` (Claude Code) and
`.agents/skills/test-suite/` (Codex; Crush reads either). Any edit to one goes to both.

<!-- origin: e2e-proof-mcp suite_scaffold | modifiable: true -->
## Modes

| Mode | What it does |
|------|--------------|
| `run [spec\|--grep pattern]` | Run the suite (or a slice). Environment guard + session guard fire automatically. Always run from the PROJECT ROOT. |
| `author <what to cover>` | Create or update a spec. Read [references/authoring-workflow.md](references/authoring-workflow.md) FIRST — live-page discovery before assertions, session opt-in decision, integrity default. |
| `audit [spec ...]` | Run all/named specs, adjudicate every failure TEST-DEFECT, PRODUCT-BUG or UPSTREAM-DRIFT, fix **e2e scripts only**. Read [references/audit-workflow.md](references/audit-workflow.md) FIRST. Product bugs and upstream drift are reported + handed off, never papered over: an UPSTREAM-DRIFT fix is a deliberate change to product code (the parser plus a fixture refreshed from a real capture), never a quiet test edit. |
| `inventory [propose\|select\|check]` | Build or use `e2e-features.json`: the project's working features by area, each pointing at the tests that already cover it, in whatever runner. `select` names the tests to run and to review after a change. Read [references/inventory-workflow.md](references/inventory-workflow.md) FIRST; the file is written only after the human confirms the draft. |

## Non-negotiable rules (condensed — full rationale in references/methodology.md and references/web-driver.md)

1. **Real flows only.** Tests drive the real app through the real browser. No mocked
   backends, no DB rows inserted to fake a flow's outcome, no login bypass outside the
   captured-session mechanism.
2. **One failure at a time.** Investigate each failure individually with evidence
   (artifacts → report attachments → live page via e2e-proof-mcp browser tools).
   Never bulk-skip, never bulk-fix.
3. **Scripts-only audit boundary.** `audit` may edit specs, helpers, fixtures, and
   config — NEVER application code, and NEVER relax an assertion to make a product-bug
   failure pass. A product bug gets a verdict and a handoff, byte-for-byte untouched spec. So does
   UPSTREAM-DRIFT: its fix is the parser plus a fixture refreshed from a real capture, never a
   weakened live check.
4. **Session isolation.** Shared storageState is opt-in per file and FORBIDDEN for
   session-mutating specs (carts/checkout/login/negative-auth) — see
   `tests/helpers/session-state.ts`. Anonymous tests inside opted-in files need an
   explicitly empty storageState (the `request` fixture inherits it).
5. **Integrity gate stays on.** `pageIntegrity: 'off'` needs a written reason in the
   spec. Grandfathered findings go in `e2e-suite.config.json` `integrity.allow` with a
   tracking note, and the list only shrinks.
6. **Evidence over error text.** Two different bugs can share one error banner.
   Classify by artifacts, server state, and reproduction under clean conditions —
   never by message string alone.

## Coexisting with other test setups

If this project already has e2e tests in another framework (Cypress, Jest, Vitest,
pytest), use `suite_audit` with `reportPath` to audit them: it parses Playwright JSON,
TAP (node --test, TAP 13/14) and check()-style pass/FAIL logs. Do not scaffold a
parallel suite for a driver the project already covers.
To pick which of those tests to run after a change, the `inventory` mode maps them in
place (`e2e-features.json`): it lists each feature's tests where they already are, in
their own runner, and moves or rewrites none of them.

## Project blanks (fill these in -- the scaffold cannot know them)

- [ ] `e2e-suite.config.json` → `env.up` / `env.down` / `verifyUrl` / `verifyAbsent`
      (what "test mode" means for __PROJECT_NAME__, if anything)
- [ ] Capture the login once: `session_login({ name: "__SESSION_NAME__", loginUrl: …, headed: true })`
- [ ] Replace `tests/example.spec.ts` with real specs
- [ ] Document project fixtures/test data conventions here (IDs, seed scripts, cleanup
      boundaries — keep them in THIS repo, never in shared tooling)

## Proof loop

`proof_run` (MCP) or `e2e-proof` (CLI) runs the suite to an end with no model in the
loop. The command comes from `e2e-suite.config.json` `proof.run`; nothing the caller
passes reaches a command or environment variable. Each round: slot acquire, `env.up`,
the run command, `env.down`, `suite_audit` on the report. A clean run writes a proof
record under `.e2e-proof/proof/`.

Failures come back with server-made ids. Verdicts (`TEST_DEFECT`, `PRODUCT_BUG`,
`FLAKE`) route and report; they never change counts or make a run green. `TEST_DEFECT`
stops the loop (fix the script, then start a new run). `FLAKE` reruns unchanged; a
flaky run earns no proof record.

## Anti-loosening gate and coverage check

Every proof-loop round runs `lib/gate.mjs loosen` against the working tree before the
suite starts. In the loop it blocks any uncommitted test that got weaker (a dropped
`expect(`, a wider regex, a longer timeout, a loosened config entry), with no
product-change exception. To keep such a change, commit it: the commit-msg hook and CI
check accept it when the same commit carries the explaining product change, or a
`Test-Loosening-OK: <why>` trailer.

`lib/gate.mjs coverage` blocks when a user-visible surface (`changes.surfaces` paths in
`e2e-suite.config.json`) changed and no test file did. `No-Test-Needed: <why>` waives it.
Empty `changes.surfaces` means no coverage check.

## Hook and CI templates

Everything under `hooks/` ships as a sample. Nothing is installed automatically.

- **`hooks/commit-msg.sample`** -- git commit-msg hook. Copy to `.git/hooks/commit-msg`
  and `chmod +x`. Blocks a commit on a loosening or uncovered change unless the message
  carries the matching trailer.
- **`hooks/ci-gate.yml.sample`** -- GitHub Actions workflow. Copy to
  `.github/workflows/test-gate.yml` and make the check required. Each commit is checked
  against its own parent, using the gate script from the base commit.
- **`hooks/stop-notice.mjs`** (with **`hooks/stop-notice.json.sample`**) -- Claude Code
  or Codex Stop hook. Prints a one-line notice when the working tree touches a
  user-visible surface with no test file changed. Reads file names only, runs no test.

`e2e-proof --prove-tests` runs the proof rule on demand: the tests a commit adds or
changes must fail on the parent and pass on the commit. Not part of pre-commit or CI.

## Grounding

- [references/methodology.md](references/methodology.md) -- the portable lessons this
  suite is built on (read before changing suite infrastructure)
- [references/web-driver.md](references/web-driver.md) -- the browser-only half of that
  methodology: session reuse (rule 4), the page-integrity gate (rule 5), live-page evidence
- [references/authoring-workflow.md](references/authoring-workflow.md) -- before creating/updating any spec
- [references/audit-workflow.md](references/audit-workflow.md) -- before running an audit
- [references/inventory-workflow.md](references/inventory-workflow.md) -- before building or
  updating `e2e-features.json`, and after a change to pick the tests to run and review
- e2e-proof-mcp tools: `proof_run` (proof loop), `session_login` / `session_status`
  (session), `suite_audit` (run + failure dossiers), `suite_select` (tests to run after a change, from
  `e2e-features.json`), `suite_methodology` (this playbook
  on demand), `browser_navigate` -> `browser_snapshot` (live-page discovery)
<!-- /origin -->
