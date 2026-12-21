import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MASTER_PASSWORD_MAX_LENGTH,
  MASTER_PASSWORD_MIN_LENGTH,
  isObviouslyWeakPassword,
  masterPasswordPolicyError,
} from '../src/lib/master-policy.js';

test('master policy rejects short, common and repeated passwords', () => {
  assert.match(masterPasswordPolicyError('Ab1!x'), /至少/);
  assert.match(masterPasswordPolicyError(''), /至少/);
  assert.match(masterPasswordPolicyError('password123'), /常见/);
  for (const weak of [
    'aaaaaaaaaa',
    '1111111111111111',
    'abcabcabcabc',
    'abcdabcdabcd',
    '1234567890',
    'qwertyuiop',
    'qwertyuiopasdfghjklzxcvbnm',
  ]) {
    assert.equal(isObviouslyWeakPassword(weak), true, weak);
    assert.match(masterPasswordPolicyError(weak), /简单|常见/, weak);
  }
  assert.match(masterPasswordPolicyError('a'.repeat(MASTER_PASSWORD_MAX_LENGTH + 1)), /过长/);
});

test('master policy accepts passphrases and random passwords', () => {
  for (const good of [
    'correct horse battery staple',
    'SubVault-Test-2026!Qm7#',
    'Aq9!zR7@kM2#pX5$wN8&',
    'A1b2C3d4E5f6',
  ]) {
    assert.equal(isObviouslyWeakPassword(good), false, good);
    assert.equal(masterPasswordPolicyError(good), '', good);
  }
  assert.equal(MASTER_PASSWORD_MIN_LENGTH, 10);
});

test('master policy rejects dictionary words with trivial suffixes', () => {
  for (const weak of ['password1234', 'PASSWORD1234', 'qwerty12345', 'Admin@2024', 'welcome!!!']) {
    assert.equal(isObviouslyWeakPassword(weak), true, weak);
    assert.match(masterPasswordPolicyError(weak), /简单|常见/, weak);
  }
  for (const good of ['dragonfruit42', 'myVault#2026', 'P9x!kLm2#Qz7']) {
    assert.equal(isObviouslyWeakPassword(good), false, good);
    assert.equal(masterPasswordPolicyError(good), '', good);
  }
});

test('master policy rejects non-string input', () => {
  assert.match(masterPasswordPolicyError(null), /至少/);
  assert.match(masterPasswordPolicyError(undefined), /至少/);
  assert.match(masterPasswordPolicyError(1234567890), /至少/);
});
