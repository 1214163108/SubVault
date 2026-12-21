import test from 'node:test';
import assert from 'node:assert/strict';
import { isDictionaryLoaded, loadI18nDictionary, setUiLanguage, tr } from '../src/lib/i18n.js';

test('English dictionary loads on demand and tr() works afterwards', async () => {
  setUiLanguage('zh-CN');
  assert.equal(isDictionaryLoaded(), false);
  assert.equal(tr('已泄露'), '已泄露');
  setUiLanguage('en');
  assert.equal(tr('已泄露'), '已泄露', 'before load the source text is returned');
  const dict = await loadI18nDictionary();
  assert.ok(dict && typeof dict === 'object');
  assert.equal(isDictionaryLoaded(), true);
  assert.equal(tr('已泄露'), 'Breached');
  // A second call reuses the loaded dictionary.
  assert.equal(await loadI18nDictionary(), dict);
  setUiLanguage('zh-CN');
});
