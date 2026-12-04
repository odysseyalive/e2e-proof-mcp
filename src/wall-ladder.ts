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
import { legacyRefusalAt, REFUSAL_TTL_MS, refusalKey, type RefusalKey } from './wall-refusals.js';
import {
  DAY_MS,
  HUMAN_RUNGS,
  IDENTITY_AFTER_WALLS,
  effectiveRule,
  emptyKeyState,
  learnedPath,
  readHostState,
  rulesHash,
  takeAttempt,
  takeWindow,
  updateHostState,
  type AdviceId,
  type ExhaustReason,
  type Exhausted,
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
  const segs = new URL(url).pathname.split('/').filter(Boolean);
  const second = segs[1]?.toLowerCase().slice(0, 64);
  return second && segs.length >= 2 ? `${key.shape}${second}/` : key.shape;
}

export type Gate =
  | { kind: 'policy'; source: 'rule' | 'learned' | 'legacy'; advice?: AdviceId }
  | { kind: 'exhausted'; exhausted: Exhausted }
  | { kind: 'cooldown'; until: number; cls?: WallClass; noWindow?: boolean }
  /** `known`: this key has walled before (it has state); `corrupt`: its file could not be read. */
  | { kind: 'open'; known: boolean; corrupt: boolean; winner?: RungId; failures: Partial<Record<RungId, number>> };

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
    ...(w && w.fp === fp && now - w.at < 14 * DAY_MS ? { winner: w.rung } : {}),
  };
}

/** Reserve one render of a known-walled key. 'spent' when its day's budget is used; 'closed' when the store failed closed. */
export function reserveRender(host: string, shape: string, now: number, cap: number): 'ok' | 'spent' | 'closed' {
  const r = updateHostState(host, now, (s) => takeAttempt(s, shape, now, cap), WALL_VENDOR_LABELS);
  return !r.ok ? 'closed' : r.value ? 'ok' : 'spent';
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
    hostname = new URL(url).hostname.toLowerCase();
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
      delete k.failures[rung];
      delete k.lastClass;
    },
    WALL_VENDOR_LABELS,
  );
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
