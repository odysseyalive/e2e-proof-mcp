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
import { pendingWalls } from './web-fetch.js';

const definition: Tool = {
  name: 'browser_status',
  description:
    'List the browsers e2e-proof-mcp (and playwright-mcp) servers on this machine have open: owner server and client ' +
    '(pid, session), kind, profile, age, idle time and memory. Read-only. A browser closes on its own ' +
    `after ${Math.round(idleMs() / 60_000)} min unused and when its server exits; the next call relaunches it. ` +
    'pendingWalls lists bot-wall windows web_fetch opened that wait on the human (host, opened at, cleared, ' +
    'fetches waiting); once cleared, retry those fetches. e2eSlot shows the machine-wide e2e suite slot: ' +
    'slots (configured), slotsOpen (how many may hold now: equals slots when the pressure gate is open, ' +
    '1 when it is shut), slotsNote (why, in words), workersCap, containerCpus (advisory, 2), ' +
    'holder (session/cwd, command, held for, overdue) and the queue; renderLane shows the machine-wide render ' +
    'slots every browser_* call and web_fetch render takes (holders, waiters by session) and a log summary of ' +
    'recorded turns and their waits (turns, waited 1s+, unslotted, wait p50/p95/max/total in seconds). ' +
    'Renders never wait for a suite. queue is THIS server\'s browser_* queue only ' +
    '(serverPid): the running call and its age, waiter count and oldest wait, and the lease holder with idle and ' +
    'max time left.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
};

async function handler(): Promise<CallToolResult> {
  const rows = await browserStatus();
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
            pendingWalls: walls,
            e2eSlot,
            renderLane,
            // In memory, so only the server answering this call: its pid ties it to the browsers rows.
            queue: { serverPid: process.pid, ...browserQueue.snapshot() },
            note: rows.length
              ? 'serverAlive:false marks an owner that is gone; its browsers are reaped on the next pass.'
              : 'no e2e-proof-mcp browser is running',
          },
          null,
          1,
        ),
      },
    ],
  };
}

export const browserStatusTool = { definition, handler };
