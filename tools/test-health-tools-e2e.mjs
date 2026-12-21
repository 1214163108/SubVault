import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'health-tools-data');
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const context = await chromium.launchPersistentContext('', {
  headless: false,
  env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=-32000,-32000',
    '--window-size=1000,900',
  ],
});

const errors = [];
const results = {};

async function waitUntil(page, fn, timeout = 10000) {
  const start = Date.now();
  for (;;) {
    if (await page.evaluate(fn)) return;
    if (Date.now() - start > timeout) throw new Error(`waitUntil timed out: ${fn.toString().slice(0, 90)}`);
    await page.waitForTimeout(100);
  }
}

try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = worker.url().split('/')[2];
  const options = await context.newPage();
  options.on('pageerror', (e) => errors.push(`options: ${e}`));
  await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await waitUntil(options, () => Boolean(window.chrome?.runtime?.id));
  const send = (message) => options.evaluate((payload) => chrome.runtime.sendMessage(payload), message);

  const setup = await send({ type: 'SV_SETUP', password: 'SubVault-Test-2026!Qm7#' });
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
  await send({
    type: 'SV_SET_SETTINGS',
    settings: {
      theme: 'light',
      savePrompt: true,
      autoOpenOnFocus: false,
      privacyShieldOnBlur: false,
      lockOnSystemLock: false,
      lockOnSystemIdle: false,
      autoLockMinutes: 0,
    },
  });

  const addEntry = async (entry) => {
    const result = await send({ type: 'SV_ADD_ENTRY', entry });
    if (!result?.ok) throw new Error(`add entry: ${result?.error}`);
  };
  await addEntry({
    host: 'plain.example.test',
    title: 'Plain Site',
    username: 'alice',
    password: 'hunter2',
    url: 'http://plain.example.test/login',
  });
  await addEntry({
    host: 'safe.example.test',
    title: 'Safe Site',
    username: 'bob',
    password: 'Zq9#vLm2$Xr7!Tp4wKb8',
    url: 'https://safe.example.test/login',
  });

  await options.reload();
  await waitUntil(options, () => document.querySelectorAll('#vaultList .entry-card').length === 2, 12000);
  results.beforeHttp = await options.textContent('#statHttp');
  results.beforeBreached = await options.textContent('#statBreached');

  // Import a dictionary mixing a plaintext line and a SHA-1 hash line.
  const dict = ['f3bbbd66a63d4bf1747940578ec3d0103530e21d:42', '# local test list', '0000000000000000000000000000000000000000'].join('\n');
  await options.setInputFiles('#importBreachFile', {
    name: 'breach-test.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(dict, 'utf8'),
  });
  await waitUntil(options, () => document.querySelector('#statBreached')?.textContent.trim() === '1', 15000);
  await waitUntil(options, () => document.querySelectorAll('#vaultList .badge.breached').length === 1, 10000);
  results.afterBreached = await options.textContent('#statBreached');
  results.breachBadge = await options.evaluate(() => {
    const card = [...document.querySelectorAll('#vaultList .entry-card')].find((c) => c.querySelector('.badge.breached'));
    return card ? card.querySelector('.entry-title')?.textContent.trim() : null;
  });
  results.breachStatus = (await options.textContent('#breachStatus'))?.trim();

  // Filter and search by breached.
  await options.selectOption('#filterSelect', 'breached');
  await options.waitForTimeout(200);
  results.filterCount = await options.evaluate(() => document.querySelectorAll('#vaultList .entry-card').length);
  await options.selectOption('#filterSelect', 'all');
  await options.fill('#searchInput', 'is:breached');
  await options.waitForTimeout(250);
  results.searchCount = await options.evaluate(() => document.querySelectorAll('#vaultList .entry-card').length);
  await options.fill('#searchInput', '');
  await options.waitForTimeout(200);

  // Upgrade HTTP -> HTTPS.
  await options.click('#upgradeHttpBtn');
  await waitUntil(options, () => document.querySelector('#statHttp')?.textContent.trim() === '0', 10000);
  results.afterHttp = await options.textContent('#statHttp');
  const secrets = await send({ type: 'SV_GET_ALL_SECRETS' });
  results.urls = secrets.entries.map((entry) => entry.url);

  // Clear dictionary -> no more breach hits.
  await options.click('#clearBreachBtn');
  await waitUntil(options, () => document.querySelector('#statBreached')?.textContent.trim() === '0', 10000);
  results.afterClear = await options.textContent('#statBreached');

  if (results.afterBreached !== '1') throw new Error(`breached stat wrong: ${JSON.stringify(results)}`);
  if (results.filterCount !== 1 || results.searchCount !== 1) throw new Error(`breach filter/search wrong: ${JSON.stringify(results)}`);
  if (results.afterHttp !== '0') throw new Error(`http upgrade failed: ${JSON.stringify(results)}`);
  if (!results.urls.some((u) => u === 'https://plain.example.test/login')) throw new Error(`url not upgraded: ${JSON.stringify(results.urls)}`);
  if (results.afterClear !== '0') throw new Error(`clear failed: ${JSON.stringify(results)}`);
  results.pass = errors.length === 0;
  results.errors = errors;
  console.log(JSON.stringify(results, null, 2));
  if (!results.pass) throw new Error(`page errors: ${errors.join(' | ')}`);
} finally {
  await context.close();
}
