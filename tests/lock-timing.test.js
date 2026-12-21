import test from 'node:test';
import assert from 'node:assert/strict';

// ---------------------------------------------------------------------------
// Lock timing: exact alarm scheduling, persisted activity, never-lock (-1),
// and system lock / idle triggers. The service worker runs in-process against
// an in-memory chrome stub; Date.now is shifted forward to simulate elapsed
// time without waiting real minutes.
// ---------------------------------------------------------------------------

const local = new Map();
const sessionArea = new Map();
let messageListener = null;
let idleListener = null;
let detectionInterval = null;
const alarmCreateCalls = [];
const alarmClearCalls = [];
const sentTabMessages = [];

function area(map) {
  return {
    async get(key) {
      const keys = Array.isArray(key) ? key : [key];
      const result = {};
      for (const item of keys) {
        if (map.has(item)) result[item] = structuredClone(map.get(item));
      }
      return result;
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) map.set(key, structuredClone(value));
    },
    async remove(key) {
      for (const item of Array.isArray(key) ? key : [key]) map.delete(item);
    },
  };
}

globalThis.chrome = {
  runtime: {
    id: 'test-extension',
    lastError: undefined,
    getURL: (relative) => `chrome-extension://test-extension/${relative}`,
    onMessage: {
      addListener(listener) {
        messageListener = listener;
      },
    },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    openOptionsPage: async () => {},
  },
  storage: {
    local: area(local),
    session: area(sessionArea),
  },
  action: {
    async setBadgeText() {},
    async setBadgeBackgroundColor() {},
  },
  alarms: {
    async create(name, info) {
      alarmCreateCalls.push({ name, when: info?.when, periodInMinutes: info?.periodInMinutes });
    },
    async clear(name) {
      alarmClearCalls.push(name);
    },
    onAlarm: { addListener() {} },
  },
  idle: {
    setDetectionInterval(seconds) {
      detectionInterval = seconds;
    },
    onStateChanged: {
      addListener(listener) {
        idleListener = listener;
      },
    },
  },
  tabs: {
    async query() {
      return [{ id: 1, url: 'https://a.example.com/' }];
    },
    async sendMessage(tabId, message) {
      sentTabMessages.push({ tabId, message });
    },
  },
  commands: {
    onCommand: { addListener() {} },
  },
};

const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

await import('../src/background/service-worker.js');
await new Promise((resolve) => setTimeout(resolve, 80));

const EXT = { id: 'test-extension', url: 'chrome-extension://test-extension/src/options/options.html' };
const tab = (url) => ({ id: 'test-extension', tab: { id: 1, url }, url });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function send(message, sender = EXT) {
  return new Promise((resolve) => {
    assert.equal(typeof messageListener, 'function');
    messageListener(message, sender, resolve);
  });
}

function lockAlarmCreates() {
  return alarmCreateCalls.filter((call) => call.name === 'subvault-lock-at');
}

