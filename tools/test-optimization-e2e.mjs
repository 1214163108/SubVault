import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'optimization-data');
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const html = `<!doctype html><html><body>
  <form id="login" onsubmit="event.preventDefault()">
    <label>Username <input name="username" autocomplete="username" /></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" /></label>
    <button type="submit">Login</button>
  </form>
</body></html>`;

const server = http.createServer((request, response) => {
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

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

/** waitForFunction's polling uses eval(), which the extension CSP forbids. */
async function waitUntil(page, fn, timeout = 8000) {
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
  const send = (message) =>
    options.evaluate((payload) => chrome.runtime.sendMessage(payload), message);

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
    host: 'mail.example.com',
    title: 'Work Mail',
    username: 'alice',
    password: 'alice-pw-1',
    folder: '工作',
    tags: '财务',
  });
  await addEntry({
    host: 'github.com',
    title: 'GitHub',
    username: 'bob',
    password: 'bob-pw-2',
    tags: 'dev',
  });
  await addEntry({
    host: '127.0.0.1',
    port: String(port),
    title: 'Local account',
    username: 'local-user',
    password: 'local-secret',
    urls: `http://localhost:${port}/login`,
  });

  await options.reload();
  await waitUntil(
    options,
    () => document.querySelectorAll('#vaultList .entry-card').length === 3,
    10000,
  );

  const search = async (query) => {
    await options.fill('#searchInput', query);
    await options.waitForTimeout(150);
    return options.evaluate(() => ({
      count: document.querySelectorAll('#vaultList .entry-card').length,
      titles: [...document.querySelectorAll('#vaultList .entry-title')].map((n) => n.textContent.trim()),
    }));
  };
  const searchResults = {};
  searchResults.tag = await search('tag:财务');
  searchResults.notTag = await search('-tag:财务');
  searchResults.noFolder = await search('folder:none');
  searchResults.hostExtra = await search('host:localhost');
  searchResults.plain = await search('');
  results.search = searchResults;
  if (searchResults.tag.count !== 1 || searchResults.tag.titles[0] !== 'Work Mail') {
    throw new Error(`tag search failed: ${JSON.stringify(searchResults.tag)}`);
  }
  if (searchResults.notTag.count !== 2) throw new Error(`negated tag failed: ${JSON.stringify(searchResults.notTag)}`);
  if (searchResults.noFolder.count !== 2) throw new Error(`folder:none failed: ${JSON.stringify(searchResults.noFolder)}`);
  if (searchResults.hostExtra.count !== 1 || searchResults.hostExtra.titles[0] !== 'Local account') {
    throw new Error(`host: extra URL failed: ${JSON.stringify(searchResults.hostExtra)}`);
  }
  if (searchResults.plain.count !== 3) throw new Error('clearing search did not restore all entries');

  // Select-all applies to the filtered list only, then bulk-moves to a folder.
  await options.fill('#searchInput', 'tag:财务');
  await options.waitForTimeout(150);
  await options.click('#selectAllBtn');
  await options.waitForSelector('#bulkBar:not([hidden])');
  const bulkCount = await options.locator('#bulkCount').textContent();
  await options.fill('#bulkFolder', '归档');
  await options.click('#bulkMoveBtn');
  await options.waitForTimeout(500);
  const afterMove = await send({ type: 'SV_LIST_ENTRIES' });
  const moved = afterMove.entries.find((e) => e.title === 'Work Mail');
  results.bulk = { bulkCount, folder: moved?.folder, otherFolders: afterMove.entries.filter((e) => e.title !== 'Work Mail').map((e) => e.folder || '') };
  if (!bulkCount.includes('1') || moved?.folder !== '归档') throw new Error(`bulk move failed: ${JSON.stringify(results.bulk)}`);
  if (results.bulk.otherFolders.some((f) => f)) throw new Error('bulk move touched unfiltered entries');
  await options.fill('#searchInput', '');
  await options.waitForTimeout(150);

  // Extra URL edit through the real entry dialog.
  await options.locator('#vaultList .entry-card', { hasText: 'GitHub' }).locator('button', { hasText: '编辑' }).click();
  await options.waitForSelector('#entryDialog[open]');
  await options.fill('#entryUrls', 'https://gist.github.com/login\nhttps://github.example.org/');
  await options.click('#entrySave');
  await options.waitForTimeout(500);
  const afterEdit = await send({ type: 'SV_LIST_ENTRIES' });
  const github = afterEdit.entries.find((e) => e.title === 'GitHub');
  results.extraUrls = github?.urls;
  if (JSON.stringify(results.extraUrls) !== JSON.stringify(['https://gist.github.com/login', 'https://github.example.org/'])) {
    throw new Error(`extra URL edit failed: ${JSON.stringify(results.extraUrls)}`);
  }

  // Notify settings UI lives in Settings → 安全.
  await options.click('button.nav-item[data-section="preferences"]');
  await options.click('#section-preferences .subtab[data-tab="notify"]');
  await options.waitForTimeout(300);
  const notifyVisible = await options.locator('#notifyCard').isVisible();
  results.notifyCard = notifyVisible;
  if (!notifyVisible) throw new Error('notify card missing from options');

  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`page: ${e}`));
  await page.goto(`http://localhost:${port}/`);
  await page.waitForTimeout(700);

  async function selectAccount() {
    const username = page.locator('input[name="username"]');
    await username.click();
    await page.waitForTimeout(400);
    const trigger = page.locator('[data-subvault-trigger]');
    await trigger.waitFor({ state: 'visible', timeout: 8000 });
    await trigger.click();
    const popover = page.locator('[data-subvault-popover]');
    await popover.waitFor({ state: 'visible', timeout: 5000 });
    await popover.locator('[data-subvault-account]').first().click();
    await page.waitForTimeout(350);
    return page.evaluate(() => ({
      username: document.querySelector('input[name="username"]').value,
      password: document.querySelector('input[name="password"]').value,
    }));
  }

  const toastVisible = () => page.locator('.sv-toast').isVisible();
  const filled = await selectAccount();
  results.extraUrlFill = { filled, toast: await toastVisible() };
  if (filled.username !== 'local-user' || filled.password !== 'local-secret') {
    throw new Error(`extra URL fill failed: ${JSON.stringify(filled)}`);
  }
  if (!results.extraUrlFill.toast) throw new Error('fill toast missing by default');

  // Fill notice hidden, action still performed. Wait for the previous toast to fade first.
  await send({ type: 'SV_SET_SETTINGS', settings: { notify: { fill: false } } });
  await waitUntil(page, () => {
    const toast = document.getElementById('subvault-ui-root')?.shadowRoot?.querySelector('.sv-toast');
    return !toast || toast.hidden;
  }, 6000);
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    document.querySelector('input[name="username"]').value = '';
    document.querySelector('input[name="password"]').value = '';
  });
  const filledSilent = await selectAccount();
  results.notifyFillOff = { filled: filledSilent, toast: await toastVisible() };
  if (filledSilent.password !== 'local-secret' || results.notifyFillOff.toast) {
    throw new Error(`fill notify gating failed: ${JSON.stringify(results.notifyFillOff)}`);
  }
  await send({ type: 'SV_SET_SETTINGS', settings: { notify: { fill: true, saveNew: false, saveUpdate: false } } });
  await page.waitForTimeout(300);

  async function submit(username, password) {
    await page.evaluate(() => {
      document.querySelector('[data-subvault-save-banner]')?.setAttribute('hidden', '');
    });
    await page.fill('input[name="username"]', username);
    await page.fill('input[name="password"]', password);
    await page.click('button[type="submit"]');
    await page.waitForTimeout(600);
    const banner = page.locator('[data-subvault-save-banner]');
    return {
      visible: await banner.isVisible(),
      title: await banner.locator('.sv-banner-kicker').textContent().catch(() => ''),
      username: await banner.locator('.sv-banner-title').textContent().catch(() => ''),
    };
  }

  const newBlocked = await submit('brand-new-user', 'brand-new-pw-1');
  results.newBlocked = newBlocked;
  if (newBlocked.visible) throw new Error('save-new banner shown although saveNew is off');

  await send({ type: 'SV_SET_SETTINGS', settings: { notify: { saveNew: true, saveUpdate: false } } });
  await page.waitForTimeout(300);
  const newShown = await submit('brand-new-user', 'brand-new-pw-12');
  results.newShown = newShown;
  if (!newShown.visible || !newShown.title.includes('保存新账号')) {
    throw new Error(`save-new banner did not show: ${JSON.stringify(newShown)}`);
  }
  await page.locator('[data-subvault-dismiss]').click();
  await page.waitForTimeout(300);

  const updateBlocked = await submit('local-user', 'changed-secret-1');
  results.updateBlocked = updateBlocked;
  if (updateBlocked.visible) throw new Error('update banner shown although saveUpdate is off');

  await send({ type: 'SV_SET_SETTINGS', settings: { notify: { saveNew: false, saveUpdate: true } } });
  await page.waitForTimeout(300);
  const updateShown = await submit('local-user', 'changed-secret-123');
  results.updateShown = updateShown;
  if (!updateShown.visible || !updateShown.title.includes('更新登录密码')) {
    throw new Error(`update banner did not show: ${JSON.stringify(updateShown)}`);
  }
  await page.locator('[data-subvault-dismiss]').click();

  // Notify UI: toggling a checkbox persists.
  await options.click('button.nav-item[data-section="preferences"]');
  await options.click('#section-preferences .subtab[data-tab="notify"]');
  await options.waitForTimeout(300);
  const checkbox = options.locator('[data-notify="copy"]');
  if (await checkbox.count()) {
    const before = await checkbox.isChecked();
    await checkbox.click({ force: true });
    await options.waitForTimeout(400);
    const settings = await send({ type: 'SV_GET_SETTINGS' });
    results.notifyToggle = { before, after: settings.settings.notify.copy };
    if (results.notifyToggle.after === before) throw new Error('notify checkbox did not persist');
  } else {
    results.notifyToggle = 'checkbox not visible on this tab';
  }

  // Popup auto-lock countdown.
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 15, privacyShieldOnBlur: false } });
  const openPopup = async () => {
    const popup = await context.newPage();
    popup.on('pageerror', (e) => errors.push(`popup: ${e}`));
    await popup.addInitScript(() => {
      chrome.tabs.query = () =>
        Promise.resolve([{ id: 999, windowId: 1, active: true, url: 'http://example.com/' }]);
    });
    await popup.setViewportSize({ width: 382, height: 700 });
    await popup.goto(`chrome-extension://${extensionId}/src/popup/popup.html`);
    return popup;
  };
  let popup = await openPopup();
  await waitUntil(popup, () => {
    const el = document.getElementById('autoLockCountdown');
    return Boolean(el && !el.hidden && el.textContent.trim().length > 0);
  });
  results.countdown15 = await popup.locator('#autoLockCountdown').textContent();
  await popup.close();
  if (!/^空闲 \d{2}:\d{2} 后自动锁定$/.test(results.countdown15.trim())) {
    throw new Error(`countdown text unexpected: ${results.countdown15}`);
  }
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 0 } });
  popup = await openPopup();
  await waitUntil(popup, () => {
    const el = document.getElementById('autoLockCountdown');
    return Boolean(el && !el.hidden && el.textContent.trim().length > 0);
  });
  results.countdown0 = await popup.locator('#autoLockCountdown').textContent();
  await popup.close();
  if (!results.countdown0.includes('已关闭')) throw new Error(`countdown off text unexpected: ${results.countdown0}`);

  results.errors = errors;
  console.log(JSON.stringify(results, null, 2));
  if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
  console.log('PASS=true');
} finally {
  await context.close();
  server.close();
}
