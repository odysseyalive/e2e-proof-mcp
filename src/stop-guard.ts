/**
 * The stop guard (O9, O10 S1c): the requests a web_fetch render's page makes to a key
 * web_fetch has stopped for (exhausted, policy) are blocked inside Chrome. The user's rule:
 * "there should not be an endless loop of retrying fixes. There does need to be a time
 * where we call it quits."
 *
 * One mechanism, and it pauses nothing: Network.setBlockedURLs (its `urlPatterns` form,
 * URLPattern strings) on the page's own target and on each child target the page starts
 * (a cross-site frame's process, a dedicated or service worker), each child held at its
 * start (Target.setAutoAttach) until its block list is in place. No CDP Fetch domain and no
 * Playwright route on any target: either makes Chrome re-send a redirect hop with its
 * headers in a non-native order, and a site's edge tells that hop apart (botwall-o10
 * DIAGNOSIS 5-6: Reddit served its hard challenge), and a route turned the HTTP cache off
 * (`Pragma: no-cache` on every request). The patterns come from the store's stopped keys
 * (stoppedPatterns); a `cooldown` key is not blocked here, it is left to fetchUrl's
 * main-frame hop watch (web-fetch.ts watchHops). A blocked request writes nothing to the
 * store and spends no budget: this module only reads it. Blocked requests are counted
 * from Network.loadingFailed (blockedReason `inspector`), never from a pause.
 *
 * Accepted gaps, each measured (botwall-o10 OUTPUT-S1c.md; the user's REQUEST item 2: "Where
 * it can't cover a class, accept and document the gap rather than re-enabling Fetch"):
 *  - Each of these reaches a stopped key as often as the page asks for it during that render,
 *    and never beyond the render: no further render of a stopped key is ever made (the gate
 *    and the hop watch end it). Measured once each on the O9 test page (a read of /all):
 *    a same-site frame's document and a popup's page, direct or through a redirect
 *    (navigations, which setBlockedURLs never blocks; the popup is closed as it opens, too
 *    late for its first request); a dedicated worker's requests, direct or through a
 *    redirect, and a service worker's install fetch (their targets answered Network.enable
 *    and setBlockedURLs and still sent them); a keepalive fetch a pagehide handler sends as
 *    the page is left (script off first does not stop it, nor did offline emulation). The
 *    main frame's own navigation is fetchUrl's hop watch's: the render stops at the first
 *    request there.
 *  - Patterns match the URL as Chrome sends it and cannot ignore letter case (this Chrome's
 *    urlPatterns rejects regexp groups). gateFor lowercases a key's first segment and drops
 *    empty segments, and decodes unreserved `%xx` (keyPath), so the hop watch stops a main
 *    frame's `/S/x`, `//s/x` and `/%73/x` for a stopped `/s/` key; only a rule glob keeps
 *    case. A sub-request so spelled is not blocked: a pattern would need every spelling (2^n
 *    per segment). It is sent as often as the page asks during that render, never beyond it.
 *  - A host kept only as a hash (an IPv6 literal, a name that is not a plain DNS name) has
 *    no pattern.
 *  - A page's WebSocket, a bare TCP preconnect, a shared worker's own requests (as before).
 *  - Patterns are wider than gateFor in places: a `/s/` key also blocks `/s/x.json` (whose
 *    key is `*.json`); a rule glob's `*` and `?` match across segments; a stopped learned
 *    key is blocked whatever fingerprint it was stopped under; a user `auto` over a shipped
 *    policy rule does not lift its pattern.
 */
import type { Page } from 'playwright';
import { fingerprintKey, gateFor, wallHosts } from './wall-ladder.js';
import { anyLegacyRefusal, liveLegacyKeys } from './wall-refusals.js';
import { loadRuleSet, type RuleSet } from './wall-rules.js';

/**
 * Whether the store holds any key a request could be stopped for: a `class: "policy"`
 * rule in either layer, a learned exhausted or policy key, or a live legacy record. A
 * superset of gateFor's exhausted/policy (it ignores the fingerprint and `auto`
 * overrides). When it is false a render is not guarded at all.
 */
export function anyStopped(now: number, set: RuleSet): boolean {
  for (const layer of [set.shipped, set.user]) {
    for (const rule of Object.values(layer?.hosts ?? {})) {
      if (rule.class === 'policy' || rule.paths?.some((p) => p.class === 'policy')) return true;
    }
  }
  if (wallHosts(now).some((h) => h.keys.some((k) => k.state === 'exhausted' || k.state === 'policy'))) return true;
  return anyLegacyRefusal(now);
}

