/**
 * wall-rules.ts — the bot-wall rules store: what the server ships, what it learned
 * on this machine, and what the user wrote, plus the budgets that bound every
 * correction web_fetch tries on a walled site (DESIGN botwall-research-20261203
 * §7.1, §7.2, §11.1).
 *
 * Three layers, merged per host and then per path pattern (first match):
 *   1. shipped  `templates/wall-rules/defaults.json`, read-only, versioned with the server;
 *   2. learned  `walls/learned/<host>.json`, written only by this server;
 *   3. user     `walls/rules.json`, written by the human. Wins over both.
 *
 * Every rules file is `schema: 1` JSON, validated strictly: one unknown key or value
 * and the WHOLE file is ignored, with a log line. A learned file that cannot be read
 * is not "no limits": its budgets count as spent until a day after it was written
 * (fail closed, so a corrupt file can never cause a window storm).
 *
 * The user (2026-12-03): "there should not be an endless loop of retrying fixes".
 * So every budget has a hard bound in this file that no rule can move past: a rule
 * may make a budget stricter, never looser than these.
 *
 * Nothing from a page is ever stored here. Learned state holds enumerated labels,
 * timestamps and the host and path shape (never a query or a fragment). The host
 * list is browsing history, so the directory is owner-only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { env } from './env.js';
import { ownerOnlyDir, ownerOnlyFile } from './secrets.js';
import { configBase, statePath } from './state-path.js';
import { canonicalHost, keyPath } from './wall-refusals.js';

const log = (...args: unknown[]) => console.error('[e2e-proof-mcp:walls]', ...args);

// ── Enumerations ───────────────────────────────────────────────────────────────

/** Every correction web_fetch knows, by id. The shipped ladder orders them (DESIGN §6.1). */
export const RUNG_IDS = [
  'baseline',
  'host-headers',
  'new-headless',
  'gpu',
  'solve-profile',
  'headed-virtual',
  'human-window',
  'human-harvest',
] as const;
export type RungId = (typeof RUNG_IDS)[number];

/** The rungs a person takes part in; every other rung is automatic. */
export const HUMAN_RUNGS: readonly RungId[] = ['human-window', 'human-harvest'];

/** What a wall is (DESIGN §5). Labels only: nothing here comes from page text. */
export const WALL_CLASSES = ['policy', 'rate-limit', 'challenge', 'fingerprint', 'unknown-wall'] as const;
export type WallClass = (typeof WALL_CLASSES)[number];

/** The advice a `policy` rule may name. The text for each is the server's own. */
export const ADVICE_IDS = ['html-page-or-login', 'login'] as const;
export type AdviceId = (typeof ADVICE_IDS)[number];

/** Why a key ran out of corrections (an enumerated label, stored with `exhausted`). */
export const EXHAUST_REASONS = ['solved-still-walled', 'windows-spent', 'no-display', 'attempts-spent', 'rate-limited'] as const;
export type ExhaustReason = (typeof EXHAUST_REASONS)[number];

// ── Budgets ────────────────────────────────────────────────────────────────────

export interface Budgets {
  /** Automatic rungs one fetch may try after its first render. */
  autoRungsPerFetch: number;
  /** Wall-clock one fetch may spend on the automatic ladder (the human wait is not counted). */
  autoMsPerFetch: number;
  /** Renders of one walled host + path shape per rolling 24 h, across processes. */
  attemptsPerKeyPerDay: number;
  /** Human windows opened per host per rolling 24 h, across processes. */
  windowsPerHostPerDay: number;
  /** How long a key rests after a full automatic pass fails. */
  cooldownMs: number;
  /** The least time between two renders to a walled host. */
  minIntervalMs: number;
}
const BUDGET_KEYS = [
  'autoRungsPerFetch',
  'autoMsPerFetch',
  'attemptsPerKeyPerDay',
  'windowsPerHostPerDay',
  'cooldownMs',
  'minIntervalMs',
] as const satisfies readonly (keyof Budgets)[];

/**
 * The most a CEILING budget can ever be, whatever any rule says (DESIGN §7.1). A
 * rule may lower one, never raise it past the shipped value or these.
 */
export const HARD_CAPS = {
  autoRungsPerFetch: 5,
  autoMsPerFetch: 120_000,
  attemptsPerKeyPerDay: 30,
  windowsPerHostPerDay: 3,
  /**
   * The most one pacing wait can be, whatever a rule says (security O3 follow-up
   * N2): a fetch never sleeps longer than this between two renders of a walled host.
   */
  minIntervalMs: 60_000,
} as const;

/**
 * The least a FLOOR budget can ever be. A rule may set any value at or above it;
 * 350 ms is the base of `pace()` (src/browser.ts), the gap every render keeps anyway.
 */
export const HARD_FLOORS = {
  cooldownMs: 5 * 60_000,
  minIntervalMs: 350,
} as const;

/**
 * Used only when the shipped defaults cannot be read (a broken install): the
 * strictest useful values, so a missing file can never mean "unbounded".
 */
const FALLBACK_BUDGETS: Budgets = {
  autoRungsPerFetch: 0,
  autoMsPerFetch: 60_000,
  attemptsPerKeyPerDay: 12,
  windowsPerHostPerDay: 1,
  cooldownMs: 30 * 60_000,
  minIntervalMs: 2_000,
};
const FALLBACK_LADDER: RungId[] = ['baseline', 'human-window'];

// ── Rules files ───────────────────────────────────────────────────────────────

