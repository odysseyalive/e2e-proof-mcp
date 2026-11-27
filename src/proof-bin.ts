#!/usr/bin/env node
/**
 * proof-bin.ts — the `e2e-proof` entry (src/proof-cli.ts). Its own file, as
 * slot-bin.ts is: it loads the proof loop and what it needs, not the whole server.
 * package.json's `e2e-proof` bin points here (or: node <package>/dist/proof-bin.js …).
 */

import { proofMain } from './proof-cli.js';

proofMain(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`e2e-proof: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  },
);
