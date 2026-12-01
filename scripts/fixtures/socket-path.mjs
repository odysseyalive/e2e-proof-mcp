// Chrome's ProcessSingleton socket lives under TMPDIR, not under HOME or the profile:
// <os.tmpdir()>/com.google.Chrome.XXXXXX/SingletonSocket (Chromium: .org.chromium.Chromium.XXXXXX).
// A unix socket path is capped at 107 bytes plus its NUL (sun_path is 108 on Linux, 104 on macOS),
// and past it Chrome aborts with "FATAL ... Socket path too long" (MEASURED 2026-11-30: a 106-byte
// TMPDIR failed three browser tests of test-browser-lifecycle.mjs, then stalled the run).
import os from 'node:os';
import path from 'node:path';

/** The longest of the names Chrome and Chromium put under TMPDIR, measured on a real launch. */
const SOCKET_TAIL = path.join('.org.chromium.Chromium.XXXXXX', 'SingletonSocket');
export const SUN_PATH_MAX = process.platform === 'darwin' ? 103 : 107;

/** Why a browser launched under `tmp` cannot make its singleton socket, or null when it can. */
export function socketPathProblem(tmp = os.tmpdir()) {
  if (process.platform === 'win32') return null; // no unix socket for the singleton there
  const sock = path.join(tmp, SOCKET_TAIL);
  const bytes = Buffer.byteLength(sock);
  if (bytes <= SUN_PATH_MAX) return null;
  return (
    `TMPDIR is too long for Chrome: its singleton socket would be ${bytes} bytes (${sock}), past the ` +
    `${SUN_PATH_MAX}-byte unix socket limit, and every launch aborts with "Socket path too long". ` +
    `Run the browser tests with a short TMPDIR (e.g. TMPDIR=$(mktemp -d /tmp/t.XXXXXX)).`
  );
}
