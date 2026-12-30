import {
  clearClipboard,
  clipboardMessage,
  copyText,
  faviconUrl,
  formatDateTime,
  makeToast,
  readFileBase64,
  send,
} from '../lib/client.js';
import {
  hostFromUrl,
  isHostIsolated,
  normalizeHost,
  normalizePort,
  parseHttpUrl,
  suggestBaseDomain,
} from '../lib/domain.js';
import { generatePassphrase, generatePassword } from '../lib/generator.js';
import { passwordStrength } from '../lib/crypto.js';
import { evaluateMasterPassword } from '../lib/strength.js';
import {
  applyI18n,
  installI18n,
  isEnglish,
  loadI18nDictionary,
  setUiLanguage,
  tr,
} from '../lib/i18n.js';
import { classifyNotice, notifyEnabled } from '../lib/notify.js';
import { installPrivacyShield } from '../lib/privacy.js';
import { assertDeviceCredential, describeVerificationError } from '../lib/webauthn.js';

const $ = (id) => document.getElementById(id);
const baseToast = makeToast($('toast'));
// Notification categories are configured in Settings → 提示消息. Hidden notices never block the action itself.
function toast(message, optionsOrDetail = {}, maybeOptions = {}) {
  const options = optionsOrDetail && typeof optionsOrDetail === 'object' ? optionsOrDetail : maybeOptions || {};
  const detail = typeof optionsOrDetail === 'string' ? optionsOrDetail : '';
  const category = options.category || classifyNotice(message, detail);
  if (!notifyEnabled(state.settings, category)) return;
  baseToast(message, optionsOrDetail, maybeOptions);
}

const ICON = {
  key: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M14.5 3a6.5 6.5 0 0 0-6.2 8.5L3 16.8V21h4.2l1.2-1.2v-2.3h2.3l1.2-1.2V15l1.4-.7A6.5 6.5 0 1 0 14.5 3Zm2.4 4.6a1.7 1.7 0 1 1 0 3.4 1.7 1.7 0 0 1 0-3.4Z"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8 3h9a3 3 0 0 1 3 3v11h-2V6a1 1 0 0 0-1-1H8V3Zm-2 4h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm0 2v10h9V9H6Z"/></svg>',
  user: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Zm0 2c-4.2 0-7.5 2.1-7.5 4.8V21h15v-2.2C19.5 16.1 16.2 14 12 14Z"/></svg>',
  totp: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8Zm1-13h-2v6l5 3 .9-1.6-3.9-2.3Z"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M4 20h4.2l10.9-10.9a1.5 1.5 0 0 0 0-2.1l-2.1-2.1a1.5 1.5 0 0 0-2.1 0L4 15.8V20Zm2-3.6 9.9-9.9 1.6 1.6L7.6 18H6v-1.6Z"/></svg>',
};

const state = {
  host: '',
  port: '',
  tabId: null,
  initialized: false,
  locked: true,
  settings: {},
  matches: [],
  pending: [],
  siteKey: '',
  isolated: false,
  stats: null,
  quickPassword: '',
  rowOtps: new Map(),
  rowOtpTimer: 0,
  totpEntryId: '',
  totpRemaining: 0,
  totpPeriod: 30,
  totpKind: 'totp',
  totpCounter: 0,
  totpUsername: '',
  totpTimer: 0,
  lastActivity: 0,
  autoLockTimer: 0,
  searchQuery: '',
  searchResults: [],
  searchTotal: 0,
  searchTimer: 0,
  reauthResolve: null,
  popupTab: 'site',
};

const views = {
  loading: $('loadingView'),
  setup: $('setupView'),
  locked: $('lockedView'),
  vault: $('vaultView'),
};

function setView(name) {
  for (const [key, element] of Object.entries(views)) {
    element.hidden = key !== name;
  }
  document.body.dataset.view = name;
  document.querySelector('.app')?.classList.toggle('is-vault', name === 'vault');
  renderAutoLockCountdown();
}

const POPUP_TABS = ['site', 'search', 'tools'];

function popupTabFromHash() {
  const raw = String(location.hash || '').replace(/^#/, '').trim();
  return POPUP_TABS.includes(raw) ? raw : 'site';
}

/** Switch the popup's main tab; keeps the tab in the URL hash so refreshes stick. */
function selectPopupTab(tab, { focus = false, updateHash = true } = {}) {
  const next = POPUP_TABS.includes(tab) ? tab : 'site';
  state.popupTab = next;
  for (const button of document.querySelectorAll('.popup-tab')) {
    const active = button.dataset.popupTab === next;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
    button.tabIndex = active ? 0 : -1;
    if (active && focus) button.focus();
  }
  for (const panel of document.querySelectorAll('.popup-panel')) {
    panel.hidden = panel.dataset.popupPanel !== next;
  }
  if (updateHash) {
    try {
      history.replaceState(null, '', next === 'site' ? location.pathname + location.search : '#' + next);
    } catch {
      /* hash sync is cosmetic */
    }
  }
  if (next === 'search') $('vaultSearchInput')?.focus();
  return next;
}

/** Live "locks in mm:ss" hint for the unlocked view; 0 disables auto-lock. */
function renderAutoLockCountdown() {
  const element = $('autoLockCountdown');
  if (!element) return;
  if (!state.initialized || state.locked || document.body.dataset.view !== 'vault') {
    element.hidden = true;
    return;
  }
  const minutes = Number(state.settings?.autoLockMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    element.hidden = false;
    element.textContent = '自动锁定已关闭';
    return;
  }
  const remaining = (state.lastActivity || 0) + minutes * 60000 - Date.now();
  if (remaining <= 0) {
    element.hidden = false;
    element.textContent = '即将自动锁定…';
    return;
  }
  const seconds = Math.ceil(remaining / 1000);
  const mm = Math.floor(seconds / 60);
  const ss = String(seconds % 60).padStart(2, '0');
  element.hidden = false;
  element.textContent = isEnglish()
    ? `Auto-lock in ${mm}:${ss}`
    : `空闲 ${mm}:${ss} 后自动锁定`;
}

function applyTheme(theme = 'system') {
  const value = ['system', 'light', 'dark'].includes(theme) ? theme : 'system';
  if (value === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = value;
  }
}

function applyMaterial(material = 'solid') {
  document.documentElement.dataset.material = ['solid', 'glass', 'liquid'].includes(material)
    ? material
    : 'solid';
}

function applyAppearance(settings = state.settings || {}) {
  applyTheme(settings.theme);
  applyMaterial(settings.material);
  document.documentElement.dataset.accent =
    ['indigo', 'ocean', 'emerald', 'rose', 'amber', 'violet'].includes(settings.accentColor)
      ? settings.accentColor
      : 'indigo';
  document.documentElement.dataset.glass = ['soft', 'strong', 'ultra'].includes(settings.glassStrength)
    ? settings.glassStrength
    : 'strong';
  document.documentElement.dataset.radius = ['soft', 'round', 'square'].includes(settings.uiRadius)
    ? settings.uiRadius
    : 'soft';
}

function setError(element, message) {
  if (!element) return;
  element.textContent = message || '';
  element.hidden = !message;
}

function scoreColor(score) {
  return ['#ef4444', '#f59e0b', '#eab308', '#22c55e', '#15803d'][score] || '#94a3b8';
}

function updateStrength(input, bar, text) {
  if (!input || !bar || !text) return;
  const value = input.value;
  if (!value) {
    bar.style.width = '0%';
    text.textContent = '未输入';
    return;
  }
  const result = passwordStrength(value);
  bar.style.width = `${[10, 30, 55, 78, 100][result.score]}%`;
  bar.style.background = scoreColor(result.score);
  text.textContent = result.label;
}

let masterStrengthToken = 0;

async function updateMasterStrength(input, bar, text) {
  if (!input || !bar || !text) return;
  const value = input.value;
  const hint = $('setupStrengthHint');
  const ackLabel = $('setupStrengthAckLabel');
  if (!value) {
    bar.style.width = '0%';
    bar.style.background = '#94a3b8';
    text.textContent = '未输入';
    if (hint) {
      hint.hidden = true;
      hint.textContent = '';
    }
    if (ackLabel) ackLabel.hidden = true;
    return;
  }
  const token = ++masterStrengthToken;
  const result = await evaluateMasterPassword(value);
  if (token !== masterStrengthToken || input.value !== value) return;
  bar.style.width = `${result.percent}%`;
  bar.style.background = scoreColor(result.score);
  text.textContent = isEnglish()
    ? `${result.label} · ~${Math.round(result.bits)} bits`
    : `${result.label} · 约 ${Math.round(result.bits)} bits`;
  if (hint) {
    hint.hidden = !result.message;
    hint.textContent = result.message || '';
    hint.classList.toggle('is-danger', result.blocked);
  }
  if (ackLabel) {
    ackLabel.hidden = !result.needsConfirm;
    if (!result.needsConfirm) $('setupStrengthAck').checked = false;
  }
}

function setBusy(button, busy, label) {
  if (!button) return;
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = label || '处理中…';
    button.disabled = true;
  } else {
    button.textContent = button.dataset.label || button.textContent;
    button.disabled = false;
  }
}

