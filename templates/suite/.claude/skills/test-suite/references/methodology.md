# E2E Suite Methodology — the portable lessons

<!-- origin: e2e-proof-mcp suite_scaffold | modifiable: true -->

Project-agnostic principles this suite pack encodes. Each was learned the expensive way
on a production suite; the helpers implement them, and this file is why.

These lessons hold for any driver. Section numbers are shared with the driver's own
reference: § 2 (session reuse) and the gate half of § 3 are driver-specific and live
there, which is why this file has no § 2.

## 1. Environment first — most "flaky tests" are mode bugs

A spec authored or run against a site in the wrong mode (login gate up, sandbox off,
feature flag stale) produces failures that look like anything but what they are. So the
environment guard runs on EVERY invocation — full runs and one-off spec runs alike
(`tests/global-setup.ts`), and `env.verifyAbsent` PROVES the mode took effect instead of
trusting the flip.

**Stale-worker corollary:** if the app server caches config per worker process
(mod_php + immutable dotenv, preforked anything), flipping a flag WITHOUT reloading the
server leaves warm workers serving the old mode *intermittently* — the nastiest failure
shape there is. The reload belongs INSIDE `env.up`.

## 3. Two error layers with different verdicts

- **Deterministic first-party defects** in what the product shows to its user → the
  driver's integrity gate FAILS the test.
- **Console/network noise** (beacons, third-party 4xx, transient aborts) is ambient →
  captured and ATTACHED to the report, never failing (`tests/helpers/error-capture.ts`).

Collapsing the two layers either drowns signal (fail on everything) or ships artifacts
(report everything). Keep them apart. The gate catches real shipped bugs on day one more
often than you'd expect.

## 4. Failure adjudication: TEST-DEFECT vs PRODUCT-BUG

Every failure gets exactly one verdict, evidence-first, one failure at a time:

- **TEST-DEFECT** — the software is right, the test is wrong: stale target reference, wrong
  fixture/test data, timing budget, session-shape violation (rule 2), mis-declared
  expectation, environment not established (rule 1). → Fix the SCRIPT, re-run to green.
- **PRODUCT-BUG** — the software violates its own contract while the test's expectation
  matches intended behavior, reproduced under a correct, freshly-verified setup. → The
  spec stays byte-for-byte untouched. Fixing the product is a separate, deliberate task
  with its own review — never a quiet side effect of "making tests pass".
- **AMBIGUOUS** — evidence supports both. → Present both readings to a human. Never
  default toward the side you're allowed to edit.

**Evidence over error text:** two unrelated bugs can render the same user-facing error.
Classify by artifacts (failure screenshots, page snapshots, attachments), server-side
state, and clean-condition reproduction — never by message string alone. And an empty
log next to a user-visible error means the failing branch has no logging, not that
nothing failed.

## 5. Test data must match real-world row shape

Seeded/fixture data that fills only the columns the happy path reads will pass counts
and then violate invariants some OTHER code path enforces (an org/tenant scoping column,
a nullable foreign key some cleanup routine interpolates into SQL). Seed by copying the
shape of real rows, deriving scoping values from parent records — never hardcoding
zeros. Internally-consistent synthetic worlds are fine; half-shaped rows are time bombs.

## 6. The suite protects inventory it tests against

Purchase-style tests consume finite resources (stock, seats, rate limits). Leave
headroom, and treat "resource exhausted" failures as a fixture-hygiene signal before
suspecting product code.

## 7. Run discipline

- Always run from the project root (a wrong cwd silently loses the runner's config).
- Serial workers by default when tests reconcile against a shared backend.
- After any suite-infrastructure change, re-run a known-green slice before trusting new
  results.

## 8. One clock for every run

Output that shows the time (an age, a "last seen", a date line) differs on every run
unless the time is fixed. So the sandbox (`lib/sandbox.sh`, for terminal and cli suites)
exports a clock of the project's own: `<PROJECT>_NOW`, where `<PROJECT>` is the config's
`project` field uppercased, with every character other than A-Z, 0-9 and `_` turned into
`_` (`my-app` gives `MY_APP_NOW`). Its value is `sandbox.now` in `e2e-suite.config.json`,
whole seconds since 1970.

A terminal or cli check, and anything it runs that shows a time, MUST read the current
time from `<PROJECT>_NOW`, never from the system clock. Then every run sees the same time
and the same output. The pattern is tmux-revive's `REVIVE_PANEL_NOW`.

## 9. Shell library and CLI goldens

The shell library (`lib/goldens.sh`) and the CLI golden helper (`lib/cli-goldens.sh`)
ship with terminal and cli scaffolds. They require python3 (for `lib/mask.py` and
`lib/box.py`).

**Writing a check.** A check script sources `sandbox.sh`, then `goldens.sh`, then
`cli-goldens.sh`, and calls `sandbox` first. Use `golden NAME -- COMMAND...` to run a
command, mask its stdout and stderr, and compare all three of stdout, stderr and exit
code to stored goldens. A mismatch FAILS without touching the stored files.

**Masking.** The `masks` list in `e2e-suite.config.json` removes what varies between
runs (a pid, a measured time, a byte count) before a capture is compared. Each entry is
`{ "regex": "...", "replace": "..." }` with Python `re` patterns, applied in order per
line. Lines still carry colour escapes, so a pattern across a colour boundary needs
`(?:\\x1b\\[[0-9;:]*m)*` between parts. Mask only what really varies: a mask that is too
wide hides a real difference.

**Updating goldens.** Stored goldens are rewritten only on a human request:
`GOLDENS_UPDATE=1`. The variable is read once at source time and is never an argument.
A check that fails because the output legitimately changed is updated deliberately, never
automatically.

## 10. Tests that follow changes

A test that gets weaker without a product change explaining it is loosening: a dropped
assertion, a wider regex, a longer timeout, a new mask, a lowered integrity mode. The
anti-loosening gate (`lib/gate.mjs loosen`) catches these signals by diffing the test
set between two tree-ishes. A product change in the same diff waives the finding
automatically; a `Test-Loosening-OK: <why>` trailer waives it by hand.

A separate coverage check (`lib/gate.mjs coverage`) fires when a path matching
`changes.surfaces` changed and no test file did. `No-Test-Needed: <why>` waives it.
Empty `changes.surfaces` disables the check.

Both checks ship as hook and CI templates (`hooks/`). The commit-msg hook blocks
locally; the CI workflow (`ci-gate.yml.sample`) checks every commit in a push against
its own parent, using the gate from the base commit so a change cannot rewrite the gate
that judges it. The Stop hook (`stop-notice.mjs`) is a notice, not a block: it tells
the agent a surface changed with no test, so it can write one before the commit check
asks.
<!-- /origin -->
