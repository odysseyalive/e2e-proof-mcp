/**
 * wall-ladder.ts — what web_fetch may still try on a walled host and kind of path,
 * and what it learned from each try (DESIGN botwall-research-20261203 §6, §7).
 *
 * fetchUrl (src/tools/web-fetch.ts) walks the ladder; this file is the part that
 * reads and writes the learned store (src/wall-rules.ts): the gate a fetch passes
 * before it sends anything, the budget it reserves before each render and window,
 * and the outcome it records after. Every write happens under the host's lock, read
 * fresh from disk: several stdio servers can share one machine.
 *
 * The user, 2026-12-03: "there should not be an endless loop of retrying fixes.
 * There does need to be a time where we call it quits and ask the user to submit a
 * bug report." A key that has used every correction is `exhausted`: for 7 days, or
 * until the fingerprint key changes (a new server version, browser or rules), fetchUrl
 * returns at once with NO request and NO window (Q5, user-decided).
 *
 * Only enumerated labels, timestamps, the host and the path shape are stored.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WALL_VENDOR_LABELS } from './extract.js';
import { BROWSER_CHANNEL, CHROME_MAJOR } from './stealth.js';
import { canonicalHost, keyPath, legacyRefusalAt, REFUSAL_TTL_MS, refusalKey, type RefusalKey } from './wall-refusals.js';
import {
  DAY_MS,
  HUMAN_RUNGS,
  IDENTITY_AFTER_WALLS,
  effectiveRule,
  checkHostState,
  emptyKeyState,
  learnedDir,
  learnedPath,
  addLanding,
  readHostState,
  readLandings,
  rulesHash,
  takeAttempt,
  takeWindow,
  updateHostState,
  type AdviceId,
  type ExhaustReason,
  type Exhausted,
  type HostState,
  type KeyState,
  type RuleSet,
  type RungId,
  type WallClass,
} from './wall-rules.js';

/** How long an exhausted key stays exhausted, and a learned policy holds: the legacy record's week. */
export const EXHAUSTED_TTL_MS = REFUSAL_TTL_MS;
/** A rate limit rests at least this long, whatever Retry-After says. */
export const MIN_RATE_COOLDOWN_MS = 60_000;
/** And at most this long. */
export const MAX_RATE_COOLDOWN_MS = DAY_MS;
/**
 * This many rate-limit answers for one key in a row exhaust it (`rate-limited`). In a
 * row: no `ok` read between, and each came at most a day after the previous answer's
 * rest ended (its Retry-After cooldown, 60 s to 24 h). So a site whose Retry-After is
 * 12 h or a full day still ends in "exhausted" on the third answer, at most about 3
 * days in; answers more than a day apart after their rests are separate runs.
 * Waiting is the only answer to a rate limit (DESIGN §5), and three waits that each
 * ended in another refusal say waiting is not working: the user, 2026-12-03, "there
 * should not be an endless loop of retrying fixes". Three, as the day allows at most
 * 2 windows and 12 renders a key (§7.1): it stops well inside them.
 */
export const RATE_LIMITS_TO_EXHAUST = 3;

let version: string | undefined;
/** This server's version, from its package.json (fixed for the life of the process). */
export function serverVersion(): string {
  if (version === undefined) {
    try {
      const pkg = path.resolve(fileURLToPath(import.meta.url), '..', '..', 'package.json');
      const v = (JSON.parse(fs.readFileSync(pkg, 'utf8')) as { version?: unknown }).version;
      version = typeof v === 'string' ? v : 'unknown';
    } catch {
      version = 'unknown';
    }
  }
  return version;
}

/** The browser web_fetch renders with: Google Chrome, or the bundled headless shell. */
export function browserKind(): 'chrome' | 'chromium-shell' {
  return BROWSER_CHANNEL === 'chrome' ? 'chrome' : 'chromium-shell';
}

/**
 * The fingerprint key (DESIGN §6.3): a hash of the server version, the browser kind,
 * Chrome's major version and the effective rules. What was learned under another key
 * (a winner, a policy, exhausted) no longer counts: "a fix was shipped" is exactly
 * what should end an exhausted state.
 */
