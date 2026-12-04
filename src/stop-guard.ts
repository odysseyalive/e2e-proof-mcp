/**
 * The stop guard (O9): no request of a web_fetch render reaches a key web_fetch has
 * stopped for. The user's rule: "there should not be an endless loop of retrying
 * fixes. There does need to be a time where we call it quits." An exhausted or policy
 * key gets zero requests, and that holds for what a fetched page asks for (images,
 * frames, scripts, fetch/XHR, workers, beacons), not only for the URL asked.
 *
 * Judged per request on its own full URL by the store's own gate (gateFor), a verdict
 * held per render under host, port and exact pathname (verdictId). Only `exhausted` and `policy` stop a
 * sub-request; a `cooldown` key keeps O8's main-frame hop gate alone. The asked URL is
 * exempt only when it is itself stopped (a caller-named session read passes no gate by
 * design), and then only its own path. A blocked request writes nothing to the store and spends no budget:
 * this module only reads it.
 *
 * Three layers, because no one of them sees every request (DIAGNOSIS botwall-o9 § Sources):
 *  - a context route: the first hop of every request of every target Playwright attaches
 *    (the page, its frames in any process, dedicated and service workers, popups);
 *  - a CDP Fetch pause on the page's own target at the request stage: every redirect hop
 *    of the page's own requests (a route sees only a redirect's first hop), a dedicated
 *    worker's requests included (Chrome reports them on the page's target, measured);
 *  - the same pause in each child target of the page (a cross-site frame's own process),
 *    attached by Target.setAutoAttach and held at its start, so that frame's requests and
 *    their redirect hops are judged too (tested: O9 "another target's own requests").
 * A popup a render's page opens loads nothing at all. When the render ends, the page's
 * script is turned off and the page is left while the guard still pauses its requests,
 * so a pagehide/unload keepalive request is judged like any other.
 * A render is guarded only while the store holds some stopped key (anyStopped).
 *
 * Accepted gaps, each measured (botwall-o9 OUTPUT-B.md, OUTPUT-C1.md, OUTPUT-C2.md):
 *  - A page's WebSocket to a stopped key is not blocked. CDP Fetch does not pause the
 *    handshake and Network.setBlockedURLs did not stop it; Playwright's routeWebSocket
 *    would put a script mock of WebSocket in the page, which a page can see (a stealth cost).
 *  - A bare TCP preconnect Chrome opens to an origin is not blocked: it has no path and
 *    sends no request bytes, so no key can be matched to it.
 *  - A shared worker's own requests are not blocked. It is no child of the page's target,
 *    so setAutoAttach does not hold it; the page session can see it created and attach then,
 *    but by then its first fetch has been sent (measured, C2). Only a browser-level
 *    auto-attach could hold it at start, and web_fetch's shared context is a persistent
 *    one, which Playwright gives no browser-level session.
 *  - A redirect hop of a service worker's request (only its first hop is routed).
 *  - The context route costs headers: while any key is stopped, Playwright turns the HTTP
 *    cache off for the routed context, so every plain web_fetch render on it sends
 *    `Pragma: no-cache` and `Cache-Control: no-cache`. For a learned exhausted or policy key
 *    that lasts until the stop's `until`; a `class: "policy"` wall rule has no `until`, so
 *    while one exists (the shipped defaults hold none) every guarded render carries them,
 *    indefinitely (tested: anyStopped is true whenever a policy rule exists).
 *    The route stays because without it, measured with the CDP layers alone (C2), a popup's
 *    navigation and a service worker's install fetch reached the stopped key.
 */
import type { BrowserContext, Page, Route } from 'playwright';
import { gateFor, fingerprintKey, wallHosts, wallKeyOf } from './wall-ladder.js';
import { anyLegacyRefusal } from './wall-refusals.js';
import { loadRuleSet, type RuleSet } from './wall-rules.js';

/**
 * Whether the store holds any key a request could be stopped for: a `class: "policy"`
 * rule in either layer, a learned exhausted or policy key, or a live legacy record. A
 * superset of gateFor's exhausted/policy (it ignores the fingerprint and `auto`
 * overrides). When it is false a render is not guarded at all: a context route makes
 * Playwright turn the HTTP cache off, and Chrome then sends `Pragma: no-cache` and
 * `Cache-Control: no-cache` on every request (measured, botwall-o9 C1a), headers a
 * plain Chrome does not send on a first load. So that cost is paid only while some key
 * is stopped: until a learned stop's `until`, and for as long as any policy rule exists.
 */