export interface HeaderRule {
  set?: Record<string, string>;
  remove?: string[];
}

interface RuleFields {
  /** `policy`: the site refuses this path to every anonymous browser; `auto`: let the ladder decide. */
  class?: 'policy' | 'auto';
  advice?: AdviceId;
  /** A fixed rung for this host or path: stops learning for it. */
  pin?: RungId;
  /** Only in the user's own file: a model or a page can never write one. */
  headers?: HeaderRule;
  gpu?: boolean;
  identity?: 'host';
}

export interface PathRule extends RuleFields {
  /** A glob over the URL's pathname only, never the query: `*` within a segment, `**` across them. */
  match: string;
}

export interface HostRule extends RuleFields {
  paths?: PathRule[];
  shareClearanceWithBrowserTools?: boolean;
  pacing?: { minIntervalMs: number };
}

export interface RulesFile {
  schema: 1;
  budgets?: Partial<Budgets>;
  ladder?: RungId[];
  hosts?: Record<string, HostRule>;
}

export type Layer = 'shipped' | 'user';

/** A validation result. The reason names a key path (never a value) and goes to the log only. */
export type Checked = { ok: true; rules: RulesFile } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

class Invalid extends Error {}
function need(cond: unknown, where: string): asserts cond {
  if (!cond) throw new Invalid(where);
}
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) need(allowed.includes(k), `${where}: unknown key`);
}

/** An exact hostname (IPv4, a DNS name, or a bracketed IPv6), or `*.suffix` for every subdomain of one. */
const HOST_PATTERN = /^(\*\.)?(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))*$|^\[[0-9a-f:.]{2,45}\]$/;
/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/**
 * Headers no rule may set or drop: what carries an identity, or what frames the
 * request itself. A cookie or a credential in a hand-written rules file would be a
 * secret outside the owner-only session store.
 */
const FORBIDDEN_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
]);
const MAX_HOSTS = 512;
const MAX_PATHS = 32;
const MAX_HEADERS = 16;

function checkHeaders(v: unknown, where: string): HeaderRule {
  need(isObj(v), where);
  onlyKeys(v, ['set', 'remove'], where);
  const out: HeaderRule = {};
  if (v.set !== undefined) {
    need(isObj(v.set) && Object.keys(v.set).length <= MAX_HEADERS, `${where}.set`);
    out.set = {};
    for (const [name, value] of Object.entries(v.set)) {
      need(HEADER_NAME.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase()), `${where}.set: header name`);
      need(typeof value === 'string' && value.length <= 1024 && !/[\r\n\0]/.test(value), `${where}.set: header value`);
      out.set[name] = value;
    }
  }
  if (v.remove !== undefined) {
    need(Array.isArray(v.remove) && v.remove.length <= MAX_HEADERS, `${where}.remove`);
    for (const name of v.remove) {
      need(typeof name === 'string' && HEADER_NAME.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase()), `${where}.remove: header name`);
    }
    out.remove = [...(v.remove as string[])];
  }
  return out;
}

function checkFields(v: Record<string, unknown>, layer: Layer, where: string): RuleFields {
  const out: RuleFields = {};
  if (v.class !== undefined) {
    need(v.class === 'policy' || v.class === 'auto', `${where}.class`);
    out.class = v.class;
  }
  if (v.advice !== undefined) {
    need(oneOf(ADVICE_IDS, v.advice) && out.class === 'policy', `${where}.advice`);
    out.advice = v.advice;
  }
  if (v.pin !== undefined) {
    need(oneOf(RUNG_IDS, v.pin), `${where}.pin`);
    out.pin = v.pin;
  }
  if (v.headers !== undefined) {
    // A header rule is the human's alone: the shipped file never carries one (DIAGNOSIS §5:
    // a rewritten header is a mismatch a bot manager reads), and nothing else writes rules.
    need(layer === 'user', `${where}.headers: only in the user's rules`);
    out.headers = checkHeaders(v.headers, `${where}.headers`);
  }
  if (v.gpu !== undefined) {
    need(typeof v.gpu === 'boolean', `${where}.gpu`);
    out.gpu = v.gpu;
  }
  if (v.identity !== undefined) {
    need(v.identity === 'host', `${where}.identity`);
    out.identity = 'host';
  }
  return out;
}

const FIELD_KEYS = ['class', 'advice', 'pin', 'headers', 'gpu', 'identity'];

/** A pathname glob: starts with `/`, printable, no backslash. */
function checkGlob(v: unknown, where: string): string {
  need(typeof v === 'string' && v.startsWith('/') && v.length <= 256 && /^[\x21-\x7e]+$/.test(v) && !v.includes('\\'), where);
  return v;
}

/**
 * Validate one rules file. Strict: an unknown key, a value of the wrong kind or out
 * of range, or a key a layer may not hold fails the whole file.
 */