async function init() {
  installI18n(document.body);
  installPrivacyShield();
  bindEvents();
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  state.tabId = tab?.id ?? null;
  state.host = hostFromUrl(tab?.url || '');
  try {
    state.port = new URL(tab?.url || '').port || '';
  } catch {
    state.port = '';
  }
  await refresh();
  clearInterval(state.rowOtpTimer);
  state.rowOtpTimer = setInterval(() => void updateRowOtps(), 1000);
  clearInterval(state.autoLockTimer);
  state.autoLockTimer = setInterval(renderAutoLockCountdown, 1000);
}

function renderVaultSwitch(result) {
  const row = $('vaultSwitchRow');
  const select = $('vaultSwitchSelect');
  if (!row || !select) return;
  const vaults = Array.isArray(result.vaults) ? result.vaults : [];
  if (vaults.length < 2) {
    row.hidden = true;
    return;
  }
  select.replaceChildren();
  for (const vault of vaults) {
    const option = document.createElement('option');
    option.value = vault.id;
    option.textContent = vault.name;
    select.append(option);
  }
  const activeId = result.activeVaultId || vaults[0]?.id;
  if (activeId && vaults.some((vault) => vault.id === activeId)) select.value = activeId;
  row.hidden = false;
}

async function refresh() {
  setView('loading');
  const result = await send('SV_POPUP_STATE', { host: state.host, port: state.port });
  if (!result.ok) {
    state.initialized = true;
    state.locked = true;
    setView('locked');
    $('lockBtn').hidden = true;
    setError($('unlockError'), result.error || '无法读取密码库');
    return;
  }

  state.initialized = Boolean(result.initialized);
  state.locked = Boolean(result.locked);
  state.settings = result.settings || {};
  state.lastActivity = Number(result.lastActivity) || 0;
  setUiLanguage(state.settings.uiLanguage || 'auto');
  if (isEnglish()) await loadI18nDictionary();
  applyI18n(document.body);
  applyAppearance(state.settings);
  applyQuickGenOptions();

  if (!state.initialized) {
    $('lockBtn').hidden = true;
    setView('setup');
    $('syncImportPrompt').hidden = true;
    $('syncImportForm').hidden = true;
    $('setupForm').hidden = true;
    void detectPopupImport();
    return;
  }

  if (state.locked) {
    $('lockBtn').hidden = true;
    setView('locked');
    const minutes = Number(state.settings.autoLockMinutes);
    renderUnlockVaults(result);
    void refreshDeviceUnlock(result);
    $('autoLockHint').textContent =
      Number.isFinite(minutes) && minutes > 0
        ? isEnglish()
          ? `Auto-lock after ${minutes} minutes idle; your master password is only used on this device.`
          : `空闲 ${minutes} 分钟后自动锁定；主密码只在本机使用。`
        : isEnglish()
          ? 'Stays unlocked until the browser closes; your master password is only used on this device.'
          : '浏览器关闭前保持解锁；主密码只在本机使用。';
    setError($('unlockError'), '');
    $('unlockPassword').focus();
    void detectPopupTakeover();
    return;
  }

  $('lockBtn').hidden = false;
  state.matches = Array.isArray(result.matches) ? result.matches : [];
  state.pending = Array.isArray(result.pending) ? result.pending : [];
  state.siteKey = result.siteKey || '';
  state.isolated = Boolean(result.isolated);
  state.stats = result.stats || null;
  renderVaultSwitch(result);
  renderVault();
  void refreshProfiles();
  setView('vault');
  selectPopupTab(popupTabFromHash(), { updateHash: false });
}

/**
 * Offer to adopt the vault that another browser published to the host. Without
 * this entry an existing local vault has no way to reach the other one, and the
 * two silently stay separate.
 */
async function detectPopupTakeover() {
  const box = $('takeoverBox');
  if (!box) return;
  const info = await send('SV_SYNC_REMOTE_INFO');
  box.hidden = !(info?.ok && info.exists && info.differs);
  if ($('takeoverKeyFileRow')) $('takeoverKeyFileRow').hidden = !info?.remoteKeyFile;
}

async function takeoverPopupVault() {
  const password = window.prompt(
    '输入同步目录里那个密码库的主密码。\n\n当前本机密码库会被替换，替换前会自动保留一份快照。',
  );
  if (!password) return;
  const file = $('takeoverKeyFile')?.files?.[0];
  const keyFileBase64 = file ? await readFileBase64(file) : '';
  const button = $('takeoverBtn');
  if (button) button.disabled = true;
  const result = await send('SV_SYNC_TAKEOVER', { password, keyFileBase64 });
  if (button) button.disabled = false;
  if (!result.ok) {
    setError($('unlockError'), result.error || '替换失败');
    return;
  }
  setError($('unlockError'), '');
  await refresh();
}

