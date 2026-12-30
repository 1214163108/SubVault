import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
fs.mkdirSync(path.join(root, '.tmp', 'screenshots'), { recursive: true });
const syncDir = path.join(root, '.tmp-host', 'settings-nav-data');
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const server = http.createServer((request, response) => {
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end('<!doctype html><html><body><p>ok</p></body></html>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const context = await chromium.launchPersistentContext('', {
  headless: false,
  env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=-32000,-32000',
    '--window-size=1100,900',
  ],
});

const result = { sections: {}, subtabs: {}, popup: {}, checks: {}, errors: [] };
try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = worker.url().split('/')[2];
  const page = await context.newPage();
  const base = `chrome-extension://${extensionId}/src/options/options.html`;
  await page.goto(base);
  // v2.9.0 opens an onboarding tab on a fresh install; it takes the foreground
  // and throttles this page, which makes full-page screenshots stall.
  for (const other of context.pages()) {
    if (other !== page) await other.close().catch(() => {});
  }
  await page.bringToFront();
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SETUP', password: 'SubVault-Test-2026!Qm7#' }),
  );
  await page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: {
        lockOnSystemLock: false,
        lockOnSystemIdle: false,
        autoLockMinutes: 0,
        privacyShieldOnBlur: false,
      },
    }),
  );
  await page.reload();
  await page.waitForTimeout(900);
  result.checks.vaultTitle = await page.locator('#pageTitle').innerText();

  const navSections = await page.$$eval('.nav-item', (items) =>
    items.map((item) => ({ section: item.dataset.section, text: item.innerText.trim() })),
  );
  result.checks.navCount = navSections.length;
  result.checks.navSections = navSections.map((item) => item.section);
  result.checks.navLabels = navSections.map((item) => item.text);

  const expectedSections = ['vault', 'fill', 'security', 'sync', 'transfer', 'preferences'];
  result.checks.navOrder =
    JSON.stringify(result.checks.navSections) === JSON.stringify(expectedSections);

  for (const section of expectedSections.slice(1)) {
    await page.click(`[data-section="${section}"]`);
    await page.waitForTimeout(250);
    const visible = await page.$$eval('.section', (items) =>
      items.filter((item) => !item.hidden).map((item) => item.id),
    );
    result.sections[section] = {
      visible,
      title: await page.locator('#pageTitle').innerText(),
      hash: await page.evaluate(() => location.hash),
      subtabs: await page.$$eval(`#section-${section} .subtab`, (items) =>
        items.map((item) => item.dataset.tab),
      ),
    };
  }

  result.checks.onlyOneSectionVisible = Object.values(result.sections).every(
    (entry) => entry.visible.length === 1,
  );
  result.checks.fillSubtabs = result.sections.fill.subtabs.join(',');
  result.checks.securitySubtabs = result.sections.security.subtabs.join(',');
  result.checks.syncSubtabs = result.sections.sync.subtabs.join(',');
  result.checks.transferSubtabs = result.sections.transfer.subtabs.join(',');
  result.checks.preferencesSubtabs = result.sections.preferences.subtabs.join(',');

  // Sub-tabs inside 填充与保存.
  await page.click('[data-section="fill"]');
  await page.waitForTimeout(200);
  const fillCards = { autofill: '#fillCard', prompts: '#promptsCard', generator: '#generatorCard', takeover: '#takeoverCard' };
  for (const [tab, card] of Object.entries(fillCards)) {
    await page.click(`#section-fill .subtab[data-tab="${tab}"]`);
    await page.waitForTimeout(200);
    const visiblePanels = await page.$$eval('#section-fill .tab-panel', (items) =>
      items.filter((item) => !item.hidden).map((item) => item.dataset.tabPanel),
    );
    result.subtabs[tab] = { visiblePanels, cardVisible: await page.locator(card).isVisible() };
  }
  result.checks.subtabsSwitchPanels = Object.entries(fillCards).every(
    ([tab, _]) => result.subtabs[tab].visiblePanels.length === 1 && result.subtabs[tab].visiblePanels[0] === tab,
  );
  result.checks.subtabCardsVisible = Object.values(result.subtabs).every((entry) => entry.cardVisible);
  result.checks.hashAfterSubtab = await page.evaluate(() => location.hash);

  // Sub-tab inside 安全.
  await page.click('[data-section="security"]');
  await page.waitForTimeout(250);
  await page.click('#section-security .subtab[data-tab="crypto"]');
  await page.waitForTimeout(250);
  result.checks.cryptoPanelVisible = await page.locator('#section-security .tab-panel[data-tab-panel="crypto"]').isVisible();
  result.checks.lockPanelHidden = !(await page.locator('#section-security .tab-panel[data-tab-panel="lock"]').isVisible());

  // Sync sub-tabs keep status mirror badges working.
  await page.click('[data-section="sync"]');
  await page.waitForTimeout(250);
  await page.click('#section-sync .subtab[data-tab="webdav"]');
  await page.waitForTimeout(250);
  result.checks.webdavPanelVisible = await page.locator('#section-sync .tab-panel[data-tab-panel="webdav"]').isVisible();

  // Deep link restores section + tab.
  await page.goto(`${base}#security/activity`);
  await page.waitForTimeout(900);
  result.checks.deepLinkSection = (await page.$$eval('.section', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.id),
  )).join(',');
  result.checks.deepLinkPanel = (await page.$$eval('#section-security .tab-panel', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.dataset.tabPanel),
  )).join(',');
  result.checks.deepLinkTitle = await page.locator('#pageTitle').innerText();
  result.checks.deepLinkNavActive = await page.locator('.nav-item.active').getAttribute('data-section');

  // Search shows matching cards across panels and sections.
  await page.fill('#settingsSearch', 'WebDAV');
  await page.waitForTimeout(350);
  result.checks.searchSyncVisible = await page.locator('#syncCard').isVisible();
  result.checks.searchSyncSectionVisible = await page.locator('#section-sync').isVisible();
  result.checks.searchSections = await page.$$eval('.section', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.id),
  );

  await page.fill('#settingsSearch', '找不到的设置xyz');
  await page.waitForTimeout(350);
  result.checks.emptySearchHidesAll = (await page.$$('.section:not([hidden])')).length === 0;

  await page.fill('#settingsSearch', '');
  await page.waitForTimeout(350);
  result.checks.clearSearchRestoresSection = (await page.$$('.section:not([hidden])')).length === 1;

  // PSL picker still enhanced inside 域名与站点.
  await page.click('[data-section="fill"]');
  await page.waitForTimeout(200);
  await page.click('#section-fill .subtab[data-tab="domains"]');
  await page.waitForTimeout(250);
  result.checks.pslPickerEnhanced = await page.locator('#pslFile').evaluate((input) =>
    input.classList.contains('file-native') && Boolean(input.nextElementSibling?.classList.contains('file-picker')),
  );
  result.checks.pslPickerButton = await page.locator('#pslFile + .file-picker .file-picker-btn').innerText();
  result.checks.pslPickerName = await page.locator('#pslFile + .file-picker .file-picker-name').innerText();

  // Language sample inside 外观与关于 / 语言与格式.
  await page.click('[data-section="preferences"]');
  await page.waitForTimeout(200);
  await page.click('#section-preferences .subtab[data-tab="language"]');
  await page.waitForTimeout(300);
  const before = await page.locator('#formatSample').innerText();
  result.checks.formatSampleBefore = before;
  result.checks.formatSamplePresent = before !== '—' && /\d/.test(before);
  result.checks.languageSelectVisible = await page.locator('#uiLanguageSelect').isVisible();

  await page.screenshot({ path: path.join(root, '.tmp', 'screenshots', 'settings-nav.png'), fullPage: true });

  // Popup three-tab layout.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/src/popup/popup.html`);
  await popup.waitForTimeout(800);
  result.popup.tabs = await popup.$$eval('.popup-tab', (items) => items.map((item) => item.innerText.trim()));
  result.popup.initialPanels = await popup.$$eval('.popup-panel', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.dataset.popupPanel),
  );
  await popup.click('.popup-tab[data-popup-tab="search"]');
  await popup.waitForTimeout(250);
  result.popup.searchPanels = await popup.$$eval('.popup-panel', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.dataset.popupPanel),
  );
  result.popup.searchFocus = await popup.evaluate(() => document.activeElement?.id || '');
  result.popup.searchHintVisible = await popup.locator('#searchHint').isVisible();
  await popup.fill('#vaultSearchInput', 'zzz-no-such-account');
  await popup.waitForTimeout(500);
  result.popup.searchEmptyVisible = await popup.locator('#searchEmpty').isVisible();
  await popup.click('.popup-tab[data-popup-tab="tools"]');
  await popup.waitForTimeout(250);
  result.popup.toolsPanels = await popup.$$eval('.popup-panel', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.dataset.popupPanel),
  );
  result.popup.quickGenVisible = await popup.locator('#quickGen').isVisible();
  result.popup.toolsHash = await popup.evaluate(() => location.hash);
  const measure = () =>
    popup.evaluate(() => {
      const rect = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
      };
      return {
        innerHeight,
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        tabs: rect('.popup-tabs'),
        quickGen: rect('#quickGen'),
        privacy: rect('.privacy-note'),
      };
    });
  result.popup.toolsLayout = await measure();
  await popup.click('.popup-tab[data-popup-tab="site"]');
  await popup.waitForTimeout(250);
  result.popup.siteLayout = await measure();
  await popup.screenshot({ path: path.join(root, '.tmp', 'screenshots', 'popup-tabs.png') });
  await popup.click('.popup-tab[data-popup-tab="tools"]');
  await popup.waitForTimeout(250);
  await popup.goto(`chrome-extension://${extensionId}/src/popup/popup.html#search`);
  await popup.waitForTimeout(800);
  result.popup.hashPanels = await popup.$$eval('.popup-panel', (items) =>
    items.filter((item) => !item.hidden).map((item) => item.dataset.popupPanel),
  );

  const layouts = [result.popup.toolsLayout, result.popup.siteLayout].filter(Boolean);
  result.checks.popupLayoutFits =
    layouts.length === 2 &&
    layouts.every(
      (l) => l.scrollWidth <= l.innerWidth && l.privacy.bottom <= l.innerHeight + 1 && l.tabs.bottom <= l.privacy.top,
    ) &&
    result.popup.toolsLayout.quickGen.bottom <= result.popup.toolsLayout.privacy.top;

  const expected = {
    navCount: 6,
    navOrder: true,
    vaultTitle: '账号库',
    onlyOneSectionVisible: true,
    fillSubtabs: 'autofill,prompts,domains,profiles,generator,takeover',
    securitySubtabs: 'lock,crypto,activity',
    syncSubtabs: 'local,webdav,localdir,s3',
    transferSubtabs: 'import,export,share,travel',
    preferencesSubtabs: 'appearance,language,notify,about',
    subtabsSwitchPanels: true,
    subtabCardsVisible: true,
    cryptoPanelVisible: true,
    lockPanelHidden: true,
    webdavPanelVisible: true,
    deepLinkSection: 'section-security',
    deepLinkPanel: 'activity',
    deepLinkNavActive: 'security',
    searchSyncVisible: true,
    searchSyncSectionVisible: true,
    emptySearchHidesAll: true,
    clearSearchRestoresSection: true,
    pslPickerEnhanced: true,
    pslPickerButton: '选择文件',
    pslPickerName: '未选择文件',
    formatSamplePresent: true,
    languageSelectVisible: true,
    popupLayoutFits: true,
  };
  const popupExpected = {
    tabs: '本站,搜索,工具',
    initialPanels: 'site',
    searchPanels: 'search',
    searchFocus: 'vaultSearchInput',
    searchHintVisible: true,
    searchEmptyVisible: true,
    toolsPanels: 'tools',
    quickGenVisible: true,
    toolsHash: '#tools',
    hashPanels: 'search',
  };
  const popupFlat = Object.fromEntries(
    Object.entries(result.popup).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value]),
  );
  result.checks.popup = Object.entries(popupExpected).every(([key, value]) => popupFlat[key] === value);
  result.pass =
    Object.entries(expected).every(([key, value]) => result.checks[key] === value) &&
    result.checks.popup === true;
} catch (error) {
  result.errors.push(String(error?.stack || error));
} finally {
  await context.close();
  server.close();
}

console.log(JSON.stringify(result, null, 2));
if (!result.pass) process.exit(1);
