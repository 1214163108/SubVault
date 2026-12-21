/**
 * Cheap master-password policy that runs in the MV3 service worker.
 *
 * The zxcvbn estimator (~820 KB) is only loaded by extension pages: options.js
 * and popup.js call evaluateMasterPassword() before they send SV_SETUP,
 * SV_CREATE_VAULT or SV_CHANGE_MASTER. Keeping that bundle out of the
 * worker's static imports removes a large script parse from every service
 * worker cold start (MV3 workers cannot dynamic-import a module later).
 *
 * The worker keeps the checks below as a conservative backstop so obviously
 * weak passwords are rejected even when a message bypasses the pages.
 */
import { isCommonPassword } from './crypto.js';

export const MASTER_PASSWORD_MIN_LENGTH = 10;
export const MASTER_PASSWORD_MAX_LENGTH = 1024;

/** Straight runs that people (and cracking dictionaries) expect. */
const SEQUENCES = [
  '0123456789',
  '1234567890',
  '9876543210',
  'abcdefghijklmnopqrstuvwxyz',
  'zyxwvutsrqponmlkjihgfedcba',
  'qwertyuiop',
  'poiuytrewq',
  'asdfghjkl',
  'lkjhgfdsa',
  'zxcvbnm',
  'mnbvcxz',
  'qwertyuiopasdfghjklzxcvbnm',
];

/**
 * Well-known weak base words. A password made only of one of these words plus
 * digits or punctuation ("password1234", "qwerty!!", "Admin@2024") has no
 * meaningful extra entropy and is rejected without loading zxcvbn.
 */
const WEAK_BASE_WORDS = new Set([
  'password',
  'passw0rd',
  'qwerty',
  'qwertyuiop',
  'asdfghjkl',
  'zxcvbnm',
  'admin',
  'administrator',
  'welcome',
  'letmein',
  'iloveyou',
  'monkey',
  'dragon',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'master',
  'login',
  'pass',
  'abc',
  'test',
  'guest',
  'root',
  'user',
  'hello',
  'changeme',
  'secret',
  'default',
  'vault',
]);

/**
 * True when the password is a single lowercase dictionary word followed only
 * by digits or punctuation ("password1234", "qwerty!!").
 */
export function isDictionaryPlusSuffix(password) {
  const value = String(password || '').toLowerCase();
  const match = /^([a-z]+)[0-9!@#$%^&*._-]*$/.exec(value);
  if (!match) return false;
  const base = match[1];
  if (base.length < 4) return false;
  return WEAK_BASE_WORDS.has(base) || isCommonPassword(base);
}

/**
 * True for passwords built from a single repeated character, a repeated
 * 1–4 character block, a repeated straight run of digits / letters /
 * keyboard rows, or a dictionary word with a trivial suffix.
 */
export function isObviouslyWeakPassword(password) {
  const value = String(password || '').toLowerCase();
  if (value.length < MASTER_PASSWORD_MIN_LENGTH) return true;
  // "aaaaaaaaaaaa"
  if (/^(.)\1*$/s.test(value)) return true;
  // "abcabcabcabc", "abcdabcdabcd"
  if (/^(.{1,4})\1+$/s.test(value)) return true;
  // "1234567890", "qwertyuiop", "12345678901234567890"
  for (const sequence of SEQUENCES) {
    for (let start = 0; start < sequence.length; start += 1) {
      const run = sequence.slice(start);
      if (
        run.length >= MASTER_PASSWORD_MIN_LENGTH &&
        value.length % run.length === 0 &&
        run.repeat(value.length / run.length) === value
      ) {
        return true;
      }
    }
  }
  if (isDictionaryPlusSuffix(value)) return true;
  return false;
}

/**
 * @param {unknown} password
 * @returns {string} empty when acceptable, otherwise a user-facing message
 */
export function masterPasswordPolicyError(password) {
  if (typeof password !== 'string' || password.length < MASTER_PASSWORD_MIN_LENGTH) {
    return `主密码至少需要 ${MASTER_PASSWORD_MIN_LENGTH} 个字符`;
  }
  if (password.length > MASTER_PASSWORD_MAX_LENGTH) return '主密码过长';
  if (isCommonPassword(password)) return '该主密码太常见，请更换一个更安全的主密码';
  if (isObviouslyWeakPassword(password)) return '主密码过于简单，请更换一个更长的随机密码';
  return '';
}