test('lock timing: exact alarm, persisted activity, never-lock and idle triggers', async () => {
  const status0 = await send({ type: 'SV_GET_STATUS' });
  assert.equal(status0.initialized, false);
  assert.equal(detectionInterval, 60);

  const setup = await send({ type: 'SV_SETUP', password: 'correct horse battery staple' });
  assert.equal(setup.ok, true);
  assert.equal(setup.unlocked, true);

  // Unlock persists lastActivity right away.
  let meta = sessionArea.get('session');
  assert.ok(meta?.keyJwk, 'session key persisted');
  assert.ok(Math.abs(meta.lastActivity - Date.now()) < 1000, 'lastActivity persisted on unlock');

  // Activity refreshes the timer and is persisted immediately (no 15s throttle).
  await wait(25);
  const before = sessionArea.get('session').lastActivity;
  const matches = await send({ type: 'SV_GET_MATCHES' }, tab('https://a.example.com/'));
  assert.equal(matches.ok, true);
  const after = sessionArea.get('session').lastActivity;
  assert.ok(after > before, 'activity persisted immediately');

  // 1 minute -> exact single alarm ~60s from last activity.
  const set1 = await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 1 } });
  assert.equal(set1.ok, true);
  let creates = lockAlarmCreates();
  let last = creates[creates.length - 1];
  assert.ok(last && last.when, 'lock alarm created');
  const delta1 = last.when - Date.now();
  assert.ok(delta1 > 58_000 && delta1 <= 60_000, `1-minute alarm delta ${delta1}`);

  // Simulate 61s passing with the worker asleep: the next request must lock.
  offset += 61_000;
  const expired = await send({ type: 'SV_GET_STATUS' });
  assert.equal(expired.locked, true);
  assert.equal(sessionArea.has('session'), false, 'expired session cleared');
  const lockedMatches = await send({ type: 'SV_GET_MATCHES' }, tab('https://a.example.com/'));
  assert.equal(lockedMatches.locked, true);
  assert.equal(lockedMatches.matches.length, 0);

  // Never lock (-1): alarm cleared, no time-based expiry even after 10 hours.
  const unlock1 = await send({ type: 'SV_UNLOCK', password: 'correct horse battery staple' });
  assert.equal(unlock1.ok, true);
  const setNever = await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: -1 } });
  assert.equal(setNever.ok, true);
  assert.ok(alarmClearCalls.includes('subvault-lock-at'), 'alarm cleared for never-lock');
  const createsBeforeNever = lockAlarmCreates().length;
  offset += 10 * 3600 * 1000;
  const neverStatus = await send({ type: 'SV_GET_STATUS' });
  assert.equal(neverStatus.locked, false, 'never-lock survives 10 hours');
  assert.equal(lockAlarmCreates().length, createsBeforeNever, 'no lock alarm while never-lock');

  // Switching back to 15 minutes schedules a fresh alarm from the change.
  const set15 = await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 15 } });
  assert.equal(set15.ok, true);
  creates = lockAlarmCreates();
  last = creates[creates.length - 1];
  const delta15 = last.when - Date.now();
  assert.ok(delta15 > 898_000 && delta15 <= 900_000, `15-minute alarm delta ${delta15}`);

  // Invalid negative values rejected.
  const bad = await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: -2 } });
  assert.equal(bad.ok, false);

  // System lock (chrome.idle 'locked') locks when enabled.
  assert.equal(typeof idleListener, 'function');
  sentTabMessages.length = 0;
  idleListener('locked');
  await wait(80);
  let sysLocked = await send({ type: 'SV_GET_STATUS' });
  assert.equal(sysLocked.locked, true, 'system lock locks the vault');
  assert.ok(sentTabMessages.some((m) => m.message?.type === 'SV_LOCKED'), 'tabs notified');

  // Disabled system-lock switch: idle 'locked' must not lock.
  await send({ type: 'SV_UNLOCK', password: 'correct horse battery staple' });
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 15, lockOnSystemLock: false } });
  idleListener('locked');
  await wait(80);
  assert.equal((await send({ type: 'SV_GET_STATUS' })).locked, false, 'system lock disabled');

  // Idle lock switch: idle state locks when enabled.
  await send({ type: 'SV_SET_SETTINGS', settings: { lockOnSystemIdle: true } });
  idleListener('idle');
  await wait(80);
  assert.equal((await send({ type: 'SV_GET_STATUS' })).locked, true, 'idle locks the vault');

  // Never-lock also ignores system lock / idle triggers.
  await send({ type: 'SV_UNLOCK', password: 'correct horse battery staple' });
  await send({
    type: 'SV_SET_SETTINGS',
    settings: { autoLockMinutes: -1, lockOnSystemLock: true, lockOnSystemIdle: true },
  });
  idleListener('locked');
  idleListener('idle');
  await wait(80);
  assert.equal((await send({ type: 'SV_GET_STATUS' })).locked, false, 'never-lock ignores idle triggers');

  // Simulated browser restart: chrome.storage.session is wiped by the browser,
  // but with "never lock" the key copy in storage.local must keep the vault open.
  sessionArea.clear();
  await import('../src/background/service-worker.js?restart=1');
  await wait(300);
  const restarted = await send({ type: 'SV_GET_STATUS' });
  assert.equal(restarted.locked, false, 'never-lock survives browser restart');
  const restartedMatches = await send({ type: 'SV_GET_MATCHES' }, tab('https://a.example.com/'));
  assert.equal(restartedMatches.locked, false);
  assert.equal(restartedMatches.ok, true);
  assert.ok(sessionArea.get('session')?.keyJwk, 'session reseeded in storage.session after restart');
  assert.ok(local.get('neverLockSession')?.keyJwk, 'persistent copy kept in storage.local');

  // Leaving never-lock removes the persistent copy; enabling it again recreates it.
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 15 } });
  assert.equal(local.has('neverLockSession'), false, 'persistent copy removed when leaving never-lock');
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: -1 } });
  assert.ok(local.get('neverLockSession')?.keyJwk, 'persistent copy written when enabling never-lock');

  // Manual lock always works, even with never-lock, and removes the copy.
  const manual = await send({ type: 'SV_LOCK' });
  assert.equal(manual.ok, true);
  assert.equal((await send({ type: 'SV_GET_STATUS' })).locked, true, 'manual lock works');
  assert.equal(local.has('neverLockSession'), false, 'persistent copy removed on manual lock');

  // Change setting back to a normal value so the worker leaves nothing armed.
  await send({ type: 'SV_SET_SETTINGS', settings: { autoLockMinutes: 0 } });
  Date.now = realNow;
});