export function fingerprintKey(set: RuleSet): string {
  return crypto
    .createHash('sha256')
    .update([serverVersion(), browserKind(), String(CHROME_MAJOR), rulesHash(set)].join('|'))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The learned store's key: refusalKey's host and path shape, with the port when it is
 * not the scheme's default. A dev server that walls on one port never locks another.
 * (The legacy record, read only, stays keyed by hostname as it was written.)
 */
export function wallKeyOf(url: string): RefusalKey | undefined {
  const key = refusalKey(url);
  if (!key) return undefined;
  const port = new URL(url).port;
  return port ? { host: `${key.host}:${port}`, shape: key.shape } : key;
}

/**
 * The shape a learned `policy` is kept under (the O2 review's 3g). A data path keeps
 * refusalKey's host-wide `*.<ext>`: a bot manager refuses those wholesale. Any other
 * path is narrowed to its first two segments, so one refused page (a private
 * subreddit, `/r/private/`) never marks the host's other `/r/` pages as policy.
 */
export function policyShape(url: string): string | undefined {
  const key = refusalKey(url);
  if (!key) return undefined;
  if (key.shape.startsWith('*.') || key.shape === '/') return key.shape;
  const segs = keyPath(new URL(url).pathname).split('/').filter(Boolean);
  const second = segs[1]?.toLowerCase().slice(0, 64);
  return second && segs.length >= 2 ? `${key.shape}${second}/` : key.shape;
}

export type Gate =
  | { kind: 'policy'; source: 'rule' | 'learned' | 'legacy'; advice?: AdviceId }
  | { kind: 'exhausted'; exhausted: Exhausted }
  | { kind: 'cooldown'; until: number; cls?: WallClass; noWindow?: boolean }
  /** `known`: this key has walled before (it has state); `corrupt`: its file could not be read. */
  | {
      kind: 'open';
      known: boolean;
      corrupt: boolean;
      winner?: RungId;
      failures: Partial<Record<RungId, number>>;
      /** wall_rules `pin` for this key (a user rule's pin wins over it). */
      pin?: RungId;
      /** wall_rules `disable` for this host: one plain render, no correction and no window. */
      disabled?: boolean;
    };

/**
 * What a fetch of this URL may do before it sends anything. Read from disk, never
 * memory. A user `class: "auto"` overrides a shipped or learned policy; a user or
 * shipped `class: "policy"` is a policy whatever was learned.
 */
export function gateFor(url: string, now: number, set: RuleSet, fp: string): Gate {
  const key = wallKeyOf(url);
  if (!key) return { kind: 'open', known: false, corrupt: false, failures: {} };
  const rule = effectiveRule(set, url);
  if (rule.class === 'policy') return { kind: 'policy', source: 'rule', advice: rule.advice };
  const userAuto = rule.class === 'auto' && rule.classFrom === 'user';
  const read = readHostState(key.host, now, WALL_VENDOR_LABELS);
  const state = read.corrupt ? undefined : read.state;
  const k = state?.keys[key.shape];
  const ex = k?.exhausted;
  if (ex && ex.since <= now && now < ex.until && ex.fp === fp) return { kind: 'exhausted', exhausted: ex };
  if (!userAuto) {
    const ps = policyShape(url);
    const p = (ps && state?.keys[ps]?.policy) || k?.policy;
    if (p && p.since <= now && now < p.until && p.fp === fp) return { kind: 'policy', source: 'learned' };
    if (legacyRefusalAt(url, now) !== undefined) return { kind: 'policy', source: 'legacy' };
  }
  if (k?.cooldownUntil !== undefined && now < k.cooldownUntil) {
    return { kind: 'cooldown', until: k.cooldownUntil, cls: k.lastClass, noWindow: k.failedPassAt !== undefined };
  }
  const w = k?.winner;
  return {
    kind: 'open',
    known: read.corrupt || Boolean(k),
    corrupt: read.corrupt,
    failures: { ...(k?.failures ?? {}) },
    ...(k?.pin ? { pin: k.pin } : {}),
    ...(state?.disabled !== undefined ? { disabled: true } : {}),
    ...(w && w.fp === fp && now - w.at < 14 * DAY_MS ? { winner: w.rung } : {}),
  };
}

/** Reserve one render of a known-walled key. 'spent' when its day's budget is used; 'closed' when the store failed closed. */
export function reserveRender(host: string, shape: string, now: number, cap: number): 'ok' | 'spent' | 'closed' {
  const r = updateHostState(host, now, (s) => takeAttempt(s, shape, now, cap), WALL_VENDOR_LABELS);
  return !r.ok ? 'closed' : r.value ? 'ok' : 'spent';
}

/**
 * A redirect of some render landed on a key already stopped (O10, the user's "check after,
 * not before"): recorded for wall_rules list (`landings`), and nothing else. The user's
 * decision: it spends no budget, and it never touches `attempts`, the `until`, the cooldown
 * or the class, so another site's pages can never extend or re-trigger a key's stop. Kept in
 * its own file (wall-rules.ts landingsPath), never the learned one an older server reads. Only a
 * key the learned store already holds gets the record (an exhausted, learned policy or
 * cooldown key; a policy from a wall rule or a legacy record has no learned key): no file
 * and no key is created.
 */
export function recordLanding(url: string, g: Gate, now: number): void {
  if (g.kind === 'open' || (g.kind === 'policy' && g.source !== 'learned')) return;
  const key = wallKeyOf(url);
  if (!key) return;
  const read = readHostState(key.host, now, WALL_VENDOR_LABELS);
  if (read.corrupt) return;
  // A learned policy may be held under the wider policy shape (gateFor reads it first).
  const ps = g.kind === 'policy' ? policyShape(url) : undefined;
  const shape = ps && read.state.keys[ps]?.policy ? ps : key.shape;
  if (Object.hasOwn(read.state.keys, shape)) addLanding(key.host, shape, now);
}

/**
 * Give back a render reserved at `at` that came back NOT walled (content, a 404, a
 * login, an unreachable host): the day's budget counts walled renders only, so a key
 * that walled once and now reads is never starved by its own good reads.
 */
export function releaseRender(host: string, shape: string, at: number, now: number): void {
  updateHostState(
    host,
    now,
    (s) => {
      const k = s.keys[shape];
      const i = k ? k.attempts.lastIndexOf(at) : -1;
      if (k && i >= 0) k.attempts.splice(i, 1);
    },
    WALL_VENDOR_LABELS,
  );
}

/** When this host (and port) last had a walled render, from its learned file; undefined when it never has. */
export function lastWalledRenderAt(host: string, now: number): number | undefined {
  const read = readHostState(host, now, WALL_VENDOR_LABELS);
  return read.corrupt ? undefined : read.state.lastRenderAt;
}

/** Reserve one human window for the host. False when the day's budget is used or the store failed closed. */
export function reserveWindow(host: string, now: number, cap: number): boolean {
  const r = updateHostState(host, now, (s) => takeWindow(s, now, cap), WALL_VENDOR_LABELS);
  return r.ok && r.value;
}

/**
 * Give back a window reserved at `at` that ran out with nobody having touched it. The
 * budget bounds how often a person is asked, and a page nobody got to must not end up
 * exhausted for a week. The key's own render budget still bounds the retries.
 */
export function releaseWindow(host: string, at: number, now: number): void {
  updateHostState(
    host,
    now,
    (s) => {
      const i = s.windows.lastIndexOf(at);
      if (i >= 0) s.windows.splice(i, 1);
    },
    WALL_VENDOR_LABELS,
  );
}

/** Whether the host's window budget is spent (a read; reserves nothing). Fails closed. */
export function windowsSpent(host: string, now: number, cap: number): boolean {
  const read = readHostState(host, now, WALL_VENDOR_LABELS);
  if (read.corrupt) return true;
  return read.state.windows.filter((t) => now - t < DAY_MS).length >= cap;
}

/** When the oldest render in the key's rolling day ages out (the soonest a render frees up). */
export function attemptsFreeAt(host: string, shape: string, now: number): number {
  const read = readHostState(host, now, WALL_VENDOR_LABELS);
  const attempts = read.corrupt ? [] : (read.state.keys[shape]?.attempts ?? []).filter((t) => now - t < DAY_MS);
  return attempts.length ? Math.min(...attempts) + DAY_MS : now + MIN_RATE_COOLDOWN_MS;
}

/**
 * A render of this key came back walled: mark the rung failed and the class seen.
 * `countAttempt` for a render that was not reserved first (a key's first wall: no
 * file is written for a host until it walls, since the host list is history). A
 * winner that fails twice in a row is cleared (DESIGN §6.3, demote).
 */
export function recordWall(
  host: string,
  shape: string,
  now: number,
  cls: WallClass,
  rung: RungId,
  countAttempt: boolean,
  seen: { status?: number; cfMitigated?: boolean } = {},
): void {
  updateHostState(
    host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      if (countAttempt) k.attempts.push(now);
      // What wall_report says about the wall: an HTTP status in range, and cf-mitigated as yes/no.
      if (Number.isInteger(seen.status) && (seen.status as number) >= 100 && (seen.status as number) <= 599) k.lastStatus = seen.status;
      if (typeof seen.cfMitigated === 'boolean') k.cfMitigated = seen.cfMitigated;
      k.failures[rung] = now;
      k.lastClass = cls;
      s.lastRenderAt = now;
      if (k.winner?.rung === rung) {
        k.winnerMisses = (k.winnerMisses ?? 0) + 1;
        if (k.winnerMisses >= 2) {
          delete k.winner;
          delete k.winnerMisses;
        }
      }
    },
    WALL_VENDOR_LABELS,
  );
}

