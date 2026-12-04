#!/usr/bin/env node
// T1 acceptance — i19 items 1, 2 and 4 (reported 2026-11-25 from a pythom-space
// session): browser_* file access by root (src/file-roots.ts), the page-side
// file: guard (src/upstream.ts), and the loopback wait on browser_navigate
// (src/loopback-wait.ts).
//
// Upstream's own file check is switched off now (allowUnrestrictedFileAccess), so
// what is pinned here is the ONLY thing between a browser_* call and the disk:
//   - a file inside the project opens; one outside it, one reached through a
//     symlink out of it, and /etc/passwd do not;
//   - a screenshot may go to a scratchpad-shaped path under a claude-<uid> dir
//     this user owns, and not to another user's or an arbitrary /tmp path;
//   - every upstream tool argument that looks like a path is one the check reads;
//   - a loopback server that starts listening late is reached; a refused
//     non-loopback host is not retried.
//
// And since 2026-11-24 (automated review of f4fdef6): a file: page a stdio call
// opened is gone before a cloud or local-HTTP caller's turn, so it can neither
// read it nor follow its links, and the page-side guard judges every file: load
// by whose turn it is, not as stdio for everyone.
//
// The rule and the wiring run browser-free, against a stub upstream. The real
// chrome claims sit at the bottom behind PLAYWRIGHT_MCP_TEST_BROWSER=1, on a
// fixture profile root and cwd: this checkout's profile hash belongs to live
// sessions.
import './fixtures/browser-tmpdir-guard.mjs'; // first: fails fast under a TMPDIR too long for Chrome
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { allowedRoots, argsRefusal, defaultOutputDir, outputDir, overrideRefusal, pageFileAllowed, pathRefusal, realLanding, urlRefusal, workspaceHash, PATH_ARGS } from '../dist/file-roots.js';
import { BrowserQueue, browserQueue } from '../dist/queue.js';
import { isLoopbackUrl, refusedConnection, withLoopbackWait } from '../dist/loopback-wait.js';
import { createOutwardServer } from '../dist/index.js';

// Its own e2e slot directory (src/e2e-slot.ts, 2026-11-25): renders here never
// queue in, or show up in, the machine's live render lane.
if (!process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR) {
  const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-test-slot-'));
  process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = slotDir;
  process.on('exit', () => fs.rmSync(slotDir, { recursive: true, force: true }));
}


const BROWSER_TESTS = (process.env.E2E_PROOF_MCP_TEST_BROWSER ?? process.env.PLAYWRIGHT_MCP_TEST_BROWSER) === '1';
const REAL_SKIP = !BROWSER_TESTS && 'opt-in: needs a real chrome (PLAYWRIGHT_MCP_TEST_BROWSER=1)';
// The scratchpad rule is keyed on a uid, which Windows does not have; there it
// grants nothing, and the rule tests below that need one are skipped.
const UID = process.getuid?.() ?? -1;
const POSIX_SKIP = process.platform === 'win32' && 'POSIX uid and symlink semantics';