async function detectPopupImport() {
  const status = await send('SV_SYNC_STATUS');
  if (state.initialized) return;
  if (status.ok && status.exists) {
    $('syncImportPrompt').hidden = false;
    $('setupForm').hidden = true;
    $('syncImportChoose').focus();
    return;
  }
  $('setupForm').hidden = false;
  $('setupPassword').focus();
}

async function refreshProfiles() {
  const bar = $('profileBar');
  const select = $('profileSelect');
  if (!bar || !select) return;
  const result = await send('SV_LIST_PROFILES');
  if (!result.ok) {
    bar.hidden = true;
    return;
  }
  const profiles = Array.isArray(result.profiles) ? result.profiles : [];
  select.replaceChildren();
  for (const profile of profiles) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = profile.name;
    select.append(option);
  }
  bar.hidden = profiles.length === 0;
}

async function fillProfile() {
  const id = $('profileSelect')?.value;
  if (!id || !state.tabId) {
    toast('当前页面不支持填充');
    return;
  }
  const result = await new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(state.tabId, { type: 'SV_FILL_PROFILE_BY_ID', id }, (response) => {
        void chrome.runtime.lastError;
        resolve(response || { ok: false });
      });
    } catch {
      resolve({ ok: false });
    }
  });
  if (!result.ok) {
    toast(result.error || '没有找到可填入的资料字段', { error: true });
    return;
  }
  toast('身份资料', '已填入当前页面');
}

function setSyncPromptDismissed(value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ syncPromptDismissed: Boolean(value) }, resolve);
  });
}

async function importPopupVault() {
  const password = $('syncImportPassword').value;
  if (!password) {
    setError($('syncImportError'), '请输入已有密码库的主密码');
    return;
  }
  const button = $('syncImportConfirm');
  setBusy(button, true, '导入中…');
  const file = $('syncImportKeyFile')?.files?.[0];
  const keyFileBase64 = file ? await readFileBase64(file) : '';
  const result = await send('SV_SYNC_IMPORT', { password, keyFileBase64 });
  setBusy(button, false);
  if (!result.ok) {
    setError($('syncImportError'), result.error || '导入失败');
    return;
  }
  await setSyncPromptDismissed(false);
  $('syncImportPassword').value = '';
  await refresh();
}

async function refreshPopupSync() {
  const banner = $('syncBanner');
  if (!banner) return;
  if (!state.stats) {
    banner.hidden = true;
    return;
  }
  const dismissed = await new Promise((resolve) => {
    chrome.storage.local.get('syncPromptDismissed', (value) =>
      resolve(Boolean(value?.syncPromptDismissed)),
    );
  });
  if (dismissed) {
    banner.hidden = true;
    return;
  }
  const result = await send('SV_SYNC_STATUS');
  banner.hidden = !result.ok || !result.exists || Number(state.stats.total) > 0;
}

async function syncPopupExisting() {
  const password = window.prompt(
    '检测到本机已有 SubVault 密码库。\n同步会使用已有密码库的主密码；当前新密码库为空，同步后当前主密码将被替换。\n请输入浏览器 A 的主密码：',
  );
  if (!password) return;
  const button = $('syncPullBtn');
  setBusy(button, true, '同步中…');
  const result = await send('SV_SYNC_PULL', { password });
  setBusy(button, false);
  if (!result.ok) {
    window.alert(result.error || '同步失败');
    return;
  }
  await refresh();
}


function currentQuickOptions() {
  const fallback = state.settings?.generatorOptions || {};
  const read = (id, key) => {
    const el = $(id);
    return el ? el.checked : fallback[key] !== false;
  };
  return {
    length: Math.min(128, Math.max(8, Number($('quickGenLength')?.value) || Number(fallback.length) || 20)),
    upper: read('quickGenUpper', 'upper'),
    lower: read('quickGenLower', 'lower'),
    digits: read('quickGenDigits', 'digits'),
    symbols: read('quickGenSymbols', 'symbols'),
    readable: read('quickGenReadable', 'readable'),
    pin: false,
  };
}

function applyQuickGenOptions() {
  const options = state.settings?.generatorOptions || {};
  if ($('quickGenLength')) $('quickGenLength').value = String(options.length || 20);
  for (const [id, key] of [['quickGenUpper', 'upper'], ['quickGenLower', 'lower'], ['quickGenDigits', 'digits'], ['quickGenSymbols', 'symbols'], ['quickGenReadable', 'readable']]) {
    if ($(id)) $(id).checked = options[key] !== false;
  }
}

function quickGenerate() {
  const options = currentQuickOptions();
  const generatorOptions = state.settings?.generatorOptions || {};
  const value =
    generatorOptions.mode === 'passphrase'
      ? generatePassphrase({
          words: generatorOptions.words,
          separator: generatorOptions.separator,
          capitalize: generatorOptions.capitalize,
          includeNumber: generatorOptions.includeNumber,
        })
      : generatePassword(options);
  state.quickPassword = value;
  if ($('quickGenOutput')) $('quickGenOutput').textContent = value;
}

let quickSaveTimer = 0;
function persistQuickOptions() {
  const generatorOptions = currentQuickOptions();
  state.settings = { ...(state.settings || {}), generatorOptions };
  clearTimeout(quickSaveTimer);
  quickSaveTimer = setTimeout(() => {
    void send('SV_SET_SETTINGS', { settings: { generatorOptions } });
  }, 250);
  quickGenerate();
}

async function updateRowOtps(force = false) {
  const now = Date.now();
  const elements = [...document.querySelectorAll('[data-otp-code]')];
  if (!elements.length) return;
  for (const element of elements) {
    const id = element.dataset.otpCode;
    let record = state.rowOtps.get(id);
    const stale = !record || (record.type !== 'hotp' && record.expiresAt <= now);
    if (force || stale) {
      const result = await send('SV_GET_TOTP_CODE', { id });
      if (!result.ok) continue;
      record = {
        code: result.code,
        type: result.type || 'totp',
        counter: Number(result.counter) || 0,
        period: Number(result.period) || 30,
        expiresAt: now + (Number(result.remaining) || 0) * 1000,
      };
      state.rowOtps.set(id, record);
    }
    if (!record) continue;
    const remaining = Math.max(0, Math.ceil((record.expiresAt - now) / 1000));
    const codeNode = document.querySelector(`[data-otp-code="${CSS.escape(id)}"]`);
    const metaNode = document.querySelector(`[data-otp-meta="${CSS.escape(id)}"]`);
    if (codeNode) {
      codeNode.textContent = record.code;
      codeNode.dataset.otpKind = record.type;
    }
    if (metaNode) {
      metaNode.textContent =
        record.type === 'hotp'
          ? `#${record.counter}`
          : record.type === 'steam'
            ? `Steam ${remaining}s`
            : `${remaining}s`;
    }
  }
}