export function checkRules(raw: unknown, layer: Layer): Checked {
  try {
    need(isObj(raw), 'root');
    onlyKeys(raw, ['schema', 'budgets', 'ladder', 'hosts'], 'root');
    need(raw.schema === 1, 'schema');
    const out: RulesFile = { schema: 1 };
    if (raw.budgets !== undefined) {
      need(isObj(raw.budgets), 'budgets');
      onlyKeys(raw.budgets, BUDGET_KEYS, 'budgets');
      out.budgets = {};
      for (const k of BUDGET_KEYS) {
        const n = raw.budgets[k];
        if (n === undefined) continue;
        need(isInt(n) && n >= 0 && n <= 7 * 86_400_000, `budgets.${k}`);
        out.budgets[k] = n;
      }
    }
    if (raw.ladder !== undefined) {
      // The order of corrections is the developer's: a user changes one host with `pin`.
      need(layer === 'shipped', 'ladder: only in the shipped defaults');
      need(Array.isArray(raw.ladder) && raw.ladder.length > 0 && raw.ladder[0] === 'baseline', 'ladder');
      const seen = new Set<string>();
      for (const r of raw.ladder) {
        need(oneOf(RUNG_IDS, r) && r !== 'host-headers' && !seen.has(r), 'ladder: rung');
        seen.add(r);
      }
      out.ladder = [...(raw.ladder as RungId[])];
    }
    if (raw.hosts !== undefined) {
      need(isObj(raw.hosts) && Object.keys(raw.hosts).length <= MAX_HOSTS, 'hosts');
      out.hosts = {};
      for (const [host, rule] of Object.entries(raw.hosts)) {
        need(HOST_PATTERN.test(host), 'hosts: host pattern');
        need(isObj(rule), `hosts[${host}]`);
        const where = `hosts[${host}]`;
        onlyKeys(rule, [...FIELD_KEYS, 'paths', 'shareClearanceWithBrowserTools', 'pacing'], where);
        const h: HostRule = checkFields(rule, layer, where);
        if (rule.paths !== undefined) {
          need(Array.isArray(rule.paths) && rule.paths.length <= MAX_PATHS, `${where}.paths`);
          h.paths = rule.paths.map((p, i) => {
            const pw = `${where}.paths[${i}]`;
            need(isObj(p), pw);
            onlyKeys(p, ['match', ...FIELD_KEYS], pw);
            return { match: checkGlob(p.match, `${pw}.match`), ...checkFields(p, layer, pw) };
          });
        }
        if (rule.shareClearanceWithBrowserTools !== undefined) {
          need(typeof rule.shareClearanceWithBrowserTools === 'boolean', `${where}.shareClearanceWithBrowserTools`);
          h.shareClearanceWithBrowserTools = rule.shareClearanceWithBrowserTools;
        }
        if (rule.pacing !== undefined) {
          need(isObj(rule.pacing), `${where}.pacing`);
          onlyKeys(rule.pacing, ['minIntervalMs'], `${where}.pacing`);
          need(isInt(rule.pacing.minIntervalMs) && rule.pacing.minIntervalMs >= 0 && rule.pacing.minIntervalMs <= 3_600_000, `${where}.pacing.minIntervalMs`);
          h.pacing = { minIntervalMs: rule.pacing.minIntervalMs };
        }
        out.hosts[host] = h;
      }
    }
    return { ok: true, rules: out };
  } catch (err) {
    if (err instanceof Invalid) return { ok: false, reason: err.message };
    throw err;
  }
}

/** The shipped defaults, resolved beside dist/ as the other templates are (src/movie.ts). */
export const SHIPPED_RULES_PATH = path.resolve(fileURLToPath(import.meta.url), '..', '..', 'templates', 'wall-rules', 'defaults.json');

/** The walls directory: `E2E_PROOF_MCP_WALLS`, else `<config>/e2e-proof-mcp/walls`. Read per call. */
export function wallsDir(): string {
  return env('WALLS') || statePath(configBase(), 'walls');
}

/** The user's own rules: hand-edited, never written by a tool. */
export function userRulesPath(): string {
  return path.join(wallsDir(), 'rules.json');
}

/** One rules file, validated; undefined when absent, and when invalid (logged, never thrown). */
function loadRules(file: string, layer: Layer): RulesFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    if (layer === 'shipped') log('the shipped wall rules could not be read; using the strictest built-in budgets');
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    log(`${layer} wall rules are not valid JSON; the whole file is ignored`);
    return undefined;
  }
  const checked = checkRules(raw, layer);
  if (!checked.ok) {
    log(`${layer} wall rules rejected (${checked.reason}); the whole file is ignored`);
    return undefined;
  }
  return checked.rules;
}

export interface RuleSet {
  shipped?: RulesFile;
  user?: RulesFile;
}

/** Both rule layers as they are on disk now. Read on every call: nothing is cached. */
export function loadRuleSet(paths: { shipped?: string; user?: string } = {}): RuleSet {
  const user = paths.user ?? userRulesPath();
  return {
    shipped: loadRules(paths.shipped ?? SHIPPED_RULES_PATH, 'shipped'),
    user: fs.existsSync(user) ? loadRules(user, 'user') : undefined,
  };
}

/** A hash of the effective rules: part of the fingerprint key, so a rules edit re-opens exhausted keys. */
export function rulesHash(set: RuleSet): string {
  return crypto.createHash('sha256').update(JSON.stringify([set.shipped ?? null, set.user ?? null])).digest('hex').slice(0, 16);
}

/** The ladder in shipped order (never containing `host-headers`, which only a user rule adds). */
export function ladderOf(set: RuleSet): RungId[] {
  return set.shipped?.ladder ? [...set.shipped.ladder] : [...FALLBACK_LADDER];
}

/**
 * The budgets in force. A ceiling (a count, or the automatic wall-clock) is the
 * least of the shipped value, the user's value and HARD_CAPS: a rule only lowers it.
 * A floor (cooldown, interval) is the user's value, else the shipped one, never
 * under HARD_FLOORS; the interval is also never over HARD_CAPS.minIntervalMs. `hostInterval` is a user host rule's `pacing`.
 */
