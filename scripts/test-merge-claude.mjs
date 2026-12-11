// T1 tests for scripts/merge-claude.mjs (and merge-deny.mjs's write path): the
// Stage 7 cut-over of every Claude Code account from playwright-mcp to
// e2e-proof-mcp. Every case runs the script as the installers do, in a fresh temp
// HOME with an environment built from scratch, so nothing can reach a real
// account (merge-claude reads os.homedir(), so HOME is what isolates it).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'merge-claude.mjs');
const DENY = path.join(HERE, 'merge-deny.mjs');
const SKILLS = path.join(HERE, 'install-skills.mjs');
const SKILLS_DIR = path.join(HERE, '..', 'skills');
const ENTRY = '/opt/x/dist/index.js';

// What the old installers wrote, copied here from git history (install.sh at
// 231d471^ and d29a200) rather than from merge-claude.mjs, so a drift in the
// script's copy is caught.
const OLD_BLOCK = `<!-- playwright-mcp steering -->
Use playwright-mcp for browser work: reviewing and debugging local dev servers
(localhost/127.0.0.1) and live sites, screenshots, and fetching/rendering pages.
For web SEARCH, use the native WebSearch tool for discovery, then verify and cite
the top results with playwright-mcp's web_fetch — or just run the /web-search
skill, which does that discover→verify pass for you. Use web_fetch instead of the
built-in WebFetch, and playwright-mcp's browser_* tools instead of the
claude-in-chrome extension. Do NOT scrape search engines. Clean up temporary
screenshots and files at the end of every debug session.`;
const OLDEST_BLOCK = `<!-- playwright-mcp steering -->
Use playwright-mcp for ALL browser work: reviewing and debugging local dev
servers (localhost/127.0.0.1) and live sites, screenshots, and web search/fetch.
Use its web_search/web_fetch instead of the built-in WebSearch/WebFetch, and its
browser_* tools instead of the claude-in-chrome extension. Clean up temporary
screenshots and files at the end of every debug session.`;
const NEW_BLOCK = OLD_BLOCK.replaceAll('playwright-mcp', 'e2e-proof-mcp');
const BARE_BLOCK = OLD_BLOCK.split('\n').slice(1).join('\n');
const TAIL = `
## Messages from other agents

A prompt starting with \`[agent-msg from=NAME ...]\` was sent by another AI agent.
Reply only when there is something to say, never just to acknowledge.
`;

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-merge-claude-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function run(home, mode = '--write', script = SCRIPT, args = [process.execPath, ENTRY]) {
  assert.ok(path.resolve(home).startsWith(path.resolve(os.tmpdir()) + path.sep), 'refusing to run outside a temp HOME');
  // Built from scratch: no CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_* or CRUSH_* leaks in.
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
  return spawnSync(process.execPath, [script, ...args, mode], { env, encoding: 'utf8', timeout: 15_000 });
}

function put(home, rel, content) {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}
const read = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(read(file));
const backups = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.bak'));

/** Every file under `dir`: path, mode and bytes, hashed. */
function treeHash(dir) {
  const h = crypto.createHash('sha256');
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      h.update(`${path.relative(dir, p)}\0${st.mode}\0`);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) h.update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

const oldEntry = (extra = {}) => ({ type: 'stdio', command: 'node', args: ['/old/dist/index.js'], env: {}, ...extra });

