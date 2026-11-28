#!/usr/bin/env node
// Register the local server without `codex mcp add` replacing user options.
// TOML is parsed, never matched with regex. A changed file is reserialized
// (comments/formatting are lost); its exact original is backed up first.
// The pre-rename `playwright-mcp` entry (a local stdio one) is renamed: its
// options carry over to e2e-proof-mcp and the old entry goes.
// Usage: node merge-codex.mjs <node> <dist/index.js> [--print|--write]
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'smol-toml';
import { readTracked, writeWithBackup } from './config-io.mjs';

const NAME = 'e2e-proof-mcp';
const OLD = 'playwright-mcp';

const [nodeCmd, entry, mode = '--print'] = process.argv.slice(2);
if (!nodeCmd || !entry || !['--print', '--write'].includes(mode)) {
  console.error('usage: merge-codex.mjs <node> <dist/index.js> [--print|--write]');
  process.exit(2);
}

const configured = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
const table = (v) => v !== null && typeof v === 'object' &&
  [null, Object.prototype].includes(Object.getPrototypeOf(v));
const parseConfig = (raw) => parse(raw, { integersAsBigInt: 'asNeeded' });

try {
  const tracked = readTracked(configured);
  const file = tracked.real;
  const raw = tracked.raw ?? '';
  let config;
  try { config = parseConfig(raw); } catch {
    throw new Error(`Cannot parse ${file}; left unchanged. Repair its TOML before registering.`);
  }
  if (config.mcp_servers !== undefined && !table(config.mcp_servers))
    throw new Error(`${file}: mcp_servers must be a table; left unchanged.`);
  const servers = config.mcp_servers ?? Object.create(null);
  const current = servers[NAME];
  if (current !== undefined && !table(current))
    throw new Error(`${file}: ${NAME} must be a table; left unchanged.`);
  if (current?.url !== undefined)
    throw new Error(`${file}: ${NAME} uses HTTP; left unchanged. Use a separate name for the local server.`);
  // The old entry is renamed only when it is the local server; anything else is
  // not ours to remove, so it stays and the user is told.
  const old = servers[OLD];
  let renameOld = false;
  if (old !== undefined) {
    if (!table(old)) console.error(`${file}: mcp_servers.${OLD} is not a table; left alone.`);
    else if (old.url !== undefined) console.error(`${file}: mcp_servers.${OLD} uses HTTP; left alone.`);
    else renameOld = true;
  }
  const next = Object.assign(Object.create(null), current ?? (renameOld ? old : undefined), { command: nodeCmd, args: [entry] });
  // suite_audit supports a 30-minute run; allow one minute for setup/reporting.
  // An explicit user timeout is a preference and survives every reinstall.
  if (next.tool_timeout_sec === undefined) next.tool_timeout_sec = 1860;
  // Not "no change" while the old entry is still there, even when the new one is current.
  if (!renameOld && isDeepStrictEqual(current, next)) process.exit(0);

  if (renameOld) delete servers[OLD];
  servers[NAME] = next;
  config.mcp_servers = servers;
  const body = stringify(config);
  if (!isDeepStrictEqual(parseConfig(body), config))
    throw new Error(`${file}: TOML round-trip changed values; left unchanged.`);
  if (mode === '--print') {
    console.log(file);
    if (renameOld) console.log(current
      ? `  Remove mcp_servers.${OLD} (${NAME} already has its own options).`
      : `  Rename mcp_servers.${OLD} to ${NAME}; its options carry over.`);
    console.log(`  Update ${NAME} command/args; tool_timeout_sec=${next.tool_timeout_sec}.`);
    if (raw) console.log(`  Existing options retained. TOML comments/formatting will be reset; original saved beside config.toml as a timestamped e2e-proof-mcp-*.bak file.`);
    process.exit(0);
  }

  const backup = writeWithBackup(tracked, body);
  console.log(backup ? `changed ${file} (backup: ${backup})` : `created ${file}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
