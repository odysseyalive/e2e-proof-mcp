#!/usr/bin/env node
// merge-claude.mjs — register e2e-proof-mcp with every Claude Code account in
// this user's home, and move each one off the pre-rename playwright-mcp server.
// Used by install.sh / install.ps1.
//
//   node merge-claude.mjs <node> <dist/index.js> --print   # preview (empty = no change)
//   node merge-claude.mjs <node> <dist/index.js> --write   # apply, then summarise
//
// Accounts are found from the home directory only (never CLAUDE_CONFIG_DIR, which
// names one account at most): ~/.claude with ~/.claude.json, plus every ~/.claude-*
// directory that holds its own .claude.json. Every file of an account is planned
// first, writing nothing; one that cannot be read, or a rule that cannot be
// rewritten, stops the account. Then, in this order:
//   1. settings*.json: each deny/ask rule naming mcp__playwright-mcp gets its
//      mcp__e2e-proof-mcp form added BESIDE it (hook matchers become old|new).
//   2. .claude.json: the user-scope and every per-project playwright-mcp entry is
//      removed and e2e-proof-mcp is registered at user scope (the file is edited
//      directly; `claude mcp add` reaches one account and no project scope).
//   3. settings*.json again, only once what is on disk shows no playwright-mcp
//      server registered anywhere (user, projects, each project's .mcp.json): the
//      old rules go and allow rules are renamed. Until then both names stay
//      denied. So whatever is registered has a covering deny at every step and
//      after any failed write.
//   And CLAUDE.md: the steering block the old installer wrote is replaced by the
//      current one, matched as exact text only. Anything else is left alone and
//      reported. The default account gets the block when it has none.
// Every changed file is backed up first (config-io.mjs); an unchanged file is not
// touched. Exit 1 when some account was left unchanged; the others still run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { claudeAccounts, readTracked, utf8Exact, writeWithBackup } from './config-io.mjs';

const NAME = 'e2e-proof-mcp';
const OLD = 'playwright-mcp';

// The one copy of the steering block (install.sh and install.ps1 call this script).
const STEER_MARK = `<!-- ${NAME} steering -->`;
const STEER = [
  STEER_MARK,
  'Use e2e-proof-mcp for browser work: reviewing and debugging local dev servers',
  '(localhost/127.0.0.1) and live sites, screenshots, and fetching/rendering pages.',
  'For web SEARCH, use the native WebSearch tool for discovery, then verify and cite',
  "the top results with e2e-proof-mcp's web_fetch — or just run the /web-search",
  'skill, which does that discover→verify pass for you. Use web_fetch instead of the',
  "built-in WebFetch, and e2e-proof-mcp's browser_* tools instead of the",
  'claude-in-chrome extension. Do NOT scrape search engines. Clean up temporary',
  'screenshots and files at the end of every debug session.',
].join('\n');
// What earlier installers wrote, byte for byte (git history of install.sh):
// OLD_STEER from a248db3 to 231d471^, OLDEST_STEER at d29a200. BARE_STEER is the
// first without its marker line, as it reads once the marker was removed by hand.
const OLD_STEER = STEER.replaceAll(NAME, OLD);
const OLDEST_STEER = [
  `<!-- ${OLD} steering -->`,
  'Use playwright-mcp for ALL browser work: reviewing and debugging local dev',
  'servers (localhost/127.0.0.1) and live sites, screenshots, and web search/fetch.',
  'Use its web_search/web_fetch instead of the built-in WebSearch/WebFetch, and its',
  'browser_* tools instead of the claude-in-chrome extension. Clean up temporary',
  'screenshots and files at the end of every debug session.',
].join('\n');
const BARE_STEER = OLD_STEER.slice(OLD_STEER.indexOf('\n') + 1);

// mcp__playwright-mcp as a whole server name: not mcp__playwright-mcp-x. A hook
// matcher is a regex, so `playwright\-mcp` (an escaped hyphen) is the same name.
const RULE_RE = /^mcp__playwright\\?-mcp(?=$|__|[^A-Za-z0-9_-])/;
const MATCHER_RE = /(^|[^A-Za-z0-9_-])mcp__playwright\\?-mcp(?=$|__|[^A-Za-z0-9_-])/g;
const OLD_ANY = /mcp__playwright\\?-mcp(?![A-Za-z0-9-])/;
const NEW_PREFIX = `mcp__${NAME}`;

