/**
 * A private virtual display for the `headed-virtual` wall rung (O5, DESIGN §6.1):
 * an Xvfb this server starts on a display number Xvfb picks itself (-displayfd),
 * listening on no TCP port and guarded by a fresh MIT-MAGIC-COOKIE in an owner-only
 * file, so no other local user can draw on it or read it. Linux only, and only when
 * an `Xvfb` binary is on PATH (detected, never assumed).
 *
 * NEVER the user's own display (Q3, user-decided 2026-12-03): the browser on it gets
 * the parent's environment with DISPLAY, WAYLAND_DISPLAY and XAUTHORITY removed and
 * only this display's put back (virtualDisplayEnv). Xvfb is tracked in
 * src/lifetime.ts as kind `xvfb`, so shutdown kills it and another server's reaper
 * does once this server is gone. `-noreset`, never `-terminate`: Chrome's first X
 * connection closes before its next opens, and `-terminate` ended the server there
 * (measured 2026-12-03: "launched a headed browser without having a XServer").
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { killTree, trackBrowser } from './lifetime.js';

export interface VirtualDisplay {
  /** `:<n>`, the private display. */
  display: string;
  /** The environment the browser on it is launched with (virtualDisplayEnv). */
  env: NodeJS.ProcessEnv;
  /** Kill Xvfb and remove its cookie file. Never throws. */
  close(): Promise<void>;
}

/** Test seams: the platform, the PATH searched, and the spawn (so a test sees the env passed). */
export interface XvfbSeams {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  spawn?: (bin: string, args: string[], opts: SpawnOptions) => ChildProcess;
}
let seams: XvfbSeams = {};
export function setXvfbSeams(s: XvfbSeams): void {
  seams = s;
}

/** How long Xvfb has to say its display number before the rung gives up. */
const XVFB_READY_MS = 10_000;

/** The `Xvfb` executable on PATH (absolute PATH entries only), on Linux; undefined anywhere else. */
export function findXvfb(): string | undefined {
  if ((seams.platform ?? process.platform) !== 'linux') return undefined;
  for (const dir of (seams.pathEnv ?? process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, 'Xvfb');
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** `base` without any display handle of the user's, plus the private display and its cookie file. */
export function virtualDisplayEnv(base: NodeJS.ProcessEnv, display: string, xauthority: string): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.XAUTHORITY;
  return { ...env, DISPLAY: display, XAUTHORITY: xauthority };
}

/** One Xauthority record (FamilyWild, any address) for display `number`, holding an MIT-MAGIC-COOKIE-1. */
export function xauthRecord(number: string, cookie: Buffer): Buffer {
  const field = (b: Buffer) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    return Buffer.concat([len, b]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(0xffff);
  return Buffer.concat([family, field(Buffer.alloc(0)), field(Buffer.from(number)), field(Buffer.from('MIT-MAGIC-COOKIE-1')), field(cookie)]);
}

/** Start a private Xvfb and wait until it accepts connections. Throws when there is none or it will not start. */
export async function startVirtualDisplay(): Promise<VirtualDisplay> {
  const bin = findXvfb();
  if (!bin) throw new Error('headed-virtual: no Xvfb on PATH');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-xvfb-'));
  fs.chmodSync(dir, 0o700);
  const auth = path.join(dir, 'Xauthority');
  const cookie = crypto.randomBytes(16);
  // The server reads the cookie at start (the number does not matter to it); the
  // record is rewritten with the real number for the client once Xvfb says it.
  fs.writeFileSync(auth, xauthRecord('0', cookie), { mode: 0o600, flag: 'wx' });
  const args = ['-displayfd', '3', '-nolisten', 'tcp', '-auth', auth, '-noreset', '-screen', '0', '1920x1080x24'];
  // Xvfb itself never needs the user's display either.
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  delete env.XAUTHORITY;
  const child = (seams.spawn ?? spawn)(bin, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], detached: true, env });
  child.on('error', () => {});
  const pid = child.pid;
  const kill = async () => {
    if (pid && child.exitCode === null && child.signalCode === null) await killTree(pid).catch(() => {});
  };
  const handle = trackBrowser({ kind: 'xvfb', pid, close: async () => { await kill(); handle.done(); } });
  const close = async () => {
    await kill();
    handle.done();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const number = await new Promise<string>((resolve, reject) => {
      let got = '';
      const fd3 = child.stdio[3] as NodeJS.ReadableStream | null;
      const timer = setTimeout(() => reject(new Error('headed-virtual: Xvfb did not start in time')), XVFB_READY_MS);
      timer.unref();
      const fail = () => {
        clearTimeout(timer);
        reject(new Error('headed-virtual: Xvfb exited before it was ready'));
      };
      child.once('exit', fail);
      child.once('error', fail);
      fd3?.on('data', (b: Buffer) => {
        got += String(b);
        if (!got.includes('\n')) return;
        clearTimeout(timer);
        child.off('exit', fail);
        const n = got.trim();
        // Xvfb's own output: only a plain display number is ever used.
        if (/^\d{1,5}$/.test(n)) resolve(n);
        else reject(new Error('headed-virtual: Xvfb gave no display number'));
      });
    });
    const tmp = `${auth}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, xauthRecord(number, cookie), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, auth);
    const display = `:${number}`;
    return { display, env: virtualDisplayEnv(process.env, display, auth), close };
  } catch (err) {
    await close();
    throw err;
  }
}
