#!/usr/bin/env node
// merge-crush.mjs — register e2e-proof-mcp with Crush in its global config,
// without disturbing anything else. Used by install.sh / install.ps1. Crush has
// no `mcp add` CLI subcommand; its config is a file, so this edits the file.
//
//   node merge-crush.mjs <node> <dist/index.js> --print   # preview (empty = no change)
//   node merge-crush.mjs <node> <dist/index.js> --write   # apply in place
//
// Where it writes, and why:
//   - Crush's global config folder is $CRUSH_GLOBAL_CONFIG when set, otherwise
//     $XDG_CONFIG_HOME/crush, default ~/.config/crush on every OS, Windows
//     included. It holds crushrc (bash, the current format) and crush.json
//     (legacy JSON, still read). Both were measured on Crush v0.100.0.
//   - Also measured on v0.100.0: when both files name the same MCP server, the
//     crush.json entry wins, whatever the docs say. So an entry that already sits
//     in crush.json is updated there (other keys kept); otherwise a marked block
//     goes into crushrc, and a re-run replaces that block rather than adding one.
//
// A new entry gets timeout 300. Crush's default is 10 seconds.
//
// The pre-rename registration is renamed: a local `playwright-mcp` entry in
// crush.json becomes the e2e-proof-mcp one in place (its options kept), and the
// old installer's marked playwright-mcp block in crushrc is replaced by ours
// (or dropped when crush.json registers the server). Every changed file is
// backed up first (config-io.mjs).
import os from 'node:os';
import path from 'node:path';
import { readTracked, writeWithBackup } from './config-io.mjs';

const NAME = 'e2e-proof-mcp';
const OLD = 'playwright-mcp';
const TIMEOUT = 300;
const BEGIN = `# >>> ${NAME} (written by its installer; a re-run replaces this block) >>>`;
const END = `# <<< ${NAME} <<<`;

const [nodeCmd, entry, mode = '--print'] = process.argv.slice(2);
if (!nodeCmd || !entry || !['--print', '--write'].includes(mode)) {
  console.error('usage: merge-crush.mjs <node> <dist/index.js> [--print|--write]');
  process.exit(2);
}

const configDir =
  process.env.CRUSH_GLOBAL_CONFIG ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'crush');
const rcFile = path.join(configDir, 'crushrc');
const jsonFile = path.join(configDir, 'crush.json');

/** Single-quote for bash: nothing inside is expanded, and ' becomes '\''. */
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const block = [
  BEGIN,
  `mcp add ${NAME} --type stdio --command ${sq(nodeCmd)} --args ${sq(entry)} --timeout ${TIMEOUT}`,
  END,
].join('\n');

const changes = []; // { tracked, body, note }
const isHttp = (e) => e.url !== undefined || ['http', 'sse'].includes(e.type);
/** An entry as printed: env keys shown, their values never (they can be secrets). */
const shown = (e) => JSON.stringify(e && typeof e === 'object' && e.env && typeof e.env === 'object'
  ? { ...e, env: Object.fromEntries(Object.keys(e.env).map((k) => [k, '<redacted>'])) } : e);

// ── crush.json: update an existing entry in place ─────────────────────────────
let jsonHasEntry = false;
const jsonTracked = readTracked(jsonFile);
if (jsonTracked.raw !== null) {
  const raw = jsonTracked.raw;
  let config;
  try {
    config = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    // Crush accepts JSON with comments and trailing commas; JSON.parse does not.
    // Leave such a file alone. If it names this server, say so, because that
    // entry would win over the crushrc block and could point at an old path.
    if (raw.includes(`"${NAME}"`) || raw.includes(`"${OLD}"`)) {
      console.error(
        `${jsonFile} mentions ${NAME} but could not be parsed (${err.message}). ` +
          `Set its command to ${JSON.stringify(nodeCmd)} and args to ${JSON.stringify([entry])} by hand.`,
      );
      process.exit(1);
    }
  }
  const current = config?.mcp?.[NAME];
  const old = config?.mcp?.[OLD];
  let renameOld = false;
  if (old && typeof old === 'object') {
    if (isHttp(old)) console.error(`${jsonFile}: mcp.${OLD} uses HTTP; left alone.`);
    else renameOld = true;
  }
  const base = current && typeof current === 'object' ? current : renameOld ? old : null;
  if (base) {
    jsonHasEntry = true;
    const next = { ...base, type: 'stdio', command: nodeCmd, args: [entry] };
    if (next.timeout === undefined) next.timeout = TIMEOUT;
    if (renameOld || JSON.stringify(next) !== JSON.stringify(current)) {
      const notes = [];
      if (renameOld) {
        notes.push(`  mcp.${OLD} (removed): ${shown(old)}`);
        delete config.mcp[OLD];
      }
      if (current !== base) notes.push(`  mcp.${NAME} (before): ${shown(current)}`);
      notes.push(`  mcp.${NAME} (after):  ${shown(next)}`);
      config.mcp[NAME] = next;
      changes.push({ tracked: jsonTracked, body: JSON.stringify(config, null, 2) + '\n', note: notes.join('\n') });
    }
  }
}

// ── crushrc: replace our block, or append it when crush.json has no entry ─────
const rcTracked = readTracked(rcFile);
const rc = rcTracked.raw ?? '';
let lines = rc.split(/\r?\n/);
/** The marked block written for `name`: [begin, end] line indexes, or null. */
function markedBlock(name) {
  const begin = lines.findIndex((l) => l.startsWith(`# >>> ${name} `));
  if (begin === -1) return null;
  const end = lines.indexOf(`# <<< ${name} <<<`, begin + 1);
  if (end === -1) {
    console.error(`${rcFile} has the opening ${name} marker but no closing one. Fix or remove that block by hand.`);
    process.exit(1);
  }
  return [begin, end];
}
const rcNotes = [];
const oldBlock = markedBlock(OLD);
if (oldBlock) {
  // The pre-rename block takes ours in its place, unless ours is already
  // registered elsewhere; then it just goes.
  const [b, e] = oldBlock;
  const replace = !jsonHasEntry && !markedBlock(NAME);
  rcNotes.push(`  ${replace ? 'replacing' : 'removing'} the old ${OLD} block:\n${lines.slice(b, e + 1).join('\n')}`);
  lines = [...lines.slice(0, b), ...(replace ? block.split('\n') : []), ...lines.slice(e + 1)];
}
const ours = markedBlock(NAME);
if (ours) {
  const [begin, end] = ours;
  if (lines.slice(begin, end + 1).join('\n') !== block) {
    lines = [...lines.slice(0, begin), ...block.split('\n'), ...lines.slice(end + 1)];
    rcNotes.push(`  replacing the ${NAME} block:\n${block}`);
  }
}
let rcBody = lines.join('\n');
if (!ours && !jsonHasEntry) {
  const sep = rc === '' ? '' : rc.endsWith('\n') ? '\n' : '\n\n';
  rcBody = `${rc}${sep}${block}\n`;
  rcNotes.push(`  appending:\n${block}`);
}
if (rcNotes.length) changes.push({ tracked: rcTracked, body: rcBody, note: rcNotes.join('\n') });

if (mode === '--print') {
  for (const c of changes) console.log(`${c.tracked.real}\n${c.note}`);
  process.exit(0);
}

try {
  for (const c of changes) {
    const backup = writeWithBackup(c.tracked, c.body);
    console.log(backup ? `changed ${c.tracked.real} (backup: ${backup})` : `created ${c.tracked.real}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
process.exit(0);
