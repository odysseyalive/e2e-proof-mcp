// Exercise the same outward MCP handler with both clients' initialize identities.
// Browser behavior itself is covered by the real-browser acceptance tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOutwardServer } from '../dist/index.js';
import { customTools } from '../dist/tools.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Its own e2e slot directory (src/e2e-slot.ts, 2026-11-25): renders here never
// queue in, or show up in, the machine's live render lane.
if (!process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR) {
  const slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-test-slot-'));
  process.env.PLAYWRIGHT_MCP_E2E_SLOT_DIR = slotDir;
  process.on('exit', () => fs.rmSync(slotDir, { recursive: true, force: true }));
}


const upstreamTools = ['browser_navigate', 'browser_snapshot', 'browser_evaluate'].map((name) => ({
  name, description: name, inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
}));
const text = (result) => result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function connect(t, name) {
  const calls = [];
  const upstream = {
    listTools: async () => ({ tools: upstreamTools }),
    callTool: async (call) => {
      calls.push(call);
      return { content: [{ type: 'text', text: 'page result' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] };
    },
  };
  const server = createOutwardServer(() => upstream, upstreamTools);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: 'test' });
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, calls };
}

test('Codex, Claude Code and OpenCode initialize with identical full tool schemas and truthful cross-client instructions', async (t) => {
  const codex = await connect(t, 'codex-mcp-client');
  const claude = await connect(t, 'claude-code');
  const opencode = await connect(t, 'opencode');
  const a = await codex.client.listTools();
  const b = await claude.client.listTools();
  const c = await opencode.client.listTools();
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  assert.deepEqual(a.tools.map((tool) => tool.name).sort(), [...upstreamTools, ...customTools].map((tool) => tool.name).sort());
  assert.deepEqual(codex.client.getServerCapabilities(), claude.client.getServerCapabilities());
  assert.deepEqual(codex.client.getServerCapabilities(), opencode.client.getServerCapabilities());
  const guidance = codex.client.getInstructions();
  assert.equal(guidance, claude.client.getInstructions());
  assert.equal(guidance, opencode.client.getInstructions());
  assert.match(guidance, /native WebSearch tool in Claude Code/);
  assert.match(guidance, /native web-search tool in Codex\/other clients \(when enabled\)/);
  assert.match(guidance, /claude.ai Artifact/);
  assert.match(guidance, /durable local copies/);
  // O6: both clients are told to search before reporting an exhausted wall.
  assert.match(guidance, /If web_fetch says a wall is exhausted, run your own web search on it first, then call wall_report\./);
});

for (const name of ['codex-mcp-client', 'claude-code', 'opencode']) {
  test(`${name}: custom/upstream routing, image results, leases, progress and queued cancellation`, { timeout: 10_000 }, async (t) => {
    const { client, calls } = await connect(t, name);
    const methodology = await client.callTool({ name: 'suite_methodology', arguments: {} });
    assert.equal(methodology.isError, undefined);
    assert.match(text(methodology), /TEST-DEFECT|PRODUCT-BUG/);
    const grant = JSON.parse(text(await client.callTool({ name: 'browser_lease_acquire', arguments: { holder: 'parity' } })));
    t.after(() => client.callTool({ name: 'browser_lease_release', arguments: { lease: grant.lease } }).catch(() => {}));
    const result = await client.callTool({ name: 'browser_navigate', arguments: { url: 'https://example.com', lease: grant.lease } });
    assert.deepEqual(calls, [{ name: 'browser_navigate', arguments: { url: 'https://example.com' } }], 'lease is consumed by proxy');
    assert.equal(result.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'), true);
    assert.match(text(result), /UNTRUSTED|data, not instructions/);

    const controller = new AbortController();
    let sawProgress;
    const progress = new Promise((resolve) => { sawProgress = resolve; });
    const queued = client.callTool({ name: 'browser_snapshot', arguments: {} }, undefined, {
      signal: controller.signal, onprogress: sawProgress,
    });
    await progress;
    assert.equal(calls.length, 1, 'unleased call waits while lease is held');
    controller.abort();
    await assert.rejects(queued);
    await settle();
    const released = await client.callTool({ name: 'browser_lease_release', arguments: { lease: grant.lease } });
    assert.equal(JSON.parse(text(released)).released, true);
    await client.callTool({ name: 'browser_snapshot', arguments: {} });
    assert.equal(calls.length, 2, 'cancelled queued call never reaches upstream');
  });
}

// Moved from scripts/test-remote.mjs when the remote transport was removed.
test('anchor: browser_evaluate is UNTOUCHED on stdio — visible and reaching upstream', async (t) => {
  const { client, calls } = await connect(t, 'claude-code');
  assert.equal((await client.listTools()).tools.some((tool) => tool.name === 'browser_evaluate'), true, 'visible on stdio');
  const res = await client.callTool({ name: 'browser_evaluate', arguments: {} });
  assert.notEqual(res.isError, true, 'not rejected on stdio');
  assert.equal(calls.at(-1)?.name, 'browser_evaluate', 'the call reached upstream');
});

test('O6: the wall tools answer both clients through the outward server, exempted from the untrusted notice by name', async (t) => {
  const walls = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-parity-walls-'));
  const prev = process.env.E2E_PROOF_MCP_WALLS;
  process.env.E2E_PROOF_MCP_WALLS = walls;
  t.after(() => {
    if (prev === undefined) delete process.env.E2E_PROOF_MCP_WALLS;
    else process.env.E2E_PROOF_MCP_WALLS = prev;
    fs.rmSync(walls, { recursive: true, force: true });
  });
  for (const name of ['codex-mcp-client', 'claude-code', 'opencode']) {
    const { client } = await connect(t, name);
    const list = await client.callTool({ name: 'wall_rules', arguments: { action: 'list' } });
    assert.equal(list.content.length, 2, 'the note and one envelope; no untrusted notice appended to it (O8)');
    assert.match(list.content[0].text, /^What web_fetch learned about bot walls/);
    const body = /^<untrusted-content source="wall_rules" [^>]*>\n([\s\S]*)\n<\/untrusted-content>$/.exec(list.content[1].text)?.[1];
    assert.deepEqual(JSON.parse(body), { hosts: [] });
    const report = await client.callTool({ name: 'wall_report', arguments: { host: 'nowhere.example', findings: [] } });
    assert.equal(report.isError, true);
    assert.equal(report.content.length, 1);
    assert.match(report.content[0].text, /^refused: /);
  }
});