/** A home shaped like a machine before cut-over: a default and two named accounts. */
function legacyHome(t) {
  const home = makeHome(t);
  put(home, '.claude.json', {
    numStartups: 3,
    mcpServers: { 'playwright-mcp': oldEntry({ env: { TOKEN: 'secret-value' } }), other: { type: 'stdio', command: 'x', args: [], env: {} } },
    projects: {
      '/nonexistent-fixture/app-one': { allowedTools: [], mcpServers: { 'playwright-mcp': oldEntry() }, disabledMcpServers: ['claude.ai playwright-mcp'] },
      '/nonexistent-fixture/app-two': { allowedTools: [], mcpServers: {} },
    },
  });
  put(home, '.claude/CLAUDE.md', `\n${OLD_BLOCK}\n${TAIL}`);
  put(home, '.claude/settings.json', { permissions: { deny: ['WebFetch', 'mcp__playwright-mcp__browser_evaluate'], allow: ['mcp__playwright-mcp'] } });
  put(home, '.claude-alpha/.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  put(home, '.claude-alpha/CLAUDE.md', `${BARE_BLOCK}\n${TAIL}`);
  put(home, '.claude-alpha/settings.local.json', { hooks: { PreToolUse: [{ matcher: 'Bash|mcp__playwright-mcp__browser_.*', hooks: [] }] } });
  put(home, '.claude-beta/.claude.json', { mcpServers: {} });
  put(home, '.claude-beta/CLAUDE.md', '# beta notes\n');
  put(home, '.claude-nojson/settings.json', { permissions: { deny: ['mcp__playwright-mcp'] } });
  return home;
}

test('every account is cut over: user and project entries, steering, rules; a second run changes nothing', (t) => {
  const home = legacyHome(t);
  const untouched = read(path.join(home, '.claude-nojson/settings.json'));

  const preview = run(home, '--print');
  assert.equal(preview.status, 0, preview.stderr);
  for (const want of ['mcpServers.playwright-mcp', 'projects["/nonexistent-fixture/app-one"].mcpServers.playwright-mcp', 'permissions.deny: mcp__e2e-proof-mcp__browser_evaluate', '.claude-alpha'])
    assert.ok(preview.stdout.includes(want), `preview names ${want}`);
  assert.doesNotMatch(preview.stdout, /secret-value/, 'env values are never printed');
  assert.equal(backups(home).length, 0, 'preview writes nothing');

  const result = run(home);
  assert.equal(result.status, 0, result.stderr);
  const main = readJson(path.join(home, '.claude.json'));
  assert.equal(main.mcpServers['playwright-mcp'], undefined);
  assert.deepEqual(main.mcpServers['e2e-proof-mcp'], { type: 'stdio', command: process.execPath, args: [ENTRY], env: { TOKEN: 'secret-value' } });
  assert.deepEqual(main.mcpServers.other, { type: 'stdio', command: 'x', args: [], env: {} });
  assert.deepEqual(main.projects['/nonexistent-fixture/app-one'].mcpServers, {}, 'per-project entry removed');
  assert.equal(main.projects['/nonexistent-fixture/app-one'].mcpServers['e2e-proof-mcp'], undefined, 'no new per-project entry');
  assert.deepEqual(main.projects['/nonexistent-fixture/app-one'].disabledMcpServers, ['claude.ai playwright-mcp'], 'the claude.ai connector is not ours');
  assert.equal(main.numStartups, 3);
  assert.deepEqual(readJson(path.join(home, '.claude-alpha/.claude.json')).mcpServers, { 'e2e-proof-mcp': { type: 'stdio', command: process.execPath, args: [ENTRY], env: {} } });
  assert.deepEqual(readJson(path.join(home, '.claude-beta/.claude.json')).mcpServers['e2e-proof-mcp'].args, [ENTRY], 'registered where nothing was');
  assert.equal(read(path.join(home, '.claude-nojson/settings.json')), untouched, 'a dir with no .claude.json is not an account');

  // Steering: the block swapped, everything around it byte for byte.
  assert.equal(read(path.join(home, '.claude/CLAUDE.md')), `\n${NEW_BLOCK}\n${TAIL}`);
  assert.equal(read(path.join(home, '.claude-alpha/CLAUDE.md')), `${NEW_BLOCK}\n${TAIL}`, 'the bare block gets the marked one');
  assert.equal(read(path.join(home, '.claude-beta/CLAUDE.md')), '# beta notes\n', 'a non-default account with no block is left alone');

  // Summary names each changed file and its backup; the structural check passes.
  assert.match(result.stdout, /changed .*\.claude\.json \(backup: .*\.claude\.json\.e2e-proof-mcp-\d{8}T\d{6}\.\d{3}Z(-\d+)?\.bak\)/);
  assert.equal((result.stdout.match(/^verified /gm) ?? []).length, 3, result.stdout); // default, alpha, beta
  assert.doesNotMatch(result.stdout, /still names/);
  assert.equal(backups(home).length, 1);
  assert.equal(readJson(path.join(home, backups(home)[0])).mcpServers['playwright-mcp'].args[0], '/old/dist/index.js', 'backup is the original');

  // Idempotent: nothing to print, nothing written, no new backups.
  const before = treeHash(home);
  assert.equal(run(home, '--print').stdout, '');
  const again = run(home);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /^(changed|created) /m);
  assert.equal(treeHash(home), before, 'a second run changes no byte');
});

