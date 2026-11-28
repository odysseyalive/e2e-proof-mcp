// config-io.mjs — read a user's config file, and write it back with a backup.
// Shared by merge-claude.mjs, merge-codex.mjs, merge-crush.mjs and merge-deny.mjs.
//
// readTracked(file) reads through symlinks (the real file is what gets written)
// and remembers the size and mtime it read. writeWithBackup(tracked, body) then:
//   - refuses when the file changed since it was read (a running Claude Code
//     rewrites ~/.claude.json often; writing over that would drop its change),
//   - saves the exact original bytes beside it as
//     <file>.e2e-proof-mcp-<YYYYMMDDTHHMMSS.mmmZ>.bak, mode 0600, never
//     overwriting an earlier backup (a same-millisecond name gets -1, -2, …),
//   - writes the new body to a temp file with the original mode and renames it
//     into place, so a crash leaves either the old file or the new one.
// A file that did not exist is created (mode 0600, parent made 0700) with no backup.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * The Claude Code accounts in a home directory: ~/.claude with ~/.claude.json,
 * plus every ~/.claude-* directory that holds its own .claude.json. From the home
 * directory only, never CLAUDE_CONFIG_DIR (it names one account at most).
 * @returns {{dir: string, json: string, isDefault: boolean}[]}
 */
export function claudeAccounts(home) {
  const accounts = [{ dir: path.join(home, '.claude'), json: path.join(home, '.claude.json'), isDefault: true }];
  const isA = (p, kind) => { try { return fs.statSync(p)[kind](); } catch { return false; } };
  for (const name of fs.readdirSync(home).sort()) {
    if (!name.startsWith('.claude-')) continue;
    const dir = path.join(home, name);
    const json = path.join(dir, '.claude.json');
    if (isA(dir, 'isDirectory') && isA(json, 'isFile')) accounts.push({ dir, json, isDefault: false });
  }
  return accounts;
}

/** @returns {{file: string, real: string, raw: string|null, bytes: Buffer|null, stat: fs.Stats|null}} */
export function readTracked(file) {
  let real;
  try {
    real = fs.realpathSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { file, real: file, raw: null, bytes: null, stat: null };
  }
  // Non-blocking open, then fstat on the fd: a FIFO or device returns at once and is refused.
  const fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  let stat;
  let bytes;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${real} is not a regular file; left unchanged.`);
    bytes = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { file, real, raw: bytes.toString('utf8'), bytes, stat };
}

/** True when the bytes are valid UTF-8, so editing the decoded text loses nothing. */
export const utf8Exact = (tracked) => tracked.bytes === null || Buffer.from(tracked.raw, 'utf8').equals(tracked.bytes);

const stamp = () => new Date().toISOString().replace(/[-:]/g, '');

/** Write `body` over the tracked file; returns the backup path, or null when the file was created. */
export function writeWithBackup(tracked, body) {
  const { real } = tracked;
  let mode = 0o600;
  let backup = null;
  if (tracked.stat === null) {
    if (fs.existsSync(real)) throw new Error(`${real} appeared while it was being read; left unchanged. Re-run.`);
    fs.mkdirSync(path.dirname(real), { recursive: true, mode: 0o700 });
  } else {
    const now = fs.statSync(real);
    if (now.size !== tracked.stat.size || now.mtimeMs !== tracked.stat.mtimeMs)
      throw new Error(`${real} changed while it was being read; left unchanged. Re-run.`);
    mode = now.mode & 0o777;
    const base = `${real}.e2e-proof-mcp-${stamp()}`;
    for (let n = 0; backup === null; n++) {
      const name = n === 0 ? `${base}.bak` : `${base}-${n}.bak`;
      try {
        fs.writeFileSync(name, tracked.bytes, { mode: 0o600, flag: 'wx' });
        backup = name;
      } catch (err) {
        if (err.code !== 'EEXIST' || n >= 1000) throw err;
      }
    }
  }
  const temp = `${real}.e2e-proof-mcp-${process.pid}-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, body, { mode, flag: 'wx' });
    fs.chmodSync(temp, mode); // the umask may have narrowed it; keep the original's mode
    fs.renameSync(temp, real);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return backup;
}