async function copyRowOtp(id) {
  const record = state.rowOtps.get(id);
  const advance = record?.type === 'hotp';
  const result = await send('SV_GET_TOTP_CODE', {
    id,
    ...(advance ? { advance: true, counter: (record.counter || 0) + 1 } : {}),
  });
  if (!result.ok) return toast(result.error || '无法生成动态码', { error: true });
  if (advance) {
    state.rowOtps.set(id, {
      code: result.code,
      type: 'hotp',
      counter: Number(result.counter) || 0,
      period: 0,
      expiresAt: 0,
    });
    void updateRowOtps(true);
  }
  const ok = await copyText(result.code);
  toast(ok ? clipboardMessage('动态码已复制', 30) : '复制失败，请手动选择', { error: !ok });
}

function renderVault() {
  const host = state.host;
  const displayHost = state.port ? `${host}:${state.port}` : host;
  $('siteHost').textContent = host ? displayHost : '当前页面不支持填充';
  $('siteAvatar').textContent = host ? host.charAt(0).toUpperCase() : '—';
  void refreshPopupSync();

  if (!host) {
    $('siteMode').textContent = '打开 http/https 网页后可使用自动填充';
  } else if (state.isolated) {
    $('siteMode').textContent = isEnglish()
      ? `Isolated subdomain · accounts for ${displayHost} are not shared with other subdomains`
      : `独立子域 · ${displayHost} 的账号不与其他子域共享`;
  } else {
    const sharedBase = state.siteKey || suggestBaseDomain(host);
    $('siteMode').textContent = isEnglish()
      ? `Shared main domain · all subdomains of ${sharedBase} share these accounts`
      : `主域共享 · ${sharedBase} 下所有子域共用`;
  }

  $('matchCount').textContent = host
    ? isEnglish()
      ? `${state.matches.length} account${state.matches.length === 1 ? '' : 's'}`
      : `${state.matches.length} 个账号`
    : '';
  $('siteTitle').hidden = !host;
  $('siteTitleText').textContent = '本站账号';
  document.querySelector('.app')?.classList.toggle('no-site', !host);
  if (!state.quickPassword) quickGenerate();
  void updateRowOtps(true);
  renderPending();
  renderMatches();
  renderSearchResults();
}

function renderPending() {
  const container = $('pendingList');
  container.replaceChildren();
  for (const item of state.pending) {
    const card = document.createElement('div');
    card.className = 'pending-card';

    const kicker = document.createElement('div');
    kicker.className = 'pending-kicker';
    kicker.textContent = item.existing ? '更新登录密码' : '保存新账号';

    const title = document.createElement('div');
    title.className = 'pending-title';
    title.textContent = item.username || item.host;

    const sub = document.createElement('div');
    sub.className = 'pending-sub';
    sub.textContent = `${item.host}${
      item.createdAt ? ` · ${formatDateTime(item.createdAt)}` : ''
    }`;

    const actions = document.createElement('div');
    actions.className = 'pending-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'btn primary';
    save.textContent = item.existing ? '更新账号' : '保存账号';
    save.addEventListener('click', () => void savePending(item.id, save));
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'btn';
    dismiss.textContent = '忽略';
    dismiss.addEventListener('click', () => void dismissPending(item.id));
    actions.append(save, dismiss);

    card.append(kicker, title, sub, actions);
    container.appendChild(card);
  }
}

function buildEntryRow(entry, { showHost = false } = {}) {
  const row = document.createElement('div');
  row.className = 'entry-row';

  const avatar = document.createElement('div');
  avatar.className = 'entry-avatar';
  avatar.textContent =
    (entry.username || entry.title || entry.host || '?').trim().charAt(0).toUpperCase() || '?';
  const icon = faviconUrl(entry.host, 32);
  if (icon) {
    const img = document.createElement('img');
    img.className = 'entry-favicon';
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => avatar.classList.add('has-favicon'));
    img.addEventListener('error', () => img.remove());
    img.src = icon;
    avatar.appendChild(img);
  }

  const body = document.createElement('div');
  body.className = 'entry-body';
  const user = document.createElement('div');
  user.className = 'entry-user';
  user.textContent = entry.username || entry.title || '未填写账号';
  const meta = document.createElement('div');
  meta.className = 'entry-meta';
  const bits = [];
  if (showHost && entry.host) bits.push(entry.host);
  // The site is already shown in the header; only surface a custom title that
  // adds information beyond the host and the username.
  const customTitle = entry.title && entry.title !== entry.host && entry.title !== user.textContent;
  if (customTitle) bits.push(entry.title);
  if (entry.expiry === 'expired') bits.push('已过期');
  else if (entry.expiry === 'expiring') bits.push('即将到期');
  if (entry.requireReauth) bits.push('需二次验证');
  bits.push(`${tr('记录于')} ${formatDateTime(entry.passwordChangedAt)}`);
  meta.textContent = bits.join(' · ');
  body.append(user, meta);
  if (entry.hasTotp) {
    const otp = document.createElement('div');
    otp.className = 'entry-otp';
    const code = document.createElement('strong');
    code.dataset.otpCode = entry.id;
    code.textContent = '------';
    const metaOtp = document.createElement('span');
    metaOtp.dataset.otpMeta = entry.id;
    metaOtp.textContent = '';
    const copyOtp = document.createElement('button');
    copyOtp.type = 'button';
    copyOtp.className = 'entry-otp-copy';
    copyOtp.title = '复制动态码';
    copyOtp.textContent = '复制';
    copyOtp.addEventListener('click', (event) => {
      event.stopPropagation();
      void copyRowOtp(entry.id);
    });
    otp.append(code, metaOtp, copyOtp);
    body.appendChild(otp);
  }

  const actions = document.createElement('div');
  actions.className = 'entry-actions';
  const fill = iconButton(ICON.key, '填充到当前页面', 'fill');
  fill.disabled = !state.tabId || !state.host;
  fill.addEventListener('click', () => void fillEntry(entry.id));
  const copyUser = iconButton(ICON.user, '复制用户名');
  copyUser.addEventListener('click', () => void copyValue(entry.username, '用户名已复制'));
  const copyPasswordButton = iconButton(ICON.copy, '复制密码');
  copyPasswordButton.addEventListener('click', () => {
    try {
      void copyEntryPassword(entry.id).catch((error) => {
        toast(error?.message || '复制密码失败', { error: true });
      });
    } catch (error) {
      toast(error?.message || '复制密码失败', { error: true });
    }
  });
  const edit = iconButton(ICON.edit, '在设置页编辑');
  edit.addEventListener('click', () => openOptions(`#edit=${encodeURIComponent(entry.id)}`));
  actions.append(fill, copyUser, copyPasswordButton, edit);

  row.append(avatar, body, actions);
  return row;
}

function renderMatches() {
  const container = $('matchList');
  container.replaceChildren();
  const rows = state.matches;
  $('emptyMatches').hidden = rows.length > 0 || !state.host;

  for (const entry of rows) container.appendChild(buildEntryRow(entry));
}