export function effectiveBudgets(set: RuleSet, hostInterval?: number): Budgets {
  const shipped = { ...FALLBACK_BUDGETS, ...(set.shipped?.budgets ?? {}) };
  const user = set.user?.budgets ?? {};
  const ceil = (k: Exclude<keyof typeof HARD_CAPS, 'minIntervalMs'>) => Math.min(HARD_CAPS[k], shipped[k], user[k] ?? Infinity);
  const floor = (k: keyof typeof HARD_FLOORS, v: number | undefined) => Math.max(HARD_FLOORS[k], v ?? shipped[k]);
  return {
    autoRungsPerFetch: ceil('autoRungsPerFetch'),
    autoMsPerFetch: ceil('autoMsPerFetch'),
    attemptsPerKeyPerDay: Math.max(1, ceil('attemptsPerKeyPerDay')),
    windowsPerHostPerDay: ceil('windowsPerHostPerDay'),
    cooldownMs: floor('cooldownMs', user.cooldownMs),
    minIntervalMs: Math.min(HARD_CAPS.minIntervalMs, floor('minIntervalMs', hostInterval ?? user.minIntervalMs)),
  };
}

/** A pathname glob as a RegExp: `**` any characters, `*` any but `/`, `?` one but `/`. `/**\/` may be empty. */
export function globRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Whether a host pattern covers a host: exact, or `*.suffix` for any subdomain (not the suffix itself). */
export function hostMatches(pattern: string, host: string): boolean {
  if (!pattern.startsWith('*.')) return pattern === host;
  return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

/** The host rule for a host: an exact entry, else the longest `*.suffix` that covers it. */
function hostRule(rules: RulesFile | undefined, host: string): HostRule | undefined {
  const hosts = rules?.hosts;
  if (!hosts) return undefined;
  if (Object.hasOwn(hosts, host)) return hosts[host];
  let best: [string, HostRule] | undefined;
  for (const [pattern, rule] of Object.entries(hosts)) {
    if (pattern.startsWith('*.') && hostMatches(pattern, host) && (!best || pattern.length > best[0].length)) best = [pattern, rule];
  }
  return best?.[1];
}

export interface EffectiveRule extends RuleFields {
  /** Which layer set `class`, when one did. */
  classFrom?: Layer;
  shareClearanceWithBrowserTools?: boolean;
  minIntervalMs?: number;
}

/** One layer's rule for a host and pathname: the host's fields, then the first matching path's on top. */
function layerRule(rules: RulesFile | undefined, host: string, pathname: string): EffectiveRule {
  const h = hostRule(rules, host);
  if (!h) return {};
  const { paths, pacing, ...fields } = h;
  const out: EffectiveRule = { ...fields };
  if (pacing) out.minIntervalMs = pacing.minIntervalMs;
  const p = paths?.find((r) => globRegExp(r.match).test(pathname));
  if (p) {
    const { match: _m, ...pf } = p;
    Object.assign(out, pf);
  }
  return out;
}

/**
 * The rule for a URL: shipped, then the user's on top, field by field. Learned state
 * sits between the two and is applied by the ladder (a user `class` or `pin` beats
 * what was learned; what was learned beats a shipped rule). Matched on the hostname
 * and the pathname only: the query and the fragment are never read.
 */
export function effectiveRule(set: RuleSet, url: string): EffectiveRule {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return {};
  }
  const host = canonicalHost(u.hostname);
  // Matched on the path as the server reads it (keyPath: unreserved %xx decoded), never the raw spelling.
  const shipped = layerRule(set.shipped, host, keyPath(u.pathname));
  const user = layerRule(set.user, host, keyPath(u.pathname));
  const out: EffectiveRule = { ...shipped, ...user };
  if (user.class) out.classFrom = 'user';
  else if (shipped.class) out.classFrom = 'shipped';
  // A user's `auto` drops a shipped policy's advice with it.
  if (out.class === 'auto') delete out.advice;
  return out;
}

// ── Learned state ─────────────────────────────────────────────────────────────

export interface Winner {
  rung: RungId;
  at: number;
  /** The fingerprintKey it won under: a different key means it no longer counts. */
  fp: string;
}

export interface Exhausted {
  since: number;
  until: number;
  fp: string;
  cls: WallClass;
  reason: ExhaustReason;
  /** A vendor label from wallVendor's own table, or absent. */
  vendor?: string;
}

export interface KeyState {
  /** When this key was rendered while walled (rolling 24 h). */
  attempts: number[];
  /** When each rung last failed for this key. */
  failures: Partial<Record<RungId, number>>;
  winner?: Winner;
  /** Consecutive failures of the current winner. */
  winnerMisses?: number;
  cooldownUntil?: number;
  /** The real Chrome was refused too: the site's policy for this kind of path. */
  policy?: { since: number; until: number; fp: string };
  exhausted?: Exhausted;
  lastClass?: WallClass;
  /**
   * When a full pass failed with no window possible (no display). The first such
   * pass rests the key for cooldownMs; the next one, after that rest, exhausts it.
   */
  failedPassAt?: number;
  /** The main-frame HTTP status of the last walled render (an integer 100-599), for wall_report. */
  lastStatus?: number;
  /** Whether that render carried a `cf-mitigated` header (yes/no only, never its value), for wall_report. */
  cfMitigated?: boolean;
  /** A rung fixed for this key by wall_rules `pin` (an enumerated id only). A user rule's pin wins over it. */
  pin?: RungId;
  /**
   * The key's run of rate-limit answers with no `ok` read between (src/wall-ladder.ts
   * recordRateLimit): how many, when the last came and when its rest ended. An answer
   * more than a day after the last one's rest ended starts a new run. A reset keeps it,
   * as it keeps the rate limit itself.
   */
  rateStreak?: RateStreak;
}

