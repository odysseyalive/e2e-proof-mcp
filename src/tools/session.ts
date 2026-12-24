/**
 * session.ts — authenticated-session helpers: session_login + session_status.
 * Thin wrappers over Playwright's native storageState (capture-once, reuse-
 * everywhere). The MCP NEVER holds a live session through a test cycle; it emits
 * a portable owner-only artifact that both interactive debugging (the wrapped
 * browser_* tools via contextOptions.storageState / userDataDir) and generated
 * Playwright suites (setup-project + dependencies) load.
 *
 * Spec: /session-method. Identity stays ISOLATED: the shared persistent
 * web_fetch scraping profile (src/browser.ts) never carries auth cookies. An
 * explicit authed read — web_fetch({ session }) — loads a captured storageState
 * into its OWN context (that name's read profile, src/browser.ts
 * openSessionContext, or an ephemeral one), so auth and the shared
 * scraping profile still never merge; only the stealth *disguise* (src/stealth.ts)
 * is shared. storageState files are secrets: owner-only (0o600 on POSIX, an
 * owner-only ACL on win32 — both applied by ownerOnlyFile in src/secrets.ts,
 * never chmod-ed here), gitignored, never echoed into tool output/logs.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Type-only, so nothing is imported at runtime and the registry that imports THIS
// module is not part of a require cycle. ToolContext carries the surface trust
// tier (and the progress channel) the tool handlers below need.
import type { QuietWindow } from '../quiet-window.js';
import type { ToolContext } from '../tools.js';
import type { SurfaceTrust } from '../index.js';

import {
  sessionsDir,
  sessionFilePath,
  sessionWritePath,
  ownerOnlyDir,
  ownerOnlyFile,
  humanCapturePath,
  OwnerOnlyError,
} from '../secrets.js';
import { registrableDomain, storageStateDomains, wrapUntrusted } from '../exfil.js';
import { startDoneButton, type DoneButton } from '../login-done.js';
import { watchSignInHops } from '../sign-in-hops.js';
import { classifyHealth, extractReadable, isBotManagerCookie, jarWorthKeeping, wallLanding } from '../extract.js';
import { bindSession } from '../upstream.js';
import { cookieSentTo, identitySite, openSessionContext, writeBackSessionJar, type SessionContext } from '../browser.js';
import { browserQueue, leaseArg, LEASE_PROPERTY, queueLabel, type RunOptions } from '../queue.js';
import {
  CLOSE_GRACE_MS,
  idleMs,
  killTree,
  removeSingletonDir,
  sameProcess,
  singletonDirOf,
  trackBrowser,
  treeOf,
  type BrowserHandle,
} from '../lifetime.js';
import { PLATFORM, snapshot, type ProcInfo } from '../proctable.js';
import {
  NO_FORCED_EXTENSIONS_ARG,
  STEALTH_LAUNCH,
  STEALTH_INIT,
  stealthContextOptions,
  resolveChromePath,
  defaultChromeUserDataDir,
} from '../stealth.js';
import { env } from '../env.js';
import { cacheBase, findState, statePath, stateRoots } from '../state-path.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:session]', ...args);

// ── session_login ─────────────────────────────────────────────────────────────

export interface LoginOptions {
  name: string;
  loginUrl: string;
  // The human logs in in a SEPARATE automation window and presses "I'm signed in,
  // save it". Every login needs it (or attach): there is no unattended login.
  headed?: boolean;
  // Capture via a plain, human-solved Chrome (connectOverCDP) instead of a
  // Playwright-driven browser. Use for sites behind a Cloudflare/Turnstile
  // challenge that rejects CDP-driven automation (the challenge loops forever
  // otherwise). A real Chrome window opens; the human clears the challenge and
  // logs in, and the authenticated storageState is harvested passively.
  attach?: boolean;
  // Which Chrome profile the attach capture uses:
  //   'dedicated' (default for a login) — e2e-proof-mcp's OWN persistent profile
  //              for this session name, kept between logins so the trust a site
  //              grants a browser (Akamai/hCaptcha clearances, device cookies)
  //              carries into the next login instead of starting cold every time.
  //   'temp'   (default for a challenge) — a fresh throwaway profile.
  //   'system' — a COPY of one profile from the host's real Chrome user-data-dir
  //              (its cookies, Local State and prefs), so whatever that browser
  //              has earned with the site carries into the capture: an existing
  //              login, a bot-wall clearance, a "known device" cookie, for ANY
  //              site. Works while the user's Chrome is running (the copy is
  //              checked for consistency). Export is auto-scoped to the login
  //              site's domain (never the whole jar).
  //   <path>   — an explicit user-data-dir (e.g. a dedicated persistent capture
  //              profile that accumulates trust across runs), driven in place.
  profile?: 'dedicated' | 'temp' | 'system' | string;
  // With profile 'system' only: which profile directory inside the user-data-dir
  // to copy, by its on-disk name ("Default", "Profile 1", ...). Default 'Default'.
  // Untrusted input reaching a path, so validateProfileDirectory() gates it.
  profileDirectory?: string;
  // Capture a CLEARED BOT WALL rather than a login: the human solves the CAPTCHA
  // and nothing else, so the page never leaves `loginUrl` and the login-shaped
  // "moved past the login page" predicate can never fire. Completion is instead
  // "the challenge markers are gone on the SAME url". Implies attach (a wall that
  // needs a human is exactly the wall that rejects a driven browser).
  challenge?: boolean;
  // A challenge for a host with its own browser identity (O4, DESIGN §8): the window
  // solves in that host's persistent profile, dedicatedProfileDir(identity), not a
  // throwaway one. Internal only: web_fetch sets it to the `wall-<host>` name it
  // saves under; no tool argument reaches it.
  identity?: string;
  // The human-harvest rung (O5): once the challenge clears, read the cleared page's
  // HTML from that window before it closes (harvestOf). Internal only: web_fetch sets
  // it; no tool argument reaches it, and session_solve_challenge never returns a page.
  harvest?: boolean;
  // A window kept off the user's screen (src/quiet-window.ts). Internal only: web_fetch
  // sets it for a wall it met by itself; a solve or a login someone asked for opens in view.
  quiet?: QuietWindow;
  // An OPT-IN cap on the wait. Absent is the normal case for a human login: see
  // `wait` below and resolveHumanWait().
  timeoutMs?: number;
  /**
   * The resolved human-present wait. Set by the TOOL HANDLER, which is the only
   * layer that knows the surface trust tier, and therefore the only layer that can
   * ask for `{ deadline: 'none' }`. Absent means the surface is unknown, and an
   * unknown surface is capped, not unbounded.
   */
  wait?: WaitBudget;
  /**
   * The surface the call arrived on, copied from ToolContext by the TOOL HANDLER
   * (never from an argument). Only 'stdio' may use profile:'system': it copies the
   * user's REAL Chrome cookies. Absent or anything else is refused (fail closed).
   */
  trust?: SurfaceTrust;
}

export interface LoginResult {
  name: string;
  path: string;
  capturedAt: string;
  mode: 'headed' | 'attach' | 'challenge';
  ok: boolean;
  /**
   * Server-authored, and only that. A capture failure is diagnosed in this
   * server's own words — including advice the model is meant to ACT on ("press
   * it once the site's own pages are on screen"), which is why it must
   * not be marked as untrusted data. Anything the page had a hand in goes in
   * `capturedDetail` instead.
   */
  error?: string;
  /**
   * A challenge window whose real Chrome was refused too: the page it loaded
   * answered 403 or 429 with no challenge on it for a human to solve
   * (challengeVerdict). Nothing was saved. 'rate-limited' is a 429, which passes
   * with time; 'blocked' is a refusal no window can clear. Set only with ok:false.
   */
  refusedInRealBrowser?: RealBrowserRefusal;
  /**
   * The failure was the human closing the window, not the site or the capture. Set
   * only for a LoginCancelledError, so a caller can tell "you stopped" from "it
   * broke" without reading the sentence.
   */
  cancelled?: true;
  /** The wait ran out with nobody having finished or closed the window. */
  timedOut?: true;
  /**
   * The CAPTURED half of a failure diagnosis: the final URL after redirects and
   * the page's own `<title>`. Both are attacker-choosable on a hostile or
   * hijacked login page, so `bindAndReport` fences this with `wrapUntrusted`
   * rather than letting it ride inside `error`'s sentence.
   */
  capturedDetail?: string;
  /** Where `capturedDetail` was read from — the fence's `source=` attribute. */
  capturedSource?: string;
  // Challenge captures are SHORT-LIVED in a way logins are not — a cf_clearance
  // measures in minutes, and it expires without ever redirecting to a login page,
  // so session_status's login-shaped staleness check cannot see it die. Report the
  // earliest clearance-cookie expiry so the caller can decide, and warn loudly when
  // no clearance cookie was captured at all (the capture "succeeded" but is empty).
  expiresAt?: string;
  warning?: string;
  // Proof the capture is authenticated rather than an anonymous visit: how many
  // cookies appeared between landing on the login page and finishing, and which
  // hosts issued them. A caller (or a human reading the tool result) can sanity-
  // check that the auth domain is present instead of trusting `ok` alone.
  cookiesGained?: number;
  authHosts?: string[];
}

/**
 * A failure whose message is server prose and whose `captured` half is text a
 * PAGE controlled — a final URL after redirects, a `<title>`.
 *
 * The two provenances travel as two values all the way to the MCP boundary
 * instead of being interpolated into one sentence at the throw site. A throw is
 * the reason this exists: `error: err.message` flattens everything a capture
 * knew into a single string, and once flattened the boundary cannot tell which
 * half a page wrote.
 *
 * Interpolating instead is not merely untidy, it is FORGEABLE: the previous
 * form wrapped the title in curly quotes (`(“${title}”)`) and a page can put
 * curly quotes in its own title. `wrapUntrusted` defangs its own delimiter;
 * a punctuation convention defangs nothing.
 */
class CapturedTextError extends Error {
  constructor(
    message: string,
    readonly captured: string,
    readonly source: string,
  ) {
    super(message);
    this.name = 'CapturedTextError';
  }
}

// ── how long a human gets, and what ends the wait ─────────────────────────────
// A human login has no honest duration. Password-only, password + TOTP, an SSO
// hop through two identity providers, a CAPTCHA in the middle — the caller cannot
// tell which it is from outside, and the old 300s default cut the long ones off
// mid-2FA. So a human-present capture waits with NO deadline and ends on a real
// END SIGNAL instead: the human finished, or the window is gone.
//
// The deadline is replaced, never merely lengthened, because every finite number
// is wrong for somebody. What replaces it has to be load-bearing: if the window
// is gone and nothing notices, the tool hangs for the life of the process.

/** The wait the human gets. `'none'` is UNBOUNDED — only the tool handler may ask for it. */
export type WaitBudget = { deadline: 'none' } | { deadline: 'capped'; ms: number };

/**
 * The fail-closed default anywhere the surface is unknown: a caller with no
 * ToolContext.
 */
export const CAPPED_HUMAN_WAIT_MS = 300_000;

/**
 * Resolve the human-present wait from the caller's `timeoutMs` and the SURFACE the
 * call arrived on (engineering-lead's trust-tier rule, 2026-09-29):
 *
 *  • an explicit positive `timeoutMs` always arms a real deadline — an opt-in cap;
 *  • otherwise `stdio` (the local Claude Code process, a human at this display)
 *    waits with no deadline;
 *  • otherwise — no ToolContext, an unknown surface — the 300s cap STAYS.
 *
 * NaN / zero / negative are treated as ABSENT (the surface decides) rather than as
 * Playwright's "0 means forever": a caller that passes garbage asked for nothing.
 *
 * Pure, so the tier rule is testable without a surface or a browser.
 */
export function resolveHumanWait(explicit: number | undefined, trust: SurfaceTrust | undefined): WaitBudget {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0)
    return { deadline: 'capped', ms: explicit };
  return trust === 'stdio' ? { deadline: 'none' } : { deadline: 'capped', ms: CAPPED_HUMAN_WAIT_MS };
}

/** `Infinity` for an unbounded budget — so one `while (Date.now() < deadline)` shape covers both. */
const deadlineOf = (w: WaitBudget): number => (w.deadline === 'none' ? Infinity : Date.now() + w.ms);

/**
 * The human closed the window (or the browser went away) before the login finished.
 *
 * A NAMED error, not a timeout: nothing was saved, nothing is wrong with the site,
 * and the remedy is different — reopen and leave the window alone until the tool
 * reports the session saved. It is also what guarantees the unbounded wait can end:
 * every human-present path races this against completion.
 */
export class LoginCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoginCancelledError';
  }
}

/** The human-present wait reached its deadline. */
class HumanWaitTimeoutError extends Error {}

const CANCELLED_DRIVEN =
  'login cancelled: the window was closed before the login finished — nothing was saved. The capture ' +
  'waits as long as you need, so reopen it with session_login and leave the window open until the tool ' +
  'reports the session saved.';
const CANCELLED_ATTACH =
  'login cancelled: the Chrome window was closed before the login finished — nothing was saved. The ' +
  'capture waits as long as you need, so reopen it and leave the window open until the tool reports the ' +
  'session saved.';
const CANCELLED_CHALLENGE =
  'challenge cancelled: the Chrome window was closed before the wall was cleared — nothing was saved. ' +
  'Reopen it and stay on the page until the tool reports the session saved.';

/** The end signal a human-present wait races against completion. */
export interface CaptureCancel {
  /** Rejects with LoginCancelledError once the window is gone; otherwise never settles. */
  readonly promise: Promise<never>;
  /** Already fired — every unbounded poll loop checks this so none can spin on forever. */
  cancelled(): boolean;
}

/**
 * Grace between "a window closed" and giving up.
 *
 * Two jobs. It lets an in-flight completion win the race — the human who finishes
 * and immediately closes the window is the common case, and the save it
 * is still finishing has to land somewhere. And it lets an SSO POPUP appear: an
 * identity provider that opens a popup and closes the original tab would otherwise
 * read as "the window was closed" and cancel the very login this exists to fix.
 */
const WINDOW_CLOSE_GRACE_MS = 3000;

/**
 * "The window is gone", for the DRIVEN (chromium.launch) capture path.
 *
 * MEASURED 2026-09-29 on playwright 1.61.0-alpha, headed AND headless: closing the
 * last page does NOT disconnect the browser — `isConnected()` stays true and
 * `context.pages()` drops to 0. So `disconnected` alone can never end this wait;
 * the zero-pages arm is the load-bearing one, and both are wired.
 *
 * A closed PAGE is deliberately not a cancel by itself. An SSO provider that pops a
 * window and closes the original tab is a login in progress, not an abandoned one —
 * so after the grace we ask again whether ANY page is left. Fully injectable
 * (`probe` + `schedule`), so the decision is testable with no browser and no
 * wall-clock wait.
 */
export function makeWindowClosedWatch(
  probe: { pagesOpen: () => number; connected: () => boolean },
  deps: { schedule?: (fn: () => void, ms: number) => void; graceMs?: number; message?: string } = {},
): CaptureCancel & { pageClosed(): void; browserGone(): void } {
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      setTimeout(fn, ms).unref();
    });
  const graceMs = deps.graceMs ?? WINDOW_CLOSE_GRACE_MS;
  let fired = false;
  let reject!: (err: Error) => void;
  const promise = new Promise<never>((_, rj) => {
    reject = rj;
  });
  // One handler attached at birth so a cancel nobody raced (the capture already
  // finished) is never an unhandled rejection. Promise.race still sees it.
  promise.catch(() => {});
  const fire = () => {
    if (fired) return;
    fired = true;
    reject(new LoginCancelledError(deps.message ?? CANCELLED_DRIVEN));
  };
  return {
    promise,
    cancelled: () => fired,
    /** A page closed — cancel only once nothing is left to log in with. */
    pageClosed() {
      schedule(() => {
        if (!probe.connected() || probe.pagesOpen() === 0) fire();
      }, graceMs);
    },
    /** The browser itself is gone; nothing can complete after this. */
    browserGone() {
      schedule(fire, graceMs);
    },
  };
}

/** A LoginCancelledError anywhere in `err`, including inside Promise.any's AggregateError. */
function cancellation(err: unknown): LoginCancelledError | undefined {
  if (err instanceof LoginCancelledError) return err;
  if (err instanceof AggregateError)
    return (err.errors as unknown[]).map(cancellation).find((e): e is LoginCancelledError => !!e);
  return undefined;
}

/**
 * Cookies a bot wall issues to mark a browser as cleared. Presence of one is the
 * only positive proof a challenge capture actually got something; their expiry is
 * the real lifetime of the artifact.
 */
// The cookies that PROVE a wall was cleared. The wider set a headless write-back must
// never replace (every bot-manager cookie, these included) is extract.ts's
// isBotManagerCookie; the two answer different questions, so they stay two lists.
const CLEARANCE_COOKIES = /^(cf_clearance|__cf_bm|datadome|_abck|bm_sz|reese84|visid_incap_|incap_ses_)/i;

