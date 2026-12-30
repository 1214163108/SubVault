/**
 * Pure entry helpers (normalization, safe projections, sorting, trash and
 * password history) shared by the background service worker and unit tests.
 *
 * This module has no chrome.* dependencies: every function works on plain
 * objects, which keeps the worker's entry logic testable in Node.
 */
import { randomId } from './crypto.js';
import { entryTime } from './merge.js';
import {
  isValidHost,
  normalizeHost,
  normalizeMatchDetection,
  normalizePort,
  parseHttpUrl,
} from './domain.js';
import {
  OTP_TYPES,
  isValidTotpSecret,
  normalizeTotpSecret,
  parseOtpAuthUri,
} from './totp.js';

export const ENTRY_KINDS = ['login', 'note', 'ssh', 'identity', 'card', 'apikey'];
export const CUSTOM_FIELD_TYPES = ['text', 'url', 'date', 'otp', 'password'];
/** Total attachment budget per entry (the documented value: 1 MB). */
export const ATTACHMENT_TOTAL_BYTES = 1024 * 1024;

export const LIMITS = {
  entries: 5000,
  pending: 20,
  pendingTtlMs: 15 * 60 * 1000,
  title: 200,
  username: 320,
  password: 4096,
  notes: 5000,
  url: 2000,
  totp: 128,
  extraUrls: 10,
  customFields: 30,
  customLabel: 100,
  customValue: 2000,
  attachments: 10,
  attachmentBytes: 256 * 1024,
  attachmentName: 200,
};
export function clampText(value, max) {
  return String(value ?? '').slice(0, max);
}

export function normalizeTags(value) {
  const list = Array.isArray(value)
    ? value
    : String(value ?? '').split(/[,，]/);
  return [...new Set(
    list
      .map((item) => String(item || '').trim().slice(0, 32))
      .filter(Boolean),
  )].slice(0, 12);
}

export function normalizeFillSequence(input) {
  if (!Array.isArray(input)) return [];
  const steps = [];
  for (const raw of input.slice(0, 20)) {
    const type = String(raw?.type || '').toLowerCase();
    if (type === 'wait') {
      steps.push({ type, ms: Math.min(10000, Math.max(0, Number(raw.ms) || 300)) });
    } else if (type === 'click') {
      const selector = clampText(raw.selector, 200).trim();
      if (selector) steps.push({ type, selector });
    } else if (['username', 'password', 'totp', 'tab', 'enter'].includes(type)) {
      steps.push({ type });
    }
  }
  return steps;
}

export function normalizePasskey(input) {
  if (!input || typeof input !== 'object') return null;
  const credentialId = clampText(input.credentialId, 1024).trim();
  const rpId = normalizeHost(input.rpId || '');
  const username = clampText(input.username, LIMITS.username).trim();
  const note = clampText(input.note, 500).trim();
  if (!credentialId && !rpId && !username && !note) return null;
  return { credentialId, rpId, username, note };
}

/**
 * Extra per-entry key/value pairs (recovery codes, security questions, ...).
 * Accepts an array of {label, value, secret} objects; empty labels are dropped
 * and duplicate labels are merged keeping the first value.
 */
export function normalizeCustomFields(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const fields = [];
  for (const raw of input.slice(0, LIMITS.customFields * 2)) {
    if (!raw || typeof raw !== 'object') continue;
    const label = clampText(raw.label, LIMITS.customLabel).trim();
    const value = clampText(raw.value, LIMITS.customValue);
    if (!label || !value) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const requestedType = String(raw.type || '').trim();
    const type = CUSTOM_FIELD_TYPES.includes(requestedType)
      ? requestedType
      : raw.secret
        ? 'password'
        : 'text';
    fields.push({
      label,
      value,
      type,
      secret: Boolean(raw.secret) || type === 'password',
    });
    if (fields.length >= LIMITS.customFields) break;
  }
  return fields;
}

/** '' or a valid YYYY-MM-DD date string. Numbers are treated as epoch ms. */
export function normalizeExpiresAt(value) {
  if (value === null || value === undefined || value === '') return '';
  let date = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    date = new Date(value);
  } else {
    const text = String(value).trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    if (!match) return '';
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return '';
    date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return '';
    }
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

