// T1 tests for migrate-restamp-proof (src/migrate-restamp-proof.ts): after a
// playwright_mcp_migrate apply, a MISMATCH handbook is re-stamped only when wf-stamp
// itself reports it stamp-OK at git HEAD AND writes the same full contract digest
// for the migration's conversion of HEAD as for the working tree. Everything else is left on purpose. These run the REAL workforce
// wf-stamp, read-only, from the user's install (skipped when there is none), in a
// temp git repo with a temp HOME; never a real project.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const REAL_HOME = os.userInfo().homedir;
const WF_STAMP = [process.env.WF_STAMP, process.env.CLAUDE_CONFIG_DIR && path.join(process.env.CLAUDE_CONFIG_DIR, 'skills/workforce/bin/wf-stamp'),
  ...fs.readdirSync(REAL_HOME).filter((n) => n === '.claude' || n.startsWith('.claude-')).map((n) => path.join(REAL_HOME, n, 'skills/workforce/bin/wf-stamp'))]
  .find((p) => p && fs.existsSync(p));
const ready = !!WF_STAMP && spawnSync('git', ['--version']).status === 0 && spawnSync('python3', ['--version']).status === 0;
const SKIP = !ready && 'needs git, python3 and an installed workforce wf-stamp (set WF_STAMP)';
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-restamp-proof-')));
const WORK = path.join(TMP, 'work');
for (const d of ['work', 'home', 'cache', 'config', 'outside']) fs.mkdirSync(path.join(TMP, d));
Object.assign(process.env, { HOME: path.join(TMP, 'home'), XDG_CACHE_HOME: path.join(TMP, 'cache'), XDG_CONFIG_HOME: path.join(TMP, 'config'), GIT_CONFIG_NOSYSTEM: '1' });
process.chdir(WORK);
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const HELPER = path.join(REPO, 'dist', 'migrate-restamp-proof.js');
const mod = await import(pathToFileURL(path.join(REPO, 'dist', 'tools', 'playwright-mcp-migrate.js')).href);
const { playwrightMcpMigrateHandler: handler, shellWord } = mod;
const git = (root, ...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const put = (root, rel, body, mode) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); if (mode) fs.chmodSync(path.join(root, rel), mode); };
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const text = (r) => r.content.map((c) => c.text).join('\n');
const stampRun = (root, ...a) => spawnSync('python3', [WF_STAMP, '--root', root, ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
const status = (root) => Object.fromEntries([...stampRun(root).stdout.matchAll(/^\s+\S+\s+(OK|MISMATCH|UNSTAMPED)\s+(\S+)/gm)].map((m) => [m[2], m[1]]));
const OLD = '1. Fetch with `mcp__playwright-mcp__web_fetch`.';
const hb = (name, proc, check) => `---\nname: ${name}\ndescription: test\ntools: Read\n---\n<!-- ORG-RECORD START — test -->\n<!-- tier: 3 (IC) | department: engineering | reports-to: lead -->\n<!-- contract-stamp: sha256:<pending> -->\n<!-- ORG-RECORD END -->\n# ${name}\n\n## Procedure\n${proc}\n\n## Verification\n- Check: \`${check}\` — expect exit 0\n\n## Guardrails\n- none\n`;
const SH = '#!/bin/sh\nexit 0\n';
/** The printed command after `label`, run the way the skill runs it: by a shell. */
function runPrinted(out, label, cwd) {
  const lines = out.split('\n');
  const cmd = lines[lines.findIndex((l) => l.startsWith(label)) + 1];
  assert.ok(cmd?.startsWith('node '), `${label}: ${out}`);
  return { cmd, ...spawnSync('bash', ['-c', cmd.replaceAll('<workforce bin>/wf-stamp', shellWord(WF_STAMP))], { cwd, encoding: 'utf8' }) };
}
const row = (out, name) => out.split('\n').find((l) => l.startsWith(`| ${name} |`)) ?? `(no row for ${name})\n${out}`;

test('re-stamp only by wf-stamp\'s own digest: relative, both $CLAUDE_PROJECT_DIR forms, absolute, outside and symlinked scripts tampered are left; the untampered controls are re-stamped', { skip: SKIP }, async () => {
  const root = path.join(WORK, 'p');
  fs.mkdirSync(root);
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 't@example.com'); git(root, 'config', 'user.name', 't');
  const scripts = ['ctl-x', 'rel-x', 'cpd1-x', 'cpd2-x', 'abs-x', 'real-x', 'ctlreal-x', 'guard-y'];
  for (const s of scripts) put(root, `.claude/workforce/bin/${s}`, SH, 0o755);
  fs.symlinkSync('real-x', path.join(root, '.claude/workforce/bin/link-x'));
  fs.symlinkSync('ctlreal-x', path.join(root, '.claude/workforce/bin/ctllink-x'));
  put(TMP, 'outside/out-x', SH, 0o755);
  put(root, '.claude/workforce/negatives/site/page.txt', 'tracked\n');
  const checks = {
    control: 'bash .claude/workforce/bin/ctl-x', drift: 'bash .claude/workforce/bin/ctl-x',
    rel: 'bash .claude/workforce/bin/rel-x',
    cpd1: 'bash "$CLAUDE_PROJECT_DIR"/.claude/workforce/bin/cpd1-x', cpd2: 'bash ${CLAUDE_PROJECT_DIR}/.claude/workforce/bin/cpd2-x',
    cpdctl: 'bash "$CLAUDE_PROJECT_DIR"/.claude/workforce/bin/ctl-x',
    abs: `bash ${root}/.claude/workforce/bin/abs-x`, absctl: `bash ${root}/.claude/workforce/bin/ctl-x`, home: 'bash ~/x.sh', outside: `bash ${TMP}/outside/out-x`,
    sym: 'bash .claude/workforce/bin/link-x', symctl: 'bash .claude/workforce/bin/ctllink-x',
    folder: 'npx next build .claude/workforce/negatives/site', step5: 'bash .claude/workforce/bin/guard-y',
  };
  for (const [n, c] of Object.entries(checks)) put(root, `.claude/agents/${n}.md`, hb(n, OLD, c));
  assert.equal(stampRun(root, '--execute').status, 0);
  const st0 = status(root);
  for (const n of Object.keys(checks)) assert.equal(st0[n], 'OK', `${n} is stamped OK at HEAD`);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'pre-rename');
  // The old build's rename, uncommitted, everywhere; then the tampering.
  for (const n of Object.keys(checks)) put(root, `.claude/agents/${n}.md`, read(root, `.claude/agents/${n}.md`).replace('mcp__playwright-mcp__web_fetch', 'mcp__e2e-proof-mcp__web_fetch'));
  put(root, '.claude/agents/drift.md', read(root, '.claude/agents/drift.md').replace('\n\n## Verification', '\n2. An unrelated step nobody authorized.\n\n## Verification'));
  const tamper = (rel) => put(rel.startsWith('/') ? '/' : root, rel, '#!/bin/sh\necho tampered\nexit 0\n', 0o755);
  for (const s of ['rel-x', 'cpd1-x', 'cpd2-x', 'abs-x', 'real-x', 'guard-y']) tamper(`.claude/workforce/bin/${s}`);
  put(TMP, 'outside/out-x', '#!/bin/sh\necho tampered\nexit 0\n', 0o755);
  put(root, '.claude/workforce/negatives/site/.next/build-output.txt', 'untracked build output\n');
  put(root, '.claude/agents/fresh.md', hb('fresh', OLD, 'bash .claude/workforce/bin/ctl-x'));
  assert.equal(stampRun(root, '--execute', '--agent', 'fresh').status, 0);
  const id = /plan ([0-9a-f]{16}) /.exec(text(await handler({ project: root }, { trust: 'stdio' })))[1];
  const res = text(await handler({ project: root, mode: 'apply', plan: id }, { trust: 'stdio' }));
  assert.doesNotMatch(res, /snapshot|--listed|--before/, 'one baseline only: git HEAD');
  const gitBefore = git(root, 'status', '--porcelain', '--ignored');
  const r = runPrinted(res, 'Workforce stamps: run this now', TMP);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = r.stdout;
  for (const n of ['control', 'cpdctl', 'symctl', 'folder']) assert.match(row(out, n), /re-stamp \(proof\): stamp-OK at git HEAD [0-9a-f]{12}, and wf-stamp's own digest/, `${n}: an untampered control is re-stamped`);
  for (const n of ['drift', 'rel', 'cpd1', 'cpd2', 'sym', 'step5']) assert.match(row(out, n), /left on purpose: drift not caused by the migration: after the migration's conversion of git HEAD [0-9a-f]{12}, wf-stamp's digest of it/, `${n}: tampered, so left`);
  for (const n of ['abs', 'absctl', 'home']) assert.match(row(out, n), /left on purpose: [^|]*names an absolute, ~, \$HOME or \$CLAUDE_CONFIG_DIR path/, `${n}: a live-only path is never proven, even untampered`);
  assert.match(row(out, 'outside'), /left on purpose: [^|]*names an absolute/);
  assert.match(row(out, 'fresh'), /left on purpose: [^|]*not committed at git HEAD/, 'no committed baseline: never proven');
  const after = status(root);
  for (const n of ['control', 'cpdctl', 'symctl', 'folder']) assert.equal(after[n], 'OK', n);
  for (const n of ['drift', 'rel', 'cpd1', 'cpd2', 'abs', 'absctl', 'home', 'outside', 'sym', 'step5', 'fresh']) assert.equal(after[n], 'MISMATCH', n);
  const amd = fs.readdirSync(path.join(root, '.claude/workforce/personnel'));
  assert.equal(amd.length, 1);
  const rec = read(root, `.claude/workforce/personnel/${amd[0]}`);
  assert.match(rec, new RegExp(`plan ${id}`));
  assert.match(rec, new RegExp(`git HEAD: ${git(root, 'rev-parse', 'HEAD')}`));
  for (const n of ['control', 'cpdctl', 'symctl', 'folder']) assert.match(rec, new RegExp(`\\.claude/agents/${n}\\.md: re-stamp \\(proof\\): proven digest sha256:[0-9a-f]{64}`));
  assert.doesNotMatch(rec, /(drift|rel|cpd1|cpd2|abs|absctl|home|outside|sym|step5|fresh)\.md/, 'the record names only what wf-stamp proved');
  assert.deepEqual(fs.readdirSync(path.join(root, '.claude/workforce/work')).filter((n) => n.startsWith('migrate-proof')), [], 'the private copies are removed');
  const gitAfter = git(root, 'status', '--porcelain', '--ignored').split('\n').filter((l) => !/personnel\/|stamp-ledger|\.claude\/agents\//.test(l));
  assert.deepEqual(gitAfter, gitBefore.split('\n').filter((l) => !/personnel\/|stamp-ledger|\.claude\/agents\//.test(l)), 'git status gains nothing but the record and the stamps');
  const again = spawnSync(process.execPath, [HELPER, 'prove', '--project', root, '--plan', id, '--wf-stamp', WF_STAMP, '--execute'], { encoding: 'utf8' });
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.doesNotMatch(again.stdout, /re-stamp \(proof\)/, 'a second run re-stamps nothing');
  assert.match(text(await handler({ project: root }, { trust: 'stdio' })), /nothing to convert/, 'the second plan is clean');
});

test('a shell metacharacter in the project path or a handbook name never runs', { skip: SKIP }, async () => {
  const root = path.join(WORK, 'q$(touch PWNED-ROOT)');
  fs.mkdirSync(root);
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 't@example.com'); git(root, 'config', 'user.name', 't');
  put(root, '.claude/workforce/bin/check-x', SH, 0o755);
  put(root, '.claude/agents/$(touch PWNED-NAME).md', hb('x', OLD, 'bash .claude/workforce/bin/check-x'));
  put(root, '.claude/agents/ok.md', hb('ok', OLD, 'bash .claude/workforce/bin/check-x'));
  assert.equal(stampRun(root, '--execute', '--agent', 'ok').status, 0);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'c');
  const id = /plan ([0-9a-f]{16}) /.exec(text(await handler({ project: root }, { trust: 'stdio' })))[1];
  const r = runPrinted(text(await handler({ project: root, mode: 'apply', plan: id }, { trust: 'stdio' })), 'Workforce stamps: run this now', TMP);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.cmd, /--project '[^']*q\$\(touch PWNED-ROOT\)'/, 'single-quoted');
  for (const f of ['PWNED-ROOT', 'PWNED-NAME']) for (const d of [TMP, WORK, root]) assert.equal(fs.existsSync(path.join(d, f)), false, `${f} in ${d}`);
  assert.match(row(r.stdout, 'ok'), /re-stamp \(proof\)/);
});

test('no git HEAD: nothing is proven and nothing is re-stamped', { skip: SKIP }, () => {
  const root = path.join(WORK, 'nogit');
  put(root, '.claude/workforce/bin/check-x', SH, 0o755);
  put(root, '.claude/agents/h.md', hb('h', OLD, 'bash .claude/workforce/bin/check-x'));
  assert.equal(stampRun(root, '--execute').status, 0);
  put(root, '.claude/agents/h.md', read(root, '.claude/agents/h.md').replace('playwright-mcp', 'e2e-proof-mcp'));
  const before = read(root, '.claude/agents/h.md');
  const r = spawnSync(process.execPath, [HELPER, 'prove', '--project', root, '--plan', '0123456789abcdef', '--wf-stamp', WF_STAMP, '--execute'], { encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: WORK } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(row(r.stdout, 'h'), /\| none \| left on purpose: drift not caused by the migration: the project has no git HEAD \|/);
  assert.equal(read(root, '.claude/agents/h.md'), before);
  assert.equal(fs.existsSync(path.join(root, '.claude/workforce/personnel')), false);
});
