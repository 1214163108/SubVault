#!/usr/bin/env node
/**
 * Unified SubVault regression runner.
 *
 * Runs three phases in order:
 *   1. static — lint, i18n dictionary, manifest, DOM id checks
 *   2. unit   — every tests/*.test.js through `node --test`
 *   3. e2e    — every tools/test-*-e2e.mjs, one at a time (Chromium instances
 *               must not overlap; each script manages its own browser profile
 *               and native-host data directory)
 *
 * Output: a per-test log in .tmp-regression/, plus report.json and report.md.
 *
 * Usage:
 *   node tools/run-regression.mjs [options]
 *     --phase=all|static|unit|e2e   only run one phase (default all)
 *     --only=a,b,c                  run E2E scripts whose name contains any token
 *     --skip=a,b                    skip E2E scripts whose name contains any token
 *     --timeout=300000              per-script timeout in milliseconds
 *     --report-dir=<dir>            where logs and reports go (default .tmp-regression)
 *     --list                        print the discovered E2E scripts and exit
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const options = {
  phase: 'all',
  only: [],
  skip: [],
  timeout: 300000,
  reportDir: path.join(root, '.tmp-regression'),
  list: false,
};
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
  if (!match) continue;
  const [, key, value = ''] = match;
  if (key === 'phase' && ['all', 'static', 'unit', 'e2e'].includes(value)) options.phase = value;
  else if (key === 'only') options.only = value.split(',').map((s) => s.trim()).filter(Boolean);
  else if (key === 'skip') options.skip = value.split(',').map((s) => s.trim()).filter(Boolean);
  else if (key === 'timeout' && Number(value) > 0) options.timeout = Number(value);
  else if (key === 'report-dir' && value) options.reportDir = path.resolve(value);
  else if (key === 'list') options.list = true;
}

const e2eScripts = fs
  .readdirSync(path.join(root, 'tools'))
  .filter((name) => /^test-.*-e2e\.mjs$/.test(name))
  .sort();
const selected = e2eScripts.filter((name) => {
  if (options.only.length && !options.only.some((token) => name.includes(token))) return false;
  if (options.skip.length && options.skip.some((token) => name.includes(token))) return false;
  return true;
});
if (options.list) {
  for (const name of selected) console.log(name);
  process.exit(0);
}

fs.mkdirSync(options.reportDir, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  durationMs: 0,
  options: { phase: options.phase, only: options.only, skip: options.skip, timeout: options.timeout },
  results: [],
};
const started = Date.now();

function runNode(args, { label, logName, timeout = options.timeout, checkPass = false }) {
  return new Promise((resolve) => {
    const logPath = path.join(options.reportDir, logName);
    const out = fs.openSync(logPath, 'w');
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: process.env,
      stdio: ['ignore', out, out],
      windowsHide: true,
    });
    const t0 = Date.now();
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    }, timeout);
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(out);
      let output = '';
      try {
        output = fs.readFileSync(logPath, 'utf8');
      } catch {
        /* ignore */
      }
      let pass = code === 0 && !timedOut;
      if (pass && checkPass) {
        pass = /"pass":\s*true|"ok":\s*true|^PASS=true|^[A-Z0-9-]+E2E PASS\s*$/m.test(output);
      }
      const result = {
        label,
        status: timedOut ? 'timeout' : pass ? 'pass' : 'fail',
        exitCode: code,
        durationMs: Date.now() - t0,
        log: path.relative(root, logPath).replace(/\\/g, '/'),
        output: checkPass ? undefined : output.slice(-4000),
      };
      report.results.push(result);
      const mark = result.status === 'pass' ? 'PASS' : result.status.toUpperCase();
      console.log(`${mark.padEnd(5)} ${label.padEnd(40)} ${(result.durationMs / 1000).toFixed(1)}s`);
      if (result.status !== 'pass' && checkPass) {
        console.log(output.split(/\r?\n/).slice(-8).map((line) => `      ${line}`).join('\n'));
      }
      resolve(result);
    };
    child.on('exit', (code) => finish(code ?? 1));
    child.on('error', (error) => {
      fs.writeSync(out, `spawn error: ${error.message}\n`);
      finish(1);
    });
  });
}

if (options.phase === 'all' || options.phase === 'static') {
  console.log('== static checks ==');
  for (const [label, script] of [
    ['lint', 'tools/lint.mjs'],
    ['check-i18n', 'tools/check-i18n.mjs'],
    ['verify-manifest', 'tools/verify-manifest.mjs'],
    ['check-dom', 'tools/check-dom.mjs'],
    ['check-consistency', 'tools/check-consistency.mjs'],
  ]) {
    await runNode([script], { label, logName: `static-${label}.log` });
  }
}

if (options.phase === 'all' || options.phase === 'unit') {
  console.log('== unit tests ==');
  const unitFiles = fs
    .readdirSync(path.join(root, 'tests'))
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join('tests', name));
  await runNode(['--test', ...unitFiles], { label: 'node --test tests/*.test.js', logName: 'unit.log' });
}

if (options.phase === 'all' || options.phase === 'e2e') {
  console.log('== E2E tests ==');
  for (const name of selected) {
    await runNode([path.join('tools', name)], {
      label: name.replace(/\.mjs$/, ''),
      logName: `${name.replace(/\.mjs$/, '')}.log`,
      checkPass: true,
    });
  }
}

report.finishedAt = new Date().toISOString();
report.durationMs = Date.now() - started;
const count = (status) => report.results.filter((item) => item.status === status).length;
report.summary = {
  total: report.results.length,
  passed: count('pass'),
  failed: count('fail'),
  timeouts: count('timeout'),
};
fs.writeFileSync(path.join(options.reportDir, 'report.json'), JSON.stringify(report, null, 2));
const md = [
  '# SubVault regression report',
  '',
  `- Started: ${report.startedAt}`,
  `- Finished: ${report.finishedAt}`,
  `- Duration: ${(report.durationMs / 1000).toFixed(1)}s`,
  `- Result: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.timeouts} timed out (total ${report.summary.total})`,
  '',
  '| Result | Test | Duration | Log |',
  '| --- | --- | --- | --- |',
  ...report.results.map(
    (item) => `| ${item.status} | ${item.label} | ${(item.durationMs / 1000).toFixed(1)}s | ${item.log} |`,
  ),
  '',
].join('\n');
fs.writeFileSync(path.join(options.reportDir, 'report.md'), md);
console.log('');
console.log(
  `TOTAL: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.timeouts} timed out in ${(report.durationMs / 1000).toFixed(1)}s`,
);
console.log(`Report: ${path.relative(root, path.join(options.reportDir, 'report.md'))}`);
process.exit(report.summary.failed + report.summary.timeouts > 0 ? 1 : 0);
