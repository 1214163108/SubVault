import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'lock-data');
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
  ],
});

try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extensionId = worker.url().split('/')[2];
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  const setup = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SETUP', password: 'SubVault-Test-2026!Qm7#' }),
  );
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
  await page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: { lockOnSystemLock: false, lockOnSystemIdle: false, privacyShieldOnBlur: false },
    }),
  );

  async function lockAlarm() {
    const alarms = await page.evaluate(() => chrome.alarms.getAll());
    return alarms.find((alarm) => alarm.name === 'subvault-lock-at') || null;
  }

  await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 1 } }),
  );
  await page.waitForTimeout(300);
  const oneMinute = await lockAlarm();
  if (!oneMinute) throw new Error('1-minute lock alarm missing');
  const oneDelta = oneMinute.scheduledTime - Date.now();
  if (oneDelta < 50_000 || oneDelta > 65_000) {
    throw new Error(`unexpected 1-minute alarm: ${oneDelta}`);
  }

  await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 5 } }),
  );
  await page.waitForTimeout(300);
  const fiveMinutes = await lockAlarm();
  if (!fiveMinutes) throw new Error('5-minute lock alarm missing');
  const fiveDelta = fiveMinutes.scheduledTime - Date.now();
  if (fiveDelta < 290_000 || fiveDelta > 305_000) {
    throw new Error(`unexpected 5-minute alarm: ${fiveDelta}`);
  }

  await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 0 } }),
  );
  await page.waitForTimeout(300);
  const never = await lockAlarm();
  if (never) throw new Error('lock alarm should be cleared when auto-lock is off');

  await page.waitForTimeout(65_000);
  const stillUnlocked = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_GET_STATUS' }),
  );
  if (stillUnlocked.locked) {
    throw new Error('vault locked even though auto-lock is off');
  }

  // Invalid negative values must be rejected; only -1 is the "never lock" sentinel.
  const badValue = await page.evaluate(() =>
    chrome.runtime
      .sendMessage({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: -2 } })
      .then((result) => result)
      .catch((error) => ({ ok: false, error: String(error?.message || error) })),
  );
  if (badValue?.ok !== false) throw new Error('autoLockMinutes -2 should be rejected');

  // ---- Never lock (-1): driven through the real options controls ----
  await page.click('[data-section="security"]');
  await page.waitForTimeout(300);
  const neverOption = await page.$eval('#autoLockSelect', (select) => ({
    has: [...select.options].some((option) => option.value === '-1'),
    label: [...select.options].find((option) => option.value === '-1')?.textContent?.trim() || '',
  }));
  if (!neverOption.has) throw new Error('never-lock option missing from select');
  if (!neverOption.label.includes('永不锁定')) {
    throw new Error(`unexpected never-lock label: ${neverOption.label}`);
  }

  await page.selectOption('#autoLockSelect', '-1');
  await page.waitForTimeout(500);
  const neverSettings = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_GET_SETTINGS' }),
  );
  if (neverSettings?.settings?.autoLockMinutes !== -1) {
    throw new Error(`never-lock did not persist: ${neverSettings?.settings?.autoLockMinutes}`);
  }
  const neverAlarm = await lockAlarm();
  if (neverAlarm) throw new Error('lock alarm should be cleared when never-lock is selected');

  const neverControls = await page.evaluate(() => {
    const lock = document.getElementById('lockOnSystemLockToggle');
    const idle = document.getElementById('lockOnSystemIdleToggle');
    return {
      lockDisabled: Boolean(lock?.disabled),
      idleDisabled: Boolean(idle?.disabled),
      lockRowDisabled: Boolean(lock?.closest('.switch-row')?.classList.contains('is-disabled')),
      idleRowDisabled: Boolean(idle?.closest('.switch-row')?.classList.contains('is-disabled')),
      note: document.querySelector('.auto-lock-note')?.textContent || '',
      selectValue: document.getElementById('autoLockSelect')?.value,
    };
  });
  if (
    !neverControls.lockDisabled ||
    !neverControls.idleDisabled ||
    !neverControls.lockRowDisabled ||
    !neverControls.idleRowDisabled
  ) {
    throw new Error(`system lock/idle switches should be disabled for never-lock: ${JSON.stringify(neverControls)}`);
  }
  if (!neverControls.note.includes('永不锁定')) {
    throw new Error(`never-lock note missing: ${neverControls.note}`);
  }
  if (neverControls.selectValue !== '-1') {
    throw new Error(`select did not stay on never-lock: ${neverControls.selectValue}`);
  }

  // While never-lock is active the vault must stay unlocked well past the old
  // 1-minute deadline even with the system lock/idle switches enabled in storage.
  await page.evaluate(() => {
    window.__lockDebug = [];
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.settings) {
        window.__lockDebug.push({
          t: Date.now(),
          old: changes.settings.oldValue?.autoLockMinutes,
          now: changes.settings.newValue?.autoLockMinutes,
          oldL: changes.settings.oldValue?.lockOnSystemLock,
          newL: changes.settings.newValue?.lockOnSystemLock,
        });
      }
    });
  });
  await page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_SET_SETTINGS',
      settings: { lockOnSystemLock: true, lockOnSystemIdle: true },
    }),
  );
  await page.waitForTimeout(65_000);
  const neverStatus = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_GET_STATUS' }),
  );
  if (neverStatus.locked) throw new Error('vault locked even though never-lock is selected');
  if (await lockAlarm()) throw new Error('lock alarm appeared while never-lock is active');
  const neverControlsAfter = await page.evaluate(() => ({
    lockDisabled: Boolean(document.getElementById('lockOnSystemLockToggle')?.disabled),
    idleDisabled: Boolean(document.getElementById('lockOnSystemIdleToggle')?.disabled),
  }));
  if (!neverControlsAfter.lockDisabled || !neverControlsAfter.idleDisabled) {
    const dbg = await page.evaluate(async () => {
      const stored = await chrome.storage.local.get('settings');
      const current = await chrome.runtime.sendMessage({ type: 'SV_GET_SETTINGS' });
      return {
        storedMinutes: stored.settings?.autoLockMinutes,
        currentMinutes: current?.settings?.autoLockMinutes,
        selectValue: document.getElementById('autoLockSelect')?.value,
        changes: window.__lockDebug,
      };
    });
    throw new Error(`system switches re-enabled while never-lock is active: ${JSON.stringify(dbg)}`);
  }

  // Switching back to a timed value re-enables the system switches and re-arms the alarm.
  await page.selectOption('#autoLockSelect', '15');
  await page.waitForTimeout(500);
  const timedControls = await page.evaluate(() => ({
    lockDisabled: Boolean(document.getElementById('lockOnSystemLockToggle')?.disabled),
    idleDisabled: Boolean(document.getElementById('lockOnSystemIdleToggle')?.disabled),
    note: document.querySelector('.auto-lock-note')?.textContent || '',
  }));
  if (timedControls.lockDisabled || timedControls.idleDisabled) {
    throw new Error('system switches should be enabled again after leaving never-lock');
  }
  if (timedControls.note.includes('永不锁定')) {
    throw new Error('never-lock note should be replaced after leaving never-lock');
  }
  const fifteenAlarm = await lockAlarm();
  if (!fifteenAlarm) throw new Error('15-minute lock alarm missing after leaving never-lock');
  const fifteenDelta = fifteenAlarm.scheduledTime - Date.now();
  if (fifteenDelta < 890_000 || fifteenDelta > 905_000) {
    throw new Error(`unexpected 15-minute alarm: ${fifteenDelta}`);
  }

  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_LOCK' }));
  const locked = await page.evaluate(() => chrome.runtime.sendMessage({ type: 'SV_GET_STATUS' }));
  if (!locked.locked) throw new Error('manual lock did not lock');

  console.log(
    JSON.stringify(
      {
        ok: true,
        oneMinuteDelta: Math.round(oneDelta / 1000),
        fiveMinuteDelta: Math.round(fiveDelta / 1000),
        autoLockOffCleared: true,
        autoLockOffHeld65s: !stillUnlocked.locked,
        neverLockAlarmCleared: true,
        neverLockHeld65s: !neverStatus.locked,
        neverLockSwitchesDisabled: true,
        invalidNegativeRejected: true,
        fifteenMinuteDelta: Math.round(fifteenDelta / 1000),
        manualLocked: locked.locked,
      },
      null,
      2,
    ),
  );
} finally {
  await context.close();
}
