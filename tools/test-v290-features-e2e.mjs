// E2E for v2.9.0 additions: one-click copy of every login under a site to a
// new address, per-entry match detection, custom fields, passphrase
// generation, popup quick copy buttons / search shortcut, and the editable
// save-prompt preview. Run: node tools/test-v290-features-e2e.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'v290-features-data');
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
const expect = (condition, message) => {
  if (!condition) throw new Error(message);
};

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
  await addEntry({ host: 'example.com', title: 'Example Alice', username: 'alice', password: 'alice-pw-1' });
  await addEntry({ host: 'example.com', title: 'Example Bob', username: 'bob', password: 'bob-pw-2' });
  await addEntry({ host: 'other.org', title: 'Other Carol', username: 'carol', password: 'carol-pw-3' });
  await addEntry({ kind: 'note', title: 'Recovery codes', notes: 'abc123', host: '' });
  await addEntry({
    host: 'exact.example.net',
    title: 'Exact only',
    username: 'exact-user',
    password: 'exact-pw',
    matchDetection: 'exact',
    url: 'https://exact.example.net/login',
  });
  await addEntry({
    host: 'fields.example.net',
    title: 'Fields',
    username: 'fu',
    password: 'fp',
    customFields: [
      { label: '站点', value: 'https://x.test', type: 'url' },
      { label: '到期', value: '2027-01-01', type: 'date' },
      { label: 'OTP', value: 'JBSWY3DPEHPK3PXP', type: 'otp' },
    ],
  });

  // 1. matchDetection: exact only matches its own host, default shares parent domain.
  const usernamesFor = async (host) => {
    const result = await send({ type: 'SV_GET_MATCHES', host });
    return (result?.matches || []).map((m) => m.username);
  };
  const defaultParent = await usernamesFor('sub.example.com');
  results.defaultParent = defaultParent;
  expect(defaultParent.includes('alice') && defaultParent.includes('bob'), 'default parent-domain sharing broken');
  const exactOwn = (await send({
    type: 'SV_GET_MATCHES',
    host: 'exact.example.net',
    url: 'https://exact.example.net/login',
  })).matches.map((m) => m.username);
  const exactSub = (await send({
    type: 'SV_GET_MATCHES',
    host: 'sub.exact.example.net',
    url: 'https://sub.exact.example.net/login',
  })).matches.map((m) => m.username);
  results.exactOwn = exactOwn;
  results.exactSub = exactSub;
  expect(exactOwn.includes('exact-user'), 'exact entry should match its own host');
  expect(!exactSub.includes('exact-user'), 'exact entry must not match subdomains');

  // 2. Custom fields survive storage.
  const all = await send({ type: 'SV_GET_ALL_SECRETS' });
  const fieldsEntry = (all?.entries || []).find((e) => e.username === 'fu');
  results.customFieldTypes = (fieldsEntry?.customFields || []).map((f) => f.type);
  expect(
    fieldsEntry &&
      fieldsEntry.customFields.length === 3 &&
      fieldsEntry.customFields[0].type === 'url' &&
      fieldsEntry.customFields[1].type === 'date' &&
      fieldsEntry.customFields[2].type === 'otp',
    'custom field types were not preserved',
  );

  // 3. One-click copy of every login under a site to a new address.
  const dry = await send({
    type: 'SV_COPY_SITE_ENTRIES',
    sourceHost: 'example.com',
    target: 'https://new.example.org',
    dryRun: true,
  });
  results.copyDry = dry;
  expect(dry?.ok && dry.matched === 2, `copy dry-run expected 2, got ${JSON.stringify(dry)}`);
  const real = await send({
    type: 'SV_COPY_SITE_ENTRIES',
    sourceHost: 'example.com',
    target: 'https://new.example.org',
  });
  results.copyReal = real;
  expect(real?.ok && real.copied === 2 && real.skipped === 0, `copy expected 2 copied, got ${JSON.stringify(real)}`);
  const afterCopy = (await send({ type: 'SV_GET_ALL_SECRETS' })).entries.filter(
    (e) => e.host === 'new.example.org',
  );
  results.copiedAccounts = afterCopy.map((e) => `${e.username}:${e.password}`).sort();
  expect(
    afterCopy.length === 2 &&
      afterCopy.some((e) => e.username === 'alice' && e.password === 'alice-pw-1') &&
      afterCopy.some((e) => e.username === 'bob' && e.password === 'bob-pw-2'),
    'copied entries did not keep usernames/passwords',
  );
  const again = await send({
    type: 'SV_COPY_SITE_ENTRIES',
    sourceHost: 'example.com',
    target: 'https://new.example.org',
  });
  results.copyAgain = again;
  expect(again?.ok && again.copied === 0 && again.skipped === 2, `repeat copy should skip duplicates, got ${JSON.stringify(again)}`);
  const same = await send({
    type: 'SV_COPY_SITE_ENTRIES',
    sourceHost: 'example.com',
    target: 'https://example.com/',
  });
  results.copySame = same?.error || '';
  expect(!same?.ok && /相同/.test(same?.error || ''), `same-address copy should be rejected, got ${JSON.stringify(same)}`);

  // 4. Passphrase generation.
  const phrase = await send({
    type: 'SV_GENERATE_PASSWORD',
    options: { mode: 'passphrase', words: 6, separator: '-', capitalize: false, includeNumber: false },
  });
  results.passphrase = phrase;
  expect(
    phrase?.mode === 'passphrase' &&
      phrase.password.split('-').length === 6 &&
      Math.abs(Number(phrase.entropyBits) - 66) < 0.01,
    `passphrase generation unexpected: ${JSON.stringify(phrase)}`,
  );

  // 5. Options page onboarding card state.
  await options.reload();
  await waitUntil(options, () => Boolean(document.querySelector('#vaultList')));
  await options.waitForTimeout(400);
  results.onboardingCard = await options.evaluate(() => {
    const el = document.querySelector('#onboardingCard');
    return Boolean(el) && !el.hidden;
  });

  // 6. Popup: quick copy buttons, side panel button, search shortcut.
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
  await waitUntil(popup, () => document.querySelectorAll('#matchList .entry-row').length >= 2);
  results.popupQuickCopyButtons = await popup.evaluate(() => ({
    user: document.querySelectorAll('#matchList button[title="复制用户名"]').length,
    pass: document.querySelectorAll('#matchList button[title="复制密码"]').length,
    sidePanel: Boolean(document.querySelector('#sidePanelBtn')) && !document.querySelector('#sidePanelBtn').hidden,
  }));
  expect(results.popupQuickCopyButtons.user >= 2 && results.popupQuickCopyButtons.pass >= 2, 'quick copy buttons missing');
  // "/" focuses the search tab.
  await popup.locator('body').click({ position: { x: 5, y: 5 } });
  await popup.keyboard.press('/');
  await waitUntil(popup, () => document.activeElement?.id === 'vaultSearchInput');
  results.slashFocused = true;
  // Ctrl+K also focuses it, even from another tab.
  await popup.locator('.popup-tab[data-popup-tab="site"]').click();
  await popup.keyboard.press('Control+k');
  await waitUntil(popup, () => document.activeElement?.id === 'vaultSearchInput');
  results.ctrlKFocused = true;
  // Search returns matches across the vault.
  await popup.fill('#vaultSearchInput', 'alice');
  await waitUntil(popup, () => document.querySelectorAll('#searchResults .entry-row').length >= 1);
  results.searchUsers = await popup.evaluate(() =>
    [...document.querySelectorAll('#searchResults .entry-row .entry-user')].map((n) => n.textContent.trim()),
  );
  expect(results.searchUsers.includes('alice'), `search did not find alice: ${JSON.stringify(results.searchUsers)}`);
  // Clicking the password copy button reports success.
  await popup.locator('.popup-tab[data-popup-tab="site"]').click();
  await popup.locator('#matchList .entry-row').first().locator('button[title="复制密码"]').click();
  await waitUntil(popup, () => /已复制|复制失败/.test(document.body.innerText), 5000);
  results.copyToast = await popup.evaluate(() => {
    const text = document.body.innerText;
    return /密码已复制/.test(text) ? '密码已复制' : text.includes('复制失败') ? '复制失败' : 'other';
  });
  expect(results.copyToast === '密码已复制', `copy toast unexpected: ${results.copyToast}`);
  await popup.close();

  // 7. Save prompt preview is editable before saving.
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`page: ${e}`));
  await page.goto(`http://127.0.0.1:${port}/login`);
  await page.waitForTimeout(800);
  await page.fill('input[name="username"]', 'preview-user');
  await page.fill('input[name="password"]', 'preview-secret');
  await page.click('button[type="submit"]');
  await waitUntil(page, () => {
    const host = document.querySelector('#subvault-ui-root');
    const banner = host?.shadowRoot?.querySelector('[data-subvault-save-banner]');
    return Boolean(banner && !banner.hidden);
  }, 10000);
  await page.evaluate(() => {
    const root = document.querySelector('#subvault-ui-root').shadowRoot;
    root.querySelector('.sv-edit-toggle').click();
  });
  await page.evaluate(() => {
    const root = document.querySelector('#subvault-ui-root').shadowRoot;
    const input = root.querySelector('[data-subvault-edit-title]');
    input.value = 'Edited Login';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => {
    const root = document.querySelector('#subvault-ui-root').shadowRoot;
    root.querySelector('[data-subvault-save]').click();
  });
  let edited = null;
  for (let i = 0; i < 60 && !edited; i += 1) {
    const list = await send({ type: 'SV_LIST_ENTRIES' });
    edited = (list?.entries || []).find((e) => e.title === 'Edited Login');
    if (!edited) await page.waitForTimeout(200);
  }
  results.editedEntry = edited ? { title: edited.title, username: edited.username, host: edited.host } : null;
  expect(edited && edited.username === 'preview-user', 'edited title was not saved');
  await page.close();

  results.errors = errors;
  console.log(JSON.stringify(results, null, 2));
  if (errors.length) throw new Error(`page errors: ${errors.join('; ')}`);
  console.log('PASS=true');
} finally {
  await context.close();
  server.close();
}