const saved = {
  PWMCP_PROFILES_DIR_FOR_TEST: process.env.PWMCP_PROFILES_DIR_FOR_TEST,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  CLAUDE_CODE_TMPDIR: process.env.CLAUDE_CODE_TMPDIR,
  E2E_PROOF_MCP_LOOPBACK_WAIT_MS: process.env.E2E_PROOF_MCP_LOOPBACK_WAIT_MS,
  E2E_PROOF_MCP_PUBLIC_URL: process.env.E2E_PROOF_MCP_PUBLIC_URL,
  E2E_PROOF_MCP_OUTPUT_DIR: process.env.E2E_PROOF_MCP_OUTPUT_DIR,
  PLAYWRIGHT_MCP_OUTPUT_DIR: process.env.PLAYWRIGHT_MCP_OUTPUT_DIR,
};
// The output dir under test is the default one, under the fixture cache.
delete process.env.E2E_PROOF_MCP_OUTPUT_DIR;
delete process.env.PLAYWRIGHT_MCP_OUTPUT_DIR;
delete process.env.E2E_PROOF_MCP_PUBLIC_URL;
delete process.env.PLAYWRIGHT_MCP_PUBLIC_URL;
delete process.env.E2E_PROOF_MCP_LOOPBACK_WAIT_MS;
delete process.env.PLAYWRIGHT_MCP_LOOPBACK_WAIT_MS;
const fixtures = [];
const startCwd = process.cwd();
after(() => {
  process.chdir(startCwd);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(tag) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pwmcp-roots-${tag}-`)));
  fixtures.push(dir);
  return dir;
}

/**
 * A project with a page inside, a page outside, and a symlink out of it; plus a
 * fake tmp base holding a claude-<uid> dir shaped like Claude Code's.
 */
function world() {
  const top = fixtureDir('w');
  const project = path.join(top, 'project');
  const outside = path.join(top, 'outside');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, 'inside.html'), '<title>inside</title><a id="out" href="file:///etc/hostname">x</a>');
  fs.writeFileSync(path.join(outside, 'secret.html'), '<title>secret</title>');
  // Two pages inside the root, one linking to the other, each with a marker no
  // other page shows: what a remote caller must never read.
  fs.writeFileSync(path.join(project, 'home.html'), '<title>home</title><p>HOME-MARK-91c</p><a href="linked.html">in</a>');
  fs.writeFileSync(path.join(project, 'linked.html'), '<title>linked</title><p>LINKED-MARK-7f3</p>');
  fs.symlinkSync(outside, path.join(project, 'escape'));
  const tmp = path.join(top, 'tmp');
  const claude = path.join(tmp, `claude-${UID}`);
  const scratch = path.join(claude, '-home-someone-project', '0b7a6a2e-session', 'scratchpad');
  fs.mkdirSync(scratch, { recursive: true });
  fs.chmodSync(claude, 0o700);
  const env = { cwd: project, uid: UID, tmpBases: [tmp], extra: [] };
  return { top, project, outside, tmp, claude, scratch, env };
}

// ---------------------------------------------------------------- the rule

test('rule: a file inside the project is allowed; outside, through a symlink out, and /etc/passwd are refused', { skip: POSIX_SKIP }, () => {
  const w = world();
  assert.equal(pathRefusal('inside.html', 'stdio', w.env), null, 'relative, resolved against the cwd');
  assert.equal(pathRefusal(path.join(w.project, 'new/dir/shot.png'), 'stdio', w.env), null, 'a file that does not exist yet');
  assert.match(pathRefusal(path.join(w.outside, 'secret.html'), 'stdio', w.env), /outside the allowed roots/);
  assert.match(pathRefusal('escape/secret.html', 'stdio', w.env), /outside the allowed roots/, 'a symlink is judged by where it lands');
  assert.match(pathRefusal('../outside/secret.html', 'stdio', w.env), /outside the allowed roots/);
  assert.match(pathRefusal('/etc/passwd', 'stdio', w.env), /outside the allowed roots/);
  fs.symlinkSync('/nonexistent/target', path.join(w.project, 'dangling'));
  assert.match(pathRefusal('dangling', 'stdio', w.env), /dangling symlink/, 'writing through a dangling link lands wherever it points');
});

// Through v0.20.6 an EACCES on the way was taken for "does not exist": realLanding
// stepped up past the unreadable dir and joined the unread rest back on, so a
// path under a 0000 dir inside the project was ALLOWED without anyone having
// seen what `sub` is (a symlink out, for all the check knew). It cannot be
// judged, so it is refused. Only ENOENT and ENOTDIR step up: both still end on a
// realpath'd landing. Mode bits mean nothing to root, nor on Windows.
test('rule: a path under an unreadable (EACCES) dir cannot be judged and is refused; ENOTDIR still is judged', {
  skip: POSIX_SKIP || (UID === 0 && 'root reads a 0000 dir, so EACCES never happens'),
}, () => {
  const w = world();
  const locked = path.join(w.project, 'locked');
  fs.mkdirSync(path.join(locked, 'sub'), { recursive: true });
  fs.chmodSync(locked, 0o000);
  try {
    for (const p of [path.join(locked, 'sub', 'shot.png'), path.join(locked, 'shot.png')]) {
      assert.throws(() => fs.lstatSync(p), { code: 'EACCES' }, `${p}: the walk really meets EACCES`);
      assert.equal(realLanding(p), null, `${p}: where it lands cannot be known`);
      assert.match(pathRefusal(p, 'stdio', w.env), /cannot be resolved/, `${p}: so it is refused`);
    }
    assert.equal(pathRefusal(locked, 'stdio', w.env), null, 'the locked dir itself is readable by its parent, so it is judged');
  } finally {
    fs.chmodSync(locked, 0o700); // the after() rmSync cannot clear a 0000 dir
  }
  const underFile = path.join(w.project, 'inside.html', 'x');
  assert.throws(() => fs.lstatSync(underFile), { code: 'ENOTDIR' });
  assert.equal(realLanding(underFile), underFile, 'ENOTDIR steps up to a file it can realpath: still judged');
});

test('rule: file: URLs follow the same roots on stdio, and are refused outright on an HTTP surface', { skip: POSIX_SKIP }, () => {
  const w = world();
  const inside = pathToFileURL(path.join(w.project, 'inside.html')).href;
  assert.equal(urlRefusal(inside, 'stdio', w.env), null);
  assert.match(urlRefusal(pathToFileURL(path.join(w.project, 'escape/secret.html')).href, 'stdio', w.env), /outside/);
  assert.match(urlRefusal('file:///etc/passwd', 'stdio', w.env), /outside/);
  assert.match(urlRefusal('FILE:///etc/passwd', 'stdio', w.env), /outside/, 'scheme case does not matter');
  assert.match(urlRefusal('view-source:file:///etc/passwd', 'stdio', w.env), /outside/, 'view-source: wraps a file: URL');
  assert.match(urlRefusal(' view-source:file:///etc/passwd', 'stdio', w.env), /outside/, 'the parser drops a leading space');
  assert.match(urlRefusal('view-\tsource:file:///etc/passwd', 'stdio', w.env), /outside/, 'and an embedded tab');
  assert.match(urlRefusal('file://fileserver/share/x.html', 'stdio', w.env), /not a local path/);
  for (const trust of ['local', 'cloud']) assert.match(urlRefusal(inside, trust, w.env), /blocked on the/);
  assert.equal(urlRefusal('http://localhost:3000/', 'stdio', w.env), null, 'not a file: URL, not this guard');
});

test('rule: a scratchpad-shaped path under this user\'s claude-<uid> dir is allowed on stdio only', { skip: POSIX_SKIP }, () => {
  const w = world();
  const shot = path.join(w.scratch, 'tb-mobile.png');
  assert.equal(pathRefusal(shot, 'stdio', w.env), null);
  assert.equal(pathRefusal(path.join(w.scratch, 'deeper/a.png'), 'stdio', w.env), null);
  assert.match(pathRefusal(shot, 'cloud', w.env), /outside/, 'no scratchpad root on an HTTP surface');
  assert.match(pathRefusal(path.join(w.claude, 'notes.txt'), 'stdio', w.env), /outside/, 'the rest of claude-<uid> is not a root');
  assert.match(pathRefusal(path.join(w.claude, '-p', 'sess', 'started', 'x'), 'stdio', w.env), /outside/);
  assert.match(pathRefusal(path.join(w.tmp, 'shot.png'), 'stdio', w.env), /outside/, 'an arbitrary tmp path');
  assert.match(pathRefusal('/tmp/shot.png', 'stdio', w.env), /outside/);
  // A symlink out of the scratchpad is judged by where it lands.
  fs.symlinkSync(w.outside, path.join(w.scratch, 'out'));
  assert.match(pathRefusal(path.join(w.scratch, 'out/x.png'), 'stdio', w.env), /outside/);
});

test('rule: another user\'s claude dir, a group-writable one, and a symlinked one are not trusted', { skip: POSIX_SKIP }, () => {
  const w = world();
  const shot = path.join(w.scratch, 'x.png');
  // Another uid: the same tree, asked about as uid+1, which does not own it.
  const other = { ...w.env, uid: UID + 1 };
  fs.renameSync(w.claude, path.join(w.tmp, `claude-${UID + 1}`));
  const otherShot = path.join(w.tmp, `claude-${UID + 1}`, '-home-someone-project', '0b7a6a2e-session', 'scratchpad', 'x.png');
  assert.match(pathRefusal(otherShot, 'stdio', other), /outside/, 'owned by someone other than the asking uid');
  assert.match(pathRefusal(otherShot, 'stdio', w.env), /outside/, 'not under this uid\'s own claude dir');
  fs.renameSync(path.join(w.tmp, `claude-${UID + 1}`), w.claude);
  assert.equal(pathRefusal(shot, 'stdio', w.env), null);
  fs.chmodSync(w.claude, 0o770);
  assert.match(pathRefusal(shot, 'stdio', w.env), /outside/, 'group-writable: someone else could have planted it');
  fs.chmodSync(w.claude, 0o700);
  const real = path.join(w.top, 'elsewhere');
  fs.renameSync(w.claude, real);
  fs.symlinkSync(real, w.claude);
  assert.match(pathRefusal(shot, 'stdio', w.env), /outside/, 'a symlinked claude-<uid> is not the real one');
});

test('rule: PLAYWRIGHT_MCP_FILE_ROOTS adds a root on stdio and nowhere else', { skip: POSIX_SKIP }, () => {
  const w = world();
  const env = { ...w.env, extra: [w.outside] };
  const secret = path.join(w.outside, 'secret.html');
  assert.equal(pathRefusal(secret, 'stdio', env), null);
  assert.match(pathRefusal(secret, 'local', env), /outside/);
  assert.match(pathRefusal(secret, 'cloud', env), /outside/);
});

test('rule: the page-side guard follows the turn: stdio by the roots, any other turn never, between turns only a stdio file: page', { skip: POSIX_SKIP }, () => {
  const w = world();
  const home = pathToFileURL(path.join(w.project, 'home.html')).href;
  const linked = pathToFileURL(path.join(w.project, 'linked.html')).href;
  const secret = pathToFileURL(path.join(w.outside, 'secret.html')).href;
  const allowed = (url, turn, from) => pageFileAllowed(url, turn, from, w.env);
  assert.ok(allowed(linked, { running: true, trust: 'stdio' }, home));
  assert.ok(!allowed(secret, { running: true, trust: 'stdio' }, home), 'out of the roots, even for stdio');
  for (const trust of ['local', 'cloud', undefined]) {
    assert.ok(!allowed(linked, { running: true, trust, lastTrust: 'stdio' }, home), `${trust ?? 'no tier'} turn`);
  }
  // Between turns: a page's own script or a late load.
  assert.ok(allowed(linked, { running: false, lastTrust: 'stdio' }, home), "stdio's own file: page");
  assert.ok(!allowed(linked, { running: false, lastTrust: 'stdio' }, 'https://example.test/'), 'not a file: page');
  assert.ok(!allowed(linked, { running: false, lastTrust: 'stdio' }, secret), 'a file: page outside the roots');
  assert.ok(!allowed(linked, { running: false, lastTrust: 'stdio' }, undefined), 'no page to tell (a worker)');
  for (const lastTrust of ['local', 'cloud', undefined]) {
    assert.ok(!allowed(linked, { running: false, lastTrust }, home), `after a ${lastTrust ?? 'no-tier'} turn`);
  }
});

test('queue: turnTrust reports the running turn\'s tier and keeps the last one', async () => {
  const q = new BrowserQueue({ idleMs: 1e6, maxLeaseMs: 1e6, maxWaitMs: 1e6 });
  assert.deepEqual(q.turnTrust(), { running: false, trust: undefined, lastTrust: undefined });
  await q.run(async () => assert.deepEqual(q.turnTrust(), { running: true, trust: 'stdio', lastTrust: undefined }), { label: 'a', trust: 'stdio' });
  assert.deepEqual(q.turnTrust(), { running: false, trust: undefined, lastTrust: 'stdio' });
  await q.run(async () => assert.equal(q.turnTrust().trust, 'cloud'), { label: 'b', trust: 'cloud' });
  assert.equal(q.turnTrust().lastTrust, 'cloud');
  await q.run(async () => assert.deepEqual(q.turnTrust(), { running: true, trust: undefined, lastTrust: 'cloud' }), { label: 'idle close' });
  assert.equal(q.turnTrust().lastTrust, undefined, 'a turn that names no tier is not stdio');
});

test('rule: argsRefusal reads filename, every entry of paths, and url', { skip: POSIX_SKIP }, () => {
  const w = world();
  assert.equal(argsRefusal({ filename: 'a.png' }, 'stdio', w.env), null);
  assert.match(argsRefusal({ filename: '/etc/passwd' }, 'stdio', w.env), /denied/);
  assert.match(argsRefusal({ paths: ['inside.html', '/etc/passwd'] }, 'stdio', w.env), /\/etc\/passwd/);
  assert.match(argsRefusal({ url: 'file:///etc/passwd' }, 'stdio', w.env), /refused/);
  assert.equal(argsRefusal({ url: 'https://example.com/' }, 'stdio', w.env), null);
  assert.equal(argsRefusal(undefined, 'stdio', w.env), null);
});

test('drift: every path-like argument of every upstream tool is one argsRefusal reads', async () => {
  // Upstream's check is OFF, so a new upstream tool taking a path under a name
  // this server does not read would reach the disk unchecked. listTools launches
  // no browser; the fixture cache keeps the init-script write out of ~/.cache.
  const cache = fixtureDir('drift');
  process.env.XDG_CACHE_HOME = cache;
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = cache;
  const { initUpstream, closeUpstream } = await import('../dist/upstream.js');
  const client = await initUpstream();
  try {
    const { tools } = await client.listTools();
    const unread = [];
    for (const t of tools)
      for (const k of Object.keys(t.inputSchema.properties ?? {}))
        if (/file|path|dir|folder/i.test(k) && !PATH_ARGS.includes(k)) unread.push(`${t.name}.${k}`);
    assert.deepEqual(unread, [], 'add these to src/file-roots.ts argsRefusal, or say why they are not paths');
    const withPaths = tools.filter((t) => PATH_ARGS.some((k) => k in (t.inputSchema.properties ?? {}))).map((t) => t.name);
    for (const name of ['browser_take_screenshot', 'browser_snapshot', 'browser_file_upload', 'browser_drop'])
      assert.ok(withPaths.includes(name), `${name} still takes a path the check reads`);
  } finally {
    await closeUpstream();
  }
});

// Every tool and argument NAME upstream takes, as of @playwright/mcp 0.0.86. A name not here has
// not been judged against this server's guards (argsRefusal, outboundUrlArg, the isolatedContext
// and _meta checks in src/index.ts): E1 was one, browser_tabs.isolatedContext. This does NOT
// cover arguments._meta (E2), which is in no tool's inputSchema.
const UPSTREAM_ARGS = {
  browser_click: ['button', 'doubleClick', 'element', 'modifiers', 'target'],
  browser_close: [],
  browser_console_messages: ['all', 'filename', 'level'],
  browser_drag: ['endElement', 'endTarget', 'startElement', 'startTarget'],
  browser_drop: ['data', 'element', 'paths', 'target'],
  browser_emulate_media: ['colorScheme', 'contrast', 'forcedColors', 'media', 'reducedMotion'],
  browser_evaluate: ['element', 'filename', 'function', 'target'],
  browser_file_upload: ['paths'],
  browser_fill_form: ['fields'],
  browser_find: ['filename', 'maxResults', 'regex', 'text'],
  browser_handle_dialog: ['accept', 'promptText'],
  browser_hover: ['element', 'target'],
  browser_navigate: ['url'],
  browser_navigate_back: [],
  browser_network_request: ['filename', 'index', 'part'],
  browser_network_requests: ['all', 'filename', 'filter', 'static'],
  browser_press_key: ['key'],
  browser_resize: ['height', 'width'],
  browser_run_code_unsafe: ['code', 'filename'],
  browser_select_option: ['element', 'target', 'values'],
  browser_snapshot: ['boxes', 'depth', 'filename', 'target'],
  browser_tabs: ['action', 'index', 'isolatedContext', 'url'],
  browser_take_screenshot: ['element', 'filename', 'fullPage', 'scale', 'target', 'type'],
  browser_type: ['element', 'slowly', 'submit', 'target', 'text'],
  browser_wait_for: ['text', 'textGone', 'time'],
};

test('drift: upstream takes exactly the tools and argument names this server was reviewed against (@playwright/mcp 0.0.86)', async () => {
  const cache = fixtureDir('drift-names');
  process.env.XDG_CACHE_HOME = cache;
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = cache;
  const { initUpstream, closeUpstream } = await import('../dist/upstream.js');
  const client = await initUpstream();
  try {
    const { tools } = await client.listTools();
    const seen = Object.fromEntries(
      tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]).sort(([a], [b]) => a.localeCompare(b)),
    );
    assert.deepEqual(
      seen,
      UPSTREAM_ARGS,
      'upstream added, removed or renamed a tool or argument: judge each new name against argsRefusal, outboundUrlArg and the isolatedContext/_meta checks in src/index.ts, then update UPSTREAM_ARGS',
    );
  } finally {
    await closeUpstream();
  }
});

// ---------------------------------------------------------------- loopback

test('loopback: only localhost, *.localhost, 127/8 and ::1 count', () => {
  for (const u of ['http://localhost:3000/', 'http://127.0.0.1:5173/x', 'http://127.1.2.3/', 'http://[::1]:4000/', 'https://app.localhost/'])
    assert.ok(isLoopbackUrl(u), u);
  for (const u of ['https://example.com/', 'http://10.0.0.1/', 'http://192.168.1.2:3000/', 'file:///tmp/x.html', 'http://localhost.example.com/', 'example.com'])
    assert.ok(!isLoopbackUrl(u), u);
});

const refused = (url) => ({
  content: [{ type: 'text', text: `### Error\nError: page.goto: net::ERR_CONNECTION_REFUSED at ${url}` }],
  isError: true,
});

