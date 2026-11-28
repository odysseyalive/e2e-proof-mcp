// T1 tests for scripts/config-io.mjs — the backup-then-write helper every
// merge-*.mjs script writes through. Pure file work in a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTracked, utf8Exact, writeWithBackup } from './config-io.mjs';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-config-io-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const baks = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.bak')).sort();
const posix = process.platform !== 'win32';

test('a write keeps the exact original bytes in a timestamped 0600 backup and keeps the mode', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'conf.json');
  fs.writeFileSync(file, '{"a":1}');
  if (posix) fs.chmodSync(file, 0o644);
  const backup = writeWithBackup(readTracked(file), '{"a":2}\n');
  assert.match(path.basename(backup), /^conf\.json\.e2e-proof-mcp-\d{8}T\d{6}\.\d{3}Z\.bak$/);
  assert.equal(fs.readFileSync(backup, 'utf8'), '{"a":1}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}\n');
  if (posix) {
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left');
});

test('two writes in the same millisecond never overwrite a backup', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'c');
  fs.writeFileSync(file, 'one');
  const realNow = Date.prototype.toISOString;
  Date.prototype.toISOString = () => '2026-01-02T03:04:05.678Z';
  t.after(() => { Date.prototype.toISOString = realNow; });
  writeWithBackup(readTracked(file), 'two');
  writeWithBackup(readTracked(file), 'three');
  assert.deepEqual(baks(dir), ['c.e2e-proof-mcp-20260102T030405.678Z-1.bak', 'c.e2e-proof-mcp-20260102T030405.678Z.bak']);
  assert.equal(fs.readFileSync(path.join(dir, baks(dir)[1]), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(dir, baks(dir)[0]), 'utf8'), 'two');
});

test('a file changed since it was read is refused and left as the other writer left it', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'c');
  fs.writeFileSync(file, 'original');
  const tracked = readTracked(file);
  fs.writeFileSync(file, 'someone else wrote this');
  assert.throws(() => writeWithBackup(tracked, 'mine'), /changed while it was being read/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'someone else wrote this');
  assert.deepEqual(baks(dir), []);
});

test('a symlinked config is written at its target, and the link stays a link', { skip: !posix && 'symlinks need privileges on Windows' }, (t) => {
  const dir = scratch(t);
  const target = path.join(dir, 'real.json');
  const link = path.join(dir, 'link.json');
  fs.writeFileSync(target, 'old');
  fs.symlinkSync(target, link);
  const backup = writeWithBackup(readTracked(link), 'new');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
  assert.equal(path.dirname(backup), dir);
  assert.ok(path.basename(backup).startsWith('real.json.'));
});

test('a missing file is created 0600 with no backup, under a new 0700 parent', (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'sub', 'new.json');
  const tracked = readTracked(file);
  assert.equal(tracked.raw, null);
  assert.equal(writeWithBackup(tracked, '{}\n'), null);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}\n');
  if (posix) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
});

test('utf8Exact tells valid UTF-8 from bytes that would not survive a decode', (t) => {
  const dir = scratch(t);
  const ok = path.join(dir, 'ok');
  const bad = path.join(dir, 'bad');
  fs.writeFileSync(ok, 'dash — arrow →\n');
  fs.writeFileSync(bad, Buffer.from([0x61, 0xff, 0x62]));
  assert.equal(utf8Exact(readTracked(ok)), true);
  assert.equal(utf8Exact(readTracked(bad)), false);
});
