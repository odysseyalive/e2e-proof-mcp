# Inventory Workflow — features by area, the tests that cover them, what to run after a change

<!-- origin: e2e-proof-mcp suite_scaffold | modifiable: true -->

For `/test-suite inventory [propose|select|check]`: build and keep `e2e-features.json`, a
committed file at the project root that lists the project's working features by area and
points each feature at the tests that already cover it. After a code change it answers two
questions: which tests to run for regression, and which tests may now be out of date.

**It works alongside whatever is already here.** A feature's tests are listed where they
already are, in whatever runner they use (Cypress, Jest, Vitest, pytest, `node --test`, this
suite). Nothing moves, nothing is renamed, no runner is swapped. The inventory is offered,
never required: a project with no `e2e-features.json` behaves exactly as before.

## The file

```json
{
  "version": 1,
  "areas": [
    {
      "id": "checkout",
      "title": "Checkout",
      "sources": [":(glob)src/checkout/**", ":(glob)src/api/payments/**"],
      "features": [
        {
          "id": "checkout.pay-card",
          "title": "Pay by card",
          "status": "working",
          "tests": [
            { "runner": "cypress", "file": "cypress/e2e/checkout.cy.js", "grep": "pays by card" }
          ]
        }
      ]
    }
  ],
  "unmapped": { "tests": [], "sources": [] }
}
```

- `sources` are git pathspecs, the same syntax as `changes.surfaces` in `e2e-suite.config.json`.
- `tests[].runner` is the runner name `propose` prints, or `"node"` for `node --test` scripts
  (`propose` does not detect `node --test` because it has no config file; add those entries by
  hand). `grep` names one test inside the file and is optional.
- `foreignInput` (optional, on a feature) names the program whose screen or output the feature
  parses and does not own, such as `"tmux status line"` or `"git log --format"`. Typed fixtures pin
  the parser, not that program's contract, so such a feature also needs a live check that drives
  the real installed program (methodology § 11).
- `tests[].live: true` (optional) marks a listed test as that feature's live check.
- `status` is `working`, `broken` or `planned`. Only `working` features count as regression
  coverage.
- `unmapped` holds what could not be placed yet, so a gap stays visible instead of dropped.

## The helper

`lib/inventory.mjs` reads git and this one file, runs no test, and writes nothing. From the
project root:

| Command | What it prints |
|---------|----------------|
| `node .claude/skills/test-suite/lib/inventory.mjs propose [--json]` | A draft inventory: the test files of each runner it detects (by the runner's own config file), and the top-level source folders. Reads file names and test titles only. |
| `node .claude/skills/test-suite/lib/inventory.mjs select BASE HEAD [--json]` | For the change between two commits: the run set, the review set, and the changed paths no area covers. |
| `node .claude/skills/test-suite/lib/inventory.mjs select --worktree [--json]` | The same for the uncommitted working tree, new files included. |
| `node .claude/skills/test-suite/lib/inventory.mjs check` | A listed test file that no longer exists, a source pathspec that matches nothing, a `working` feature with no test, a test file the inventory does not mention. When the inventory lists any test with runner `"node"`, also reports a file named as `node --test` discovers by default (`test-*`, `*-test`, `*_test`, `*.test`, `test.*`, `test/**`; `.js`/`.cjs`/`.mjs` and TS forms) whose text imports `node:test`, that the inventory does not mention. Without a `"node"` runner, nothing new is read. Also `no-live-check`: a feature marked `foreignInput` (any status) that lists at least one test and none marked `live: true`; the finding names the `program`. |
| `node .claude/skills/test-suite/lib/inventory.mjs foreign` | Only the `no-live-check` findings, reading only `e2e-features.json`. The e2e-proof-mcp `suite_audit` tool runs the server's own copy of it. |

Exit codes: 0 clean, 1 findings, 2 usage or parse error.

- **Run set**: every test of every `working` feature in an area whose `sources` the change
  touched. Run these for regression.
- **Review set**: the tests of a changed area when none of that area's own tests changed in
  the same diff. Read each one against the new behaviour; update it if it no longer pins what
  the feature does now.
- **Unmapped**: changed paths no area claims. Either a new area, or an area whose `sources`
  need widening. Never ignore it.

The e2e-proof-mcp `suite_select` tool runs the server's own copy of `select`
(`{ cwd, base, head }` or `{ cwd, worktree: true }`), so selection works in a project with no
suite scaffolded.

## Build loop (first time)

1. **Survey.** Run `propose`. Without the helper in the project, make the same survey by hand:
   each runner's config file, its test files, the top-level source folders.
2. **Name areas and features from the code.** Read the source folders and the tests the survey
   found. An area is a part of the product a user would name (checkout, search, the `export`
   subcommand); a feature is one thing it does that a test can pin. Point each feature at the
   existing tests that exercise it. A test you cannot place goes in `unmapped.tests`; a source
   folder you cannot place goes in `unmapped.sources`.
3. **Show the human the draft, one area at a time**: its `sources`, its features with their
   `status`, and the tests each one points at. Ask about anything you guessed.
4. **Write `e2e-features.json` only after the human's yes.** Then run `check` and fix what it
   reports, or leave it in `unmapped` with the human's agreement.

## Keeping it current (after each feature change)

1. Before claiming the change works: `select --worktree` (or `suite_select`). Run the run set
   with the project's own runner. Read every test in the review set. Place every unmapped path.
2. Update `e2e-features.json` in the same change: a new feature and its test, a `status` that
   moved (`planned` → `working`, `working` → `broken`), `sources` for a new folder.
3. Run `check`. It must exit 0, or every finding is answered in the change.

A run of the selected tests is fast feedback, not proof: it says nothing about the areas it
skipped. The full suite stays the proof.

**Removing coverage is loosening.** Where this suite's anti-loosening gate is installed,
`e2e-features.json` counts as a test file: removing a feature or a test from it is held to the
same rule as weakening a test, and needs a `Test-Loosening-OK: <why>` trailer.
<!-- /origin -->