test('a deny on the old name becomes a deny on the new name, never a dropped deny (widening)', (t) => {
  const home = legacyHome(t);
  assert.equal(run(home).status, 0);
  const s = readJson(path.join(home, '.claude/settings.json'));
  assert.deepEqual(s.permissions.deny, ['WebFetch', 'mcp__e2e-proof-mcp__browser_evaluate'], 'the deny survives the rename');
  assert.deepEqual(s.permissions.allow, ['mcp__e2e-proof-mcp']);
  const alpha = readJson(path.join(home, '.claude-alpha/settings.local.json'));
  assert.equal(alpha.hooks.PreToolUse[0].matcher, 'Bash|mcp__e2e-proof-mcp__browser_.*', 'a guard hook in an alternation keeps covering the server');
});

test('rules: a duplicate is dropped, a look-alike server is kept, an unrecognised mention is reported loudly', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: {} });
  put(home, '.claude/settings.json', {
    permissions: { deny: ['mcp__playwright-mcp__x', 'mcp__e2e-proof-mcp__x', 'mcp__playwright-mcp-other__y'], ask: ['mcp__playwright-mcp__z'] },
    hooks: { PostToolUse: [{ matcher: 'mcp__playwright-mcp-other', hooks: [{ type: 'command', command: 'guard mcp__playwright-mcp__x' }] }] },
  });
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  const s = readJson(path.join(home, '.claude/settings.json'));
  assert.deepEqual(s.permissions.deny, ['mcp__e2e-proof-mcp__x', 'mcp__playwright-mcp-other__y']);
  assert.deepEqual(s.permissions.ask, ['mcp__e2e-proof-mcp__z']);
  assert.equal(s.hooks.PostToolUse[0].matcher, 'mcp__playwright-mcp-other');
  assert.match(r.stderr, /left alone: .*settings\.json: hooks\.PostToolUse\[0\]\.hooks\[0\]\.command still names mcp__playwright-mcp/);
  // A hook's command is not a guard position, so it is a note and the account still verifies:
  // the structural check covers registrations, permission lists and hook matchers.
  assert.match(r.stdout, /^verified /m);
});

test('a settings file that cannot be parsed stops its account: .claude.json and CLAUDE.md untouched, exit 1', (t) => {
  const home = makeHome(t);
  const json = put(home, '.claude-alpha/.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  const md = put(home, '.claude-alpha/CLAUDE.md', `${OLD_BLOCK}\n`);
  put(home, '.claude-alpha/settings.json', '{ "permissions": { "deny": ["mcp__playwright-mcp"], } }');
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  const before = [read(json), read(md)];
  const r = run(home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot parse .*settings\.json.*left unchanged/);
  assert.deepEqual([read(json), read(md)], before);
  assert.ok(readJson(path.join(home, '.claude.json')).mcpServers['e2e-proof-mcp'], 'other accounts still run');
});

test('HTTP entries named playwright-mcp are not this server: left alone and reported', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': { type: 'http', url: 'https://example.com/mcp' } } });
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /mcpServers\.playwright-mcp uses HTTP/);
  const cfg = readJson(path.join(home, '.claude.json'));
  assert.deepEqual(cfg.mcpServers['playwright-mcp'], { type: 'http', url: 'https://example.com/mcp' });
  assert.deepEqual(cfg.mcpServers['e2e-proof-mcp'].args, [ENTRY]);
});

test('steering: the oldest (d29a200) block and a CRLF file are matched exactly', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', {});
  put(home, '.claude/CLAUDE.md', `# mine\n\n${OLDEST_BLOCK}\n${TAIL}`);
  const crlf = (s) => s.replaceAll('\n', '\r\n');
  put(home, '.claude-alpha/.claude.json', {});
  put(home, '.claude-alpha/CLAUDE.md', crlf(`\n${OLD_BLOCK}\n${TAIL}`));
  assert.equal(run(home).status, 0);
  assert.equal(read(path.join(home, '.claude/CLAUDE.md')), `# mine\n\n${NEW_BLOCK}\n${TAIL}`);
  assert.equal(read(path.join(home, '.claude-alpha/CLAUDE.md')), crlf(`\n${NEW_BLOCK}\n${TAIL}`));
});

