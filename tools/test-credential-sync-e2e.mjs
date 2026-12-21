import { chromium } from 'playwright';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const root = path.resolve('.');
const iterations = Number(process.argv[2] || 3);

const password = 'SubVault-Test-2026!Qm7#';
const nextPassword = 'Zt7#Qm2vLp9@Rt4xWn6!';
const keyFile = Buffer.from('subvault-key-file-content-v1').toString('base64');
const wrongFile = Buffer.from('not-the-right-key-file').toString('base64');

let failed = 0;
for (let run = 1; run <= iterations; run++) {
  const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subvault-kf-'));
  const context = await chromium.launchPersistentContext('', {
    headless: false,
    env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
    args: [
      `--disable-extensions-except=${root}`,
      `--load-extension=${root}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  const extensionId = worker.url().split('/')[2];
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  const send = (type, payload = {}) =>
    page.evaluate(([type, payload]) => chrome.runtime.sendMessage({ type, ...payload }), [type, payload]);
  const noIdle = () => send('SV_SET_SETTINGS', { settings: { lockOnSystemLock: false, lockOnSystemIdle: false, autoLockMinutes: 0 } });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    await send('SV_SETUP', { password, keyFileBase64: keyFile });
    await noIdle();
    await send('SV_LOCK');
    const noFile = await send('SV_UNLOCK', { password });
    const wrong = await send('SV_UNLOCK', { password, keyFileBase64: wrongFile });
    const withFile = await send('SV_UNLOCK', { password, keyFileBase64: keyFile });
    const changed = await send('SV_CHANGE_MASTER', { currentPassword: password, newPassword: nextPassword, keyFileBase64: keyFile });
    await sleep(1500); // let the realtime sync push land on the host
    await send('SV_LOCK');
    const oldPw = await send('SV_UNLOCK', { password, keyFileBase64: keyFile });
    const newPw = await send('SV_UNLOCK', { password: nextPassword, keyFileBase64: keyFile });
    const disabled = await send('SV_SET_KEY_FILE', { password: nextPassword, currentKeyFileBase64: keyFile, newKeyFileBase64: '' });
    await sleep(1500); // let the sync push after disabling the key file land
    await send('SV_LOCK');
    const finalUnlock = await send('SV_UNLOCK', { password: nextPassword });
    const pass = noFile.ok === false && wrong.ok === false && withFile.ok === true && changed.ok === true
      && oldPw.ok === false && newPw.ok === true && disabled.ok === true && finalUnlock.ok === true;
    if (!pass) failed += 1;
    console.log(`RUN ${run} ${pass ? 'PASS' : 'FAIL'} noFile=${noFile.ok} wrong=${wrong.ok} withFile=${withFile.ok} changed=${changed.ok} oldPw=${oldPw.ok} newPw=${newPw.ok} disabled=${disabled.ok} final=${finalUnlock.ok}`);
    if (!pass) {
      console.log('  errors:', JSON.stringify({ noFile: noFile.error, wrong: wrong.error, changed: changed.error, oldPw: oldPw.error, newPw: newPw.error, disabled: disabled.error, final: finalUnlock.error }));
    }
  } catch (error) {
    failed += 1;
    console.log(`RUN ${run} ERROR`, error.message);
  }
  await context.close();
  try { fs.rmSync(syncDir, { recursive: true, force: true }); } catch {}
}
console.log(`RESULT ${iterations - failed}/${iterations} passed`);
console.log(JSON.stringify({ pass: failed === 0, passed: iterations - failed, iterations }));
process.exit(failed ? 1 : 0);
