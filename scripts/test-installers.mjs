#!/usr/bin/env node
// T1 regression guard — the two installers, read byte-wise (install.ps1, install.sh).
//
// Regression cover for the 2026-09-15 Windows report: install.ps1 carried
// non-ASCII characters with no UTF-8 BOM, so Windows PowerShell 5.1 decoded it in
// the ANSI code page. The em-dash in a double-quoted string became a curly quote
// that PowerShell reads as a string delimiter, and the script failed to parse
// before it ran a single line. The fix is a BOM. Any editor that saves "UTF-8
// without BOM" (VS Code's default) silently brings the crash back, and nothing on
// a Linux host would notice. This file is that notice.
//
// Second guard: the steering block lives in ONE place, scripts/merge-claude.mjs,
// which both installers call (v0.19.0; it used to be a heredoc in each installer,
// kept in step by a byte-parity check here). Neither installer may grow its own
// copy back, and neither may call `claude mcp`, which reaches one account only.
//
// Third guard: --dry-run / -DryRun writes nothing. Its exit comes before any
// build step in both installers, and install.sh is run for real in a fake
// checkout with a fixture HOME and shims for every external tool.
//
// Pure file reads, no shell, no PowerShell, no network. The predicates are
// plain functions so the NEGATIVE runs here too, on mutated copies: a guard that
// cannot fail is not a guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PS1 = fs.readFileSync(path.join(REPO, 'install.ps1'));
const SH = fs.readFileSync(path.join(REPO, 'install.sh'));

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Windows PowerShell 5.1 reads a BOM-less script in the ANSI code page. That is
 * harmless for pure ASCII and breaks on anything else, so: any byte >= 0x80
 * requires the UTF-8 BOM up front.
 */
function ps1EncodingOk(buf) {
  const nonAscii = buf.some((b) => b >= 0x80);
  return !nonAscii || buf.subarray(0, 3).equals(BOM);
}

/** The installer's own copy of a steering block, or a direct `claude mcp` call. */
function ownsSteeringOrClaudeCli(text) {
  return /steering -->/.test(text) || /^\s*claude mcp /m.test(text);
}

// ── the guards ───────────────────────────────────────────────────────────────

test('install.ps1: non-ASCII content is saved as UTF-8 WITH a BOM (PowerShell 5.1 parses it)', () => {
  assert.ok(PS1.some((b) => b >= 0x80), 'precondition: install.ps1 carries non-ASCII (else the BOM rule is moot)');
  assert.ok(
    ps1EncodingOk(PS1),
    'install.ps1 has non-ASCII bytes but does not start with EF BB BF. Windows PowerShell 5.1 ' +
      'will decode it as ANSI and fail to parse. Re-save it as "UTF-8 with BOM".',
  );
});

test('neither installer carries a steering block or calls claude mcp; both delegate to merge-claude.mjs', () => {
  for (const [name, buf] of [['install.sh', SH], ['install.ps1', PS1]]) {
    const text = buf.toString('utf8');
    assert.equal(ownsSteeringOrClaudeCli(text), false, `${name} has its own steering copy or a claude mcp call`);
    assert.match(text, /merge-claude\.mjs[^\n]*--write/, `${name} registers through merge-claude.mjs`);
  }
  assert.match(fs.readFileSync(path.join(REPO, 'scripts', 'merge-claude.mjs'), 'utf8'), /<!-- \$\{NAME\} steering -->/, 'the one copy is there');
});

test('the dry-run exit comes before any build step, in both installers', () => {
  const sh = SH.toString('utf8');
  const ps1 = PS1.toString('utf8');
  const shExit = sh.indexOf('if [ "$DRY_RUN" = yes ]; then');
  const psExit = ps1.indexOf('if ($DryRun) {');
  assert.ok(shExit > 0 && psExit > 0, 'both installers have a dry-run block');
  assert.ok(sh.indexOf('\n  exit 0\nfi', shExit) < sh.indexOf('npm ci'), 'install.sh exits before npm');
  assert.match(sh, /\[ "\$DRY_RUN" = no \] \|\| die "--dry-run downloads nothing[^\n]*\n {4}fetch_node\n/, 'a dry run never downloads Node');
  assert.ok(ps1.indexOf('\n  return\n}', psExit) < ps1.indexOf('npm ci'), 'install.ps1 returns before npm');
  for (const script of ['merge-claude.mjs', 'install-skills.mjs', 'merge-codex.mjs', 'merge-crush.mjs', 'merge-opencode.mjs', 'merge-deny.mjs']) {
    assert.ok(sh.slice(shExit, sh.indexOf('\n  exit 0\nfi', shExit)).includes(script), `install.sh previews ${script}`);
    assert.ok(ps1.slice(psExit, ps1.indexOf('\n  return\n}', psExit)).includes(script), `install.ps1 previews ${script}`);
  }
  assert.match(sh, /^\s+--dry-run\) DRY_RUN=yes ;;$/m);
  assert.match(ps1, /^\s+\[switch\]\$DryRun,/m);
});

