import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clipboardMessage,
  faviconUrl,
  formatDateTime,
  formatRelative,
  isLockedError,
  relativeDays,
} from '../src/lib/client.js';
import { setUiLanguage } from '../src/lib/i18n.js';

test('formatDateTime returns a dash for invalid timestamps', () => {
  assert.equal(formatDateTime(0), '—');
  assert.equal(formatDateTime(-5), '—');
  assert.equal(formatDateTime('not-a-date'), '—');
});

test('formatDateTime formats a valid timestamp', () => {
  const text = formatDateTime(Date.UTC(2026, 0, 2, 3, 4));
  assert.match(text, /2026/);
  assert.ok(text.length >= 8);
});

test('relativeDays counts whole days and rejects invalid input', () => {
  const now = Date.now();
  assert.equal(relativeDays(now), 0);
  assert.equal(relativeDays(now - 2 * 86_400_000 - 60_000), 2);
  assert.equal(relativeDays(0), null);
  assert.equal(relativeDays('nope'), null);
});

test('formatRelative follows the selected UI language', () => {
  const now = Date.now();
  setUiLanguage('zh');
  assert.equal(formatRelative(0), '—');
  assert.equal(formatRelative(now), '今天');
  assert.equal(formatRelative(now - 86_400_000), '昨天');
  assert.equal(formatRelative(now - 3 * 86_400_000), '3 天前');
  assert.equal(formatRelative(now - 60 * 86_400_000), '2 个月前');
  assert.equal(formatRelative(now - 800 * 86_400_000), '2 年前');
  setUiLanguage('en');
  assert.equal(formatRelative(now), 'Today');
  assert.equal(formatRelative(now - 86_400_000), 'Yesterday');
  assert.equal(formatRelative(now - 3 * 86_400_000), '3 days ago');
  setUiLanguage('zh');
});

test('clipboardMessage appends the auto-clear hint only when enabled', () => {
  setUiLanguage('zh');
  assert.equal(clipboardMessage('已复制', 0), '已复制');
  assert.equal(clipboardMessage('已复制', 30), '已复制，30 秒后自动清除');
  assert.equal(clipboardMessage('已复制', 'bad'), '已复制');
  setUiLanguage('en');
  assert.equal(clipboardMessage('已复制', 0), '已复制');
  setUiLanguage('zh');
});

test('isLockedError only matches lock messages', () => {
  assert.equal(isLockedError('密码库已锁定，请先解锁'), true);
  assert.equal(isLockedError('network error'), false);
  assert.equal(isLockedError(null), false);
  assert.equal(isLockedError({ message: '锁定' }), false);
});

test('faviconUrl builds a chrome-extension URL for http hosts only', () => {
  const originalChrome = globalThis.chrome;
  globalThis.chrome = { runtime: { getURL: (p) => `chrome-extension://abc${p}` } };
  try {
    assert.equal(faviconUrl(''), '');
    assert.equal(faviconUrl('ftp://example.com'), '');
    const url = faviconUrl('example.com', 32);
    assert.equal(url, 'chrome-extension://abc/_favicon/?pageUrl=https%3A%2F%2Fexample.com&size=32');
    assert.equal(
      faviconUrl('http://example.com/login', 16),
      'chrome-extension://abc/_favicon/?pageUrl=http%3A%2F%2Fexample.com&size=16',
    );
  } finally {
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
});
