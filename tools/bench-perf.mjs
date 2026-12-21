// Performance benchmark: seeds 1000 entries across 50 hosts and measures the
// hot paths (list, per-host match, TOTP, 50 host lookups, options boot, popup
// render, and optionally a cold service-worker round trip after idle).
//
// Usage: node tools/bench-perf.mjs [--cold]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const profileDir = path.join(root, '.tmp-host', 'bench-profile');
const syncDir = path.join(root, '.tmp-host', 'bench-sync-data');
const cold = process.argv.includes('--cold');
const PASSWORD = 'SubVault-Test-2026!Qm7#';
const COUNT = 1000;
const HOSTS = 50;

fs.rmSync(profileDir, { recursive: true, force: true });
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(profileDir, { recursive: true });
fs.mkdirSync(syncDir, { recursive: true });

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><title>bench</title><input name="user" autocomplete="username"><input name="pass" type="password">');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const siteUrl = `http://127.0.0.1:${server.address().port}/`;

const send = (page, message) =>
  page.evaluate(async (m) => {
    const started = performance.now();
    const result = await chrome.runtime.sendMessage(m);
    return { ms: performance.now() - started, result };
  }, message);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const summary = (values) => ({
  median: Number(median(values).toFixed(2)),
  min: Number(Math.min(...values).toFixed(2)),
  max: Number(Math.max(...values).toFixed(2)),
});

