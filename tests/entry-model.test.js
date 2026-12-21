import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIMITS,
  TRASH_LIMIT,
  clampText,
  normalizeTags,
  normalizeFillSequence,
  normalizePasskey,
  normalizeEntryInput,
  safeEntry,
  sortEntries,
  normalizeTrashRetention,
  moveEntriesToTrash,
  pruneTrash,
  trashSummary,
  pushPasswordHistory,
} from '../src/lib/entry-model.js';

test('normalizeEntryInput fills defaults and normalizes host, port and url', () => {
  const entry = normalizeEntryInput({
    host: 'https://Login.Example.com:8443/path',
    username: ' alice ',
    password: 'p@ss',
  });
  assert.equal(entry.host, 'login.example.com');
  assert.equal(entry.port, '8443');
  assert.equal(entry.title, 'login.example.com');
  assert.equal(entry.username, 'alice');
  assert.equal(entry.url, 'https://login.example.com:8443/path');
  assert.equal(entry.totpType, 'totp');
  assert.equal(entry.totpDigits, 6);
  assert.equal(entry.totpPeriod, 30);
  assert.equal(entry.totpAlgorithm, 'SHA1');
  assert.deepEqual(entry.fillSequence, []);
  assert.equal(entry.passkey, null);
});

test('normalizeEntryInput validates required fields and limits', () => {
  assert.throws(() => normalizeEntryInput({ host: '', password: 'x' }), /网站域名无效/);
  assert.throws(() => normalizeEntryInput({ host: 'example.com', password: '' }), /密码不能为空/);
  assert.throws(
    () => normalizeEntryInput({ host: 'example.com', password: 'x'.repeat(LIMITS.password + 1) }),
    /密码过长/,
  );
  const entry = normalizeEntryInput({
    host: 'example.com',
    password: 'secret',
    title: 'T'.repeat(500),
    notes: 'N'.repeat(LIMITS.notes + 100),
    tags: 'work, work, , home',
  });
  assert.equal(entry.title.length, LIMITS.title);
  assert.equal(entry.notes.length, LIMITS.notes);
  assert.deepEqual(entry.tags, ['work', 'home']);
});

test('normalizeEntryInput parses otpauth and passkey fields', () => {
  const entry = normalizeEntryInput({
    host: 'example.com',
    password: '',
    passkey: { credentialId: 'cred-1', rpId: 'example.com', username: 'alice' },
    totpSecret: 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256',
  });
  assert.equal(entry.password, '');
  assert.equal(entry.passkey.credentialId, 'cred-1');
  assert.equal(entry.totpSecret, 'JBSWY3DPEHPK3PXP');
  assert.equal(entry.totpDigits, 8);
  assert.equal(entry.totpPeriod, 60);
  assert.equal(entry.totpAlgorithm, 'SHA256');
  assert.throws(
    () => normalizeEntryInput({ host: 'example.com', password: 'x', totpSecret: 'not base32!' }),
    /Base32/,
  );
});

test('normalizeTags, normalizeFillSequence and normalizePasskey sanitize input', () => {
  assert.deepEqual(normalizeTags(['a', 'a', ' b ']), ['a', 'b']);
  assert.deepEqual(normalizeTags('x，y,z'), ['x', 'y', 'z']);
  assert.deepEqual(
    normalizeFillSequence([
      { type: 'WAIT', ms: 999999 },
      { type: 'click', selector: ' #next ' },
      { type: 'unknown' },
      { type: 'password' },
    ]),
    [{ type: 'wait', ms: 10000 }, { type: 'click', selector: '#next' }, { type: 'password' }],
  );
  assert.equal(normalizePasskey({}), null);
  assert.deepEqual(normalizePasskey({ rpId: 'Example.com', note: 'n' }), {
    credentialId: '',
    rpId: 'example.com',
    username: '',
    note: 'n',
  });
  assert.equal(clampText('abcdef', 3), 'abc');
});

test('safeEntry exposes flags without leaking secrets', () => {
  const entry = normalizeEntryInput({
    host: 'example.com',
    password: 'top-secret',
    totpSecret: 'JBSWY3DPEHPK3PXP',
    passkey: { credentialId: 'cred-1', rpId: 'example.com' },
    updatedAt: 123,
  });
  entry.id = 'e1';
  entry.history = [{ password: 'old', changedAt: 1 }];
  const safe = safeEntry(entry);
  assert.equal(safe.id, 'e1');
  assert.equal(safe.hasPassword, true);
  assert.equal(safe.hasTotp, true);
  assert.equal(safe.hasPasskey, true);
  assert.equal(safe.historyCount, 1);
  assert.equal('password' in safe, false);
  assert.equal('totpSecret' in safe, false);
  assert.equal('passkey' in safe, false);
});

test('sortEntries orders by host, username and newest first', () => {
  const sorted = sortEntries([
    { host: 'b.com', username: 'z', updatedAt: 1 },
    { host: 'a.com', username: 'b', updatedAt: 5 },
    { host: 'a.com', username: 'a', updatedAt: 1 },
    { host: 'a.com', username: 'b', updatedAt: 9 },
  ]);
  assert.deepEqual(
    sorted.map((e) => `${e.host}/${e.username}/${e.updatedAt}`),
    ['a.com/a/1', 'a.com/b/9', 'a.com/b/5', 'b.com/z/1'],
  );
});

test('trash helpers move, summarize and prune entries', () => {
  assert.equal(TRASH_LIMIT, 100);
  assert.equal(normalizeTrashRetention('abc'), 30);
  assert.equal(normalizeTrashRetention(0), 0);
  assert.equal(normalizeTrashRetention(4000), 30);
  const a = { id: 'a', host: 'a.com', title: 'A' };
  const b = { id: 'b', host: 'b.com', title: 'B' };
  const data = { entries: [a, b], trash: [] };
  const ids = moveEntriesToTrash(data, [a]);
  assert.equal(ids.length, 1);
  assert.deepEqual(data.entries.map((e) => e.id), ['b']);
  assert.equal(data.trash[0].entry.id, 'a');
  const summary = trashSummary(data.trash[0]);
  assert.equal(summary.title, 'A');
  assert.equal(summary.host, 'a.com');
  assert.equal(pruneTrash(data, 30), 0);
  data.trash[0].deletedAt = Date.now() - 31 * 86_400_000;
  assert.equal(pruneTrash(data, 30), 1);
  assert.equal(data.trash.length, 0);
});

test('pushPasswordHistory keeps the newest password first and caps history', () => {
  const entry = { password: 'new', updatedAt: 100, history: [{ password: 'new', changedAt: 50 }, { password: 'old', changedAt: 10 }] };
  pushPasswordHistory(entry);
  assert.equal(entry.history[0].password, 'new');
  assert.equal(entry.history[0].changedAt, 100);
  assert.equal(entry.history.filter((h) => h.password === 'new').length, 1);
  assert.equal(entry.history[1].password, 'old');
  for (let i = 0; i < 10; i += 1) {
    entry.password = `p${i}`;
    entry.updatedAt = 200 + i;
    pushPasswordHistory(entry);
  }
  assert.equal(entry.history.length, 5);
  assert.equal(entry.history[0].password, 'p9');
  pushPasswordHistory({});
});
