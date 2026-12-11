---
name: test-suite
description: "E2E regression suite for __PROJECT_NAME__, __DRIVER__ driver (scaffolded by e2e-proof-mcp suite_scaffold). Modes: run [check|filter], author <what to cover>, audit [check] (run the suite + fix test scripts only), inventory [propose|select|check] (features by area -> tests to run after a change). Usage: /test-suite [mode] [args]"
---

# Test Suite — __PROJECT_NAME__ (__DRIVER__ driver)

End-to-end checks that drive the real __PROJECT_NAME__ program through the
`__DRIVER__` driver, built on the e2e-proof-mcp methodology pack: the environment set
up before every run, evidence-first failure adjudication, and a scripts-only audit boundary.

The sandbox that keeps a run off the real home directory and config ships with this
suite: a check script sources `lib/sandbox.sh` (its header shows how, and
references/methodology.md § 8 covers the clock it sets). The shell helper library
ships with it too: `lib/goldens.sh` (`check`/`check_footer`, `settle`, `shot`, `mask`,
`box`, `twins`) and `lib/cli-goldens.sh` (`golden`). `mask` and `box` need python3, and
so does everything built on `mask` (`shot`, `settle`, `twins`, `golden`). A check
script sources `sandbox.sh`, then `goldens.sh`, then `cli-goldens.sh`, and calls
`sandbox` first; each file's header shows how. The `__DRIVER__` driver's MCP tools are `term_start`, `term_keys`, `term_shot`,
`term_settle` and `term_stop` (stdio only). Checks can also use the project's own
test runner (`node --test`, or a script that prints `pass`/`FAIL` lines ending
`N passed, M failed`); run `env.up` / `env.down` from `e2e-suite.config.json`
yourself around each run, and hand the report to `suite_audit({ reportPath })`.

This skill exists in two copies, `.claude/skills/test-suite/` (Claude Code) and
`.agents/skills/test-suite/` (Codex; Crush reads either). Any edit to one goes to both.

<!-- origin: e2e-proof-mcp suite_scaffold | modifiable: true -->
## Modes

| Mode | What it does |
|------|--------------|
| `run [check\|filter]` | Run the suite (or a slice), with `env.up` first and `env.down` after. Always run from the PROJECT ROOT. |
| `author <what to cover>` | Create or update a check. Observe the real program first (its output, exit code, the files it writes), then write the smallest check that pins the behaviour you mean to protect. |
| `audit [check ...]` | Run all/named checks, adjudicate every failure TEST-DEFECT, PRODUCT-BUG or UPSTREAM-DRIFT, fix **test scripts only**. Read [references/audit-workflow.md](references/audit-workflow.md) FIRST. Product bugs and upstream drift are reported + handed off, never papered over: an UPSTREAM-DRIFT fix is a deliberate change to product code (the parser plus a fixture refreshed from a real capture), never a quiet test edit. |
| `inventory [propose\|select\|check]` | Build or use `e2e-features.json`: the project's working features by area, each pointing at the tests that already cover it, in whatever runner. `select` names the tests to run and to review after a change. Read [references/inventory-workflow.md](references/inventory-workflow.md) FIRST; the file is written only after the human confirms the draft. |

## Non-negotiable rules (condensed — full rationale in references/methodology.md)

1. **Real flows only.** Checks run the real program the way its user does. No stubbed
   core, no state planted to fake a flow's outcome.
2. **One failure at a time.** Investigate each failure individually with evidence (the
   captured output, the exit code, the files the run left behind). Never bulk-skip,
   never bulk-fix.
3. **Scripts-only audit boundary.** `audit` may edit checks, helpers, fixtures, and
   config — NEVER application code, and NEVER relax an assertion to make a product-bug
   failure pass. A product bug gets a verdict and a handoff, byte-for-byte untouched check. So does
   UPSTREAM-DRIFT: its fix is the parser plus a fixture refreshed from a real capture, never a
   weakened live check.
4. **Isolated runs.** A check never reads or writes the real home directory, the user's
   config, or a shared socket. Each run gets its own throwaway directory and cleans it up.
5. **Evidence over error text.** Two different bugs can share one error message.
   Classify by artifacts, program state, and reproduction under clean conditions —
   never by message string alone.

## Coexisting with other test setups

Checks the project already has stay where they are, in their own runner: the `inventory`
mode (`e2e-features.json`) maps each feature to them in place, and `suite_audit({ reportPath })`
reads their reports. Nothing here asks to move or replace them.

## Project blanks (fill these in — the scaffold cannot know them)

- [ ] `e2e-suite.config.json` → `env.up` / `env.down`
      (what "test mode" means for __PROJECT_NAME__, if anything)
- [ ] The command that runs the checks and the report it writes (TAP, or a
      `pass`/`FAIL` log), so `suite_audit({ reportPath })` can read it
- [ ] Document project fixtures/test data conventions here (IDs, seed scripts, cleanup
      boundaries — keep them in THIS repo, never in shared tooling)

## Grounding

- [references/methodology.md](references/methodology.md) — the portable lessons this
  suite is built on (read before changing suite infrastructure)
- [references/audit-workflow.md](references/audit-workflow.md) — before running an audit
- [references/inventory-workflow.md](references/inventory-workflow.md) — before building or
  updating `e2e-features.json`, and after a change to pick the checks to run and review
- e2e-proof-mcp tools: `suite_audit` (parse a report into failure dossiers),
  `suite_select` (checks to run after a change, from `e2e-features.json`),
  `suite_methodology` (this playbook on demand; the `methodology`, `audit` and
  `inventory` topics are the ones that apply to this driver)
<!-- /origin -->
