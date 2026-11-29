#!/usr/bin/env node
// T1 — launchBrowser hands upstream the browser_* context untouched: no route and
// no CDP session on it, so localhost debugging stays open and routing never turns
// the HTTP cache off.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright';

import { launchBrowser } from '../dist/upstream.js';

// Nothing here may leak the profile root.
const saved = {
  PWMCP_PROFILES_DIR_FOR_TEST: process.env.PWMCP_PROFILES_DIR_FOR_TEST,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
};
const fixtures = [];
const realPersistent = chromium.launchPersistentContext;
after(() => {
  chromium.launchPersistentContext = realPersistent;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
});


function fixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-egr-'));
  fixtures.push(dir);
  return dir;
}

function stubLaunch(ctxFactory) {
  const cache = fixtureDir();
  process.env.PWMCP_PROFILES_DIR_FOR_TEST = cache;
  process.env.XDG_CACHE_HOME = cache;
  chromium.launchPersistentContext = async () => ctxFactory();
}

function launchRecorder({ cdpFails = false } = {}) {
  const calls = [];
  const cdp = { on: () => {}, send: async (method) => void calls.push(method) };
  const browser = {
    closed: 0,
    close: async () => void browser.closed++,
    newBrowserCDPSession: async () => {
      if (cdpFails) throw new Error('CDP refused');
      calls.push('newBrowserCDPSession');
      return cdp;
    },
  };
  const ctx = {
    calls,
    closed: 0,
    route: async () => void calls.push('route'),
    routeWebSocket: async () => void calls.push('routeWebSocket'),
    browser: () => browser,
    close: async () => void ctx.closed++,
  };
  return ctx;
}

test('launchBrowser: installs nothing on the context (localhost debugging stays open)', async () => {
  const ctx = launchRecorder();
  stubLaunch(() => ctx);
  await launchBrowser();
  assert.deepEqual(ctx.calls, []);
});
