#!/usr/bin/env node
// merge-opencode.mjs — register e2e-proof-mcp with OpenCode's global config,
// without disturbing anything else. Used by install.sh / install.ps1.
//
//   node merge-opencode.mjs <node> <dist/index.js> --print   # preview (empty = no change)
//   node merge-opencode.mjs <node> <dist/index.js> --write   # apply in place
//
// Where it writes, and why:
//   - OpenCode's global config is $XDG_CONFIG_HOME/opencode/opencode.json(c),
//     default ~/.config/opencode. When both .json and .jsonc exist, OpenCode
//     reads .json (measured on v2.4.6, and `opencode mcp add` writes there too).
//   - Servers live under mcp.servers (native V2). A V1 direct entry under mcp is
//     also read by V2, so an existing one is left where it is; a V1
//     mcp.playwright-mcp is moved into mcp.servers on the rename.
//   - The config may be JSONC. It is parsed as JSONC and written back as 2-space
//     JSON, so comments and formatting are lost; the exact original is backed up
//     first (config-io.mjs). A file that cannot be parsed is left untouched.
//
// The entry gets protocol "legacy" when it names no protocol: this server speaks
// MCP up to 2025-11-25, and skipping OpenCode's 2026-07-28 probe avoids an extra
// short-lived process at startup. Everything else in an existing entry (env,
// timeouts, disabled, codemode) is kept, and a re-run writes nothing.
//
// The steering note goes in its own file beside the config, and that absolute
// path is added to the top-level instructions array. It never creates a global
// AGENTS.md: that would shadow ~/.claude/CLAUDE.md, where merge-claude.mjs puts
// the same steering for OpenCode's CLAUDE.md fallback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readTracked, writeWithBackup } from './config-io.mjs';

const NAME = 'e2e-proof-mcp';
const OLD = 'playwright-mcp';
const PROTOCOL = 'legacy';
const STEER_FILE = `${NAME}.md`;
const BEGIN = `<!-- >>> ${NAME} steering (written by its installer; a re-run replaces this block) >>> -->`;
const END = `<!-- <<< ${NAME} <<< -->`;
const STEER = [
  BEGIN,
  'Use e2e-proof-mcp for browser work: reviewing and debugging local dev servers',
  '(localhost/127.0.0.1) and live sites, screenshots, and fetching/rendering pages.',
  'Use its web_fetch instead of the built-in webfetch tool, and its browser_*',
  'tools instead of the built-in browser namespace. For web SEARCH, use the',
  'built-in websearch tool for discovery, then verify and cite the top results',
  'with web_fetch. Do NOT scrape search engines. Clean up temporary screenshots',
  'and files at the end of every debug session.',
  END,
].join('\n');

const [nodeCmd, entry, mode = '--print'] = process.argv.slice(2);
if (!nodeCmd || !entry || !['--print', '--write'].includes(mode)) {
  console.error('usage: merge-opencode.mjs <node> <dist/index.js> [--print|--write]');
  process.exit(2);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isHttp = (e) => isObject(e) && (e.url !== undefined || ['http', 'sse'].includes(e.type));

/**
 * JSONC -> JSON text: line and block comments go, a comma before } or ] goes.
 * Strings are copied whole, so `//` inside a URL and `, }` inside a string stay.
 */
function jsoncToJson(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === '\\') { j++; continue; }
        if (text[j] === '"') break;
      }
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (c === ',') {
      // A comma is trailing when the next token (past whitespace/comments) closes.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === '/' && text[j + 1] === '/') {
          while (j < text.length && text[j] !== '\n') j++;
          continue;
        }
        if (text[j] === '/' && text[j + 1] === '*') {
          j += 2;
          while (j < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++;
          j += 2;
          continue;
        }
        break;
      }
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += c;
  }
  return out;
}

/** True when text holds a // or block comment outside a string literal. */
function hasComment(text) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '"') break;
      }
    } else if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      return true;
    }
  }
  return false;
}

const configDir = process.env.XDG_CONFIG_HOME
  ? path.join(process.env.XDG_CONFIG_HOME, 'opencode')
  : path.join(os.homedir(), '.config', 'opencode');