function renderSearchResults() {
  const container = $('searchResults');
  if (!container) return;
  container.replaceChildren();
  const query = state.searchQuery.trim();
  const active = Boolean(query);
  const hint = $('searchHint');
  if (hint) hint.hidden = active;
  const summary = $('searchSummary');
  if (summary) {
    summary.hidden = !active;
    summary.textContent = active
      ? isEnglish()
        ? `${state.searchTotal} result${state.searchTotal === 1 ? '' : 's'}`
        : `${state.searchTotal} 个结果`
      : '';
  }
  container.hidden = !active;
  $('searchEmpty').hidden = !active || state.searchResults.length > 0;
  if (!active) return;
  for (const entry of state.searchResults) {
    container.appendChild(buildEntryRow(entry, { showHost: true }));
  }
}

let searchSeq = 0;

async function runSearch() {
  const query = ($('vaultSearchInput')?.value || '').trim();
  state.searchQuery = query;
  if (!query) {
    state.searchResults = [];
    state.searchTotal = 0;
    renderSearchResults();
    return;
  }
  const seq = ++searchSeq;
  const result = await send('SV_SEARCH_ENTRIES', { query, limit: 50 });
  if (seq !== searchSeq) return;
  if (!result.ok) {
    state.searchResults = [];
    state.searchTotal = 0;
    toast(result.error || '搜索失败', { error: true });
  } else {
    state.searchResults = Array.isArray(result.entries) ? result.entries : [];
    state.searchTotal = Number(result.total) || state.searchResults.length;
  }
  renderSearchResults();
}

function updatePopupTotpProgress() {
  const bar = $('totpProgressBar');
  if (!bar) return;
  const ratio = state.totpPeriod > 0 ? Math.max(0, Math.min(1, state.totpRemaining / state.totpPeriod)) : 0;
  bar.style.width = `${ratio * 100}%`;
  bar.dataset.low = ratio <= 0.2 ? 'true' : 'false';
}

function popupTotpMetaText() {
  const user = state.totpUsername || tr('无用户名');
  if (state.totpKind === 'hotp') return `${user} · ${tr('计数器')} #${state.totpCounter}`;
  if (state.totpKind === 'steam') return `${user} · Steam Guard · ${state.totpRemaining} ${tr('秒后刷新')}`;
  return `${user} · ${state.totpRemaining} ${tr('秒后刷新')}`;
}

function applyPopupTotp(result) {
  state.totpKind = result.type || 'totp';
  state.totpUsername = result.username || '';
  state.totpCounter = Number(result.counter) || 0;
  state.totpRemaining = Number(result.remaining) || 0;
  state.totpPeriod = Number(result.period) || 30;
  $('totpCode').textContent = result.code;
  $('totpCode').dataset.kind = state.totpKind;
  $('totpProgress').hidden = state.totpKind === 'hotp';
  $('totpNextBtn').hidden = state.totpKind !== 'hotp';
  updatePopupTotpProgress();
  $('totpMeta').textContent = popupTotpMetaText();
}

async function refreshPopupTotp() {
  if (!state.totpEntryId) return;
  const result = await send('SV_GET_TOTP_CODE', { id: state.totpEntryId });
  if (!result.ok) {
    toast(result.error || '无法生成动态码', { error: true });
    closeTotp();
    return;
  }
  applyPopupTotp(result);
}

async function openTotp(entry) {
  const result = await send('SV_GET_TOTP_CODE', { id: entry.id });
  if (!result.ok) {
    toast(result.error || '无法生成动态码', { error: true });
    return;
  }
  clearInterval(state.totpTimer);
  state.totpEntryId = entry.id;
  $('totpTitle').textContent = isEnglish()
    ? `${entry.title || entry.host} — one-time code`
    : `${entry.title || entry.host} 的动态码`;
  applyPopupTotp(result);
  $('totpDialog').showModal();
  state.totpTimer = setInterval(() => {
    if (state.totpKind === 'hotp') return;
    state.totpRemaining -= 1;
    if (state.totpRemaining <= 0) {
      void refreshPopupTotp();
      return;
    }
    updatePopupTotpProgress();
    $('totpMeta').textContent = popupTotpMetaText();
  }, 1000);
}

function closeTotp() {
  clearInterval(state.totpTimer);
  state.totpTimer = 0;
  state.totpEntryId = '';
  state.totpRemaining = 0;
  state.totpKind = 'totp';
  state.totpCounter = 0;
  updatePopupTotpProgress();
  $('totpCode').textContent = '------';
  $('totpCode').dataset.kind = '';
  $('totpProgress').hidden = false;
  $('totpNextBtn').hidden = true;
  $('totpMeta').textContent = '';
}

async function nextHotpCode() {
  if (!state.totpEntryId) return;
  const result = await send('SV_GET_TOTP_CODE', {
    id: state.totpEntryId,
    advance: true,
    counter: (state.totpCounter || 0) + 1,
  });
  if (!result.ok) {
    toast(result.error || '无法生成动态码', { error: true });
    return;
  }
  applyPopupTotp(result);
}

async function copyTotp() {
  const code = $('totpCode').textContent;
  if (!code || code === '------') return;
  try {
    await copyText(code);
    toast(clipboardMessage('动态码已复制', 30));
  } catch (error) {
    toast(error?.message || '复制动态码失败', { error: true });
  }
}

function iconButton(svg, title, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `icon-btn ${extraClass}`.trim();
  button.title = title;
  button.setAttribute('aria-label', title);
  button.innerHTML = svg;
  return button;
}

async function savePending(id, button) {
  const pending = state.pending.find((item) => item.id === id);
  setBusy(button, true, '保存中…');
  const result = await send('SV_SAVE_PENDING', { id });
  if (!result.ok) {
    setBusy(button, false);
    toast(result.error || '保存失败', { error: true });
    return;
  }
  const account = pending?.username || tr('当前账号');
  const savedHost = pending?.host || state.host;
  toast(
    account,
    result.updated
      ? isEnglish()
        ? `Account updated · ${savedHost}`
        : `已更新账号 · ${savedHost}`
      : isEnglish()
        ? `Account added · ${savedHost}`
        : `已新增账号 · ${savedHost}`,
  );
  await refresh();
}

async function dismissPending(id) {
  const result = await send('SV_DISMISS_PENDING', { id });
  if (!result.ok) toast(result.error || '操作失败', { error: true });
  await refresh();
}

async function fillEntry(id) {
  if (!state.tabId) {
    toast('当前页面不支持填充');
    return;
  }
  try {
    const result = await withReauthRetry(
      () =>
        new Promise((resolve) => {
          chrome.tabs.sendMessage(state.tabId, { type: 'SV_FILL_BY_ID', id }, (response) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message });
              return;
            }
            resolve(response || { ok: false });
          });
        }),
    );
    if (!result.ok) {
      if (result.cancelled) return;
      toast(result.error || '填充失败，请刷新页面后重试', { error: true });
      return;
    }
    const entry =
      state.matches.find((item) => item.id === id) ||
      state.searchResults.find((item) => item.id === id);
    toast(entry?.username || entry?.title || '当前账号', '已填入账号');
    setTimeout(() => window.close(), 320);
  } catch (error) {
    toast(error?.message || '填充失败', { error: true });
  }
}

