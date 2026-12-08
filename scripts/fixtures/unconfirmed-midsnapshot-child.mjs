// A child for scripts/test-browser-lifecycle.mjs (O12 L-R1): an entry marked unconfirmed while the
// tick's pid discovery is waiting on its snapshot must not be given a pid by that same tick.
// Prints one JSON line. Run with argv[2] = 'standin' it is instead a stand-in Chrome root: a
// direct child whose argv carries --user-data-dir (argv[3]) and no --type, which discovery matches.
//
// On Linux the snapshot is read before the await, so the mark is queued as a microtask from inside
// that read: it runs after the `missing` list is built and before the loop that discovers. The
// mark's own /proc lookup (Linux only) is made to fail, as it never runs off Linux, where the
// snapshot is an async `ps` that a mark can land in for real.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

if (process.argv[2] === 'standin') {
  setTimeout(() => {}, 60_000); // exits on its own if the parent never kills it
} else {
  const realReaddir = fs.readdirSync;
  let procOff = true;
  let armed = false;
  let mark;
  fs.readdirSync = function (p, ...rest) {
    if (p === '/proc') {
      if (procOff) throw Object.assign(new Error('EIO: /proc unreadable (test)'), { code: 'EIO' });
      if (armed && /\bdiscoverMissing\b/.test(new Error().stack)) {
        armed = false;
        queueMicrotask(mark);
      }
    }
    return realReaddir.call(this, p, ...rest);
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(cond, ms) {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await sleep(50);
    return cond();
  }
  const standins = [];
  const standin = (dir) => {
    const c = spawn(process.execPath, [new URL(import.meta.url).pathname, 'standin', `--user-data-dir=${dir}`], { stdio: 'ignore' });
    standins.push(c);
    return c;
  };
  const cmdlineHas = (pid, arg) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(arg);
    } catch {
      return false;
    }
  };

  const out = {};
  try {
    const l = await import('../../dist/lifetime.js');
    const root = process.env.XDG_CACHE_HOME;
    const dir1 = path.join(root, 'profile-marked');
    const dir2 = path.join(root, 'profile-control');
    // Tracked while the table is unreadable: neither learns its pid at launch.
    const h1 = l.trackBrowser({ kind: 'web_fetch', userDataDir: dir1, close: async () => {} });
    const h2 = l.trackBrowser({ kind: 'web_fetch', userDataDir: dir2, close: async () => {} });
    const pidOf = (h) => l.trackedBrowsers().find((e) => e.id === h.id)?.pid ?? null;
    out.noPidsAtTrack = pidOf(h1) === null && pidOf(h2) === null;
    const s1 = standin(dir1);
    const s2 = standin(dir2);
    out.standinsUp = await until(() => cmdlineHas(s1.pid, `--user-data-dir=${dir1}`) && cmdlineHas(s2.pid, `--user-data-dir=${dir2}`), 10_000);
    out.fired = false;
    mark = () => {
      procOff = true; // its own lookup finds nothing, as off Linux
      h1.unconfirmed();
      procOff = false;
      out.fired = true;
    };
    armed = true;
    procOff = false;
    // The tick runs pid discovery every 250 ms; the idle time is then long, so no sweep closes anything.
    process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS = '1000';
    l.startLifetime({ reap: false });
    process.env.E2E_PROOF_MCP_BROWSER_IDLE_MS = '600000';
    await until(() => out.fired, 10_000);
    await sleep(750); // a few more ticks
    out.s1Pid = s1.pid;
    out.s2Pid = s2.pid;
    out.e1Pid = pidOf(h1);
    out.e2Pid = pidOf(h2);
  } finally {
    for (const c of standins) c.kill('SIGKILL');
  }
  console.log(JSON.stringify(out));
  process.exit(0);
}