/** Resource kinds whose loss changes the page (D5); an image, font, media, beacon or report does not. */
const CHANGES_PAGE = new Set(['document', 'script', 'stylesheet', 'xhr', 'fetch', 'eventsource', 'websocket']);

/** The note a render gets when a stop changed its page: constant text and a count, never a page-chosen host. */
export function stoppedNote(n: number): string {
  return (
    `${n} request${n === 1 ? '' : 's'} this page made to a host and kind of path web_fetch has stopped for ` +
    `${n === 1 ? 'was' : 'were'} not sent; parts of the page may be missing.`
  );
}

/** A literal piece of a URLPattern string, its special characters escaped. */
const lit = (s: string) => s.replace(/[\\:*()?+{}]/g, '\\$&');

/**
 * The host spellings gateFor reads as this one (canonicalHost): as stored, with a trailing
 * dot, and an IPv4 host as Chrome writes its IPv4-mapped IPv6 form. `port` is `:<n>`, `:*`
 * (any port: a rule, a legacy record) or empty (the scheme's default port only).
 */
function hostSpellings(host: string, port: string): string[] {
  const out = [`${lit(host)}${port}`, `${lit(host)}.${port}`];
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    const hex = (x: number, y: number) => ((x << 8) | y).toString(16);
    out.push(`${lit(`[::ffff:${hex(a, b)}:${hex(c, d)}]`)}${port}`);
  }
  return out;
}

/** The pathnames a key's path shape covers (refusalKey, policyShape), as URLPattern pathnames. */
function shapePaths(shape: string): string[] {
  if (shape === '/') return ['/'];
  if (shape.startsWith('*.')) return [`/*.${lit(shape.slice(2))}`, `/*.${lit(shape.slice(2))}/`];
  const segs = shape.split('/').filter(Boolean);
  const base = `/${segs.map(lit).join('/')}`;
  // refusalKey keeps a first segment's first 64 characters: a longer one is the same key.
  return segs[0].length >= 64 ? [`${base}*`] : [base, `${base}/*`];
}

/** A rule's pathname glob as a URLPattern pathname: `*`, `**` and `?` all widen to `*`; `/**\/` may be empty. */
function globPath(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '/' && glob.startsWith('/**/', i)) {
      out += '{/*}?/';
      i += 3;
    } else if (c === '*' || c === '?') {
      out += '*';
      while (glob[i + 1] === '*') i++;
    } else out += lit(c);
  }
  return out;
}

/**
 * The URLPattern strings that cover every URL gateFor stops (exhausted, policy) for the
 * store as it is now: learned exhausted and policy keys, `class: "policy"` rules in either
 * layer (host-wide or a path glob), and live legacy records. Never a `cooldown` key.
 */
export function stoppedPatterns(now: number, set: RuleSet): string[] {
  const out = new Set<string>();
  const add = (hosts: string[], paths: string[]) => {
    for (const h of hosts) for (const p of paths) out.add(`*://${h}${p}`);
  };
  for (const layer of [set.shipped, set.user]) {
    for (const [host, rule] of Object.entries(layer?.hosts ?? {})) {
      // `*.suffix` is URLPattern's own subdomain wildcard: a subdomain, never the suffix itself (hostMatches).
      const hosts = host.startsWith('*.') ? [`*.${lit(host.slice(2))}:*`, `*.${lit(host.slice(2))}.:*`] : hostSpellings(host, ':*');
      if (rule.class === 'policy') add(hosts, ['/*']);
      for (const p of rule.paths ?? []) if (p.class === 'policy') add(hosts, [globPath(p.match)]);
    }
  }
  for (const h of wallHosts(now)) {
    if (h.host.startsWith('_h-')) continue;
    const m = /^(.*?)(?::(\d{1,5}))?$/.exec(h.host);
    if (!m) continue;
    const hosts = hostSpellings(m[1], m[2] ? `:${m[2]}` : '');
    for (const k of h.keys) if (k.state === 'exhausted' || k.state === 'policy') add(hosts, shapePaths(k.shape));
  }
  for (const k of liveLegacyKeys(now)) add(hostSpellings(k.host, ':*'), shapePaths(k.shape));
  return [...out];
}

export interface StopGuard {
  /** Blocked requests that changed the page (D5): 0 means no note. */
  changed(): number;
  /** Leave the page with its script off, so closing it sends nothing (a keepalive at pagehide). Never throws. */
  quiet(): Promise<void>;
}

type NetEvent = { requestId: string; type?: string; blockedReason?: string; request?: { url: string } };

/**
 * Guard one render's page. The asked URL's own path is exempt when it is itself stopped (a
 * caller-named session read passes no gate by design, D1). Call before the page navigates;
 * call `quiet()` before the page closes.
 */