export interface RateStreak {
  count: number;
  lastAt: number;
  /** When the last answer's rest ended (its cooldown, from Retry-After). */
  lastUntil: number;
}

export interface HostState {
  schema: 1;
  /** When a human window was opened for this host (rolling 24 h). */
  windows: number[];
  lastRenderAt?: number;
  /** Fetches of this host that met a wall, counted up to IDENTITY_AFTER_WALLS (O4). */
  walls?: number;
  /**
   * When this host earned its own browser identity (O4, DESIGN §8): a challenge
   * window solves in a persistent `wall-<host>` profile, not a throwaway one. A
   * learned flag, set after IDENTITY_AFTER_WALLS walled fetches; never page data.
   */
  identity?: number;
  /**
   * Set by wall_rules `disable` (when): web_fetch makes no correction and opens no
   * window for this host, one plain render per fetch. Only ever stricter.
   */
  disabled?: number;
  keys: Record<string, KeyState>;
}

/** A host that has walled this many separate fetches gets its own identity profile (DESIGN §8.1). */
export const IDENTITY_AFTER_WALLS = 2;

export const DAY_MS = 86_400_000;
/** At most this many path shapes per host are kept (the most recently walled). A bound, not a working limit. */
const MAX_KEYS = 128;
const MAX_STAMPS = 64;

/** A path shape as refusalKey (src/wall-refusals.ts) builds one, or a policy shape one segment longer. */
export const PATH_SHAPE = /^(\*\.[a-z]{2,8}|\/|\/[^/\s]{1,64}\/([^/\s]{1,64}\/)?)$/;

function checkStamps(v: unknown, where: string): number[] {
  need(Array.isArray(v) && v.length <= MAX_STAMPS * 4 && v.every(isTime), where);
  return v as number[];
}

function checkKeyState(v: unknown, where: string, vendors: readonly string[]): KeyState {
  need(isObj(v), where);
  onlyKeys(v, ['attempts', 'failures', 'winner', 'winnerMisses', 'cooldownUntil', 'policy', 'exhausted', 'lastClass', 'failedPassAt', 'lastStatus', 'cfMitigated', 'pin', 'rateStreak'], where);
  const out: KeyState = { attempts: checkStamps(v.attempts, `${where}.attempts`), failures: {} };
  need(isObj(v.failures), `${where}.failures`);
  for (const [rung, at] of Object.entries(v.failures)) {
    need(oneOf(RUNG_IDS, rung) && isTime(at), `${where}.failures`);
    out.failures[rung] = at;
  }
  if (v.winner !== undefined) {
    const w = v.winner;
    need(isObj(w) && oneOf(RUNG_IDS, w.rung) && isTime(w.at) && typeof w.fp === 'string' && Object.keys(w).length === 3, `${where}.winner`);
    out.winner = { rung: w.rung, at: w.at, fp: w.fp };
  }
  if (v.winnerMisses !== undefined) {
    need(isInt(v.winnerMisses) && v.winnerMisses >= 0 && v.winnerMisses < 100, `${where}.winnerMisses`);
    out.winnerMisses = v.winnerMisses;
  }
  if (v.cooldownUntil !== undefined) {
    need(isTime(v.cooldownUntil), `${where}.cooldownUntil`);
    out.cooldownUntil = v.cooldownUntil;
  }
  if (v.policy !== undefined) {
    const p = v.policy;
    need(isObj(p) && isTime(p.since) && isTime(p.until) && typeof p.fp === 'string' && Object.keys(p).length === 3, `${where}.policy`);
    out.policy = { since: p.since, until: p.until, fp: p.fp };
  }
  if (v.exhausted !== undefined) {
    const e = v.exhausted;
    need(isObj(e), `${where}.exhausted`);
    onlyKeys(e, ['since', 'until', 'fp', 'cls', 'reason', 'vendor'], `${where}.exhausted`);
    need(isTime(e.since) && isTime(e.until) && typeof e.fp === 'string', `${where}.exhausted`);
    need(oneOf(WALL_CLASSES, e.cls) && oneOf(EXHAUST_REASONS, e.reason), `${where}.exhausted`);
    need(e.vendor === undefined || oneOf(vendors, e.vendor), `${where}.exhausted.vendor`);
    out.exhausted = { since: e.since, until: e.until, fp: e.fp, cls: e.cls, reason: e.reason };
    if (e.vendor !== undefined) out.exhausted.vendor = e.vendor as string;
  }
  if (v.lastClass !== undefined) {
    need(oneOf(WALL_CLASSES, v.lastClass), `${where}.lastClass`);
    out.lastClass = v.lastClass;
  }
  if (v.failedPassAt !== undefined) {
    need(isTime(v.failedPassAt), `${where}.failedPassAt`);
    out.failedPassAt = v.failedPassAt;
  }
  if (v.lastStatus !== undefined) {
    need(isInt(v.lastStatus) && v.lastStatus >= 100 && v.lastStatus <= 599, `${where}.lastStatus`);
    out.lastStatus = v.lastStatus;
  }
  if (v.cfMitigated !== undefined) {
    need(typeof v.cfMitigated === 'boolean', `${where}.cfMitigated`);
    out.cfMitigated = v.cfMitigated;
  }
  if (v.pin !== undefined) {
    need(oneOf(RUNG_IDS, v.pin) && !HUMAN_RUNGS.includes(v.pin), `${where}.pin`);
    out.pin = v.pin;
  }
  if (v.rateStreak !== undefined) {
    const r = v.rateStreak;
    need(isObj(r) && Object.keys(r).length === 3 && isInt(r.count) && r.count >= 1 && r.count < 100 && isTime(r.lastAt) && isTime(r.lastUntil) && r.lastUntil >= r.lastAt, `${where}.rateStreak`);
    out.rateStreak = { count: r.count, lastAt: r.lastAt, lastUntil: r.lastUntil };
  }
  return out;
}

