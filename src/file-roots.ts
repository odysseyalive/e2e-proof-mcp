/**
 * file-roots.ts — where browser_* may read and write files, and which file://
 * pages it may open.
 *
 * Why this module exists (i19, reported 2026-11-25 from a pythom-space session)
 * ---------------------------------------------------------------------------
 * @playwright/mcp has ONE switch for both questions, `allowUnrestrictedFileAccess`,
 * read at exactly two places in the pinned 0.0.75 bundle
 * (playwright-core/lib/coreBundle.js): `checkFile` (:58248), which refuses any
 * `filename`/`paths` argument outside its output dir and the cwd, and
 * `checkUrlAllowed` (:58485), which refuses every `file:` URL handed to
 * browser_navigate or browser_tabs. Off, it cost two things:
 *   - a local HTML file could not be previewed without starting
 *     `python3 -m http.server` first, every time;
 *   - a screenshot could not go to the Claude session scratchpad, so throwaway
 *     PNGs landed in the project and were cleaned out by hand.
 * On, it allows every path on the disk, including /etc/passwd. And upstream's
 * root test is a string prefix on path.resolve(), so a symlink inside the
 * project that points out of it passes even today.
 *
 * So upstream runs with the switch ON (src/upstream.ts), and the check moved
 * here, into the wrapper every surface calls through (src/index.ts). It is by
 * ARGUMENT NAME, not tool name, as outboundUrlArg is: a string `filename`, every
 * entry of `paths`, and any `url` that is a file: URL, on any upstream tool.
 * That covers what screenshot, snapshot, evaluate, console and network save,
 * what file upload and file drop read, and browser_run_code_unsafe's code file,
 * including tools upstream adds later under the same argument names. scripts/test-file-roots.mjs fails when an upstream tool grows a path-like
 * argument under a NEW name, because nothing here would check it.
 *
 * Every path is realpath'd before the test, roots included, so `..` and symlinks
 * are judged by where they land. A file that does not exist yet (a screenshot
 * target) is judged by its deepest existing ancestor; a dangling symlink is
 * refused outright, since writing through it lands wherever it points, and so is
 * a path under a dir that cannot be read (EACCES), since what is below it is unseen.
 *
 * What stays: between this check and upstream's own open there is a window in
 * which a path could be swapped for a symlink. This is a guardrail against a
 * model wandering out of its workspace, the same claim upstream makes for its
 * own check, not a sandbox against a hostile local user.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SurfaceTrust } from './index.js';
import type { TurnTrust } from './queue.js';
import { env } from './env.js';
import { sessionsDirs } from './secrets.js';
import { cacheBase, configBase, statePath, stateRoots } from './state-path.js';

/** Who and where, injectable so a test can stand in for another uid or tmp dir. */
export interface RootEnv {
  cwd: string;
  uid: number | undefined;
  tmpBases: string[];
  extra: string[];
}

export function currentRootEnv(): RootEnv {
  const extra = (env('FILE_ROOTS') ?? '')
    .split(path.delimiter)
    .filter((p) => path.isAbsolute(p));
  const tmpBases = [process.env.CLAUDE_CODE_TMPDIR, os.tmpdir(), '/tmp'].filter(
    (p): p is string => !!p && path.isAbsolute(p),
  );
  // cwd is read per call: it is upstream's workspace root (our proxy client
  // declares no MCP roots, so upstream falls back to process.cwd()), and tests chdir.
  return { cwd: process.cwd(), uid: process.getuid?.(), tmpBases: [...new Set(tmpBases)], extra };
}

/**
 * Where a path really lands: realpath of the deepest part that exists, plus the
 * rest. Null when it cannot be judged: a dangling symlink anywhere on the way,
 * or a part that cannot be read (EACCES and any other error but "not there").
 */
