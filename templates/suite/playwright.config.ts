import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright E2E-SUITE config — scaffolded by e2e-proof-mcp's `suite_scaffold`.
 *
 * Superset of the basic `session_scaffold_tests` template: same captured-session
 * reuse (setup project GUARDS the session, never logs in), plus the suite
 * methodology pack — environment guard (global setup/teardown driven by
 * e2e-suite.config.json), page-integrity gate, and report-only error capture
 * (wired in tests/fixture.ts).
 *
 * storageState resolution below mirrors e2e-proof-mcp's `src/secrets.ts`
 * `sessionsDirs()` precedence. If that precedence ever changes, change it here
 * too — these two copies must stay in lockstep (a generated config cannot import
 * the MCP server's internals).
 */

/**
 * Mirror of e2e-proof-mcp src/secrets.ts sessionsDirs() — keep in step. The new
 * E2E_PROOF_MCP_* name wins when it is set; the old PLAYWRIGHT_MCP_* one is
 * still honoured (src/env.ts). With neither, e2e-proof-mcp's sessions dir comes
 * first and e2e-proof-mcp's second, so a login captured before the rename is found.
 */
function sessionsDirs(): string[] {
  const override =
    process.env.E2E_PROOF_MCP_SESSIONS !== undefined ? process.env.E2E_PROOF_MCP_SESSIONS : process.env.PLAYWRIGHT_MCP_SESSIONS;
  if (override) return [override];
  const base =
    process.platform === 'win32'
      ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
      : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
  return [path.join(base, 'e2e-proof-mcp', 'sessions'), path.join(base, 'playwright-mcp', 'sessions')];
}

/** Session name baked at scaffold time; override per-run with E2E_PROOF_MCP_SESSION_NAME (or the old PLAYWRIGHT_MCP_SESSION_NAME). */
export const SESSION_NAME = process.env.E2E_PROOF_MCP_SESSION_NAME ?? process.env.PLAYWRIGHT_MCP_SESSION_NAME ?? '__SESSION_NAME__';

/**
 * The host GPU for WebGL, OPT-IN, the same switch e2e-proof-mcp's own browsers read:
 * E2E_PROOF_MCP_GPU=1 (or the old PLAYWRIGHT_MCP_GPU=1; the new name wins when set).
 * Unset, headless Chromium renders WebGL on SwiftShader, as it always has, and a
 * GPU-only rendering bug never shows. GPU_ARGS mirrors e2e-proof-mcp src/stealth.ts
 * GPU_ARGS — keep in step.
 *
 * The flags need a usable GPU: a render node under /dev/dri this user can open, with a
 * 3D driver behind it. WITHOUT one they give NO WebGL at all (no SwiftShader fallback),
 * and this config cannot check for one (the server's detectUsableGpu is not importable
 * here). tests/helpers/webgl.ts tells the two apart in a spec.
 */
export const GPU = (process.env.E2E_PROOF_MCP_GPU !== undefined ? process.env.E2E_PROOF_MCP_GPU : process.env.PLAYWRIGHT_MCP_GPU) === '1';
export const GPU_ARGS = ['--enable-gpu', '--use-angle=gl'];

/** The first sessions dir that holds this session's file, as src/secrets.ts sessionFilePath() picks it. */
function sessionFile(): string {
  const file = `${SESSION_NAME}.json`;
  const dirs = sessionsDirs();
  return dirs.map((d) => path.join(d, file)).find((f) => fs.existsSync(f)) ?? path.join(dirs[0], file);
}

/**
 * Where the authenticated storageState comes from:
 *   - CI: set STORAGE_STATE to a file the job materialized from a masked secret.
 *   - Local: the user-scoped artifact `session_login` wrote, resolved portably
 *     (no hard-coded home path).
 */
export const storageState =
  process.env.STORAGE_STATE ?? sessionFile();

/** Base URL of the app under test (local dev server or a deployed environment). */
export const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: './tests',
  // Serial by default: suites that reconcile against a shared backend (DB rows,
  // order counters) misattribute state under parallelism. Raise deliberately,
  // and never past E2E_PROOF_MCP_E2E_WORKERS: e2e-proof-mcp's machine-wide e2e
  // slot (`npm run test:e2e`) exports its workers cap there, half the cores by default.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  globalSetup: './tests/global-setup.ts',
  globalTeardown: './tests/global-teardown.ts',
  reporter: [
    ['list'],
    // Stable JSON path so `suite_audit` can parse the last run without re-running.
    ['json', { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT || './test-results/last-run.json' }],
  ],
  use: {
    baseURL: BASE_URL,
    ignoreHTTPSErrors: true,
    screenshot: 'only-on-failure',
    trace: 'on-first-retry',
  },
  projects: [
    // Runs first. Guards the captured session; does not authenticate.
    { name: 'setup', testMatch: /.*\.setup\.ts/ },
    {
      name: 'chromium',
      testMatch: /.*\.spec\.ts/,
      // NOTE: no project-level storageState. Specs OPT IN per file with
      //   test.use({ storageState })   (import { storageState } from '../playwright.config')
      // Session-mutating specs (carts, checkouts, login flows, negative-auth)
      // must stay on fresh per-test sessions — see tests/helpers/session-state.ts.
      // GPU: launchOptions only when opted in, so the default launch is exactly as before.
      use: { ...devices['Desktop Chrome'], ...(GPU ? { launchOptions: { args: GPU_ARGS } } : {}) },
      dependencies: ['setup'],
    },
  ],
});
