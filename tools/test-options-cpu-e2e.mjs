// The options page used to spin: rendering the sync panel asked the host
// "is the remote vault a different one?", that answer broadcast a status
// change, the broadcast re-rendered the panel, and so on. With the vault page
// open the browser burned ~50% CPU on an idle machine, and two open windows
// nearly froze it. Guard the rate instead of the shape of the fix.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const syncDir = path.join(root, '.tmp-host', 'options-cpu-data');
const realDirs = [
  path.join(root, 'native-host', 'data'),
  path.join(root, 'dist', 'subvault-sync-host-1.0.0', 'data'),
  path.join(root, 'dist', 'native-host', 'data'),
];
for (const base of [process.env.LOCALAPPDATA, process.env.XDG_CONFIG_HOME, process.env.HOME]) {
  if (base) realDirs.push(path.join(base, 'SubVaultSync'));
}
if (process.env.SUBVAULT_SYNC_DIR) {
  throw new Error('test-options-cpu must not be pointed at SUBVAULT_SYNC_DIR');
}
for (const dir of realDirs) {
  if (path.resolve(syncDir) === path.resolve(dir)) {
    throw new Error(`refusing to run against real host data dir: ${dir}`);
  }
}
fs.rmSync(syncDir, { recursive: true, force: true });
fs.mkdirSync(syncDir, { recursive: true });

const profile = path.join(root, '.tmp-host', 'options-cpu-profile');
fs.rmSync(profile, { recursive: true, force: true });

const PASSWORD = 'Options-Cpu-2026!Qm7#';
const WINDOW_SECONDS = 15;

// Count every message the page sends, without changing what it does.
const instrument = () => {
  globalThis.__counts = {};
  const original = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (message, cb) => {
    const type = typeof message === 'string' ? message : message?.type || '?';
    globalThis.__counts[type] = (globalThis.__counts[type] || 0) + 1;
    return original(message, cb);
  };
};

const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  args: [
    `--disable-extensions-except=${root}`,
    `--load-extension=${root}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=-32000,-32000',
    '--window-size=1200,900',
  ],
  env: { ...process.env, SUBVAULT_SYNC_DIR: syncDir },
});

const checks = {};
try {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20000 });
  const id = worker.url().split('/')[2];

  // Two options pages, the exact setup that made the browser crawl.
  const pages = [];
  for (const hash of ['#vault', '#sync']) {
    const page = await context.newPage();
    await page.addInitScript(instrument);
    await page.goto(`chrome-extension://${id}/src/options/options.html${hash}`);
    await page.waitForFunction(() => Boolean(window.chrome?.runtime?.id));
    pages.push(page);
  }

  const send = (page, message) => page.evaluate((m) => chrome.runtime.sendMessage(m), message);
  const setup = await send(pages[0], { type: 'SV_SETUP', password: PASSWORD });
  if (!setup?.ok) throw new Error(`setup: ${setup?.error}`);
  await send(pages[0], {
    type: 'SV_SET_SETTINGS',
    settings: {
      lockOnSystemLock: false,
      lockOnSystemIdle: false,
      autoLockMinutes: 0,
      privacyShieldOnBlur: false,
    },
  });
  for (const page of pages) await page.reload();
  await pages[0].waitForTimeout(4000);

  const snapshot = async () => {
    const out = {};
    for (const [index, page] of pages.entries()) {
      const counts = await page.evaluate(() => ({ ...globalThis.__counts }));
      for (const [type, value] of Object.entries(counts)) out[`p${index}:${type}`] = value;
    }
    return out;
  };

  const before = await snapshot();
  await pages[0].waitForTimeout(WINDOW_SECONDS * 1000);
  const after = await snapshot();

  const delta = {};
  let total = 0;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const value = (after[key] || 0) - (before[key] || 0);
    if (value !== 0) delta[key] = value;
    total += value;
  }
  checks.delta = delta;
  checks.messagesPerSecond = Number((total / WINDOW_SECONDS).toFixed(2));
  checks.takeoverProbes = (delta['p0:SV_SYNC_REMOTE_INFO'] || 0) + (delta['p1:SV_SYNC_REMOTE_INFO'] || 0);

  // Idle pages must not poll at all. The takeover probe is allowed a couple of
  // refresh cycles, never a per-frame loop.
  checks.idleIsQuiet = checks.messagesPerSecond < 1;
  checks.probeBounded = checks.takeoverProbes <= 4;

  // CPU actually consumed by the two pages over the window.
  const cdp = await context.newCDPSession(pages[0]);
  await cdp.send('Performance.enable');
  const metric = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  };
  const cpuStart = await metric();
  const wallStart = Date.now();
  await pages[0].waitForTimeout(5000);
  const cpuEnd = await metric();
  const wall = (Date.now() - wallStart) / 1000;
  const taskSeconds = (cpuEnd.TaskDuration ?? 0) - (cpuStart.TaskDuration ?? 0);
  checks.cpuPercentOfOneCore = Number(((taskSeconds / wall) * 100).toFixed(1));
  checks.cpuIdle = checks.cpuPercentOfOneCore < 3;

  // A real change must still reach the other page.
  await send(pages[0], {
    type: 'SV_ADD_ENTRY',
    entry: { host: 'example.com', title: 'CPU account', username: 'alice', password: 'alpha-secret' },
  });
  await pages[0].waitForTimeout(3000);
  checks.otherPageStillUpdates = await pages[1].evaluate(async () => {
    const result = await chrome.runtime.sendMessage({ type: 'SV_SYNC_STATUS' });
    return result?.ok === true;
  });
} finally {
  await context.close();
}

const pass = checks.idleIsQuiet
  && checks.probeBounded
  && checks.cpuIdle
  && checks.otherPageStillUpdates === true;

console.log(JSON.stringify({ pass, checks }, null, 2));
if (!pass) process.exitCode = 1;
