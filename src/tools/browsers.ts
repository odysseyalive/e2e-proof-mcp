/**
 * browsers.ts — browser_status: which browsers e2e-proof-mcp has open on this
 * machine, who owns each one, and how long it has sat idle.
 *
 * The 2026-11-24 incident (src/lifetime.ts) was found by another agent reading
 * `ps`: four headless Chromes, 4.4 GB, no way to tell from inside a session
 * which server or client they belonged to. This is that view, from the registry
 * every server keeps, plus the Chromes on e2e-proof-mcp (or playwright-mcp) profiles that no file
 * lists (an older server's, or an orphan). `node dist/index.js --browsers` prints
 * the same thing for the human, with no client.
 *
 * Read-only and not queued: it reads files and /proc, launches nothing and
 * closes nothing, so it never waits behind a lease.
 *
 * `pendingWalls` lists this server's bot-wall windows waiting on the human
 * (2026-11-25): a research run that met a wall can see whether the window is still
 * up, how many fetches are waiting on it, and when it has been cleared to retry.
 */

import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { slotStatus } from '../e2e-slot.js';
import { renderStatus } from '../render-lane.js';
import { browserStatus, idleMs } from '../lifetime.js';
import { browserQueue } from '../queue.js';
import { wrapUntrusted } from '../exfil.js';
import { pendingWalls } from './web-fetch.js';
import { wallHosts } from '../wall-ladder.js';
import { env } from '../env.js';
import { usableGpu } from '../stealth.js';
import { upstreamRenderer } from '../upstream.js';

/**
 * Whether E2E_PROOF_MCP_GPU asked for the real GPU and whether this host can give it (the same
 * probe hostGpu uses). This server's own configuration, so it goes in the server JSON. Not
 * hostGpu itself: that one says its no-GPU line on stderr, and a status read says nothing.
 */
export function gpuState(): { requested: boolean; granted: boolean; note?: string } {
  const requested = env('GPU') === '1';
  const granted = requested && usableGpu();
  if (!requested) return { requested, granted, note: 'E2E_PROOF_MCP_GPU is not 1: WebGL renders on SwiftShader' };
  if (!granted)
    return { requested, granted, note: 'E2E_PROOF_MCP_GPU=1, but no usable GPU was found, so WebGL stays on SwiftShader' };
  return { requested, granted };
}

/** One bot-wall row for browser_status: a host, a path shape, a state in force and until when. */
export interface WallStatusRow {
  host: string;
  shape?: string;
  state: 'exhausted' | 'policy' | 'cooldown' | 'disabled';
  until?: string;
}

/**
 * What web_fetch has stopped or paused for, on this machine (O6, DESIGN §11.2): the
 * learned store's hosts and path shapes that are exhausted, a policy or cooling down,
 * and hosts wall_rules disabled. Labels, hosts, shapes and times only: no page data, no paths.
 */
export function wallStatusRows(now = Date.now()): WallStatusRow[] {
  const rows: WallStatusRow[] = [];
  for (const h of wallHosts(now)) {
    if (h.disabled) rows.push({ host: h.host, state: 'disabled' });
    for (const k of h.keys) if (k.state !== 'open') rows.push({ host: h.host, shape: k.shape, state: k.state, ...(k.until ? { until: k.until } : {}) });
  }
  return rows;
}

const definition: Tool = {
  name: 'browser_status',
  description:
    'List the browsers e2e-proof-mcp (and playwright-mcp) servers on this machine have open: owner server and client ' +
    '(pid, session), kind, profile, age, idle time and memory. Read-only. A browser closes on its own ' +
    `after ${Math.round(idleMs() / 60_000)} min unused and when its server exits; the next call relaunches it. ` +
    'pendingWalls lists bot-wall windows web_fetch opened that wait on the human (host, opened at, cleared, ' +
    'fetches waiting); once cleared, retry those fetches. walls lists hosts and path shapes web_fetch has stopped ' +
    'for (exhausted, policy, cooldown, each with until) or that wall_rules disabled. pendingWalls and walls come in a ' +
    'second block, inside the untrusted-content envelope (their hosts come from URLs fetched). e2eSlot shows the machine-wide e2e suite slot: ' +
    'slots (configured), slotsOpen (how many may hold now: equals slots when the pressure gate is open, ' +
    '1 when it is shut), slotsNote (why, in words), workersCap, containerCpus (advisory, 2), ' +
    'holder (session/cwd, command, held for, overdue) and the queue; renderLane shows the machine-wide render ' +
    'slots every browser_* call and web_fetch render takes (holders, waiters by session) and a log summary of ' +
    'recorded turns and their waits (turns, waited 1s+, unslotted, wait p50/p95/max/total in seconds). ' +
    'Renders never wait for a suite. queue is THIS server\'s browser_* queue only ' +
    '(serverPid): the running call and its age, waiter count and oldest wait, and the lease holder with idle and ' +
    'max time left. gpu says whether E2E_PROOF_MCP_GPU=1 asked for the real GPU (requested) and whether this host ' +
    'has one the browser can use (granted). A third block, also inside the envelope, gives webglRenderer: what ' +
    'WebGL reported in this server\'s browser_* browser at its launch ("unknown" when none is open).',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
};

/** The row fields that hold a name or a path (a `kind` is an enumerated label: `wall-rung` stays). */
const NAMED_FIELDS = ['session', 'profile', 'clientSession'];

async function handler(): Promise<CallToolResult> {
  // A `wall-<host>` session name or profile path carries a host a page can steer (security O8 R2b):
  // the server JSON says only that the row is one, and the names go into the fenced block.
  const wallBrowsers: Record<string, unknown>[] = [];
  const rows = (await browserStatus()).map((row) => {
    const r = row as unknown as Record<string, unknown>;
    const named = Object.entries(r).filter(([k, v]) => NAMED_FIELDS.includes(k) && typeof v === 'string' && /wall-/i.test(v));
    if (!named.length) return row;
    wallBrowsers.push({ pid: r.pid, ...Object.fromEntries(named) });
    return { ...r, ...Object.fromEntries(named.map(([k]) => [k, 'wall-<host> (named in the fenced block)'])) };
  });
  const walls = pendingWalls();
  const [e2eSlot, renderLane] = await Promise.all([slotStatus(), renderStatus()]);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            browsers: rows,
            idleCloseAfterSec: Math.round(idleMs() / 1000),
            e2eSlot,
            renderLane,
            // In memory, so only the server answering this call: its pid ties it to the browsers rows.
            queue: { serverPid: process.pid, ...browserQueue.snapshot() },
            // This server's E2E_PROOF_MCP_GPU and its host, as the next browser_* launch reads them.
            gpu: { serverPid: process.pid, ...gpuState() },
            note: rows.length
              ? 'serverAlive:false marks an owner that is gone; its browsers are reaped on the next pass.'
              : 'no e2e-proof-mcp browser is running',
          },
          null,
          1,
        ),
      },
      // Host names and path shapes from URLs callers asked web_fetch for (a page can steer
      // those): data, inside the envelope, never this server's own text (O8).
      { type: 'text', text: wrapUntrusted(JSON.stringify({ pendingWalls: walls, walls: wallStatusRows(), wallBrowsers }, null, 1), 'browser_status walls') },
      // What WebGL reported in this server's browser_* browser, read at its launch (src/upstream.ts):
      // a page can override getParameter, so it is page data, in an envelope of its own.
      { type: 'text', text: wrapUntrusted(JSON.stringify({ webglRenderer: upstreamRenderer() }, null, 1), 'browser_status webgl') },
    ],
  };
}

export const browserStatusTool = { definition, handler };
