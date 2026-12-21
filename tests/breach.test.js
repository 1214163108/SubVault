import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBreachDictionary, isSha1Hex } from '../src/lib/breach.js';

const H1 = '5baa61e4c9b93f3f0682250b6cf8331b7ee68fd8';
const H2 = '7c4a8d09ca3762af61e59520943dc26494f8941b';

test('parses hash-only, hash:count, hash,count and quoted csv lines', () => {
  const text = [
    H1,
    `${H2}:12345`,
    `${H1},3`,
    `"${H2}",77`,
    '# comment',
    '// another comment',
    '',
  ].join('\r\n');
  const parsed = parseBreachDictionary(text);
  assert.deepEqual(parsed.hashes, [H1.toUpperCase(), H2.toUpperCase()]);
  assert.deepEqual(parsed.plaintexts, []);
});

test('treats other lines as plaintext candidates and dedupes them', () => {
  const parsed = parseBreachDictionary('hunter2\nhunter2\ncorrect horse battery staple\n');
  assert.deepEqual(parsed.hashes, []);
  assert.deepEqual(parsed.plaintexts, ['hunter2', 'correct horse battery staple']);
});

test('isSha1Hex validates length and characters', () => {
  assert.equal(isSha1Hex(H1), true);
  assert.equal(isSha1Hex(H1.toUpperCase()), true);
  assert.equal(isSha1Hex('abc'), false);
  assert.equal(isSha1Hex('z'.repeat(40)), false);
});
