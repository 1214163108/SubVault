import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

// Regression: importing a real Chrome password CSV after first-run setup used to
// download the pre-import snapshot and then throw
// "TypeError: Cannot read properties of undefined (reading 'filter')",
// importing nothing. Covers both "select all" and a partial selection.

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'csv-import-data');
const csvPath = path.join(root, '.tmp', 'chrome-passwords.csv');
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });
fs.mkdirSync(path.dirname(csvPath), { recursive: true });
// Byte-for-byte shape of a Chrome "Export passwords" file: UTF-8 BOM, CRLF.
fs.writeFileSync(
  csvPath,
  '\uFEFFname,url,username,password,note\r\n' +
    'example.com,https://example.com/login,alice@example.com,Passw0rd!alpha,\r\n' +
    'mail.example.com,https://mail.example.com/,bob@example.com,Passw0rd!beta,my note\r\n' +
    'github.com,https://github.com/login,carol,Passw0rd!gamma,\r\n',
  'utf8',
);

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
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const downloads = [];
  page.on('download', (download) => downloads.push(download.suggestedFilename()));

  await page.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
  const setup = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_SETUP', password: 'SubVault-Test-2026!Qm7#' }),
  );
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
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
  await page.locator('#gate').waitFor({ state: 'hidden', timeout: 15000 });
  await page.locator('[data-section="transfer"]').click();

  // --- Pass 1: import everything -------------------------------------------
  await page.locator('#csvFile').setInputFiles(csvPath);
  await page.locator('#importPreview').waitFor({ state: 'visible', timeout: 10000 });
  const previewText = await page.locator('#importPreview').innerText();
  if (!previewText.includes('Chrome / Edge')) throw new Error(`format: ${previewText}`);
  if (!previewText.includes('将新增 3 条')) throw new Error(`count: ${previewText}`);

  await page.getByRole('button', { name: '确认导入（先自动保存快照）' }).click();
  try {
    await page.locator('#importResult').waitFor({ state: 'visible', timeout: 20000 });
  } catch (error) {
    console.log(JSON.stringify({
      debug: 'importResult never shown',
      downloads,
      pageErrors,
      toast: await page.locator('#toast').innerText().catch(() => ''),
      previewVisible: await page.locator('#importPreview').isVisible().catch(() => null),
      previewText: (await page.locator('#importPreview').innerText().catch(() => '')).slice(0, 600),
      confirmDisabled: await page.locator('[data-preview-confirm]').isDisabled().catch(() => null),
      confirmText: await page.locator('[data-preview-confirm]').textContent().catch(() => ''),
    }, null, 2));
    throw error;
  }
  const resultText = await page.locator('#importResult').innerText();
  const resultClass = await page.locator('#importResult').getAttribute('class');
  if (resultClass.includes('error')) throw new Error(`import error: ${resultText}`);
  if (!resultText.includes('新增 3 条')) throw new Error(`result: ${resultText}`);

  const afterAll = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }),
  );
  if (afterAll.entries?.length !== 3) {
    throw new Error(`expected 3 entries, got ${afterAll.entries?.length}`);
  }
  const usernames = afterAll.entries.map((entry) => entry.username).sort();
  if (usernames.join(',') !== 'alice@example.com,bob@example.com,carol') {
    throw new Error(`usernames: ${usernames}`);
  }
  const bob = afterAll.entries.find((entry) => entry.username === 'bob@example.com');
  if (!bob || bob.host !== 'mail.example.com' || !bob.hasPassword) {
    throw new Error(`row payload wrong: ${JSON.stringify(bob)}`);
  }
  // SV_LIST_ENTRIES omits secrets, so verify the stored password/note by
  // exporting a plaintext CSV (requires the master password again).
  const exported = await page.evaluate(() =>
    chrome.runtime.sendMessage({
      type: 'SV_EXPORT_CSV',
      password: 'SubVault-Test-2026!Qm7#',
    }),
  );
  if (!exported?.ok) throw new Error(`export failed: ${exported?.error}`);
  if (!exported.csv.includes('Passw0rd!beta') || !exported.csv.includes('my note')) {
    throw new Error(`stored password/note wrong: ${exported.csv.slice(0, 400)}`);
  }
  if (!downloads.some((name) => name.endsWith('.svbak'))) {
    throw new Error(`missing pre-import snapshot: ${downloads}`);
  }

  // --- Pass 2: partial selection, two new rows, keep only one --------------
  const csv2 = path.join(root, '.tmp', 'chrome-passwords-2.csv');
  fs.writeFileSync(
    csv2,
    '\uFEFFname,url,username,password,note\r\n' +
      'a.example.org,https://a.example.org/,user-a,Passw0rd!a,\r\n' +
      'b.example.org,https://b.example.org/,user-b,Passw0rd!b,\r\n',
    'utf8',
  );
  await page.locator('#csvFile').setInputFiles(csv2);
  await page.locator('#importPreview').waitFor({ state: 'visible', timeout: 10000 });
  const boxes = page.locator('#importPreview .preview-row input[type="checkbox"]');
  if ((await boxes.count()) !== 2) throw new Error('preview rows missing');
  await boxes.nth(1).uncheck();
  const selectedLabel = await page.locator('#importPreview .preview-rows-count').innerText();
  if (!selectedLabel.includes('已选择 1 / 2 条')) throw new Error(`selection: ${selectedLabel}`);
  await page.getByRole('button', { name: '确认导入（先自动保存快照）' }).click();
  await page.waitForTimeout(1500);
  const afterPartial = await page.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'SV_LIST_ENTRIES' }),
  );
  const names = afterPartial.entries.map((entry) => entry.username).sort();
  if (afterPartial.entries.length !== 4 || !names.includes('user-a') || names.includes('user-b')) {
    throw new Error(`partial import: ${names}`);
  }

  if (pageErrors.length) throw new Error(`page errors: ${pageErrors.join(' | ')}`);

  console.log(
    JSON.stringify(
      {
        ok: true,
        format: 'Chrome / Edge',
        importedAll: 3,
        partialImported: 1,
        totalEntries: afterPartial.entries.length,
        snapshotDownloaded: true,
        pageErrors: 0,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: String(error).slice(0, 600) }, null, 2));
  process.exitCode = 1;
} finally {
  await context.close();
}