// waitForFunction relies on eval, which the extension page CSP forbids; poll
// with evaluate (Runtime.callFunctionOn) instead.
const waitUntil = async (target, predicate, timeout = 20000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await target.evaluate(predicate)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

const report = {};
let context;
try {
  context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
    args: [
      `--disable-extensions-except=${root}`,
      `--load-extension=${root}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-position=-32000,-32000',
    ],
  });
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = worker.url().split('/')[2];
  const optionsUrl = `chrome-extension://${extensionId}/src/options/options.html`;
  const popupUrl = `chrome-extension://${extensionId}/src/popup/popup.html`;

  const page = await context.newPage();
  await page.goto(optionsUrl);
  await waitUntil(page, () => Boolean(window.chrome?.runtime?.id));
  await page.waitForTimeout(800);

  let out = await send(page, { type: 'SV_SETUP', password: PASSWORD });
  if (!out.result?.ok) throw new Error(`setup: ${out.result?.error}`);
  out = await send(page, {
    type: 'SV_SET_SETTINGS',
    settings: { lockOnSystemLock: false, lockOnSystemIdle: false, privacyShieldOnBlur: false },
  });
  if (!out.result?.ok) throw new Error(`settings: ${out.result?.error}`);

  // ---- seed ----
  const rows = [];
  for (let i = 0; i < COUNT; i += 1) {
    const hostIndex = i % HOSTS;
    // The last bucket belongs to the local site so the popup renders rows.
    const host = hostIndex === HOSTS - 1 ? '127.0.0.1' : `site${hostIndex}.test`;
    rows.push({
      title: `Benchmark site ${i}`,
      host,
      url: host === '127.0.0.1' ? siteUrl : `https://${host}/login`,
      username: `user${i}@example.com`,
      password: `Passw0rd!${i}-${Math.random().toString(36).slice(2, 10)}`,
    });
  }
  const seed = await send(page, { type: 'SV_IMPORT_ROWS', entries: rows, format: 'bench', total: COUNT });
  if (!seed.result || seed.result.imported !== COUNT) {
    throw new Error(`seed failed: imported=${seed.result?.imported} err=${seed.result?.error}`);
  }
  report.seed = { entries: COUNT, hosts: HOSTS, ms: Number(seed.ms.toFixed(1)) };

  const listTimes = [];
  for (let i = 0; i < 7; i += 1) {
    const r = await send(page, { type: 'SV_LIST_ENTRIES' });
    if (r.result?.locked) throw new Error('locked during list benchmark');
    listTimes.push(r.ms);
  }
  const listed = await send(page, { type: 'SV_LIST_ENTRIES' });
  report.listEntries = { count: listed.result.entries.length, ...summary(listTimes) };

  const matchTimes = [];
  for (let i = 0; i < 20; i += 1) {
    const r = await send(page, { type: 'SV_GET_MATCHES', host: 'site7.test' });
    if (!Array.isArray(r.result?.matches)) throw new Error(`matches failed: ${JSON.stringify(r.result).slice(0, 120)}`);
    matchTimes.push(r.ms);
  }
  report.getMatches = { matches: (await send(page, { type: 'SV_GET_MATCHES', host: 'site7.test' })).result.matches.length, ...summary(matchTimes) };

  // 50 distinct host lookups, as when switching tabs.
  const lookupStart = performance.now();
  for (let i = 0; i < HOSTS; i += 1) {
    await page.evaluate(
      (host) => chrome.runtime.sendMessage({ type: 'SV_GET_MATCHES', host }),
      `site${i}.test`,
    );
  }
  report.hostLookups = { count: HOSTS, totalMs: Number((performance.now() - lookupStart).toFixed(1)) };

  // ---- TOTP ----
  const added = await send(page, {
    type: 'SV_ADD_ENTRY',
    entry: {
      title: 'OTP benchmark',
      host: 'otp.example.com',
      url: 'https://otp.example.com/',
      username: 'alice',
      password: 'Otp-Pass-2026!x',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    },
  });
  if (!added.result?.ok) throw new Error(`add otp: ${added.result?.error}`);
  const otpId = added.result.entry?.id || added.result.id;
  const otpTimes = [];
  for (let i = 0; i < 10; i += 1) {
    const r = await send(page, { type: 'SV_GET_TOTP_CODE', id: otpId });
    if (!r.result?.code) throw new Error(`totp failed: ${r.result?.error || JSON.stringify(r.result).slice(0, 120)}`);
    otpTimes.push(r.ms);
  }
  report.getTotpCode = summary(otpTimes);

  // ---- options page boot ----
  const optionsBoot = [];
  for (let i = 0; i < 3; i += 1) {
    const started = Date.now();
    await page.goto(optionsUrl, { waitUntil: 'domcontentloaded' });
    await waitUntil(page, () => !document.body.classList.contains('booting'), 20000);
    optionsBoot.push(Date.now() - started);
  }
  report.optionsBootMs = summary(optionsBoot);

  // ---- popup render for a host with matches (opened as an inactive tab so
  // the local site tab stays active and the popup sees its host) ----
  const site = await context.newPage();
  await site.goto(siteUrl);
  await site.bringToFront();
  await site.waitForTimeout(400);
  const popupTimes = [];
  for (let i = 0; i < 3; i += 1) {
    const started = Date.now();
    await page.evaluate((url) => chrome.tabs.create({ url, active: false }), popupUrl);
    let popup = null;
    for (let wait = 0; wait < 100 && !popup; wait += 1) {
      popup = context.pages().find((item) => item.url().includes('/src/popup/popup.html') && item !== page);
      if (!popup) await new Promise((r) => setTimeout(r, 50));
    }
    if (!popup) throw new Error('popup tab did not open');
    popup.on('pageerror', (error) => console.error('[popup pageerror]', String(error)));
    try {
      await popup.waitForSelector('.entry-row', { timeout: 15000 });
    } catch (error) {
      const body = await popup.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').slice(0, 300)).catch(() => '(no body)');
      console.error(`[popup debug] url=${popup.url()} body=${body}`);
      throw error;
    }
    popupTimes.push(Date.now() - started);
    await popup.close();
  }
  report.popupRenderMs = summary(popupTimes);

  // ---- optional cold worker round trip after 35 s idle ----
  if (cold) {
    await page.close();
    await site.close();
    await new Promise((r) => setTimeout(r, 35000));
    const fresh = await context.newPage();
    const started = Date.now();
    await fresh.goto(optionsUrl, { waitUntil: 'domcontentloaded' });
    const status = await send(fresh, { type: 'SV_GET_STATUS' });
    report.coldWorkerRoundTripMs = { ms: Date.now() - started, locked: Boolean(status.result?.locked), ok: Boolean(status.result?.ok) };
    await fresh.close();
  }

  console.log('== SubVault performance benchmark ==');
  console.log(JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(root, '.tmp-host', 'bench-result.json'), JSON.stringify(report, null, 2));
} finally {
  if (context) await context.close().catch(() => {});
  server.close();
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.rmSync(syncDir, { recursive: true, force: true });
}