/**
 * Create and restrict the sessions directory before a capture writes into it.
 * Runs BEFORE the write, so a failure leaves nothing behind. On win32 the dir's
 * inheritable owner-only ACL also means the artifact is owner-only from its
 * first byte, not only after restrictCapturedArtifact runs. A mkdir failure
 * propagates untouched, exactly as before; only the win32 ACL failure is
 * reworded to say the capture was abandoned.
 */
function prepareSessionsDir(): void {
  try {
    ownerOnlyDir(sessionsDir());
  } catch (err) {
    if (!(err instanceof OwnerOnlyError)) throw err;
    throw new Error(`session not saved — ${err.message}. Nothing was written.`);
  }
}

/**
 * Restrict a just-captured artifact to the owning account, or DELETE it and fail
 * the capture. FAIL LOUD, the same ethos as the no-new-cookies check in sessionLogin:
 * never leave a bad artifact behind. A session file another account can read is
 * an impersonation credential handed to that account, and `ok:true` over it is
 * the silent failure this module refuses everywhere else. Returns the truthful
 * descriptor for the "saved session" log line.
 */
function restrictCapturedArtifact(out: string): string {
  try {
    return ownerOnlyFile(out);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    try {
      fs.rmSync(out, { force: true });
    } catch (rmErr) {
      throw new Error(
        `session not saved — the captured file could not be restricted to your account (${why}), and ` +
          `deleting it ALSO failed (${rmErr instanceof Error ? rmErr.message : String(rmErr)}). ` +
          `Delete ${out} by hand: it holds live session cookies.`,
      );
    }
    throw new Error(
      `session not saved — the captured file could not be restricted to your account (${why}), ` +
        'so it was deleted rather than left readable by others.',
    );
  }
}

/**
 * A new capture IS the human's capture, so the copy kept of the last one
 * (humanCapturePath) goes, and the next headless write-back keeps this one instead.
 */
function dropHumanCapture(out: string): void {
  try {
    fs.rmSync(humanCapturePath(out), { force: true });
  } catch {
    /* a stale copy is only a stale copy; the capture stands */
  }
}

/**
 * How long Chrome gets to put a page on screen. This bounds the BROWSER, never the
 * human: until a page exists there is no window for anyone to close, so the
 * close-to-cancel signal cannot fire and an unbounded wait would never end. Same
 * job as the startup bound on attach mode's DevTools port.
 */
const WINDOW_STARTUP_MS = 20_000;

async function windowStartup<T>(open: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      open(),
      new Promise<never>((_, rj) => {
        timer = setTimeout(
          () =>
            rj(
              new Error(
                `the login window did not open: Chrome started but showed no page within ` +
                  `${WINDOW_STARTUP_MS / 1000}s. Nothing was saved; retry the login.`,
              ),
            ),
          WINDOW_STARTUP_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for the human's "I'm signed in" button (login-done.ts), or the window to
 * go. A capped budget (a direct caller) still applies there.
 */
async function waitForButton(button: DoneButton, cancel: CaptureCancel, wait: WaitBudget): Promise<void> {
  const arms: Promise<void>[] = [button.pressed, cancel.promise];
  let timer: NodeJS.Timeout | undefined;
  if (wait.deadline !== 'none') {
    arms.push(
      new Promise<never>((_, rj) => {
        timer = setTimeout(
          () =>
            rj(
              new Error(
                `login not saved: "I'm signed in, save it" was not pressed within ${Math.round(wait.ms / 1000)}s ` +
                  'on this surface. Nothing was saved.',
              ),
            ),
          wait.ms,
        );
      }),
    );
  }
  try {
    await Promise.race(arms);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wire the driven browser's own events to makeWindowClosedWatch.
 *
 * Kept apart from the watch so the DECISION ("is anything left to log in with?")
 * stays pure and testable and only this thin adapter touches Playwright. Every
 * page is watched, not just the first — a popup that becomes the login is the
 * page whose closing matters, and `context.on('page')` is how it arrives.
 */
function watchDrivenWindow(
  browser: Browser,
  context: BrowserContext,
  first: PwPage,
  message: string,
): CaptureCancel {
  const watch = makeWindowClosedWatch(
    { pagesOpen: () => context.pages().filter((p) => !p.isClosed()).length, connected: () => browser.isConnected() },
    { message },
  );
  const onPage = (p: PwPage) => p.once('close', () => watch.pageClosed());
  onPage(first);
  context.on('page', onPage);
  context.once('close', () => watch.browserGone());
  browser.once('disconnected', () => watch.browserGone());
  return watch;
}

/**
 * There is no unattended login. credKeys/envFile auto-login (a stored password
 * typed into the form by a headless browser) was retired on 2026-11-28: every
 * login is the human's, in a window. Exported, so the engine refuses a
 * non-headed call itself, before any browser starts, whatever front door is used.
 */
export const NOT_HEADED =
  'session_login needs headed:true: a separate window opens, the human signs in there and presses ' +
  '"I\'m signed in, save it". Use attach:true instead for a Cloudflare/Turnstile-gated site. There is ' +
  'no unattended login.';

export async function sessionLogin(opts: LoginOptions): Promise<LoginResult> {
  if (!opts.headed) throw new Error(NOT_HEADED);
  const mode = 'headed' as const;
  const out = sessionWritePath(opts.name);
  let browser: Browser | undefined;
  let button: DoneButton | undefined;
  let tracker: BrowserHandle | undefined;
  try {
    browser = await chromium.launch({ headless: false, ...STEALTH_LAUNCH });
    // Registered so it is visible and dies with the server; NEVER idle-closed: a
    // human is logging in, with no time limit (src/lifetime.ts).
    const b = browser;
    tracker = trackBrowser({ kind: 'capture', session: opts.name, close: () => b.close() });
    // Disguise the capture context (own cookie jar — never the web_fetch profile)
    // so bot-protected login pages don't flag the headless browser and fail the
    // capture. Identity stays isolated; only the anti-detection technique is shared.
    // Bounded: until a page exists there is no window to close, so a Chrome that
    // starts and never shows one would otherwise wait forever (2026-10-30, LinkedIn).
    const { context, page } = await windowStartup(async () => {
      const context = await browser!.newContext({ ...stealthContextOptions, ignoreHTTPSErrors: true });
      await context.addInitScript(STEALTH_INIT);
      return { context, page: await context.newPage() };
    });
    await page.goto(opts.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });

    // Let the redirect chain to the identity provider settle first.
    await page.waitForLoadState('networkidle').catch(() => {});

    // Baseline for the auth-delta check below, taken AFTER landing on the login
    // page so cookies the site drops on arrival are already accounted for.
    const before = (await context.storageState()) as StorageState;

    // The human logs in in the SEPARATE automation window this launched (not
    // their everyday browser), and says when it is done with the button tab.
    // Nothing here guesses: see login-done.ts for why. NO deadline on the stdio
    // surface — a person typing a password, waiting for an SMS code and clicking
    // through two SSO hops takes however long it takes. The wait ends when they
    // press the button or when the window is gone (cancel).
    //
    // An absent `wait` is a DIRECT caller, not a surface: capped, never unbounded.
    const wait = opts.wait ?? resolveHumanWait(opts.timeoutMs, undefined);
    button = await startDoneButton(opts.name, async () =>
      context.pages().filter((p) => !p.isClosed()).map((p) => p.url()),
    );
    const tab = await windowStartup(() => context.newPage());
    await tab.goto(button.url, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.bringToFront();
    log(
      `headed login for "${opts.name}" — a SEPARATE automation window opened; log in there, then press ` +
        `"I'm signed in, save it" on its second tab` +
        (wait.deadline === 'none' ? ' (no time limit; closing the window cancels)' : ''),
    );
    const cancel = watchDrivenWindow(browser, context, page, CANCELLED_DRIVEN);
    await waitForButton(button, cancel, wait);

    // The human can press the button while still mid-login (see newCookies).
    // Writing an anonymous storageState and reporting ok:true is the
    // worst outcome: every later web_fetch({session}) silently reads as a logged-out
    // visitor. Require evidence — no new cookies means no login happened.
    const after = (await context.storageState()) as StorageState;
    const gained = newCookies(before, after);
    if (!gained.length) {
      // The final URL is reported, not interpolated: after redirects it is the
      // page's choice, so it travels as the captured half (see CapturedTextError).
      throw new CapturedTextError(
        `no session was captured — the browser gained no new cookies, so the login did not complete. ` +
          `Nothing was saved. The final URL is quarantined below. ` +
          `"I'm signed in, save it" was pressed before the login finished; retry and press it once ` +
          `the site's own pages are on screen.`,
        `final URL: ${page.url()}`,
        page.url(),
      );
    }

    prepareSessionsDir();
    await context.storageState({ path: out });
    const restriction = restrictCapturedArtifact(out); // secret: never readable by another account
    dropHumanCapture(out);

    const hosts = [...new Set(gained.map((c) => (c.domain ?? '').replace(/^\./, '')))].filter(Boolean);
    log(`saved session "${opts.name}" → ${out} (${restriction}; ${gained.length} new cookies on ${hosts.join(', ')})`);
    button?.finish(true);
    return {
      name: opts.name,
      path: out,
      capturedAt: new Date().toISOString(),
      mode,
      ok: true,
      cookiesGained: gained.length,
      authHosts: hosts,
    };
  } catch (err) {
    // A CapturedTextError kept its two halves apart on the way here; every other
    // failure on this path is server-authored (a cancel, a filesystem error) and
    // carries no captured half at all.
    // sessionAttach has no equivalent branch on purpose: none of its throws read
    // anything from a page — they name a local profile dir or the caller's own
    // loginUrl.
    const captured = err instanceof CapturedTextError ? err : undefined;
    return {
      name: opts.name,
      path: out,
      capturedAt: new Date().toISOString(),
      mode,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof LoginCancelledError ? { cancelled: true as const } : {}),
      ...(captured ? { capturedDetail: captured.captured, capturedSource: captured.source } : {}),
    };
  } finally {
    button?.close(); // answers an unanswered press "not saved"
    await browser?.close().catch(() => {});
    tracker?.done();
  }
}

// ── session_login (attach mode) ─────────────────────────────────────────────────
// For sites behind a Cloudflare/Turnstile "Just a moment…" managed challenge that
// rejects CDP-driven browsers (the challenge loops: 403 → challenge → 403). We do
// NOT try to out-stealth it — that is an arms race. Instead we spawn a PLAIN real
// Chrome (a normal child process, not chromium.launch — so it carries none of
// Playwright's automation instrumentation while the human solves the challenge),
// let the person clear the challenge + log in, then connectOverCDP and read the
// authenticated storageState back out. A dedicated profile (e2e-proof-mcp's own, kept per
// session name for a login; throwaway for a challenge) keeps the user's real Chrome untouched.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET a JSON document from the local DevTools HTTP endpoint. */
function devtoolsJson(port: number, route: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: route, timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('devtools endpoint timeout')));
  });
}

/**
 * A free local TCP port for Chrome's DevTools endpoint.
 *
 * NEVER `--remote-debugging-port=0`. Chrome sets navigator.webdriver=true in every
 * page when the debugging port is 0 (MDN, Navigator.webdriver). MEASURED 2026-09-14
 * on Chrome 153: port 0 → `webdriver=true`, a fixed port → `webdriver=false`. With
 * port 0 the "plain" attach window told chatgpt.com and auth.openai.com it was
 * automated, and sign-in failed with "Route Error (400 Invalid content type:
 * text/html)" — HTML (a challenge) where the login step expected JSON. A fixed port
 * also means Chrome writes no DevToolsActivePort file, so readiness is polled on the
 * endpoint itself (waitForDevtools).
 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('attach: could not reserve a local port'))));
    });
  });
}

/** Chrome launch arguments for an attach capture. Exported so the port rule is testable. */
export function attachChromeArgs(profileDir: string, port: number, url: string, ...also: string[]): string[] {
  if (!(Number.isInteger(port) && port > 0))
    throw new Error(`attach: refusing debugging port ${port} — port 0 marks every page navigator.webdriver=true`);
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    // No policy-forced extension installs, so no onboarding tabs beside the login (stealth.ts).
    NO_FORCED_EXTENSIONS_ARG,
    '--new-window',
    url,
    ...also,
  ];
}

/** Wait until Chrome's DevTools HTTP endpoint answers on `port`. */
async function waitForDevtools(port: number, timeout: number): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      await devtoolsJson(port, '/json/version');
      return;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  throw new Error('Chrome did not open a debugging port (is Google Chrome installed? set E2E_PROOF_MCP_CHROME_PATH)');
}

/** True once the human has moved off the login page (host changed, or path left it). */
export function leftLoginPage(currentUrl: string, loginUrl: string): boolean {
  try {
    const cur = new URL(currentUrl);
    const lg = new URL(loginUrl);
    if (cur.host !== lg.host) return true;
    return !samePath(currentUrl, loginUrl);
  } catch {
    return false;
  }
}

// Markers that say a bot wall is still in front of the human. Titles cover the
// interstitials; the URL patterns cover walls that park the browser on a dedicated
// challenge path. DevTools /json/list exposes only type/url/title, so these two are
// the entire signal available WITHOUT attaching over CDP — and we deliberately do
// not attach mid-solve, because driving the page is what makes the wall loop.
//
// `^error page$` is eBay's Akamai wall (2026-11-23): a 403 served in place on the
// search URL, titled exactly "Error Page", whose body reads "SORRY - Something went
// wrong on our end". Neither the 403 nor the body reaches /json/list, so the title is
// the one passive tell, and without it a solve window counted that page as cleared
// and saved the flagged jar. Anchored: a real page that merely mentions an error
// page in its title is not a wall.
//
// `pardon our interruption` is Imperva's block page (gs1uk.org, 2026-11-25). Its
// URL is the page asked for, so WALL_PATH never sees it, and without the title a
// window opened for web_fetch would count it cleared on its first poll and save
// the jar Imperva had just flagged.
const WALL_TITLE =
  /just a moment|attention required|checking your browser|verifying you are human|one moment,? please|please wait|access denied|are you a robot|security check|pardon our interruption|^\s*error page\s*$/i;
const WALL_PATH = /\/(sorry|cdn-cgi\/challenge|challenge-platform|captcha|_incapsula_)/i;

/**
 * THE single authority on "is a bot wall still in front of the human". Both capture
 * modes compose this one predicate rather than carrying their own idea of a wall:
 *
 *   login mode     → navigated away  AND NOT wallUp()
 *   challenge mode → still on target AND NOT wallUp()
 *
 * The modes genuinely differ in the FIRST half — a login navigates, a CAPTCHA solve
 * does not — and share the second half completely. Keeping the shared half in one
 * place is what stops the two from drifting as new wall vendors get added.
 *
 * NEVER inline a challenge-title/path check anywhere else in this file. A second
 * definition is the whole failure mode this exists to prevent, and
 * scripts/test-session.mjs fails the build if one appears.
 */
export function wallUp(currentUrl: string, title: string): boolean {
  // A challenge page on its own path, in any language (extract.ts wallLanding): eBay's
  // /splashui/challenge passed WALL_PATH, so a window parked there read as cleared.
  if (WALL_TITLE.test(title) || wallLanding(currentUrl)) return true;
  try {
    return WALL_PATH.test(new URL(currentUrl).pathname);
  } catch {
    return false; // an unparseable url is not evidence of a wall
  }
}

/**
 * True once the bot wall on `targetUrl` appears cleared — the SAME-url counterpart
 * to leftLoginPage(). A CAPTCHA solve ends where it started, so "moved off the page"
 * proves nothing here; what we look for is wallUp() going false while still on the
 * target host.
 *
 * Deliberately conservative: an empty title is the challenge shell mid-load, and a
 * foreign host is some other tab the human opened — neither is evidence of success.
 * A false negative costs a longer wait; a false positive saves a worthless artifact.
 *
 * "The target host" includes its parent and child hosts on the same site, because a
 * cleared wall often lands one redirect away: atergolupi.com, 2026-11-08, sends the
 * apex to www, and an exact-host test could never see that page clear. A sibling
 * (mail. beside docs.) is still another tab.
 */
export function challengeCleared(currentUrl: string, targetUrl: string, title: string): boolean {
  let cur: URL;
  let tgt: URL;
  try {
    cur = new URL(currentUrl);
    tgt = new URL(targetUrl);
  } catch {
    return false;
  }
  // another tab says nothing about our wall
  if (cur.port !== tgt.port || !sameSiteLine(cur.hostname, tgt.hostname)) return false;
  if (!title.trim()) return false; // the challenge shell before the real document
  return !wallUp(currentUrl, title);
}

/** How a real Chrome window's refusal is classed: a 429 passes with time, a 403 does not. */
export type RealBrowserRefusal = 'blocked' | 'rate-limited';

