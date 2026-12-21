// Batch-1 performance regressions:
//  1. content script stays idle on pages/frames without login fields and
//     wakes up when a login form appears later (SPA).
//  4. per-tab badge cache: badges stay correct for matching/non-matching tabs
//     across navigation, lock and unlock.
// (2 i18n incremental and 3 search debounce are covered by test-i18n-e2e /
//  test-language-e2e and the debounce check at the end of this script.)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'perf-batch1-data');
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const loginForm = `
  <form id="login">
    <label>Username <input name="username" autocomplete="username" /></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" /></label>
    <button type="submit">Sign in</button>
  </form>`;

const pages = {
  '/plain': '<!doctype html><html><body><h1>Just an article</h1><p>No login here.</p></body></html>',
  '/login': `<!doctype html><html><body>${loginForm}</body></html>`,
  '/late': `<!doctype html><html><body>
    <p>App shell</p><button id="show" type="button">Open sign-in</button>
    <div id="mount"></div>
    <script>
      document.getElementById('show').addEventListener('click', () => {
        document.getElementById('mount').innerHTML = ${JSON.stringify(loginForm)};
      });
    </script>
  </body></html>`,
  '/frame': `<!doctype html><html><body><p>Embedding page</p>
    <iframe id="plainFrame" src="/plain?frame=1" style="width:400px;height:120px"></iframe>
    <iframe id="loginFrame" src="/login?frame=1" style="width:500px;height:260px"></iframe>
  </body></html>`,
  '/spa': `<!doctype html><html><body>
    <p>Login shell</p><div id="app"></div>
    <script>
      setTimeout(() => {
        document.getElementById('app').innerHTML = ${JSON.stringify(loginForm)};
      }, 400);
    </script>
  </body></html>`,
};

const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const body = pages[url.pathname] || pages['/plain'];
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const PASSWORD = 'SubVault-Test-2026!Qm7#';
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