/** Days until the entry expires (negative when already expired). null = no date. */
export function daysUntilExpiry(expiresAt, now = Date.now()) {
  const normalized = normalizeExpiresAt(expiresAt);
  if (!normalized) return null;
  const [year, month, day] = normalized.split('-').map(Number);
  const target = Date.UTC(year, month - 1, day);
  const current = new Date(now);
  const today = Date.UTC(current.getFullYear(), current.getMonth(), current.getDate());
  return Math.round((target - today) / 86_400_000);
}

/** 'expired' | 'expiring' (within 30 days) | 'ok' | '' (no date set). */
export function expiryStatus(expiresAt, now = Date.now()) {
  const days = daysUntilExpiry(expiresAt, now);
  if (days === null) return '';
  if (days < 0) return 'expired';
  if (days <= 30) return 'expiring';
  return 'ok';
}

const ATTACHMENT_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Attachments are stored encrypted inside the vault entry as base64 data URLs
 * (without the data: prefix). Bounded per file and per entry so one entry can
 * never blow the local storage budget.
 */
export function normalizeAttachments(input, options = {}) {
  if (!Array.isArray(input)) return [];
  const strict = Boolean(options.strict);
  const totalLimit = Number.isFinite(Number(options.maxTotalBytes))
    ? Number(options.maxTotalBytes)
    : ATTACHMENT_TOTAL_BYTES;
  const list = [];
  let total = 0;
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    if (list.length >= LIMITS.attachments) {
      if (strict) throw new Error(`附件最多只能添加 ${LIMITS.attachments} 个`);
      break;
    }
    const data = String(raw.data ?? '').replace(/^data:[^,]*,/, '').trim();
    const tooBig = !data || data.length > Math.ceil(LIMITS.attachmentBytes / 3) * 4 + 4;
    if (tooBig || !BASE64_RE.test(data)) {
      if (strict) throw new Error(`单个附件不能超过 ${Math.round(LIMITS.attachmentBytes / 1024)} KB 或格式无效`);
      continue;
    }
    const approxBytes = Math.floor((data.length * 3) / 4);
    if (total + approxBytes > totalLimit) {
      if (strict) throw new Error(`附件总大小不能超过 ${Math.round(totalLimit / 1024)} KB`);
      continue;
    }
    const name = clampText(raw.name || 'file', LIMITS.attachmentName).replace(/[\u0000-\u001f]/g, '').trim() || 'file';
    const mimeRaw = String(raw.mime || raw.type || 'application/octet-stream').trim().toLowerCase();
    const mime = ATTACHMENT_MIME_RE.test(mimeRaw) ? mimeRaw : 'application/octet-stream';
    const id = clampText(raw.id || randomId(), 64);
    list.push({ id, name, mime, size: approxBytes, data });
    total += approxBytes;
  }
  return list;
}

/**
 * Extra URLs that should also offer this account for filling. Accepts an
 * array or a newline/comma separated string; invalid entries are ignored so
 * importers that pass unknown fields never fail. The primary host is skipped
 * and the list is deduplicated by host + port.
 */
export function normalizeExtraUrls(input, primaryHost = '', primaryPort = '') {
  const rawList = Array.isArray(input)
    ? input
    : String(input ?? '').split(/[\n,，]+/);
  const primaryKey = `${normalizeHost(primaryHost)}:${normalizePort(primaryPort)}`;
  const seen = new Set();
  const urls = [];
  for (const raw of rawList) {
    const value = String(raw || '').trim();
    if (!value) continue;
    const parsed = parseHttpUrl(value);
    if (!parsed) continue;
    const host = normalizeHost(parsed.hostname);
    if (!isValidHost(host)) continue;
    const port = normalizePort(parsed.port);
    const key = `${host}:${port}`;
    if (key === primaryKey || seen.has(key)) continue;
    seen.add(key);
    urls.push(parsed.href.slice(0, LIMITS.url));
    if (urls.length >= LIMITS.extraUrls) break;
  }
  return urls;
}