test('steering: an edited, a repeated or a non-UTF-8 old block is left byte-for-byte alone and reported', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', {});
  // One word changed: no installer wrote this, so it is not ours to replace.
  const edited = `\n${OLD_BLOCK.replace('Do NOT scrape', 'Never scrape')}\n${TAIL}`;
  const editedFile = put(home, '.claude/CLAUDE.md', edited);
  put(home, '.claude-alpha/.claude.json', {});
  const twice = `${OLD_BLOCK}\n\n${OLD_BLOCK}\n`;
  const twiceFile = put(home, '.claude-alpha/CLAUDE.md', twice);
  put(home, '.claude-beta/.claude.json', {});
  const badFile = path.join(home, '.claude-beta/CLAUDE.md');
  const bad = Buffer.concat([Buffer.from(`${OLD_BLOCK}\n`), Buffer.from([0xff, 0x0a])]);
  fs.writeFileSync(badFile, bad);
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(editedFile), edited);
  assert.equal(read(twiceFile), twice);
  assert.ok(fs.readFileSync(badFile).equals(bad));
  assert.match(r.stderr, /CLAUDE\.md: unrecognised steering at line 2; .*edit it by hand/);
  assert.match(r.stderr, /CLAUDE\.md: the old steering block appears 2 times \(lines 1, 11\)/);
  assert.match(r.stderr, /CLAUDE\.md: not valid UTF-8/);
  assert.equal(backups(path.join(home, '.claude')).length, 0);
});

test('steering: old block beside the current one is removed; no block at all gets one appended (default only)', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', {});
  put(home, '.claude/CLAUDE.md', `# top\n${OLD_BLOCK}\n\n${NEW_BLOCK}\n${TAIL}`);
  put(home, '.claude-alpha/.claude.json', {});
  assert.equal(run(home).status, 0);
  assert.equal(read(path.join(home, '.claude/CLAUDE.md')), `# top\n\n${NEW_BLOCK}\n${TAIL}`);
  assert.equal(fs.existsSync(path.join(home, '.claude-alpha/CLAUDE.md')), false);

  const fresh = makeHome(t);
  put(fresh, '.claude/CLAUDE.md', '# notes\n');
  const r = run(fresh);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read(path.join(fresh, '.claude/CLAUDE.md')), `# notes\n\n${NEW_BLOCK}\n`);
  assert.match(r.stderr, /\.claude\.json does not exist[\s\S]*claude mcp add --scope user e2e-proof-mcp/);
  assert.equal(fs.existsSync(path.join(fresh, '.claude.json')), false, 'never created');
});

test('an already cut-over home is left untouched with no backups', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: { 'e2e-proof-mcp': { type: 'stdio', command: process.execPath, args: [ENTRY], env: {} } } });
  put(home, '.claude/CLAUDE.md', `\n${NEW_BLOCK}\n`);
  const before = treeHash(home);
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^unchanged /m);
  assert.equal(treeHash(home), before);
});