export function realLanding(p: string): string | null {
  let probe = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(probe), ...rest);
    } catch {
      // A dangling symlink exists (lstat succeeds) yet has no realpath.
      try {
        fs.lstatSync(probe);
        return null;
      } catch (e) {
        // Only "not there" steps up: ENOENT, and ENOTDIR (a file on the way, which
        // the step up realpaths). EACCES means a dir on the way could not be read,
        // so what lies below it, a symlink out included, was never seen.
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      }
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      rest.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * The 7-hex workspace hash @playwright/mcp names its profile with: sha256 of the
 * cwd (our proxy client declares no MCP roots, so upstream's workspace is always
 * the cwd Claude Code started this server in).
 */
export function workspaceHash(cwd: string = process.cwd()): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 7);
}

/**
 * Where browser_* saves what it writes without being given a filename: snapshots,
 * console and network logs, unnamed screenshots. Handed to upstream as its
 * `outputDir` (src/upstream.ts upstreamConfig), and a root here, so both read
 * this one function.
 *
 * Upstream's default is `<cwd>/.playwright-mcp`, which put a folder into every
 * project the server ran in, a read-only reference folder included (i3, reported
 * 2026-12-03). Now it is `<cache>/e2e-proof-mcp/output/<workspace hash>`: one
 * leaf per workspace, so it does not grow one dir per server run, and beside the
 * profiles rather than over them (never the sessions dir, a profile or the
 * browser registry, nor an ancestor of one). Upstream creates it on first write.
 *
 * A filename the model names is NOT put here: upstream resolves it against the
 * cwd (`workspaceFile` in coreBundle.js), as pathRefusal does.
 *
 * Override: E2E_PROOF_MCP_OUTPUT_DIR, else PLAYWRIGHT_MCP_OUTPUT_DIR (upstream's
 * own name, which it reads only on its CLI path, so a user who set it for
 * upstream keeps it), resolved against the cwd. The override is also a file root,
 * so one that would put a secret inside the roots is ignored (overrideRefusal),
 * and it is a root on the stdio surface only, as FILE_ROOTS is (allowedRoots).
 */
export function outputDir(cwd: string = process.cwd()): string {
  return outputDirOverride(cwd) ?? defaultOutputDir(cwd);
}

/** The default leaf: `<cache>/e2e-proof-mcp/output/<workspace hash>`. */
export function defaultOutputDir(cwd: string = process.cwd()): string {
  return statePath(cacheBase(), 'output', workspaceHash(cwd));
}

/**
 * The dirs an output-dir override may not be, nor be an ancestor of. `profiles`
 * hold cookie databases, so an override may not sit inside one either; `others`
 * (the sessions dirs and the state roots) may hold an override in a subfolder,
 * since that adds no file of theirs to the roots. Read per call, so every
 * override env the user set is honoured.
 */
function heldDirs(): { profiles: string[]; others: string[] } {
  let registry: string | undefined;
  try {
    registry = createRequire(import.meta.url)('playwright-core/lib/coreBundle').registry.registryDirectory;
  } catch {
    /* no playwright-core: no registry to protect */
  }
  const cache = cacheBase();
  const profiles = [
    ...['profile', 'login-profiles', 'read-profiles'].flatMap((d) => stateRoots(cache, d)),
    ...[env('LOGIN_PROFILES'), env('READ_PROFILES'), process.env.PWMCP_PROFILES_DIR_FOR_TEST, registry].filter(
      (d): d is string => !!d,
    ),
  ];
  const others = [...sessionsDirs(), ...stateRoots(cache), ...stateRoots(configBase())];
  return { profiles: profiles.map((d) => path.resolve(d)), others: others.map((d) => path.resolve(d)) };
}

/** Why an override cannot be used, or null. Judged on where it really lands, symlinks followed. */
export function overrideRefusal(dir: string): string | null {
  const real = realLanding(dir) ?? dir;
  const home = realLanding(os.homedir()) ?? os.homedir();
  if (real === path.parse(real).root) return 'it is the filesystem root';
  if (inside(real, home)) return 'it is, or holds, the home directory';
  const { profiles, others } = heldDirs();
  for (const held of profiles) {
    const h = realLanding(held) ?? held;
    if (inside(real, h)) return `it is, or holds, ${held}`;
    if (inside(h, real)) return `it is inside ${held}, which holds browser profiles`;
  }
  for (const held of others) {
    const h = realLanding(held) ?? held;
    if (inside(real, h)) return `it is, or holds, ${held}`;
  }
  return null;
}

