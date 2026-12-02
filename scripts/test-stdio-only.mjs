#!/usr/bin/env node
// The server is stdio-only (DEF-2026-12-01-amendments-unenforced items 3 and 10).
//
// e6191d5 removed the remote HTTP connector (DEC-remove-remote-http-connector-stdio-only):
// src/remote.ts built a StreamableHTTPServerTransport behind express and listened on a
// configured port, and SurfaceTrust carried 'local' and 'cloud' beside 'stdio'. Until
// this file, only a reviewer's grep held that line. This goes red if either comes back.
//
// What it holds, over every file in src/:
//   - SurfaceTrust is declared once, as exactly 'stdio', and no trust literal names another tier.
//   - The MCP SDK is imported only for the stdio server, the in-process client and its
//     in-memory link, and the shared types. No other server transport can be reached.
//   - The transports constructed are StdioServerTransport (once, in index.ts: the outward
//     surface) and InMemoryTransport (upstream.ts: the in-process @playwright/mcp link).
//   - The outward server is built at one site, and that site is connected over stdio.
//   - Every listening socket is an ephemeral loopback one, listen(0, '127.0.0.1'). The server
//     does open those (the movie page server, the login-done callback, the session login
//     probe), so "no listening socket" would be false; a fixed port or another host is not.
//   - No HTTP server framework is a dependency.
//
// Static: it reads files and runs nothing. Comment lines are dropped first, so prose that
// names a transport (index.ts's header names InMemoryTransport) is not mistaken for code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(REPO, 'src');

/** Every .ts file under src/, repo-relative with forward slashes. */
function sourceFiles(dir = SRC) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith('.ts') ? [path.relative(REPO, p).split(path.sep).join('/')] : [];
  });
}

/** The file's code with comment lines blanked and trailing `// ...` comments cut. Line numbers are kept. */
export function codeOf(text) {
  let inBlock = false;
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (inBlock) {
        if (t.includes('*/')) inBlock = false;
        return '';
      }
      if (t.startsWith('/*')) {
        if (!t.includes('*/')) inBlock = true;
        return '';
      }
      if (t.startsWith('//') || t.startsWith('*')) return '';
      // A trailing comment follows whitespace; a URL's "//" follows a colon, so it stays.
      return line.replace(/\s\/\/.*$/, '');
    })
    .join('\n');
}

const FILES = Object.fromEntries(sourceFiles().map((f) => [f, codeOf(fs.readFileSync(path.join(REPO, f), 'utf8'))]));

/** Each match of `re` (global) in every source file, as { file, line, m }. */
function sites(re) {
  const out = [];
  for (const [file, code] of Object.entries(FILES)) {
    for (const m of code.matchAll(re)) out.push({ file, line: code.slice(0, m.index).split('\n').length, m });
  }
  return out;
}
const where = (s) => `${s.file}:${s.line}`;

const SDK_ALLOWED = new Set([
  '@modelcontextprotocol/sdk/server/index.js', // Server
  '@modelcontextprotocol/sdk/server/stdio.js', // StdioServerTransport, the one outward transport
  '@modelcontextprotocol/sdk/client/index.js', // Client, the proxy's side of the upstream link
  '@modelcontextprotocol/sdk/inMemory.js', // InMemoryTransport, the in-process upstream link
  '@modelcontextprotocol/sdk/types.js',
]);
const ALLOWED_TRANSPORTS = ['src/index.ts StdioServerTransport', 'src/upstream.ts InMemoryTransport'];
const HTTP_FRAMEWORKS = ['express', 'fastify', 'hono', '@hono/node-server', 'koa', '@koa/router', 'restify', 'ws'];

test('the scan reads code, not comments, and sees the whole tree', () => {
  assert.equal(codeOf('/**\n * new SSEServerTransport(x)\n */\nconst a = 1; // new X()'), '\n\n\nconst a = 1;');
  assert.equal(codeOf("fetch('http://127.0.0.1:1/x');"), "fetch('http://127.0.0.1:1/x');");
  for (const f of ['src/index.ts', 'src/upstream.ts', 'src/movie.ts', 'src/login-done.ts', 'src/tools/session.ts'])
    assert.ok(f in FILES, `${f} is scanned`);
});

