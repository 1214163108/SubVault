import fs from 'node:fs';
import { NOTIFY_CATEGORIES, NOTIFY_DEFAULTS } from '../src/lib/notify.js';

const sw = fs.readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = fs.readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
let failed = 0;
const fail = (message) => {
  failed += 1;
  console.error('  ✗ ' + message);
};
const ok = (message) => console.log('  ✓ ' + message);

function arrayLiteral(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const open = text.indexOf('[', start);
  const close = text.indexOf(']', open);
  return [...text.slice(open + 1, close).matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

// 1. Notification categories: shared module vs inline copy in the content script.
const contentKeys = arrayLiteral(content, 'const NOTIFY_KEYS = [');
if (!contentKeys) fail('content.js: NOTIFY_KEYS not found');
else {
  const same = JSON.stringify(contentKeys) === JSON.stringify([...NOTIFY_CATEGORIES]);
  if (!same) fail(`notify categories drifted: lib=${NOTIFY_CATEGORIES.join(',')} content=${contentKeys.join(',')}`);
  else ok(`notify categories in sync (${NOTIFY_CATEGORIES.length})`);
}
if (Object.keys(NOTIFY_DEFAULTS).join(',') !== NOTIFY_CATEGORIES.join(',')) fail('NOTIFY_DEFAULTS keys differ from NOTIFY_CATEGORIES');
if (!/notify:\s*normalizeNotify\(null\)/.test(sw)) fail('DEFAULT_SETTINGS.notify is not built from normalizeNotify(null)');

// 2. Default settings: content-script DEFAULTS vs background DEFAULT_SETTINGS.
function objectKeys(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const open = text.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;
  const body = text.slice(open + 1, end);
  const keys = [];
  let baseIndent = null;
  depth = 0;
  for (const line of body.split('\n')) {
    if (depth === 0) {
      const m = /^(\s+)([A-Za-z0-9_$]+):/.exec(line);
      if (m) {
        if (baseIndent === null) baseIndent = m[1].length;
        if (m[1].length === baseIndent) keys.push(m[2]);
      }
    }
    for (const ch of line) {
      if (ch === '{' || ch === '[' || ch === '(') depth += 1;
      else if (ch === '}' || ch === ']' || ch === ')') depth -= 1;
    }
  }
  return keys;
}

const swKeys = objectKeys(sw, 'const DEFAULT_SETTINGS = {');
const contentDefaults = objectKeys(content, 'const DEFAULTS = {');
if (!swKeys) fail('service-worker.js: DEFAULT_SETTINGS not found');
if (!contentDefaults) fail('content.js: DEFAULTS not found');
if (swKeys && contentDefaults) {
  // The content script only needs a subset of settings, but every key it
  // declares must exist in the background defaults.
  const unknown = contentDefaults.filter((k) => !swKeys.includes(k));
  if (unknown.length) fail(`content.js DEFAULTS has keys unknown to DEFAULT_SETTINGS: ${unknown.join(', ')}`);
  else ok(`content.js DEFAULTS keys are all known to the background (${contentDefaults.length}/${swKeys.length})`);
  const notifyKeys = objectKeys(content, 'notify: {');
  if (!notifyKeys) fail('content.js DEFAULTS.notify not found');
  else if (notifyKeys.join(',') !== NOTIFY_CATEGORIES.join(',')) {
    fail(`content.js DEFAULTS.notify keys drifted: ${notifyKeys.join(',')}`);
  } else ok('content.js DEFAULTS.notify keys in sync');
}

// 3. Every category must be present in both notify switches rendered in the UI.
const optionsHtml = fs.readFileSync(new URL('../src/options/options.html', import.meta.url), 'utf8');
const missingUi = NOTIFY_CATEGORIES.filter((key) => !new RegExp(`data-notify[^>]*="${key}"|data-notify="${key}"`).test(optionsHtml));
if (missingUi.length) fail(`options.html has no notify switch for: ${missingUi.join(', ')}`);
else ok('options.html renders a switch for every notify category');

if (failed) {
  console.error(`consistency check failed: ${failed} problem(s)`);
  process.exit(1);
}
console.log('consistency check passed');
