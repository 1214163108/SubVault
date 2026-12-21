// E2E: "never lock" (-1) must keep the vault unlocked across a full browser
// restart (chrome.storage.session is wiped, the persistent copy in
// chrome.storage.local is used), while a manual lock or leaving "never lock"
// still requires unlocking after the restart.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const profileDir = path.join(root, '.tmp-host', 'never-lock-profile');
const syncDir = path.join(root, '.tmp-host', 'never-lock-sync-data');
fs.rmSync(profileDir, { recursive: true, force: true });
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(profileDir, { recursive: true });
fs.mkdirSync(syncDir, { recursive: true });

const PASSWORD = 'SubVault-Test-2026!Qm7#';

async function launch() {
  const context = await chromium.launchPersistentContext(profileDir, {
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
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  // Let the worker finish its boot (loadSession / scheduleAutoLock).
  await page.waitForTimeout(800);
  return { context, page };
}

const send = (page, message) => page.evaluate((m) => chrome.runtime.sendMessage(m), message);
const localKeys = (page) =>
  page.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    return Object.keys(all);
  });

let context;
try {
  // ---- 1. First launch: create the vault, select "never lock" ----
  let session = await launch();
  context = session.context;
  const setup = await send(session.page, { type: 'SV_SETUP', password: PASSWORD });
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
  await send(session.page, {
    type: 'SV_SET_SETTINGS',
    settings: { lockOnSystemLock: false, lockOnSystemIdle: false, autoLockMinutes: -1 },
  });
  let status = await send(session.page, { type: 'SV_GET_STATUS' });
  if (status.locked) throw new Error('should be unlocked right after selecting never lock');
  if (!(await localKeys(session.page)).includes('neverLockSession')) {
    throw new Error('neverLockSession copy missing in storage.local');
  }
  await context.close();
  console.log('step1: setup + never lock ok');

  // ---- 2. Browser restart: still unlocked ----
  session = await launch();
  context = session.context;
  status = await send(session.page, { type: 'SV_GET_STATUS' });
  if (status.locked) throw new Error('vault locked after browser restart with never lock');
  const sessionKeys = await session.page.evaluate(async () => Object.keys(await chrome.storage.session.get(null)));
  if (!sessionKeys.includes('session')) throw new Error('session key not reseeded after restart');
  // Vault content is actually readable (decrypted) without the password.
  const entries = await send(session.page, { type: 'SV_LIST_ENTRIES' });
  if (entries?.locked) throw new Error('SV_LIST_ENTRIES locked after restart with never lock');
  console.log('step2: still unlocked after restart, entries:', Array.isArray(entries?.entries) ? entries.entries.length : 'n/a');

  // ---- 3. Manual lock while never-lock is active: copy removed, locked after restart ----
  const locked = await send(session.page, { type: 'SV_LOCK' });
  if (!locked?.ok) throw new Error('manual lock failed');
  if ((await localKeys(session.page)).includes('neverLockSession')) {
    throw new Error('persistent copy not removed by manual lock');
  }
  await context.close();

  session = await launch();
  context = session.context;
  status = await send(session.page, { type: 'SV_GET_STATUS' });
  if (!status.locked) throw new Error('vault should stay locked after manual lock + restart');
  console.log('step3: manual lock survives restart');

  // ---- 4. Unlock again (never lock still selected) -> unlocked; leaving never-lock removes copy ----
  const unlock = await send(session.page, { type: 'SV_UNLOCK', password: PASSWORD });
  if (!unlock?.ok) throw new Error(`unlock: ${unlock?.error}`);
  if (!(await localKeys(session.page)).includes('neverLockSession')) {
    throw new Error('persistent copy not written on unlock with never lock');
  }
  await send(session.page, { type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 15 } });
  if ((await localKeys(session.page)).includes('neverLockSession')) {
    throw new Error('persistent copy not removed when leaving never lock');
  }
  await context.close();

  // ---- 5. Normal timed mode does NOT survive a browser restart ----
  session = await launch();
  context = session.context;
  status = await send(session.page, { type: 'SV_GET_STATUS' });
  if (!status.locked) throw new Error('vault should lock after restart in timed mode');
  console.log('step5: timed mode requires unlock after restart');

  console.log('NEVER-LOCK-RESTART-E2E PASS');
} finally {
  if (context) await context.close().catch(() => {});
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.rmSync(syncDir, { recursive: true, force: true });
}