/**
 * One fetch of this host met a wall (O4): counted once per fetch, whatever rungs it
 * then tried, in the HOSTNAME's file (an identity is per hostname, as a clearance
 * cookie is). The IDENTITY_AFTER_WALLS-th sets the learned identity flag.
 */
export function noteWalledFetch(hostname: string, now: number): void {
  updateHostState(
    hostname,
    now,
    (s) => {
      if (s.identity !== undefined) return;
      s.walls = Math.min(IDENTITY_AFTER_WALLS, (s.walls ?? 0) + 1);
      if (s.walls >= IDENTITY_AFTER_WALLS) s.identity = now;
    },
    WALL_VENDOR_LABELS,
  );
}

/**
 * Whether a host has its own browser identity (DESIGN §8): a rule says
 * `identity: "host"` for this URL, or the learned store has seen the host wall
 * IDENTITY_AFTER_WALLS times. An unreadable learned file is no identity: the
 * throwaway profile is the safe side.
 */
export function isIdentityHost(set: RuleSet, url: string, now: number): boolean {
  if (effectiveRule(set, url).identity === 'host') return true;
  let hostname: string;
  try {
    hostname = canonicalHost(new URL(url).hostname);
  } catch {
    return false;
  }
  if (!hostname) return false;
  const read = readHostState(hostname, now, WALL_VENDOR_LABELS);
  return !read.corrupt && read.state.identity !== undefined;
}

