#!/usr/bin/env node
// install-skills.mjs — copy the skills this package ships (skills/<name>/) into
// every Claude Code account's skills folder and into ~/.agents/skills for Codex.
// Used by install.sh / install.ps1.
//
//   node install-skills.mjs <skills-dir> --print   # preview (empty = no change)
//   node install-skills.mjs <skills-dir> --write   # copy, printing each file written
//
// Accounts are the ones merge-claude.mjs registers with (config-io.mjs
// claudeAccounts). Only files the package ships are written; anything else in a
// skill folder is left alone. A file that differs is backed up beside itself
// first (config-io.mjs); a file already equal is not touched. A skill folder or
// file that is a symlink belongs to the user (a dev checkout, say) and is left
// alone with a note.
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
const targets = [...claudeAccounts(home).map((a) => path.join(a.dir, 'skills')), path.join(home, '.agents', 'skills')];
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
process.exit(failed ? 1 : 0);