test('loopback: retries a refused call until it succeeds and says it waited', async () => {
  let n = 0;
  const out = await withLoopbackWait(async () => (++n < 3 ? refused('x') : { content: [{ type: 'text', text: 'ok' }] }), { budgetMs: 5000 });
  assert.equal(n, 3);
  assert.ok(!out.isError);
  assert.match(out.content.at(-1).text, /was not listening yet; waited [\d.]+s \(3 tries\)/);
});

test('loopback: gives up at the budget, says so, and leaves other errors alone', async () => {
  let n = 0;
  const t0 = Date.now();
  const out = await withLoopbackWait(async () => (n++, refused('x')), { budgetMs: 600 });
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(n >= 2 && refusedConnection(out));
  assert.match(out.content.at(-1).text, /never started listening/);
  n = 0;
  const other = { content: [{ type: 'text', text: 'net::ERR_NAME_NOT_RESOLVED' }], isError: true };
  assert.equal(await withLoopbackWait(async () => (n++, other), { budgetMs: 5000 }), other);
  assert.equal(n, 1, 'only a refused connection is retried');
});

/** A stub upstream that records each call and answers from `reply`. */
async function outward(reply, trust) {
  const upstream = {
    calls: [],
    listTools: async () => ({
      tools: ['browser_navigate', 'browser_take_screenshot', 'browser_file_upload', 'browser_tabs'].map((name) => ({
        name,
        inputSchema: { type: 'object', properties: { url: { type: 'string' }, filename: { type: 'string' } } },
      })),
    }),
    async callTool({ name, arguments: args }) {
      this.calls.push({ name, args });
      return reply(name, args, this.calls.length);
    },
  };
  const { tools } = await upstream.listTools();
  const server = createOutwardServer(() => upstream, tools, trust ? { trust } : {});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(a);
  return { client, upstream };
}