const [nodeCmd, entry, mode = '--print'] = process.argv.slice(2);
if (!nodeCmd || !entry || !['--print', '--write'].includes(mode)) {
  console.error('usage: merge-claude.mjs <node> <dist/index.js> [--print|--write]');
  process.exit(2);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isHttp = (e) => isObject(e) && (e.url !== undefined || ['http', 'sse'].includes(e.type));
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
/**
 * A small regular file's text, through links, without hanging: opened
 * non-blocking (a FIFO or device returns at once), then checked on the open fd.
 * Anything else throws, which a caller reads as "cannot be read".
 */
const MAX_READ = 1024 * 1024;
function readSmall(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
    if (st.size > MAX_READ) throw Object.assign(new Error('too big'), { code: 'EFBIG' });
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}
const leftAlone = (file, why) => console.error(`left alone: ${file}: ${why}`);
/** JSON body in the file's own shape: 2-space indent, its trailing newline kept or not. */
const jsonBody = (value, raw) => JSON.stringify(value, null, 2) + (raw.endsWith('\n') ? '\n' : '');

function parseJson(tracked) {
  try {
    return tracked.raw.trim() ? JSON.parse(tracked.raw) : {};
  } catch (err) {
    throw new Error(`cannot parse ${tracked.real} (${err.message})`);
  }
}

/** Every string under `value` that still names mcp__playwright-mcp, as dotted paths. */
function stillNamed(value, at = '') {
  if (typeof value === 'string') return OLD_ANY.test(value) ? [at] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => stillNamed(v, `${at}[${i}]`));
  if (isObject(value)) return Object.entries(value).flatMap(([k, v]) => stillNamed(v, at ? `${at}.${k}` : k));
  return [];
}
/** Positions that grant or guard access: the permission lists and the hook matchers. */
const guardPositions = (s) => ({
  permissions: isObject(s.permissions) ? { allow: s.permissions.allow, deny: s.permissions.deny, ask: s.permissions.ask } : undefined,
  hooks: isObject(s.hooks) ? Object.fromEntries(Object.entries(s.hooks).map(([e, g]) =>
    [e, Array.isArray(g) ? g.map((x) => (isObject(x) ? x.matcher : undefined)) : undefined])) : undefined,
});
const renameRule = (s) => s.replace(MATCHER_RE, `$1${NEW_PREFIX}`);

// ── 1. settings*.json ─────────────────────────────────────────────────────────
/**
 * Two ways to move a settings file, chosen per account AFTER its registrations
 * are written and checked (see main):
 *   'rename' — the account is clean (no playwright-mcp server left anywhere): every
 *              rule and matcher is renamed in place; an old rule whose new form is
 *              already listed goes.
 *   'add'    — something still registers playwright-mcp: every deny/ask rule is
 *              KEPT and its new form added beside it, a matcher becomes
 *              `old|new`, allow rules are untouched. Nothing that guards the old
 *              server is removed, and the new server is guarded too.
 */