/**
 * A rung read the page. Recorded only for a host that already has state: a host
 * that never walled gets no file at all.
 */
export function recordSuccess(host: string, shape: string, now: number, rung: RungId, fp: string): void {
  if (!fs.existsSync(learnedPath(host))) return;
  updateHostState(
    host,
    now,
    (s) => {
      const k = s.keys[shape];
      if (!k) return;
      k.winner = { rung, at: now, fp };
      delete k.winnerMisses;
      delete k.rateStreak;
      delete k.failures[rung];
      delete k.lastClass;
    },
    WALL_VENDOR_LABELS,
  );
}

/**
 * An `ok` read of a key that answered rate limits before (a read with no winner to
 * record: a plain read by a clearance's name, or a disabled host): the streak ends.
 */
export function endRateStreak(host: string, shape: string, now: number): void {
  if (!fs.existsSync(learnedPath(host))) return;
  updateHostState(
    host,
    now,
    (s) => {
      if (s.keys[shape]) delete s.keys[shape].rateStreak;
    },
    WALL_VENDOR_LABELS,
  );
}

/**
 * The one place a rate-limit answer is recorded (an HTTP 429, a Retry-After, a 503
 * with no wall markers, or a window whose real Chrome got a 429): the key rests until
 * `until`, the answer extends the key's run (RATE_LIMITS_TO_EXHAUST) or starts a new
 * one, and the HTTP status is kept for wall_report. The RATE_LIMITS_TO_EXHAUST-th in a
 * row exhausts the key (`rate-limited`): the same result as any other exhausted key. A store that
 * cannot be written records nothing and returns the rest alone, as setCooldown does.
 */