export function normalizeEntryInput(input, hostOverride = '', options = {}) {
  const kindRaw = String(input.kind || 'login').trim();
  const kind = ENTRY_KINDS.includes(kindRaw) ? kindRaw : 'login';
  const isLogin = kind === 'login';
  const rawHostInput = String(input.host || hostOverride || '').trim();
  const parsedHost = parseHttpUrl(rawHostInput);
  const host = normalizeHost(parsedHost?.hostname || rawHostInput);
  if (isLogin && !isValidHost(host)) throw new Error('网站域名无效');
  if (!isLogin && rawHostInput && !isValidHost(host)) throw new Error('网站域名无效');

  const password = String(input.password ?? '');
  const passkey = normalizePasskey(input.passkey);
  if (isLogin && !password && !passkey) throw new Error('密码不能为空');
  if (password.length > LIMITS.password) throw new Error('密码过长');
  if (!isLogin) {
    const hasContent =
      password ||
      passkey ||
      String(input.notes ?? '').trim() ||
      (Array.isArray(input.customFields) && input.customFields.length > 0) ||
      (Array.isArray(input.attachments) && input.attachments.length > 0);
    if (!hasContent) throw new Error('请至少填写密码、备注或自定义字段之一');
  }

  const rawTotp = String(input.totpSecret ?? '').trim();
  let totpSecret = '';
  let totpDigits = 6;
  let totpPeriod = 30;
  let totpAlgorithm = 'SHA1';
  let totpType = 'totp';
  let totpCounter = 0;
  if (rawTotp) {
    const parsedOtp = parseOtpAuthUri(rawTotp);
    const candidate = parsedOtp?.secret || rawTotp;
    if (!isValidTotpSecret(candidate)) throw new Error('TOTP secret must be valid Base32');
    totpSecret = normalizeTotpSecret(candidate);
    if (totpSecret.length > LIMITS.totp) throw new Error('TOTP secret is too long');
    if (parsedOtp) {
      totpType = OTP_TYPES.includes(parsedOtp.type) ? parsedOtp.type : 'totp';
      totpDigits = parsedOtp.digits;
      totpPeriod = parsedOtp.period;
      totpAlgorithm = parsedOtp.algorithm;
      totpCounter = parsedOtp.counter || 0;
    } else {
      const requestedType = String(input.totpType || '').toLowerCase();
      totpType = OTP_TYPES.includes(requestedType) ? requestedType : 'totp';
      totpDigits = totpType === 'steam' ? 5 : Number(input.totpDigits) === 8 ? 8 : 6;
      totpPeriod = Math.min(300, Math.max(10, Number(input.totpPeriod) || 30));
      totpAlgorithm = ['SHA1', 'SHA256', 'SHA512'].includes(
        String(input.totpAlgorithm || '').toUpperCase(),
      )
        ? String(input.totpAlgorithm).toUpperCase()
        : 'SHA1';
      totpCounter = Math.max(0, Math.floor(Number(input.totpCounter) || 0));
    }
  }

  const parsedUrl = parseHttpUrl(input.url || '') || parsedHost;
  const port = normalizePort(input.port || parsedUrl?.port || parsedHost?.port || '');
  const url = parsedUrl ? parsedUrl.href.slice(0, LIMITS.url) : `https://${host}/`;

  return {
    kind,
    matchDetection: normalizeMatchDetection(input.matchDetection),
    title: clampText(input.title, LIMITS.title).trim() || host || '未命名条目',
    host,
    port,
    username: clampText(input.username, LIMITS.username).trim(),
    aliasEmail: clampText(input.aliasEmail, LIMITS.username).trim(),
    aliasProvider: clampText(input.aliasProvider, 80).trim(),
    password,
    notes: clampText(input.notes, LIMITS.notes),
    url,
    urls: normalizeExtraUrls(input.urls, host, port),
    totpSecret,
    totpDigits,
    totpPeriod,
    totpAlgorithm,
    totpType,
    totpCounter,
    favorite: Boolean(input.favorite),
    tags: normalizeTags(input.tags),
    folder: clampText(input.folder, 80).trim(),
    fillSequence: normalizeFillSequence(input.fillSequence),
    passkey,
    customFields: normalizeCustomFields(input.customFields),
    expiresAt: normalizeExpiresAt(input.expiresAt),
    requireReauth: Boolean(input.requireReauth),
    attachments: normalizeAttachments(input.attachments, options),
  };
}