function requestReauth() {
  return new Promise((resolve) => {
    state.reauthResolve = resolve;
    $('reauthPassword').value = '';
    setError($('reauthError'), '');
    $('reauthDialog').showModal();
    setTimeout(() => $('reauthPassword').focus(), 40);
  });
}

function settleReauth(ok) {
  const resolve = state.reauthResolve;
  state.reauthResolve = null;
  if ($('reauthDialog').open) $('reauthDialog').close();
  if (resolve) resolve(ok);
}

async function confirmReauth() {
  const password = $('reauthPassword').value;
  if (!password) {
    setError($('reauthError'), '请输入主密码');
    return;
  }
  const button = $('reauthConfirm');
  setBusy(button, true, '验证中…');
  const result = await send('SV_REAUTH', { password });
  setBusy(button, false);
  if (!result.ok) {
    setError($('reauthError'), result.error || '主密码验证失败');
    $('reauthPassword').select();
    return;
  }
  $('reauthPassword').value = '';
  settleReauth(true);
}

/** Retry once after re-verifying the master password when a sensitive entry demands it. */
async function withReauthRetry(action) {
  let result = await action();
  if (!result?.ok && /二次验证|验证主密码/.test(result?.error || '')) {
    const verified = await requestReauth();
    if (!verified) return { ok: false, cancelled: true };
    result = await action();
  }
  return result;
}

async function copyEntryPassword(id) {
  try {
    const result = await withReauthRetry(() => send('SV_GET_SECRET', { id }));
    if (!result.ok) {
      if (result.cancelled) return;
      toast(result.error || '无法读取密码', { error: true });
      return;
    }
    await copyValue(result.password, '密码已复制');
  } catch (error) {
    toast(error?.message || '复制密码失败', { error: true });
  }
}

async function copyValue(value, message) {
  if (!value) {
    toast('内容为空');
    return;
  }
  try {
    const seconds = Number(state.settings.clipboardClearSeconds) || 0;
    const ok = await copyText(value, { clearAfterSeconds: seconds });
    toast(ok ? clipboardMessage(message, seconds) : '复制失败，请手动选择', { error: !ok });
  } catch (error) {
    toast(error?.message || '复制失败，请手动选择', { error: true });
  }
}

function updateEntryPolicyHint() {
  const host = normalizeHost($('entryHost').value);
  const hint = $('entryPolicyHint');
  if (!host) {
    hint.textContent = '输入完整域名后显示匹配规则';
    return;
  }
  const isolatedDomains = Array.isArray(state.settings?.isolatedDomains)
    ? state.settings.isolatedDomains
    : [];
  if (isHostIsolated(host, isolatedDomains)) {
    hint.textContent = isEnglish()
      ? `Isolated subdomain: this account only matches ${host} and is not shared with other subdomains of the main domain.`
      : `独立子域：账号只匹配 ${host}，不会与同主域的其他子域共享。`;
  } else {
    const sharedBase = suggestBaseDomain(host);
    hint.textContent = isEnglish()
      ? `Shared main domain: all subdomains of ${sharedBase} use this account.`
      : `主域共享：${sharedBase} 下的所有子域共用这个账号。`;
  }
}

function openEntryDialog() {
  setError($('entryError'), '');
  $('entryHost').value = state.host
    ? `${state.host}${state.port ? `:${state.port}` : ''}`
    : '';
  $('entryTitle').value = '';
  $('entryUsername').value = '';
  $('entryPassword').value = '';
  $('entryPassword').type = 'password';
  $('entryReveal').textContent = '显示';
  $('entryNotes').value = '';
  if ($('entryUrls')) $('entryUrls').value = '';
  if ($('entryFolder')) $('entryFolder').value = '';
  if ($('entryTags')) $('entryTags').value = '';
  if ($('entryTotp')) $('entryTotp').value = '';
  updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  updateEntryPolicyHint();
  $('entryDialog').showModal();
  setTimeout(() => {
    // Do not steal focus if the user (or an autofill/automation) already moved
    // into a field of this dialog during the first frames after it opened.
    const dialog = $('entryDialog');
    if (!dialog.open) return;
    const active = document.activeElement;
    if (active && active !== dialog && dialog.contains(active) && active.tagName === 'INPUT') return;
    if (state.host) $('entryUsername').focus();
    else $('entryHost').focus();
  }, 40);
}