function planSettings(file, how) {
  const tracked = readTracked(file);
  const settings = parseJson(tracked);
  if (!isObject(settings)) throw new Error(`${tracked.real} is not a JSON object`);
  const lines = [];
  if (isObject(settings.permissions)) {
    for (const key of ['allow', 'deny', 'ask']) {
      const list = settings.permissions[key];
      if (!Array.isArray(list)) continue;
      const out = [];
      for (const rule of list) {
        const next = typeof rule === 'string' && RULE_RE.test(rule) ? renameRule(rule) : null;
        if (next === null || next === rule) { out.push(rule); continue; }
        if (how === 'add') {
          out.push(rule);
          if (key === 'allow' || list.includes(next) || out.includes(next)) continue;
          out.push(next);
          lines.push(`  + permissions.${key}: ${next} (beside ${rule}, which is kept)`);
        } else if (list.includes(next) || out.includes(next)) {
          lines.push(`  - permissions.${key}: ${rule} (${next} is already there)`);
        } else {
          out.push(next);
          lines.push(`  - permissions.${key}: ${rule}`, `  + permissions.${key}: ${next}`);
        }
      }
      settings.permissions[key] = out;
    }
  }
  if (isObject(settings.hooks)) {
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) continue;
      groups.forEach((group, i) => {
        if (!isObject(group) || typeof group.matcher !== 'string') return;
        let renamed = group.matcher.replace(MATCHER_RE, `$1${NEW_PREFIX}`);
        // The 'add' form `old|new` collapses to `new` once the account is clean.
        for (let i = group.matcher.indexOf('|'); how === 'rename' && i !== -1; i = group.matcher.indexOf('|', i + 1))
          if (renameRule(group.matcher.slice(0, i)) === group.matcher.slice(i + 1) && group.matcher.slice(0, i) !== group.matcher.slice(i + 1)) { renamed = group.matcher.slice(i + 1); break; }
        if (renamed === group.matcher) return;
        if (how === 'add' && group.matcher.includes(NEW_PREFIX)) return;
        const next = how === 'add' ? `${group.matcher}|${renamed}` : renamed;
        lines.push(`  - hooks.${event}[${i}].matcher: ${group.matcher}`, `  + hooks.${event}[${i}].matcher: ${next}`);
        group.matcher = next;
      });
    }
  }
  // Fail closed: a rule or matcher this cannot rewrite still names the old server,
  // and a stale deny or guard hook no longer covers the renamed one.
  if (how === 'rename') {
    const stale = stillNamed(guardPositions(settings));
    if (stale.length) throw new Error(`${tracked.real}: ${stale.join(', ')} still names mcp__${OLD} in a form this cannot rewrite; edit it by hand`);
  }
  // Elsewhere (a hook's command, say) it is a note, not a guard.
  for (const where of stillNamed({ ...settings, permissions: undefined, hooks: isObject(settings.hooks) ? Object.fromEntries(Object.entries(settings.hooks).map(([e, g]) => [e, Array.isArray(g) ? g.map((x) => (isObject(x) ? { ...x, matcher: undefined } : x)) : g])) : undefined }))
    leftAlone(tracked.real, `${where} still names mcp__${OLD} and was not rewritten. Edit it by hand if it should follow the rename.`);
  return lines.length ? { tracked, body: jsonBody(settings, tracked.raw), lines } : null;
}

// ── 2. .claude.json ───────────────────────────────────────────────────────────
function planRegistration(file) {
  const tracked = readTracked(file);
  const config = parseJson(tracked);
  if (!isObject(config)) throw new Error(`${tracked.real} is not a JSON object`);
  const lines = [];
  if (isObject(config.projects)) {
    for (const [project, settings] of Object.entries(config.projects)) {
      const servers = settings?.mcpServers;
      if (!isObject(servers) || !Object.hasOwn(servers, OLD)) continue;
      const where = `projects[${JSON.stringify(project)}].mcpServers.${OLD}`;
      if (isHttp(servers[OLD])) { leftAlone(tracked.real, `${where} uses HTTP; it is not this server`); continue; }
      delete servers[OLD];
      lines.push(`  - ${where}`);
    }
  }
  if (config.mcpServers !== undefined && !isObject(config.mcpServers))
    throw new Error(`${tracked.real}: mcpServers is not an object`);
  const servers = config.mcpServers ?? {};
  const current = servers[NAME];
  const old = servers[OLD];
  if (current !== undefined && (!isObject(current) || isHttp(current))) {
    leftAlone(tracked.real, `mcpServers.${NAME} is not a local stdio entry; not registered. Use another name for the remote server.`);
  } else {
    let base = current;
    if (old !== undefined) {
      if (!isObject(old) || isHttp(old)) leftAlone(tracked.real, `mcpServers.${OLD} uses HTTP; it is not this server`);
      else {
        delete servers[OLD];
        base ??= old;
        lines.push(`  - mcpServers.${OLD}`);
      }
    }
    const next = base ? { ...base, type: 'stdio', command: nodeCmd, args: [entry] } : { type: 'stdio', command: nodeCmd, args: [entry], env: {} };
    if (next.env === undefined) next.env = {};
    if (!isDeepStrictEqual(current, next)) {
      servers[NAME] = next;
      config.mcpServers = servers;
      lines.push(`  + mcpServers.${NAME}: ${nodeCmd} ${entry}${base ? ' (other options kept)' : ''}`);
    }
  }
  if (!lines.length) return null;
  const body = jsonBody(config, tracked.raw);
  if (jsonBody(parseJson(tracked), tracked.raw) !== tracked.raw)
    lines.push('  (its formatting will be normalised to 2-space JSON; the original is in the backup)');
  return { tracked, body, lines };
}

// ── 3. CLAUDE.md steering ─────────────────────────────────────────────────────
const lineNo = (text, at) => text.slice(0, at).split('\n').length;
const onLines = (text, at, len) => (at === 0 || text[at - 1] === '\n') &&
  (at + len === text.length || text[at + len] === '\n' || text[at + len] === '\r');

