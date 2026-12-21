// Per-category switches for user-visible notices (toasts and save prompts).
//
// Every category defaults to true so existing installs keep showing every
// message. `notifyEnabled()` is shared by the background service worker,
// popup and options page. Content scripts run in the page context and cannot
// import ES modules, so src/content/content.js mirrors these categories and
// the classifier in a small inline copy — keep both in sync.
//
// `saveNew` / `saveUpdate` gate the in-page save banner (offered after a
// login submit) in the background and in the content script. The remaining
// categories gate toast-style feedback; disabling a category only hides the
// message, the underlying action (fill, copy, generate, backup...) still runs.

export const NOTIFY_CATEGORIES = Object.freeze([
  'saveNew',
  'saveUpdate',
  'saveResult',
  'fill',
  'copy',
  'generate',
  'backup',
  'sync',
  'transfer',
  'security',
  'other',
]);

export const NOTIFY_DEFAULTS = Object.freeze(
  Object.fromEntries(NOTIFY_CATEGORIES.map((key) => [key, true])),
);

/** Merge stored switches with defaults; unknown keys are dropped. */
export function normalizeNotify(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const output = {};
  for (const key of NOTIFY_CATEGORIES) {
    output[key] = source[key] === undefined ? true : Boolean(source[key]);
  }
  return output;
}

/** True when a category should be shown. Missing settings mean "show". */
export function notifyEnabled(settings, category) {
  const notify = settings && typeof settings === 'object' ? settings.notify : null;
  if (!notify || typeof notify !== 'object') return true;
  const key = NOTIFY_CATEGORIES.includes(category) ? category : 'other';
  return notify[key] !== false;
}

/**
 * Best-effort category for toast calls that do not carry an explicit tag.
 * The order of the checks matters: e.g. "已复制动态码" is a copy notice and
 * "已填入动态验证码" is a fill notice.
 */
export function classifyNotice(message, detail = '') {
  const text = `${message || ''} ${detail || ''}`;
  if (/WebDAV|备份|快照|历史副本|恢复说明|覆盖恢复|备份已合并/i.test(text)) return 'backup';
  if (/同步|宿主/.test(text)) return 'sync';
  if (/导入|导出|KDBX|CSV|分享|密钥文件|解密/.test(text)) return 'transfer';
  if (/已复制|复制失败|剪贴板|复制动态码|复制密码/.test(text)) return 'copy';
  if (/随机密码|已生成|生成密码|无法生成|至少选择一种字符类型/.test(text)) return 'generate';
  if (/填充|填入|登录框|Passkey|资料字段|身份资料|无法读取密码/.test(text)) return 'fill';
  if (
    /已更新现有账号|已更新账号|已新增账号|账号已保存|保存失败|不再提示保存|已恢复删除的账号|已恢复账号|已(更新|新增)账号/.test(
      text,
    )
  ) {
    return 'saveResult';
  }
  if (/锁定|解锁|主密码|设备快速|设备绑定|旅行模式|密码库已重置|密码库已清空|销毁/.test(text)) return 'security';
  return 'other';
}