export function anyStopped(now: number, set: RuleSet): boolean {
  return storeHolds(now, set) === 'stopped';
}

/**
 * What the store holds, in one read of it: `stopped` is anyStopped; `resting` is no
 * stopped key but a learned key in its cooldown, which fetchUrl's per-hop gate (O8) stops
 * too (gateFor `cooldown`) and the stop guard does not; undefined is neither. A render
 * puts O8's main-frame hop pause on its page only when this is not undefined: enabling
 * CDP Fetch on a page's target at all makes Chrome re-send a redirect hop with its
 * headers in a non-native order (client hints before Upgrade-Insecure-Requests), and a
 * site's edge tells that hop apart (measured, botwall-o10 DIAGNOSIS 5-6: Reddit's hard
 * challenge). Read at the render, so a key stopped or rested after this read is not
 * gated on that render's hops.
 */
export function storeHolds(now: number, set: RuleSet): 'stopped' | 'resting' | undefined {
  for (const layer of [set.shipped, set.user]) {
    for (const rule of Object.values(layer?.hosts ?? {})) {
      if (rule.class === 'policy' || rule.paths?.some((p) => p.class === 'policy')) return 'stopped';
    }
  }
  let resting = false;
  for (const h of wallHosts(now)) {
    for (const k of h.keys) {
      if (k.state === 'exhausted' || k.state === 'policy') return 'stopped';
      if (k.state === 'cooldown') resting = true;
    }
  }
  if (anyLegacyRefusal(now)) return 'stopped';
  return resting ? 'resting' : undefined;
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

/** A ws:/wss: URL is judged as the http:/https: URL of the same host, port and path; other schemes are no key. */
function httpForm(u: URL): string | undefined {
  if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  if (u.protocol === 'ws:' || u.protocol === 'wss:') return `${u.protocol === 'ws:' ? 'http:' : 'https:'}${u.href.slice(u.protocol.length)}`;
  return undefined;
}

/**
 * The id a verdict is held under: the host with its port, and the whole pathname as
 * sent, letter case kept. At least as fine as anything gateFor reads (the key's shape, a
 * learned policy's two-segment policyShape, a rule's case-sensitive path glob over the
 * whole pathname; security O9 F5: a lowercased id let `/casea/` answer for `/CaseA/`), so one
 * verdict never stands for a URL gateFor could decide differently (security O9 F1: a
 * `host|shape` memo let an open `/r/public/` answer for a policy `/r/private/`).
 */
function verdictId(href: string): string | undefined {
  const key = wallKeyOf(href);
  if (!key) return undefined;
  return `${key.host}|${new URL(href).pathname}`;
}

/**
 * Whether `url` is a stopped key. `memo` holds one verdict per verdict id for one render
 * (D6: the store is read once per id per render). `exempt` is the asked URL's id, set
 * only when the asked URL is itself stopped (a caller-named session read). A URL that
 * does not parse is stopped (cannot tell: the safe side).
 */
function judge(url: string, set: RuleSet, fp: string, memo?: Map<string, boolean>, exempt?: string): boolean {
  let href: string | undefined;
  try {
    href = httpForm(new URL(url));
  } catch {
    return true;
  }
  if (!href) return false;
  const id = verdictId(href);
  if (!id) return false;
  if (id === exempt) return false;
  const known = memo?.get(id);
  if (known !== undefined) return known;
  const kind = gateFor(href, Date.now(), set, fp).kind;
  const stopped = kind === 'exhausted' || kind === 'policy';
  memo?.set(id, stopped);
  return stopped;
}

/** One render's guard: its verdicts, its exemption, and what it blocked. */
interface Render {
  set: RuleSet;
  fp: string;
  memo: Map<string, boolean>;
  exempt?: string;
  /** fetchUrl's per-hop gate (O8) for the main frame's document hops, which keeps the stopped key's own result. */
  mainHop?: (hop: URL) => boolean;
  /** Blocked requests that change the page, by kind and URL (a request both layers saw counts once). */
  changed: Set<string>;
}

const renders = new WeakMap<Page, Render>();
/**
 * The context route, one per context while any guarded render on it is open, then
 * removed: a shared context (web_fetch's stealth profile) must not stay routed, and so
 * cache-less, after the last guarded render. Each install has its own handler, so a
 * removal never takes a later install's route with it.
 */
const routes = new Map<BrowserContext, { users: number; handler: (route: Route) => Promise<void>; installed: Promise<unknown> }>();

function routeContext(context: BrowserContext): () => Promise<void> {
  let entry = routes.get(context);
  if (entry) entry.users++;
  else {
    const handler = (route: Route) => onRoute(route);
    entry = { users: 1, handler, installed: context.route('**/*', handler).catch(() => {}) };
    routes.set(context, entry);
  }
  const mine = entry;
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await mine.installed;
    if (--mine.users > 0) return;
    if (routes.get(context) === mine) routes.delete(context);
    await context.unroute('**/*', mine.handler).catch(() => {});
  };
}

