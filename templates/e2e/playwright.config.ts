import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright E2E config — scaffolded by e2e-proof-mcp's `scaffold:e2e` generator.
 *
 * It reuses a login captured ONCE by the e2e-proof-mcp `session_login` tool
 * (cookies + localStorage saved to a mode-600 `storageState` file). The `setup`
 * project below only GUARDS that the saved session exists and looks fresh — it
 * never logs in. Capture (including headed 2FA/SSO, which a test runner cannot
 * do) stays with the `session_login` tool.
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
  fullyParallel: true,
  // Run through `npm run test:e2e`, the suite waits its turn in e2e-proof-mcp's
  // machine-wide e2e slot, which exports its workers cap (half the cores by
  // default) here. Unset otherwise: Playwright's own default then applies.
  workers: Number(process.env.E2E_PROOF_MCP_E2E_WORKERS ?? process.env.PLAYWRIGHT_MCP_E2E_WORKERS) || undefined,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: {
    baseURL: BASE_URL,
    ignoreHTTPSErrors: true,
    trace: 'on-first-retry',
  },
  projects: [
    // Runs first. Guards the captured session; does not authenticate.
    { name: 'setup', testMatch: /.*\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], storageState },
      dependencies: ['setup'],
    },
  ],
});
