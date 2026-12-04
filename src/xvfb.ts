/**
 * A private virtual display for the `headed-virtual` wall rung (O5, DESIGN §6.1):
 * an Xvfb this server starts on a display number IT chooses, from a high range, that
 * no X server owns or may own (pickDisplay), listening on no TCP port and guarded by
 * a fresh MIT-MAGIC-COOKIE in an owner-only file. Linux only, and only when an `Xvfb`
 * binary is on PATH (detected, never assumed).
 *
 * NEVER an auto-picked number (security O5 review, F1, 2026-12-03): `-displayfd` with
 * no number let Xvfb take display 0 on a host whose XWayland listens on path sockets
 * only. It unlinked the user's /tmp/.X11-unix/X0, shadowed :0 through the abstract
 * socket, and removed the path on close, so new X11 apps on the user's desktop could
 * not open :0. A number whose lock file, socket path or abstract socket exists is
 * never used, and Xvfb gets the number explicitly, so its own lock check applies too.
 *
 * NEVER the user's own display or session (Q3, user-decided 2026-12-03): the browser
 * gets the parent's environment with DISPLAY, WAYLAND_DISPLAY, XAUTHORITY and
 * DBUS_SESSION_BUS_ADDRESS removed, and only this display, its cookie and a private
 * XDG_RUNTIME_DIR put back (virtualDisplayEnv). Xvfb is tracked in src/lifetime.ts
 * as kind `xvfb`, so shutdown kills it and another server's reaper does once this
 * server is gone. `-noreset`, never `-terminate`: Chrome's first X connection closes
 * before its next opens, and `-terminate` ended the server there (measured).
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
  /** Kill Xvfb and remove what it and this module made. Never throws. */
  close(): Promise<void>;
}

/** Test seams: the platform, the PATH searched, the spawn, the X dirs, the abstract-socket check and the number source. */
export interface XvfbSeams {
  platform?: NodeJS.Platform;
  pathEnv?: string;
  spawn?: (bin: string, args: string[], opts: SpawnOptions) => ChildProcess;
  /** Where X servers keep their sockets (default /tmp/.X11-unix) and lock files (default /tmp). */
  socketDir?: string;
  lockDir?: string;
  /** Whether an abstract X socket for display n is bound (default: /proc/net/unix). */
  abstractLive?: (n: number) => boolean;
  /** A number in [0, 1) (default crypto). */
  random?: () => number;
}
let seams: XvfbSeams = {};
export function setXvfbSeams(s: XvfbSeams): void {
  seams = s;
}

/** How long Xvfb has to say it is ready before the rung gives up on that number. */
const XVFB_READY_MS = 10_000;
/** Display numbers this module may use: far above what a desktop, XWayland, VNC or xvfb-run take. */
export const DISPLAY_MIN = 100;
export const DISPLAY_MAX = 899;
/** Numbers tried before the rung gives up. */
const DISPLAY_TRIES = 5;

const socketDir = () => seams.socketDir ?? '/tmp/.X11-unix';
const lockDir = () => seams.lockDir ?? '/tmp';
export const lockPath = (n: number) => path.join(lockDir(), `.X${n}-lock`);
export const socketPath = (n: number) => path.join(socketDir(), `X${n}`);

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

/** Whether /proc/net/unix lists a bound abstract socket `@/tmp/.X11-unix/X<n>`. Unreadable: assume it is (never take a number blind). */
function abstractSocketLive(n: number): boolean {
  try {
    const want = `@/tmp/.X11-unix/X${n}`;
    return fs.readFileSync('/proc/net/unix', 'utf8').split('\n').some((l) => l.trimEnd().endsWith(` ${want}`));
  } catch {
    return true;
  }
}