function stopsFor(r: Render | undefined, url: string): boolean {
  if (r) return judge(url, r.set, r.fp, r.memo, r.exempt);
  const set = loadRuleSet();
  return judge(url, set, fingerprintKey(set));
}

function noteBlock(r: Render | undefined, kind: string, url: string): void {
  if (r && CHANGES_PAGE.has(kind)) r.changed.add(`${kind} ${url}`);
}

/** The render a page belongs to: its own, or a popup's opener's (popups load nothing). */
async function ownerOf(page: Page | undefined): Promise<{ render?: Render; popup: boolean }> {
  if (!page) return { popup: false };
  const own = renders.get(page);
  if (own) return { render: own, popup: false };
  let opener: Page | null = null;
  try {
    opener = await page.opener();
  } catch {
    /* a closed page has no opener to ask */
  }
  for (let p = opener, depth = 0; p && depth < 8; depth++) {
    if (renders.has(p)) return { render: renders.get(p), popup: true };
    try {
      p = await p.opener();
    } catch {
      p = null;
    }
  }
  return { popup: false };
}

async function onRoute(route: Route): Promise<void> {
  const req = route.request();
  let page: Page | undefined;
  try {
    page = req.frame().page();
  } catch {
    /* a service worker's request has no frame: judged with no render, no exemption */
  }
  // Every render's own page exists before it navigates, so a navigation Playwright has
  // no page for yet is a popup's first one (window.open): it loads nothing, so no hop of it
  // can redirect onto a stopped key either.
  let navigation = false;
  try {
    navigation = req.isNavigationRequest();
  } catch {
    /* not a navigation */
  }
  const { render, popup } = page ? await ownerOf(page) : { render: undefined, popup: navigation };
  let stop = popup;
  if (!popup) {
    let main = false;
    try {
      main = navigation && Boolean(page) && req.frame() === page!.mainFrame();
    } catch {
      /* no frame */
    }
    try {
      // A main-frame document is fetchUrl's per-hop gate's (O8) where the render has one:
      // it keeps which key stopped it, for that key's own result (a route can be handed a
      // cross-site redirect hop of the navigation as a request of its own).
      stop = main && render?.mainHop ? render.mainHop(new URL(req.url())) : stopsFor(render, req.url());
    } catch {
      stop = true;
    }
  }
  if (stop) {
    if (!popup) noteBlock(render, req.resourceType(), req.url());
    return route.abort('blockedbyclient').catch(() => {});
  }
  return route.fallback().catch(() => {});
}

/** CDP's resource type names, as Playwright's. */
function kindOf(cdpType: string): string {
  return cdpType.toLowerCase();
}

export interface StopGuard {
  /** Blocked requests that changed the page (D5): 0 means no note. */
  changed(): number;
  /** Leave the page under the guard and turn its script off, so closing it sends nothing unjudged. Never throws. */
  quiet(): Promise<void>;
}

/**
 * Guard one render's page. `askedUrl`'s own key is exempt. Call before the page navigates;
 * call `quiet()` before the page closes.
 */
