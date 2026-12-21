#!/usr/bin/env node
/**
 * Lightweight static checks for the SubVault sources (no extra dependencies).
 *
 * Rules:
 *  - every non-vendor JS file parses (`node --check`)
 *  - no console.log / console.debug / debugger / eval / new Function leftovers
 *  - no innerHTML assignment with template interpolation (potential XSS)
 *  - every relative import / dynamic import points at an existing file
 *  - the MV3 service worker never imports the zxcvbn bundle (cold-start guard)
 *  - options.html does not eagerly load the heavy vendor bundles
 *
 * Usage: node tools/lint.mjs
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
let checked = 0;

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'vendor' || name === 'node_modules') continue;
      walk(full, out);
    } else if (name.endsWith('.js') || name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const relOf = (file) => path.relative(root, file).replace(/\\/g, '/');

function checkImports(file, source, rel) {
  const specs = new Set();
  for (const match of source.matchAll(/(?:from\s+|import\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
    specs.add(match[1]);
  }
  for (const match of source.matchAll(/import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    specs.add(match[1]);
  }
  for (const spec of specs) {
    const target = path.resolve(path.dirname(file), spec.split(/[?#]/)[0]);
    if (!existsSync(target)) problems.push(`${rel}: import target missing: ${spec}`);
  }
}

for (const file of walk(path.join(root, 'src'))) {
  const rel = relOf(file);
  const source = readFileSync(file, 'utf8');
  const lines = source.split(/\r?\n/);
  checked += 1;

  const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (syntax.status !== 0) {
    problems.push(`${rel}: syntax error\n${(syntax.stderr || '').split(/\r?\n/).slice(0, 6).join('\n')}`);
  }

  lines.forEach((line, index) => {
    const at = `${rel}:${index + 1}`;
    if (/\bconsole\.(log|debug)\s*\(/.test(line)) problems.push(`${at}: console.log/debug leftover`);
    if (/^\s*debugger\b/.test(line)) problems.push(`${at}: debugger statement`);
    if (/(?<![\w.$])eval\s*\(/.test(line)) problems.push(`${at}: eval() is not allowed`);
    if (/new\s+Function\s*\(/.test(line)) problems.push(`${at}: new Function() is not allowed`);
    if (/\binnerHTML\s*=\s*[`'"][^`'"]*\$\{/.test(line)) {
      problems.push(`${at}: interpolated innerHTML (use textContent or DOM APIs)`);
    }
  });

  checkImports(file, source, rel);

  if (rel === 'src/background/service-worker.js' && /vendor\/zxcvbn/.test(source)) {
    problems.push(`${rel}: service worker must not statically import zxcvbn (cold-start guard)`);
  }
}

const optionsHtml = readFileSync(path.join(root, 'src/options/options.html'), 'utf8');
if (/<script[^>]+src=["'][^"']*vendor\//.test(optionsHtml)) {
  problems.push('src/options/options.html: heavy vendor bundles must be loaded lazily');
}

for (const problem of problems) console.log(`  ✖ ${problem}`);
if (problems.length) {
  console.log(`lint: ${problems.length} problem(s) in ${checked} files`);
  process.exit(1);
}
console.log(`lint: ok (${checked} files)`);
