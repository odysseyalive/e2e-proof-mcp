/**
 * run-env.ts — runEnv(), the environment for every command the proof loop runs (the suite,
 * env.up, env.down, git) and for the git grep behind suite_audit's stale-literal hint. Moved
 * out of src/proof.ts unchanged (Stage 6) so that leaf modules can use it without importing the
 * proof loop; src/proof.ts re-exports it.
 */

import { ENV_PREFIX, OLD_ENV_PREFIX } from './env.js';
import { loadSecrets } from './secrets.js';

/**
 * The environment of every command the loop runs (the suite, env.up, env.down,
 * git): this process's, minus this server's own variables under both prefixes,
 * minus every secrets.env key and every variable whose value EQUALS a secrets.env
 * value (whole-value match, values of 8+ characters). A variable that merely embeds
 * a secret inside a longer string is NOT stripped: this is defence in depth, since
 * secrets.env values do not normally reach process.env at all. suite_audit's run mode passes `...process.env` plus the report variables and the
 * slot's holder marker; this is that, minus those.
 */
export function runEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const secrets = loadSecrets() ?? {};
  const keys = new Set(Object.keys(secrets));
  const values = new Set(Object.values(secrets).filter((v) => v && v.length >= 8));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith(ENV_PREFIX) || k.startsWith(OLD_ENV_PREFIX)) continue;
    if (keys.has(k) || values.has(v)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (k.startsWith(ENV_PREFIX) || k.startsWith(OLD_ENV_PREFIX)) continue;
    out[k] = v;
  }
  return out;
}
