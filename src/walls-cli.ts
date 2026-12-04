/**
 * walls-cli.ts — `e2e-proof-mcp walls …`: the human's side of the bot-wall rules
 * (DESIGN botwall-research-20261203 §11.2). It never starts the MCP server.
 *
 *   walls list                      every host web_fetch learned a wall at, by path shape
 *   walls inspect <host>            one host, as JSON
 *   walls reset <host> [pathShape]  as wall_rules reset: the day's render and window counts stay
 *   walls edit                      open walls/rules.json in $VISUAL / $EDITOR (made if absent), then validate it
 *   walls validate                  the strict schema check; exits 1 on an invalid file
 *
 * Header rules are written here, by the human: no MCP tool can write one.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

import { ownerOnlyDir } from './secrets.js';
import { wallHosts, type WallHostRow } from './wall-ladder.js';
import { checkRules, userRulesPath, wallsDir } from './wall-rules.js';
import { wallRules } from './tools/walls.js';

const USAGE = 'usage: e2e-proof-mcp walls list | inspect <host> | reset <host> [pathShape] | edit | validate\n';

const out = (s: string) => process.stdout.write(s);
const err = (s: string) => process.stderr.write(s);

/** One host as lines of text: labels, counts and times only. */
export function formatWallHost(h: WallHostRow): string {
  const head = `${h.host}${h.disabled ? '  (disabled)' : ''}  windows in 24 h: ${h.windows24h}${h.identity ? '  own identity' : ''}\n`;
  const keys = h.keys.map((k) =>
    [
      `  ${k.shape}`,
      k.state + (k.until ? ` until ${k.until}` : ''),
      `renders in 24 h: ${k.renders24h}`,
      ...(k.landings24h ? [`redirect landings in 24 h: ${k.landings24h}`] : []),
      ...(k.lastClass ? [`class ${k.lastClass}`] : []),
      ...(k.winner ? [`winner ${k.winner}`] : []),
      ...(k.pin ? [`pin ${k.pin}`] : []),
      ...(k.failed.length ? [`failed ${k.failed.join(',')}`] : []),
    ].join('  '),
  );
  return head + keys.map((l) => `${l}\n`).join('');
}

/** The schema check on the user's rules file: 0 valid (or absent), 1 invalid. */
export function validateUserRules(): number {
  const file = userRulesPath();
  if (!fs.existsSync(file)) {
    out(`no user rules file (${file}); nothing to check\n`);
    return 0;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    err(`invalid: ${file} is not valid JSON; web_fetch ignores the whole file\n`);
    return 1;
  }
  const checked = checkRules(raw, 'user');
  if (!checked.ok) {
    err(`invalid: ${checked.reason}; web_fetch ignores the whole file\n`);
    return 1;
  }
  out(`valid: ${file}\n`);
  return 0;
}

export async function wallsMain(argv: string[]): Promise<number> {
  const [cmd, a, b] = argv;
  switch (cmd) {
    case 'list': {
      const hosts = wallHosts(Date.now());
      out(hosts.length ? hosts.map(formatWallHost).join('') : 'no bot wall recorded on this machine\n');
      return 0;
    }
    case 'inspect':
    case 'reset': {
      if (!a) break;
      const r = wallRules(cmd === 'inspect' ? { action: 'inspect', host: a } : { action: 'reset', host: a, ...(b ? { pathShape: b } : {}) });
      if (!r.ok) {
        err(`${r.refusal}\n`);
        return 1;
      }
      out(cmd === 'inspect' ? `${JSON.stringify(r.value, null, 1)}\n` : `reset: ${formatWallHost(r.value as WallHostRow)}`);
      return 0;
    }
    case 'edit': {
      const file = userRulesPath();
      ownerOnlyDir(wallsDir());
      if (!fs.existsSync(file)) fs.writeFileSync(file, '{\n  "schema": 1\n}\n', { mode: 0o600, flag: 'wx' });
      const [editor, ...args] = (process.env.VISUAL || process.env.EDITOR || 'vi').split(/\s+/).filter(Boolean);
      const run = spawnSync(editor, [...args, file], { stdio: 'inherit' });
      if (run.error || run.status !== 0) {
        err(`the editor (${editor}) did not exit cleanly\n`);
        return 1;
      }
      return validateUserRules();
    }
    case 'validate':
      return validateUserRules();
  }
  err(USAGE);
  return 2;
}
