import test from 'node:test';
import assert from 'node:assert/strict';

import { installPrivacyShield } from '../src/lib/privacy.js';

function createHarness(settings = undefined) {
  const docListeners = {};
  const winListeners = {};
  const storageListeners = [];
  const view = { visibilityState: 'visible', activeElement: null, dialogOpen: false };
  const shield = {
    hidden: true,
    tabIndex: -1,
    focused: false,
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    },
    focus() {
      this.focused = true;
    },
  };
  let stored = settings;
  globalThis.document = {
    getElementById: (id) => (id === 'privacyShield' ? shield : null),
    addEventListener: (type, fn) => {
      (docListeners[type] ||= []).push(fn);
    },
    get visibilityState() {
      return view.visibilityState;
    },
    get activeElement() {
      return view.activeElement;
    },
    querySelector: (selector) => (selector === 'dialog[open]' && view.dialogOpen ? {} : null),
  };
  globalThis.window = {
    addEventListener: (type, fn) => {
      (winListeners[type] ||= []).push(fn);
    },
  };
  globalThis.chrome = {
    storage: {
      local: { get: () => Promise.resolve(stored === undefined ? {} : { settings: stored }) },
      onChanged: {
        addListener: (fn) => {
          storageListeners.push(fn);
        },
      },
    },
  };
  const fire = (map, type, event = {}) => {
    for (const fn of map[type] || []) fn(event);
  };
  return {
    shield,
    view,
    fireDoc: (type, event) => fire(docListeners, type, event),
    fireWin: (type, event) => fire(winListeners, type, event),
    fireShield: (type, event) => fire(shield.listeners, type, event),
    changeSetting(value) {
      for (const fn of storageListeners) {
        fn({ settings: { newValue: { privacyShieldOnBlur: value } } }, 'local');
      }
    },
    changeOtherArea() {
      for (const fn of storageListeners) {
        fn({ settings: { newValue: { privacyShieldOnBlur: false } } }, 'sync');
      }
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('blur shows the shield and a click dismisses it', async () => {
  const h = createHarness();
  installPrivacyShield();
  await tick();
  assert.equal(h.shield.hidden, true);
  h.fireWin('blur');
  assert.equal(h.shield.hidden, false);
  h.fireShield('click');
  assert.equal(h.shield.hidden, true);
  assert.equal(h.shield.tabIndex, 0);
});

test('visibilitychange to hidden shows the shield; visible does not hide it', async () => {
  const h = createHarness();
  installPrivacyShield();
  await tick();
  h.view.visibilityState = 'visible';
  h.fireDoc('visibilitychange');
  assert.equal(h.shield.hidden, true);
  h.view.visibilityState = 'hidden';
  h.fireDoc('visibilitychange');
  assert.equal(h.shield.hidden, false);
  h.view.visibilityState = 'visible';
  h.fireDoc('visibilitychange');
  assert.equal(h.shield.hidden, false);
});

test('file picker blur and open dialogs do not trigger the shield', async () => {
  const h = createHarness();
  installPrivacyShield();
  await tick();
  h.view.activeElement = { tagName: 'INPUT', type: 'file' };
  h.fireWin('blur');
  assert.equal(h.shield.hidden, true);
  h.view.activeElement = null;
  h.view.dialogOpen = true;
  h.fireWin('blur');
  assert.equal(h.shield.hidden, true);
  h.view.dialogOpen = false;
  h.fireWin('blur');
  assert.equal(h.shield.hidden, false);
});

test('Escape, Enter and Space dismiss the shield, other keys do not', async () => {
  const h = createHarness();
  installPrivacyShield();
  await tick();
  for (const key of ['Escape', 'Enter', ' ']) {
    h.fireWin('blur');
    assert.equal(h.shield.hidden, false);
    let prevented = false;
    h.fireShield('keydown', { key, preventDefault: () => { prevented = true; } });
    assert.equal(h.shield.hidden, true);
    assert.equal(prevented, true);
  }
  h.fireWin('blur');
  h.fireShield('keydown', { key: 'a', preventDefault: () => { throw new Error('should not prevent'); } });
  assert.equal(h.shield.hidden, false);
});

test('privacyShieldOnBlur=false disables the shield and live changes apply', async () => {
  const h = createHarness({ privacyShieldOnBlur: false });
  installPrivacyShield();
  await tick();
  h.fireWin('blur');
  assert.equal(h.shield.hidden, true);

  h.changeSetting(true);
  h.fireWin('blur');
  assert.equal(h.shield.hidden, false);

  h.changeSetting(false);
  assert.equal(h.shield.hidden, true);
  h.fireWin('blur');
  assert.equal(h.shield.hidden, true);

  h.changeOtherArea();
  h.fireWin('blur');
  assert.equal(h.shield.hidden, true);
});

test('focus moves focus to a visible shield', async () => {
  const h = createHarness();
  installPrivacyShield();
  await tick();
  h.fireWin('focus');
  assert.equal(h.shield.focused, false);
  h.fireWin('blur');
  h.fireWin('focus');
  assert.equal(h.shield.focused, true);
});

test('missing shield element is a no-op', () => {
  globalThis.document = { getElementById: () => null };
  assert.doesNotThrow(() => installPrivacyShield());
});
