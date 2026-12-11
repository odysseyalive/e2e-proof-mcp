# E2E Suite — scaffolded by e2e-proof-mcp `suite_scaffold`

An authenticated Playwright regression suite with a battle-tested methodology pack,
plus a project-local skill that teaches an AI assistant how to run, author, and audit it
safely. The skill is written twice: `.claude/skills/test-suite/` for Claude Code and
`.agents/skills/test-suite/` for Codex. Crush reads either. Keep the two copies identical
whenever you edit one.

## What's here

| Piece | File(s) | Job |
|-------|---------|-----|
| Config | `playwright.config.ts` | setup project guards the captured session; JSON report at a stable path for `suite_audit` |
| Project config | `e2e-suite.config.json` | THE file for project specifics: test-mode commands, allowlists (see its `_doc` key) |
| Env guard | `tests/global-setup.ts` / `global-teardown.ts` | puts the site in test mode on EVERY run, verifies it took, restores after (`SKIP_ENV_GUARD`, `KEEP_ENV`) |
| Session guard | `tests/auth.setup.ts` | fails loudly if the captured session is missing/stale — capture stays with `session_login` |
| Fixture | `tests/fixture.ts` | import `{ test, expect }` from here: report-only error capture + ENFORCING page-integrity gate |
| Helpers | `tests/helpers/*` | integrity scanner, error capture, session opt-in rules, config loader |
| AI skill | `.claude/skills/test-suite/`, `.agents/skills/test-suite/` | run/author/audit discipline for AI-assisted test work (methodology, workflows) |

## First run

```bash
npm i -D @playwright/test
```

```bash
npx playwright install chromium
```

Fill `e2e-suite.config.json` (`env.up`/`env.down` can stay empty if no mode switch is needed).

Then capture the login once with the e2e-proof-mcp tools.

```
session_login({ name: "__SESSION_NAME__", loginUrl: "…", headed: true })
```

Run the suite.

```bash
BASE_URL=https://your-app.example npm run test:e2e
```

The `test:e2e` script runs the suite inside e2e-proof-mcp's machine-wide e2e
slot, so only one suite runs at a time across every agent session on this machine.
The rest queue in order, and any explicit `--workers` above half the cores gets
lowered to that cap. A long run can detach and be polled:

```bash
npm run test:e2e -- --detach tests/checkout.spec.ts
```

It prints a log path right away. The log's last line becomes `done <exit code>`
(or `done timeout` if the slot never came free). `npm run test:e2e:direct`
runs Playwright without the slot, and so does `test:e2e` under `CI` or on a
machine without e2e-proof-mcp.

For CI, point `STORAGE_STATE` at a file materialized from a masked secret. It overrides
the local session path. The storageState file is a bearer credential, so never commit it.

## Auditing failures

Run the audit to get per-failure dossiers and the adjudication rubric.

```
suite_audit({ cwd: "<this project>", run: true })
```

To triage the last run instead, pass `reportPath: "test-results/last-run.json"`.

The rule that keeps the suite honest: failures are classified as
TEST-DEFECT (fix the script), PRODUCT-BUG (report and hand off, because the spec
is never relaxed to go green), or UPSTREAM-DRIFT (a program the product parses but
does not own changed its output: the parser and a fixture refreshed from a real
capture are fixed as a handed-off product change, never by weakening the live check). Full workflow: `references/audit-workflow.md` in either skill copy.

## Host GPU for WebGL

By default the suite renders WebGL on SwiftShader, the software rasterizer headless
Chrome ships with. Set `E2E_PROOF_MCP_GPU=1` to render on the host's real GPU instead
(the same switch e2e-proof-mcp's own `browser_*` Chrome reads). The old name
`PLAYWRIGHT_MCP_GPU=1` is honoured when the new one is unset.

The opt-in requires a usable GPU: a DRM render node under `/dev/dri` this user can
open read-write, with a 3D driver behind it. Without one the flags give no WebGL at
all (no SwiftShader fallback), and `playwright.config.ts` cannot detect this at config
time. Use `tests/helpers/webgl.ts` to fail a spec early instead of debugging a blank
canvas.

### WebGL assertion helper (`tests/helpers/webgl.ts`)

| Export | Signature | Purpose |
|--------|-----------|---------|
| `webglRenderer` | `(page: Page) => Promise<string \| null>` | Returns the `UNMASKED_RENDERER_WEBGL` string, or `null` when the page cannot make a WebGL context. |
| `isSoftwareRenderer` | `(renderer: string) => boolean` | `true` when the renderer names SwiftShader, llvmpipe or softpipe. |
| `expectHardwareWebGL` | `(page: Page) => Promise<string>` | Fails the test if WebGL is absent (GPU flags on with no usable GPU) or software-rendered (GPU flags off). Returns the renderer string. |

Guard a GPU spec to run only when `E2E_PROOF_MCP_GPU=1` is set (the `GPU`
export from `playwright.config.ts`), so the spec is skipped on hosts without a
GPU rather than failing on a missing WebGL context. Example:

```ts
import { test } from '../fixture';
import { expectHardwareWebGL } from './helpers/webgl';

test('the WebGL view draws on the real GPU', async ({ page }) => {
  await page.goto('/');
  await expectHardwareWebGL(page);
  // ...assert what the WebGL view draws
});
```