/**
 * The second half of the challenge test, read once challengeCleared() has passed on
 * title and path: what the page in the real Chrome actually is, judged by the SAME
 * classifier web_fetch uses (classifyHealth), so one wall vocabulary decides both
 * sides. A window used to save on title alone, and Reddit's 403 block page, whose
 * title is in no wall list, counted as solved: the jar it saved held no clearance and
 * every retry was "solved, then refused" (DIAGNOSIS 2026-12-03 §3 cause 1).
 *
 *  - 'cleared'  — not a wall by status or content: save it.
 *  - 'wall'     — wall prose or vendor challenge markup is on the page (a DataDome
 *                 CAPTCHA is served as a 403): the human may still solve it, so keep waiting.
 *  - 'blocked' / 'rate-limited' — refused by status alone, 403 / 429, with nothing on
 *                 the page to solve: the real Chrome is turned away too, and no
 *                 window can clear that.
 */
export function challengeVerdict(status: number, html: string, text: string, url?: string): 'cleared' | 'wall' | RealBrowserRefusal {
  if (classifyHealth(html, status, text, url) !== 'blocked') return 'cleared';
  if (classifyHealth(html, 200, text, url) === 'blocked') return 'wall';
  return status === 429 ? 'rate-limited' : 'blocked';
}

/**
 * Titles a flat refusal shares with an old-style challenge. wallUp() counts both as a
 * wall, so a window on a page with nothing to solve used to sit there until its deadline
 * (discovery-pp.ucl.ac.uk, 2026-12-23: Cloudflare's block page). These are read out once
 * to tell the two apart; a "Just a moment..." page never is, since attaching to a live
 * challenge makes it loop.
 */
const REFUSAL_TITLE = /^\s*(attention required|access denied)/i;
const REFUSAL_MARKUP = /cf-error-details|errors\.edgesuite\.net/i;
const SOLVABLE_MARKUP = /_cf_chl_opt|cf-chl-|challenge-form|cf-turnstile|challenges\.cloudflare\.com|captcha/i;

/**
 * A vendor's own refusal page, with no challenge on it for anyone to solve. Anything
 * unsure is false: keep waiting. Cloudflare's block page carries the comment
 * `<!-- /.captcha-container -->` with no captcha on it (hls-dhs-dss.ch and
 * discovery-pp.ucl.ac.uk, 2026-12-23), so that layout name says nothing.
 */
export function flatRefusal(status: unknown, html: string | undefined): boolean {
  return status === 403 && html !== undefined && REFUSAL_MARKUP.test(html) && !SOLVABLE_MARKUP.test(html.replace(/captcha-container/gi, ''));
}

/** Whether a page of the walled site itself carries a refusal's title. */
function refusalTitled(currentUrl: string, targetUrl: string, title: string): boolean {
  if (!REFUSAL_TITLE.test(title) || !URL.canParse(currentUrl) || !URL.canParse(targetUrl)) return false;
  return sameSiteLine(new URL(currentUrl).hostname, new URL(targetUrl).hostname);
}

/**
 * Whether a page sits on a sister host of the walled one (media-api. beside media.),
 * with no wall on it. Not cleared by itself, since it may be another tab or a detour:
 * waitChallengeCleared takes it only when it is an open file, which no challenge is.
 */
export function onSisterHost(currentUrl: string, targetUrl: string, title: string): boolean {
  if (!URL.canParse(currentUrl) || !URL.canParse(targetUrl) || !title.trim() || wallUp(currentUrl, title)) return false;
  const cur = new URL(currentUrl);
  const tgt = new URL(targetUrl);
  const site = siteDomain(targetUrl);
  return cur.port === tgt.port && !sameSiteLine(cur.hostname, tgt.hostname) && site !== '' && siteDomain(currentUrl) === site;
}

/** Server-authored only: nothing from the page or its URL. */
const REFUSED_IN_REAL_BROWSER: Record<RealBrowserRefusal, string> = {
  blocked:
    'challenge: the page loaded in the real Chrome window and the site refused that browser too (HTTP 403 ' +
    'with no challenge on the page to solve), so there is no wall a human can clear here. Nothing was saved.',
  'rate-limited':
    'challenge: the site answered HTTP 429 (too many requests) to the real Chrome window too: a rate limit, ' +
    'not a wall a human can clear. Nothing was saved; retry later.',
};

class RefusedInRealBrowserError extends Error {
  constructor(readonly kind: RealBrowserRefusal) {
    super(REFUSED_IN_REAL_BROWSER[kind]);
    this.name = 'RefusedInRealBrowserError';
  }
}

/** One host is the other, or a subdomain of it, on the same registrable domain (www ↔ apex). */
export function sameSiteLine(a: string, b: string): boolean {
  if (a === b) return true;
  if (siteDomain(`http://${a}`) !== siteDomain(`http://${b}`)) return false;
  return a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Is a DevTools read failure evidence the endpoint is GONE, or just a miss?
 *
 * Both poll loops used to swallow every failure as "endpoint hiccup — keep
 * waiting". With a deadline that merely wasted time; with NO deadline it is the
 * forever-hang, so the two cases have to be told apart. A connection-level refusal
 * means nothing is listening on that port any more — Chrome exited. A read that
 * timed out, or answered with something unparseable, is a busy browser mid-navigation
 * and says nothing about whether it is alive.
 *
 * Pure, so the classification is testable with a synthetic error.
 */
export function devtoolsUnreachable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code))
    return true;
  return /socket hang up/i.test(err instanceof Error ? err.message : '');
}

/** Consecutive unreachable reads before the endpoint counts as gone on its own evidence. */
const DEVTOOLS_GONE_STRIKES = 3;
/** Consecutive polls with NO page target at all before a windowless Chrome counts as gone. */
const NO_TARGET_STRIKES = 10;

/**
 * "Has the attached Chrome gone away?", accumulated across polls.
 *
 * Strikes rather than a single failure, because one refused read during Chrome's own
 * teardown of a tab is not proof; a run of them is. A spawned Chrome that has ALSO
 * exited collapses that to one strike — but the endpoint stays the authority, which
 * is what keeps a wrapper script that execs and exits (or hands off to a running
 * Chrome) from reading as a cancelled login.
 *
 * `noTargets` covers the other shape of gone: the endpoint still answers while the
 * human has closed every window. There is nothing left to log in with, and no
 * completion can ever arrive.
 */
export function makeEndpointWatch(strikes = DEVTOOLS_GONE_STRIKES, targetStrikes = NO_TARGET_STRIKES) {
  let unreachable = 0;
  let empty = 0;
  return {
    /** A read succeeded — reset the unreachable run. */
    alive(): void {
      unreachable = 0;
    },
    /** A read failed. True once the endpoint is gone for good. */
    failed(err: unknown, chromeExited: boolean): boolean {
      if (!devtoolsUnreachable(err)) {
        unreachable = 0;
        return false;
      }
      unreachable += 1;
      return chromeExited || unreachable >= strikes;
    },
    /** How many page targets this poll saw. True once a windowless Chrome counts as gone. */
    targets(count: number): boolean {
      empty = count > 0 ? 0 : empty + 1;
      return empty >= targetStrikes;
    },
  };
}

/** What ends an attach wait: the budget, and whether the Chrome we spawned has exited. */
interface AttachWait {
  wait: WaitBudget;
  /** The spawned child exited — a hint that makes one unreachable read conclusive. */
  chromeExited: () => boolean;
}

/**
 * Poll the DevTools endpoint until `isDone` holds for one of the open page targets,
 * stable for 2s (a challenge clear flickers through intermediate states before the
 * real document settles). Passive by construction: HTTP reads of /json/list only,
 * never a CDP attach, so nothing drives the page while the human works.
 *
 * Shared by BOTH attach callers (login and challenge), so the gone-detection above
 * lands once for both.
 */
async function pollAttached(
  port: number,
  isDone: (page: { url: string; title: string }) => boolean,
  w: AttachWait,
  timeoutMessage: string,
  cancelMessage: string,
): Promise<void> {
  const deadline = deadlineOf(w.wait);
  const endpoint = makeEndpointWatch();
  let stableSince = 0;
  while (Date.now() < deadline) {
    let pages: Array<{ type?: string; url?: string; title?: string }> = [];
    try {
      pages = (await devtoolsJson(port, '/json/list')) as typeof pages;
      endpoint.alive();
    } catch (err) {
      // A hiccup keeps waiting, exactly as before; an endpoint that is GONE ends it.
      if (endpoint.failed(err, w.chromeExited())) throw new LoginCancelledError(cancelMessage);
    }
    const targets = pages.filter((p) => p.type === 'page');
    if (endpoint.targets(targets.length)) throw new LoginCancelledError(cancelMessage);
    const done = targets.some(
      (p) => typeof p.url === 'string' && isDone({ url: p.url, title: p.title ?? '' }),
    );
    if (done) {
      if (!stableSince) stableSince = Date.now();
      else if (Date.now() - stableSince >= 2000) return;
    } else {
      stableSince = 0;
    }
    await sleep(1000);
  }
  throw new HumanWaitTimeoutError(timeoutMessage);
}

/** Wait for the human to clear the wall only — no login expected, same url throughout. */
const pollAttachedChallenge = (
  port: number,
  url: string,
  w: AttachWait,
  // A page already read out and found still walled: passed over until it changes.
  seen: (p: { url: string; title: string }) => boolean = () => false,
): Promise<void> =>
  pollAttached(
    port,
    (p) => (challengeCleared(p.url, url, p.title) || refusalTitled(p.url, url, p.title) || onSisterHost(p.url, url, p.title)) && !seen(p),
    w,
    'attach: the challenge was not cleared before the timeout — solve the CAPTCHA in the Chrome window ' +
      'that opened and stay on the page; it captures automatically once the real content loads',
    CANCELLED_CHALLENGE,
  );

const TEMP_PROFILE_MARK = 'pwmcp-attach-';
const mkTempProfile = () => fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PROFILE_MARK));

interface AttachProfile {
  dir: string; // the user-data-dir Chrome actually drives
  dedicated?: boolean; // e2e-proof-mcp's own per-name login profile: kept, its Chrome reaped, closed gracefully
  identity?: boolean; // that per-name profile is a host's wall identity (O4), which a headless rung reads too
  cleanup: boolean; // rm `dir` afterwards (fresh temp + profile copies; NEVER a real profile)
  scope: boolean; // domain-scope the export (a real cookie jar is involved)
  guardDir?: string; // a running Chrome on this dir blocks the capture (SingletonLock) — driven in place only
  copyFrom?: string; // copy trust-bearing essentials from here into `dir` before launch
  profileDirectory?: string; // the one profile inside copyFrom to copy, and to launch with --profile-directory
}

/** The profile directory 'system' copies when none is named — Chrome's first profile on every OS. */
export const DEFAULT_PROFILE_DIRECTORY = 'Default';

/**
 * Gate a caller-supplied Chrome profile directory name before it touches a path.
 * It must be ONE plain path segment ("Default", "Profile 2", a custom name) that is
 * a real directory directly under `userDataDir`. Chrome names them the same way on
 * Linux, macOS and Windows; only the user-data-dir differs (defaultChromeUserDataDir).
 * Separators of EVERY platform are refused on every platform, so a name that is
 * harmless here cannot become a traversal on Windows. A symlink is refused too:
 * the copy must come from the profile Chrome itself keeps, not wherever a link
 * points. The error never lists the profiles that do exist — the names are the
 * user's, not the caller's.
 * Returns the absolute profile path.
 */
export function validateProfileDirectory(userDataDir: string, name: unknown): string {
  const bad = (why: string) =>
    new Error(`profileDirectory ${JSON.stringify(String(name)).slice(0, 80)} refused: ${why}`);
  if (typeof name !== 'string' || !name.trim()) throw bad('it must be a non-empty profile folder name such as "Default" or "Profile 1"');
  if (name.length > 128) throw bad('too long for a profile folder name');
  if (name === '.' || name === '..' || /[/\\:\0]/.test(name) || path.isAbsolute(name) || path.win32.isAbsolute(name))
    throw bad('it must be a single folder name (no "..", slashes, drive letters or absolute paths)');
  const root = path.resolve(userDataDir);
  const full = path.resolve(root, name);
  if (path.dirname(full) !== root || path.basename(full) !== name)
    throw bad('it must name a folder directly inside the Chrome user-data-dir');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
  } catch {
    throw bad(`no such profile folder in the Chrome user-data-dir (${root}); see chrome://version "Profile Path" for the right name`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw bad('it is not a plain profile folder');
  return full;
}

/**
 * profile:'system' copies the user's REAL Chrome cookies into a capture, for any
 * site. That is only acceptable where a person is at this display and the caller is
 * the local Claude Code process: the stdio surface. When the surface is unknown
 * (missing or unrecognised trust), it is refused — the same
 * fail-closed rule as resolveHumanWait. Checked before any profile name is looked up,
 * so a refused caller learns nothing about which profiles exist or where.
 * Returns the refusal message, or undefined when allowed.
 */
export function systemProfileRefusal(
  profile: unknown,
  profileDirectory: unknown,
  trust: SurfaceTrust | undefined,
): string | undefined {
  // Only e2e-proof-mcp's own profiles are safe without a stdio ToolContext. 'system'
  // and an explicit <path> both reach a real browser profile's cookies, so both need stdio.
  const ownProfile = profile === undefined || profile === 'temp' || profile === 'dedicated';
  if (ownProfile && profileDirectory == null) return undefined;
  if (trust === 'stdio') return undefined;
  return (
    'profile:"system", an explicit profile path, and profileDirectory reach a real browser profile\'s ' +
    'cookies, so they are accepted only on the local stdio surface. Use profile:"temp" ' +
    'or "dedicated" instead.'
  );
}

/**
 * Resolve which Chrome profile the attach capture drives.
 *  - 'dedicated' (a login's default) → e2e-proof-mcp's own persistent profile for
 *               this session name (dedicatedProfileDir), driven in place and kept.
 *  - 'temp'   → fresh throwaway (a challenge's default).
 *  - 'system' → Chrome 136+ DISABLES --remote-debugging-port on the DEFAULT
 *               user-data-dir (an anti-cookie-theft security fix), so we cannot
 *               drive it in place. Instead copy ONE of its profiles' trust-bearing
 *               essentials (Local State + that profile's cookies and prefs) into a
 *               fresh NON-default dir and drive that, launched with
 *               --profile-directory so Chrome opens the copied profile rather than
 *               whatever Local State last used. The copy carries whatever the real
 *               browser earned with the site (a login, a bot-wall clearance), the
 *               debug port is allowed, and the export is domain-scoped. The real dir
 *               is only READ, so a running Chrome there is no obstacle (copyProfileEssentials
 *               checks the copy is consistent instead).
 *  - <path>   → an explicit non-default user-data-dir, driven in place — so a
 *               running Chrome on it still blocks the capture.
 * Validation runs BEFORE the temp dir exists, so a refused name leaks nothing.
 */
function resolveAttachProfile(
  profile: LoginOptions['profile'],
  profileDirectory: string | undefined,
  trust: SurfaceTrust | undefined,
  login?: { name: string },
  identity?: string,
): AttachProfile {
  // The engine's own gate: whatever front door this came through, 'system' needs stdio.
  const offSurface = systemProfileRefusal(profile, profileDirectory, trust);
  if (offSurface) throw new Error(`attach: ${offSurface}`);
  if (profileDirectory !== undefined && profile !== 'system')
    throw new Error('profileDirectory only applies with profile:"system" (it picks which real Chrome profile to copy)');
  // A login with no profile named gets its own persistent profile; a challenge stays throwaway.
  if (profile === 'dedicated' || (!profile && login)) {
    if (!login) throw new Error('profile:"dedicated" is for a login (session_login); a challenge uses "temp"');
    return { dir: dedicatedProfileDir(login.name), cleanup: false, scope: false, dedicated: true };
  }
  // A challenge on a host with its own identity (O4) solves in that host's profile,
  // kept: what the human earns there (cookies, storage, the device it is bound to) is
  // what the solve-profile rung reads with. Scoped like any challenge save.
  if (!profile && identity) {
    if (!identity.startsWith('wall-')) throw new Error('attach: an identity profile is only ever a wall-<host> one');
    return { dir: dedicatedProfileDir(identity), cleanup: false, scope: true, dedicated: true, identity: true };
  }
  if (!profile || profile === 'temp') return { dir: mkTempProfile(), cleanup: true, scope: false };
  if (profile === 'system') {
    const src = defaultChromeUserDataDir();
    const name = profileDirectory ?? DEFAULT_PROFILE_DIRECTORY;
    validateProfileDirectory(src, name);
    return { dir: mkTempProfile(), cleanup: true, scope: true, copyFrom: src, profileDirectory: name };
  }
  return { dir: profile, cleanup: false, scope: true, guardDir: profile };
}

/**
 * Where e2e-proof-mcp keeps its OWN login profiles, one user-data-dir per session
 * name. Never the user's Chrome: these are created here and only ever driven by
 * attach captures. E2E_PROOF_MCP_LOGIN_PROFILES overrides it (the tests use it).
 */
export function loginProfilesDir(): string {
  return env('LOGIN_PROFILES') ?? statePath(cacheBase(), 'login-profiles');
}

/**
 * Both roots a dedicated login profile can live under, new first: the override
 * alone, else e2e-proof-mcp's and playwright-mcp's. A profile made before the
 * rename keeps the trust it earned (dedicatedProfileDir uses it in place).
 */
function loginProfileRoots(): string[] {
  const override = env('LOGIN_PROFILES');
  return override !== undefined ? [override] : stateRoots(cacheBase(), 'login-profiles');
}

/**
 * The dedicated login profile for one session name, created owner-only on first use.
 *
 * WHY it persists. MEASURED 2026-11-22 on eBay (Akamai Bot Manager + hCaptcha), with
 * plain google-chrome-stable, NO debugging port and NO save tab: a cold profile got
 * 403 on the very first GET of the sign-in page, before any script ran, and the same
 * profile relaunched was sent to /splashui/captcha. Neither the port nor the save tab
 * was needed to be refused; what the user's everyday Chrome had and the capture did
 * not was earned trust with the site. A throwaway profile throws that trust away at
 * the end of every capture, so every login started cold and met the wall again. A
 * per-name profile keeps it: a captcha solved once, and the device cookies a sign-in
 * issues, are still there for the next login. Per NAME, not shared, so one site's
 * login never rides along in another's capture and the export needs no domain scope
 * (which would drop an identity provider's cookies on an SSO login).
 */
export function dedicatedProfileDir(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe || /^\.+$/.test(safe)) throw new Error(`attach: session name ${JSON.stringify(name)} cannot name a login profile`);
  // The name's profile where it already is (playwright-mcp's, used in place), else a new one.
  const dir = env('LOGIN_PROFILES') !== undefined ? path.join(loginProfilesDir(), safe) : findState(cacheBase(), 'login-profiles', safe);
  const root = path.dirname(dir);
  // Owner-only, re-asserted every time: the profile holds a logged-in cookie jar.
  for (const d of [root, dir]) {
    ownerOnlyDir(d);
    if (process.platform !== 'win32') fs.chmodSync(d, 0o700);
  }
  return dir;
}