const warnedOverrides = new Set<string>();

/** The override, resolved, or undefined when unset or refused (refusal said once on stderr). */
function outputDirOverride(cwd: string): string | undefined {
  const set = env('OUTPUT_DIR');
  if (!set) return undefined;
  const dir = path.resolve(cwd, set);
  const why = overrideRefusal(dir);
  if (!why) return dir;
  if (!warnedOverrides.has(dir)) {
    warnedOverrides.add(dir);
    process.stderr.write(`[e2e-proof-mcp] ignoring E2E_PROOF_MCP_OUTPUT_DIR / PLAYWRIGHT_MCP_OUTPUT_DIR=${dir}: ${why}; using ${defaultOutputDir(cwd)}\n`);
  }
  return undefined;
}

/**
 * The Claude Code scratchpad parent, `<tmp>/claude-<uid>`, if it is safe to
 * trust: a real directory (not a symlink), owned by this uid, writable by nobody
 * else. Claude Code makes it 0700. Anything else means another user could have
 * planted it, and then nothing under it is ours to write into.
 */
function claudeTmpRoots(env: RootEnv): string[] {
  if (env.uid === undefined) return [];
  const out: string[] = [];
  for (const base of env.tmpBases) {
    const dir = path.join(base, `claude-${env.uid}`);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== env.uid || (st.mode & 0o022) !== 0) continue;
      out.push(fs.realpathSync(dir));
    } catch {
      /* absent */
    }
  }
  return [...new Set(out)];
}

/**
 * Is `real` inside a session scratchpad: `<claude-uid>/<project-slug>/<session>/scratchpad[/…]`?
 *
 * By SHAPE, not by rebuilding this session's path. The server is spawned with
 * CLAUDE_CODE_SESSION_ID, and on 2026-11-24 it matched the session's scratchpad
 * id. Whether a /clear or a resume moves the session to a new id while this
 * server keeps running was NOT measured; if it does, a pinned id would refuse
 * the very scratchpad the session is told to use, so the rule does not pin it. Nor is the slug rebuilt from the
 * project path: Claude Code turns every non-alphanumeric into `-`
 * (`/home/francis/www/amishwbf.com` → `-home-francis-www-amishwbf-com`), and a
 * rule that guessed it would break on the next path that differs. The shape
 * admits only scratchpads, not the rest of `claude-<uid>`, and that dir is this
 * user's alone (claudeTmpRoots).
 */
function inScratchpad(real: string, env: RootEnv): boolean {
  for (const root of claudeTmpRoots(env)) {
    if (!inside(root, real)) continue;
    const parts = path.relative(root, real).split(path.sep);
    if (parts.length >= 3 && parts[0] && parts[1] && parts[2] === 'scratchpad') return true;
  }
  return false;
}

/** The roots a surface may use, realpath'd. Scratchpad and extra roots are stdio-only. */
export function allowedRoots(trust: SurfaceTrust, env: RootEnv = currentRootEnv()): string[] {
  // The override is a root on stdio only, as FILE_ROOTS is; elsewhere the default leaf.
  const out = trust === 'stdio' ? outputDir(env.cwd) : defaultOutputDir(env.cwd);
  const roots = [env.cwd, out, ...(trust === 'stdio' ? env.extra : [])];
  return [...new Set(roots.map((r) => realLanding(r)).filter((r): r is string => !!r))];
}

/** Why `p` (resolved against the cwd, as upstream resolves it) may not be used, or null if it may. */
export function pathRefusal(p: string, trust: SurfaceTrust, env: RootEnv = currentRootEnv()): string | null {
  const real = realLanding(path.resolve(env.cwd, p));
  const roots = allowedRoots(trust, env);
  const where =
    `Allowed: the project (${roots.join(', ')})` +
    (trust === 'stdio' ? ' and the Claude session scratchpad (<tmp>/claude-<uid>/<project>/<session>/scratchpad).' : '.');
  if (!real) return `File access denied: ${p} is a dangling symlink or cannot be resolved. ${where}`;
  if (roots.some((r) => inside(r, real))) return null;
  if (trust === 'stdio' && inScratchpad(real, env)) return null;
  return `File access denied: ${p} resolves to ${real}, outside the allowed roots. ${where}`;
}