export function recordRateLimit(
  host: string,
  shape: string,
  now: number,
  until: number,
  fp: string,
  status?: number,
): { until: number; exhausted?: Exhausted } {
  const r = updateHostState(
    host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      k.cooldownUntil = Math.max(k.cooldownUntil ?? 0, until);
      k.lastClass = 'rate-limit';
      if (Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599) k.lastStatus = status;
      const run = k.rateStreak;
      const inRow = run !== undefined && run.lastAt <= now && now - run.lastUntil <= DAY_MS;
      k.rateStreak = { count: inRow ? Math.min(99, run.count + 1) : 1, lastAt: now, lastUntil: Math.max(until, now) };
      if (k.exhausted && k.exhausted.fp === fp && k.exhausted.since <= now && now < k.exhausted.until) return k.exhausted;
      if (k.rateStreak.count < RATE_LIMITS_TO_EXHAUST) return undefined;
      const ex: Exhausted = { since: now, until: now + EXHAUSTED_TTL_MS, fp, cls: 'rate-limit', reason: 'rate-limited' };
      k.exhausted = ex;
      return ex;
    },
    WALL_VENDOR_LABELS,
  );
  return r.ok && r.value ? { until, exhausted: r.value } : { until };
}

/** Rest a key until `until`. */
export function setCooldown(host: string, shape: string, now: number, until: number, cls: WallClass): number {
  updateHostState(
    host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      k.cooldownUntil = Math.max(k.cooldownUntil ?? 0, until);
      k.lastClass = cls;
    },
    WALL_VENDOR_LABELS,
  );
  return until;
}

/**
 * How long a rate limit rests a key: Retry-After (delta-seconds or an HTTP date),
 * never under a minute and never over a day. The header is the site's, so anything
 * that does not parse is the minimum; only this number, never the header, reaches text.
 */
export function rateCooldownMs(retryAfter: string | undefined, now: number): number {
  let ms = 0;
  const v = (retryAfter ?? '').trim();
  if (/^\d{1,9}$/.test(v)) ms = Number(v) * 1000;
  else if (v) {
    const at = Date.parse(v);
    if (Number.isFinite(at)) ms = at - now;
  }
  return Math.min(MAX_RATE_COOLDOWN_MS, Math.max(MIN_RATE_COOLDOWN_MS, ms));
}

/**
 * A full pass failed and no window is possible (no display). The first time, the key
 * rests for `cooldownMs` and 'rest' is returned; a second failed pass after that rest
 * returns 'exhaust'. Fails closed: a store that cannot be written exhausts.
 */
export function failedPassNoWindow(host: string, shape: string, now: number, cooldownMs: number): { next: 'rest'; until: number } | { next: 'exhaust' } {
  const r = updateHostState(
    host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      if (k.failedPassAt !== undefined && k.failedPassAt < now) return { next: 'exhaust' as const };
      k.failedPassAt = now;
      k.cooldownUntil = now + cooldownMs;
      return { next: 'rest' as const, until: now + cooldownMs };
    },
    WALL_VENDOR_LABELS,
  );
  return r.ok ? r.value : { next: 'exhaust' };
}

/** The real Chrome was refused too: this kind of path is the site's policy, for a week. */
export function setPolicy(url: string, now: number, fp: string): void {
  const key = wallKeyOf(url);
  const shape = policyShape(url);
  if (!key || !shape) return;
  updateHostState(
    key.host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      k.policy = { since: now, until: now + EXHAUSTED_TTL_MS, fp };
      k.lastClass = 'policy';
    },
    WALL_VENDOR_LABELS,
  );
}

/**
 * Mark a key exhausted and return what was stored: the result every later fetch
 * returns is built from this alone, so it is the same every time. When the store
 * cannot be written (it failed closed), the same value is still returned for this
 * call.
 */
export function setExhausted(
  host: string,
  shape: string,
  now: number,
  fp: string,
  cls: WallClass,
  reason: ExhaustReason,
  vendor?: string,
): Exhausted {
  const ex: Exhausted = { since: now, until: now + EXHAUSTED_TTL_MS, fp, cls, reason };
  if (vendor && WALL_VENDOR_LABELS.includes(vendor)) ex.vendor = vendor;
  const r = updateHostState(
    host,
    now,
    (s) => {
      const k = (s.keys[shape] ??= emptyKeyState());
      // Already exhausted under this key (a concurrent fetch got there first): keep that one.
      if (k.exhausted && k.exhausted.fp === fp && now < k.exhausted.until) return k.exhausted;
      k.exhausted = ex;
      k.lastClass = cls;
      return ex;
    },
    WALL_VENDOR_LABELS,
  );
  return r.ok ? r.value : ex;
}