/**
 * A host's wall identity profile (O4) where dedicatedProfileDir would put it, or
 * undefined when it does not exist yet. Creates nothing: the solve-profile rung only
 * reads a profile a human solve already made.
 */
export function wallProfileDir(name: string): string | undefined {
  if (!name.startsWith('wall-')) return undefined;
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const dir = env('LOGIN_PROFILES') !== undefined ? path.join(loginProfilesDir(), safe) : findState(cacheBase(), 'login-profiles', safe);
  return fs.existsSync(dir) ? dir : undefined;
}

/**
 * The pid of a Chrome that is RUNNING on `dir`, else null. Chrome's SingletonLock is a
 * symlink to "<host>-<pid>"; after a crash or a kill it stays behind, pointing at a dead
 * pid, and a lock-file test alone would then refuse the dedicated profile for good.
 * Anything unreadable counts as running, the safe side of two Chromes on one profile.
 */
export function liveChromeOn(dir: string): number | null {
  let target: string;
  try {
    target = fs.readlinkSync(path.join(dir, 'SingletonLock'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; // no lock: nothing running
    return profileInUse(dir) ? -1 : null; // not a symlink (win32 lockfile): fall back to presence
  }
  const pid = Number(/-(\d+)$/.exec(target)?.[1]);
  if (!Number.isInteger(pid) || pid <= 0) return -1;
  return processAlive(pid) ? pid : null;
}

/** SQLite files Chrome may be writing while it runs: each is copied with its sidecars, then verified. */
const SQLITE_ESSENTIALS = ['Cookies', 'Network/Cookies'];
const SQLITE_SIDECARS = ['-journal', '-wal'];
/** Plain files Chrome replaces atomically (write-then-rename), so a single copy is never torn. */
const PLAIN_ESSENTIALS = ['Preferences', 'Secure Preferences'];
const COPY_ATTEMPTS = 5;

type MiniSqlite = { DatabaseSync: new (p: string) => { prepare(q: string): { all(): unknown[] }; close(): void } };
let sqliteMod: MiniSqlite | null | undefined;
/** node:sqlite when this Node has it unflagged (22.13+), else null. Loaded lazily, once. */
async function loadSqlite(): Promise<MiniSqlite | null> {
  if (sqliteMod === undefined) {
    try {
      const spec = 'node:sqlite'; // a variable: @types/node here predates the module
      sqliteMod = (await import(spec)) as MiniSqlite;
    } catch {
      sqliteMod = null;
    }
  }
  return sqliteMod;
}

/** Size + mtime of a file and its sidecars: the "did Chrome write while we copied" fingerprint. */
function sqliteStamp(file: string): string {
  return ['', ...SQLITE_SIDECARS]
    .map((sfx) => {
      try {
        const st = fs.statSync(file + sfx);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

/**
 * Is the copied database whole? With node:sqlite, open it (which rolls back a
 * copied hot journal, on the COPY) and run quick_check. Without it, fall back to
 * the SQLite header, and rely on the unchanged size/mtime stamp alone.
 */
export async function sqliteCopyIntact(file: string): Promise<boolean> {
  const sqlite = await loadSqlite();
  if (!sqlite) {
    try {
      const fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      fs.closeSync(fd);
      return head.toString('latin1') === 'SQLite format 3\0';
    } catch {
      return false;
    }
  }
  try {
    const db = new sqlite.DatabaseSync(file);
    try {
      const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>;
      return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Copy one live SQLite database (plus its journal/WAL) so the copy is consistent
 * even while Chrome keeps writing the original. A plain read is never blocked by
 * Chrome's SQLite locks; what can go wrong is a TORN copy, taken mid-write. So:
 * stamp, copy, stamp again, verify — and retry when anything moved. After
 * COPY_ATTEMPTS it fails loudly rather than launch on a damaged cookie jar.
 */
async function copySqliteConsistent(src: string, dst: string, label: string): Promise<void> {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  for (let attempt = 1; attempt <= COPY_ATTEMPTS; attempt++) {
    const before = sqliteStamp(src);
    for (const sfx of SQLITE_SIDECARS) fs.rmSync(dst + sfx, { force: true });
    fs.copyFileSync(src, dst);
    for (const sfx of SQLITE_SIDECARS) if (fs.existsSync(src + sfx)) fs.copyFileSync(src + sfx, dst + sfx);
    if (sqliteStamp(src) === before && (await sqliteCopyIntact(dst))) return;
    await sleep(150 * attempt);
  }
  throw new Error(
    `attach: could not take a consistent copy of Chrome's ${label} after ${COPY_ATTEMPTS} tries — the running ` +
      'Chrome kept writing it. Nothing was launched; retry in a moment.',
  );
}

/**
 * Copy just the trust-bearing files of ONE profile (cookies + prefs) plus the
 * user-data-dir's Local State, which holds the cookie key (wrapped by the OS
 * keyring on Windows; on Linux/macOS the key lives in the keyring itself, shared
 * by every user-data-dir), so the copied cookies still decrypt. The profile keeps
 * its own folder name in the copy. Small and fast — never the multi-GB caches.
 * Safe while Chrome runs on `src`: the databases are verified (copySqliteConsistent).
 */
export async function copyProfileEssentials(src: string, dst: string, profileDirectory = DEFAULT_PROFILE_DIRECTORY): Promise<void> {
  validateProfileDirectory(src, profileDirectory); // the engine re-checks: never trust the caller did
  const ls = path.join(src, 'Local State');
  if (fs.existsSync(ls)) {
    try {
      fs.copyFileSync(ls, path.join(dst, 'Local State'));
    } catch {
      /* skip a file we can't read */
    }
  }
  for (const rel of PLAIN_ESSENTIALS) {
    const s = path.join(src, profileDirectory, rel);
    if (!fs.existsSync(s)) continue;
    const d = path.join(dst, profileDirectory, rel);
    try {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
    } catch {
      /* skip a file we can't read */
    }
  }
  // The cookie jar is the whole point, so a failure here is NOT skipped silently.
  for (const rel of SQLITE_ESSENTIALS) {
    const s = path.join(src, profileDirectory, rel);
    if (fs.existsSync(s)) await copySqliteConsistent(s, path.join(dst, profileDirectory, rel), `${profileDirectory}/${rel}`);
  }
  try {
    fs.writeFileSync(path.join(dst, 'First Run'), ''); // skip the first-run UI
  } catch {
    /* ignore */
  }
}

/** Chrome keeps a SingletonLock in its user-data-dir while running → refuse to fight the lock. */
function profileInUse(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'SingletonLock')) || fs.existsSync(path.join(dir, 'SingletonSocket'));
}

/**
 * The registrable domain of a URL, for a login's scope: exfil.ts registrableDomain,
 * which strips a trailing dot and keeps three labels under a known multi-part
 * suffix (co.uk, com.au, ...), so it is never wider than the last two labels. A
 * cleared wall is scoped tighter, to its exact host (scopeToHost).
 */
function siteDomain(u: string): string {
  try {
    return registrableDomain(new URL(u).hostname);
  } catch {
    return '';
  }
}

/**
 * Keep only what `host` itself is sent: cookies that domain-match it (RFC 6265,
 * browser.ts cookieSentTo: the host's own and its parents' Domain= cookies) and the
 * host's own origins. A challenge window's save (O4, security review of 62194de, F1):
 * a site scope taken from the last labels can be a public suffix (x.github.io ->
 * github.io), and the save is bound into browser_* on its own, so a sibling site's
 * cookie the human set in that window must never ride along.
 */
export function scopeToHost(state: StorageState, host: string): StorageState {
  const h = identitySite(host);
  if (!h) return { cookies: [], origins: [] };
  return {
    cookies: (state.cookies ?? []).filter((c) => cookieSentTo(h, c.domain ?? '')),
    origins: (state.origins ?? []).filter((o) => {
      try {
        return identitySite(new URL(o.origin ?? '').hostname) === h;
      } catch {
        return false;
      }
    }),
  };
}

type StorageState = {
  cookies?: Array<{ domain?: string; name?: string; expires?: number }>;
  origins?: Array<{ origin?: string }>;
};

/**
 * Summarise what a challenge capture actually caught. Playwright records `expires`
 * as a Unix SECONDS float, with -1 for a session cookie (dies with the browser —
 * useless to us, since the browser is killed on the way out).
 */
export function clearanceSummary(state: StorageState): { expiresAt?: string; warning?: string } {
  const cleared = (state.cookies ?? []).filter((c) => CLEARANCE_COOKIES.test(c.name ?? ''));
  if (!cleared.length)
    return {
      warning:
        'no clearance cookie (cf_clearance/datadome/_abck/…) was captured — the wall may not have been ' +
        'cleared, or it marks trust some other way; verify with a web_fetch({session}) read before relying on this',
    };
  const expiries = cleared.map((c) => c.expires ?? -1).filter((e) => e > 0);
  if (!expiries.length)
    return { warning: 'the clearance cookie is a SESSION cookie — it does not survive the captured browser closing' };
  return { expiresAt: new Date(Math.min(...expiries) * 1000).toISOString() };
}

/**
 * Cookies gained between two captures — the only trustworthy "a login actually
 * happened" signal.
 *
 * Every URL/DOM heuristic here fails on email-first IdP screens. DocuSign,
 * Google and Microsoft all ask for the email address on a page that has NO
 * password field, reached by redirecting to a different host AND path than the
 * one the caller passed. So `samePath()` reports "moved off the login page" and
 * a password-field check reports "no login form present" — while the human is
 * still looking at step one of the login. A real login always issues at least
 * one new cookie.
 *
 * Compared by (domain, name) rather than by count, so analytics/consent cookies
 * dropped on arrival — present in BOTH captures — never read as authentication.
 */
export function newCookies(before: StorageState, after: StorageState): NonNullable<StorageState['cookies']> {
  const key = (c: { domain?: string; name?: string }) =>
    `${(c.domain ?? '').replace(/^\./, '').toLowerCase()}|${c.name ?? ''}`;
  const seen = new Set((before.cookies ?? []).map(key));
  return (after.cookies ?? []).filter((c) => !seen.has(key(c)));
}

/**
 * Sign-in FLOW cookies: set by the login page itself before the human types anything
 * (CSRF, OAuth callback/state/nonce, PKCE verifier). By name they look like auth —
 * next-auth's `__Host-next-auth.csrf-token` has both `auth` and `token` in it — so an
 * attach capture of chatgpt.com once completed on page load and saved a logged-out
 * session reported ok:true. They are pre-login infrastructure, never proof of login.
 */
const PRE_LOGIN_FLOW_COOKIE = /csrf|xsrf|callback|nonce|pkce|code[-_.]?verifier|[-_.]state$/i;

/**
 * Cookies set BEFORE any login — dropped on first page load by the app, analytics
 * or the CDN. A new one of these is not evidence of authentication (an ASP.NET app
 * drops ASP.NET_SessionId and a Marketo _mkto_trk before the user has typed a
 * thing), so session_status's offline expiry verdict leaves them out.
 */
export function isInfraCookieName(name: string): boolean {
  if (PRE_LOGIN_FLOW_COOKIE.test(name)) return true;
  return /^(?:_mkto_trk|marketo|__cf|cf_|_ga(?:$|_)|_gid|_gcl|_hj|optimizely|ai_session|ai_user|srv_id|cookiesession\d*|_fbp|_uetsid|_uetvid|visitor|_pk_|s_|utag_)/i.test(
    name,
  );
}

/**
 * Cookies belonging to `domain` (or a subdomain). Shares `scopeStorageState`'s
 * host-matching rule deliberately: if the two disagreed, a capture could be scoped
 * to nothing and still pass the "did we capture anything" check.
 */
export function siteCookies(state: StorageState, domain: string): NonNullable<StorageState['cookies']> {
  const all = state.cookies ?? [];
  if (!domain) return all;
  return all.filter((c) => {
    const host = (c.domain ?? '').replace(/^\./, '').toLowerCase();
    return host === domain || host.endsWith('.' + domain);
  });
}

/** Keep only cookies/origins belonging to `domain` (and its subdomains) — never persist the whole jar. */
export function scopeStorageState(state: StorageState, domain: string): StorageState {
  if (!domain) return state;
  const onSite = (host: string) => host === domain || host.endsWith('.' + domain);
  return {
    cookies: (state.cookies ?? []).filter((c) => onSite((c.domain ?? '').replace(/^\./, '').toLowerCase())),
    origins: (state.origins ?? []).filter((o) => {
      try {
        return onSite(new URL(o.origin ?? '').hostname.toLowerCase());
      } catch {
        return false;
      }
    }),
  };
}

// ── orphan-proof cleanup ────────────────────────────────────────────────────────
// A spawned Chrome must never be left running if the tool is interrupted mid-wait.
// We spawn it in its own process group and record it; the next attach run reaps any
// TEMP-profile Chrome a prior interrupted run orphaned (verified by cmdline so a
// reused PID is never mis-killed). A real/system profile is NEVER force-reaped.

interface AttachRec {
  pid: number;
  profile: string;
  startedAt: string;
  /**
   * The server process that spawned it. A Chrome whose owner is still running is
   * not an orphan: web_fetch leaves its wall window open in the background after
   * the fetch returns, and the next attach (any host, any server) must not kill it.
   * Absent on records written before this field existed; those are reaped as before.
   */
  owner?: number;
  /** A dedicated login profile (dedicatedProfileDir): its orphaned Chrome is reaped, the dir is never deleted. */
  keep?: boolean;
}
const registryPath = () => path.join(sessionsDir(), '.attach-chromes.json');
function readRegistry(): AttachRec[] {
  try {
    return JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
  } catch {
    return [];
  }
}
function writeRegistry(recs: AttachRec[]): void {
  try {
    try {
      ownerOnlyDir(sessionsDir());
    } catch (err) {
      // The registry holds pids and temp-profile paths, not a secret, and losing
      // it is what leaks an orphaned Chrome — so an ACL failure here (win32 only;
      // NOT VERIFIED ON WINDOWS) warns and still writes. No secret lands in the
      // unrestricted dir because every capture re-restricts it and fails loud.
      // A mkdir failure is not an OwnerOnlyError and ends here as it always did.
      if (!(err instanceof OwnerOnlyError)) throw err;
      log(`warning: ${err.message} — writing the attach-chrome registry anyway (it holds no secret)`);
    }
    fs.writeFileSync(registryPath(), JSON.stringify(recs));
  } catch {
    /* best effort */
  }
}
function cmdlineMatches(pid: number, needle: string): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(needle);
  } catch {
    // /proc unavailable (non-Linux) — the temp path is unique enough to trust the record.
    return process.platform !== 'linux';
  }
}
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}
/** How long the reap waits for a killed orphan's tree to be gone before its singleton dir is left. */
const REAP_SINGLETON_MS = 2_000;
/**
 * Reap any TEMP-profile Chrome an interrupted prior run left behind, and the Chrome of a
 * dedicated login profile (whose dir is kept). Safe: never touches a real profile.
 * The registry is read and rewritten with no await between, so a capture starting
 * alongside cannot lose its record. Resolves once each killed Chrome's singleton dir
 * is removed, or after REAP_SINGLETON_MS.
 */
async function reapOrphans(): Promise<void> {
  if (!readRegistry().length) return;
  // Read before the kills, so a lock is matched against the tree that held it.
  const snap = PLATFORM === 'win32' || PLATFORM === 'other' ? undefined : await snapshot();
  const recs = readRegistry();
  const kept: AttachRec[] = [];
  const singletons: AttachSingleton[] = [];
  for (const r of recs) {
    // only temp spawns and our own dedicated login profiles are auto-reaped
    const dedicated = r.keep === true && loginProfileRoots().some((root) => path.dirname(path.resolve(r.profile)) === path.resolve(root));
    if (!dedicated && !r.profile.includes(TEMP_PROFILE_MARK)) continue;
    if (r.owner !== undefined && processAlive(r.owner)) {
      kept.push(r); // its server is alive and will close it itself
      continue;
    }
    // A dedicated path is a prefix of a longer name's ("ebay" of "ebay2"): match the whole argument.
    if (cmdlineMatches(r.pid, dedicated ? `--user-data-dir=${r.profile}\0` : r.profile)) {
      // The match that licenses the kill makes the tree ours; the kill leaves its singleton dir.
      const singleton = snap?.ok ? singletonOfTree(r.profile, r.pid, snap.table) : undefined;
      if (singleton) singletons.push(singleton);
      killGroup(r.pid);
    }
    if (dedicated) continue; // kept for the next login: only its Chrome was an orphan
    try {
      fs.rmSync(r.profile, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  writeRegistry(kept);
  await Promise.all(singletons.map((s) => removeAttachSingletonDir(s, REAP_SINGLETON_MS)));
}
/** Signal 0 checks existence only. EPERM means it exists under another user. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A page read out as still walled is looked at again once it changes, or after this long. */
const REVERIFY_MS = 30_000;
/**
 * The least time between two read-outs of one window, whatever the page does. The
 * url/title key above is the page's to change, so a page that rewrites its title
 * every second must not be able to drive a CDP attach every two.
 */
export const MIN_READOUT_GAP_MS = 5_000;

/**
 * Whether the poll may hand a page to another read-out: not within
 * MIN_READOUT_GAP_MS of the last one, and not the same url and title as the last
 * one within REVERIFY_MS. Pure, for the tests.
 */
export function readOutDue(last: { key: string; at: number } | undefined, key: string, now: number): boolean {
  if (!last) return true;
  if (now - last.at < MIN_READOUT_GAP_MS) return false;
  return last.key !== key || now - last.at >= REVERIFY_MS;
}

/**
 * The verdict on one read-out, from what the attach could read. Both values come
 * from the page, through reads that can fail (a solve reloading the page destroys
 * the context mid-read), so a read that failed, or a status that is not an integer
 * HTTP status 100-599 (the page's main world can rewrite `performance`), decides
 * nothing: it is 'wall', read again later. Never 'blocked', which closes the
 * human's window and remembers a refusal, and never 'cleared', which saves a jar.
 */
export function readOutVerdict(status: unknown, html: string | undefined, url: string): ReturnType<typeof challengeVerdict> {
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return 'wall';
  if (html === undefined) return 'wall';
  return challengeVerdict(status, html, extractReadable(html, url).text, url);
}

/**
 * What the read-out evaluates in the challenge page: its main-frame status, from the
 * navigation's own timing entry (no request is sent), and its markup, in one call so
 * both come from the same document. A string, so this file needs no DOM types.
 */
export const READ_OUT_EXPR =
  "[performance.getEntriesByType('navigation')[0]?.responseStatus, " +
  "(document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>' : '') + " +
  '(document.documentElement ? document.documentElement.outerHTML : undefined)]';

/**
 * READ_OUT_EXPR's result, which the page's main world can shape: only a two-item
 * array is read, and the HTML only when it is a string. Anything else is a read
 * that failed (readOutVerdict turns that into 'wall').
 */
export function parseReadOut(raw: unknown): { status: unknown; html: string | undefined } {
  if (!Array.isArray(raw) || raw.length !== 2) return { status: undefined, html: undefined };
  const [status, html] = raw as [unknown, unknown];
  return { status, html: typeof html === 'string' ? html : undefined };
}

/** A read of the window's page that decides nothing when it fails or never answers (an open dialog holds it), so the wait's deadline always applies. */
async function readBounded<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((r) => (timer = setTimeout(r, 10_000, undefined)));
  return Promise.race([read.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

const contentTypeOf = (page: Page): Promise<unknown> => readBounded(page.evaluate('document.contentType'));

/** A document that is no web page (a PDF, XML, JSON, an image), so no challenge can be on it. False when unread. */
const isFile = (type: unknown): boolean => typeof type === 'string' && type !== '' && !/html/i.test(type);

/**
 * Wait until the challenge window shows the target page cleared by title and path
 * (the passive /json/list poll), then attach once and read what that page really is:
 * its main-frame status, from the navigation's own timing entry (no request is
 * sent), and its HTML, through readOutVerdict. Returns the attached browser for the
 * read-out when cleared. Throws RefusedInRealBrowserError when the real Chrome is
 * refused too. A page that still carries a challenge, or that could not be read, is
 * detached from and waited on again (readOutDue paces the next read-out).
 */
async function waitChallengeCleared(port: number, targetUrl: string, w: AttachWait): Promise<Browser> {
  const end = deadlineOf(w.wait);
  let last: { key: string; at: number } | undefined;
  for (;;) {
    const wait: WaitBudget = end === Infinity ? w.wait : { deadline: 'capped', ms: Math.max(1, end - Date.now()) };
    await pollAttachedChallenge(port, targetUrl, { ...w, wait }, (p) => !readOutDue(last, `${p.url}\n${p.title}`, Date.now()));
    const cdp = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    let verdict: ReturnType<typeof challengeVerdict> = 'wall';
    let key = '';
    try {
      for (const page of cdp.contexts().flatMap((c) => c.pages())) {
        const url = page.url();
        let title = (await readBounded(page.title())) ?? '';
        // A file has no title of its own: /json/list shows its URL, this read an empty
        // string, which means "still loading" to challengeCleared. A window on an open
        // PDF was therefore never seen as cleared (degruyterbrill.com, 2026-12-23), nor
        // one on an XML error (s3.amazonaws.com, the same day).
        const file = isFile(await contentTypeOf(page));
        if (!title && file) title = url;
        const refusal = refusalTitled(url, targetUrl, title);
        const sister = onSisterHost(url, targetUrl, title);
        // Paced as a page already read, so a sister site's web page is not attached to every few seconds.
        if (sister && !file) key = `${url}\n${title}`;
        if (!refusal && !(sister && file) && !challengeCleared(url, targetUrl, title)) continue;
        // ONE evaluate reads the status and the HTML of one document: two reads let a
        // solve's reload land between them, pairing the old challenge's 403 with the new
        // page's content (a false 'blocked'). A failed read decides nothing.
        const { status, html } = parseReadOut(await readBounded(page.evaluate(READ_OUT_EXPR)));
        // A file's status is the whole answer: its text is not wall prose.
        if (file && (status === 403 || status === 429)) verdict = status === 429 ? 'rate-limited' : 'blocked';
        else if (!refusal) verdict = readOutVerdict(status, html, url);
        else if (flatRefusal(status, html)) verdict = 'blocked';
        key = `${url}\n${title}`;
        break;
      }
    } catch (err) {
      await cdp.close().catch(() => {});
      throw err;
    }
    if (verdict === 'cleared') return cdp;
    await cdp.close().catch(() => {}); // detaches only; the human's window stays
    if (verdict !== 'wall') throw new RefusedInRealBrowserError(verdict);
    last = { key, at: Date.now() };
  }
}

/** The page a human-harvest read from a cleared window: its main-frame status and HTML. Page-controlled; never reaches text outside the untrusted envelope. */
export interface Harvest {
  status: number;
  html: string;
}

/** Harvests by result. A map, not a field: a LoginResult is a tool result, and a page must never ride on one. */
const harvests = new WeakMap<LoginResult, Harvest>();

/** The page a challenge window's human-harvest read (O5), if it read one. */
export function harvestOf(r: LoginResult): Harvest | undefined {
  return harvests.get(r);
}

/** Tests only: what the opener seam stands in for. */
export function setHarvestForTest(r: LoginResult, h: Harvest): void {
  harvests.set(r, h);
}

/**
 * Whether a window's page is the one the fetch asked for, exactly: same scheme,
 * hostname and port, the same path (a trailing slash aside) and the same query. A page the window
 * ended on anywhere else is never harvested, even one challengeCleared accepts on the
 * same site line: its content is not what the fetch asked for.
 */
export function harvestable(pageUrl: string, targetUrl: string): boolean {
  let cur: URL;
  let tgt: URL;
  try {
    cur = new URL(pageUrl);
    tgt = new URL(targetUrl);
  } catch {
    return false;
  }
  const bare = (p: string) => p.replace(/\/+$/, '') || '/';
  return (
    cur.protocol === tgt.protocol &&
    cur.hostname.toLowerCase() === tgt.hostname.toLowerCase() &&
    cur.port === tgt.port &&
    bare(cur.pathname) === bare(tgt.pathname) &&
    // The query too (security O5 review, F2): a search for something else is another page.
    cur.search === tgt.search
  );
}

/**
 * Read ONE page from a cleared window over the capture's own CDP connection: the
 * first page that is exactly `targetUrl` (harvestable), read again with the same
 * one-document read-out and judged by the same verdict as the clear. Anything but
 * 'cleared' (still walled, refused, a failed or spoofed read) harvests nothing.
 */
async function harvestWindow(cdp: Browser | undefined, targetUrl: string): Promise<Harvest | undefined> {
  if (!cdp) return undefined;
  const page = cdp.contexts().flatMap((c) => c.pages()).find((p) => harvestable(p.url(), targetUrl));
  // A PDF's HTML is Chrome's empty viewer shell: the retry reads the file itself.
  if (!page || (await contentTypeOf(page)) === 'application/pdf') return undefined;
  const { status, html } = parseReadOut(await page.evaluate(READ_OUT_EXPR).catch(() => undefined));
  if (readOutVerdict(status, html, page.url()) !== 'cleared' || typeof status !== 'number' || html === undefined) return undefined;
  return { status, html };
}

export async function sessionAttach(opts: LoginOptions): Promise<LoginResult> {
  await reapOrphans(); // clean up anything a previous interrupted run left running
  const out = sessionWritePath(opts.name);
  const prof = resolveAttachProfile(
    opts.profile,
    opts.profileDirectory,
    opts.trust,
    opts.challenge ? undefined : { name: opts.name },
    opts.challenge ? opts.identity : undefined,
  );
  // A capture from the user's REAL profile (a copy of 'system') is saved only when
  // the human presses "I'm signed in, save it" — for a challenge too. With their real
  // cookies the page is usually not walled at all, so the passive wall-cleared
  // harvest would save at once with nobody having said yes. One flag drives both the
  // button and the wait, so the two cannot drift apart.
  // A real profile — a 'system' copy or an explicit <path> driven in place — never
  // saves on the passive wall-cleared harvest; only e2e-proof-mcp's own may.
  const humanSaves = !opts.challenge || prof.copyFrom !== undefined || prof.guardDir !== undefined;
  const chromePath = resolveChromePath();
  let child: ReturnType<typeof spawn> | undefined;
  let cdp: Browser | undefined;
  let button: DoneButton | undefined;
  let tracker: BrowserHandle | undefined;
  try {
    // Only a dir we DRIVE in place is guarded: two Chromes cannot share one
    // user-data-dir. 'system' only READS the real dir, so the user's running Chrome
    // is fine there; the copy is verified instead (copyProfileEssentials).
    if (prof.guardDir && profileInUse(prof.guardDir))
      throw new Error(
        `attach: Chrome is running on ${prof.guardDir} — this profile is driven in place, so fully quit ` +
          'that Chrome first (all windows AND any background process), then retry',
      );
    // The dedicated profile is ours, so only a Chrome that is really running on it
    // (an earlier login window for the same name, still open) blocks the capture.
    if (prof.dedicated && liveChromeOn(prof.dir) !== null)
      throw new Error(
        `attach: a ${opts.challenge ? 'window' : 'login window'} for "${opts.name}" is already open (its Chrome is still running). ` +
          'Finish or close that window, then retry.',
      );
    // 'system' rides the real profile's trust: copy its cookies into the fresh
    // (non-default) dir we drive, so Chrome 136+ still allows the debug port.
    if (prof.copyFrom) await copyProfileEssentials(prof.copyFrom, prof.dir, prof.profileDirectory);

    const port = await freePort(); // never 0 — see freePort()
    // A login opens with the "I'm signed in" tab beside the site (login-done.ts); a
    // challenge does not, since a cleared wall is something this server can see —
    // except a challenge on the user's real profile (humanSaves, above).
    if (humanSaves) {
      button = await startDoneButton(opts.name, async () =>
        ((await devtoolsJson(port, '/json/list')) as Array<{ type?: string; url?: string }>)
          .filter((p) => p.type === 'page')
          .map((p) => p.url ?? ''),
      );
    }
    const args = attachChromeArgs(prof.dir, port, opts.loginUrl, ...(button ? [button.url] : []));
    // Open the COPIED profile, not whatever the copied Local State last used (on a
    // multi-profile host that is often another profile, empty in the copy).
    if (prof.profileDirectory) args.unshift(`--profile-directory=${prof.profileDirectory}`);
    // The identity profile is read again by a headless Playwright launch (the
    // solve-profile rung), which always passes these two (Playwright's defaults).
    // Chrome encrypts cookies with whichever store it was started with, so a window
    // on the desktop keyring would leave cookies the rung cannot decrypt. Not
    // web-visible. UNPROVEN LIVE (O4): no live wall is read in the gate.
    if (prof.identity) args.unshift('--password-store=basic', '--use-mock-keychain');
    if (opts.quiet) args.unshift(...opts.quiet.args);
    child = spawn(chromePath, args, { stdio: 'ignore', detached: true }); // own process group → clean tree-kill
    if (opts.quiet) opts.quiet.pid = child.pid;
    child.on('error', (e) => log(`attach: chrome spawn error: ${e.message}`));
    // The end signal for the unbounded wait, HINT half: the Chrome we spawned is
    // gone. Deliberately only a hint — the DevTools endpoint stays the authority,
    // because a launcher script that execs (or hands off to an already-running
    // Chrome) exits while the browser the human is using lives on.
    let chromeExited = false;
    child.on('exit', () => {
      chromeExited = true;
    });
    // temp/copy dirs are reap-eligible; a dedicated profile's Chrome is reaped, its dir kept
    if (child.pid && (prof.cleanup || prof.dedicated)) registerAttachRecord(child.pid, prof.dir, prof.dedicated);
    // The server-wide registry too (src/lifetime.ts): visible in browser_status, and
    // killed if this server shuts down mid-capture. Never idle-closed: the human
    // has no time limit. A real profile driven in place is listed, never reaped.
    if (child.pid) {
      const pid = child.pid;
      const reapable = prof.cleanup || prof.dedicated === true;
      tracker = trackBrowser({
        kind: opts.challenge ? 'solve' : 'capture',
        pid,
        userDataDir: prof.dir,
        session: opts.name,
        // SIGTERM first (killTree): a dedicated profile writes its cookie store on
        // the way out, the same reason the `finally` below closes it gracefully.
        // Runs at server shutdown, where the `finally` is abandoned at process.exit: so
        // this close reads the singleton dir before its kill (only a profile we may reap)
        // and removes it once the tree is gone, within what is left of the shutdown grace.
        close: async () => {
          const ends = Date.now() + CLOSE_GRACE_MS - 250;
          const singleton = reapable ? await attachSingletonDir(prof.dir, pid) : undefined;
          await killTree(pid);
          if (singleton) await removeAttachSingletonDir(singleton, Math.max(0, ends - Date.now()));
        },
        // A real profile driven in place (no cleanup, not ours): another server's
        // reaper must never kill the user's own Chrome, even if this server dies.
        reapable,
      });
    }
    log(
      opts.challenge
        ? `attach challenge for "${opts.name}" — a real Chrome window opened; solve the CAPTCHA there and stay on the page` +
            (humanSaves ? `, then press "I'm signed in, save it" on its second tab` : '')
        : `attach login for "${opts.name}" — a real Chrome window opened; log in there (solve any ` +
            `CAPTCHA the site shows first), then press "I'm signed in, save it" on its second tab` +
            (prof.dedicated ? ` (e2e-proof-mcp's own profile for "${opts.name}", kept between logins)` : ''),
    );

    await waitForDevtools(port, 20_000); // startup, not a human wait — still bounded
    // No deadline on the stdio surface: a Cloudflare solve plus a two-hop SSO login
    // takes as long as it takes. An absent `wait` is a direct caller, not a surface,
    // so it stays capped (resolveHumanWait).
    const w: AttachWait = {
      wait: opts.wait ?? resolveHumanWait(opts.timeoutMs, undefined),
      chromeExited: () => chromeExited,
    };
    if (w.wait.deadline === 'none') log('attach: no time limit — closing the Chrome window cancels the capture');
    if (!humanSaves) cdp = await waitChallengeCleared(port, opts.loginUrl, w);
    else {
      // The press itself ends the wait, so a human who presses and closes the window
      // at once still saves; the window watch only ever ends it as a cancel.
      const watching = pollAttached(
        port,
        () => button!.isPressed(),
        w,
        `${opts.challenge ? 'challenge' : 'attach: login'} not saved — "I'm signed in, save it" was not ` +
          'pressed before the timeout. Nothing was saved.',
        opts.challenge ? CANCELLED_CHALLENGE : CANCELLED_ATTACH,
      );
      watching.catch(() => {}); // outlived by a press: its later cancel is nobody's error
      await Promise.race([button!.pressed, watching]);
    }

    // Challenge cleared + logged in. Attach passively and read the session out
    // (a challenge is already attached: its read-out decided it was cleared).
    cdp ??= await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const ctx = cdp.contexts()[0];
    if (!ctx) throw new Error('attach: no browser context to export');
    let state = (await ctx.storageState()) as StorageState;
    // A real/shared profile carries the user's whole cookie jar — persist ONLY the
    // login site's cookies. A throwaway temp profile only ever holds the target site.
    // A cleared wall is only worth the walled site's cookies, whatever the profile:
    // anything else the human did in that window (another site, a login elsewhere)
    // must not ride along into a clearance web_fetch replays on its own.
    if (opts.challenge) state = scopeToHost(state, URL.canParse(opts.loginUrl) ? new URL(opts.loginUrl).hostname : '');
    else if (prof.scope) state = scopeStorageState(state, siteDomain(opts.loginUrl));

    // Same invariant sessionLogin() enforces, adapted: attach connects AFTER the
    // human is done, so there is no before/after delta to take. What holds for both
    // profile modes is that the target site must have issued SOMETHING — a temp
    // profile starts empty, and a scoped system profile keeps only this site — so
    // zero cookies here means the capture is worthless whatever the mode. Writing it
    // anyway is the harmful outcome: later web_fetch({session}) reads silently
    // deauthenticated. (Whether a *clearance-named* cookie is present stays a
    // warning below — walls mark trust in ways that allowlist cannot know.)
    if (!siteCookies(state, siteDomain(opts.loginUrl)).length) {
      throw new Error(
        `${opts.challenge ? 'challenge' : 'attach'}: nothing was captured — no cookies for ` +
          `${siteDomain(opts.loginUrl) || 'the target site'} are present, so the ` +
          `${opts.challenge ? 'wall was not cleared' : 'login did not complete'}. Nothing was saved.`,
      );
    }

    prepareSessionsDir();
    fs.writeFileSync(out, JSON.stringify(state));
    const restriction = restrictCapturedArtifact(out);
    dropHumanCapture(out);
    const kind = opts.challenge ? 'challenge' : 'attach';
    log(
      `saved session "${opts.name}" → ${out} (${restriction}, ${kind}${prof.scope || opts.challenge ? ', domain-scoped' : ''}, ` +
        `${state.cookies?.length ?? 0} cookies)`,
    );
    // Only challenge captures get clearance telemetry — for a login the meaningful
    // lifetime is the auth cookie's, which session_status already probes for.
    const clearance = opts.challenge ? clearanceSummary(state) : {};
    if (clearance.warning) log(`warning: ${clearance.warning}`);
    // The same proof-of-capture sessionLogin reports: which hosts the saved cookies
    // belong to. Attach has no before/after delta, so this is the site's whole jar.
    const saved = siteCookies(state, siteDomain(opts.loginUrl));
    const hosts = [...new Set(saved.map((c) => (c.domain ?? '').replace(/^\./, '')))].filter(Boolean);
    const result: LoginResult = {
      name: opts.name,
      path: out,
      capturedAt: new Date().toISOString(),
      mode: opts.challenge ? 'challenge' : 'attach',
      ok: true,
      cookiesGained: saved.length,
      authHosts: hosts,
      ...clearance,
    };
    // human-harvest (O5): the cleared page itself, read from THIS window before the
    // finally below closes it. Only a passive challenge (no real profile), and kept
    // beside the result, never on it.
    if (opts.challenge && opts.harvest && !humanSaves) {
      const page = await harvestWindow(cdp, opts.loginUrl).catch(() => undefined);
      if (page) harvests.set(result, page);
    }
    button?.finish(true);
    return result;
  } catch (err) {
    return {
      name: opts.name,
      path: out,
      capturedAt: new Date().toISOString(),
      mode: opts.challenge ? 'challenge' : 'attach',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(err instanceof LoginCancelledError ? { cancelled: true as const } : {}),
      ...(err instanceof HumanWaitTimeoutError ? { timedOut: true as const } : {}),
      ...(err instanceof RefusedInRealBrowserError ? { refusedInRealBrowser: err.kind } : {}),
    };
  } finally {
    // Read before any close: a kill leaves Chrome's singleton dir in TMPDIR, and the profile's
    // links to it go with the profile. Only a profile we may reap; a real one driven in place is not read.
    const singleton = child?.pid && (prof.cleanup || prof.dedicated) ? await attachSingletonDir(prof.dir, child.pid) : undefined;
    // A dedicated profile is kept for the next login, so let Chrome shut down cleanly:
    // it writes its cookie store on the way out, where a kill can lose what the last
    // seconds earned (a just-solved captcha), and the next launch shows no crash bubble.
    if (cdp && child && prof.dedicated) await closeChromeGracefully(cdp, child);
    await cdp?.close().catch(() => {}); // detaches the CDP client — does not close the browser
    if (child?.pid) {
      killGroup(child.pid); // kill the Chrome WE spawned (its own process group)
      unregisterAttachRecord(child.pid);
    }
    tracker?.done();
    button?.close();
    if (prof.cleanup) fs.rmSync(prof.dir, { recursive: true, force: true }); // NEVER delete a real profile
    if (singleton) await removeAttachSingletonDir(singleton);
  }
}

/** The singleton dir of the Chrome a capture spawned, and that Chrome's process tree as it was read. */
export interface AttachSingleton {
  dir: string;
  tree: ProcInfo[];
}

/**
 * Chrome's singleton dir (lifetime.ts singletonDirOf) for the Chrome a capture spawned as `rootPid`,
 * read while it still holds `userDataDir`. The lock may name any process of the tree we started: a
 * launcher (a wrapper script, the test fixture) can run Chrome as its child. A lock naming anything
 * outside that tree is not ours. Undefined with no readable process table, and on Windows, where
 * isOwnSingletonDir owns no dir (so no snapshot is spent). Exported for tests.
 */
export async function attachSingletonDir(userDataDir: string, rootPid: number): Promise<AttachSingleton | undefined> {
  if (PLATFORM === 'win32' || PLATFORM === 'other') return undefined;
  const { ok, table } = await snapshot();
  return ok ? singletonOfTree(userDataDir, rootPid, table) : undefined;
}

/** attachSingletonDir against a table already read (reapOrphans reads one for all its records). */
function singletonOfTree(userDataDir: string, rootPid: number, table: Map<number, ProcInfo>): AttachSingleton | undefined {
  const tree = treeOf(rootPid, table);
  const dir = singletonDirOf(userDataDir, tree.map((p) => p.pid));
  return dir ? { dir, tree } : undefined;
}

/**
 * Remove it once every process of that tree is confirmed gone from a readable process table, within
 * `boundMs`; past the bound it stays (lifetime.ts removeSingletonDir re-checks it). True when removed.
 * Exported for tests.
 */
export async function removeAttachSingletonDir(rec: AttachSingleton, boundMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const { ok, table } = await snapshot();
    if (ok && !rec.tree.some((p) => sameProcess(table, p.pid, p.start))) {
      removeSingletonDir(rec.dir);
      return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

/** Browser.close over the capture's own CDP connection, then wait (bounded) for Chrome to exit. */
async function closeChromeGracefully(cdp: Browser, child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  try {
    const s = await cdp.newBrowserCDPSession();
    await s.send('Browser.close').catch(() => {}); // the connection drops as Chrome goes
  } catch {
    return; // no session: the kill that follows still ends it
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise<void>((r) => (timer = setTimeout(r, 8000)))]);
  clearTimeout(timer);
}

function registerAttachRecord(pid: number, profile: string, keep = false): void {
  const recs = readRegistry();
  recs.push({ pid, profile, startedAt: new Date().toISOString(), owner: process.pid, ...(keep ? { keep: true } : {}) });
  writeRegistry(recs);
}
function unregisterAttachRecord(pid: number): void {
  writeRegistry(readRegistry().filter((r) => r.pid !== pid));
}

type PwPage = import('playwright').Page;

/** Compare two URLs by pathname only (ignore query/hash, normalize trailing /). */
function samePath(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      return new URL(u).pathname.replace(/\/+$/, '').toLowerCase() || '/';
    } catch {
      return u.toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

// ── in-flight human captures ──────────────────────────────────────────────────
// A human login can outlive the CALL that started it. Claude Code aborts a tool
// call that stays silent (MEASURED 2026-09-29 on Claude Code 2.1.284: a silent call
// was killed at 30s with `sent no response or progress for 30s`. WHICH internal limit
// that 30s is was never established, so no mechanism is claimed here), and the
// CallToolRequest handler in src/index.ts deliberately never reads extra.signal —
// so an abandoned call does NOT stop the login: the window stays open and the save
// still happens server-side. This registry is how the agent finds that out. It is
// the durable-handle-and-poll shape ledger DEC-2026-07-28 recorded as DEFERRED and
// "implementable as plain tools TODAY with no protocol dependency" — session_status
// is the poll, and no protocol extension was needed.
//
// Server-authored values ONLY: enums, ISO timestamps, a count, and the artifact path
// this server chose. No page text, no title, no final URL, not even the caller's
// loginUrl — session_status is exempt from the untrusted-content marking
// (CUSTOM_TOOL_EXEMPTIONS in src/index.ts) and this record must keep that true.

export type CaptureState = 'waiting' | 'saved' | 'cancelled' | 'failed';

export interface CaptureProgress {
  mode: LoginResult['mode'];
  state: CaptureState;
  startedAt: string;
  /** Absent while `state` is 'waiting'. */
  endedAt?: string;
  /** Set only on 'saved' — the proof the long login landed on disk. */
  savedTo?: string;
  cookiesGained?: number;
  /** What the agent should do about this record, in this server's own words. */
  note: string;
}

const NOTES: Record<CaptureState, string> = {
  waiting:
    'a capture is IN PROGRESS: a window is open and the human is logging in. A session_login or ' +
    'session_solve_challenge window has no deadline; a bot-wall window web_fetch opened on its own ' +
    'closes itself after 4 hours. Poll this tool again rather than starting a second login, and ' +
    'never tell the user it failed.',
  saved: 'the capture COMPLETED and the session was saved, even if the tool call that started it was abandoned.',
  cancelled: 'the human closed the window before the login finished. Nothing was saved; start a new capture.',
  failed: 'the capture failed. Read the session_login result for the diagnosis.',
};

const inFlight = new Map<string, CaptureProgress>();

/** The last capture attempt for `name`, if this process ran one. */
export function captureProgress(name: string): CaptureProgress | undefined {
  return inFlight.get(name);
}

/** Record a capture as under way. Returns the record `endCapture` closes. */
function beginCapture(name: string, mode: LoginResult['mode']): CaptureProgress {
  const rec: CaptureProgress = {
    mode,
    state: 'waiting',
    startedAt: new Date().toISOString(),
    note: NOTES.waiting,
  };
  inFlight.set(name, rec);
  return rec;
}

/** Close a capture record from its result. Mutated in place: session_status reads the same object. */
function endCapture(rec: CaptureProgress, result: LoginResult): void {
  closeCapture(rec, result.ok ? 'saved' : result.cancelled ? 'cancelled' : 'failed');
  if (result.ok) {
    rec.savedTo = result.path;
    rec.cookiesGained = result.cookiesGained;
  }
}

/**
 * Close a record whose capture THREW instead of returning a result.
 *
 * Both engines convert their own failures into an `ok: false` LoginResult, so this is
 * only reachable from the handful of lines that run BEFORE their `try` —
 * sessionFilePath, resolveAttachProfile, resolveChromePath. Reachable or not, the
 * record must never be left 'waiting': session_status reads that state as "in
 * progress, poll again, never tell the user it failed", and a stranded record would
 * keep saying that for the life of the process.
 */
function failCapture(rec: CaptureProgress): void {
  closeCapture(rec, 'failed');
}

/** The one place a record leaves 'waiting' — so no exit path can forget the note. */
function closeCapture(rec: CaptureProgress, state: CaptureState): void {
  rec.state = state;
  rec.endedAt = new Date().toISOString();
  rec.note = NOTES[state];
}

/** Which capture engine a set of options selects — the `mode` a record starts with. */
function captureMode(opts: LoginOptions): LoginResult['mode'] {
  if (opts.challenge) return 'challenge';
  if (opts.attach) return 'attach';
  return 'headed';
}

/**
 * How often a human wait tells the client it is still alive, and what it says.
 *
 * The client's own limit is IDLE, not total, so a periodic notification is what keeps
 * a long login's call open — and nothing else does, so this interval IS the whole
 * safety margin. MEASURED 2026-09-29 against Claude Code 2.1.284 (the full two-run
 * method is recorded on callContext in src/index.ts): a 45s silent call was killed
 * with `sent no response or progress for 30s`, while the same 45s call sending
 * notifications/progress returned normally. 30s is what was OBSERVED, on that one
 * client at that one version — it is the client's number, not ours, and a client
 * default can change under us, so re-measure rather than trusting this line.
 *
 * The arithmetic, stated because a bare number would be unreviewable: 30_000 observed
 * deadline / 8_000 interval = a 3.75x margin. Ticks land at 8s, 16s and 24s — three
 * inside the deadline with 6s to spare, so a tick delayed by a busy event loop, a GC
 * pause, or a slow browser operation on this thread still leaves only a ~16s silence,
 * well short of 30s. 10_000 was rejected: its third tick lands ON the 30s deadline,
 * which is a coincidence rather than a margin.
 *
 * The message builder is pure and separate from the timer so it can be asserted
 * without waiting for one.
 */
const HEARTBEAT_EVERY_MS = 8_000;

export function heartbeatMessage(what: string, elapsedMs: number): string {
  return `${what} — still waiting for the human (${Math.round(elapsedMs / 1000)}s). No deadline; closing the window cancels.`;
}

/**
 * Start telling the client this call is alive. Returns the stop function.
 *
 * Sends NOTHING unless the incoming request carried a progressToken: ctx.progress is
 * undefined then, and a progress notification for a token the client never issued
 * makes it complain about an unknown token. The guard is not optional.
 */
export function startHeartbeat(
  ctx: ToolContext | undefined,
  what: string,
  say: (what: string, elapsedMs: number) => string = heartbeatMessage,
): () => void {
  const progress = ctx?.progress;
  if (!progress) return () => {};
  const started = Date.now();
  const timer = setInterval(() => progress(say(what, Date.now() - started)), HEARTBEAT_EVERY_MS);
  timer.unref(); // a heartbeat must never be the reason this process stays alive
  return () => clearInterval(timer);
}

/**
 * How a call waits its turn in the browser queue (src/queue.ts): carrying the
 * caller's lease if it has one, leaving the queue if its request is aborted, and
 * heartbeating ONLY while it waits, with a line saying who holds the browser. The
 * default heartbeatMessage would say "waiting for the human… No deadline", which
 * is false twice over here.
 *
 * Lives beside startHeartbeat because every queued call site needs both: the
 * browser_* proxy in src/index.ts, the rebinds below, and the lease tools.
 */
export function queueTurn(ctx: ToolContext | undefined, raw: string, lease?: string): RunOptions {
  // Cleaned here, once for every caller: the queue echoes the label to OTHER callers
  // (browser_status, wait messages), and a rebind's label carries the session name.
  const label = queueLabel(raw);
  return {
    label,
    lease,
    // The page-side file: guard reads the turn's tier from the queue (i19).
    trust: ctx?.trust,
    signal: ctx?.signal,
    onWait: () => startHeartbeat(ctx, label, (what, ms) => browserQueue.waitMessage(what, ms)),
  };
}

// ── session_status ────────────────────────────────────────────────────────────

export interface StatusOptions {
  name: string;
  /** Omit for the OFFLINE artifact verdict — see `artifactStatus`. */
  probeUrl?: string;
  loginIndicator?: string; // selector/URL substring meaning "logged out"
}

/** What the stored artifact says about itself — domains, origins, expiry. Never cookie values. */
export interface ArtifactSummary {
  /** Registrable domains the capture actually carries identity for. */
  domains: string[];
  /** Origins the capture holds localStorage for (origin only, never its entries). */
  origins: string[];
  cookieCount: number;
  /**
   * LATEST fixed expiry among the cookies that could carry the login (see
   * summariseArtifact), ISO: the login cannot outlive it. `null` when none has one.
   */
  expiresAt: string | null;
  /** Cookies with no fixed expiry — storageState records those as `expires: -1`. */
  sessionCookies: number;
  /** Fixed-expiry cookies left out of `expiresAt`: bot-manager and analytics/pre-login ones. */
  expiryIgnored: number;
  /** Every cookie that could carry the login is past its expiry. Advisory: the server may have rolled it forward. */
  expired: boolean;
  /** Plain-language reading of `expiresAt: null`, for a model that would otherwise guess. */
  expiryNote?: string;
}

export interface StatusResult {
  name: string;
  state: 'fresh' | 'stale' | 'missing' | 'unreachable' | 'present';
  checkedAt: string;
  /** The live probe landed on a bot wall: the login is unknown, and nothing was saved. */
  walled?: true;
  /** Set only on the offline branch — its absence means a live probe ran. */
  check?: 'artifact';
  artifact?: ArtifactSummary;
  /**
   * A capture this process started for this name — in progress, or how it ended.
   * Present on BOTH branches: an in-flight headed capture has no file yet, so the
   * artifact verdict alone would read 'missing' while a window is open.
   */
  capture?: CaptureProgress;
}

/**
 * Summarise a parsed storageState by ALLOWLIST — every field below is
 * constructed explicitly, so a cookie value can never ride along in the output.
 * Playwright records `expires` in Unix SECONDS, with -1 for a session cookie;
 * a naive min over that returns -1 and would report a nonsense 1969 date.
 *
 * WHICH expiry is the login's. This used to be the earliest fixed expiry of ANY
 * cookie, and a jar holds dozens that are not the login. MEASURED 2026-11-24:
 * ebay.json (79 cookies, a good login) read expired:true three hours after capture,
 * because its earliest cookie was hCaptcha's 30-minute __cf_bm on .hcaptcha.com,
 * with eBay's own 30-minute utag_main__* and cto_session next in line. An
 * authenticated item page read fine at the same moment. The earliest of many
 * cookies is always some tracker's, so the rule is now the other bound: the login
 * is expired only when EVERY cookie that could carry it is past its expiry, and
 * `expiresAt` is the latest of those, the point the login cannot outlive.
 *
 * "Could carry it" leaves out bot-manager cookies (isBotManagerCookie, the list
 * keepSavedBotCookies uses) and analytics / pre-login cookies (isInfraCookieName,
 * the list the capture's auth gate uses). Rejected alternatives, from that file:
 * the `.human` capture held the same 30-minute trackers, so "only cookies the human
 * captured" changes nothing; and a lifetime threshold has no clock to measure from,
 * since storageState records no creation time and the file's mtime is the last
 * write-back, not the capture. The cost of this bound is lateness: a long-lived
 * third-party ad cookie keeps `expired` false after the site's own cookies have
 * gone. That is the safe side; a dead login still shows as a login wall on the
 * next read, while a false `expired` sends the human to log in again for nothing.
 */
function summariseArtifact(state: unknown, now: number): ArtifactSummary {
  const s = (state ?? {}) as StorageState;
  const cookies = Array.isArray(s.cookies) ? s.cookies : [];
  const fixed = cookies.filter((c) => typeof c.expires === 'number' && c.expires > 0);
  const loginCarriers = fixed.filter((c) => !isBotManagerCookie(c.name ?? '') && !isInfraCookieName(c.name ?? ''));
  const latest = loginCarriers.length ? Math.max(...loginCarriers.map((c) => c.expires as number)) : null;
  const origins = (Array.isArray(s.origins) ? s.origins : [])
    .map((o) => o?.origin)
    .filter((o): o is string => typeof o === 'string');
  const summary: ArtifactSummary = {
    domains: [...storageStateDomains(state)].sort(),
    origins,
    cookieCount: cookies.length,
    expiresAt: latest === null ? null : new Date(latest * 1000).toISOString(),
    sessionCookies: cookies.length - fixed.length,
    expiryIgnored: fixed.length - loginCarriers.length,
    expired: latest !== null && latest * 1000 <= now,
  };
  if (latest === null && summary.expiryIgnored > 0)
    summary.expiryNote =
      'only bot-manager / analytics cookies carry a fixed expiry; none of them is the login, so no login expiry is known';
  else if (latest === null && summary.sessionCookies > 0)
    summary.expiryNote = 'session cookies only — no fixed expiry; they die with the capturing browser';
  return summary;
}

/**
 * OFFLINE artifact verdict — what the saved file itself says, with NO browser
 * and NO network. It answers "do I already have access to this site?" so a
 * headless agent stops proposing a headed re-login for access it already has.
 *
 * It reports `present`, never `fresh`: only the live probe can know the server
 * still accepts the session. `expired` is advisory for the same reason — the
 * keepalive write-back below means the server routinely rolls expiry forward.
 */
function artifactStatus(name: string, file: string, checkedAt: string): StatusResult {
  if (!fs.existsSync(file)) return { name, state: 'missing', checkedAt, check: 'artifact' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // A corrupt artifact needs a recapture, exactly as the live probe reports it.
    // Nothing from the file is echoed here — the read never produced a value.
    return { name, state: 'stale', checkedAt, check: 'artifact' };
  }
  return {
    name,
    state: 'present',
    checkedAt,
    check: 'artifact',
    artifact: summariseArtifact(parsed, Date.now()),
  };
}

/**
 * The session verdict, plus any capture this process ran for the name.
 *
 * The capture record is attached HERE rather than inside each branch so every
 * verdict carries it — including 'missing', which is exactly what an in-flight
 * headed capture looks like on disk while the human is still typing.
 */
export async function sessionStatus(opts: StatusOptions): Promise<StatusResult> {
  const verdict = await statusVerdict(opts);
  const capture = captureProgress(opts.name);
  return capture ? { ...verdict, capture } : verdict;
}

async function statusVerdict(opts: StatusOptions): Promise<StatusResult> {
  const file = sessionFilePath(opts.name);
  const checkedAt = new Date().toISOString();
  // No probe URL to hit ⇒ answer from the artifact alone. Blank and whitespace
  // count as absent: a live probe of '' can only ever report 'unreachable'.
  const probeUrl = (opts.probeUrl ?? '').trim();
  if (!probeUrl) return artifactStatus(opts.name, file, checkedAt);
  if (!fs.existsSync(file)) return { name: opts.name, state: 'missing', checkedAt };

  // A corrupt artifact needs a recapture, exactly like an expired one → stale.
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { name: opts.name, state: 'stale', checkedAt };
  }

  let session: SessionContext | undefined;
  try {
    // Same disguise as capture: a naked headless probe can trip bot detection and
    // land on a challenge page, which would false-report a good session as 'stale'.
    // And the same read profile web_fetch reads this name in (openSessionContext).
    session = await openSessionContext(opts.name, file);
    const context = session.context;
    const page = await context.newPage();
    // Where the probe's main frame was sent on the way (src/sign-in-hops.ts): a chain through a
    // sign-in step means the saved session needed a login, even when it came back to the page
    // (engineering-security i1 F2). A `wall-` clearance has no login and is not watched, as in
    // web_fetch. A probe that cannot watch says nothing about the session and saves nothing.
    let signInHops: { seen: () => boolean } | undefined;
    if (!opts.name.toLowerCase().startsWith(WALL_SESSION_PREFIX)) {
      try {
        signInHops = await watchSignInHops(page, probeUrl);
      } catch {
        return { name: opts.name, state: 'unreachable', checkedAt };
      }
    }
    let resp;
    try {
      resp = await page.goto(probeUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    } catch {
      // The probe never completed (app down, DNS/network failure) — that says
      // nothing about the session itself. Never report it as expired.
      return { name: opts.name, state: 'unreachable', checkedAt };
    }

    const url = page.url();
    let stale = /\/(login|signin|sign-in|auth)(\b|\/|\?)/i.test(url) || signInHops?.seen() === true;
    if (!stale && opts.loginIndicator) {
      if (url.includes(opts.loginIndicator)) stale = true;
      else stale = (await page.$(opts.loginIndicator).catch(() => null)) !== null;
    }
    // A bot wall is not a sign-in page, so the test above calls it fresh: eBay's
    // Akamai "SORRY" page did (2026-11-23), and the write-back below then saved
    // the cookies the wall had just rewritten over the human's capture. It says
    // nothing about the login either way, so it is 'unreachable', and nothing is saved.
    if (!stale) {
      const html = await page.content();
      const health = classifyHealth(html, resp?.status() ?? 0, extractReadable(html, url).text, url);
      if (!jarWorthKeeping(health)) return { name: opts.name, state: 'unreachable', walled: true, checkedAt };
    }
    // Seen up to the write itself, not only up to the verdict.
    if (!stale && !signInHops?.seen()) {
      // Rolling session write-back: a fresh probe just made an authed request,
      // and the site answered with refreshed cookies. Persisting them turns a
      // periodic status check into a KEEPALIVE — the session's expiry rolls
      // forward on every probe instead of aging toward its capture-time expiry.
      // Bot-manager cookies are not rolled forward (writeBackSessionJar).
      try {
        await writeBackSessionJar(context, file, session.profile);
      } catch {
        /* best-effort; the verdict stands either way */
      }
    }
    return { name: opts.name, state: stale ? 'stale' : 'fresh', checkedAt };
  } catch {
    // Browser/context failure — environmental, not a session verdict.
    return { name: opts.name, state: 'unreachable', checkedAt };
  } finally {
    await session?.close();
  }
}

// ── MCP tool wrappers ─────────────────────────────────────────────────────────

const loginDefinition: Tool = {
  name: 'session_login',
  description:
    'Log into a site once and save the authenticated session (cookies + storage) to a named file ' +
    'for reuse in debugging and generated Playwright tests. ' +
    'For ANY login, use headed:true. A SEPARATE automation window opens and the human completes ' +
    'every step (password, 2FA, SSO, CAPTCHA) at their own pace. Do NOT probe the login form with ' +
    'browser_* tools to work out what kind of login it is. Just call session_login({headed:true}) ' +
    'and let the person handle it. The window opens with a second tab holding an "I\'m signed in, ' +
    'save it" button: the human logs in however the site needs (other sites, email links, 2FA) and ' +
    'presses it, and the session is saved then. Nothing guesses when a login is done. On the stdio ' +
    'surface there is no time limit; closing the window cancels. headed:true (or attach:true) is ' +
    'required: there is no unattended login, and credKeys/envFile (a stored password typed into the ' +
    'form) are retired and refused. Credentials never pass through the model: no argument takes a password ' +
    'or a 2FA code, and tokens are never echoed back. The saved session is the user\'s own cookies and ' +
    'storage, written owner-only (mode 600 on POSIX, an owner-only ACL on Windows) to the sessions ' +
    'folder on their disk. ' +
    'For a site fronted by Cloudflare/Turnstile or a similar human check, including one embedded in ' +
    'the login form (e.g. dash.cloudflare.com, chatgpt.com), use attach:true FROM THE START: the ' +
    'headed automation window is rejected by these checks. attach:true opens a real Chrome window ' +
    'and the session is harvested passively (no CDP driving during the solve). ' +
    'If a site rejects that fresh window but the user\'s everyday Chrome gets in, add ' +
    'profile:"system": it copies that Chrome profile\'s cookies into the capture, for ANY site, while ' +
    'that Chrome keeps running (profileDirectory picks a profile other than "Default"). "system" is ' +
    'accepted only on the local stdio surface, and saves only when the human presses the save button. ' +
    'If your own call is cut short while the human is still logging in, the capture KEEPS GOING and ' +
    'still saves; poll session_status({name}) to see it finish instead of starting a second login. ' +
    'To capture a CLEARED BOT WALL with NO login at all, use session_solve_challenge instead. ' +
    'To freeze a flow as a deterministic test suite that reuses this session, call ' +
    'session_scaffold_tests.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'A name for the saved session (file basename).' },
      loginUrl: { type: 'string', description: 'The login page URL.' },
      successSignal: {
        type: 'string',
        description:
          'Ignored. Accepted so older calls still validate: the human presses "I\'m signed in, save it" ' +
          'when the login is done.',
      },
      headed: {
        type: 'boolean',
        description:
          'Open a visible browser for the human to log in. Use this for ANY login, not just 2FA/SSO. ' +
          'A SEPARATE automation window opens. Complete the login there, not in your normal browser.',
      },
      attach: {
        type: 'boolean',
        description:
          'Capture by attaching to a plain, human-solved real Chrome (connectOverCDP) instead of a ' +
          'Playwright-driven browser. Use for Cloudflare/Turnstile-gated sites whose challenge loops ' +
          'under automation. A real Chrome window opens; the human clears the challenge, logs in and ' +
          'presses "I\'m signed in, save it" on its second tab, then the session is read out ' +
          'passively.',
      },
      profile: {
        type: 'string',
        description:
          'attach-mode Chrome profile. "dedicated" (default) = e2e-proof-mcp\'s OWN persistent profile ' +
          'for this session name, kept between logins so a site that walls a cold browser (Akamai, ' +
          'hCaptcha: eBay) sees the trust earned last time instead of a brand-new browser; never the ' +
          'user\'s Chrome. "temp" = fresh throwaway, deleted afterwards. ' +
          '"system" = copy one profile of the host\'s REAL Chrome (its cookies, prefs and Local State) ' +
          'into the driven profile, so whatever that browser has earned with the site (an existing ' +
          'login, a bot-wall clearance, a trusted-device cookie) carries into the capture, for ANY ' +
          'site that rejects a fresh profile. Chrome 136+ blocks the debug port on its default ' +
          'user-data-dir, hence a copy rather than driving it. Works while that Chrome is running; ' +
          'the export is auto-scoped to the login site\'s domain and the copy is deleted afterwards. ' +
          'It saves only when the human presses "I\'m signed in, ' +
          'save it". Or an explicit user-data-dir path, driven in place (that one must not be open in Chrome).',
      },
      profileDirectory: {
        type: 'string',
        description:
          'With profile:"system" only (stdio surface only): which of the real Chrome\'s profiles to copy, by its folder name ' +
          'inside the Chrome user-data-dir: "Default" (the default), "Profile 1", "Profile 2", ... — the ' +
          'last part of "Profile Path" on chrome://version in the profile that has the login. A single ' +
          'folder name only; paths are refused.',
      },
      timeoutMs: {
        type: 'number',
        description:
          'Optional timeout cap in ms. On the stdio surface, headed and attach modes wait indefinitely ' +
          'by default (the human takes as long as they need).',
      },
      credKeys: {
        type: 'object',
        description:
          'RETIRED: a call carrying it is refused. Auto-login from stored passwords is gone; capture the ' +
          'session with headed:true and let the human sign in.',
        properties: { user: { type: 'string' }, pass: { type: 'string' } },
      },
      envFile: {
        type: 'string',
        description: 'RETIRED with credKeys: a call carrying it is refused. Use headed:true.',
      },
      lease: LEASE_PROPERTY,
    },
    required: ['name', 'loginUrl'],
  },
};

/**
 * Names web_fetch saves its own bot-wall clearances under, and replays on every
 * fetch to that host without being asked. Reserved: a login saved under one would
 * be replayed the same way, which is exactly what naming a session is meant to gate.
 */
export const WALL_SESSION_PREFIX = 'wall-';

function reservedName(name: string): CallToolResult | undefined {
  // Case-folded: on macOS and Windows "Wall-x" and "wall-x" are the same file.
  if (!name.toLowerCase().startsWith(WALL_SESSION_PREFIX)) return undefined;
  return {
    content: [
      {
        type: 'text',
        text:
          `Error: "${WALL_SESSION_PREFIX}" names are reserved for the bot-wall clearances web_fetch saves ` +
          'and replays on its own. Pick another name.',
      },
    ],
    isError: true,
  };
}

/**
 * credKeys/envFile auto-login was retired on 2026-11-28 (every login is the human's,
 * in a window). The schema still accepts both, so the call reaches this text instead
 * of a validation error. Static on purpose: it names no key, no path from the call
 * and no value, and nothing reads any file to build it.
 */
export const CREDKEYS_RETIRED =
  'credKeys/envFile auto-login is retired: e2e-proof-mcp no longer types a stored password into a login ' +
  'form, so nothing was opened and nothing was read. Capture the session with ' +
  'session_login({name, loginUrl, headed:true}) instead: a separate window opens and the human signs in ' +
  'there (attach:true for a Cloudflare/Turnstile-gated site). If a secrets.env is still on disk ' +
  '(~/.config/e2e-proof-mcp/secrets.env, or %APPDATA%\\e2e-proof-mcp\\secrets.env on Windows), delete it ' +
  'yourself: it holds plaintext passwords, and no login uses it any more.';

/** A retired credKeys/envFile call, as a tool error. Checked first: nothing else about such a call matters. */
function retiredRefusal(args: Record<string, unknown>): CallToolResult | undefined {
  if (args.credKeys == null && args.envFile == null) return undefined;
  return { content: [{ type: 'text', text: `Error: ${CREDKEYS_RETIRED}` }], isError: true };
}

/** No human mode asked for. Checked after the name/lease/profile refusals, which say something more specific. */
function notHeadedRefusal(args: Record<string, unknown>): CallToolResult | undefined {
  if (args.headed || args.attach) return undefined;
  return { content: [{ type: 'text', text: `Error: ${NOT_HEADED}` }], isError: true };
}

async function loginHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  const refused = retiredRefusal(args) ?? refusal(args) ?? profileRefusal(args, ctx) ?? notHeadedRefusal(args);
  if (refused) return refused;
  const opts: LoginOptions = {
    name: String(args.name ?? ''),
    loginUrl: String(args.loginUrl ?? ''),
    headed: Boolean(args.headed),
    attach: Boolean(args.attach),
    profile: args.profile != null ? (String(args.profile) as LoginOptions['profile']) : undefined,
    profileDirectory: args.profileDirectory != null ? String(args.profileDirectory) : undefined,
    timeoutMs: args.timeoutMs != null ? Number(args.timeoutMs) : undefined,
    trust: ctx?.trust, // from the server, never from args; the engine re-checks 'system' against it
  };
  // Only the handler knows the SURFACE, so only the handler can grant an unbounded
  // wait; a missing ctx is an unknown surface, and an unknown surface is capped.
  const human = opts.headed === true || opts.attach === true;
  if (human) opts.wait = resolveHumanWait(opts.timeoutMs, ctx?.trust);
  return bindAndReport(await runCapture(opts, ctx, human), ctx, args);
}

/**
 * Run a capture with the two things a LONG human wait needs around it: a heartbeat
 * that keeps the client's idle timer from aborting the call, and a registry record
 * that makes the outcome recoverable even if the call is abandoned anyway.
 *
 * Shared by session_login and session_solve_challenge — the two tools that block on
 * a person — for the same reason bindAndReport is shared. It deliberately stops at
 * the LoginResult: binding stays the callers' single `return bindAndReport(...)`, so
 * there is still exactly one bind path and it is still visible in each handler.
 */
async function runCapture(
  opts: LoginOptions,
  ctx: ToolContext | undefined,
  human: boolean,
): Promise<LoginResult> {
  const mode = captureMode(opts);
  const rec = beginCapture(opts.name, mode);
  const stop = human ? startHeartbeat(ctx, `${mode} capture of "${opts.name}"`) : () => {};
  let result: LoginResult;
  try {
    // attach mode harvests a human-solved real Chrome (Cloudflare/Turnstile sites);
    // otherwise the standard Playwright-driven capture runs.
    result = opts.attach ? await sessionAttach(opts) : await sessionLogin(opts);
  } catch (err) {
    failCapture(rec); // never leave the record claiming a login is still under way
    throw err;
  } finally {
    stop();
  }
  endCapture(rec, result);
  return result;
}

/**
 * Refuse a capture up front: a reserved name (reservedName), or a `lease` that is not one: a malformed, never-issued
 * or already-ended token is the caller believing it holds a turn it does not, and
 * that is worth saying BEFORE a human spends minutes in a login window. A lease
 * that is live here may still lapse during the wait; bindAndReport handles that.
 */
/**
 * profile:"system" off the stdio surface, or a bad profileDirectory, is refused at
 * the handler, as a clean tool error, before any capture record or temp dir exists.
 * The surface check runs FIRST, so a refused caller never reaches a profile lookup.
 * resolveAttachProfile re-checks both in the engine; this is only the polite front door.
 */
function profileRefusal(args: Record<string, unknown>, ctx?: ToolContext): CallToolResult | undefined {
  // The handler hands the engine String(args.profile), so judge the same coerced value.
  const profile = args.profile != null ? String(args.profile) : undefined;
  const offSurface = systemProfileRefusal(profile, args.profileDirectory, ctx?.trust);
  if (offSurface) return { content: [{ type: 'text', text: `Error: ${offSurface}` }], isError: true };
  if (args.profileDirectory == null) return undefined;
  try {
    if (profile !== 'system')
      throw new Error('profileDirectory only applies with profile:"system" (it picks which real Chrome profile to copy)');
    validateProfileDirectory(defaultChromeUserDataDir(), args.profileDirectory);
    return undefined;
  } catch (err) {
    return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
  }
}

function refusal(args: Record<string, unknown>): CallToolResult | undefined {
  const reserved = reservedName(String(args.name ?? ''));
  if (reserved) return reserved;
  try {
    const lease = leaseArg(args);
    if (lease !== undefined) browserQueue.assertLive(lease);
    return undefined;
  } catch (err) {
    return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
  }
}

/**
 * Point the browser_* tools at a capture that just succeeded, then report it.
 *
 * Shared by session_login AND session_solve_challenge on purpose: both write the
 * same kind of storageState artifact into the same store, so both must leave the
 * interactive tools able to USE it. A cleared bot wall that browser_* cannot see
 * is exactly as useless as a login they cannot see — and two copies of this
 * logic would be two chances for the modes to drift apart.
 *
 * A bind failure never masquerades as a capture failure: the artifact is on disk
 * either way, so `ok` still reflects the capture and the bind problem is
 * reported alongside it.
 *
 * It is also the provenance boundary, the same way frameFetchResult is for
 * web_fetch: the JSON envelope is what this server wrote, and a `capturedDetail`
 * is pulled OUT of it and emitted as a fenced block after it. Pulled out, not
 * copied — leaving it in the envelope would ship the page's text unmarked and
 * fenced, which is worse than either alone. On the success path there is no
 * detail and the result is a single JSON document exactly as before.
 */
async function bindAndReport(
  result: LoginResult,
  ctx: ToolContext | undefined,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  let boundTo: string | undefined;
  let bindError: string | undefined;
  // Read here, not before the capture: whether the lease is still live is a
  // question about NOW. refusal() already turned away a malformed one.
  const lease = leaseArg(args);
  if (result.ok) {
    try {
      // The bind queues like any rebind; the capture before it never did, so a
      // human login of any length holds nobody up. Two things are deliberately
      // dropped from the turn. The lease, if it lapsed during the human wait: the
      // bind then just waits its turn, which is what a lapsed turn means. And the
      // abort signal: a login finishes and saves after the client gave up on the
      // call (session_status recovers it), and it must still bind then.
      await bindSession(result.name, {
        ...queueTurn(ctx, `rebind to "${result.name}"`, browserQueue.isLive(lease) ? lease : undefined),
        signal: undefined,
      });
      boundTo = result.name;
    } catch (err) {
      bindError = err instanceof Error ? err.message : String(err);
    }
  }
  const { capturedDetail, capturedSource, ...envelope } = result;
  const text = JSON.stringify({ ...envelope, boundTo, bindError }, null, 2);
  return {
    content: [
      {
        type: 'text',
        text: capturedDetail
          ? `${text}\n${wrapUntrusted(capturedDetail, capturedSource ?? '')}`
          : text,
      },
    ],
    isError: !result.ok,
  };
}

const attachDefinition: Tool = {
  name: 'session_attach',
  description:
    'Point the browser_* tools at a login captured earlier (by name), so interactive browsing runs ' +
    'authenticated — the way to reuse a session in a LATER run without logging in again. ' +
    'It opens no window and asks no one to log in: it loads a storageState file already saved on this ' +
    'machine (by session_login, session_solve_challenge, or web_fetch\'s own wall-* bot-wall ' +
    'clearances) into a new headless browser, and refuses a name with no saved file. ' +
    'session_login already does this for the session it captures; use this to switch between saved ' +
    'sessions, or to re-bind after a server restart. Pass name:null to drop back to the anonymous profile. ' +
    'Rebinding swaps the browser underneath any open page, so re-navigate afterwards. The binding ' +
    `outlives the browser: after ${Math.round(idleMs() / 60_000)} min idle the browser closes, and the next browser_* call relaunches ` +
    'it with the same session (open tabs are gone; re-navigate). ' +
    'The rebind waits its turn in the browser queue, so it never lands in the middle of another ' +
    "caller's browser_* call or leased turn; pass your own lease to rebind inside your turn.",
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: ['string', 'null'],
        description: 'Saved session name to bind, or null to unbind and browse anonymously.',
      },
      lease: LEASE_PROPERTY,
    },
    required: ['name'],
  },
};

async function attachHandler(args: Record<string, unknown>, ctx?: ToolContext): Promise<CallToolResult> {
  const name = args.name == null ? null : String(args.name);
  try {
    const { session } = await bindSession(name, queueTurn(ctx, 'session_attach rebind', leaseArg(args)));
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              boundTo: session,
              note: session
                ? 'browser_* are now authenticated as this session; re-navigate to pick it up'
                : 'browser_* are now anonymous',
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
      isError: true,
    };
  }
}

const statusDefinition: Tool = {
  name: 'session_status',
  description:
    'Ask what a saved session covers, before spending a login on access you may already have. ' +
    'OMIT probeUrl for an instant OFFLINE check of the stored artifact — no browser, no network: ' +
    'reports whether the named session exists ("present" / "missing"), which registrable domains and ' +
    'origins it carries identity for, and when its login cookies expire (bot-manager and analytics cookies ' +
    'do not count). Use it first when you are about ' +
    'to propose a headed session_login: if the domains already cover your target, just call ' +
    'web_fetch({url, session}) or session_attach({name}) instead. ' +
    'PASS probeUrl to additionally live-probe an authenticated route; that reports fresh / stale / ' +
    'missing / unreachable. "unreachable" means the probe itself failed (app down, network error) — ' +
    'the session may still be fine, so fix reachability instead of re-logging-in; walled:true means a ' +
    'bot wall answered the probe. ' +
    'It ALSO reports a capture this server is still running for that name, and whether it finished and ' +
    'saved: if a session_login call of yours was cut short while the human was mid-login, poll this ' +
    'instead of starting a second one. The login keeps going and still saves. ' +
    'Cookie values are never returned by either mode.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The saved session name.' },
      probeUrl: {
        type: 'string',
        description:
          'OPTIONAL. An authenticated route to live-probe. Omit it for the offline artifact check ' +
          '(exists / covered domains / login expiry) with no browser launch.',
      },
      loginIndicator: { type: 'string', description: 'A selector/URL substring that means "logged out".' },
    },
    required: ['name'],
  },
};

async function statusHandler(args: Record<string, unknown>): Promise<CallToolResult> {
  // A blank or whitespace probeUrl is NOT a probe target — coerce it to absent
  // here so the offline branch is chosen, not a live probe that must fail.
  const probeUrl = typeof args.probeUrl === 'string' ? args.probeUrl.trim() : '';
  const result = await sessionStatus({
    name: String(args.name ?? ''),
    probeUrl: probeUrl || undefined,
    loginIndicator: args.loginIndicator ? String(args.loginIndicator) : undefined,
  });
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}

// ── session_solve_challenge ───────────────────────────────────────────────────
// A separate FRONT DOOR over the same capture engine (sessionAttach) and the same
// wall predicate (wallUp). It exists because the two jobs read nothing alike to a
// caller — "log in" wants credentials and a success marker, "clear this wall" wants
// neither and would have to document them as ignored. The IMPLEMENTATION is shared
// on purpose: a second copy of the capture logic, or a second idea of what a wall
// is, is exactly the drift this split must not introduce.

const solveChallengeDefinition: Tool = {
  name: 'session_solve_challenge',
  description:
    'Get past a CAPTCHA / bot wall (Cloudflare, Turnstile, DataDome) by having the human solve it ' +
    'ONCE, then save the cleared session for reuse — the no-login counterpart to session_login. ' +
    'A real Chrome window opens on the user\'s screen on the walled page; the person solves the ' +
    'challenge there themselves and stays put; no credential passes through the model; ' +
    'the cleared session is harvested passively (never CDP-driven during the solve, which is what ' +
    'makes a managed challenge loop forever) and written to an owner-only storageState file (mode 600 ' +
    'on POSIX, an owner-only ACL on Windows) in the user\'s own sessions folder. Reuse it ' +
    'with web_fetch({url, session}) to read a page that is otherwise unreachable. NOTE the artifact ' +
    'is SHORT-LIVED — a clearance cookie lasts minutes, not days; the result reports expiresAt, and ' +
    'session_status cannot detect this kind of expiry. If a fresh profile keeps getting hard-' +
    'challenged, retry with profile:"system" to ride your real browser\'s established trust (it works ' +
    'while that Chrome is running; stdio surface only). With "system" nothing is harvested passively: ' +
    'the window gets an "I\'m signed in, save it" tab and the session saves only when the human presses it.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'A name for the saved session (file basename).' },
      url: { type: 'string', description: 'The walled page to open and clear.' },
      profile: {
        type: 'string',
        description:
          '"temp" (default) = fresh throwaway profile, fine for soft walls. "system" = copy one profile ' +
          "of the host's REAL Chrome (cookies, prefs, Local State) into the driven profile so whatever " +
          'that browser has earned with the site carries past a HARD wall. Works while that Chrome is ' +
          'running; the export is auto-scoped to the site\'s domain and the copy is deleted afterwards. ' +
          'Never saved passively: the human must press ' +
          '"I\'m signed in, save it" in the window. Or an explicit user-data-dir path, driven in place (that one must not be open in Chrome).',
      },
      profileDirectory: {
        type: 'string',
        description:
          'With profile:"system" only (stdio surface only): which of the real Chrome\'s profiles to copy, by its folder name ' +
          'inside the Chrome user-data-dir: "Default" (the default), "Profile 1", "Profile 2", ... — the ' +
          'last part of "Profile Path" on chrome://version in the profile that has the login. A single ' +
          'folder name only; paths are refused.',
      },
      timeoutMs: {
        type: 'number',
        description:
          'Optional timeout cap in ms. On the stdio surface the default is no limit (the human takes ' +
          'as long as they need to clear the challenge).',
      },
      lease: LEASE_PROPERTY,
    },
    required: ['name', 'url'],
  },
};