/** Validate a learned file. Strict like the rules: anything unexpected and the file is corrupt. */
export function checkHostState(raw: unknown, vendors: readonly string[] = []): HostState | undefined {
  try {
    need(isObj(raw), 'root');
    onlyKeys(raw, ['schema', 'windows', 'lastRenderAt', 'walls', 'identity', 'disabled', 'keys'], 'root');
    need(raw.schema === 1, 'schema');
    const out: HostState = { schema: 1, windows: checkStamps(raw.windows, 'windows'), keys: {} };
    if (raw.lastRenderAt !== undefined) {
      need(isTime(raw.lastRenderAt), 'lastRenderAt');
      out.lastRenderAt = raw.lastRenderAt;
    }
    if (raw.walls !== undefined) {
      need(isInt(raw.walls) && raw.walls >= 0 && raw.walls <= IDENTITY_AFTER_WALLS, 'walls');
      out.walls = raw.walls;
    }
    if (raw.identity !== undefined) {
      need(isTime(raw.identity), 'identity');
      out.identity = raw.identity;
    }
    if (raw.disabled !== undefined) {
      need(isTime(raw.disabled), 'disabled');
      out.disabled = raw.disabled;
    }
    need(isObj(raw.keys) && Object.keys(raw.keys).length <= MAX_KEYS * 2, 'keys');
    for (const [shape, k] of Object.entries(raw.keys)) {
      need(PATH_SHAPE.test(shape), 'keys: shape');
      out.keys[shape] = checkKeyState(k, `keys[${shape}]`, vendors);
    }
    return out;
  } catch (err) {
    if (err instanceof Invalid) return undefined;
    throw err;
  }
}

export const emptyHostState = (): HostState => ({ schema: 1, windows: [], keys: {} });
export const emptyKeyState = (): KeyState => ({ attempts: [], failures: {} });

/**
 * The file name a host's state lives under. A plain DNS name or IPv4 address is its
 * own name, with `_<port>` when the key carries a port; anything else (an IPv6 literal's brackets and colons, a name with `..`)
 * is a hash, so no host can name a path outside `learned/`.
 */
export function hostFileName(host: string): string {
  const h = host.toLowerCase();
  const plain = (n: string) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(n) && n.length <= 200;
  if (plain(h)) return `${h}.json`;
  // A non-default port is part of the key: `name:port` is `name_port` (no DNS name holds `_`).
  const m = /^(.+):(\d{1,5})$/.exec(h);
  if (m && plain(m[1])) return `${m[1]}_${m[2]}.json`;
  // `_` first: a plain name always starts with [a-z0-9], so no plain host can name a
  // hashed file (security O3 review F2: `h-<hex>` is itself a valid plain name).
  return `_h-${crypto.createHash('sha256').update(h).digest('hex').slice(0, 32)}.json`;
}

export function learnedDir(): string {
  return path.join(wallsDir(), 'learned');
}

export function learnedPath(host: string): string {
  return path.join(learnedDir(), hostFileName(host));
}

/**
 * A host's learned state as it is on disk. Missing is a fresh state. Unreadable or
 * invalid is `corrupt`, until a day after the file was last written: until then
 * every budget counts as spent (fail closed), after it the file is replaced on the
 * next write. `vendors` is wallVendor's label table, the only vendor names a file may hold.
 */
export type HostRead = { corrupt: false; state: HostState } | { corrupt: true; until: number };

export function readHostState(host: string, now: number, vendors: readonly string[] = []): HostRead {
  const file = learnedPath(host);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { corrupt: false, state: emptyHostState() };
    return { corrupt: true, until: now + DAY_MS };
  }
  let state: HostState | undefined;
  try {
    state = checkHostState(JSON.parse(text), vendors);
  } catch {
    state = undefined;
  }
  if (state) return { corrupt: false, state };
  let written = now;
  try {
    written = fs.statSync(file).mtimeMs;
  } catch {
    /* gone since: treat as just written */
  }
  // A file written "in the future" (a clock step) counts from now, never from then.
  const until = Math.min(written, now) + DAY_MS;
  if (now >= until) return { corrupt: false, state: emptyHostState() };
  log(`learned wall state for a host is unreadable; its budgets count as spent until ${new Date(until).toISOString()}`);
  return { corrupt: true, until };
}