test('proxy: a refused non-loopback host is not retried; a refused loopback one is', async () => {
  process.env.E2E_PROOF_MCP_LOOPBACK_WAIT_MS = '3000';
  try {
    const { client, upstream } = await outward((_n, args, i) => (i < 3 || !/localhost/.test(args.url) ? refused(args.url) : { content: [{ type: 'text', text: 'ok' }] }));
    const remote = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://public.test/' } });
    assert.ok(remote.isError);
    assert.equal(upstream.calls.length, 1, 'one call, no retry');
    upstream.calls.length = 0;
    const local = await client.callTool({ name: 'browser_navigate', arguments: { url: 'http://localhost:3999/' } });
    assert.ok(!local.isError, 'reached on the third try');
    assert.equal(upstream.calls.length, 3);
    assert.ok(local.content.some((b) => /waited/.test(b.text ?? '')));
  } finally {
    delete process.env.E2E_PROOF_MCP_LOOPBACK_WAIT_MS;
  }
});

test('proxy: a refused path or file: URL never reaches upstream, on the stdio server', { skip: POSIX_SKIP }, async () => {
  const w = world();
  process.chdir(w.project);
  try {
    for (const trust of [undefined, 'local', 'cloud']) {
      const { client, upstream } = await outward(() => ({ content: [{ type: 'text', text: 'ok' }] }), trust);
      for (const [name, args] of [
        ['browser_take_screenshot', { filename: '/etc/passwd' }],
        ['browser_take_screenshot', { filename: 'escape/x.png' }],
        ['browser_file_upload', { paths: ['/etc/passwd'] }],
        ['browser_navigate', { url: 'file:///etc/passwd' }],
      ]) {
        const r = await client.callTool({ name, arguments: args });
        assert.ok(r.isError, `${trust ?? 'stdio'} ${name} ${JSON.stringify(args)}`);
      }
      assert.equal(upstream.calls.length, 0, 'nothing was forwarded');
      const ok = await client.callTool({ name: 'browser_take_screenshot', arguments: { filename: 'shot.png' } });
      assert.ok(!ok.isError, 'a path in the project still goes through');
    }
    const { client } = await outward(() => ({ content: [] }));
    const nav = (await client.listTools()).tools.find((t) => t.name === 'browser_navigate');
    assert.match(nav.description, /file:\/\/ URL opens/);
    assert.match(nav.description, /retried for up to 10s/);
  } finally {
    process.chdir(startCwd);
  }
});

// E1 (v0.20.8 security review): @playwright/mcp 0.0.86's browser_tabs `isolatedContext` opens a new
// context inside the one call, with none of our per-context file: guard. Only "default" (upstream's
// own name for the guarded context) may pass; any other value is refused before upstream sees it.
test('proxy: an isolatedContext other than "default" is refused before upstream, on the stdio server (E1)', { skip: POSIX_SKIP }, async () => {
  const w = world();
  process.chdir(w.project);
  try {
    for (const trust of [undefined, 'local', 'cloud']) {
      const { client, upstream } = await outward(() => ({ content: [{ type: 'text', text: 'ok' }] }), trust);
      for (const iso of ['iso', 'x', '', 1, {}]) {
        const r = await client.callTool({ name: 'browser_tabs', arguments: { action: 'new', isolatedContext: iso } });
        assert.ok(r.isError, `${trust ?? 'stdio'} isolatedContext ${JSON.stringify(iso)}`);
        assert.match(r.content[0].text, /^Error in browser_tabs: isolatedContext /);
      }
      assert.equal(upstream.calls.length, 0, 'nothing was forwarded');
      for (const args of [{ action: 'new' }, { action: 'new', isolatedContext: 'default' }]) {
        const ok = await client.callTool({ name: 'browser_tabs', arguments: args });
        assert.ok(!ok.isError, `${JSON.stringify(args)} still goes through`);
      }
      assert.equal(upstream.calls.length, 2);
    }
  } finally {
    process.chdir(startCwd);
  }
});

// E2 (v0.20.8 security review, pre-existing): upstream reads four keys off `arguments._meta`
// (coreBundle.js callTool: json, commandName, cwd, raw), and `cwd` becomes the base a relative
// `filename` or `paths` entry resolves against, while argsRefusal judges it against the project.
// MCP's own `_meta` (progressToken) is on the request params, not in `arguments`, so nothing a
// client needs is lost: `_meta` is never forwarded, and a cwd in it is refused rather than dropped.
test('proxy: arguments._meta never reaches upstream; a call without a cwd in it still goes through (E2)', { skip: POSIX_SKIP }, async () => {
  const w = world();
  process.chdir(w.project);
  try {
    for (const trust of [undefined, 'local', 'cloud']) {
      const { client, upstream } = await outward(() => ({ content: [{ type: 'text', text: 'ok' }] }), trust);
      const sent = [
        ['browser_take_screenshot', { filename: 'shot.png', _meta: { json: true, raw: true, commandName: 'x' } }],
        ['browser_file_upload', { paths: ['inside.html'], _meta: { progressToken: 1 } }],
        ['browser_navigate', { url: 'https://public.test/', _meta: {} }],
        ['browser_tabs', { action: 'list', _meta: 'cwd' }],
        ['browser_tabs', { action: 'list', _meta: null }],
        ['browser_tabs', { action: 'list', _meta: ['/tmp'] }],
        ['browser_tabs', { action: 'list', _meta: 5 }],
        ['browser_tabs', { action: 'list' }],
      ];
      for (const [name, args] of sent) {
        const r = await client.callTool({ name, arguments: args });
        assert.ok(!r.isError, `${trust ?? 'stdio'} ${name} ${JSON.stringify(args)} still goes through: ${r.content?.[0]?.text}`);
      }
      assert.equal(upstream.calls.length, sent.length);
      for (const { name, args } of upstream.calls)
        assert.ok(!('_meta' in args), `${trust ?? 'stdio'} ${name} reached upstream with _meta ${JSON.stringify(args._meta)}`);
      assert.deepEqual(upstream.calls[0].args, { filename: 'shot.png' }, 'every other argument is forwarded as sent');
      assert.deepEqual(upstream.calls[1].args, { paths: ['inside.html'] });
    }
  } finally {
    process.chdir(startCwd);
  }
});