// ── the negatives: the same predicates on mutated copies must FAIL ────────────

test('negative: the encoding guard rejects install.ps1 with its BOM stripped', () => {
  assert.ok(PS1.subarray(0, 3).equals(BOM), 'precondition: the real file starts with the BOM');
  const stripped = PS1.subarray(3);
  assert.equal(ps1EncodingOk(stripped), false, 'a BOM-less, non-ASCII copy must be refused');
  // And the rule is about non-ASCII, not about BOMs for their own sake.
  assert.equal(ps1EncodingOk(Buffer.from('Write-Host "plain ascii"\n')), true);
});

test('negative: the delegation guard rejects an installer that grows its own steering block or claude mcp call back', () => {
  const text = SH.toString('utf8');
  assert.equal(ownsSteeringOrClaudeCli(text + "\n<!-- e2e-proof-mcp steering -->\n"), true);
  assert.equal(ownsSteeringOrClaudeCli(text + '\n  claude mcp add --scope user e2e-proof-mcp -- node x\n'), true);
});

test('a CRLF working copy (Git for Windows checkout) keeps the BOM guard green', () => {
  const crlf = Buffer.from(PS1.toString('utf8').replace(/\n/g, '\r\n'), 'utf8');
  assert.equal(ps1EncodingOk(crlf), true, 'line endings do not touch the BOM');
});

for (const failedMode of ['--print', '--write']) {
  test(`Codex ${failedMode} failure leaves the remaining installer steps running`, {
    skip: process.platform === 'win32' && 'POSIX installer requires bash; PowerShell guard runs below',
  }, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-installer-codex-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'merge-codex.mjs'),
      `if (process.argv.at(-1) === ${JSON.stringify(failedMode)}) process.exit(1); console.log('preview');\n`);
    const block = SH.toString('utf8').split('if command -v codex >/dev/null 2>&1; then\n')[1]
      .split('\n# Crush has no')[0];
    assert.ok(block?.includes('merge-codex.mjs'), 'the live Codex block was found');
    const script = `set -euo pipefail\nsay() { echo "$*"; }\nwarn() { echo "$*" >&2; }\nHERE="$1"\nNODE_CMD="$2"\nif true; then\n${block}\necho REMAINING_STEPS_RAN\n`;
    const result = spawnSync('bash', ['-c', script, '_', dir, process.execPath], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /REMAINING_STEPS_RAN/);
    assert.match(result.stderr, /Codex registration skipped|Skipped Codex registration/);
    assert.doesNotMatch(result.stdout, /Registered with Codex \(existing options retained\)/);
  });
}