async function saveEntry() {
  setError($('entryError'), '');
  const rawHost = $('entryHost').value.trim();
  const parsedHost = parseHttpUrl(rawHost) || parseHttpUrl(`https://${rawHost}`);
  const host = normalizeHost(parsedHost?.hostname || rawHost);
  if (!host) {
    setError($('entryError'), '请输入有效的网站域名，例如 example.com');
    return;
  }
  const port = normalizePort(parsedHost?.port || '');
  const password = $('entryPassword').value;
  if (!password) {
    setError($('entryError'), '密码不能为空');
    return;
  }
  const button = $('entrySave');
  setBusy(button, true, '保存中…');
  const result = await send('SV_ADD_ENTRY', {
    entry: {
      host,
      port,
      title: $('entryTitle').value.trim(),
      username: $('entryUsername').value.trim(),
      password,
      notes: $('entryNotes').value,
      urls: ($('entryUrls')?.value || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
      folder: $('entryFolder')?.value.trim() || '',
      tags: $('entryTags')?.value || '',
      totpSecret: $('entryTotp')?.value.trim() || '',
      url: parsedHost?.href || `https://${host}${port ? `:${port}` : ''}/`,
    },
  });
  setBusy(button, false);
  if (!result.ok) {
    setError($('entryError'), result.error || '保存失败');
    return;
  }
  $('entryDialog').close();
  toast(result.updated ? '已更新现有账号' : '账号已保存');
  await refresh();
}

async function setupVault() {
  setError($('setupError'), '');
  const password = $('setupPassword').value;
  const confirm = $('setupConfirm').value;
  if (password.length < 10) {
    setError($('setupError'), '主密码至少需要 10 个字符');
    return;
  }
  if (password !== confirm) {
    setError($('setupError'), '两次输入的主密码不一致');
    return;
  }
  if (!$('setupAck').checked) {
    setError($('setupError'), '请确认你已了解主密码无法找回');
    return;
  }
  const strength = await evaluateMasterPassword(password);
  if (strength.blocked) {
    setError($('setupError'), strength.message || '主密码强度不足，请更换更长的随机密码');
    return;
  }
  if (strength.needsConfirm && !$('setupStrengthAck').checked) {
    setError($('setupError'), strength.message || '该主密码强度一般，请勾选确认后继续');
    return;
  }
  let keyFileBase64 = '';
  if ($('setupKeyFileToggle').checked) {
    const file = $('setupKeyFile').files?.[0];
    if (!file) {
      setError($('setupError'), '请选择密钥文件，或取消勾选');
      return;
    }
    try {
      keyFileBase64 = await readFileBase64(file);
    } catch {
      setError($('setupError'), '无法读取密钥文件');
      return;
    }
  }
  const button = $('setupBtn');
  setBusy(button, true, '正在创建加密密码库…');
  const result = await send('SV_SETUP', { password, keyFileBase64, weakAck: Boolean(strength.needsConfirm) });
  setBusy(button, false);
  if (!result.ok) {
    setError($('setupError'), result.error || '创建失败');
    return;
  }
  $('setupPassword').value = '';
  $('setupConfirm').value = '';
  $('setupStrengthAck').checked = false;
  $('setupKeyFileToggle').checked = false;
  $('setupKeyFileRow').hidden = true;
  if ($('setupKeyFile')) $('setupKeyFile').value = '';
  void updateMasterStrength($('setupPassword'), $('setupStrengthBar'), $('setupStrengthText'));
  toast('密码库已创建，数据仅保存在本机');
  await refresh();
}

function renderUnlockVaults(result) {
  const row = $('unlockVaultRow');
  const select = $('unlockVaultSelect');
  if (!row || !select) return;
  const vaults = Array.isArray(result.vaults) ? result.vaults : [];
  select.replaceChildren();
  for (const vault of vaults) {
    const option = document.createElement('option');
    option.value = vault.id;
    option.textContent = vault.name;
    option.dataset.keyFile = vault.keyFile ? '1' : '';
    select.append(option);
  }
  const activeId = result.activeVaultId || vaults[0]?.id;
  if (activeId && vaults.some((vault) => vault.id === activeId)) select.value = activeId;
  row.hidden = vaults.length <= 1;
  syncUnlockVaultMeta();
}

function syncUnlockVaultMeta() {
  const select = $('unlockVaultSelect');
  if (!select) return;
  const option = select.selectedOptions?.[0];
  $('unlockKeyFileRow').hidden = option?.dataset.keyFile !== '1';
  void refreshDeviceUnlock();
}

async function refreshDeviceUnlock(result = null) {
  const row = $('deviceUnlockRow');
  const hint = $('deviceUnlockHint');
  if (!row) return;
  const vaultId = $('unlockVaultSelect')?.value || result?.activeVaultId || '';
  let status = await send('SV_DEVICE_STATUS', { vaultId });
  // The native host may still be starting on the first call after a lock;
  // retry briefly so the device-unlock entry does not stay hidden by a cold start.
  for (let attempt = 0; attempt < 2 && !(status && status.ok); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    status = await send('SV_DEVICE_STATUS', { vaultId });
  }
  const available = Boolean(status.ok && status.supported && status.exists);
  const ready = Boolean(available && status.credentialId && !status.needsHello);
  row.hidden = !available;
  $('deviceUnlockBtn').dataset.credentialId = status.credentialId || '';
  $('deviceUnlockBtn').disabled = !ready;
  if (available && hint) {
    hint.textContent = ready
      ? '需要 Windows Hello 验证；绑定仅在本机有效，不保存主密码。'
      : '此绑定缺少 Windows Hello 验证，请用主密码解锁后在设置页重新启用。';
  }
}

async function unlockWithDevice() {
  const button = $('deviceUnlockBtn');
  if (!button) return;
  button.disabled = true;
  setError($('unlockError'), '');
  const vaultId = $('unlockVaultSelect')?.value || '';
  try {
    const credentialId = button.dataset.credentialId || '';
    if (!credentialId) throw new Error('此设备绑定缺少 Windows Hello 验证，请用主密码解锁后重新启用设备快速解锁');
    await assertDeviceCredential(credentialId);
    const result = await send('SV_DEVICE_UNLOCK', { vaultId, credentialId });
    if (!result.ok) {
      setError($('unlockError'), result.error || '设备快速解锁失败，请使用主密码解锁');
      return;
    }
    await refresh();
  } catch (error) {
    setError($('unlockError'), error?.name ? describeVerificationError(error) : (error?.message || '设备快速解锁失败，请使用主密码解锁'));
  } finally {
    button.disabled = false;
  }
}

async function unlockVault() {
  setError($('unlockError'), '');
  const password = $('unlockPassword').value;
  if (!password) {
    setError($('unlockError'), '请输入主密码');
    return;
  }
  let keyFileBase64 = '';
  if (!$('unlockKeyFileRow').hidden) {
    const file = $('unlockKeyFile').files?.[0];
    if (!file) {
      setError($('unlockError'), '请选择密钥文件');
      return;
    }
    try {
      keyFileBase64 = await readFileBase64(file);
    } catch {
      setError($('unlockError'), '无法读取密钥文件');
      return;
    }
  }
  const button = $('unlockBtn');
  setBusy(button, true, '正在解锁…');
  const vaultId = $('unlockVaultSelect')?.value || '';
  const result = await send('SV_UNLOCK', { password, keyFileBase64, vaultId });
  setBusy(button, false);
  if (!result.ok) {
    setError($('unlockError'), result.error || '解锁失败');
    $('unlockPassword').select();
    return;
  }
  $('unlockPassword').value = '';
  await refresh();
}

function bindRevealButtons() {
  document.querySelectorAll('.reveal[data-target]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.target);
      if (!input) return;
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      button.textContent = reveal ? '隐藏' : '显示';
    });
  });
}