/** Whether display n is free: no lock file, no socket path (live or stale), no abstract socket. */
export function displayFree(n: number): boolean {
  for (const p of [lockPath(n), socketPath(n)]) {
    try {
      fs.lstatSync(p);
      return false; // there, whatever it is: someone's
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return !(seams.abstractLive ?? abstractSocketLive)(n);
}

/** A free display number in [DISPLAY_MIN, DISPLAY_MAX], at random; undefined when none of a bounded scan is free. */
export function pickDisplay(skip: ReadonlySet<number> = new Set()): number | undefined {
  const span = DISPLAY_MAX - DISPLAY_MIN + 1;
  const rand = seams.random ?? (() => crypto.randomInt(0, 2 ** 32) / 2 ** 32);
  const start = Math.floor(rand() * span);
  for (let i = 0; i < span; i++) {
    const n = DISPLAY_MIN + ((start + i) % span);
    if (!skip.has(n) && displayFree(n)) return n;
  }
  return undefined;
}

/** Every handle to the user's display and session removed from `base`. */
function stripUserSession(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) delete env[k];
  return env;
}

/** `base` without the user's display or session bus, plus the private display, its cookie file and a private runtime dir. */
export function virtualDisplayEnv(base: NodeJS.ProcessEnv, display: string, xauthority: string, runtimeDir: string): NodeJS.ProcessEnv {
  return { ...stripUserSession(base), DISPLAY: display, XAUTHORITY: xauthority, XDG_RUNTIME_DIR: runtimeDir };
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

/** The text of an X server lock file, as Xvfb writes one: the pid in ten columns and a newline. */
export const xLockText = (pid: number) => `${String(pid).padStart(10)}\n`;

/**
 * Claim display n with this module's OWN lock file, created exclusively (O_EXCL),
 * before Xvfb starts. Xvfb with -displayfd writes no lock and starts over a live
 * one (measured, security O5 re-review F5), so this lock is the only thing between
 * the free check and Xvfb's bind: a second server of ours, xvfb-run or any X server
 * that honours locks sees it and takes another number. The fd, or undefined when the
 * number was taken since it was checked.
 */
function claimDisplay(n: number): number | undefined {
  try {
    const fd = fs.openSync(lockPath(n), 'wx', 0o444);
    fs.fchmodSync(fd, 0o444); // read-only for all, as Xvfb's own lock is, whatever the umask
    fs.writeSync(fd, xLockText(process.pid));
    return fd;
  } catch {
    return undefined;
  }
}

/** Start a private Xvfb on a free high display number and wait until it accepts connections. Throws when it cannot. */
export async function startVirtualDisplay(): Promise<VirtualDisplay> {
  const bin = findXvfb();
  if (!bin) throw new Error('headed-virtual: no Xvfb on PATH');
  const tried = new Set<number>();
  for (let i = 0; i < DISPLAY_TRIES; i++) {
    const n = pickDisplay(tried);
    if (n === undefined) break;
    tried.add(n);
    const vd = await startOn(bin, n).catch(() => undefined);
    if (vd) return vd;
  }
  throw new Error('headed-virtual: no private display could be started');
}

async function startOn(bin: string, n: number): Promise<VirtualDisplay> {
  const lock = claimDisplay(n);
  if (lock === undefined) throw new Error('headed-virtual: the display number was taken');
  try {
    return await startClaimed(bin, n, lock);
  } finally {
    try {
      fs.closeSync(lock);
    } catch {
      /* closed already */
    }
    // Still naming this server: Xvfb never started on it. A lock naming Xvfb is close()'s.
    try {
      if (fs.readFileSync(lockPath(n), 'utf8') === xLockText(process.pid)) fs.rmSync(lockPath(n), { force: true });
    } catch {
      /* gone */
    }
  }
}

async function startClaimed(bin: string, n: number, lock: number): Promise<VirtualDisplay> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwmcp-xvfb-'));
  fs.chmodSync(dir, 0o700);
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { mode: 0o700 });
  const auth = path.join(dir, 'Xauthority');
  fs.writeFileSync(auth, xauthRecord(String(n), crypto.randomBytes(16)), { mode: 0o600, flag: 'wx' });
  // The number is explicit and claimed by our own lock (claimDisplay): with -displayfd
  // Xvfb writes no lock and does not refuse a held number itself (measured, F5).
  // -displayfd only signals readiness here: it echoes that same number.
  const args = [`:${n}`, '-displayfd', '3', '-nolisten', 'tcp', '-auth', auth, '-noreset', '-screen', '0', '1920x1080x24'];
  const child = (seams.spawn ?? spawn)(bin, args, {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    detached: true,
    env: { ...stripUserSession(process.env), XDG_RUNTIME_DIR: runtime },
  });
  child.on('error', () => {});
  const pid = child.pid;
  // The lock now names our Xvfb, as Xvfb's own would: it outlives this server only with it.
  if (pid) {
    fs.ftruncateSync(lock, 0);
    fs.writeSync(lock, xLockText(pid), 0);
  }
  const exited = new Promise<void>((r) => {
    if (child.exitCode !== null || child.signalCode !== null) r();
    else child.once('exit', () => r());
  });
  const kill = async () => {
    if (pid && child.exitCode === null && child.signalCode === null) await killTree(pid).catch(() => {});
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3_000).unref())]);
    // Xvfb removes its own lock and socket on a clean exit. After a hard kill, only a
    // lock that names OUR Xvfb, and the socket of that same number, are removed.
    try {
      if (pid && fs.readFileSync(lockPath(n), 'utf8').trim() === String(pid)) {
        fs.rmSync(socketPath(n), { force: true });
        fs.rmSync(lockPath(n), { force: true });
      }
    } catch {
      /* none left: Xvfb cleaned up */
    }
  };
  const handle = trackBrowser({ kind: 'xvfb', pid, close: async () => { await kill(); handle.done(); } });
  const close = async () => {
    await kill();
    handle.done();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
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
        // Xvfb's own output: only the number it was given is accepted.
        if (got.trim() === String(n)) resolve();
        else reject(new Error('headed-virtual: Xvfb is not on the display it was given'));
      });
    });
    const display = `:${n}`;
    return { display, env: virtualDisplayEnv(process.env, display, auth, runtime), close };
  } catch (err) {
    await close();
    throw err;
  }
}