test('PowerShell Codex failures warn and leave other clients to finish', () => {
  const block = PS1.toString('utf8').split('if ($hasCodex) {\n')[1].split('\n# Crush has no')[0];
  assert.match(block, /Warn "Skipped Codex registration/);
  assert.match(block, /Warn "Could not write the Codex config/);
  assert.doesNotMatch(block, /\bDie\b|\bthrow\b|\bexit\b/);
});

// ── --dry-run, run for real: nothing executes, nothing under HOME changes ─────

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

test('install.sh --dry-run previews every config change, runs no tool and changes no byte under HOME', {
  skip: process.platform === 'win32' && 'POSIX installer requires bash',
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-installer-dryrun-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A fake checkout: the real install.sh and scripts (symlinked, so smol-toml
  // resolves from the repo), but no build and nothing npm could install into.
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'install.sh'), path.join(checkout, 'install.sh'));
  fs.symlinkSync(path.join(REPO, 'scripts'), path.join(checkout, 'scripts'));
  fs.symlinkSync(path.join(REPO, 'skills'), path.join(checkout, 'skills'));
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: '@francis/e2e-proof-mcp', version: '0.0.0' }, null, 2) + '\n');
  // Shims for every external tool: each leaves a marker OUTSIDE HOME if it runs.
  const shims = path.join(root, 'shims');
  const ran = path.join(root, 'ran');
  fs.mkdirSync(shims);
  fs.mkdirSync(ran);
  for (const tool of ['claude', 'codex', 'crush', 'opencode', 'npm', 'npx', 'curl', 'wget']) {
    fs.writeFileSync(path.join(shims, tool), `#!/bin/sh\ntouch "${ran}/${tool}"\nexit 0\n`, { mode: 0o755 });
  }
  // A fixture HOME before cut-over: a default and a second account, Codex, Crush.
  const home = path.join(root, 'home');
  const put = (rel, body) => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), body);
  };
  const old = { type: 'stdio', command: 'node', args: ['/old/dist/index.js'], env: {} };
  put('.claude.json', JSON.stringify({ mcpServers: { 'playwright-mcp': old } }, null, 2));
  put('.claude/CLAUDE.md', '\n<!-- playwright-mcp steering -->\nUse playwright-mcp for browser work: reviewing and debugging local dev servers\n(localhost/127.0.0.1) and live sites, screenshots, and fetching/rendering pages.\nFor web SEARCH, use the native WebSearch tool for discovery, then verify and cite\nthe top results with playwright-mcp\'s web_fetch — or just run the /web-search\nskill, which does that discover→verify pass for you. Use web_fetch instead of the\nbuilt-in WebFetch, and playwright-mcp\'s browser_* tools instead of the\nclaude-in-chrome extension. Do NOT scrape search engines. Clean up temporary\nscreenshots and files at the end of every debug session.\n\n## Messages from other agents\n');
  put('.claude-alpha/.claude.json', JSON.stringify({ mcpServers: { 'playwright-mcp': old } }));
  put('.claude-alpha/settings.json', JSON.stringify({ permissions: { deny: ['mcp__playwright-mcp__browser_evaluate'] } }));
  put('.codex/config.toml', '[mcp_servers.playwright-mcp]\ncommand = "node"\nargs = ["/old/dist/index.js"]\n');
  put('.config/crush/crush.json', JSON.stringify({ mcp: { 'playwright-mcp': { type: 'stdio', command: 'node', args: ['/old/dist/index.js'] } } }));
  put('.config/opencode/opencode.json', JSON.stringify({ theme: 'system', mcp: { 'playwright-mcp': { type: 'local', command: ['node', '/old/dist/index.js'] } } }, null, 2) + '\n');
  const before = treeHash(home);
  const env = { PATH: [shims, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HOME: home, NO_COLOR: '1' };
  const r = spawnSync('bash', [path.join(checkout, 'install.sh'), '--dry-run'], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(ran), [], 'no external tool ran');
  assert.equal(treeHash(home), before, 'HOME is byte-for-byte unchanged');
  for (const want of ['Dry run:', 'mcpServers.playwright-mcp', '+ <!-- e2e-proof-mcp steering -->', '.claude-alpha',
    'permissions.deny: mcp__e2e-proof-mcp__browser_evaluate', 'Rename mcp_servers.playwright-mcp to e2e-proof-mcp', 'mcp.playwright-mcp (removed)',
    'mcp.playwright-mcp (renamed; its options carry over)', 'mcp.servers.e2e-proof-mcp (after)', 'skills/playwright-mcp-migrate/SKILL.md', 'Dry run done.'])
    assert.ok(r.stdout.includes(want), `dry run shows: ${want}\n${r.stdout}`);
  assert.deepEqual(fs.readdirSync(checkout).sort(), ['install.sh', 'package.json', 'scripts', 'skills', 'src'], 'nothing built in the checkout');
});

// ── the session-tool allow rules are opt-in (i3, 2026-12-03) ──────────────────