function bindEvents() {
  $('setupKeyFileToggle')?.addEventListener('change', () => {
    const on = $('setupKeyFileToggle').checked;
    $('setupKeyFileRow').hidden = !on;
  });
  bindRevealButtons();

  for (const id of ['quickGenLength', 'quickGenUpper', 'quickGenLower', 'quickGenDigits', 'quickGenSymbols', 'quickGenReadable']) {
    $(id)?.addEventListener(id === 'quickGenLength' ? 'input' : 'change', persistQuickOptions);
  }
  $('quickGenRefresh')?.addEventListener('click', () => {
    state.quickPassword = '';
    quickGenerate();
  });
  $('quickGenCopy')?.addEventListener('click', async () => {
    if (!state.quickPassword) quickGenerate();
    const ok = await copyText(state.quickPassword);
    toast(ok ? '已复制生成的密码' : '复制失败，请手动选择', ok ? undefined : { error: true });
  });
  $('totpClose').addEventListener('click', () => $('totpDialog').close());
  $('totpDialog').addEventListener('close', closeTotp);
  $('totpDialog').addEventListener('click', (event) => {
    if (event.target === $('totpDialog')) $('totpDialog').close();
  });
  $('totpCopyBtn').addEventListener('click', () => void copyTotp());
  $('totpNextBtn').addEventListener('click', () => void nextHotpCode());

  $('unlockBtn').addEventListener('click', () => void unlockVault());
  $('deviceUnlockBtn')?.addEventListener('click', () => void unlockWithDevice());
  $('unlockVaultSelect')?.addEventListener('change', syncUnlockVaultMeta);
  $('vaultSwitchSelect')?.addEventListener('change', async (event) => {
    const vaultId = String(event.target.value || '');
    if (!vaultId) return;
    const result = await send('SV_SELECT_VAULT', { vaultId });
    if (!result.ok) {
      toast(result.error || '切换密码库失败', { error: true });
      await refresh();
      return;
    }
    toast('已切换密码库，请输入该密码库的主密码解锁');
    await refresh();
  });
  $('sidePanelBtn')?.addEventListener('click', async () => {
    try {
      if (!chrome.sidePanel?.open) throw new Error('当前浏览器不支持侧边栏');
      const win = await chrome.windows.getCurrent();
      await chrome.sidePanel.open({ windowId: win.id });
    } catch (error) {
      toast(error?.message || '无法打开侧边栏', { error: true });
    }
  });
  $('profileFillBtn')?.addEventListener('click', () => void fillProfile());
  $('unlockPassword').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void unlockVault();
  });

  $('setupBtn').addEventListener('click', () => void setupVault());
  $('takeoverBtn')?.addEventListener('click', () => void takeoverPopupVault());

  $('syncImportChoose').addEventListener('click', () => {
    $('syncImportPrompt').hidden = true;
    $('syncImportForm').hidden = false;
    setError($('syncImportError'), '');
    $('syncImportPassword').focus();
  });
  $('syncNewInstall').addEventListener('click', async () => {
    await setSyncPromptDismissed(true);
    $('syncImportPrompt').hidden = true;
    $('syncImportForm').hidden = true;
    $('setupForm').hidden = false;
    $('setupPassword').focus();
  });
  $('syncImportBack').addEventListener('click', () => {
    $('syncImportForm').hidden = true;
    $('syncImportPrompt').hidden = false;
    setError($('syncImportError'), '');
  });
  $('syncImportConfirm').addEventListener('click', () => void importPopupVault());
  $('syncPullBtn').addEventListener('click', () => void syncPopupExisting());
  $('setupPassword').addEventListener('input', () => {
    void updateMasterStrength($('setupPassword'), $('setupStrengthBar'), $('setupStrengthText'));
  });
  $('setupPassword').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void setupVault();
  });
  $('setupConfirm').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void setupVault();
  });

  $('lockBtn').addEventListener('click', async () => {
    await send('SV_LOCK');
    toast('密码库已锁定');
    await refresh();
  });

  $('settingsBtn').addEventListener('click', () => openOptions());
  $('manageBtn').addEventListener('click', () => openOptions());
  $('siteSettingsBtn').addEventListener('click', () => openOptions('#domains'));
  $('addBtn').addEventListener('click', openEntryDialog);
  $('clearClipboardBtn').addEventListener('click', async () => {
    const ok = await clearClipboard();
    toast(ok ? '剪贴板已清空' : '无法清空剪贴板，请手动覆盖', { error: !ok });
  });

  $('entryClose').addEventListener('click', () => $('entryDialog').close());
  $('entryCancel').addEventListener('click', () => $('entryDialog').close());
  $('entryDialog').addEventListener('click', (event) => {
    if (event.target === $('entryDialog')) $('entryDialog').close();
  });
  $('entryDialog').addEventListener('close', () => {
    $('entryPassword').value = '';
    $('entryNotes').value = '';
    if ($('entryUrls')) $('entryUrls').value = '';
    if ($('entryTotp')) $('entryTotp').value = '';
    if ($('entryFolder')) $('entryFolder').value = '';
    if ($('entryTags')) $('entryTags').value = '';
    $('entryPassword').type = 'password';
    $('entryReveal').textContent = '显示';
  });
  $('entrySave').addEventListener('click', () => void saveEntry());
  $('entryHost').addEventListener('input', updateEntryPolicyHint);
  $('entryPassword').addEventListener('input', () => {
    updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  });
  $('entryGenerate').addEventListener('click', () => {
    const generatorOptions = state.settings?.generatorOptions || {};
    $('entryPassword').value =
      generatorOptions.mode === 'passphrase'
        ? generatePassphrase({
            words: generatorOptions.words,
            separator: generatorOptions.separator,
            capitalize: generatorOptions.capitalize,
            includeNumber: generatorOptions.includeNumber,
          })
        : generatePassword({ ...generatorOptions, length: Number(generatorOptions.length) || 20 });
    $('entryPassword').type = 'text';
    $('entryReveal').textContent = '隐藏';
    updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  });
  $('entryReveal').addEventListener('click', () => {
    const input = $('entryPassword');
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    $('entryReveal').textContent = reveal ? '隐藏' : '显示';
  });
  $('entryDialog').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target.tagName !== 'TEXTAREA') {
      event.preventDefault();
      void saveEntry();
    }
  });

  $('vaultSearchInput')?.addEventListener('input', () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => void runSearch(), 120);
  });
  $('vaultSearchInput')?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      $('vaultSearchInput').value = '';
      void runSearch();
    }
  });
  for (const button of document.querySelectorAll('.popup-tab')) {
    button.addEventListener('click', () => selectPopupTab(button.dataset.popupTab));
    button.addEventListener('keydown', (event) => {
      const tabs = POPUP_TABS;
      const index = tabs.indexOf(state.popupTab);
      let next = -1;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      selectPopupTab(tabs[next], { focus: true });
    });
  }
  $('openGeneratorBtn')?.addEventListener('click', () => openOptions('#fill/generator'));
  window.addEventListener('hashchange', () => selectPopupTab(popupTabFromHash(), { updateHash: false }));
  $('reauthConfirm')?.addEventListener('click', () => void confirmReauth());
  $('reauthCancel')?.addEventListener('click', () => settleReauth(false));
  $('reauthClose')?.addEventListener('click', () => settleReauth(false));
  $('reauthDialog')?.addEventListener('cancel', (event) => {
    event.preventDefault();
    settleReauth(false);
  });
  $('reauthPassword')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void confirmReauth();
  });
  // Quick search: "/" or Ctrl/Cmd+K jumps to the search tab from anywhere in
  // the unlocked panel (ignored while typing in a field or a dialog is open).
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.altKey) return;
    if (document.body.dataset.view !== 'vault') return;
    if (document.querySelector('dialog[open]')) return;
    const target = event.target;
    const editing = Boolean(
      target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable),
    );
    const slash = event.key === '/' && !editing && !event.ctrlKey && !event.metaKey;
    const ctrlK =
      (event.ctrlKey || event.metaKey) && !event.shiftKey && String(event.key).toLowerCase() === 'k';
    if (!slash && !ctrlK) return;
    event.preventDefault();
    selectPopupTab('search');
  });
}

function openOptions(hash = '') {
  const url = chrome.runtime.getURL(`src/options/options.html${hash}`);
  chrome.tabs.create({ url });
  window.close();
}

void init();
