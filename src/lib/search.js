/**
 * Vault list search: free text plus optional field filters.
 *
 * Grammar (case-insensitive; values may be wrapped in double quotes):
 *   tag:财务            entry has this tag
 *   folder:工作         entry is in this folder ("folder:none" = no folder)
 *   host:example        primary host or any extra URL contains the text
 *   is:favorite|weak|reused|old|http|recent|expired|expiring|attachments|custom|reauth
 *   has:totp|passkey|notes|password|urls|alias|attachments|custom|reauth|expiry
 * Prefix a term with "-" to negate it (for example "-tag:旧" or "-is:weak").
 * Unknown "key:value" tokens are matched as plain text so typos never hide
 * entries unexpectedly. All terms are combined with AND.
 */

import { expiryStatus } from './entry-model.js';

const IS_VALUES = new Set([
  'favorite',
  'weak',
  'breached',
  'reused',
  'old',
  'http',
  'recent',
  'expired',
  'expiring',
  'attachments',
  'custom',
  'reauth',
]);
const HAS_VALUES = new Set([
  'totp',
  'passkey',
  'notes',
  'password',
  'urls',
  'alias',
  'attachments',
  'custom',
  'reauth',
  'expiry',
]);
const FIELD_KEYS = new Set(['tag', 'folder', 'host', 'is', 'has']);

/** Split a query into tokens; double quotes keep spaces inside one token. */
export function tokenizeQuery(raw) {
  const text = String(raw ?? '');
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let value = '';
    let quoted = false;
    while (i < text.length && !/\s/.test(text[i])) {
      const ch = text[i];
      if (ch === '"') {
        quoted = true;
        i += 1;
        while (i < text.length && text[i] !== '"') {
          value += text[i];
          i += 1;
        }
        if (i < text.length && text[i] === '"') i += 1;
      } else {
        value += ch;
        i += 1;
      }
    }
    if (value) tokens.push({ value, quoted });
  }
  return tokens;
}

/** @returns {{text: {value: string, negate: boolean}[], filters: {key: string, value: string, negate: boolean}[]}} */
export function parseSearchQuery(raw) {
  const parsed = { text: [], filters: [] };
  for (const token of tokenizeQuery(raw)) {
    let value = token.value;
    let negate = false;
    if (value.startsWith('-') && value.length > 1) {
      negate = true;
      value = value.slice(1);
    }
    const match = /^([a-zA-Z]+):(.*)$/.exec(value);
    if (match) {
      const key = match[1].toLowerCase();
      const fieldValue = match[2].trim().toLowerCase();
      if (fieldValue && FIELD_KEYS.has(key)) {
        if (key === 'is' && !IS_VALUES.has(fieldValue)) {
          // Unknown is: value -> plain text, never silently ignore.
        } else if (key === 'has' && !HAS_VALUES.has(fieldValue)) {
          // Unknown has: value -> plain text.
        } else {
          parsed.filters.push({ key, value: fieldValue, negate });
          continue;
        }
      }
    }
    parsed.text.push({ value: value.toLowerCase(), negate });
  }
  return parsed;
}

function entryTags(entry) {
  return (Array.isArray(entry?.tags) ? entry.tags : []).map((tag) => String(tag).toLowerCase());
}

function entryUrls(entry) {
  return Array.isArray(entry?.urls) ? entry.urls : [];
}

export function searchHaystack(entry) {
  return [
    entry?.host,
    entry?.title,
    entry?.username,
    entry?.aliasEmail,
    entry?.aliasProvider,
    entry?.folder,
    ...entryTags(entry),
    ...entryUrls(entry),
    ...(Array.isArray(entry?.customFields) ? entry.customFields : []).flatMap((field) => [
      field?.label,
      field?.secret ? '' : field?.value,
    ]),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function matchIs(entry, value) {
  switch (value) {
    case 'favorite':
      return Boolean(entry.favorite);
    case 'weak':
      return Boolean(entry.weak);
    case 'breached':
      return Boolean(entry.breached);
    case 'reused':
      return Boolean(entry.reused);
    case 'old':
      return Boolean(entry.old);
    case 'http':
      return Boolean(entry.http);
    case 'recent':
      return Boolean(entry.lastUsedAt);
    case 'expired':
      return expiryStatus(entry.expiresAt) === 'expired';
    case 'expiring':
      return expiryStatus(entry.expiresAt) === 'expiring';
    case 'attachments':
      return entryHasAttachments(entry);
    case 'custom':
      return entryHasCustomFields(entry);
    case 'reauth':
      return Boolean(entry.requireReauth);
    default:
      return false;
  }
}

function entryHasAttachments(entry) {
  return Boolean(entry?.hasAttachments) || (Array.isArray(entry?.attachments) && entry.attachments.length > 0);
}

function entryHasCustomFields(entry) {
  return (
    Boolean(entry?.customFieldCount) ||
    (Array.isArray(entry?.customFields) && entry.customFields.length > 0)
  );
}

function matchHas(entry, value) {
  switch (value) {
    case 'totp':
      return Boolean(entry.hasTotp);
    case 'passkey':
      return Boolean(entry.hasPasskey);
    case 'notes':
      return Boolean(entry.hasNotes);
    case 'password':
      return Boolean(entry.hasPassword);
    case 'urls':
      return entryUrls(entry).length > 0;
    case 'alias':
      return Boolean(entry.aliasEmail);
    case 'attachments':
      return entryHasAttachments(entry);
    case 'custom':
      return entryHasCustomFields(entry);
    case 'reauth':
      return Boolean(entry.requireReauth);
    case 'expiry':
      return Boolean(entry.expiresAt);
    default:
      return false;
  }
}

function matchFilter(entry, filter) {
  switch (filter.key) {
    case 'tag':
      return entryTags(entry).includes(filter.value);
    case 'folder':
      return filter.value === 'none'
        ? !String(entry.folder || '').trim()
        : String(entry.folder || '').trim().toLowerCase() === filter.value;
    case 'host':
      return [entry.host || '', ...entryUrls(entry)].join(' ').toLowerCase().includes(filter.value);
    case 'is':
      return matchIs(entry, filter.value);
    case 'has':
      return matchHas(entry, filter.value);
    default:
      return false;
  }
}

/** True when the entry satisfies every term in the query. */
export function entryMatchesQuery(entry, rawOrParsed) {
  const parsed = typeof rawOrParsed === 'string' ? parseSearchQuery(rawOrParsed) : rawOrParsed;
  if (!parsed || (!parsed.text.length && !parsed.filters.length)) return true;
  const haystack = searchHaystack(entry);
  for (const term of parsed.text) {
    if (haystack.includes(term.value) === term.negate) return false;
  }
  for (const filter of parsed.filters) {
    if (matchFilter(entry, filter) === filter.negate) return false;
  }
  return true;
}