test('install.sh: --allow-session-tools (or its env twin) previews the allow rules under --dry-run and writes nothing; without it the hint is shown', {
  skip: process.platform === 'win32' && 'POSIX installer requires bash',
}, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-installer-allow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'install.sh'), path.join(checkout, 'install.sh'));
  fs.symlinkSync(path.join(REPO, 'scripts'), path.join(checkout, 'scripts'));
  fs.symlinkSync(path.join(REPO, 'skills'), path.join(checkout, 'skills'));
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: '@francis/e2e-proof-mcp', version: '0.0.0' }, null, 2) + '\n');
  const shims = path.join(root, 'shims');
  fs.mkdirSync(shims);
  for (const tool of ['claude', 'codex', 'crush', 'opencode', 'npm', 'npx', 'curl', 'wget']) fs.writeFileSync(path.join(shims, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['WebFetch', 'mcp__claude-in-chrome'] } }, null, 2) + '\n');
  const before = treeHash(home);
  const base = { PATH: [shims, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HOME: home, NO_COLOR: '1' };
  const sh = (args, env = {}) => spawnSync('bash', [path.join(checkout, 'install.sh'), ...args], { cwd: root, env: { ...base, ...env }, encoding: 'utf8', timeout: 30_000 });
  for (const [args, env] of [[['--dry-run', '--allow-session-tools'], {}], [['--dry-run'], { E2E_PROOF_MCP_ALLOW_SESSION_TOOLS: '1' }]]) {
    const r = sh(args, env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /permissions\.allow \(after\)/, `allow change previewed (${args} ${JSON.stringify(env)}):\n${r.stdout}`);
    assert.match(r.stdout, /allowing: mcp__e2e-proof-mcp__session_solve_challenge, mcp__e2e-proof-mcp__session_login, mcp__e2e-proof-mcp__session_attach/);
    assert.doesNotMatch(r.stdout, /add to\s+permissions\.allow/, 'no hint when the flag is given');
  }
  const plain = sh(['--dry-run']);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.doesNotMatch(plain.stdout, /permissions\.allow \(after\)/, 'no allow change without the flag');
  assert.match(plain.stdout, /"mcp__e2e-proof-mcp__session_attach"/, 'the hint names the rules');
  assert.match(plain.stdout, /\.claude\/settings\.local\.json/);
  assert.equal(treeHash(home), before, 'HOME is byte-for-byte unchanged');
});

test('both installers pass the opt-in to the real merge and show the hint without it', () => {
  const sh = SH.toString('utf8');
  const ps1 = PS1.toString('utf8');
  assert.match(sh, /^\s+--allow-session-tools\) ALLOW_SESSION_TOOLS=--allow-session-tools ;;$/m);
  assert.match(sh, /E2E_PROOF_MCP_ALLOW_SESSION_TOOLS/);
  assert.match(sh, /merge-deny\.mjs" "\$SETTINGS" --write \$ALLOW_SESSION_TOOLS/);
  assert.match(sh, /merge-deny\.mjs" "\$SETTINGS" --allow-hint/);
  assert.match(ps1, /^\s+\[switch\]\$AllowSessionTools,/m);
  assert.match(ps1, /E2E_PROOF_MCP_ALLOW_SESSION_TOOLS/);
  assert.match(ps1, /merge-deny\.mjs"\) "\$settings" --write @allowArgs/);
  assert.match(ps1, /merge-deny\.mjs"\) "\$settings" --allow-hint/);
});

test('E2E_PROOF_MCP_ALLOW_SESSION_TOOLS turns on only for 1, yes or true, in any case (F2)', {
  skip: process.platform === 'win32' && 'POSIX installer requires bash',
}, () => {
  const sh = SH.toString('utf8');
  const block = /^ALLOW_SESSION_TOOLS=\n(?:#.*\n)*case [\s\S]*?\nesac\n/m.exec(sh)?.[0];
  assert.ok(block, 'the env parse block was found');
  const on = (value) =>
    spawnSync('bash', ['-c', `set -euo pipefail\n${block}\necho "[$ALLOW_SESSION_TOOLS]"`], {
      env: { PATH: process.env.PATH, ...(value === undefined ? {} : { E2E_PROOF_MCP_ALLOW_SESSION_TOOLS: value }) },
      encoding: 'utf8',
    }).stdout.trim() === '[--allow-session-tools]';
  for (const v of ['1', 'yes', 'true', 'YES', 'True', 'TRUE']) assert.equal(on(v), true, `${v} turns it on`);
  for (const v of [undefined, '', '0', 'no', 'NO', 'false', 'False', 'off', 'n', '2', 'enable']) assert.equal(on(v), false, `${v} leaves it off`);
  assert.match(PS1.toString('utf8'), /@\('1', 'yes', 'true'\) -contains \$allowEnv/, 'install.ps1 uses the same allowlist');
});