export async function guardRender(page: Page, askedUrl: string): Promise<StopGuard> {
  const now = Date.now();
  const set = loadRuleSet();
  const urlPatterns: { urlPattern: string; block: boolean }[] = [];
  try {
    const u = new URL(askedUrl);
    const g = gateFor(u.href, now, set, fingerprintKey(set)).kind;
    // An allow entry is matched first: only that path, any query.
    if (g === 'exhausted' || g === 'policy') urlPatterns.push({ urlPattern: `*://${lit(u.hostname)}${u.port ? `:${u.port}` : ''}${lit(u.pathname)}`, block: false });
  } catch {
    /* an asked URL that does not parse exempts nothing */
  }
  for (const p of stoppedPatterns(now, set)) urlPatterns.push({ urlPattern: p, block: true });
  // What was blocked, by kind and URL (D5): each target's requests by id, from the passive events.
  const changed = new Set<string>();
  const sent = new Map<string, string>();
  const onNet = (where: string, method: string | undefined, e: NetEvent) => {
    if (method === 'Network.requestWillBeSent' && e.request) sent.set(`${where} ${e.requestId}`, e.request.url);
    else if (method === 'Network.loadingFailed' && e.blockedReason === 'inspector') {
      const kind = (e.type ?? 'other').toLowerCase();
      if (CHANGES_PAGE.has(kind)) changed.add(`${kind} ${sent.get(`${where} ${e.requestId}`) ?? `${where} ${e.requestId}`}`);
    }
  };
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Network.requestWillBeSent', (e: NetEvent) => onNet('', 'Network.requestWillBeSent', e));
  cdp.on('Network.loadingFailed', (e: NetEvent) => onNet('', 'Network.loadingFailed', e));
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urlPatterns } as never);
  // A popup's page is a navigation, which no block list stops: it is closed as it opens.
  page.on('popup', (p) => void p.close().catch(() => {}));
  // Child targets (a cross-site frame's process, a dedicated or service worker): attached by
  // this session and held at their start until their own block list is set. Playwright's
  // public CDP session reaches only its own session, so children speak through sendMessageToTarget.
  let next = 1;
  /** Child commands awaiting the child's own answer: true when it answered without an error. */
  const answers = new Map<number, (ok: boolean) => void>();
  const toChild = (sessionId: string, method: string, params: object): Promise<boolean> => {
    const id = next++;
    const answered = new Promise<boolean>((resolve) => answers.set(id, resolve));
    return cdp
      .send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) })
      .then(() => answered, () => {
        answers.delete(id);
        return false;
      });
  };
  cdp.on('Target.attachedToTarget', (e: { sessionId: string; waitingForDebugger: boolean; targetInfo: { type: string } }) => {
    void (async () => {
      const ours = ['iframe', 'worker', 'service_worker', 'shared_worker'].includes(e.targetInfo.type);
      // Fail closed (security O9 Q4): a child of ours runs only once it has its block
      // list. One that did not get it stays held at its start, loading nothing, until the page is left.
      if (ours && !((await toChild(e.sessionId, 'Network.enable', {})) && (await toChild(e.sessionId, 'Network.setBlockedURLs', { urlPatterns })))) return;
      if (e.waitingForDebugger) await toChild(e.sessionId, 'Runtime.runIfWaitingForDebugger', {});
      if (!ours) await cdp.send('Target.detachFromTarget', { sessionId: e.sessionId }).catch(() => {});
    })();
  });
  cdp.on('Target.receivedMessageFromTarget', (e: { sessionId: string; message: string }) => {
    let m: { id?: number; error?: unknown; method?: string; params?: NetEvent };
    try {
      m = JSON.parse(e.message);
    } catch {
      return;
    }
    if (typeof m.id === 'number') {
      answers.get(m.id)?.(m.error === undefined);
      answers.delete(m.id);
      return;
    }
    if (m.params) onNet(e.sessionId, m.method, m.params);
  });
  // No child held at its start means a cross-site frame's own requests go unblocked: the
  // render fails closed instead (guardRender throws, the render returns an error and
  // sends nothing, since the page has not navigated yet).
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false }).catch(async (err: unknown) => {
    await cdp.detach().catch(() => {});
    throw new Error(`the stop guard could not hold this page's child targets: ${err instanceof Error ? err.message : String(err)}`);
  });
  return {
    changed: () => changed.size,
    quiet: async () => {
      // Script off first, so no pagehide or unload handler runs at all when the page is
      // left: a keepalive request such a handler sends (measured, botwall-o9 C1a).
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true }).catch(() => {});
      await cdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
    },
  };
}
