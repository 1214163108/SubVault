// A browser that already owns its own vault must be able to adopt the vault
// another browser published to the shared sync folder, and must never silently
// overwrite the other one with its own.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'sync-takeover-data');
const realDirs = [
  path.join(root, 'native-host', 'data'),
  path.join(root, 'dist', 'subvault-sync-host-1.0.0', 'data'),
  path.join(root, 'dist', 'native-host', 'data'),
];
for (const base of [process.env.LOCALAPPDATA, process.env.XDG_CONFIG_HOME, process.env.HOME]) {
  if (base) realDirs.push(path.join(base, 'SubVaultSync'));
}
if (process.env.SUBVAULT_SYNC_DIR) {
  throw new Error('test-sync-takeover must not be pointed at SUBVAULT_SYNC_DIR');
}
for (const dir of realDirs) {
  if (path.resolve(syncDir) === path.resolve(dir)) {
    throw new Error(`refusing to run against real host data dir: ${dir}`);
  }
}
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const PASSWORD_A = 'Vault-A-2026!Qm7#x';
const PASSWORD_B = 'Vault-B-2026!Zp4#y';
const statePath = path.join(syncDir, 'state.json');

async function openExtension(profile) {
  fs.rmSync(profile, { recursive: true, force: true });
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

const send = (page, message) => page.evaluate((m) => chrome.runtime.sendMessage(m), message);

const checks = {};
let a = null;
let b = null;
try {
  // 1. Browser A publishes vault A to the shared folder.
  a = await openExtension(path.join(root, '.tmp-host', 'takeover-profile-a'));
  const setupA = await send(a.page, { type: 'SV_SETUP', password: PASSWORD_A });
  if (!setupA?.ok) throw new Error(`A setup: ${setupA?.error}`);
  await send(a.page, {
    type: 'SV_ADD_ENTRY',
    entry: { host: 'example.com', title: 'A account', username: 'alice', password: 'alpha-secret' },
  });
  await a.page.waitForTimeout(2500);
  const hostA = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  checks.hostACreatedAt = Number(hostA?.vault?.createdAt) || 0;
  checks.hostABox = String(hostA?.vault?.box?.data || '');
  await a.context.close();
  a = null;

  // 2. Browser B already has its own vault and is locked.
  b = await openExtension(path.join(root, '.tmp-host', 'takeover-profile-b'));
  const setupB = await send(b.page, { type: 'SV_SETUP', password: PASSWORD_B });
  if (!setupB?.ok) throw new Error(`B setup: ${setupB?.error}`);
  await send(b.page, {
    type: 'SV_ADD_ENTRY',
    entry: { host: 'example.org', title: 'B account', username: 'bob', password: 'beta-secret' },
  });
  // Do not let B publish before it meets vault A.
  await send(b.page, { type: 'SV_SET_SETTINGS', settings: { syncTrigger: 'manual' } }).catch(() => {});
  fs.writeFileSync(statePath, JSON.stringify(hostA), 'utf8');
  await send(b.page, { type: 'SV_LOCK' });
  await b.page.reload();
  await b.page.waitForTimeout(1200);

  // 3. The unlock screen offers the takeover entry.
  const gate = await b.page.evaluate(() => {
    const box = document.getElementById('gateTakeoverBox');
    return { gateVisible: !document.getElementById('gateForm')?.hidden, takeoverHidden: box ? box.hidden : null };
  });
  checks.gateVisible = gate.gateVisible;
  checks.gateTakeoverVisible = gate.takeoverHidden === false;

  const info = await send(b.page, { type: 'SV_SYNC_REMOTE_INFO' });
  checks.remoteInfoDiffers = info?.differs === true;
  checks.remoteInfoLocalIdentity = Number(info?.localIdentity) || 0;
  checks.remoteInfoRemoteIdentity = Number(info?.remoteIdentity) || 0;

  // 4. A plain sync must refuse instead of overwriting vault A.
  const syncAttempt = await send(b.page, { type: 'SV_SYNC_NOW' }).catch((error) => ({ error: String(error?.message || error) }));
  checks.syncRefused = Boolean(syncAttempt?.error) || syncAttempt?.ok === false || syncAttempt?.lastErrorCode === 'vault_identity';
  const hostAfterRefusal = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  checks.hostStillVaultA = String(hostAfterRefusal?.vault?.box?.data || '') === checks.hostABox;

  // 5. The popup shows the same takeover entry while locked.
  const id = b.id;
  const popup = await b.context.newPage();
  await send(b.page, { type: 'SV_LOCK' });
  await popup.goto(`chrome-extension://${id}/src/popup/popup.html`);
  await popup.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  let popupTakeover = null;
  for (let i = 0; i < 12; i += 1) {
    popupTakeover = await popup.evaluate(() => {
      const box = document.getElementById('takeoverBox');
      return { hidden: box ? box.hidden : null, visible: !document.getElementById('lockedView')?.hidden };
    });
    if (popupTakeover.hidden === false) break;
    await popup.waitForTimeout(400);
  }
  checks.popupLockedVisible = popupTakeover?.visible === true;
  checks.popupTakeoverVisible = popupTakeover?.hidden === false;
  await popup.close();
  await send(b.page, { type: 'SV_UNLOCK', password: PASSWORD_A });

  // 6. Takeover replaces the local vault with vault A.
  const takeover = await send(b.page, { type: 'SV_SYNC_TAKEOVER', password: PASSWORD_A });
  checks.takeoverOk = takeover?.ok === true;
  checks.takeoverReplaced = takeover?.replaced === true;
  checks.takeoverPreviousEntries = Number(takeover?.previousEntries) || 0;
  checks.takeoverCount = Number(takeover?.count) || 0;

  const statusAfter = await send(b.page, { type: 'SV_GET_STATUS' });
  // Adopting from the lock screen unlocks with the adopted vault.
  checks.unlockedAfterTakeover = statusAfter?.locked === false;

  const unlockA = await send(b.page, { type: 'SV_UNLOCK', password: PASSWORD_A });
  checks.unlockWithVaultAPassword = unlockA?.ok === true;
  const entries = await send(b.page, { type: 'SV_LIST_ENTRIES' });
  const usernames = (entries?.entries || []).map((entry) => entry.username);
  checks.entriesAfterTakeover = usernames;
  checks.hasAlice = usernames.includes('alice');
  checks.lostBob = !usernames.includes('bob');

  // 7. The pre-takeover vault is still recoverable as a snapshot.
  const stored = await b.page.evaluate(() => new Promise((resolve) => {
    chrome.storage.local.get('webdavSnapshot', (value) => resolve(value?.webdavSnapshot || null));
  }));
  checks.snapshotAvailable = Boolean(stored?.blob?.box);
  checks.snapshotHoldsBob = Number(stored?.blob?.createdAt) > 0
    && Number(stored?.blob?.createdAt) !== checks.remoteInfoRemoteIdentity;
} finally {
  if (a) await a.context.close().catch(() => {});
  if (b) await b.context.close().catch(() => {});
}

const pass = checks.hostACreatedAt > 0
  && checks.gateVisible
  && checks.gateTakeoverVisible
  && checks.remoteInfoDiffers
  && checks.syncRefused
  && checks.hostStillVaultA
  && checks.takeoverOk
  && checks.takeoverReplaced
  && checks.unlockedAfterTakeover
  && checks.popupLockedVisible
  && checks.popupTakeoverVisible
  && checks.snapshotAvailable
  && checks.snapshotHoldsBob
  && checks.unlockWithVaultAPassword
  && checks.hasAlice
  && checks.lostBob;

console.log(JSON.stringify({ pass, checks }, null, 2));
if (!pass) process.exitCode = 1;