try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = worker.url().split('/')[2];
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await options.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  const send = (message) =>
    options.evaluate((msg) => chrome.runtime.sendMessage(msg), message);

  const setup = await send({ type: 'SV_SETUP', password: PASSWORD });
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
  const settings = await send({
    type: 'SV_SET_SETTINGS',
    settings: {
      lockOnSystemLock: false,
      lockOnSystemIdle: false,
      privacyShieldOnBlur: false,
      autoLockMinutes: 0,
      autoOpenOnFocus: false,
      autoFill: false,
    },
  });
  if (settings?.ok === false) throw new Error(`settings: ${settings.error}`);
  const added = await send({
    type: 'SV_ADD_ENTRY',
    entry: { host: '127.0.0.1', title: 'Perf login', username: 'alice', password: 'secret-value' },
  });
  if (!added?.ok) throw new Error(`add: ${added?.error}`);

  const badgeFor = (urlPart) =>
    options.evaluate(
      (needle) =>
        new Promise((resolve) => {
          chrome.tabs.query({ url: 'http://*/*' }, (tabs) => {
            const tab = tabs.find((item) => item.url && item.url.includes(needle));
            if (!tab) return resolve('__no_tab__');
            chrome.action.getBadgeText({ tabId: tab.id }, resolve);
          });
        }),
      urlPart,
    );
  const waitBadge = async (needle, expected, timeout = 5000) => {
    const started = Date.now();
    let last = '';
    while (Date.now() - started < timeout) {
      last = await badgeFor(needle);
      if (last === expected) return last;
      await options.waitForTimeout(100);
    }
    throw new Error(`badge for ${needle} expected ${JSON.stringify(expected)}, got ${JSON.stringify(last)}`);
  };

  // ---- 1a. plain page: no shadow UI built, content script stays idle ----
  const plain = await context.newPage();
  await plain.goto(`${base}/plain`);
  await plain.waitForTimeout(1500);
  const plainState = await plain.evaluate(() => ({
    root: Boolean(document.getElementById('subvault-ui-root')),
    bodyChildren: document.body.children.length,
  }));
  if (plainState.root) throw new Error('shadow UI should not be built on a page without login fields');

  // ---- 1b. SPA: form appears later, runtime activates from the observer ----
  const late = await context.newPage();
  await late.goto(`${base}/late`);
  await late.waitForTimeout(900);
  const lateBefore = await late.evaluate(() => Boolean(document.getElementById('subvault-ui-root')));
  if (lateBefore) throw new Error('shadow UI should not exist before the login form is mounted');
  await late.click('#show');
  await late.waitForFunction(() => Boolean(document.getElementById('subvault-ui-root')), null, {
    timeout: 5000,
  });
  await late.locator('input[name="username"]').click();
  await late.waitForTimeout(500);
  const lateTrigger = late.locator('[data-subvault-trigger]');
  await lateTrigger.waitFor({ state: 'visible', timeout: 8000 });
  await lateTrigger.click();
  await late.locator('[data-subvault-popover]').waitFor({ state: 'visible', timeout: 5000 });
  const lateAccounts = await late.locator('[data-subvault-account]').count();
  if (lateAccounts !== 1) throw new Error(`late login form did not get accounts: ${lateAccounts}`);

  // ---- 1c. SPA: form mounted by a timer without any click ----
  const spa = await context.newPage();
  await spa.goto(`${base}/spa`);
  await spa.waitForFunction(() => Boolean(document.getElementById('subvault-ui-root')), null, {
    timeout: 5000,
  });

  // ---- 1d. iframes: plain frame stays idle, login frame activates ----
  const framePage = await context.newPage();
  await framePage.goto(`${base}/frame`);
  await framePage.waitForTimeout(1800);
  const topRoot = await framePage.evaluate(() => Boolean(document.getElementById('subvault-ui-root')));
  if (topRoot) throw new Error('top frame without login fields should not build a UI');
  const plainFrame = framePage.frames().find((frame) => frame.url().includes('/plain?frame=1'));
  const loginFrame = framePage.frames().find((frame) => frame.url().includes('/login?frame=1'));
  if (!plainFrame || !loginFrame) throw new Error('test frames missing');
  const plainFrameRoot = await plainFrame.evaluate(() => Boolean(document.getElementById('subvault-ui-root')));
  if (plainFrameRoot) throw new Error('plain iframe should not build a UI');
  const loginFrameRoot = await loginFrame.evaluate(() => Boolean(document.getElementById('subvault-ui-root')));
  if (!loginFrameRoot) throw new Error('login iframe should build a UI');

  // ---- 4. badge per tab: count on matching host, empty on other host ----
  await waitBadge('/plain', '1');
  await waitBadge('/frame', '1');

  const otherHost = await context.newPage();
  await otherHost.goto(`http://localhost:${port}/plain`);
  await otherHost.waitForTimeout(600);
  const otherBadge = await badgeFor(`localhost:${port}`);
  if (otherBadge !== '') throw new Error(`non-matching host should have empty badge, got ${otherBadge}`);

  const locked = await send({ type: 'SV_LOCK' });
  if (locked?.ok === false) throw new Error(`lock: ${locked.error}`);
  await waitBadge('/plain', '锁');
  await waitBadge('/frame', '锁');

  const unlocked = await send({ type: 'SV_UNLOCK', password: PASSWORD });
  if (!unlocked?.ok) throw new Error(`unlock: ${unlocked?.error}`);
  await waitBadge('/plain', '1');
  await waitBadge('/frame', '1');
  const otherAfter = await badgeFor(`localhost:${port}`);
  if (otherAfter !== '') throw new Error(`non-matching host badge after unlock: ${otherAfter}`);

  // ---- 3. options search is debounced: a burst of input events renders once ----
  await options.click('[data-section="vault"]');
  await options.waitForTimeout(400);
  const burst = await options.evaluate(async () => {
    const input = document.getElementById('searchInput');
    const list = document.getElementById('vaultList') || document.querySelector('.vault-list') || document.getElementById('entries');
    if (!input || !list) return { error: 'search controls missing' };
    let renders = 0;
    const observer = new MutationObserver((records) => {
      if (records.some((record) => record.addedNodes.length > 0)) renders += 1;
    });
    observer.observe(list, { childList: true });
    const values = ['p', 'pe', 'per', 'perf', 'perf ', 'perf l'];
    for (const value of values) {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
    observer.disconnect();
    return { renders, finalValue: input.value, cards: list.children.length };
  });
  if (burst.error) throw new Error(burst.error);
  if (burst.renders > 1) throw new Error(`search input should be debounced, renders=${burst.renders}`);
  if (burst.cards !== 1) throw new Error(`filtered list should show 1 card, got ${burst.cards}`);

  console.log(
    JSON.stringify(
      {
        ok: true,
        plainPageUi: false,
        lateFormActivated: true,
        timerMountedFormActivated: true,
        plainIframeUi: false,
        loginIframeUi: true,
        badgeMatchUnlocked: '1',
        badgeOtherHost: '',
        badgeLocked: '锁',
        badgeAfterUnlock: '1',
        searchDebounceRenders: burst.renders,
      },
      null,
      2,
    ),
  );
} finally {
  await context.close();
  server.close();
}
