import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeEntryInput, normalizeExtraUrls, safeEntry } from '../src/lib/entry-model.js';
import { matchesHost } from '../src/lib/domain.js';

test('normalizeExtraUrls accepts newline/comma strings and skips invalid values', () => {
  const urls = normalizeExtraUrls(
    ' https://billing.example.net/login\nnot a url, javascript:alert(1)，https://app.example.org/signin ',
    'mail.example.com',
    '',
  );
  assert.deepEqual(urls, [
    'https://billing.example.net/login',
    'https://app.example.org/signin',
  ]);
});

test('normalizeExtraUrls drops the primary host and duplicates, and caps the list', () => {
  const primarySkipped = normalizeExtraUrls(
    'https://mail.example.com/login\nhttps://billing.example.net/a\nhttps://billing.example.net/b',
    'mail.example.com',
    '',
  );
  assert.deepEqual(primarySkipped, ['https://billing.example.net/a']);

  const sameHostOtherPort = normalizeExtraUrls(
    'https://mail.example.com:8443/login',
    'mail.example.com',
    '',
  );
  assert.deepEqual(sameHostOtherPort, ['https://mail.example.com:8443/login']);

  const many = Array.from({ length: 15 }, (_, i) => `https://s${i}.example.org/`).join('\n');
  assert.equal(normalizeExtraUrls(many, 'mail.example.com').length, 10);
  assert.deepEqual(normalizeExtraUrls(null, 'mail.example.com'), []);
});

test('normalizeEntryInput stores normalized extra URLs and safeEntry exposes them', () => {
  const entry = normalizeEntryInput({
    host: 'mail.example.com',
    password: 'secret',
    urls: 'https://billing.example.net/login\nhttps://mail.example.com/other',
  });
  assert.deepEqual(entry.urls, ['https://billing.example.net/login']);
  assert.deepEqual(safeEntry(entry).urls, ['https://billing.example.net/login']);
  assert.equal(safeEntry({ host: 'a.com' }).urls.length, 0);
});

test('matchesHost offers an account on every extra URL', () => {
  const entry = {
    host: 'mail.example.com',
    urls: ['https://billing.example.net/login'],
  };
  assert.equal(matchesHost(entry, 'billing.example.net'), true);
  assert.equal(matchesHost(entry, 'pay.billing.example.net'), true);
  assert.equal(matchesHost(entry, 'mail.example.com'), true);
  assert.equal(matchesHost(entry, 'unrelated.org'), false);
  assert.equal(matchesHost(entry, 'example.net.evil.org'), false);
});

test('extra URLs respect isolated domains and port isolation', () => {
  const entry = {
    host: 'mail.example.com',
    port: '',
    urls: ['https://billing.example.net:8443/login'],
  };
  // Default: parent-domain sharing still applies to extra URLs.
  assert.equal(matchesHost(entry, 'billing.example.net'), true);
  // Isolating the extra URL's main domain makes every subdomain a full host bucket.
  assert.equal(matchesHost(entry, 'billing.example.net', ['example.net']), true);
  assert.equal(matchesHost(entry, 'pay.billing.example.net', ['example.net']), false);
  // Isolating the primary domain no longer hides the extra URL.
  assert.equal(matchesHost(entry, 'billing.example.net', ['example.com']), true);
  // Port isolation: only the matching port is offered.
  assert.equal(
    matchesHost(entry, 'billing.example.net', [], { port: '8443', portIsolation: true }),
    true,
  );
  assert.equal(
    matchesHost(entry, 'billing.example.net', [], { port: '9443', portIsolation: true }),
    false,
  );
  assert.equal(matchesHost(null, 'billing.example.net'), false);
});
