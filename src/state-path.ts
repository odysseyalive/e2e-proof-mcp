/**
 * state-path.ts — where this server keeps its state on disk, under the new name,
 * with what playwright-mcp left behind still found.
 *
 * Every state root is `<base>/e2e-proof-mcp/…` now (base: the cache or config
 * dir). The old `<base>/playwright-mcp/…` is a FALLBACK, looked up per ITEM, not
 * per root: the new root appears the moment anything is first written under it
 * (one session, one registry file), and switching on the root would make every
 * login and cache still under the old one vanish on the second run. So an item
 * (a session file, a profile dir, the sysroot) resolves to the new path if it
 * exists there, else to the old path if it exists there, else to the new path.
 *
 * Nothing here moves, copies or deletes anything under the old root.
 *
 * Not used for the e2e slot (src/e2e-slot.ts slotDir): that stays on the old
 * `playwright-mcp` directory, so both packages share one machine-wide queue.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NAME = 'e2e-proof-mcp';
export const OLD_NAME = 'playwright-mcp';

/** XDG_CACHE_HOME or ~/.cache, read per call (the tests point it at a temp dir). */
export const cacheBase = () => process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');

/** %APPDATA% on Windows, XDG_CONFIG_HOME or ~/.config elsewhere, read per call. */
export function configBase(): string {
  return process.platform === 'win32'
    ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config');
}

/** Where an item is WRITTEN: always under the new root. */
export function statePath(base: string, ...item: string[]): string {
  return path.join(base, NAME, ...item);
}

/** Both places an item can be, new first. For a listing, or a "is it ours" check. */
export function stateRoots(base: string, ...item: string[]): [string, string] {
  return [path.join(base, NAME, ...item), path.join(base, OLD_NAME, ...item)];
}

/** Where an item is READ: the new path if it exists, else the old one if that exists, else the new one. */
export function findState(base: string, ...item: string[]): string {
  const [fresh, old] = stateRoots(base, ...item);
  if (fs.existsSync(fresh) || !fs.existsSync(old)) return fresh;
  return old;
}
