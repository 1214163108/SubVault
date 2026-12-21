// Native-messaging failures on Windows 11 are reported as a handful of fixed
// strings that mean very different things (host not registered at all vs.
// registered but the origin is forbidden vs. the exe cannot start). The options
// page shows the classified hint, so the mapping must stay precise.
import test from 'node:test';
import assert from 'node:assert/strict';

const local = new Map();
const session = new Map();
let messageListener = null;
let connectError = null;
let nextPort = null;

// Minimal stand-in for a chrome.runtime.Port that answers status/ping so the
// "host came back" path can be exercised without a real host binary.
function makePort() {
  const listeners = [];
  const disconnectListeners = [];
  return {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    disconnect() {},
    postMessage(message) {
      queueMicrotask(() => {
        for (const fn of listeners) {
          fn({ ok: true, exists: false, revision: 0, updatedAt: 0, id: message.id, type: message.type });
        }
      });
    },
  };
}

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
    connectNative() {
      if (connectError) throw new Error(connectError);
      if (!nextPort) nextPort = makePort();
      return nextPort;
    },
  },
  storage: { local: area(local), session: area(session) },
  action: {
    async setBadgeText() {},
    async setBadgeBackgroundColor() {},
  },
  alarms: {
    async create() {},
    onAlarm: { addListener() {} },
  },
  tabs: {
    async query() {
      return [];
    },
    async sendMessage() {},
  },
  commands: { onCommand: { addListener() {} } },
};

await import('../src/background/service-worker.js');
await new Promise((resolve) => setTimeout(resolve, 80));

const EXT = { id: 'test-extension', url: 'chrome-extension://test-extension/src/options/options.html' };

function send(message) {
  return new Promise((resolve) => {
    assert.equal(typeof messageListener, 'function');
    messageListener(message, EXT, resolve);
  });
}

async function syncStatusWithError(message) {
  connectError = message;
  const status = await send({ type: 'SV_SYNC_STATUS' });
  return status;
}

test('native messaging errors are classified by their real cause', async () => {
  const notFound = await syncStatusWithError('Specified native messaging host not found.');
  assert.equal(notFound.available, false);
  assert.equal(notFound.lastErrorCode, 'host_not_found');
  assert.match(notFound.lastError, /注册表/);
  assert.match(notFound.lastErrorRaw, /not found/);
  assert.equal(notFound.state, 'unavailable');

  const forbidden = await syncStatusWithError('Access to the specified native messaging host is forbidden.');
  assert.equal(forbidden.lastErrorCode, 'host_forbidden');
  assert.match(forbidden.lastError, /allowed_origins/);

  const startFailed = await syncStatusWithError('Failed to start native messaging host.');
  assert.equal(startFailed.lastErrorCode, 'host_start_failed');
  assert.match(startFailed.lastError, /Smart App Control/);

  const exited = await syncStatusWithError('Native host has exited.');
  assert.equal(exited.lastErrorCode, 'host_exited');
  assert.match(exited.lastError, /\.NET/);

  // A working connection clears the diagnostic leftovers again.
  connectError = null;
  const recovered = await send({ type: 'SV_SYNC_STATUS' });
  assert.equal(recovered.available, true);
  assert.equal(recovered.lastErrorCode, '');
  assert.equal(recovered.lastErrorRaw, '');
});
