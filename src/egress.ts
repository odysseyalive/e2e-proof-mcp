/**
 * egress.ts — the private-range host check: loopback, private, link-local and
 * metadata addresses, and the localhost / .local / .internal names.
 *
 * Its one consumer is src/exfil.ts (isLocalTarget), which exempts these hosts
 * from the velocity guards so debugging a local dev server is not throttled.
 *
 * Never log to stdout (MCP stdio stream).
 */

import net from 'node:net';

const BLOCKED_SUFFIXES = ['.localhost', '.internal', '.local'];

function normalizeHost(host: string): string {
  // A trailing dot is the same name to DNS (`localhost.`), so it must not slip past.
  return host.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

/** Block a literal IP in a private/loopback/link-local/metadata range. */
export function isBlockedIp(ip: string): boolean {
  const fam = net.isIP(ip);
  if (fam === 4) return isBlockedIpv4(ip);
  if (fam === 6) return isBlockedIpv6(ip);
  return false;
}

function isBlockedIpv4(ip: string): boolean {
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => Number.isNaN(n))) return false;
  const [a, b] = o;
  if (a === 0) return true; // 0.0.0.0/8 (incl. unspecified)
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1' || v === '::') return true; // loopback / unspecified
  // IPv4-mapped (::ffff:a.b.c.d) — check the embedded v4.
  const mapped = v.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIpv4(mapped[1]);
  // The same, as a URL parser writes it: `[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]`.
  const hex = v.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return isBlockedIpv4([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
  }
  const head = v.split(':')[0] ?? '';
  if (head.startsWith('fe8') || head.startsWith('fe9') || head.startsWith('fea') || head.startsWith('feb')) return true; // fe80::/10
  if (head.startsWith('fc') || head.startsWith('fd')) return true; // fc00::/7 ULA
  return false;
}

/** Synchronous host check (no DNS) — for the per-request route guard. */
export function isBlockedHostSync(host: string): boolean {
  const h = normalizeHost(host);
  if (h === 'localhost' || BLOCKED_SUFFIXES.some((s) => h.endsWith(s))) return true;
  return net.isIP(h) ? isBlockedIp(h) : false;
}