const CLASS_PHRASE: Record<WallClass, string> = {
  policy: '"blocked" anonymous API policy',
  'rate-limit': '"429" rate limit',
  challenge: '"bot challenge" captcha',
  fingerprint: '"bot detection" fingerprint',
  'unknown-wall': '"bot wall" blocked',
};

/**
 * The web search the agent must run before asking for a bug report (DESIGN §7.3, §9):
 * built from enumerated labels and the host only, never the path or the query.
 */
export function searchQueryFor(host: string, cls: WallClass, vendor?: string): string {
  const who = vendor && WALL_VENDOR_LABELS.includes(vendor) ? `"${vendor}" ` : '';
  return `${who}${CLASS_PHRASE[cls]} ${host} headless Chrome Playwright refused after clearance`;
}

/**
 * Rungs that are enumerated but cannot run in this build: `new-headless` (O2 (d),
 * deferred until it is measured on a host without Chrome). The walk skips it; a pin
 * on it is read as baseline. `human-harvest` (O5) is a human rung: it runs inside the
 * window's capture, never in the walk.
 */
export const UNAVAILABLE_RUNGS: readonly RungId[] = ['new-headless'];

export interface RungHost {
  /** This host has a GPU headless Chrome can render WebGL on (stealth.ts usableGpu). */
  usableGpu: boolean;
  /** Every launch already has the GPU (E2E_PROOF_MCP_GPU=1, hostGpu): baseline is the gpu rung. */
  globalGpu: boolean;
  /** A user rule writes headers for this host and path. */
  hasHeaders: boolean;
  /** A rule's `gpu: false` turns the gpu rung off for this host or path. */
  gpuAllowed: boolean;
  /**
   * The `solve-profile` rung (O4): this is an identity host whose `wall-<host>`
   * profile exists and no Chrome holds it (one Chrome per profile dir; an open
   * solve window holds it). Optional, so a caller that never has one says nothing.
   */
  identityProfile?: boolean;
  /** `headed-virtual` (O5): Linux with an Xvfb on PATH (src/xvfb.ts findXvfb). Never the user's display. */
  virtualDisplay?: boolean;
}

/** Whether a rung can run here. `human-window` is the human phase's, so it is never an automatic rung. */
export function rungAvailable(id: RungId, host: RungHost): boolean {
  if (id === 'baseline') return true;
  if (id === 'host-headers') return host.hasHeaders;
  if (id === 'gpu') return host.gpuAllowed && host.usableGpu && !host.globalGpu;
  if (id === 'solve-profile') return host.identityProfile === true;
  // The same identity profile, headed on a private Xvfb: unavailable while the profile is held.
  if (id === 'headed-virtual') return host.identityProfile === true && host.virtualDisplay === true;
  return false;
}

/**
 * The automatic renders one fetch may make, in order (DESIGN §6.2). The first is
 * the probe: the learned winner when it is still good (same fingerprint key, under
 * 14 days, available), else baseline; it always runs. The rest follow the ladder,
 * skipping human rungs, rungs not available here and rungs that failed for this key
 * in the last 24 h. `host-headers` goes right after baseline when a user rule writes
 * headers. A user `pin` is the only render.
 */
export function walkOrder(
  ladder: readonly RungId[],
  o: { winner?: RungId; pin?: RungId; failures: Partial<Record<RungId, number>>; now: number; available: (id: RungId) => boolean },
): RungId[] {
  const auto = ladder.filter((r) => !HUMAN_RUNGS.includes(r) && r !== 'human-window');
  if (o.available('host-headers') && !auto.includes('host-headers')) auto.splice(auto.indexOf('baseline') + 1, 0, 'host-headers');
  if (o.pin) return [auto.includes(o.pin) || o.pin === 'host-headers' ? (o.available(o.pin) ? o.pin : 'baseline') : 'baseline'];
  const first = o.winner && auto.includes(o.winner) && o.available(o.winner) ? o.winner : 'baseline';
  const failedRecently = (r: RungId) => {
    const at = o.failures[r];
    return at !== undefined && o.now - at < DAY_MS;
  };
  return [first, ...auto.filter((r) => r !== first && o.available(r) && !failedRecently(r))];
}

