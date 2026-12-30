#!/usr/bin/env node
/**
 * Remove local test/build leftovers from the workspace root.
 *
 * Dry-run by default: nothing is deleted until `--apply` is passed.
 *
 *   node tools/clean-tmp.mjs                 # show what would be removed
 *   node tools/clean-tmp.mjs --apply         # delete .tmp* leftovers
 *   node tools/clean-tmp.mjs --days=7 --apply  # only leftovers older than 7 days
 *   node tools/clean-tmp.mjs --dist-keep=2 --apply
 *                                            # keep the newest 2 release zips
 *                                            # (+ checksums) per product family
 *
 * Never touches data/, src/, docs/, node_modules/ or .git/.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);

function argValue(name) {
  const hit = args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  if (hit === `--${name}`) return true;
  return hit.slice(name.length + 3);
}

if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node tools/clean-tmp.mjs [--apply] [--days=N] [--dist-keep=N]');
  console.log('  --apply        actually delete (default: dry-run)');
  console.log('  --days=N       only entries not modified in the last N days (default 0 = all)');
  console.log('  --dist-keep=N  keep the newest N release zips and their .sha256 per family');
  process.exit(0);
}

const apply = args.includes('--apply');
const days = Number(argValue('days') ?? 0);
const distKeep = Number(argValue('dist-keep') ?? 0);
if (!Number.isFinite(days) || days < 0) {
  console.error('--days must be a non-negative number');
  process.exit(2);
}
if (!Number.isFinite(distKeep) || distKeep < 0) {
  console.error('--dist-keep must be a non-negative number');
  process.exit(2);
}

const now = Date.now();
const cutoff = now - days * 24 * 60 * 60 * 1000;

function dirSize(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of fs.readdirSync(target)) {
    total += dirSize(path.join(target, name));
  }
  return total;
}

function latestMtime(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = stat.mtimeMs;
  for (const name of fs.readdirSync(target)) {
    latest = Math.max(latest, latestMtime(path.join(target, name)));
  }
  return latest;
}

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

const plan = [];
for (const name of fs.readdirSync(root)) {
  if (!/^\.tmp(?:-|$)/.test(name)) continue;
  if (name === '.tmp-regression') continue; // handled below as a normal directory
  const full = path.join(root, name);
  if (latestMtime(full) > cutoff) continue;
  plan.push({ name, full, size: dirSize(full), kind: fs.lstatSync(full).isDirectory() ? 'dir' : 'file' });
}

// Keep the newest N zips (and their checksums) per product family.
if (distKeep > 0) {
  const dist = path.join(root, 'dist');
  if (fs.existsSync(dist)) {
    const families = new Map();
    for (const name of fs.readdirSync(dist)) {
      const m = /^(subvault(?:-sync-host)?)-(\d+\.\d+\.\d+)\.zip(?:\.sha256)?$/.exec(name);
      if (!m) continue;
      const family = m[1];
      if (!families.has(family)) families.set(family, { versions: new Map() });
      const versions = families.get(family).versions;
      if (!versions.has(m[2])) versions.set(m[2], []);
      versions.get(m[2]).push(name);
    }
    const compare = (a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d !== 0) return d;
      }
      return 0;
    };
    for (const [family, { versions }] of families) {
      const sorted = [...versions.keys()].sort(compare).reverse();
      for (const version of sorted.slice(distKeep)) {
        for (const name of versions.get(version)) {
          const full = path.join(dist, name);
          plan.push({ name: path.join('dist', name), full, size: dirSize(full), kind: 'file', family });
        }
      }
    }
  }
}

if (plan.length === 0) {
  console.log('nothing to clean');
  process.exit(0);
}

let total = 0;
for (const item of plan) {
  total += item.size;
  console.log(`${apply ? 'remove' : 'would remove'}  ${item.name}  (${formatBytes(item.size)})`);
  if (apply) fs.rmSync(item.full, { recursive: true, force: true });
}
console.log(`${apply ? 'removed' : 'would remove'} ${plan.length} item(s), ${formatBytes(total)}${apply ? '' : ' — re-run with --apply to delete'}`);
