// The host can silently fall back to a directory next to the exe (or to %TEMP%)
// when %LOCALAPPDATA%\SubVaultSync is not writable. Two browsers then read two
// different vaults and one of them fails to decrypt. The options page must say
// so instead of looking healthy.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'sync-datadir-data');
const realDirs = [
  path.join(root, 'native-host', 'data'),
  path.join(root, 'dist', 'native-host', 'data'),
];
for (const base of [process.env.LOCALAPPDATA, process.env.XDG_CONFIG_HOME, process.env.HOME]) {
  if (base) realDirs.push(path.join(base, 'SubVaultSync'));
}
if (process.env.SUBVAULT_SYNC_DIR) {
  throw new Error('test-sync-datadir must not be pointed at SUBVAULT_SYNC_DIR');
}
for (const dir of realDirs) {
  if (path.resolve(syncDir) === path.resolve(dir)) {
    throw new Error(`refusing to run against real host data dir: ${dir}`);
  }
}
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const PASSWORD = 'SubVault-Test-2026!Qm7#';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-datadir-'));
const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=-32000,-32000',
    '--window-size=900,900',
  ],
  env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
});
const pageErrors = [];
let result = { pass: false };

try {
  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 30000 });
  const extensionId = worker.url().split('/')[2];

  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  // Install the stub before any page script runs. The options page calls
  // refreshSyncCenter() on load and on section changes; a later real
  // response would render the real (healthy) host state over the stubbed
  // one and hide the warning again, so every SV_SYNC_STATUS must go
  // through this controllable stub.
  await page.addInitScript(() => {
    globalThis.__syncStub = null;
    // Background broadcasts carry the real host state; ignore them so the
    // stubbed responses are the only thing the page renders.
    try {
      Object.defineProperty(chrome.runtime, 'onMessage', {
        configurable: true,
        value: { addListener() {}, removeListener() {}, hasListener: () => false },
      });
    } catch {
      /* keep the real listener if the property is read-only */
    }
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, callback) => {
      const type = typeof message === 'string' ? message : message?.type;
      const stub = globalThis.__syncStub;
      (globalThis.__stubLog = globalThis.__stubLog || []).push(String(stub && stub.dataDirSource));
      if (type !== 'SV_SYNC_STATUS' || !stub) return original(message, callback);
      if (typeof callback === 'function') {
        callback(stub);
        return undefined;
      }
      return Promise.resolve(stub);
    };
  });
  await page.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await page.evaluate(
    (password) => chrome.runtime.sendMessage({ type: 'SV_SETUP', password }),
    PASSWORD,
  );
  // The window sits off-screen in these runs, so a blur raises the privacy
  // shield over the page and swallows the refresh clicks.
  await page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: { privacyShieldOnBlur: false, lockOnSystemLock: false, lockOnSystemIdle: false, autoLockMinutes: 0 },
    }),
  );
  await page.reload();
  await page.waitForSelector('#syncDataDirBox', { state: 'attached', timeout: 20000 });
  await page.evaluate(() => {
    const shield = document.getElementById('privacyShield');
    if (shield) shield.hidden = true;
  });

  result = await page.evaluate(async () => {
    const read = () => {
      const box = document.getElementById('syncDataDirBox');
      return { hidden: box.hidden, text: box.textContent.trim() };
    };
    // refreshSyncCenter() also waits on the WebDAV snapshot round trip, so poll
    // for the box to settle instead of sleeping a fixed amount.
    // Click refresh repeatedly until the box shows the expected marker and
    // stays that way for a full second. Renders can land out of order (each
    // refresh awaits a WebDAV round trip afterwards), so a single click
    // followed by a one-shot check is not reliable.
    const matches = (box, expectedHidden, marker) =>
      box.hidden === expectedHidden && (!marker || box.textContent.includes(marker));
    const refresh = async (expectedHidden, marker) => {
      const box = document.getElementById('syncDataDirBox');
      for (let attempt = 0; attempt < 10; attempt += 1) {
        document.getElementById('syncRefreshBtn').click();
        const deadline = Date.now() + 1200;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 120));
          if (matches(box, expectedHidden, marker)) break;
        }
        if (!matches(box, expectedHidden, marker)) continue;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (matches(box, expectedHidden, marker)) return true;
      }
      return false;
    };
    const base = {
      ok: true,
      available: true,
      exists: true,
      joined: true,
      state: 'synced',
    };

    globalThis.__syncStub = {
      ...base,
      dataDir: 'C:\\Users\\x\\AppData\\Local\\SubVaultSync\\host\\data',
      dataDirSource: 'exe',
      dataDirFallbackReason: 'C:\\Users\\x\\AppData\\Local\\SubVaultSync -> UnauthorizedAccessException',
    };
    await refresh(false, 'host\\data');
    const fallback = read();

    globalThis.__syncStub = {
      ...base,
      dataDir: 'C:\\Users\\x\\AppData\\Local\\SubVaultSync',
      dataDirSource: 'user',
      dataDirFallbackReason: '',
    };
    await refresh(true);
    const healthy = read();

    globalThis.__syncStub = {
      ...base,
      dataDir: 'C:\\Users\\x\\AppData\\Local\\Temp\\SubVaultSync',
      dataDirSource: 'temp',
      dataDirFallbackReason: 'no writable user dir',
    };
    await refresh(false, 'Temp');
    const tempFallback = read();

    // Windows 11 native-messaging failures look identical from the outside, so
    // the page keeps the raw browser error and the classified code visible.
    globalThis.__syncStub = {
      ...base,
      available: false,
      exists: false,
      joined: false,
      state: 'unavailable',
      dataDir: '',
      dataDirSource: '',
      dataDirFallbackReason: '',
      lastError: '浏览器没有找到本机同步宿主',
      lastErrorCode: 'host_not_found',
      lastErrorRaw: 'Specified native messaging host not found.',
      revision: 0,
    };
    await refresh(false);
    const diagnostics = (() => {
      const box = document.getElementById('syncDiagnostics');
      return {
        hidden: box.hidden,
        code: document.getElementById('syncDiagCode').textContent.trim(),
        raw: document.getElementById('syncDiagRaw').textContent.trim(),
      };
    })();

    globalThis.__syncStub = null;
    return {
      fallback,
      healthy,
      tempFallback,
      diagnostics,
      finalState: read(),
      stubCalls: (globalThis.__stubLog || []),
    };
  });

  result.pass =
    result.fallback.hidden === false &&
    result.fallback.text.includes('回退目录') &&
    result.fallback.text.includes('UnauthorizedAccessException') &&
    result.healthy.hidden === true &&
    result.tempFallback.hidden === false &&
    result.diagnostics.hidden === false &&
    result.diagnostics.code === 'host_not_found' &&
    result.diagnostics.raw.includes('Specified native messaging host not found') &&
    pageErrors.length === 0;
} catch (error) {
  result.error = error?.message || String(error);
} finally {
  await context.close();
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(syncDir, { recursive: true, force: true });
}

result.pageErrors = pageErrors;
console.log(JSON.stringify(result, null, 2));
process.exit(result.pass ? 0 : 1);