export function safeEntry(entry) {
  return {
    id: entry.id,
    kind: ENTRY_KINDS.includes(entry.kind) ? entry.kind : 'login',
    matchDetection: normalizeMatchDetection(entry.matchDetection),
    title: entry.title,
    host: entry.host,
    port: entry.port || '',
    username: entry.username || '',
    aliasEmail: entry.aliasEmail || '',
    aliasProvider: entry.aliasProvider || '',
    url: entry.url || '',
    urls: Array.isArray(entry.urls) ? entry.urls : [],
    hasNotes: Boolean(entry.notes),
    createdAt: entry.createdAt || 0,
    updatedAt: entry.updatedAt || 0,
    passwordChangedAt: entryTime(entry),
    lastUsedAt: entry.lastUsedAt || 0,
    source: entry.source || '',
    hasPassword: Boolean(entry.password),
    hasTotp: Boolean(entry.totpSecret),
    hasPasskey: Boolean(entry.passkey?.credentialId || entry.passkey?.rpId),
    favorite: Boolean(entry.favorite),
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    folder: entry.folder || '',
    historyCount: Array.isArray(entry.history) ? entry.history.length : 0,
    customFieldCount: Array.isArray(entry.customFields) ? entry.customFields.length : 0,
    hasAttachments: Array.isArray(entry.attachments) && entry.attachments.length > 0,
    attachmentCount: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
    expiresAt: normalizeExpiresAt(entry.expiresAt),
    requireReauth: Boolean(entry.requireReauth),
  };
}

export function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (a.host !== b.host) return a.host.localeCompare(b.host);
    const userCompare = (a.username || '').localeCompare(b.username || '');
    if (userCompare !== 0) return userCompare;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

/** 0 keeps trashed entries forever. */
export function normalizeTrashRetention(value) {
  const days = Number(value);
  return Number.isFinite(days) && days >= 0 && days <= 365 ? Math.round(days) : 30;
}

export const TRASH_LIMIT = 100;

export function moveEntriesToTrash(data, entries) {
  if (!Array.isArray(data.trash)) data.trash = [];
  const removed = new Set(entries.map((entry) => entry.id));
  data.entries = data.entries.filter((entry) => !removed.has(entry.id));
  const deletedAt = Date.now();
  const items = entries.map((entry) => ({
    id: randomId(),
    entry,
    deletedAt,
  }));
  data.trash = [...items, ...data.trash].slice(0, TRASH_LIMIT);
  return items.map((item) => item.id);
}

/**
 * Drop trashed entries older than the configured retention window. Returns the
 * number of removed items so callers can persist only when something changed.
 */
export function pruneTrash(data, retentionDays) {
  if (!Array.isArray(data?.trash) || !data.trash.length) return 0;
  const days = normalizeTrashRetention(retentionDays);
  if (days <= 0) return 0;
  const cutoff = Date.now() - days * 86_400_000;
  const kept = data.trash.filter((item) => (Number(item?.deletedAt) || 0) >= cutoff);
  const removed = data.trash.length - kept.length;
  if (removed > 0) data.trash = kept;
  return removed;
}

export function trashSummary(item) {
  const entry = item?.entry || {};
  return {
    id: item.id,
    title: entry.title || '',
    host: entry.host || '',
    username: entry.username || '',
    deletedAt: Number(item.deletedAt) || 0,
    hasTotp: Boolean(entry.totpSecret),
    hasPasskey: Boolean(entry.passkey?.credentialId || entry.passkey?.rpId),
  };
}

export function pushPasswordHistory(entry) {
  if (!entry?.password) return;
  const history = Array.isArray(entry.history) ? entry.history : [];
  entry.history = [
    { password: entry.password, changedAt: entryTime(entry) },
    ...history.filter((item) => item && item.password !== entry.password),
  ].slice(0, 5);
}
