import test from 'node:test';
import assert from 'node:assert/strict';

import { PASSPHRASE_WORDS } from '../src/lib/wordlist.js';
import { generatePassphrase, passphraseEntropyBits } from '../src/lib/generator.js';

test('BIP39 word list has 2048 unique lowercase words', () => {
  assert.equal(PASSPHRASE_WORDS.length, 2048);
  assert.equal(new Set(PASSPHRASE_WORDS).size, 2048);
  for (const word of PASSPHRASE_WORDS) {
    assert.match(word, /^[a-z]{3,8}$/);
  }
  assert.equal(PASSPHRASE_WORDS[0], 'abandon');
  assert.equal(PASSPHRASE_WORDS[2047], 'zoo');
});

test('passphrase entropy counts word bits plus the optional digit', () => {
  assert.equal(passphraseEntropyBits(5, { includeNumber: false }), 55);
  assert.equal(passphraseEntropyBits(6, { includeNumber: false }), 66);
  assert.equal(passphraseEntropyBits(5), Math.round(55 + Math.log2(50)));
  assert.equal(passphraseEntropyBits(6), Math.round(66 + Math.log2(60)));
  // Out-of-range word counts clamp to 3..12 words.
  assert.equal(passphraseEntropyBits(1, { includeNumber: false }), 33);
  assert.equal(passphraseEntropyBits(99, { includeNumber: false }), 132);
});

test('generated passphrases use the requested number of words and separator', () => {
  const words = new Set(PASSPHRASE_WORDS);
  for (const separator of ['-', '.', '_', ' ', '+', ':']) {
    const value = generatePassphrase({ words: 6, separator, capitalize: false, includeNumber: false });
    const parts = value.split(separator);
    assert.equal(parts.length, 6);
    for (const part of parts) assert.ok(words.has(part), `${part} should be in the word list`);
  }
  const capitalized = generatePassphrase({ words: 4, separator: '-', capitalize: true, includeNumber: false });
  for (const part of capitalized.split('-')) assert.match(part, /^[A-Z][a-z]+$/);
  const numbered = generatePassphrase({ words: 5, separator: '-', capitalize: false, includeNumber: true });
  const parts = numbered.split('-');
  assert.equal(parts.length, 5);
  const withDigit = parts.filter((part) => /\d$/.test(part));
  assert.equal(withDigit.length, 1);
  assert.match(withDigit[0], /^[a-z]+\d$/);
  assert.ok(words.has(withDigit[0].replace(/\d$/, '')));
});

test('generated passphrases vary between calls', () => {
  const seen = new Set();
  for (let i = 0; i < 5; i += 1) seen.add(generatePassphrase({ words: 6 }));
  assert.ok(seen.size >= 4);
});