/** Drop what has aged out, so the file stays small. Never drops anything still in force. */
export function pruneHostState(s: HostState, now: number): void {
  const recent = (xs: number[]) => xs.filter((t) => now - t < DAY_MS && t <= now + DAY_MS).slice(-MAX_STAMPS);
  s.windows = recent(s.windows);
  const live: [string, KeyState, number][] = [];
  for (const [shape, k] of Object.entries(s.keys)) {
    k.attempts = recent(k.attempts);
    for (const [rung, at] of Object.entries(k.failures)) if (now - (at as number) >= DAY_MS) delete k.failures[rung as RungId];
    if (k.winner && now - k.winner.at >= 14 * DAY_MS) {
      delete k.winner;
      delete k.winnerMisses;
    }
    if (k.cooldownUntil !== undefined && k.cooldownUntil <= now) delete k.cooldownUntil;
    if (k.policy && k.policy.until <= now) delete k.policy;
    if (k.exhausted && k.exhausted.until <= now) delete k.exhausted;
    if (k.failedPassAt !== undefined && now - k.failedPassAt >= DAY_MS) delete k.failedPassAt;
    // A run whose last rest ended more than a day ago is over: the next answer starts a new one.
    if (k.rateStreak && now - k.rateStreak.lastUntil > DAY_MS) delete k.rateStreak;
    const empty =
      !k.attempts.length && !Object.keys(k.failures).length && !k.winner && k.cooldownUntil === undefined && !k.policy && !k.exhausted &&
      k.failedPassAt === undefined && k.pin === undefined && k.rateStreak === undefined;
    if (!empty) live.push([shape, k, Math.max(0, ...k.attempts, k.winner?.at ?? 0, k.policy?.since ?? 0, k.exhausted?.since ?? 0)]);
  }
  live.sort((a, b) => b[2] - a[2]);
  s.keys = Object.fromEntries(live.slice(0, MAX_KEYS).map(([shape, k]) => [shape, k]));
}

// ── The per-host lock ─────────────────────────────────────────────────────────

/** A lock older than this, or whose pid is gone, is stale and may be taken over. */
export const LOCK_STALE_MS = 30_000;
/** How long an update waits for the lock before giving up (and failing closed). */
const LOCK_WAIT_MS = 3_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => Atomics.wait(sleeper, 0, 0, ms);

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether a lock file is stale: too old, unreadable as ours, or its holder is gone. */
function lockStale(lock: string): string | undefined {
  let text: string;
  let mtime: number;
  try {
    text = fs.readFileSync(lock, 'utf8');
    mtime = fs.statSync(lock).mtimeMs;
  } catch {
    return undefined; // gone already: just retry
  }
  let pid: unknown;
  try {
    pid = (JSON.parse(text) as { pid?: unknown }).pid;
  } catch {
    pid = undefined;
  }
  const old = Date.now() - mtime > LOCK_STALE_MS;
  const dead = isInt(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid);
  return old || dead ? text : undefined;
}

/**
 * Take a stale lock away without ever removing a fresh one: rename it aside, and if
 * what was moved is not what was judged stale (another process took the lock in
 * between), put it back.
 */
