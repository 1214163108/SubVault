// Lightweight UI localization.
//
// Chinese is the source language of this project. When the effective UI
// language is English we translate rendered text nodes and common attributes
// against a bundled dictionary (src/lib/i18n-en.js). Unknown strings fall back
// to Chinese instead of showing a broken key, and user data (account
// titles/usernames) is never rewritten because it will not match a dictionary
// key exactly.
//
// Original Chinese values are cached per text node/attribute so switching the
// in-extension language back to Chinese can restore the UI without a reload.
// The MutationObserver only touches the nodes a mutation actually reported,
// instead of re-walking the whole observed subtree on every re-render.
// The English dictionary (~90 KB) is loaded on demand so Chinese users (the
// default) do not pay for parsing it on every page start.
let EN = null;
let dictionaryPromise = null;

/** True once the English dictionary has been loaded into memory. */
export function isDictionaryLoaded() {
  return EN !== null;
}

/**
 * Load the English dictionary (no-op when already loaded). Callers await this
 * before the first render in English mode; `tr()` returns the source text
 * until then, so nothing breaks if it is called early.
 * @returns {Promise<object|null>}
 */
export function loadI18nDictionary() {
  if (EN) return Promise.resolve(EN);
  if (!dictionaryPromise) {
    dictionaryPromise = import('./i18n-en.js')
      .then((mod) => {
        EN = mod.EN;
        return EN;
      })
      .catch(() => {
        dictionaryPromise = null;
        return null;
      });
  }
  return dictionaryPromise;
}

let cachedLocale = null;
let languageOverride = null;
const textOriginals = new WeakMap();
const textTranslated = new WeakMap();
const attributeOriginals = new WeakMap();
const attributeTranslated = new WeakMap();

function detectLocale() {
  let language = '';
  try {
    language = String(chrome?.i18n?.getUILanguage?.() || '');
  } catch {
    language = '';
  }
  if (!language) {
    try {
      language = String(globalThis.navigator?.language || '');
    } catch {
      language = '';
    }
  }
  return language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/** @returns {'zh'|'en'} */
export function uiLocale() {
  if (cachedLocale) return cachedLocale;
  cachedLocale = languageOverride || detectLocale();
  return cachedLocale;
}

/**
 * Select the effective UI language before rendering.
 * @param {'auto'|'zh-CN'|'zh'|'en'} preference
 * @returns {'zh'|'en'}
 */
export function setUiLanguage(preference) {
  if (preference === 'zh-CN' || preference === 'zh') languageOverride = 'zh';
  else if (preference === 'en') languageOverride = 'en';
  else languageOverride = null;
  cachedLocale = languageOverride || detectLocale();
  return cachedLocale;
}

export function isEnglish() {
  return uiLocale() === 'en';
}

/** Locale tag for dates, numbers and exported file names. */
export function formatLocale() {
  return isEnglish() ? 'en-US' : 'zh-CN';
}

/**
 * Translate one complete string. Returns the input unchanged for Chinese mode
 * or when no translation is known.
 * @param {string} text
 */
export function tr(text) {
  if (!isEnglish() || typeof text !== 'string') return text;
  const key = text.trim();
  const hit = EN?.[key];
  if (!hit) return text;
  return text.replace(key, hit);
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'CODE', 'PRE']);

function shouldSkipElement(element) {
  if (!element || element.nodeType !== 1) return false;
  if (SKIP_TAGS.has(element.tagName)) return true;
  if (element.closest?.('[data-i18n-raw], [contenteditable="true"]')) return true;
  return false;
}

function translateTextNode(node) {
  const current = node.nodeValue;
  if (!current) return;
  if (shouldSkipElement(node.parentElement)) return;
  // Our own English write: the observer reports it as characterData.
  if (textTranslated.get(node) === current) return;
  if (!/[\u4e00-\u9fff]/.test(current)) {
    textOriginals.delete(node);
    textTranslated.delete(node);
    return;
  }
  const key = current.trim();
  const hit = EN?.[key];
  if (!hit) {
    // The application replaced the text with something we do not translate.
    textOriginals.delete(node);
    textTranslated.delete(node);
    return;
  }
  textOriginals.set(node, current);
  const next = current.replace(key, hit);
  if (next !== current) {
    textTranslated.set(node, next);
    node.nodeValue = next;
  }
}

function restoreTextNode(node) {
  const original = textOriginals.get(node);
  if (original == null) return;
  const current = node.nodeValue;
  if (current === original) return;
  if (textTranslated.get(node) === current) {
    node.nodeValue = original;
    return;
  }
  // The application replaced the text while it was translated; keep its new
  // text as the source instead of restoring a stale original.
  textOriginals.set(node, current);
  textTranslated.delete(node);
}

const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];