test('merge-deny: a missing settings.json is created, a change is backed up, no change writes nothing', (t) => {
  const home = makeHome(t);
  const file = path.join(home, '.claude', 'settings.json');
  const created = run(home, '--write', DENY, [file]);
  assert.equal(created.status, 0, created.stderr);
  assert.deepEqual(readJson(file).permissions.deny, ['WebFetch', 'mcp__claude-in-chrome']);
  assert.equal(backups(path.dirname(file)).length, 0, 'nothing existed to back up');
  fs.writeFileSync(file, JSON.stringify({ permissions: { deny: ['WebSearch'] }, model: 'm' }));
  const changed = run(home, '--write', DENY, [file]);
  assert.match(changed.stdout, /changed .*settings\.json \(backup: /);
  assert.equal(backups(path.dirname(file)).length, 1);
  const before = treeHash(home);
  assert.equal(run(home, '--print', DENY, [file]).stdout, '');
  assert.equal(run(home, '--write', DENY, [file]).status, 0);
  assert.equal(treeHash(home), before);
});

test('install-skills: the packaged skill lands in every account and ~/.agents/skills; re-run is a no-op; a changed copy is backed up; a symlinked one is left alone', (t) => {
  const home = legacyHome(t);
  const shipped = read(path.join(SKILLS_DIR, 'playwright-mcp-migrate', 'SKILL.md'));
  assert.equal(run(home, '--print', SKILLS, [SKILLS_DIR]).status, 0);
  assert.equal(fs.existsSync(path.join(home, '.claude/skills')), false, 'preview writes nothing');
  const r = run(home, '--write', SKILLS, [SKILLS_DIR]);
  assert.equal(r.status, 0, r.stderr);
  for (const base of ['.claude', '.claude-alpha', '.claude-beta', '.agents', '.config/opencode'])
    assert.equal(read(path.join(home, base, 'skills/playwright-mcp-migrate/SKILL.md')), shipped, base);
  assert.equal(fs.existsSync(path.join(home, '.claude-nojson/skills')), false, 'not an account');
  const before = treeHash(home);
  assert.equal(run(home, '--print', SKILLS, [SKILLS_DIR]).stdout, '');
  assert.equal(run(home, '--write', SKILLS, [SKILLS_DIR]).status, 0);
  assert.equal(treeHash(home), before);
  const mine = path.join(home, '.claude-alpha/skills/playwright-mcp-migrate/SKILL.md');
  fs.writeFileSync(mine, 'my edit\n');
  fs.writeFileSync(path.join(home, '.claude-alpha/skills/playwright-mcp-migrate/notes.md'), 'mine\n');
  assert.match(run(home, '--write', SKILLS, [SKILLS_DIR]).stdout, /changed .*playwright-mcp-migrate\/SKILL\.md \(backup: /);
  assert.equal(read(mine), shipped);
  assert.equal(read(path.join(home, '.claude-alpha/skills/playwright-mcp-migrate/notes.md')), 'mine\n', 'files the package does not ship are left alone');
  const dev = path.join(home, 'dev-copy');
  fs.mkdirSync(dev);
  fs.writeFileSync(path.join(dev, 'SKILL.md'), 'dev\n');
  fs.rmSync(path.join(home, '.claude-beta/skills/playwright-mcp-migrate'), { recursive: true });
  fs.symlinkSync(dev, path.join(home, '.claude-beta/skills/playwright-mcp-migrate'));
  const l = run(home, '--write', SKILLS, [SKILLS_DIR]);
  assert.match(l.stderr, /left alone: .*\.claude-beta\/skills\/playwright-mcp-migrate is a symlink/);
  assert.equal(read(path.join(dev, 'SKILL.md')), 'dev\n', 'never written through a link');
});

test('install-skills: the retired project-convert copy is removed (whole when it is only ours), never through a link, never one naming another skill', (t) => {
  const home = legacyHome(t);
  const old = (base) => path.join(home, base, 'skills', 'project-convert');
  const put = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
  const oldSkill = '---\nname: project-convert\ndescription: old\n---\n\n# old\n';
  put(path.join(old('.claude'), 'SKILL.md'), oldSkill);
  put(path.join(old('.claude-alpha'), 'SKILL.md'), oldSkill);
  put(path.join(old('.claude-alpha'), 'notes.md'), 'mine\n');
  put(path.join(old('.agents'), 'SKILL.md'), '---\nname: something-else\n---\n');
  const dev = path.join(home, 'dev-old');
  put(path.join(dev, 'SKILL.md'), oldSkill);
  fs.mkdirSync(path.join(home, '.claude-beta', 'skills'), { recursive: true });
  fs.symlinkSync(dev, old('.claude-beta'));
  const before = treeHash(home);
  const p = run(home, '--print', SKILLS, [SKILLS_DIR]);
  assert.match(p.stdout, /\.claude\/skills\/project-convert\n  remove \(the project-convert skill is now playwright-mcp-migrate\)/);
  assert.equal(treeHash(home), before, 'preview writes nothing');
  const r = run(home, '--write', SKILLS, [SKILLS_DIR]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(old('.claude')), false, 'only our SKILL.md: the folder goes');
  assert.equal(fs.existsSync(path.join(old('.claude-alpha'), 'SKILL.md')), false, 'the old skill no longer loads');
  assert.equal(read(path.join(old('.claude-alpha'), 'notes.md')), 'mine\n', 'files of yours are kept');
  assert.match(read(path.join(old('.agents'), 'SKILL.md')), /something-else/, 'a SKILL.md naming another skill is left alone');
  assert.match(r.stderr, /left alone: .*\.agents\/skills\/project-convert\/SKILL\.md does not name the retired project-convert skill/);
  assert.match(r.stderr, /left alone: .*\.claude-beta\/skills\/project-convert is a symlink/);
  assert.equal(read(path.join(dev, 'SKILL.md')), oldSkill, 'never removed through a link');
  for (const base of ['.claude', '.claude-alpha', '.agents', '.config/opencode']) assert.ok(fs.existsSync(path.join(home, base, 'skills/playwright-mcp-migrate/SKILL.md')), base);
  const again = treeHash(home);
  assert.equal(run(home, '--write', SKILLS, [SKILLS_DIR]).status, 0);
  assert.equal(treeHash(home), again, 'a second run removes nothing more');
});

// ── fail-closed order: an old deny goes only once nothing can start the old server ──

test('an HTTP playwright-mcp entry that stays keeps every old deny/ask, adds the new one, and is reported', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': { type: 'http', url: 'https://example.com/mcp' } } });
  put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp__browser_evaluate'], ask: ['mcp__playwright-mcp'], allow: ['mcp__playwright-mcp__web_fetch'] },
    hooks: { PreToolUse: [{ matcher: 'mcp__playwright-mcp__.*', hooks: [] }] } });
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  const s = readJson(path.join(home, '.claude/settings.json'));
  assert.deepEqual(s.permissions.deny, ['mcp__playwright-mcp__browser_evaluate', 'mcp__e2e-proof-mcp__browser_evaluate'], 'old deny kept, new added');
  assert.deepEqual(s.permissions.ask, ['mcp__playwright-mcp', 'mcp__e2e-proof-mcp']);
  assert.deepEqual(s.permissions.allow, ['mcp__playwright-mcp__web_fetch'], 'allow untouched while the old server stays');
  assert.equal(s.hooks.PreToolUse[0].matcher, 'mcp__playwright-mcp__.*|mcp__e2e-proof-mcp__.*', 'the guard covers both');
  assert.match(r.stderr, /a playwright-mcp registration remains .*every deny\/ask rule naming it is kept/);
  assert.doesNotMatch(r.stdout, /^verified /m);
  const before = treeHash(home);
  assert.equal(run(home).status, 0);
  assert.equal(treeHash(home), before, 'idempotent while it stays');
});