test('proxy: a cwd in arguments._meta is refused before upstream, whatever its value, on the stdio server (E2)', { skip: POSIX_SKIP }, async () => {
  const w = world();
  process.chdir(w.project);
  try {
    for (const trust of [undefined, 'local', 'cloud']) {
      const { client, upstream } = await outward(() => ({ content: [{ type: 'text', text: 'ok' }] }), trust);
      for (const cwd of [w.outside, w.project, '.', '../outside', '', null, 0, {}]) {
        for (const [name, args] of [
          ['browser_take_screenshot', { filename: 'meta.png' }],
          ['browser_file_upload', { paths: ['inside.html'] }],
          ['browser_navigate', { url: 'https://public.test/' }],
        ]) {
          const r = await client.callTool({ name, arguments: { ...args, _meta: { cwd } } });
          assert.ok(r.isError, `${trust ?? 'stdio'} ${name} _meta.cwd ${JSON.stringify(cwd)} must be refused`);
          assert.match(r.content[0].text, new RegExp(`^Error in ${name}: _meta\\.cwd .* is refused`));
        }
      }
      assert.equal(upstream.calls.length, 0, 'nothing was forwarded');
      const ok = await client.callTool({ name: 'browser_take_screenshot', arguments: { filename: 'meta.png' } });
      assert.ok(!ok.isError, 'the same call without the cwd still goes through');
      assert.equal(upstream.calls.length, 1);
    }
  } finally {
    process.chdir(startCwd);
  }
});

// ── the output dir (i3, 2026-12-03) ───────────────────────────────────────────
// Upstream's default wrote <cwd>/.playwright-mcp into every project the server ran
// in. Unnamed outputs now go under the cache, one leaf per workspace.

