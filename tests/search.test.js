import test from 'node:test';
import assert from 'node:assert/strict';

import {
  entryMatchesQuery,
  parseSearchQuery,
  searchHaystack,
  tokenizeQuery,
} from '../src/lib/search.js';

const entry = {
  host: 'mail.example.com',
  title: 'Work Mail',
  username: 'alice',
  folder: '工作',
  tags: ['财务', 'Team'],
  urls: ['https://billing.example.net/login'],
  favorite: true,
  weak: false,
  hasTotp: true,
  hasNotes: true,
  aliasEmail: 'alice@alias.test',
};

test('tokenizeQuery keeps quoted values together', () => {
  assert.deepEqual(
    tokenizeQuery('  tag:"财务"  hello   "two words"  ').map((t) => t.value),
    ['tag:财务', 'hello', 'two words'],
  );
  assert.deepEqual(tokenizeQuery(''), []);
  assert.deepEqual(tokenizeQuery(null), []);
});

test('parseSearchQuery recognizes filters and negations', () => {
  const parsed = parseSearchQuery('tag:财务 -folder:旧 host:example is:weak has:totp -plain');
  assert.deepEqual(parsed.filters, [
    { key: 'tag', value: '财务', negate: false },
    { key: 'folder', value: '旧', negate: true },
    { key: 'host', value: 'example', negate: false },
    { key: 'is', value: 'weak', negate: false },
    { key: 'has', value: 'totp', negate: false },
  ]);
  assert.deepEqual(parsed.text, [{ value: 'plain', negate: true }]);
});

test('unknown is:/has: values and unknown keys fall back to plain text', () => {
  const parsed = parseSearchQuery('is:banana has:nothing foo:bar tag:');
  assert.deepEqual(parsed.filters, []);
  assert.deepEqual(
    parsed.text.map((t) => t.value),
    ['is:banana', 'has:nothing', 'foo:bar', 'tag:'],
  );
});

test('entryMatchesQuery combines filters with AND', () => {
  assert.equal(entryMatchesQuery(entry, ''), true);
  assert.equal(entryMatchesQuery(entry, 'tag:财务'), true);
  assert.equal(entryMatchesQuery(entry, 'tag:team'), true);
  assert.equal(entryMatchesQuery(entry, 'tag:财务 folder:工作'), true);
  assert.equal(entryMatchesQuery(entry, 'tag:财务 folder:其他'), false);
  assert.equal(entryMatchesQuery(entry, 'tag:财务 -tag:旧'), true);
  assert.equal(entryMatchesQuery(entry, '-tag:财务'), false);
  assert.equal(entryMatchesQuery(entry, 'is:favorite has:totp has:notes'), true);
  assert.equal(entryMatchesQuery(entry, 'is:weak'), false);
  assert.equal(entryMatchesQuery(entry, '-is:weak'), true);
});

test('host: and has:urls include extra URLs', () => {
  assert.equal(entryMatchesQuery(entry, 'host:billing.example.net'), true);
  assert.equal(entryMatchesQuery(entry, 'host:example.com'), true);
  assert.equal(entryMatchesQuery(entry, 'host:unrelated.org'), false);
  assert.equal(entryMatchesQuery(entry, 'has:urls'), true);
  assert.equal(entryMatchesQuery(entry, 'has:alias'), true);
  assert.equal(entryMatchesQuery({ host: 'a.com', password: 'x' }, 'has:urls'), false);
});

test('free text searches title, username, alias, tags and URLs', () => {
  assert.equal(entryMatchesQuery(entry, 'work'), true);
  assert.equal(entryMatchesQuery(entry, 'ALICE'), true);
  assert.equal(entryMatchesQuery(entry, 'alice@alias.test'), true);
  assert.equal(entryMatchesQuery(entry, 'billing'), true);
  assert.equal(entryMatchesQuery(entry, 'work -mail'), false);
  assert.equal(entryMatchesQuery(entry, '"work mail"'), true);
});

test('folder:none matches entries without a folder', () => {
  assert.equal(entryMatchesQuery({ host: 'a.com' }, 'folder:none'), true);
  assert.equal(entryMatchesQuery({ host: 'a.com', folder: '  ' }, 'folder:none'), true);
  assert.equal(entryMatchesQuery({ host: 'a.com', folder: '工作' }, 'folder:none'), false);
});

test('searchHaystack tolerates partial entries', () => {
  assert.equal(searchHaystack(null), '');
  assert.equal(searchHaystack({ host: 'Example.com', tags: 'oops' }), 'example.com');
});