/**
 * Delegates to the SAME engine session_login's attach mode uses — only the
 * completion predicate differs, and that difference lives in sessionAttach. The
 * human wait, its heartbeat and its capture record come from the same runCapture,
 * so a CAPTCHA solve gets exactly the patience a login does.
 *
 * Same binding as a login: clearing a wall is only worth doing if the tools that hit
 * the wall can then get past it. Note the clearance is short-lived (see
 * clearanceSummary's expiresAt) — the bind lasts as long as the cookies do.
 */
async function solveChallengeHandler(
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<CallToolResult> {
  const refused = refusal(args) ?? profileRefusal(args, ctx);
  if (refused) return refused;
  return bindAndReport(
    await solveChallenge(
      String(args.name ?? ''),
      String(args.url ?? ''),
      ctx,
      args.profile != null ? (String(args.profile) as LoginOptions['profile']) : undefined,
      args.timeoutMs != null ? Number(args.timeoutMs) : undefined,
      args.profileDirectory != null ? String(args.profileDirectory) : undefined,
    ), ctx, args);
}

/**
 * The capture behind session_solve_challenge, without the bind. web_fetch calls it
 * directly when it lands on a wall, so the human gets the same window whether an
 * agent asked for the solve or a fetch ran into the wall. The patience differs:
 * web_fetch passes its own `timeoutMs` and no `progress`, because nobody asked it
 * to wait for a person (see fetchUrl). web_fetch does not bind: swapping the
 * browser under someone's open browser_* pages is not something a fetch should do
 * as a side effect.
 */
export function solveChallenge(
  name: string,
  url: string,
  ctx?: ToolContext,
  profile?: LoginOptions['profile'],
  timeoutMs?: number,
  profileDirectory?: string,
  // web_fetch only (O4): the host's `wall-<host>` identity profile; never a tool argument.
  // and the human-harvest rung (O5): read the cleared page before the window closes.
  internal: { identity?: string; harvest?: boolean; quiet?: QuietWindow } = {},
): Promise<LoginResult> {
  return runCapture(
    {
      name,
      loginUrl: url,
      challenge: true,
      attach: true,
      profile,
      profileDirectory,
      ...(internal.identity ? { identity: internal.identity } : {}),
      ...(internal.harvest ? { harvest: true } : {}),
      ...(internal.quiet ? { quiet: internal.quiet } : {}),
      timeoutMs,
      trust: ctx?.trust, // the engine refuses profile:'system' unless this is 'stdio'
      // Always human-present: the whole point is a person clearing the wall by hand.
      wait: resolveHumanWait(timeoutMs, ctx?.trust),
    },
    ctx,
    true,
  );
}

export const sessionLoginTool = { definition: loginDefinition, handler: loginHandler };
export const sessionStatusTool = { definition: statusDefinition, handler: statusHandler };
export const sessionSolveChallengeTool = { definition: solveChallengeDefinition, handler: solveChallengeHandler };
export const sessionAttachTool = { definition: attachDefinition, handler: attachHandler };
