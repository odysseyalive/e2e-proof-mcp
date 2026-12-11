#!/usr/bin/env node
// install-skills.mjs — copy the skills this package ships (skills/<name>/) into
// every Claude Code account's skills folder, into ~/.agents/skills for Codex,
// and into OpenCode's global skills folder ($XDG_CONFIG_HOME/opencode/skills,
// default ~/.config/opencode/skills). Used by install.sh / install.ps1.
//
//   node install-skills.mjs <skills-dir> --print   # preview (empty = no change)
//   node install-skills.mjs <skills-dir> --write   # copy, printing each file written
//
// Accounts are the ones merge-claude.mjs registers with (config-io.mjs
// claudeAccounts). Only files the package ships are written; anything else in a
// skill folder is left alone. A file that differs is backed up beside itself
// first (config-io.mjs); a file already equal is not touched. A skill folder or
// file that is a symlink belongs to the user (a dev checkout, say) and is left
// alone with a note. A skill the package has renamed (RETIRED) has its old copy
// removed from every target, so no stale slash command stays beside the new one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeAccounts, readTracked, writeWithBackup } from './config-io.mjs';

const [source, mode = '--print'] = process.argv.slice(2);
if (!source || !['--print', '--write'].includes(mode)) {
  console.error('usage: install-skills.mjs <skills-dir> [--print|--write]');
  process.exit(2);
}

/** Regular files under `dir`, as relative paths. */
function filesUnder(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => e.isDirectory() ? filesUnder(dir, path.join(rel, e.name)) : e.isFile() ? [path.join(rel, e.name)] : []);
}
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
/** The first existing component of `rel` under `base` that is a symlink, or null. */
function linkOnPath(base, rel) {
  let p = base;
  for (const part of rel.split(path.sep)) {
    p = path.join(p, part);
    if (isLink(p)) return p;
  }
  return null;
}

const home = os.homedir();
const opencodeSkills = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode', 'skills');
const targets = [
  ...claudeAccounts(home).map((a) => path.join(a.dir, 'skills')),
  path.join(home, '.agents', 'skills'),
  opencodeSkills,
];
let failed = false;
for (const skill of fs.readdirSync(source).sort()) {
  const from = path.join(source, skill);
  if (!fs.statSync(from).isDirectory()) continue;
  for (const base of targets) {
    for (const rel of filesUnder(from)) {
      const link = linkOnPath(base, path.join(skill, rel));
      if (link) { console.error(`left alone: ${link} is a symlink (yours); ${skill} not copied there`); break; }
      const file = path.join(base, skill, rel);
      const body = fs.readFileSync(path.join(from, rel));
      const tracked = readTracked(file);
      if (tracked.bytes?.equals(body)) continue;
      if (mode === '--print') {
        console.log(`${file}\n  ${tracked.bytes ? 'replace with the packaged copy (yours is backed up)' : 'create'}`);
        continue;
      }
      try {
        const backup = writeWithBackup(tracked, body);
        console.log(backup ? `changed ${file} (backup: ${backup})` : `created ${file}`);
      } catch (err) {
        console.error(`left alone: ${file}: ${err.message}`);
        failed = true;
      }
    }
  }
}

// Skills renamed since an earlier release: old installed name -> new name. A folder
// that holds only the SKILL.md shipped under the old name is removed whole; one that
// also holds other files (yours, or the backup of an edit you made) keeps them and
// loses only that SKILL.md, so the old skill no longer loads. A symlink is yours and
// is left alone, and so is a SKILL.md whose frontmatter names another skill.
const RETIRED = { 'project-convert': 'playwright-mcp-migrate' };
for (const [old, now] of Object.entries(RETIRED)) {
  const named = new RegExp(`^---\\r?\\n(?:[^\\n]*\\n)*?name:[ \\t]*${old}[ \\t]*\\r?\\n`);
  for (const base of targets) {
    const dir = path.join(base, old);
    let st;
    try { st = fs.lstatSync(dir); } catch { continue; }
    if (st.isSymbolicLink()) { console.error(`left alone: ${dir} is a symlink (yours); the retired ${old} skill was not removed there`); continue; }
    if (!st.isDirectory()) continue;
    const skill = path.join(dir, 'SKILL.md');
    let body = null;
    try { if (fs.lstatSync(skill).isFile()) body = fs.readFileSync(skill, 'utf8'); } catch { /* none */ }
    if (body === null) continue;
    if (!named.test(body)) { console.error(`left alone: ${skill} does not name the retired ${old} skill`); continue; }
    const whole = fs.readdirSync(dir).every((n) => n === 'SKILL.md');
    const what = whole ? dir : skill;
    if (mode === '--print') { console.log(`${what}\n  remove (the ${old} skill is now ${now})`); continue; }
    try {
      fs.rmSync(what, { recursive: whole });
      console.log(`removed ${what} (the ${old} skill is now ${now}${whole ? '' : '; the other files there are kept'})`);
    } catch (err) {
      console.error(`left alone: ${what}: ${err.message}`);
      failed = true;
    }
  }
}
process.exit(failed ? 1 : 0);