/** Automatic rungs one fetch may try after its first render: half for an `unknown-wall` (DESIGN §5). */
export function autoRungBudget(cls: WallClass, autoRungsPerFetch: number): number {
  return cls === 'unknown-wall' ? Math.floor(autoRungsPerFetch / 2) : autoRungsPerFetch;
}

// ── Management: wall_rules and the walls CLI (O6, DESIGN §11.2) ────────────────

/**
 * Everything wall_rules may change, and only on a host this machine has seen wall
 * (it has a learned file): no tool writes a new host's rule, a header or any text.
 * Each is a read-modify-write under the host's lock. Undefined when the host has no
 * learned file, or the store failed closed.
 */
type ManageResult = { ok: true } | { ok: false; why: 'unknown-host' | 'unknown-shape' | 'store-closed' };

function manage(host: string, now: number, fn: (s: HostState) => boolean, shape?: string): ManageResult {
  if (!fs.existsSync(learnedPath(host))) return { ok: false, why: 'unknown-host' };
  // A shape this host has no record of is refused before the lock: a refusal writes nothing.
  if (shape !== undefined) {
    const read = readHostState(host, now, WALL_VENDOR_LABELS);
    if (read.corrupt) return { ok: false, why: 'store-closed' };
    if (!Object.hasOwn(read.state.keys, shape)) return { ok: false, why: 'unknown-shape' };
  }
  const r = updateHostState(host, now, fn, WALL_VENDOR_LABELS);
  if (!r.ok) return { ok: false, why: 'store-closed' };
  return r.value ? { ok: true } : { ok: false, why: 'unknown-shape' };
}

/**
 * Reset a host (or one path shape of it): its exhausted, policy, cooldown (but never
 * a rate limit still in force), rung failures, winner, pin and last-seen labels are cleared. Its rolling-24 h walled
 * renders, run of rate-limit answers and human windows are NOT: they are what the hard caps count, so no
 * number of reset-and-fetch cycles gets past the day's caps (the user: "there should
 * not be an endless loop of retrying fixes").
 */
export function resetWalls(host: string, now: number, shape?: string): ManageResult {
  return manage(host, now, (s) => {
    const shapes = shape === undefined ? Object.keys(s.keys) : Object.hasOwn(s.keys, shape) ? [shape] : [];
    if (!shapes.length && shape !== undefined) return false;
    for (const sh of shapes) {
      const k = s.keys[sh];
      // A rate limit is the site's own answer (HTTP 429, Retry-After): a reset never
      // lifts it before its time (security O6 F3-2). Any other rest is cleared.
      const rate = k.lastClass === 'rate-limit' && k.cooldownUntil !== undefined && now < k.cooldownUntil;
      // The run of rate-limit answers stays too: after a reset, the key's next one exhausts it again.
      s.keys[sh] = {
        attempts: k.attempts,
        failures: {},
        ...(k.rateStreak ? { rateStreak: k.rateStreak } : {}),
        ...(rate ? { cooldownUntil: k.cooldownUntil, lastClass: 'rate-limit' as const } : {}),
      };
    }
    return true;
  }, shape);
}

/** Turn every correction and window off for a host (`on`), or back on. */
export function setWallsDisabled(host: string, on: boolean, now: number): ManageResult {
  return manage(host, now, (s) => {
    if (on) s.disabled = now;
    else delete s.disabled;
    return true;
  });
}

/** Fix the rung a known path shape is rendered on (an automatic rung only). */
export function pinWalls(host: string, shape: string, rung: RungId, now: number): ManageResult {
  if (HUMAN_RUNGS.includes(rung)) return { ok: false, why: 'unknown-shape' };
  return manage(host, now, (s) => {
    if (!Object.hasOwn(s.keys, shape)) return false;
    s.keys[shape].pin = rung;
    return true;
  }, shape);
}

export type KeyStateLabel = 'exhausted' | 'policy' | 'cooldown' | 'open';

export interface WallKeyRow {
  shape: string;
  state: KeyStateLabel;
  /** When that state ends (ISO); absent for `open`. */
  until?: string;
  lastClass?: WallClass;
  winner?: RungId;
  pin?: RungId;
  /** Rungs that walled in the last 24 h, by id. */
  failed: RungId[];
  /** Walled renders in the rolling 24 h (what attemptsPerKeyPerDay counts). */
  renders24h: number;
  /** Redirects of other renders that landed on this key while it was stopped, rolling 24 h (a record only; O10). */
  landings24h?: number;
}

