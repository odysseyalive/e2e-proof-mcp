#!/usr/bin/env node
// merge-deny.mjs — merge the e2e-proof-mcp deny rules into a Claude Code
// settings.json without disturbing any other key. Used by install.sh / install.ps1.
//
//   node merge-deny.mjs <settings.json> --print   # preview the diff (empty = no change)
//   node merge-deny.mjs <settings.json> --write   # apply the merge in place
//   node merge-deny.mjs <settings.json> --allow-hint   # say how to allow the session tools (empty = all allowed)
//
// --allow-session-tools (with --print or --write; install.sh --allow-session-tools,
// install.ps1 -AllowSessionTools, or E2E_PROOF_MCP_ALLOW_SESSION_TOOLS=1) also adds
// the three human-in-a-window session tools to permissions.allow. Opt-in only:
// without it permissions.allow is never touched. A rule that permissions.deny or
// .ask already names (the tool, or the whole server) is left out and reported on
// stderr, since deny and ask win over allow and the user put it there.
// Only this one settings.json, as for the deny rules: other accounts and
// project files are the user's to change.
//
// The deny list routes page fetches through e2e-proof-mcp's web_fetch and
// blocks the claude-in-chrome extension's tools. Native WebSearch is NOT denied:
// web search/discovery runs on Claude's server-side WebSearch, verified with
// web_fetch by the web-search skill (DEC-2026-06-08-native-websearch-webfetch-doublecheck).
//
// A missing settings.json reads as {} and is created by --write; an existing
// one is backed up first (config-io.mjs).
import { readTracked, writeWithBackup } from './config-io.mjs';

const DENY = ['WebFetch', 'mcp__claude-in-chrome'];
// WebSearch was denied in earlier versions; the architecture now uses native
// WebSearch for discovery, so remove it on upgrade.
const REMOVE = ['WebSearch'];
// The tools that open a window for the human (login, challenge) or bind a session
// the human captured. Claude Code may ask, or in auto mode deny, before each runs.
export const SESSION_ALLOW = [
  'mcp__e2e-proof-mcp__session_solve_challenge',
  'mcp__e2e-proof-mcp__session_login',
  'mcp__e2e-proof-mcp__session_attach',
];
const SERVER_WIDE = ['mcp__e2e-proof-mcp', 'mcp__e2e-proof-mcp__*'];

const file = process.argv[2];
const rest = process.argv.slice(3);
const mode = rest.find((a) => a !== '--allow-session-tools') ?? '--print';
const allowTools = rest.includes('--allow-session-tools');
if (!file) {
  console.error('usage: merge-deny.mjs <settings.json> [--print|--write|--allow-hint] [--allow-session-tools]');
  process.exit(2);
}

let settings;
let tracked;
try {
  tracked = readTracked(file);
  const raw = (tracked.raw ?? '').trim();
  settings = raw ? JSON.parse(raw) : {};
} catch (err) {
  console.error(`cannot parse ${file}: ${err.message}`);
  process.exit(1);
}

const perms = (settings.permissions ??= {});
const existing = Array.isArray(perms.deny) ? perms.deny : [];
const toAdd = DENY.filter((d) => !existing.includes(d));
const toRemove = REMOVE.filter((d) => existing.includes(d));

const listOf = (key) => (Array.isArray(perms[key]) ? perms[key] : []);
const allowed = listOf('allow');
/** Where a session rule is already held back: deny or ask naming it or the whole server. */
const heldIn = (rule) => ['deny', 'ask'].find((key) => listOf(key).some((r) => r === rule || SERVER_WIDE.includes(r)));
const missing = SESSION_ALLOW.filter((r) => !allowed.includes(r));
const toAllow = allowTools ? missing.filter((r) => !heldIn(r)) : [];
const denyChanges = toAdd.length > 0 || toRemove.length > 0;
if (allowTools && (mode === '--print' || mode === '--write'))
  for (const r of missing.filter(heldIn))
    console.error(`  not allowing ${r}: permissions.${heldIn(r)} already names it, and it wins over allow. Remove it there to allow the tool.`);

if (mode === '--allow-hint') {
  if (missing.length === 0) process.exit(0);
  console.log('  Optional: Claude Code may ask, or in auto mode deny, before these tools run. Each one opens a');
  console.log('  window the human acts in, or binds a session the human saved. To let them run, add to');
  console.log('  permissions.allow in ~/.claude/settings.json (every project) or in a project\'s');
  console.log('  .claude/settings.local.json (that project only):');
  for (const r of missing) console.log(`    "${r}"`);
  console.log('  or re-run the installer with --allow-session-tools (install.ps1: -AllowSessionTools;');
  console.log('  one-line install: E2E_PROOF_MCP_ALLOW_SESSION_TOOLS=1).');
  process.exit(0);
}

if (mode === '--print') {
  if (!denyChanges && toAllow.length === 0) process.exit(0);
  if (denyChanges) {
    const after = [...existing.filter((d) => !toRemove.includes(d)), ...toAdd];
    console.log(`  permissions.deny (before): ${JSON.stringify(existing)}`);
    console.log(`  permissions.deny (after):  ${JSON.stringify(after)}`);
    if (toAdd.length) console.log(`  adding: ${toAdd.join(', ')}`);
    if (toRemove.length) console.log(`  removing: ${toRemove.join(', ')} (no longer denied)`);
  }
  if (toAllow.length) {
    console.log(`  permissions.allow (before): ${JSON.stringify(allowed)}`);
    console.log(`  permissions.allow (after):  ${JSON.stringify([...allowed, ...toAllow])}`);
    console.log(`  allowing: ${toAllow.join(', ')}`);
  }
  process.exit(0);
}

if (mode === '--write') {
  if (!denyChanges && toAllow.length === 0) process.exit(0);
  perms.deny = [...existing.filter((d) => !toRemove.includes(d)), ...toAdd];
  if (toAllow.length) perms.allow = [...allowed, ...toAllow];
  try {
    const backup = writeWithBackup(tracked, JSON.stringify(settings, null, 2) + '\n');
    console.log(backup ? `changed ${tracked.real} (backup: ${backup})` : `created ${tracked.real}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  process.exit(0);
}

console.error(`unknown mode: ${mode}`);
process.exit(2);
