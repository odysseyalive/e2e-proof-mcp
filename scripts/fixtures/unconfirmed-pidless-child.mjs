// A child for scripts/test-browser-lifecycle.mjs (O12 L1): a web_fetch entry marked unconfirmed
// while it has NO pid. Run with argv[2] = 'steal' or 'shutdown'; prints one JSON line.
//
// The process table is made unreadable (/proc only) while the first context launches and closes,
// so its entry never learns its pid and its close cannot be confirmed. Its own readers below use
// the real readdirSync, so they see the table throughout.
import fs from 'node:fs';
import path from 'node:path';

const mode = process.argv[2];
const realReaddir = fs.readdirSync;
const procTable = (on) => {
  fs.readdirSync = on
    ? realReaddir
    : function (p, ...rest) {
        if (p === '/proc') throw Object.assign(new Error('EIO: /proc unreadable (test)'), { code: 'EIO' });
        return realReaddir.call(this, p, ...rest);
      };
};
/** Every live (non-zombie) process running Chrome on `dir`, from the real /proc. */
const chromeOn = (dir) =>
  realReaddir('/proc')
    .filter((n) => /^\d+$/.test(n))
    .filter((n) => {
      try {
        const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
        if (stat[stat.lastIndexOf(')') + 2] === 'Z') return false;
        return fs.readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').includes(`--user-data-dir=${dir}`);
      } catch {
        return false;
      }
    })
    .map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(50);
  return cond();
}

const b = await import('../../dist/browser.js');
const l = await import('../../dist/lifetime.js');
// The tick runs pid discovery every 250 ms; the idle time is then long, so no sweep of its own closes anything.
process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS = '1000';
l.startLifetime({ reap: false });
process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS = '600000';

const dir = path.join(process.env.XDG_CACHE_HOME, 'e2e-proof-mcp', 'profile');
const out = { mode };
procTable(false);
const ctx1 = await b.getStealthContext();
const e1 = l.trackedBrowsers().find((e) => e.kind === 'web_fetch');
out.e1HadNoPid = e1?.pid === undefined;
const chrome1 = chromeOn(dir);
out.chrome1Up = chrome1.length > 0;
ctx1.close = () => new Promise(() => {});
await l.sweepIdle(Date.now() + 10 * 600_000); // its idle close: unconfirmed, no pid
out.e1Kept = l.trackedBrowsers().some((e) => e.id === e1.id);

if (mode === 'shutdown') {
  procTable(true);
  await sleep(1000); // ticks run with a readable table
  await l.closeAllBrowsers();
  out.chrome1GoneAfterShutdown = await until(() => chromeOn(dir).length === 0, 10_000);
} else {
  // Its Chrome dies and Playwright never reports the context closed (src/browser.ts launch()).
  ctx1.removeAllListeners('close');
  for (const pid of chrome1) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  // Gone from /proc altogether (reaped, not a zombie): its SingletonLock then reads as stale.
  out.chrome1Gone = await until(() => chrome1.every((pid) => !fs.existsSync(`/proc/${pid}`)), 10_000);
  // The next launch takes the same profile: its lock is stale now.
  const ctx2 = await b.getStealthContext();
  let ctx2Closed = false;
  ctx2.once('close', () => (ctx2Closed = true));
  const chrome2 = chromeOn(dir);
  out.ctx2SameProfile = chrome2.length > 0;
  out.e2Dir = l.trackedBrowsers().find((e) => e.kind === 'web_fetch' && e.id !== e1.id)?.userDataDir;
  out.lockAfterKill = (() => { try { return fs.readlinkSync(path.join(dir, 'SingletonLock')); } catch (e) { return e.code; } })();
  const e2 = l.trackedBrowsers().find((e) => e.kind === 'web_fetch' && e.id !== e1.id);
  procTable(true);
  await sleep(1500); // several ticks of pid discovery, with a readable table
  const now = l.trackedBrowsers();
  out.e1Pid = now.find((e) => e.id === e1.id)?.pid ?? null;
  out.e2Pid = now.find((e) => e.id === e2.id)?.pid ?? null;
  out.e1TookCurrentChrome = out.e1Pid !== null && chrome2.includes(out.e1Pid);
  // A sweep at which only the retained entry is due.
  await l.sweepIdle(Date.parse(e2.lastUsedAt) + 600_000 - 1);
  await sleep(500);
  out.ctx2Closed = ctx2Closed;
  out.chrome2Alive = chromeOn(dir).length > 0;
}
console.log(JSON.stringify(out));
process.exit(0); // the exit hook kills any Chrome left