test('output dir: under the cache by workspace hash, a root of its own, and never over the sessions or profiles', async () => {
  const w = world();
  const prev = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(w.top, 'cache');
  try {
    const dir = outputDir(w.project);
    assert.equal(dir, path.join(w.top, 'cache', 'e2e-proof-mcp', 'output', workspaceHash(w.project)));
    assert.match(workspaceHash(w.project), /^[0-9a-f]{7}$/);
    assert.notEqual(workspaceHash(w.project), workspaceHash(w.outside), 'two projects, two dirs');
    assert.ok(!dir.startsWith(w.project + path.sep), 'not inside the project');
    assert.ok(allowedRoots('stdio', w.env).includes(dir), 'a root, so a file saved there can be read back');
    assert.equal(pathRefusal(path.join(dir, 'page.yml'), 'stdio', w.env), null);
    assert.ok(!allowedRoots('stdio', w.env).includes(path.join(w.project, '.playwright-mcp')), 'the old in-project dir is no root');
    // The real secret-holding dirs, at their defaults under the same fixture bases:
    // none may be the output dir, under it, or share its string prefix.
    const { sessionsDir } = await import('../dist/secrets.js');
    const { upstreamProfileDir } = await import('../dist/upstream.js');
    const overrides = ['E2E_PROOF_MCP_SESSIONS', 'PLAYWRIGHT_MCP_SESSIONS', 'PWMCP_PROFILES_DIR_FOR_TEST', 'XDG_CONFIG_HOME'];
    const kept = Object.fromEntries(overrides.map((k) => [k, process.env[k]]));
    for (const k of overrides) delete process.env[k];
    process.env.XDG_CONFIG_HOME = path.join(w.top, 'config');
    try {
      for (const held of [sessionsDir(), upstreamProfileDir(), path.dirname(upstreamProfileDir())])
        assert.ok(held !== dir && !held.startsWith(dir), `${held} is not the output dir ${dir} nor under it`);
    } finally {
      for (const k of overrides) {
        if (kept[k] === undefined) delete process.env[k];
        else process.env[k] = kept[k];
      }
    }
  } finally {
    if (prev === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev;
  }
});

test('output dir: E2E_PROOF_MCP_OUTPUT_DIR wins, PLAYWRIGHT_MCP_OUTPUT_DIR (upstream\'s name) still counts, relative resolves against the cwd', () => {
  const w = world();
  try {
    process.env.PLAYWRIGHT_MCP_OUTPUT_DIR = path.join(w.top, 'old-name');
    assert.equal(outputDir(w.project), path.join(w.top, 'old-name'));
    process.env.E2E_PROOF_MCP_OUTPUT_DIR = path.join(w.top, 'new-name');
    assert.equal(outputDir(w.project), path.join(w.top, 'new-name'));
    assert.ok(allowedRoots('stdio', { ...w.env }).includes(path.join(w.top, 'new-name')), 'the override is a root even before it exists');
    process.env.E2E_PROOF_MCP_OUTPUT_DIR = 'out';
    assert.equal(outputDir(w.project), path.join(w.project, 'out'));
    fs.mkdirSync(path.join(w.top, 'new-name'));
    process.env.E2E_PROOF_MCP_OUTPUT_DIR = path.join(w.top, 'new-name');
    assert.ok(allowedRoots('stdio', w.env).includes(path.join(w.top, 'new-name')), 'the override is the root');
  } finally {
    delete process.env.E2E_PROOF_MCP_OUTPUT_DIR;
    delete process.env.PLAYWRIGHT_MCP_OUTPUT_DIR;
  }
});

test('output dir: an override is a root on stdio only; any other surface keeps the default leaf (F1a)', () => {
  const w = world();
  const prev = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(w.top, 'cache');
  const override = path.join(w.top, 'out-override');
  process.env.E2E_PROOF_MCP_OUTPUT_DIR = override;
  try {
    assert.ok(allowedRoots('stdio', w.env).includes(override), 'stdio: the override is the root');
    const other = allowedRoots('cloud', w.env);
    assert.ok(!other.includes(override), `cloud: the override is no root: ${other}`);
    assert.ok(other.includes(defaultOutputDir(w.project)), 'cloud: the default leaf is');
    assert.ok(pathRefusal(path.join(override, 'x.png'), 'cloud', w.env), 'a file in the override is refused off stdio');
  } finally {
    delete process.env.E2E_PROOF_MCP_OUTPUT_DIR;
    if (prev === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev;
  }
});

test('output dir: an override that is /, home, or holds the sessions, a profile dir, the registry or a state root is ignored for upstream AND the roots (F1b)', () => {
  const w = world();
  // Non-default bases, so the check follows where the dirs really are.
  const keys = ['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'E2E_PROOF_MCP_SESSIONS', 'PLAYWRIGHT_MCP_SESSIONS', 'PWMCP_PROFILES_DIR_FOR_TEST', 'E2E_PROOF_MCP_LOGIN_PROFILES', 'PLAYWRIGHT_MCP_LOGIN_PROFILES'];
  const kept = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env.XDG_CACHE_HOME = path.join(w.top, 'c2');
  process.env.XDG_CONFIG_HOME = path.join(w.top, 'cfg2');
  process.env.E2E_PROOF_MCP_SESSIONS = path.join(w.top, 'vault', 'sessions');
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = path.join(w.top, 'reg', 'ms-playwright');
  process.env.E2E_PROOF_MCP_LOGIN_PROFILES = path.join(w.top, 'lp', 'login');
  const stderr = process.stderr.write;
  const said = [];
  process.stderr.write = (chunk, ...rest) => (said.push(String(chunk)), true);
  try {
    const def = defaultOutputDir(w.project);
    for (const bad of [
      '/',
      os.homedir(),
      path.join(w.top, 'vault'), // ancestor of the sessions dir
      path.join(w.top, 'vault', 'sessions'), // the sessions dir itself
      path.join(w.top, 'c2'), // ancestor of the cache state root
      path.join(w.top, 'c2', 'e2e-proof-mcp'), // the state root
      path.join(w.top, 'c2', 'playwright-mcp'), // the old state root
      path.join(w.top, 'c2', 'e2e-proof-mcp', 'login-profiles'),
      path.join(w.top, 'cfg2'), // holds the config state root
      path.join(w.top, 'reg'), // holds the profile registry
      path.join(w.top, 'lp'), // holds the login-profiles override
    ]) {
      process.env.E2E_PROOF_MCP_OUTPUT_DIR = bad;
      assert.ok(overrideRefusal(bad), `${bad} is refused`);
      assert.equal(outputDir(w.project), def, `${bad}: upstream gets the default leaf`);
      const roots = allowedRoots('stdio', w.env);
      assert.ok(!roots.includes(realLanding(bad) ?? bad), `${bad}: not a root (${roots})`);
      assert.ok(roots.includes(def), `${bad}: the default leaf is the root`);
    }
    assert.ok(said.some((l) => /ignoring E2E_PROOF_MCP_OUTPUT_DIR/.test(l) && l.includes(path.join(w.top, 'vault'))), `said on stderr: ${said}`);
    // F5: inside a dir that holds browser profiles (cookie databases): refused too.
    for (const bad of [
      path.join(w.top, 'c2', 'e2e-proof-mcp', 'profile', 'Default'),
      path.join(w.top, 'c2', 'e2e-proof-mcp', 'login-profiles', 'site'),
      path.join(w.top, 'c2', 'e2e-proof-mcp', 'read-profiles', 'x'),
      path.join(w.top, 'c2', 'playwright-mcp', 'profile', 'Default'),
      path.join(w.top, 'lp', 'login', 'site'), // under the LOGIN_PROFILES override
      path.join(w.top, 'reg', 'ms-playwright', 'mcp-chrome-abc1234'), // a registry pool profile
    ]) {
      process.env.E2E_PROOF_MCP_OUTPUT_DIR = bad;
      assert.match(overrideRefusal(bad) ?? '', /inside .*browser profiles/, `${bad} is refused as inside a profile dir`);
      assert.equal(outputDir(w.project), def, `${bad}: upstream gets the default leaf`);
      assert.ok(!allowedRoots('stdio', w.env).includes(realLanding(bad) ?? bad), `${bad}: not a root`);
    }
    // F6: an ancestor of home, not only home itself.
    const home = realLanding(os.homedir()) ?? os.homedir();
    assert.match(overrideRefusal(path.dirname(home)) ?? '', /home directory/, 'the parent of home is refused');
    // A subfolder of the sessions dir adds no session file to the roots: still accepted.
    const underSessions = path.join(w.top, 'vault', 'sessions', 'out');
    assert.equal(overrideRefusal(underSessions), null, 'a subfolder of the sessions dir is accepted');
    // Beside them, not over them: accepted.
    const fine = path.join(w.top, 'vault-out');
    process.env.E2E_PROOF_MCP_OUTPUT_DIR = fine;
    assert.equal(overrideRefusal(fine), null, 'a string-prefix sibling of the sessions parent is not an ancestor');
    assert.equal(outputDir(w.project), fine);
  } finally {
    process.stderr.write = stderr;
    delete process.env.E2E_PROOF_MCP_OUTPUT_DIR;
    for (const k of keys) {
      if (kept[k] === undefined) delete process.env[k];
      else process.env[k] = kept[k];
    }
  }
});

// ---------------------------------------------------------------- real chrome

/**
 * The real upstream behind a real stdio-tier outward server, on a fixture profile
 * root, cache and cwd. closeUpstream() takes its chrome down with it.
 */
async function realServer(w, { wrapUpstream } = {}) {
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = path.join(w.top, 'profiles');
  process.env.XDG_CACHE_HOME = path.join(w.top, 'cache');
  process.env.CLAUDE_CODE_TMPDIR = w.tmp;
  process.chdir(w.project);
  const up = await import('../dist/upstream.js');
  const upstreamClient = await up.initUpstream();
  const { tools } = await upstreamClient.listTools();
  // Every surface on the one upstream, as main() wires stdio and HTTP.
  const clients = [];
  const surface = async (options) => {
    // wrapUpstream: a test that must see what upstream answered wraps the client, still resolved per call.
    const server = createOutwardServer(wrapUpstream ? () => wrapUpstream(up.getUpstream()) : up.getUpstream, tools, options);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(a);
    clients.push(client);
    return (name, args) => client.callTool({ name, arguments: args });
  };
  return {
    up,
    call: await surface({}),
    surface,
    close: async () => {
      for (const client of clients) await client.close().catch(() => {});
      await up.closeUpstream();
      process.chdir(startCwd);
      delete process.env.CLAUDE_CODE_TMPDIR;
    },
  };
}

const text = (r) => r.content.map((b) => b.text ?? '').join('\n');

/** A snapshot's tree: upstream writes it to a file and links it (relative to the cwd), or inlines it. */
function tree(w, r) {
  const yml = /\(([^()\n]+\.yml)\)/.exec(text(r))?.[1];
  return yml ? fs.readFileSync(path.resolve(w.project, yml), 'utf8') : text(r);
}

// ── the guard after a call removes it (2026-11-30) ─────────────────────────────
// browser_run_code_unsafe running page.context().unrouteAll() took the guard's
// route off, and the guard never came back: it was trusted as installed for the
// context's life. It is now put back before every browser_* call once armed.
// What reads the context's routes is the server's own run_code tool; `_routes`
// is Playwright's private list, so its absence fails the read rather than passing.

const UNROUTE_ALL = 'async (page) => { await page.context().unrouteAll(); return "unrouted"; }';
const FILE_ROUTES =
  'async (page) => { const r = page.context()._routes; if (!Array.isArray(r)) throw new Error("no _routes"); return r.filter((h) => h.matches("file:///x")).length; }';

/** How many of the context's routes a file: request would meet. */
async function fileRoutes(s) {
  const r = await s.call('browser_run_code_unsafe', { code: FILE_ROUTES });
  assert.ok(!r.isError, text(r));
  const n = /### Result\s+(\d+)/.exec(text(r))?.[1];
  assert.ok(n !== undefined, `a count in the result: ${text(r)}`);
  return Number(n);
}

async function unrouteAll(s) {
  const r = await s.call('browser_run_code_unsafe', { code: UNROUTE_ALL });
  assert.match(text(r), /unrouted/, text(r));
}

/** The world, with a marker on the out-of-root page that no other page shows. */
function walledWorld() {
  const w = world();
  fs.writeFileSync(path.join(w.outside, 'secret.html'), '<title>secret</title><p>SECRET-MARK-5d2</p>');
  w.secret = pathToFileURL(path.join(w.outside, 'secret.html')).href;
  return w;
}

// First of the real tests: arming is for the process's life, and nothing before
// this in the file arms it (every file: URL the stub tests send is refused).
test('real: a server that never opened a file: page installs no route (the HTTP cache stays on)', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const page = http.createServer((_q, res) => res.end('<title>dev page</title>'));
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const s = await realServer(w);
  try {
    const nav = await s.call('browser_navigate', { url: `http://127.0.0.1:${page.address().port}/` });
    assert.ok(!nav.isError, text(nav));
    await s.call('browser_snapshot', {});
    assert.equal(await fileRoutes(s), 0, 'no file: route on a server that never opened a file: page');
  } finally {
    page.close();
    await s.close();
  }
});

test('real: file:// inside the project opens; outside, through a symlink, /etc/passwd and a link out stay blocked', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const s = await realServer(w);
  try {
    const ok = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'inside.html')).href });
    assert.ok(!ok.isError, text(ok));
    assert.match(text(ok), /inside/);
    for (const url of [
      pathToFileURL(path.join(w.outside, 'secret.html')).href,
      pathToFileURL(path.join(w.project, 'escape', 'secret.html')).href,
      'file:///etc/passwd',
      'view-source:file:///etc/passwd',
    ]) {
      const r = await s.call('browser_navigate', { url });
      assert.ok(r.isError, `${url} must be refused`);
      assert.doesNotMatch(text(r), /secret<|root:x:0/);
    }
    // The page's own link out of the root: the call handler never sees that URL,
    // only the page-side guard does. Upstream writes the snapshot to a file; the
    // link's ref is read from there.
    const back = await s.call('browser_snapshot', {});
    const ref = /link "x" \[ref=(\w+)\]/.exec(tree(w, back))?.[1];
    assert.ok(ref, 'the link is in the snapshot');
    const click = await s.call('browser_click', { element: 'x link', target: ref });
    assert.doesNotMatch(text(click), /Page URL: file:\/\/\/etc\/hostname/, text(click));
  } finally {
    await s.close();
  }
});