/** The local path a file: URL names, or `view-source:file:` names; undefined for any other URL. */
export function fileUrlPath(url: string): string | null | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  // view-source: wraps any URL, and Chrome renders view-source:file:///etc/passwd
  // happily; upstream's check only looked at the outer scheme, so it never caught it.
  // The inner URL is read off the PARSED form: the parser drops leading spaces and
  // embedded tabs, so slicing the raw string would miss ' view-source:file:…'.
  if (u.protocol === 'view-source:') return fileUrlPath(u.href.slice(u.protocol.length));
  if (u.protocol !== 'file:') return undefined;
  if (u.host && u.host !== 'localhost') return null; // file://server/share: not a local path
  try {
    return fileURLToPath(u);
  } catch {
    return null;
  }
}

/**
 * Why a `url` argument may not be opened, or null. Only file: URLs are judged
 * here; every other URL is the egress and exfil guards' business. file: is
 * stdio-only: on an HTTP surface the client is remote, and a file: page would
 * hand it the host's files, so it stays as blocked there as upstream had it.
 */
export function urlRefusal(url: string, trust: SurfaceTrust, env: RootEnv = currentRootEnv()): string | null {
  const p = fileUrlPath(url);
  if (p === undefined) return null;
  if (trust !== 'stdio') return `Access to "file:" URLs is blocked on the ${trust} surface. Attempted URL: "${url}"`;
  if (p === null) return `Access to "file:" URL refused: "${url}" is not a local path.`;
  const why = pathRefusal(p, trust, env);
  return why && `Access to "file:" URL refused: ${why}`;
}

/**
 * For the page-side guard (src/upstream.ts): may the browser load this file:
 * URL, given whose turn it is?
 *
 * Until 2026-11-24 this asked only the stdio rule, whoever held the browser. But
 * the stdio surface and the HTTP surfaces drive ONE browser through one queue,
 * and the call handler only sees the URL a tool names: a remote caller taking the
 * turn after a stdio call that left a file: page open could click that page's
 * links, or let it load subresources, and read the project as if it were stdio
 * (automated review of f4fdef6, MEDIUM). So the answer now follows the turn:
 *   - a stdio turn is running: the stdio roots, as before;
 *   - any other turn is running, including one that named no tier (an idle
 *     close, a bare rebind): no;
 *   - no turn is running, which is a page's own script or a late load: only if
 *     the last turn was stdio AND the request comes from a file: page inside the
 *     roots, i.e. one that stdio call opened. Anything that cannot say which page
 *     asked (a worker) is refused.
 * Refuse when unsure: a stdio page that loses a late load is a reload away from
 * working; a remote caller that wins one has read the disk.
 */
export function pageFileAllowed(
  url: string,
  turn: TurnTrust,
  fromPage: string | undefined,
  env: RootEnv = currentRootEnv(),
): boolean {
  if (urlRefusal(url, 'stdio', env) !== null) return false;
  if (turn.running) return turn.trust === 'stdio';
  return (
    turn.lastTrust === 'stdio' &&
    fromPage !== undefined &&
    fileUrlPath(fromPage) !== undefined &&
    urlRefusal(fromPage, 'stdio', env) === null
  );
}

/** Argument names this module checks on every upstream tool. */
export const PATH_ARGS = ['filename', 'paths'] as const;

/** The first refusal among a call's path and url arguments, or null. */
export function argsRefusal(
  args: Record<string, unknown> | undefined,
  trust: SurfaceTrust,
  env: RootEnv = currentRootEnv(),
): string | null {
  if (!args) return null;
  const paths: unknown[] = [];
  if (typeof args.filename === 'string' && args.filename) paths.push(args.filename);
  if (Array.isArray(args.paths)) paths.push(...args.paths);
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const why = pathRefusal(p, trust, env);
    if (why) return why;
  }
  return typeof args.url === 'string' ? urlRefusal(args.url, trust, env) : null;
}