/** opencode.json wins when both exist, as OpenCode and `opencode mcp add` do. */
function configFile() {
  const json = path.join(configDir, 'opencode.json');
  const jsonc = path.join(configDir, 'opencode.jsonc');
  for (const file of [json, jsonc]) {
    try { if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return json;
}
const configPath = configFile();
const steerPath = path.join(configDir, STEER_FILE);

try {
/** An entry as printed: env keys shown, values never (they can be secrets). */
const shown = (e) => JSON.stringify(isObject(e) && isObject(e.environment)
  ? { ...e, environment: Object.fromEntries(Object.keys(e.environment).map((k) => [k, '<redacted>'])) }
  : e);

// ── 1. config: mcp.servers ───────────────────────────────────────────────────
const tracked = readTracked(configPath);
const raw = tracked.raw ?? '';
const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
let config;
try {
  config = raw.trim() ? JSON.parse(jsoncToJson(raw.replace(/^\uFEFF/, ''))) : {};
} catch (err) {
  throw new Error(`cannot parse ${tracked.real} as JSON/JSONC (${err.message}); left unchanged. Repair it by hand before registering.`);
}
if (!isObject(config)) throw new Error(`${tracked.real} is not a JSON object; left unchanged.`);
const before = structuredClone(config);
if (config.mcp !== undefined && !isObject(config.mcp)) throw new Error(`${tracked.real}: mcp is not an object; left unchanged.`);
const mcp = config.mcp ?? {};
if (mcp.servers !== undefined && !isObject(mcp.servers)) throw new Error(`${tracked.real}: mcp.servers is not an object; left unchanged.`);
const servers = mcp.servers ?? {};

const lines = [];
// A remote or malformed server already using this name is not ours to replace:
// registering a second entry would shadow it (mcp.servers wins over mcp) or
// overwrite it, so refuse and tell the user to pick another name.
for (const [where, holder] of [['mcp.servers', servers], ['mcp', mcp]]) {
  const current = holder[NAME];
  if (current !== undefined && (!isObject(current) || isHttp(current))) {
    throw new Error(`${tracked.real}: ${where}.${NAME} is not a local stdio server; left unchanged. Use another name for the remote server.`);
  }
}
// A V1 direct entry for the new name moves under mcp.servers, keeping its options.
// If both forms exist, the native V2 one is already canonical and is used as is.
let base = isObject(servers[NAME]) ? servers[NAME] : null;
if (base === null && isObject(mcp[NAME])) {
  base = mcp[NAME];
  delete mcp[NAME];
  lines.push(`  - mcp.${NAME} (moved under mcp.servers)`);
}

// Rename the pre-rename local registration, carrying its options over. A remote
// entry is not this server, so it stays and is reported.
for (const [where, holder] of [[`mcp.servers.${OLD}`, servers], [`mcp.${OLD}`, mcp]]) {
  const old = holder[OLD];
  if (old === undefined) continue;
  if (!isObject(old) || isHttp(old)) {
    console.error(`${tracked.real}: ${where} is not a local stdio server; left alone.`);
    continue;
  }
  delete holder[OLD];
  const moved = base === null;
  if (moved) base = old;
  lines.push(`  - ${where}${moved ? ' (renamed; its options carry over)' : ' (removed; the new entry is already registered)'}`);
}

const next = { ...(base ?? {}), type: 'local', command: [nodeCmd, entry] };
if (next.protocol === undefined) next.protocol = PROTOCOL;
servers[NAME] = next;
mcp.servers = servers;
config.mcp = mcp;

// The steering note is a file of its own; instructions loads it after AGENTS.md.
if (!Array.isArray(config.instructions)) {
  if (config.instructions !== undefined)
    throw new Error(`${tracked.real}: instructions is not an array; left unchanged. Add ${steerPath} by hand.`);
  config.instructions = [];
}
if (!config.instructions.includes(steerPath)) {
  config.instructions.push(steerPath);
  lines.push(`  + instructions: ${steerPath} (the steering note)`);
}

// Report what happened in the entry itself, without dumping unrelated config.
const previous = isObject(before.mcp?.servers?.[NAME]) ? before.mcp.servers[NAME] : null;
if (!isDeepStrictEqual(previous, next))
  lines.push(`  ${previous ? `< mcp.servers.${NAME} (before): ${shown(previous)}\n  ` : ''}> mcp.servers.${NAME} (after):  ${shown(next)}`);

// ── 2. steering file ─────────────────────────────────────────────────────────
const steerTracked = readTracked(steerPath);
const steerRaw = steerTracked.raw ?? '';
const blockAt = steerRaw.indexOf(BEGIN);
let steerBody = steerRaw;
if (steerRaw === '') {
  steerBody = `${STEER}\n`;
  lines.push(`  + create ${steerPath}`);
} else if (blockAt === -1) {
  steerBody = `${steerRaw}${steerRaw.endsWith('\n') ? '\n' : '\n\n'}${STEER}\n`;
  lines.push(`  + append the steering block to ${steerPath}`);
} else {
  const endAt = steerRaw.indexOf(END, blockAt + BEGIN.length);
  if (endAt === -1) throw new Error(`${steerPath} has the opening steering marker but no closing one; fix or remove that block by hand.`);
  const oldBlock = steerRaw.slice(blockAt, endAt + END.length);
  if (oldBlock !== STEER) {
    steerBody = steerRaw.slice(0, blockAt) + STEER + steerRaw.slice(endAt + END.length);
    lines.push(`  ~ replace the steering block in ${steerPath}`);
  }
}

const configChanged = !isDeepStrictEqual(before, config);
const steerChanged = steerBody !== steerRaw;

if (!configChanged && !steerChanged) process.exit(0);
if (mode === '--print') {
  console.log(configChanged ? `${tracked.real}\n${lines.join('\n')}` : `${steerPath}\n  ~ replace the steering block`);
  if (configChanged && raw.trim() && (hasComment(raw) || /,\s*[}\]]/.test(raw.replace(/"(?:[^"\\]|\\.)*"/g, '""'))))
    console.log('  (comments and formatting will be reset to 2-space JSON; the original is in the backup)');
  process.exit(0);
}

try {
  if (steerChanged) {
    const backup = writeWithBackup(steerTracked, steerBody);
    console.log(backup ? `changed ${steerPath} (backup: ${backup})` : `created ${steerPath}`);
  }
  if (configChanged) {
    const body = bom + JSON.stringify(config, null, 2) + (raw === '' || raw.endsWith('\n') ? '\n' : '');
    const backup = writeWithBackup(tracked, body);
    console.log(backup ? `changed ${tracked.real} (backup: ${backup})` : `created ${tracked.real}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