function breakStale(lock: string, seen: string): void {
  const aside = `${lock}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lock, aside);
  } catch {
    return;
  }
  try {
    if (fs.readFileSync(aside, 'utf8') !== seen) {
      try {
        fs.linkSync(aside, lock); // fails if a newer lock exists: then that one stands
      } catch {
        /* a newer lock is already in place */
      }
    }
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

/** Run `fn` holding the host's lock (O_EXCL, pid and time inside). Undefined when it cannot be had. */
function withHostLock<T>(host: string, fn: () => T): { got: true; value: T } | { got: false } {
  const dir = learnedDir();
  try {
    ownerOnlyDir(wallsDir());
    ownerOnlyDir(dir);
  } catch {
    return { got: false };
  }
  const lock = `${learnedPath(host)}.lock`;
  const give = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return { got: false };
    }
    if (fd !== undefined) {
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      try {
        return { got: true, value: fn() };
      } finally {
        fs.rmSync(lock, { force: true });
      }
    }
    const stale = lockStale(lock);
    if (stale !== undefined) {
      breakStale(lock, stale);
      continue;
    }
    if (Date.now() >= give) return { got: false };
    sleepSync(15);
  }
}

// ── One window per host, across processes (O5, DESIGN §7.1) ───────────────────

/**
 * A window marker older than its window's own deadline plus this is stale whoever
 * holds it: the window it stood for has closed by then, whatever became of its server.
 */
export const WINDOW_MARKER_GRACE_MS = 10 * 60_000;

/** Where the open-window markers live: one file per hostname, beside `learned/`. */
export function windowsDir(): string {
  return path.join(wallsDir(), 'windows');
}

export function windowMarkerPath(host: string): string {
  return path.join(windowsDir(), hostFileName(host));
}

/** A window this process now holds for a host; `release` is idempotent and removes only its own marker. */
export type WindowMarker = { taken: true; release: () => void } | { taken: false };

/**
 * Whether a marker file stands for a window that may still be open: its pid is
 * alive and is not this process, and it is younger than `windowMs` plus the grace.
 * This process's own pid is never live here: fetchUrl takes a marker only when it
 * has no window of its own for the host, so one carrying its pid is a leftover. An
 * unreadable or invalid file is live only while it is fresh (it may be mid-write).
 */
function markerLive(file: string, now: number, windowMs: number): { live: boolean; text?: string } {
  let text: string;
  let mtime: number;
  try {
    text = fs.readFileSync(file, 'utf8');
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return { live: false };
  }
  let pid: unknown;
  let at: unknown;
  try {
    ({ pid, at } = JSON.parse(text) as { pid?: unknown; at?: unknown });
  } catch {
    /* checked below */
  }
  if (!isInt(pid) || pid <= 0 || !isInt(at)) return { live: Date.now() - mtime < LOCK_STALE_MS, text };
  const live = pid !== process.pid && pidAlive(pid) && now - at < windowMs + WINDOW_MARKER_GRACE_MS && at <= now + LOCK_STALE_MS;
  return { live, text };
}

/** Whether another process holds a window open for this host right now (a read; takes nothing). */
export function windowOpenElsewhere(host: string, now: number, windowMs: number): boolean {
  return markerLive(windowMarkerPath(host), now, windowMs).live;
}

/**
 * Take the one window this machine may have open for `host` (O_EXCL create,
 * owner-only, holding this pid and the time). A live marker of another server
 * means its window is up: not taken, and the caller opens none. A stale one (its
 * pid gone, or past `windowMs` plus the grace) is taken over. A walls dir that
 * cannot be made fails closed: not taken.
 */
export function takeWindowMarker(host: string, now: number, windowMs: number): WindowMarker {
  const file = windowMarkerPath(host);
  try {
    ownerOnlyDir(wallsDir());
    ownerOnlyDir(windowsDir());
  } catch {
    return { taken: false };
  }
  const mine = JSON.stringify({ pid: process.pid, at: now, nonce: crypto.randomBytes(8).toString('hex') });
  for (let tries = 0; tries < 3; tries++) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return { taken: false };
    }
    if (fd !== undefined) {
      try {
        fs.writeSync(fd, mine);
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        taken: true,
        release: () => {
          if (released) return;
          released = true;
          try {
            // Only our own: a marker taken over after ours went stale is another window's.
            if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file, { force: true });
          } catch {
            /* gone already */
          }
        },
      };
    }
    const seen = markerLive(file, now, windowMs);
    if (seen.live) return { taken: false };
    if (seen.text !== undefined) breakStale(file, seen.text);
  }
  return { taken: false };
}

/**
 * Redirect landings (O10; src/wall-ladder.ts recordLanding): a record for wall_rules list
 * only, kept OUT of the learned file on purpose. A server built before it (887680c) reads
 * the learned file strictly, and an unknown field there made it read the whole file as
 * corrupt and render the stopped key unreserved (measured, botwall-o10 OUTPUT-F1, F3). Old
 * builds read only `learned/` and `rules.json`, so `landings/<host file>` is never theirs.
 * `{ "<shape>": [stamps] }`, rolling 24 h, bounded like the learned file's stamps.
 */
export function landingsPath(host: string): string {
  return path.join(wallsDir(), 'landings', hostFileName(host));
}

/** A host's landings, by shape, within the rolling day. Anything unreadable or malformed is none. */
export function readLandings(host: string, now: number): Record<string, number[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(landingsPath(host), 'utf8'));
  } catch {
    return {};
  }
  const out: Record<string, number[]> = {};
  if (!isObj(raw)) return out;
  for (const [shape, v] of Object.entries(raw).slice(0, MAX_KEYS)) {
    if (Array.isArray(v)) out[shape] = v.filter((t): t is number => isTime(t) && now - t < DAY_MS && t <= now + DAY_MS).slice(-MAX_STAMPS);
  }
  return out;
}

/** Add one landing for a host's shape. Best effort, never throws: a lost record changes no decision. */
export function addLanding(host: string, shape: string, now: number): void {
  const file = landingsPath(host);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    ownerOnlyDir(wallsDir());
    ownerOnlyDir(path.dirname(file));
    const all = readLandings(host, now);
    all[shape] = [...(all[shape] ?? []), now].slice(-MAX_STAMPS);
    const kept = Object.fromEntries(Object.entries(all).filter(([, v]) => v.length).slice(-MAX_KEYS));
    fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600, flag: 'wx' });
    ownerOnlyFile(tmp);
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

function writeHostState(host: string, state: HostState): boolean {
  const file = learnedPath(host);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    // A fresh file, never one already at that name (a planted symlink is not followed).
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    ownerOnlyFile(tmp);
    fs.renameSync(tmp, file);
    return true;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

/**
 * Read-modify-write a host's learned state under its lock: read from disk (never a
 * cached copy), let `fn` change it, prune, write a temp file and rename it into
 * place. The lock is never held across an await: `fn` is synchronous.
 *
 * Fails closed: when the lock cannot be had, or the file is corrupt and less than a
 * day old, `fn` never runs and the result is `{ ok: false }`, which every caller
 * reads as "budget spent".
 */
export function updateHostState<T>(
  host: string,
  now: number,
  fn: (s: HostState) => T,
  vendors: readonly string[] = [],
): { ok: true; value: T } | { ok: false } {
  const out = withHostLock(host, () => {
    const read = readHostState(host, now, vendors);
    if (read.corrupt) return { ok: false as const };
    const value = fn(read.state);
    pruneHostState(read.state, now);
    if (!writeHostState(host, read.state)) return { ok: false as const };
    return { ok: true as const, value };
  });
  return out.got ? out.value : { ok: false };
}

/** Reserve one render of a walled key, unless its rolling-day budget is spent. */
export function takeAttempt(s: HostState, shape: string, now: number, cap: number): boolean {
  const k = (s.keys[shape] ??= emptyKeyState());
  k.attempts = k.attempts.filter((t) => now - t < DAY_MS);
  if (k.attempts.length >= cap) return false;
  k.attempts.push(now);
  return true;
}

/** Reserve one human window for the host, unless its rolling-day budget is spent. */
export function takeWindow(s: HostState, now: number, cap: number): boolean {
  s.windows = s.windows.filter((t) => now - t < DAY_MS);
  if (s.windows.length >= cap) return false;
  s.windows.push(now);
  return true;
}