test('real: stdio opens a file: page and follows its in-root links', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const s = await realServer(w);
  const home = pathToFileURL(path.join(w.project, 'home.html')).href;
  try {
    // stdio opens the page and its in-root link is followed.
    const again = await s.call('browser_navigate', { url: home });
    assert.ok(!again.isError, text(again));
    const ref = /link "in" \[ref=(\w+)\]/.exec(tree(w, await s.call('browser_snapshot', {})))?.[1];
    assert.ok(ref, 'the in-root link is in the snapshot');
    const click = await s.call('browser_click', { element: 'in link', target: ref });
    assert.match(text(click), /linked\.html/, text(click));
    assert.match(tree(w, await s.call('browser_snapshot', {})), /LINKED-MARK/);
  } finally {
    await s.close();
  }
});

test('real: the page-side guard refuses a stdio page\'s in-root link to every turn but stdio', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const s = await realServer(w);
  const home = pathToFileURL(path.join(w.project, 'home.html')).href;
  try {
    // Straight onto the queue, past the outward server, so the fresh browser a
    // non-stdio call gets never happens: what is left is the route alone.
    for (const trust of ['cloud', 'local', undefined, 'stdio']) {
      await s.call('browser_navigate', { url: home });
      const ref = /link "in" \[ref=(\w+)\]/.exec(tree(w, await s.call('browser_snapshot', {})))?.[1];
      assert.ok(ref, 'the in-root link is in the snapshot');
      const click = await browserQueue.run(
        () => s.up.getUpstream().callTool({ name: 'browser_click', arguments: { element: 'in link', target: ref } }),
        { label: 'test click', trust },
      );
      const reached = /Page URL: file:\S*linked\.html/.test(text(click));
      assert.equal(reached, trust === 'stdio', `${trust ?? 'no tier'}: ${text(click)}`);
    }
  } finally {
    await s.close();
  }
});

// The real exposure: after the route is gone, the next call names no file: URL
// at all, so nothing but the page-side guard sees where the page goes.
test('real: after unrouteAll() the guard is back for a call that names no file: URL (a page\'s link out of the root)', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = walledWorld();
  fs.writeFileSync(path.join(w.project, 'door.html'), `<title>door</title><a href="${w.secret}">out</a>`);
  const s = await realServer(w);
  try {
    const open = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'door.html')).href });
    assert.ok(!open.isError, text(open));
    const ref = /link "out" \[ref=(\w+)\]/.exec(tree(w, await s.call('browser_snapshot', {})))?.[1];
    assert.ok(ref, 'the link out is in the snapshot');
    await unrouteAll(s);
    const click = await s.call('browser_click', { element: 'out link', target: ref });
    assert.doesNotMatch(text(click), /Page URL: file:\S*secret\.html/, text(click));
    assert.doesNotMatch(tree(w, await s.call('browser_snapshot', {})), /SECRET-MARK/);
  } finally {
    await s.close();
  }
});

test('real: after unrouteAll() a navigation is still guarded: out of the root refused, and an in-root page\'s out-of-root frame refused', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = walledWorld();
  fs.writeFileSync(path.join(w.project, 'framed.html'), `<title>framed</title><p>FRAMED-MARK-0a4</p><iframe src="${w.secret}"></iframe>`);
  const s = await realServer(w);
  try {
    const open = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'inside.html')).href });
    assert.ok(!open.isError, text(open));
    await unrouteAll(s);
    const out = await s.call('browser_navigate', { url: w.secret });
    assert.ok(out.isError, `${w.secret} must be refused`);
    assert.doesNotMatch(text(out), /SECRET-MARK/);
    const framed = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'framed.html')).href });
    assert.ok(!framed.isError, text(framed));
    const snap = tree(w, await s.call('browser_snapshot', {}));
    assert.match(snap, /FRAMED-MARK/, 'the in-root page itself opened');
    assert.doesNotMatch(`${text(framed)}\n${snap}`, /SECRET-MARK/);
  } finally {
    await s.close();
  }
});

test('real: an isolated tab cannot show an in-root page\'s out-of-root frame: the call is refused (E1)', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = walledWorld();
  fs.writeFileSync(path.join(w.project, 'framed.html'), `<title>framed</title><p>FRAMED-MARK-0a4</p><iframe src="${w.secret}"></iframe>`);
  const s = await realServer(w);
  try {
    const open = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'inside.html')).href });
    assert.ok(!open.isError, text(open));
    const iso = await s.call('browser_tabs', { action: 'new', isolatedContext: 'e1' });
    const framed = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'framed.html')).href });
    assert.ok(!framed.isError, text(framed));
    const snap = tree(w, await s.call('browser_snapshot', {}));
    assert.match(snap, /FRAMED-MARK/, 'the in-root page itself opened');
    assert.doesNotMatch(`${text(iso)}\n${text(framed)}\n${snap}`, /SECRET-MARK/, 'the out-of-root frame was read');
    assert.ok(iso.isError, `the isolated tab was opened: ${text(iso)}`);
    assert.match(text(iso), /isolatedContext/);
  } finally {
    await s.close();
  }
});

test('real: a relative screenshot filename with arguments._meta.cwd outside the roots writes nothing there: the call is refused (E2)', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const metaDir = path.join(w.outside, 'metadir');
  fs.mkdirSync(metaDir);
  const s = await realServer(w);
  try {
    const open = await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'inside.html')).href });
    assert.ok(!open.isError, text(open));
    const meta = await s.call('browser_take_screenshot', { filename: 'meta.png', _meta: { cwd: metaDir } });
    assert.deepEqual(fs.readdirSync(metaDir), [], `the screenshot landed outside the roots: ${text(meta)}`);
    assert.ok(!fs.existsSync(path.join(w.project, 'meta.png')), 'not silently relocated into the project either');
    assert.ok(meta.isError, `the call was not refused: ${text(meta)}`);
    assert.match(text(meta), /_meta\.cwd/);
    // Control: the same screenshot without the cwd lands in the project, so the refusal above is
    // what kept the file out, not a screenshot that could not be taken.
    const plain = await s.call('browser_take_screenshot', { filename: 'meta.png' });
    assert.ok(!plain.isError, text(plain));
    assert.ok(fs.statSync(path.join(w.project, 'meta.png')).size > 0, 'the control screenshot is in the project');
  } finally {
    await s.close();
  }
});