/** Every whole-line occurrence of a block, in LF and CRLF form. */
function occurrences(text, block) {
  const found = [];
  for (const [form, crlf] of [[block, false], [block.replaceAll('\n', '\r\n'), true]]) {
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1))
      if (onLines(text, at, form.length)) found.push({ at, end: at + form.length, crlf });
  }
  return found;
}

function planSteering(file, isDefault) {
  const tracked = readTracked(file);
  if (tracked.raw === null) {
    if (!isDefault) return null;
    return { tracked, body: `\n${STEER}\n`, lines: STEER.split('\n').map((l) => `  + ${l}`) };
  }
  if (!utf8Exact(tracked)) { leftAlone(tracked.real, 'not valid UTF-8; steering not checked'); return null; }
  const text = tracked.raw;
  const marked = [...occurrences(text, OLD_STEER), ...occurrences(text, OLDEST_STEER)];
  const bare = occurrences(text, BARE_STEER).filter((b) => !marked.some((m) => b.at >= m.at && b.end <= m.end));
  const spans = [...marked, ...bare];
  const hasNew = text.includes(STEER_MARK);
  if (spans.length > 1) {
    leftAlone(tracked.real, `the old steering block appears ${spans.length} times (lines ${spans.map((s) => lineNo(text, s.at)).join(', ')}); edit by hand`);
    return null;
  }
  if (spans.length === 1) {
    const { at, end, crlf } = spans[0];
    const removed = text.slice(at, end).split(/\r?\n/).map((l) => `  - ${l}`);
    if (hasNew) {
      // The current block is already there: drop the old one and one line break.
      const brk = text.startsWith('\r\n', end) ? 2 : text[end] === '\n' ? 1 : 0;
      const from = brk ? at : Math.max(0, at - (text.slice(0, at).endsWith('\r\n') ? 2 : text.slice(0, at).endsWith('\n') ? 1 : 0));
      return { tracked, body: text.slice(0, from) + text.slice(end + brk), lines: removed };
    }
    const block = crlf ? STEER.replaceAll('\n', '\r\n') : STEER;
    return { tracked, body: text.slice(0, at) + block + text.slice(end), lines: [...removed, ...STEER.split('\n').map((l) => `  + ${l}`)] };
  }
  const stray = text.search(/playwright-mcp steering|^Use playwright-mcp/m);
  if (stray !== -1) {
    leftAlone(tracked.real, `unrecognised steering at line ${lineNo(text, stray)}; it does not match what any installer wrote, so edit it by hand`);
    return null;
  }
  if (hasNew || !isDefault) return null;
  return { tracked, body: `${text}\n${STEER}\n`, lines: STEER.split('\n').map((l) => `  + ${l}`) };
}

// ── is any playwright-mcp server still registered? ────────────────────────────
/**
 * What still registers playwright-mcp for this account: its .claude.json (user
 * scope and every project, any transport) and each listed project's own
 * .mcp.json. A file that exists but cannot be read or parsed counts as
 * registering it: unproven is not clean.
 */
function registrationsLeft(config, file) {
  const left = [];
  if (!isObject(config)) return [`${file}: unreadable`];
  if (isObject(config.mcpServers) && Object.hasOwn(config.mcpServers, OLD)) left.push(`${file}: mcpServers.${OLD}`);
  for (const [p, s] of Object.entries(isObject(config.projects) ? config.projects : {})) {
    if (isObject(s?.mcpServers) && Object.hasOwn(s.mcpServers, OLD)) left.push(`${file}: projects[${JSON.stringify(p)}].mcpServers.${OLD}`);
    if (!path.isAbsolute(p)) continue;
    const mcp = path.join(p, '.mcp.json');
    let raw;
    try { raw = readSmall(mcp); } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') left.push(`${mcp}: cannot be read`);
      continue;
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { if (raw.includes(OLD)) left.push(`${mcp}: cannot be parsed and names ${OLD}`); continue; }
    if (isObject(parsed?.mcpServers) && Object.hasOwn(parsed.mcpServers, OLD)) left.push(`${mcp}: mcpServers.${OLD}`);
  }
  return left;
}