export interface WallHostRow {
  /** The host as its learned file names it; a name kept only as a hash shows as that hash. */
  host: string;
  disabled: boolean;
  /** Human windows opened in the rolling 24 h. */
  windows24h: number;
  identity: boolean;
  keys: WallKeyRow[];
}

/** One key's state now: labels, counts and times only. */
export function keyRow(shape: string, k: KeyState, now: number, landings: number[] = []): WallKeyRow {
  const iso = (t: number) => new Date(t).toISOString();
  let state: KeyStateLabel = 'open';
  let until: number | undefined;
  if (k.exhausted && k.exhausted.since <= now && now < k.exhausted.until) [state, until] = ['exhausted', k.exhausted.until];
  else if (k.policy && k.policy.since <= now && now < k.policy.until) [state, until] = ['policy', k.policy.until];
  else if (k.cooldownUntil !== undefined && now < k.cooldownUntil) [state, until] = ['cooldown', k.cooldownUntil];
  return {
    shape,
    state,
    ...(until !== undefined ? { until: iso(until) } : {}),
    ...(k.lastClass ? { lastClass: k.lastClass } : {}),
    ...(k.winner ? { winner: k.winner.rung } : {}),
    ...(k.pin ? { pin: k.pin } : {}),
    failed: (Object.entries(k.failures) as [RungId, number][]).filter(([, at]) => now - at < DAY_MS).map(([r]) => r),
    renders24h: k.attempts.filter((t) => now - t < DAY_MS).length,
    ...(landings.some((t) => now - t < DAY_MS) ? { landings24h: landings.filter((t) => now - t < DAY_MS).length } : {}),
  };
}

/** The host a learned file name stands for: `name_port` is `name:port`; a hashed name stays the hash. */
export function hostOfFile(file: string): string {
  const base = file.replace(/\.json$/, '');
  return base.startsWith('_h-') ? base : base.replace(/_(\d{1,5})$/, ':$1');
}

/** One host's row; undefined when it has no learned file or it cannot be read. */
export function wallHost(host: string, now: number): WallHostRow | undefined {
  if (!fs.existsSync(learnedPath(host))) return undefined;
  const read = readHostState(host, now, WALL_VENDOR_LABELS);
  if (read.corrupt) return undefined;
  const s = read.state;
  const landed = readLandings(host, now);
  return {
    host: hostOfFile(path.basename(learnedPath(host))),
    disabled: s.disabled !== undefined,
    windows24h: s.windows.filter((t) => now - t < DAY_MS).length,
    identity: s.identity !== undefined,
    keys: Object.entries(s.keys).map(([shape, k]) => keyRow(shape, k, now, landed[shape])),
  };
}

/** Every host in the learned store, by name. No page data, no paths. */
export function wallHosts(now: number): WallHostRow[] {
  let files: string[];
  try {
    files = fs.readdirSync(learnedDir()).filter((f) => /^[a-z0-9_[][^/]*\.json$/.test(f) && !f.includes('.tmp'));
  } catch {
    return [];
  }
  const rows: WallHostRow[] = [];
  for (const f of files.sort()) {
    const read = readStateFile(path.join(learnedDir(), f));
    if (!read) continue;
    // A host kept only as a hash has no name to find its landings by: shown without them.
    const landed = f.startsWith('_h-') ? {} : readLandings(hostOfFile(f), now);
    rows.push({
      host: hostOfFile(f),
      disabled: read.disabled !== undefined,
      windows24h: read.windows.filter((t) => now - t < DAY_MS).length,
      identity: read.identity !== undefined,
      keys: Object.entries(read.keys).map(([shape, k]) => keyRow(shape, k, now, landed[shape])),
    });
  }
  return rows;
}

/** A learned file read by its own name (a hashed one has no host to name it by). Undefined when unreadable. */
function readStateFile(file: string): HostState | undefined {
  try {
    return checkHostState(JSON.parse(fs.readFileSync(file, 'utf8')), WALL_VENDOR_LABELS);
  } catch {
    return undefined;
  }
}