export async function guardRender(page: Page, askedUrl: string, mainHop?: (hop: URL) => boolean): Promise<StopGuard> {
  const set = loadRuleSet();
  const fp = fingerprintKey(set);
  // The asked URL is exempt only when it is itself stopped (a caller-named session read,
  // which passes no gate by design, D1), and then only its own URL path: an open asked
  // URL needs no exemption, its own requests are judged open anyway.
  let exempt: string | undefined;
  try {
    const href = httpForm(new URL(askedUrl));
    const g = href ? gateFor(href, Date.now(), set, fp).kind : 'open';
    if (href && (g === 'exhausted' || g === 'policy')) exempt = verdictId(href);
  } catch {
    /* an asked URL that does not parse exempts nothing */
  }
  const render: Render = {
    set,
    fp,
    memo: new Map(),
    ...(exempt ? { exempt } : {}),
    ...(mainHop ? { mainHop } : {}),
    changed: new Set(),
  };
  renders.set(page, render);
  const context = page.context();
  const cdp = await context.newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')) as { frameTree: { frame: { id: string } } };
  const mainFrame = tree.frameTree.frame.id;
  cdp.on('Fetch.requestPaused', (e: { requestId: string; frameId: string; resourceType: string; request: { url: string } }) => {
    let stop = true;
    try {
      // A main-frame document hop is fetchUrl's per-hop gate's (O8) where it has one:
      // it also keeps which key stopped it, for that key's own result.
      stop =
        mainHop && e.resourceType === 'Document' && e.frameId === mainFrame
          ? mainHop(new URL(e.request.url))
          : judge(e.request.url, render.set, render.fp, render.memo, render.exempt);
    } catch {
      /* cannot tell: the safe side */
    }
    if (stop) noteBlock(render, kindOf(e.resourceType), e.request.url);
    void cdp
      .send(stop ? 'Fetch.failRequest' : 'Fetch.continueRequest', stop ? { requestId: e.requestId, errorReason: 'BlockedByClient' } : { requestId: e.requestId })
      .catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  // Child targets (a cross-site frame's process, a dedicated worker): attached by this
  // session and held at their start, so their own requests (every redirect hop
  // included) are paused here before the first one is sent. Playwright's public CDP
  // session reaches only its own session, so children speak through sendMessageToTarget.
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
      // A frame or a dedicated worker lives and dies with this page. A service worker
      // outlives it, and a pause left in a session that detached with the page would be
      // let go: it stays the context route's (the first hop of its every request).
      const ours = e.targetInfo.type === 'iframe' || e.targetInfo.type === 'worker';
      // Fail closed (security O9 Q4): a child of ours is let run only once it has
      // answered its Fetch.enable. One that did not stays held at its start, loading
      // nothing, until the page is left; it never runs unpaused.
      if (ours && !(await toChild(e.sessionId, 'Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }))) return;
      if (e.waitingForDebugger) await toChild(e.sessionId, 'Runtime.runIfWaitingForDebugger', {});
      if (!ours) await cdp.send('Target.detachFromTarget', { sessionId: e.sessionId }).catch(() => {});
    })();
  });
  cdp.on('Target.receivedMessageFromTarget', (e: { sessionId: string; message: string }) => {
    let m: { id?: number; error?: unknown; method?: string; params?: { requestId: string; resourceType: string; request: { url: string } } };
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
    if (m.method !== 'Fetch.requestPaused' || !m.params) return;
    const p = m.params;
    let stop = true;
    try {
      stop = judge(p.request.url, render.set, render.fp, render.memo, render.exempt);
    } catch {
      /* cannot tell: the safe side */
    }
    if (stop) noteBlock(render, kindOf(p.resourceType), p.request.url);
    void toChild(e.sessionId, stop ? 'Fetch.failRequest' : 'Fetch.continueRequest', stop ? { requestId: p.requestId, errorReason: 'BlockedByClient' } : { requestId: p.requestId });
  });
  // No child held at its start means a cross-site frame's own requests go unjudged: the
  // render fails closed instead (guardRender throws, the render returns an error and
  // sends nothing, since the page has not navigated yet).
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false }).catch(async (err: unknown) => {
    renders.delete(page);
    await cdp.detach().catch(() => {});
    throw new Error(`the stop guard could not hold this page's child targets: ${err instanceof Error ? err.message : String(err)}`);
  });
  // Last, so nothing above can throw with the route left on.
  const unroute = routeContext(context);
  const installed = routes.get(context)?.installed;
  if (installed) await installed;
  return {
    changed: () => render.changed.size,
    quiet: async () => {
      // Script off first, so no pagehide or unload handler runs at all when the page is
      // left: a keepalive request such a handler sends is not reliably paused once its
      // document is gone (measured, botwall-o9 C1a). Then leave the page.
      await cdp.send('Emulation.setScriptExecutionDisabled', { value: true }).catch(() => {});
      await cdp.send('Page.navigate', { url: 'about:blank' }).catch(() => {});
      await unroute();
    },
  };
}
