#!/usr/bin/env node
// Disk and time of N gate checkouts' node_modules: each a full install (before) vs hard links into the install store
// (after, dep-store.mjs). Usage: node scripts/bench-dep-store.mjs <dir with an installed node_modules> [copies=5]
// Works on copies under a temp dir on the same filesystem as <dir>; <dir> itself is only read.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createDepStore } from '../lib/dep-store.mjs';

const [src, n = '5'] = process.argv.slice(2);
const copies = Number(n);
if (!src || !fs.existsSync(path.join(src, 'node_modules')) || !(copies >= 1)) {
  console.error('usage: node scripts/bench-dep-store.mjs <dir with node_modules> [copies]');
  process.exit(2);
}
const du = (dir) => Number(spawnSync('du', ['-sk', dir], { encoding: 'utf8' }).stdout.split('\t')[0]) * 1024; // hard links once
const files = (dir) => Number(spawnSync('sh', ['-c', 'find "$1" -type f | wc -l', 'sh', dir], { encoding: 'utf8' }).stdout.trim());
const timed = (fn) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e9; };
const gib = (b) => `${(b / 2 ** 30).toFixed(2)} GiB`;

const root = fs.mkdtempSync(path.join(path.dirname(path.resolve(src)), '.orq-bench-'));
try {
  const before = path.join(root, 'before');
  const beforeSecs = timed(() => {
    for (let i = 0; i < copies; i += 1) fs.cpSync(path.join(src, 'node_modules'), path.join(before, `gate-${i}`, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  });
  const after = path.join(root, 'after');
  const first = path.join(after, 'gate-0');
  fs.cpSync(path.join(src, 'node_modules'), path.join(first, 'node_modules'), { recursive: true, verbatimSymlinks: true }); // the one real install
  const store = createDepStore({ root: path.join(after, 'deps'), keyOf: () => ({ key: 'b'.repeat(64), replay: null }) });
  const publishSecs = timed(() => store.publish(first));
  const linkSecs = [];
  for (let i = 1; i < copies; i += 1) {
    const dir = path.join(after, `gate-${i}`);
    fs.mkdirSync(dir);
    linkSecs.push(timed(() => {
      if (!createDepStore({ root: path.join(after, 'deps'), keyOf: () => ({ key: 'b'.repeat(64), replay: null }) }).restore(dir)) throw new Error('restore failed');
    }));
  }
  const [b, a] = [du(before), du(after)];
  console.log(JSON.stringify({
    files: files(path.join(src, 'node_modules')),
    copies,
    before: { bytes: b, human: gib(b), copySeconds: Number(beforeSecs.toFixed(2)) },
    after: {
      bytes: a, human: gib(a), publishSeconds: Number(publishSecs.toFixed(2)), linkSecondsEach: linkSecs.length ? Number((linkSecs.reduce((x, y) => x + y) / linkSecs.length).toFixed(2)) : null,
    },
    saved: gib(b - a),
    savedPct: Math.round((100 * (b - a)) / b),
  }, null, 2));
} finally {
  spawnSync('chmod', ['-R', 'u+w', root]);
  fs.rmSync(root, { recursive: true, force: true });
}
