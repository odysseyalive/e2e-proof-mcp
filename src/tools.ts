/**
 * Custom tool registry — tools added on top of the wrapped @playwright/mcp set.
 *
 * Tools: web_fetch (stealth render + citations), the session helpers, the
 * test-suite tools, the browser lease, the movie_* GUI demo recorder, and the
 * term_* terminal driver (src/tools/term.ts).
 * Web search/discovery runs on Claude's native server-side WebSearch, layered
 * with web_fetch as a double-check by the session-side web-search skill — so the
 * scraping web_search/deep_research tools were removed
 * (DEC-2026-06-08-native-websearch-webfetch-doublecheck).
 * Each tool lives in src/tools/<name>.ts and registers itself here.
 */

import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Type-only: the trust type is DEFINED and documented in src/index.ts, which owns
// the outward surface. Nothing is imported at runtime, so the registry stays free
// of a require cycle with the server that imports it.
import type { SurfaceTrust } from './index.js';

/**
 * What a custom tool gets to know about the CALL, as opposed to its arguments.
 *
 * `trust` is always `stdio`, set by the server (src/index.ts callContext). Its
 * presence is what marks a call as the server's: a human-present capture waits with
 * no deadline only then, and a caller with no ToolContext keeps the bounded default.
 * Arguments cannot carry that — a caller could simply ask for the unbounded wait.
 *
 * `progress` is present ONLY when the incoming request carried an
 * `_meta.progressToken`. A long human wait uses it as a heartbeat so the client's
 * idle timer does not abort the call; sending one for a token the client never
 * issued makes the client complain, which is why absence has to stay visible here
 * rather than being papered over with a no-op default.
 */
export interface ToolContext {
  trust: SurfaceTrust;
  progress?: (message: string) => void;
  /**
   * The request's abort signal. A call waiting in the browser queue (src/queue.ts)
   * leaves it when this fires, rather than taking a turn nobody is waiting for.
   */
  signal?: AbortSignal;
}

type ToolHandler = (args: Record<string, unknown>, ctx?: ToolContext) => Promise<CallToolResult>;

interface CustomTool {
  definition: Tool;
  handler: ToolHandler;
}

import { webFetch } from './tools/web-fetch.js';
import {
  sessionLoginTool,
  sessionStatusTool,
  sessionSolveChallengeTool,
  sessionAttachTool,
} from './tools/session.js';
import { sessionScaffoldTool } from './tools/scaffold.js';
import { suiteScaffoldTool, suiteAuditTool, suiteMethodologyTool, suiteSelectTool } from './tools/suite.js';
import { leaseAcquireTool, leaseReleaseTool } from './tools/lease.js';
import { browserStatusTool } from './tools/browsers.js';
import {
  movieScriptSaveTool,
  movieScriptListTool,
  movieRecordTool,
  movieListTool,
  movieCleanTool,
} from './tools/movie.js';
import { termStartTool, termStopTool, termKeysTool, termShotTool, termSettleTool } from './tools/term.js';
import { proofRunTool } from './proof.js';
import { playwrightMcpMigrateTool } from './tools/playwright-mcp-migrate.js';
import { wallReportTool, wallRulesTool } from './tools/walls.js';

const registry: CustomTool[] = [
  webFetch,
  sessionLoginTool,
  sessionStatusTool,
  sessionSolveChallengeTool,
  sessionAttachTool,
  sessionScaffoldTool,
  suiteScaffoldTool,
  suiteAuditTool,
  suiteMethodologyTool,
  suiteSelectTool,
  leaseAcquireTool,
  leaseReleaseTool,
  browserStatusTool,
  movieScriptSaveTool,
  movieScriptListTool,
  movieRecordTool,
  movieListTool,
  movieCleanTool,
  termStartTool,
  termKeysTool,
  termShotTool,
  termSettleTool,
  termStopTool,
  proofRunTool,
  playwrightMcpMigrateTool,
  wallReportTool,
  wallRulesTool,
];

export const customTools: Tool[] = registry.map((t) => t.definition);

export function isCustomTool(name: string): boolean {
  return registry.some((t) => t.definition.name === name);
}

/**
 * `ctx` is optional so a direct caller (a test, a script) still works — but an
 * OMITTED ctx is an UNKNOWN surface, not the stdio one. Nothing downstream may read
 * "no ctx" as permission for the unbounded human wait; the session handlers treat it
 * as a non-stdio surface and cap the wait. The production call site in src/index.ts
 * always passes the real tier.
 */
export async function callCustomTool(
  name: string,
  args: Record<string, unknown>,
  ctx?: ToolContext,
): Promise<CallToolResult> {
  const tool = registry.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`unknown custom tool: ${name}`);
  return tool.handler(args, ctx);
}