test('SurfaceTrust is declared once, as exactly the stdio tier', () => {
  const decls = sites(/\btype\s+SurfaceTrust\s*=\s*([^;]*);/g);
  assert.equal(decls.length, 1, `one SurfaceTrust declaration (found ${decls.map(where).join(', ') || 'none'})`);
  assert.equal(decls[0].file, 'src/index.ts', 'declared in the entry point');
  const members = decls[0].m[1].split('|').map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(members, ["'stdio'"], `SurfaceTrust is 'stdio' only, not ${decls[0].m[1].trim()}`);
  const tiers = sites(/\btrust\s*:\s*['"]([\w-]+)['"]/g);
  assert.ok(tiers.length >= 1, 'the stdio trust literal is seen (not vacuous)');
  assert.deepEqual(tiers.filter((s) => s.m[1] !== 'stdio').map((s) => `${where(s)} trust: '${s.m[1]}'`), [], 'no other trust tier is assigned');
});

test('the MCP SDK is imported only for stdio, the in-process link and types', () => {
  const imports = [
    ...sites(/\bfrom\s*['"](@modelcontextprotocol\/sdk[^'"]*)['"]/g),
    ...sites(/\bimport\s*\(\s*['"](@modelcontextprotocol\/sdk[^'"]*)['"]/g),
    ...sites(/\brequire\s*\(\s*['"](@modelcontextprotocol\/sdk[^'"]*)['"]/g),
  ];
  assert.ok(imports.some((s) => s.m[1].endsWith('/server/stdio.js')), 'the stdio transport import is seen (not vacuous)');
  assert.deepEqual(imports.filter((s) => !SDK_ALLOWED.has(s.m[1])).map((s) => `${where(s)} ${s.m[1]}`), [], 'no other SDK module');
  const frameworks = sites(new RegExp(`\\b(?:from|import\\s*\\(|require\\s*\\()\\s*['"](${HTTP_FRAMEWORKS.map((n) => n.replace(/[/@]/g, '\\$&')).join('|')})['"]`, 'g'));
  assert.deepEqual(frameworks.map((s) => `${where(s)} ${s.m[1]}`), [], 'no HTTP server framework is imported');
});

test('the only transports built are the stdio surface and the in-memory upstream link', () => {
  const built = sites(/\bnew\s+(\w*Transport)\b|\b(\w*Transport)\.createLinkedPair\b/g);
  const names = built.map((s) => `${s.file} ${s.m[1] ?? s.m[2]}`);
  assert.deepEqual([...new Set(names)].sort(), ALLOWED_TRANSPORTS, `transports built: ${built.map((s) => `${where(s)} ${s.m[1] ?? s.m[2]}`).join(', ')}`);
  assert.equal(names.filter((n) => n === 'src/index.ts StdioServerTransport').length, 1, 'the stdio transport is built once');
});

test('the outward server is built at one site, and that site is connected over stdio', () => {
  const calls = sites(/(?<!function\s)\bcreateOutwardServer\s*\(/g);
  assert.deepEqual(calls.map((s) => s.file), ['src/index.ts'], `createOutwardServer called at ${calls.map(where).join(', ')}`);
  const connects = sites(/\.connect\(\s*([^)]*\)?)\s*\)/g).filter((s) => s.file === 'src/index.ts');
  assert.deepEqual(connects.map((s) => s.m[1].trim()), ['new StdioServerTransport()'], `index.ts connects: ${connects.map((s) => `${where(s)} ${s.m[1]}`).join(', ')}`);
});

test('every listening socket is ephemeral and loopback-only', () => {
  const listens = sites(/\.listen\(\s*([^,)]*)(?:,\s*([^,)]*))?/g);
  // Not vacuous: the three known loopback servers are seen.
  for (const f of ['src/movie.ts', 'src/login-done.ts', 'src/tools/session.ts'])
    assert.ok(listens.some((s) => s.file === f), `${f}'s loopback listener is seen`);
  const open = listens.filter((s) => s.m[1].trim() !== '0' || (s.m[2] ?? '').trim() !== "'127.0.0.1'");
  assert.deepEqual(open.map((s) => `${where(s)} listen(${s.m[1]}, ${s.m[2] ?? ''})`), [], "every listen() is listen(0, '127.0.0.1')");
});

test('no HTTP server framework is a dependency', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
  assert.ok(deps.includes('@modelcontextprotocol/sdk'), 'the dependency list is read (not vacuous)');
  assert.deepEqual(deps.filter((d) => HTTP_FRAMEWORKS.includes(d)), []);
});