test('a .claude.json that cannot be written leaves both names denied (the old server stays covered), exit 1', { skip: process.platform === 'win32' && 'POSIX modes' }, (t) => {
  const home = makeHome(t);
  const locked = path.join(home, 'locked');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, '.claude.json'), JSON.stringify({ mcpServers: { 'playwright-mcp': oldEntry() } }));
  fs.symlinkSync(path.join(locked, '.claude.json'), path.join(home, '.claude.json'));
  const settings = put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp__browser_evaluate'] } });
  const before = read(settings);
  fs.chmodSync(locked, 0o500); // no temp file can be made beside the real .claude.json
  let r;
  try { r = run(home); } finally { fs.chmodSync(locked, 0o700); }
  if (process.getuid?.() === 0) return; // root ignores the mode; nothing failed to write
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /registration not fully removed, deny\/ask rules carry both names/);
  assert.deepEqual(JSON.parse(read(settings)).permissions.deny, ['mcp__playwright-mcp__browser_evaluate', 'mcp__e2e-proof-mcp__browser_evaluate'],
    'the old deny stays (its server is still registered) and the new one is already in place');
  assert.notEqual(read(settings), before);
});

test("a listed project's own .mcp.json that still registers playwright-mcp keeps the old denies too", (t) => {
  const home = makeHome(t);
  const project = path.join(home, 'work', 'app');
  put(home, 'work/app/.mcp.json', JSON.stringify({ mcpServers: { 'playwright-mcp': { command: 'node', args: ['/old'] } } }));
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() }, projects: { [project]: { mcpServers: {} } } });
  put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp'] } });
  const r = run(home);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readJson(path.join(home, '.claude/settings.json')).permissions.deny, ['mcp__playwright-mcp', 'mcp__e2e-proof-mcp']);
  assert.match(r.stderr, /\.mcp\.json: mcpServers\.playwright-mcp/);
  assert.equal(readJson(path.join(home, '.claude.json')).mcpServers['playwright-mcp'], undefined, 'the user-scope one still goes');
});