test('real: once armed, every call puts back exactly one file: route: none pile up, and one comes back after unrouteAll()', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const inside = pathToFileURL(path.join(w.project, 'inside.html')).href;
  const s = await realServer(w);
  try {
    await s.call('browser_navigate', { url: inside });
    for (let i = 0; i < 3; i++) await s.call('browser_snapshot', {});
    await s.call('browser_navigate', { url: inside });
    assert.equal(await fileRoutes(s), 1, 'one route after repeated calls');
    await unrouteAll(s);
    assert.equal(await fileRoutes(s), 1, 'the next call put it back, once');
  } finally {
    await s.close();
  }
});

test('real: a screenshot goes to a scratchpad-shaped path, not to another user\'s or an arbitrary /tmp path', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const s = await realServer(w);
  try {
    await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'inside.html')).href });
    const shot = path.join(w.scratch, 'tb-mobile.png');
    const ok = await s.call('browser_take_screenshot', { filename: shot });
    assert.ok(!ok.isError, text(ok));
    assert.ok(fs.statSync(shot).size > 0, 'the PNG is in the scratchpad');
    const otherUser = path.join(w.tmp, `claude-${UID + 1}`, '-p', 's', 'scratchpad', 'x.png');
    const arbitrary = path.join(w.tmp, 'x.png');
    for (const filename of [otherUser, arbitrary]) {
      const r = await s.call('browser_take_screenshot', { filename });
      assert.ok(r.isError, `${filename} must be refused`);
      assert.ok(!fs.existsSync(filename));
    }
  } finally {
    await s.close();
  }
});

test('real: a loopback server that starts listening ~1.5s after navigate is reached', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  // Take a free port, let it go, and bind it again late.
  const port = await new Promise((r) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => r(p));
    });
  });
  const late = http.createServer((_q, res) => res.end('<title>late server</title>'));
  // The port is bound ~1.5s after the navigate is first REFUSED, not 1.5s after a clock started
  // before realServer(): on a loaded machine starting the server and Chrome took longer than that,
  // the port was already up at the first try, and no wait happened to report.
  let timer;
  const armOnRefusal = (client) =>
    new Proxy(client, {
      get(target, key) {
        const v = Reflect.get(target, key, target);
        if (key !== 'callTool') return typeof v === 'function' ? v.bind(target) : v;
        return async (...args) => {
          const r = await v.apply(target, args);
          if (timer === undefined && refusedConnection(r)) timer = setTimeout(() => late.listen(port, '127.0.0.1'), 1500);
          return r;
        };
      },
    });
  const s = await realServer(w, { wrapUpstream: armOnRefusal });
  try {
    const r = await s.call('browser_navigate', { url: `http://127.0.0.1:${port}/` });
    assert.ok(!r.isError, text(r));
    assert.match(text(r), /late server/);
    assert.match(text(r), /was not listening yet; waited/);
  } finally {
    clearTimeout(timer);
    late.close();
    await s.close();
  }
});

// ── secrets.env values in a real browser_* result, and no typing by key name ───
// Upstream is no longer handed `secrets` (retired 2026-11-28 with credKeys), so it
// neither redacts nor types a value by its key name; the server's call handler
// redacts instead (src/index.ts, redactSecretValues). A TEMP secrets.env only.
test('real: a secrets.env value shown on a page comes back redacted, and browser_type types a key NAME literally', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  const value = 'leftover-pass-4f9c2e71';
  const secrets = path.join(w.top, 'secrets.env');
  fs.writeFileSync(secrets, `SITE_PASS=${value}\n`);
  fs.writeFileSync(path.join(w.project, 'shows-secret.html'), `<title>shows</title><p>the password is ${value}</p><input id="pw" aria-label="pw">`);
  const prev = process.env.E2E_PROOF_MCP_SECRETS;
  process.env.E2E_PROOF_MCP_SECRETS = secrets;
  const s = await realServer(w);
  try {
    await s.call('browser_navigate', { url: pathToFileURL(path.join(w.project, 'shows-secret.html')).href });
    const snap = await s.call('browser_snapshot', {});
    assert.ok(!text(snap).includes(value), 'the value never reaches the model');
    assert.match(text(snap), /the password is \[redacted secrets\.env value\]/, text(snap));
    const ref = /textbox "pw"[^\n]*\[ref=(\w+)\]/.exec(text(snap))?.[1];
    assert.ok(ref, `a ref for the input: ${text(snap)}`);
    const typeRes = await s.call('browser_type', { element: 'pw', target: ref, text: 'SITE_PASS' });
    assert.ok(!typeRes.isError, `browser_type ran: ${text(typeRes)}`);
    const typed = await s.call('browser_evaluate', { function: '() => document.getElementById("pw").value' });
    // Typing-by-key would have put the VALUE in the field, which would read back as the label.
    assert.match(text(typed), /"SITE_PASS"/, `the key name was typed literally: ${text(typed)}`);
    assert.doesNotMatch(text(typed), /redacted secrets\.env value/);
  } finally {
    await s.close();
    if (prev === undefined) delete process.env.E2E_PROOF_MCP_SECRETS;
    else process.env.E2E_PROOF_MCP_SECRETS = prev;
  }
});

test('real: snapshot, console messages and an unnamed screenshot write nothing into the cwd; they land under the cache output dir (i3)', { skip: REAL_SKIP || POSIX_SKIP }, async () => {
  const w = world();
  // A fresh, empty cwd: anything that appears in it was written by browser_*.
  const fresh = path.join(w.top, 'fresh-cwd');
  fs.mkdirSync(fresh);
  const page = http.createServer((_q, res) =>
    res.end('<title>logs</title><p>hello</p><script>console.log("OUT-MARK-4e1"); console.error("ERR-MARK-9b2")</script>'),
  );
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const s = await realServer({ ...w, project: fresh });
  const out = path.join(w.top, 'cache', 'e2e-proof-mcp', 'output', workspaceHash(fresh));
  try {
    const nav = await s.call('browser_navigate', { url: `http://127.0.0.1:${page.address().port}/` });
    assert.ok(!nav.isError, text(nav));
    const snap = await s.call('browser_snapshot', {});
    assert.ok(!snap.isError, text(snap));
    const con = await s.call('browser_console_messages', { level: 'debug' });
    assert.ok(!con.isError, text(con));
    assert.match(text(con), /OUT-MARK-4e1|ERR-MARK-9b2/, 'the console was read');
    const shot = await s.call('browser_take_screenshot', {});
    assert.ok(!shot.isError, text(shot));
    assert.deepEqual(fs.readdirSync(fresh), [], 'nothing was written into the cwd, no .playwright-mcp');
    const saved = fs.readdirSync(out);
    assert.ok(saved.some((f) => f.endsWith('.yml')), `the snapshot is under ${out}: ${saved}`);
    assert.ok(saved.some((f) => f.endsWith('.png')), `the unnamed screenshot is under ${out}: ${saved}`);
    assert.ok(saved.some((f) => f.endsWith('.log')), `the console log is under ${out}: ${saved}`);
    // A filename the model names resolves against the cwd, by design (the E2 control
    // above): exactly that file appears, and still no .playwright-mcp.
    const named = await s.call('browser_take_screenshot', { filename: 'named.png' });
    assert.ok(!named.isError, text(named));
    assert.deepEqual(fs.readdirSync(fresh), ['named.png'], 'only the named file is in the cwd');
  } finally {
    page.close();
    await s.close();
  }
});

test('clearance rebind note (O4): constant server text naming only the wall- clearance, never the URL', async () => {
  const { clearanceReboundNote } = await import('../dist/index.js');
  const text = clearanceReboundNote('wall-babel.example.org');
  assert.equal(
    text,
    '[e2e-proof-mcp] browser_* was rebound to the saved bot-wall clearance "wall-babel.example.org" for this host before this call; ' +
      'pages open before it were closed. session_attach({name:null}) returns it to the anonymous profile.',
  );
});