// ── structural check after a write ────────────────────────────────────────────
function remaining(account) {
  const found = [];
  const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  if (isFile(account.json)) found.push(...registrationsLeft(read(account.json), account.json));
  for (const f of settingsFiles(account.dir)) {
    const s = read(f);
    if (isObject(s)) for (const where of stillNamed(guardPositions(s))) found.push(`${f}: ${where}`);
  }
  return found;
}

function settingsFiles(dir) {
  if (!isDir(dir)) return [];
  return fs.readdirSync(dir).filter((n) => /^settings.*\.json$/.test(n)).sort()
    .map((n) => path.join(dir, n)).filter(isFile);
}

// ── main ──────────────────────────────────────────────────────────────────────
const accounts = claudeAccounts(os.homedir());
let failed = false;
const write = (p) => {
  const backup = writeWithBackup(p.tracked, p.body);
  console.log(backup ? `changed ${p.tracked.real} (backup: ${backup})` : `created ${p.tracked.real}`);
};
for (const account of accounts) {
  // Plan everything first, writing nothing: a file that cannot be read, or a rule
  // that cannot be rewritten, stops the account before any server is registered.
  let reg = null;
  let steer = null;
  let left = [];
  const files = settingsFiles(account.dir);
  try {
    for (const f of files) planSettings(f, 'rename');
    if (isFile(account.json)) {
      reg = planRegistration(account.json);
      left = registrationsLeft(reg ? JSON.parse(reg.body) : JSON.parse(readTracked(account.json).raw || '{}'), account.json);
    } else if (account.isDefault) {
      console.error(`${account.json} does not exist (Claude Code has not run yet). Register by hand once it has:`);
      console.error(`    claude mcp add --scope user ${NAME} -- "${nodeCmd}" "${entry}"`);
    }
    steer = planSteering(path.join(account.dir, 'CLAUDE.md'), account.isDefault);
  } catch (err) {
    leftAlone(account.dir, `${err.message}; this account was left unchanged`);
    failed = true;
    continue;
  }
  const keptNote = (why) => leftAlone(account.dir, `a ${OLD} registration remains (${why.join('; ')}); every deny/ask rule naming it is kept and the new name added beside it. Remove that registration, quit every Claude Code session and re-run to finish.`);
  if (mode === '--print') {
    const how = left.length ? 'add' : 'rename';
    const plans = [reg, steer, ...files.map((f) => planSettings(f, how))].filter(Boolean);
    for (const p of plans) console.log(`${p.tracked.real}\n${p.lines.join('\n')}`);
    if (left.length) keptNote(left);
    continue;
  }
  // Three phases, so that whatever server is registered has a covering deny at
  // every step and after any failure:
  //   1. settings: ADD each new rule beside its old one (matchers become old|new).
  //      A failure here stops the account with nothing else written.
  //   2. .claude.json (and CLAUDE.md): old registrations out, e2e-proof-mcp in. A
  //      failure leaves both names denied, which covers whatever is registered.
  //   3. re-read what is on disk; only when no playwright-mcp registration is left
  //      anywhere, drop the old rules. If that write fails, both names stay denied.
  let wrote = 0;
  try {
    for (const f of files) {
      const p = planSettings(f, 'add');
      if (p) { write(p); wrote++; }
    }
  } catch (err) {
    leftAlone(account.dir, `${err.message}; nothing else in this account was changed`);
    failed = true;
    continue;
  }
  try {
    for (const p of [reg, steer]) if (p) { write(p); wrote++; }
  } catch (err) {
    leftAlone(account.dir, `${err.message}; registration not fully removed, deny/ask rules carry both names. Quit every Claude Code session and re-run.`);
    failed = true;
    continue;
  }
  left = isFile(account.json) ? registrationsLeft((() => { try { return JSON.parse(fs.readFileSync(account.json, 'utf8')); } catch { return null; } })(), account.json) : [];
  if (!left.length) {
    try {
      for (const f of files) {
        const p = planSettings(f, 'rename');
        if (p) { write(p); wrote++; }
      }
    } catch (err) {
      leftAlone(account.dir, `${err.message}; the old rules stay beside the new ones (both names denied). Re-run to finish.`);
      failed = true;
      continue;
    }
  }
  if (left.length) keptNote(left);
  if (!wrote) console.log(`unchanged ${account.dir}`);
  const still = remaining(account);
  if (still.length) for (const r of still) console.log(`still names ${OLD}: ${r}`);
  else console.log(`verified ${account.dir}: no ${OLD} registration or permission rule remains`);
}
process.exit(failed ? 1 : 0);
