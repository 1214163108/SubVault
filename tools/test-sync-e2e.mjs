import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'sync-e2e-data');

// Never touch a real host data directory. The host stores the live vault in
// <host dir>/data (or %LOCALAPPDATA%\SubVaultSync); a test that wipes those
// destroys the user's synced passwords.
const realDirs = [
  path.join(root, 'native-host', 'data'),
  path.join(root, 'dist', 'subvault-sync-host-1.0.0', 'data'),
  path.join(root, 'dist', 'native-host', 'data'),
];
// The host now keeps its vault in a stable per-user folder, so guard that too.
for (const base of [process.env.LOCALAPPDATA, process.env.XDG_CONFIG_HOME, process.env.HOME]) {
  if (base) realDirs.push(path.join(base, 'SubVaultSync'));
}
if (process.env.SUBVAULT_SYNC_DIR) {
  throw new Error('test-sync-e2e must not be pointed at SUBVAULT_SYNC_DIR');
}
for (const dir of realDirs) {
  if (path.resolve(syncDir) === path.resolve(dir)) {
    throw new Error(`refusing to run against real host data dir: ${dir}`);
  }
}
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

async function openExtension(profile) {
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
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const id = worker.url().split('/')[2];
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/src/options/options.html`);
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  return { context, page, id };
}

const profileA = path.join(root, '.tmp-host', 'profile-a');
const profileB = path.join(root, '.tmp-host', 'profile-b');
for (const dir of [profileA, profileB]) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (error) {
    console.warn(`stale profile could not be removed for ${dir}: ${error.message}`);
  }
}

let a;
let b;
// Every browser opened mid-test is tracked so a failure cannot leak a running
// Chromium that keeps the profile directory locked for the next run.
const extraContexts = [];
try {
  a = await openExtension(profileA);
  const setupA = await a.page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SETUP', password: 'SubVault-Test-2026!Qm7#' }),
  );
  if (!setupA?.ok) throw new Error(`A setup: ${setupA?.error}`);
  // The privacy shield appears whenever the page loses focus, which makes the
  // import-gate clicks below flaky; these tests never rely on it. Chromium also
  // reports this offscreen window as idle/locked, which would lock the vault and
  // stop it from publishing, so the idle and auto-lock paths are disabled too.
  await a.page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: {
        privacyShieldOnBlur: false,
        lockOnSystemLock: false,
        lockOnSystemIdle: false,
        autoLockMinutes: 0,
      },
    }),
  );
  await a.page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_ADD_ENTRY',
      entry: {
        host: 'example.com',
        title: 'A account',
        username: 'alice',
        password: 'alpha-secret',
      },
    }),
  );
  await a.page.waitForTimeout(1200);
  const statusA = await a.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }));
  await a.context.close();
  a = null;

  b = await openExtension(profileB);
  await b.page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: { lockOnSystemLock: false, lockOnSystemIdle: false, autoLockMinutes: 0 },
    }),
  );
  await b.page.waitForSelector('#gateImportPrompt:not([hidden])', { timeout: 10000 });
  fs.mkdirSync(path.join(root, '.tmp', 'screenshots'), { recursive: true });
  await b.page.screenshot({ path: path.join(root, '.tmp', 'screenshots', 'sync-import-gate.png') });

  const popup = await b.context.newPage();
  await popup.setViewportSize({ width: 382, height: 600 });
  await popup.goto(`chrome-extension://${b.id}/src/popup/popup.html`);
  await popup.waitForSelector('#syncImportPrompt:not([hidden])', { timeout: 10000 });
  await popup.screenshot({ path: path.join(root, '.tmp', 'screenshots', 'popup-sync-import.png') });
  await popup.close();

  await b.page.evaluate(() => {
    const shield = document.getElementById('privacyShield');
    if (shield) shield.hidden = true;
  });
  await b.page.click('#gateImportChoose');
  await b.page.evaluate(() => {
    const shield = document.getElementById('privacyShield');
    if (shield) shield.hidden = true;
  });
  await b.page.fill('#gateImportPassword', 'SubVault-Test-2026!Qm7#');
  await b.page.click('#gateImportBtn');
  await b.page.waitForSelector('#gate', { state: 'hidden', timeout: 15000 });
  await b.page.waitForTimeout(300);

  const statusB = await b.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }));
  if (!statusB.exists) throw new Error('B did not see the host vault');

  const before = { entries: [] };
  const after = await b.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }));

  const a2 = await openExtension(profileA);
  extraContexts.push(a2.context);
  const unlockA = await a2.page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_UNLOCK', password: 'SubVault-Test-2026!Qm7#' }),
  );
  if (!unlockA?.ok) throw new Error(`A unlock: ${unlockA?.error}`);
  await a2.page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_ADD_ENTRY',
      entry: {
        host: 'example.com',
        title: 'Live from A',
        username: 'bob',
        password: 'live-secret',
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const live = await b.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }));
  await a2.context.close();

  if (!live.entries?.some((entry) => entry.username === 'bob')) {
    const dbg = await b.page.evaluate(async () => ({
      status: await chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }),
      settings: (await chrome.runtime.sendMessage({ type: 'SV_GET_SETTINGS' }))?.settings,
    }));
    console.log('LIVE_DEBUG', JSON.stringify(dbg));
    throw new Error('B did not receive the live update from A');
  }

  const a3 = await openExtension(profileA);
  extraContexts.push(a3.context);
  const unlockA3 = await a3.page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_UNLOCK', password: 'SubVault-Test-2026!Qm7#' }),
  );
  if (!unlockA3?.ok) throw new Error(`A3 unlock: ${unlockA3?.error}`);
  const addCarol = await a3.page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_ADD_ENTRY',
      entry: {
        host: 'example.com',
        title: 'After restart',
        username: 'carol',
        password: 'restart-secret',
      },
    }),
  );
  // Wait until A has actually pushed carol to the host (bob's push bumped the
  // host revision by one, carol's push must bump it once more); closing A on
  // a fixed timer raced the push and left B with nothing to pull.
  let carolRevision = 0;
  let carolStatus = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    carolStatus = await a3.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }));
    carolRevision = Number(carolStatus?.revision) || 0;
    if (carolRevision > Number(statusB.revision || 0) + 1) break;
  }
  if (carolRevision <= Number(statusB.revision || 0) + 1) {
    const dbg = await a3.page.evaluate(async () => ({
      status: await chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }),
      entries: (await chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }))?.entries?.map((e) => e.username),
    }));
    console.log('CAROL_DEBUG', JSON.stringify({ addCarol, carolStatus, statusB, dbg }));
    throw new Error(`A did not push the post-restart entry to the host (revision ${carolRevision})`);
  }
  await a3.context.close();

  const cdp = await b.context.newCDPSession(b.page);
  await cdp.send('ServiceWorker.enable').catch(() => {});
  await cdp.send('ServiceWorker.stopAllWorkers').catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  const restartSync = await b.page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SYNC_NOW' }).catch((error) => ({ error: String(error) })),
  );
  let afterRestart = { entries: [] };
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    afterRestart = await b.page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }));
    if (afterRestart.entries?.some((entry) => entry.username === 'carol')) break;
    await b.page.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'SV_SYNC_NOW' }).catch(() => {}),
    );
  }
  if (!afterRestart.entries?.some((entry) => entry.username === 'carol')) {
    const debug = await b.page.evaluate(async () => ({
      status: await chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' }),
      entries: (await chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }))?.entries?.length,
    }));
    console.log('RESTART_DEBUG', JSON.stringify({ restartSync, debug }));
    throw new Error('B did not recover the missed update after service worker restart');
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        extensionId: b.id,
        hostRevisionA: statusA.revision,
        hostExistsForB: statusB.exists,
        beforeCount: before.entries?.length || 0,
        afterCount: after.entries?.length || 0,
        liveCount: live.entries?.length || 0,
        restartCount: afterRestart.entries?.length || 0,
        username: after.entries?.[0]?.username,
        liveUsername: 'bob',
        restartUsername: 'carol',
      },
      null,
      2,
    ),
  );
} finally {
  for (const context of extraContexts) {
    try {
      await context.close();
    } catch {
      /* already closed */
    }
  }
  if (a) await a.context.close();
  if (b) await b.context.close();
  // Windows may keep profile files locked for a moment after Chromium exits.
  for (const dir of [profileA, profileB]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (error) {
      console.warn(`cleanup skipped for ${dir}: ${error.message}`);
    }
  }
}
