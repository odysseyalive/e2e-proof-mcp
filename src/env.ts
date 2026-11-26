/**
 * env.ts — this server's environment variables, under the new name with the old
 * one still honoured.
 *
 * playwright-mcp became e2e-proof-mcp (plan/e2e-proof-mcp.md, Stage 1). Every
 * setting is now E2E_PROOF_MCP_<NAME>, and the PLAYWRIGHT_MCP_<NAME> a user, a
 * service unit or a compose file already sets keeps working until the old
 * package is retired (Stage 9).
 *
 * The rule: the new name wins whenever it is SET, even to the empty string; only
 * an unset new name falls through to the old one. So `E2E_PROOF_MCP_ALLOW_NOAUTH=`
 * means "not 1", whatever PLAYWRIGHT_MCP_ALLOW_NOAUTH says, and each call site
 * keeps its own `??`, `||` or `=== '1'` exactly as it read the old variable.
 *
 * Read per call, never cached: the tests set variables after import.
 *
 * One exception, kept in src/e2e-slot.ts: the e2e slot's directory override is
 * read under the old name only, so the two packages can never disagree about
 * where the one machine-wide queue lives.
 */

export const ENV_PREFIX = 'E2E_PROOF_MCP_';
export const OLD_ENV_PREFIX = 'PLAYWRIGHT_MCP_';

/** `E2E_PROOF_MCP_<name>` if it is set at all, else `PLAYWRIGHT_MCP_<name>`. */
export function env(name: string, from: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = from[ENV_PREFIX + name];
  return value !== undefined ? value : from[OLD_ENV_PREFIX + name];
}

/**
 * A variable this server SETS on a command it runs, under both names: a suite
 * scaffolded by playwright-mcp, or its slot wrapper, reads only the old one.
 */
export function envBoth(name: string, value: string): Record<string, string> {
  return { [ENV_PREFIX + name]: value, [OLD_ENV_PREFIX + name]: value };
}