test('a deny naming the old server in a form this cannot rewrite fails the account before anything is written', (t) => {
  const home = makeHome(t);
  const json = put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  put(home, '.claude/settings.json', { permissions: { deny: ['Bash(mcp__playwright-mcp__x)'] } });
  const before = treeHash(home);
  const r = run(home);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /permissions\.deny\[0\] still names mcp__playwright-mcp in a form this cannot rewrite/);
  assert.equal(treeHash(home), before, 'not even .claude.json');
  assert.ok(readJson(json).mcpServers['playwright-mcp']);
});

test('an escaped-hyphen hook matcher is the same server name and is renamed', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: {} });
  put(home, '.claude/settings.json', { hooks: { PreToolUse: [{ matcher: 'mcp__playwright\\-mcp__.*', hooks: [] }] } });
  assert.equal(run(home).status, 0);
  assert.equal(readJson(path.join(home, '.claude/settings.json')).hooks.PreToolUse[0].matcher, 'mcp__e2e-proof-mcp__.*');
});

test('settings that cannot be written stop the account first: no server is ever registered without a covering deny', { skip: process.platform === 'win32' && 'POSIX modes' }, (t) => {
  const home = makeHome(t);
  const json = put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  const settings = put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp__browser_evaluate'] } });
  const jsonBefore = read(json);
  const settingsBefore = read(settings);
  fs.chmodSync(path.join(home, '.claude'), 0o500); // planned fine; phase 1's write fails
  let r;
  try { r = run(home); } finally { fs.chmodSync(path.join(home, '.claude'), 0o700); }
  if (process.getuid?.() === 0) return; // root ignores the mode
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /nothing else in this account was changed/);
  assert.equal(read(settings), settingsBefore);
  assert.equal(read(json), jsonBefore, 'the new server was never registered');
  // The invariant, stated directly: any registered server has a deny that covers it.
  const servers = Object.keys(readJson(json).mcpServers);
  const deny = readJson(settings).permissions.deny;
  for (const name of servers) assert.ok(deny.some((d) => d.startsWith(`mcp__${name}`)), `${name} is registered and denied`);
});

test('a clean run ends with the new names only, and the old|new matcher collapses', (t) => {
  const home = makeHome(t);
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() } });
  put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp__x'] }, hooks: { PreToolUse: [{ matcher: 'mcp__playwright-mcp__.*', hooks: [] }] } });
  assert.equal(run(home).status, 0);
  const s = readJson(path.join(home, '.claude/settings.json'));
  assert.deepEqual(s.permissions.deny, ['mcp__e2e-proof-mcp__x']);
  assert.equal(s.hooks.PreToolUse[0].matcher, 'mcp__e2e-proof-mcp__.*');
  assert.equal(backups(path.join(home, '.claude')).length, 2, 'phase 1 and phase 3 each back up what they change');
});

test("F4: a FIFO at a listed project's .mcp.json returns promptly and counts as still registered", { skip: process.platform === 'win32' && 'no mkfifo' }, (t) => {
  const home = makeHome(t);
  const project = path.join(home, 'work', 'fifo');
  fs.mkdirSync(project, { recursive: true });
  assert.equal(spawnSync('mkfifo', [path.join(project, '.mcp.json')]).status, 0, 'mkfifo');
  put(home, '.claude.json', { mcpServers: { 'playwright-mcp': oldEntry() }, projects: { [project]: { mcpServers: {} } } });
  put(home, '.claude/settings.json', { permissions: { deny: ['mcp__playwright-mcp__x'] } });
  const t0 = Date.now();
  const r = run(home);
  assert.notEqual(r.signal, 'SIGTERM', 'did not hang until the spawn timeout');
  assert.ok(Date.now() - t0 < 10_000, `returned in ${Date.now() - t0} ms`);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\.mcp\.json: cannot be read/);
  assert.deepEqual(readJson(path.join(home, '.claude/settings.json')).permissions.deny, ['mcp__playwright-mcp__x', 'mcp__e2e-proof-mcp__x'], 'old deny kept: not proven clean');
});
