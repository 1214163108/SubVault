import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NOTIFY_CATEGORIES,
  NOTIFY_DEFAULTS,
  classifyNotice,
  normalizeNotify,
  notifyEnabled,
} from '../src/lib/notify.js';

test('every notification category defaults to enabled', () => {
  assert.equal(NOTIFY_CATEGORIES.length, 11);
  assert.deepEqual(normalizeNotify(undefined), NOTIFY_DEFAULTS);
  assert.deepEqual(normalizeNotify(null), NOTIFY_DEFAULTS);
  assert.deepEqual(normalizeNotify('oops'), NOTIFY_DEFAULTS);
  for (const key of NOTIFY_CATEGORIES) assert.equal(NOTIFY_DEFAULTS[key], true);
});

test('normalizeNotify keeps explicit switches and drops unknown keys', () => {
  const normalized = normalizeNotify({ saveNew: false, fill: 0, unknown: false, other: 'yes' });
  assert.equal(normalized.saveNew, false);
  assert.equal(normalized.fill, false);
  assert.equal(normalized.other, true);
  assert.equal('unknown' in normalized, false);
  assert.equal(Object.keys(normalized).length, NOTIFY_CATEGORIES.length);
});

test('notifyEnabled treats missing settings as visible and falls back to other', () => {
  assert.equal(notifyEnabled(undefined, 'saveNew'), true);
  assert.equal(notifyEnabled({}, 'saveNew'), true);
  assert.equal(notifyEnabled({ notify: null }, 'saveNew'), true);
  assert.equal(notifyEnabled({ notify: { saveNew: false } }, 'saveNew'), false);
  assert.equal(notifyEnabled({ notify: { saveNew: false } }, 'saveUpdate'), true);
  assert.equal(notifyEnabled({ notify: { other: false } }, 'not-a-category'), false);
  assert.equal(notifyEnabled({ notify: { saveNew: false, other: true } }, 'not-a-category'), true);
});

test('classifyNotice routes messages to the right category', () => {
  assert.equal(classifyNotice('WebDAV 配置已保存'), 'backup');
  assert.equal(classifyNotice('已从 WebDAV 恢复 3 个账号并解锁'), 'backup');
  assert.equal(classifyNotice('同步已完成'), 'sync');
  assert.equal(classifyNotice('已导入 12 个账号'), 'transfer');
  assert.equal(classifyNotice('动态码已复制'), 'copy');
  assert.equal(classifyNotice('复制失败，请手动选择'), 'copy');
  assert.equal(classifyNotice('已生成随机密码'), 'generate');
  assert.equal(classifyNotice('已填入当前页面'), 'fill');
  assert.equal(classifyNotice('没有找到可填入的资料字段'), 'fill');
  assert.equal(classifyNotice('alice', '已新增账号 · example.com'), 'saveResult');
  assert.equal(classifyNotice('alice', '已更新账号 · example.com'), 'saveResult');
  assert.equal(classifyNotice('已锁定密码库'), 'security');
  assert.equal(classifyNotice('设置已保存'), 'other');
});

test('copy and fill classifications take precedence in the right order', () => {
  assert.equal(classifyNotice('动态码已复制'), 'copy');
  assert.equal(classifyNotice('已填入动态验证码'), 'fill');
  assert.equal(classifyNotice('已更新现有账号'), 'saveResult');
});
