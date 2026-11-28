#!/usr/bin/env node
// A real Chrome for attach-mode tests that must reach a SAVED capture: Playwright's
// own Chromium, headless, launched with exactly the arguments sessionAttach gives
// (attachChromeArgs), so the capture's DevTools wait, CDP read-out, owner-only
// write and capture record all run for real. fake-chrome.mjs speaks no CDP and so
// can never get past the press; this one can.
//
// It stands in for the HUMAN only in the one way fake-chrome.mjs already does: it
// presses "I'm signed in, save it". It types nothing. The "login" is the test app's
// own GET route that sets the cookie, which is what a finished human login leaves
// behind. Since credKeys auto-login was retired (2026-11-28), no saved capture can
// happen without a press, and this file is test-only: nothing in src/ points here
// unless a test sets E2E_PROOF_MCP_CHROME_PATH.
//
// PWMCP_HEADLESS_PRESS_ON=<substring>: press once a page target's URL contains it
// (the site has loaded past its login), read from /json/list the way the capture
// itself reads it. Unset: never press.
//
// Process group: sessionAttach spawns this detached and kills the whole group, so
// Chromium is spawned NON-detached and dies with it. A hard self-destruct means a
// crashed test can never leak it. POSIX only, like fake-chrome.mjs (the shebang).
import { spawn } from 'node:child_process';

import { chromium } from 'playwright';

const args = process.argv.slice(2);
const port = Number((args.find((a) => a.startsWith('--remote-debugging-port=')) ?? '').split('=')[1]);
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('headless-chrome: no --remote-debugging-port in argv\n');
  process.exit(2);
}

// attachChromeArgs: ... '--new-window', <site url>, [<button url>]
const BUTTON = args.slice(args.indexOf('--new-window') + 1)[1];

// Headless Chrome refuses more than one start URL ("Multiple targets are not
// supported in headless mode"), so it opens the site alone and the button tab is
// pressed from here instead of being opened. --no-sandbox: what Playwright itself
// passes by default (chromiumSandbox: false).
const chromeArgs = ['--headless=new', '--no-sandbox', ...args.filter((a) => a !== BUTTON)];
const chrome = spawn(chromium.executablePath(), chromeArgs, { stdio: 'ignore' });
chrome.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => chrome.kill(sig));
setTimeout(() => {
  chrome.kill('SIGKILL');
  process.exit(0);
}, 60_000);

const pressOn = process.env.PWMCP_HEADLESS_PRESS_ON;
if (BUTTON && pressOn) {
  const poll = async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      if (list.some((p) => p.type === 'page' && String(p.url ?? '').includes(pressOn))) {
        // The answer is held until the capture ends, so fire and forget.
        fetch(`${BUTTON}/done`, { method: 'POST' }).catch(() => {});
        return;
      }
    } catch {
      /* DevTools not up yet */
    }
    setTimeout(poll, 250);
  };
  poll();
}