function forgetAttribute(element, attr) {
  const originals = attributeOriginals.get(element);
  if (originals) delete originals[attr];
  const translated = attributeTranslated.get(element);
  if (translated) delete translated[attr];
}

function translateAttribute(element, attr) {
  if (!element || element.nodeType !== 1) return;
  const current = element.getAttribute?.(attr);
  if (current == null) return;
  const translated = attributeTranslated.get(element);
  // Our own English write: the observer reports it as an attribute mutation.
  if (translated && translated[attr] === current) return;
  if (!/[\u4e00-\u9fff]/.test(current)) {
    forgetAttribute(element, attr);
    return;
  }
  const key = current.trim();
  const hit = EN?.[key];
  if (!hit) {
    forgetAttribute(element, attr);
    return;
  }
  let originals = attributeOriginals.get(element);
  if (!originals) {
    originals = Object.create(null);
    attributeOriginals.set(element, originals);
  }
  originals[attr] = current;
  const next = current.replace(key, hit);
  if (next !== current) {
    let mine = translated;
    if (!mine) {
      mine = Object.create(null);
      attributeTranslated.set(element, mine);
    }
    mine[attr] = next;
    element.setAttribute(attr, next);
  }
}

function restoreAttribute(element, attr) {
  if (!element || element.nodeType !== 1) return;
  const originals = attributeOriginals.get(element);
  if (!originals || !(attr in originals)) return;
  const original = originals[attr];
  const current = element.getAttribute?.(attr);
  if (current == null || current === original) return;
  const translated = attributeTranslated.get(element);
  if (translated && translated[attr] === current) {
    element.setAttribute(attr, original);
    return;
  }
  // The application replaced the attribute while it was translated.
  originals[attr] = current;
  if (translated) delete translated[attr];
}

function eachAttribute(root, callback) {
  const selector = ATTRS.map((attr) => `[${attr}]`).join(',');
  let elements;
  try {
    elements = root.querySelectorAll(selector);
  } catch {
    return;
  }
  for (const element of elements) {
    for (const attr of ATTRS) {
      if (element.hasAttribute?.(attr)) callback(element, attr);
    }
  }
}

function translateAttributes(root) {
  if (root.nodeType === 1) {
    for (const attr of ATTRS) {
      if (root.hasAttribute?.(attr)) translateAttribute(root, attr);
    }
  }
  eachAttribute(root, (element, attr) => translateAttribute(element, attr));
}

function restoreAttributes(root) {
  if (root.nodeType === 1) {
    for (const attr of ATTRS) {
      if (root.hasAttribute?.(attr)) restoreAttribute(root, attr);
    }
  }
  eachAttribute(root, (element, attr) => restoreAttribute(element, attr));
}

/**
 * Translate (or restore) the existing DOM under `root`.
 * @param {ParentNode & {ownerDocument?: Document}} root
 */
export function applyI18n(root) {
  if (!root) return;
  if (isEnglish() && !EN) {
    // Dictionary not loaded yet: fetch it, then translate whatever is rendered.
    void loadI18nDictionary().then(() => {
      if (isEnglish()) applyI18n(root);
    });
    return;
  }
  const doc = root.ownerDocument || root;
  try {
    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes = [];
    let node = walker.nextNode();
    while (node) {
      nodes.push(node);
      node = walker.nextNode();
    }
    if (isEnglish()) {
      for (const textNode of nodes) translateTextNode(textNode);
      translateAttributes(root);
      doc.documentElement?.setAttribute?.('lang', 'en');
    } else {
      for (const textNode of nodes) restoreTextNode(textNode);
      restoreAttributes(root);
      doc.documentElement?.setAttribute?.('lang', 'zh-CN');
    }
  } catch {
    /* translation is best-effort and must never break the UI */
  }
}

/**
 * Apply translations now and keep watching for re-renders.
 * Only the nodes reported by mutations are processed, so re-rendering one
 * small widget no longer re-walks the whole page.
 * @param {ParentNode} root
 * @returns {MutationObserver|null}
 */
export function installI18n(root) {
  if (!root) return null;
  applyI18n(root);
  const observer = new MutationObserver((records) => {
    try {
      const english = isEnglish();
      for (const record of records) {
        if (record.type === 'childList') {
          if (!english) continue;
          for (const node of record.addedNodes) {
            if (node.nodeType === 3) translateTextNode(node);
            else if (node.nodeType === 1) applyI18n(node);
          }
        } else if (record.type === 'characterData') {
          if (english) translateTextNode(record.target);
          else restoreTextNode(record.target);
        } else if (record.type === 'attributes') {
          const attr = record.attributeName;
          if (!attr || !ATTRS.includes(attr)) continue;
          if (english) translateAttribute(record.target, attr);
          else restoreAttribute(record.target, attr);
        }
      }
    } catch {
      /* translation is best-effort and must never break the UI */
    }
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ATTRS,
  });
  return observer;
}
