import {
  clearClipboard,
  clipboardMessage,
  copyText,
  downloadBytes,
  downloadText,
  faviconUrl,
  formatDateTime,
  formatRelative,
  isLockedError,
  makeToast,
  readFileBase64,
  send,
} from '../lib/client.js';
import { NOTIFY_DEFAULTS, classifyNotice, normalizeNotify, notifyEnabled } from '../lib/notify.js';
import { entryMatchesQuery } from '../lib/search.js';
import { CONTAINER_EXTENSION, packContainer, unpackContainer } from '../lib/container.js';
import {
  KEY_FILE_EXTENSION,
  createKeyFile,
  describeKeyFile,
  keyFileLabel,
} from '../lib/keyfile.js';
import {
  isHostIsolated,
  isValidHost,
  matchesHost,
  normalizeHost,
  normalizePort,
  parseHttpUrl,
  siteKeyFor,
  suggestBaseDomain,
} from '../lib/domain.js';
import {
  generatePassphrase,
  generatePassword,
  generatePin,
  passphraseEntropyBits,
  passwordEntropyBits,
} from '../lib/generator.js';
import { base64ToBytes, passwordStrength, sha256Hex } from '../lib/crypto.js';
import { evaluateMasterPassword } from '../lib/strength.js';
import {
  applyI18n,
  installI18n,
  isEnglish,
  loadI18nDictionary,
  setUiLanguage,
  tr,
} from '../lib/i18n.js';
import { installPrivacyShield } from '../lib/privacy.js';

/**
 * Heavy optional vendor bundles (KDBX import/export and the jsQR fallback)
 * are injected on first use so the settings page starts without parsing them.
 */
const vendorLoads = new Map();
function loadVendorScript(src) {
  if (!vendorLoads.has(src)) {
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => {
        vendorLoads.delete(src);
        script.remove();
        reject(new Error('模块加载失败，请检查扩展文件是否完整'));
      };
      document.head.appendChild(script);
    });
    vendorLoads.set(src, promise);
  }
  return vendorLoads.get(src);
}

async function loadKdbxWeb() {
  if (typeof globalThis.kdbxweb?.Kdbx?.load === 'function') return globalThis.kdbxweb;
  await loadVendorScript('../vendor/kdbxweb-shim.js');
  await loadVendorScript('../vendor/kdbxweb.min.js');
  if (typeof globalThis.kdbxweb?.Kdbx?.load !== 'function') {
    throw new Error('KDBX 模块加载失败，请刷新设置页重试');
  }
  return globalThis.kdbxweb;
}

async function loadJsQr() {
  if (typeof globalThis.jsQR === 'function') return globalThis.jsQR;
  await loadVendorScript('../vendor/jsqr.min.js');
  if (typeof globalThis.jsQR !== 'function') throw new Error('二维码识别模块加载失败');
  return globalThis.jsQR;
}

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

const PAGE_META = {
  vault: ['账号库', '管理本机保存的登录账号与密码，查看健康度与回收站。'],
  fill: ['填充与保存', '自动填充、保存提示、域名规则、资料模板、密码生成器与浏览器接管。'],
  security: ['安全', '锁定与隐私、解锁与加密、活动日志与危险操作。'],
  sync: ['同步与备份', '本机同步与 WebDAV、本地目录、S3 加密备份。'],
  transfer: ['导入与分享', '从浏览器迁移密码、导出备份，或一次性分享与旅行模式。'],
  preferences: ['外观与关于', '外观、语言与格式、提示消息与安全说明。'],
};

/** Each entry is [tabId, label, mirroredStatusElementId?]. */
const SECTION_TABS = {
  fill: [
    ['autofill', '自动填充'],
    ['prompts', '保存与提示'],
    ['domains', '域名与站点'],
    ['profiles', '资料模板'],
    ['generator', '密码生成器'],
    ['takeover', '接管 Chrome'],
  ],
  security: [
    ['lock', '锁定与隐私'],
    ['crypto', '解锁与加密'],
    ['activity', '活动日志'],
  ],
  sync: [
    ['local', '本机同步', 'syncStateTag'],
    ['webdav', 'WebDAV', 'webdavBackupTag'],
    ['localdir', '本地目录', 'localdirBackupTag'],
    ['s3', 'S3', 's3BackupTag'],
  ],
  transfer: [
    ['import', '导入密码'],
    ['export', '导出与备份'],
    ['share', '一次性分享'],
    ['travel', '旅行模式'],
  ],
  preferences: [
    ['appearance', '外观'],
    ['language', '语言与格式'],
    ['notify', '提示消息'],
    ['about', '关于'],
  ],
};

const state = {
  initialized: false,
  locked: true,
  loaded: false,
  loadingAll: false,
  entries: [],
  selected: new Set(),
  shareSelected: new Set(),
  copySite: null,
  shareReady: false,
  shareFilter: '',
  hostFilter: '',
  tagFilter: '',
  trash: [],
  trashLoaded: false,
  travel: null,
  travelEntries: [],
  travelHidden: new Set(),
  activity: [],
  entryAttachments: [],
  savedViewId: '',
  stats: null,
  settings: {
    autoLockMinutes: 15,
    autoFill: false,
    autoOpenOnFocus: false,
    savePrompt: true,
    savePromptPosition: 'top-right',
    theme: 'system',
    material: 'solid',
    showIcon: true,
    takeoverMode: true,
    clearNativeAutofill: true,
    disableChromeSavePrompt: false,
    isolatedDomains: [],
    siteExceptions: {},
    portIsolation: false,
  },
  takeover: null,
  usage: null,
  section: 'vault',
  tabs: {},
  search: '',
  filter: 'all',
  sort: 'host',
  limit: 200,
  editingId: null,
  backupBase64: '',
  backupName: '',
  pendingImport: null,
  entryTotpMeta: null,
  dangerMode: '',
  revealTimers: new Map(),
  rowOtps: new Map(),
  rowOtpTimer: 0,
  sync: null,
  syncConfig: null,
  snapshot: null,
  keyFile: false,
  migration: null,
};

function div(className, text) {
  const element = document.createElement('div');
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function span(className, text) {
  const element = document.createElement('span');
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function setError(element, message) {
  if (!element) return;
  element.textContent = message || '';
  element.hidden = !message;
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

function scoreColor(score) {
  return ['#ef4444', '#f59e0b', '#eab308', '#22c55e', '#15803d'][score] || '#94a3b8';
}

function updateStrength(input, bar, text) {
  if (!input || !bar || !text) return;
  if (!input.value) {
    bar.style.width = '0%';
    text.textContent = '未输入';
    return;
  }
  const result = passwordStrength(input.value);
  bar.style.width = `${[10, 30, 55, 78, 100][result.score]}%`;
  bar.style.background = scoreColor(result.score);
  text.textContent = result.label;
}

let masterStrengthToken = 0;

async function updateMasterStrength({
  input,
  bar,
  text,
  hint,
  ackLabel,
  ackInput,
}) {
  if (!input || !bar || !text) return;
  const value = input.value;
  if (!value) {
    bar.style.width = '0%';
    bar.style.background = '#94a3b8';
    text.textContent = '未输入';
    if (hint) {
      hint.hidden = true;
      hint.textContent = '';
    }
    if (ackLabel) ackLabel.hidden = true;
    if (ackInput) ackInput.checked = false;
    return;
  }
  const token = ++masterStrengthToken;
  const result = await evaluateMasterPassword(value);
  if (token !== masterStrengthToken || input.value !== value) return;
  bar.style.width = `${result.percent}%`;
  bar.style.background = scoreColor(result.score);
  text.textContent = `${result.label} · 约 ${Math.round(result.bits)} bits`;
  if (hint) {
    hint.hidden = !result.message;
    hint.textContent = result.message || '';
    hint.classList.toggle('is-danger', result.blocked);
  }
  if (ackLabel) {
    ackLabel.hidden = !result.needsConfirm;
    if (!result.needsConfirm && ackInput) ackInput.checked = false;
  }
}

function refreshNewPasswordStrength() {
  void updateMasterStrength({
    input: $('newPassword'),
    bar: $('newPasswordStrengthBar'),
    text: $('newPasswordStrengthText'),
    hint: $('newPasswordHint'),
    ackLabel: $('newPasswordAckLabel'),
    ackInput: $('newPasswordAck'),
  });
}

function refreshGateStrength() {
  void updateMasterStrength({
    input: $('gateNewPassword'),
    bar: $('gateStrengthBar'),
    text: $('gateStrengthText'),
    hint: $('gateStrengthHint'),
    ackLabel: $('gateStrengthAckLabel'),
    ackInput: $('gateStrengthAck'),
  });
}

function updateLockUi() {
  $('lockDot').classList.toggle('locked', state.locked);
  $('lockState').textContent = !state.initialized
    ? '未创建'
    : state.locked
      ? '已锁定'
      : '已解锁';
  $('lockNow').hidden = state.locked || !state.initialized;
}

function syncGateVaultMeta() {
  const select = $('gateVaultSelect');
  const option = select?.selectedOptions?.[0];
  if ($('gateUnlockKeyFileRow')) {
    $('gateUnlockKeyFileRow').hidden = option ? option.dataset.keyFile !== '1' : false;
  }
  void refreshGateDeviceUnlock();
}

function showGate(mode = 'unlock') {
  state.locked = true;
  state.loaded = false;
  document.body.classList.remove('booting');
  if ($('entryDialog').open) $('entryDialog').close();
  if ($('dangerDialog').open) $('dangerDialog').close();
  for (const timer of state.revealTimers.values()) clearTimeout(timer);
  state.revealTimers.clear();
  clearInterval(state.rowOtpTimer);
  state.rowOtpTimer = 0;
  state.rowOtps.clear();
  state.entries = [];
  state.stats = null;
  $('vaultList').replaceChildren();
  $('vaultEmpty').hidden = true;
  $('shell').hidden = true;
  updateLockUi();

  const setup = mode === 'setup';
  $('gate').hidden = false;
  $('gateTitle').textContent = setup ? '创建本地密码库' : '解锁 SubVault';
  $('gateSub').textContent = setup
    ? '设置一个主密码。它只在本机用于加密，忘记后无法找回。'
    : '输入主密码以管理本机密码库。';
  $('gateUnlockForm').hidden = setup;
  $('gateSetupForm').hidden = true;
  $('gateImportPrompt').hidden = true;
  $('gateImportForm').hidden = true;
  if ($('gateTakeoverBox')) $('gateTakeoverBox').hidden = true;
  if ($('gateWebdavForm')) $('gateWebdavForm').hidden = true;
  if ($('gateWebdavOpen')) $('gateWebdavOpen').hidden = true;
  setError($('gateError'), '');
  $('gatePassword').value = '';
  $('gateImportPassword').value = '';
  if (setup) {
    $('gateNewPassword').value = '';
    $('gateConfirmPassword').value = '';
    $('gateAck').checked = false;
    $('gateStrengthAck').checked = false;
    $('gateKeyFileToggle').checked = false;
    $('gateKeyFileRow').hidden = true;
    if ($('gateKeyFile')) $('gateKeyFile').value = '';
    refreshGateStrength();
    void detectGateImport();
    return;
  }
  void send('SV_GET_STATUS').then((status) => {
    if (!status?.ok) return;
    const row = $('gateVaultRow');
    const select = $('gateVaultSelect');
    const vaults = Array.isArray(status.vaults) ? status.vaults : [];
    if (row && select) {
      select.replaceChildren();
      for (const vault of vaults) {
        const option = document.createElement('option');
        option.value = vault.id;
        option.textContent = vault.name;
        option.dataset.keyFile = vault.keyFile ? '1' : '';
        select.append(option);
      }
      if (status.activeVaultId) select.value = status.activeVaultId;
      row.hidden = vaults.length <= 1;
    }
    syncGateVaultMeta();
    void refreshGateDeviceUnlock();
  });
  setTimeout(() => {
    $('gatePassword').focus();
  }, 60);
  void detectGateTakeover();
}

/**
 * A browser that already has its own vault still needs a way to adopt the
 * vault another browser published. Without this the two vaults stay separate
 * while the sync panel happily reports "已同步".
 */
async function detectGateTakeover() {
  const box = $('gateTakeoverBox');
  if (!box) return;
  // Only for a browser that already owns a vault: a fresh install is covered
  // by the "import an existing vault" prompt above.
  if (!state.initialized) {
    box.hidden = true;
    return;
  }
  const info = await send('SV_SYNC_REMOTE_INFO');
  const visible = Boolean(info?.ok && info.exists && info.differs);
  box.hidden = !visible;
  if ($('gateTakeoverKeyFileRow')) $('gateTakeoverKeyFileRow').hidden = !info?.remoteKeyFile;
}

async function detectGateImport() {
  const status = await send('SV_SYNC_STATUS');
  if (state.initialized) return;
  if (status.ok && status.exists) {
    $('gateTitle').textContent = '发现本机已有密码库';
    $('gateSub').textContent = '选择导入已有密码库，或创建全新的本地密码库。';
    $('gateImportPrompt').hidden = false;
    $('gateSetupForm').hidden = true;
    if ($('gateWebdavOpen')) $('gateWebdavOpen').hidden = false;
    $('gateImportChoose').focus();
    return;
  }
  $('gateTitle').textContent = '创建本地密码库';
  $('gateSub').textContent = '设置一个主密码。它只在本机用于加密，忘记后无法找回。';
  $('gateImportPrompt').hidden = true;
  $('gateSetupForm').hidden = false;
  if ($('gateWebdavOpen')) $('gateWebdavOpen').hidden = false;
  $('gateNewPassword').focus();
}

async function restoreFromWebdavOnGate() {
  const url = $('gateWebdavUrl').value.trim();
  const master = $('gateWebdavMaster').value;
  if (!url) {
    setError($('gateError'), '请填写 WebDAV 地址');
    return;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    setError($('gateError'), 'WebDAV 地址格式不正确');
    return;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    setError($('gateError'), 'WebDAV 地址必须使用 HTTPS（本机测试可用 http://127.0.0.1）');
    return;
  }
  if (!master) {
    setError($('gateError'), '请输入该备份的主密码');
    return;
  }
  const button = $('gateWebdavBtn');
  setBusy(button, true, '正在恢复…');
  const file = $('gateWebdavKeyFile')?.files?.[0];
  const keyFileBase64 = file ? await readFileBase64(file) : '';
  const result = await send('SV_SYNC_IMPORT', {
    webdav: {
      url,
      username: $('gateWebdavUsername').value.trim(),
      password: $('gateWebdavPassword').value,
    },
    password: master,
    keyFileBase64,
  });
  setBusy(button, false);
  if (!result.ok) {
    setError($('gateError'), result.error || '从 WebDAV 恢复失败');
    return;
  }
  await setSyncPromptDismissed(false);
  $('gateWebdavMaster').value = '';
  $('gateWebdavPassword').value = '';
  $('gateWebdavForm').hidden = true;
  hideGate();
  await loadAll();
  toast(`已从 WebDAV 恢复 ${result.count} 个账号并解锁`);
}

function setSyncPromptDismissed(value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ syncPromptDismissed: Boolean(value) }, resolve);
  });
}

function hideGate() {  document.body.classList.remove('booting');
  state.locked = false;
  $('gate').hidden = true;
  $('shell').hidden = false;
  updateLockUi();
}

function handleError(result, fallback = '操作失败') {
  if (!result || result.ok) return false;
  if (isLockedError(result.error)) {
    showGate('unlock');
    return true;
  }
  toast(result.error || fallback, { error: true });
  return true;
}

let settingsEpoch = 0;

async function loadSettings() {
  const epoch = settingsEpoch;
  const result = await send('SV_GET_SETTINGS');
  if (epoch !== settingsEpoch) {
    // A newer change already arrived and was applied; keep it.
    applySettings();
    return;
  }
  if (result.ok && result.settings) {
    state.settings = {
      ...state.settings,
      ...result.settings,
      isolatedDomains: Array.isArray(result.settings.isolatedDomains)
        ? result.settings.isolatedDomains
        : [],
    };
    setUiLanguage(state.settings.uiLanguage || 'auto');
    applyI18n(document.body);
    applySettings();
  }
}

async function refreshSyncBanner() {
  const banner = $('syncBanner');
  if (!banner) return;
  if (!state.initialized || state.locked) {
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
  banner.hidden = !result.ok || !result.exists || state.entries.length > 0;
}

const SYNC_STATE_TEXT = {
  idle: '已同步',
  syncing: '同步中',
  conflict: '需要处理',
  identity_mismatch: '密码库不一致',
  unavailable: '宿主未连接',
  unconfigured: '未配置 WebDAV',
  not_joined: '未加入同步',
  no_remote: '远端为空',
  locked: '已锁定',
};

function formatSyncTime(value) {
  const stamp = Number(value);
  if (!stamp) return '从未';
  const date = new Date(stamp);
  return Number.isNaN(date.getTime()) ? '从未' : formatDateTime(stamp);
}

function renderSyncCenter(sync = state.sync, options = {}) {
  if (!$('syncStateBox')) return;
  state.sync = sync || null;
  const name = sync?.locked ? 'locked' : sync?.state || (sync?.available ? 'idle' : 'unavailable');
  const label = SYNC_STATE_TEXT[name] || '未知';
  $('syncStateTag').textContent = label;
  const box = $('syncStateBox');
  box.className = 'status-box';
  if (name === 'idle') {
    box.classList.add('ok');
    box.textContent = sync?.exists
      ? '已与远端同步。密码库变化会按当前触发方式自动处理。'
      : '已加入同步，但远端还没有密码库；保存账号或点击“立即同步”后会创建。';
  } else if (name === 'syncing') {
    box.textContent = '正在与远端比较并同步…';
  } else if (name === 'conflict') {
    box.classList.add('warn');
    box.textContent = '远端和本机都有新的修改，请在下方选择保留哪个版本。';
  } else if (name === 'identity_mismatch') {
    box.classList.add('warn');
    box.textContent = '远端密码库与当前密码库不是同一个，同步已暂停。请先导出备份，再决定保留哪一份；需要换用远端密码库时，在另一台浏览器上导出后再导入。';
  } else if (name === 'unconfigured') {
    box.classList.add('warn');
    box.textContent = '尚未配置 WebDAV。请填写地址、用户名和密码后保存，再点击“立即同步”。';
  } else if (name === 'unavailable') {
    box.classList.add('warn');
    box.textContent = '未检测到本机同步宿主。请先安装 subvault-sync-host，然后重启浏览器。';
  } else if (name === 'not_joined') {
    box.textContent = '已连接同步宿主，但本机尚未建立同步。另一台浏览器创建密码库后，点击“立即同步”即可加入。';
  } else if (name === 'no_remote') {
    box.textContent = '已连接宿主，但同步目录中还没有密码库；保存账号或点击“立即同步”会创建。';
  } else {
    box.textContent = '解锁后可查看同步状态。';
  }
  void refreshSyncTakeover(options.forceProbe === true);
  $('syncLastAt').textContent = formatSyncTime(sync?.lastSyncAt);
  $('syncLastDirection').textContent =
    sync?.lastDirection === 'pull' ? '拉取远端' : sync?.lastDirection === 'push' ? '推送到远端' : '—';
  $('syncRevision').textContent = sync?.revision ? `#${sync.revision}` : '—';
  $('syncIntro').textContent = '通过本机 Native Messaging 宿主在同一台电脑的不同浏览器之间同步加密密码库，不经过网络。';
  const trigger = sync?.trigger || state.settings?.syncTrigger || 'realtime';
  const triggers = ['realtime', 'interval', 'scheduled', 'unlock', 'manual'];
  const activeTrigger = triggers.includes(trigger) ? trigger : 'realtime';
  $('syncTriggerSelect').value = activeTrigger;
  $('syncIntervalRow').hidden = activeTrigger !== 'interval';
  $('syncScheduleRow').hidden = activeTrigger !== 'scheduled';
  if (document.activeElement !== $('syncIntervalMinutes')) {
    $('syncIntervalMinutes').value = String(state.settings?.syncIntervalMinutes || 15);
  }
  if (document.activeElement !== $('syncScheduleTime')) {
    $('syncScheduleTime').value = state.settings?.syncScheduleTime || '09:00';
  }
  // The host falls back to the folder beside its own binary when the per-user
  // folder is not writable. That still "works", but each browser can then read
  // a different vault, which looks like a wrong master password. Say so.
  const dataDirBox = $('syncDataDirBox');
  if (dataDirBox) {
    const source = sync?.dataDirSource || '';
    const fellBack = source === 'exe' || source === 'temp';
    if (fellBack && sync?.dataDir) {
      const reason = sync?.dataDirFallbackReason
        ? ` ${tr('原因：')}${sync.dataDirFallbackReason}`
        : '';
      dataDirBox.textContent =
        `${tr('同步宿主正在使用回退目录：')}${sync.dataDir}。${tr(
          '这通常是因为用户目录不可写（权限受限或被杀毒软件隔离）。不同浏览器可能因此读到不同的密码库。',
        )}${reason}`;
      dataDirBox.hidden = false;
    } else {
      dataDirBox.hidden = true;
    }
  }
  const errorBox = $('syncErrorBox');
  if (sync?.lastError && !sync?.conflict) {
    errorBox.textContent = tr(sync.lastError);
    errorBox.hidden = false;
  } else {
    errorBox.hidden = true;
  }
  // Native-messaging failures on Windows 11 are hard to tell apart from the
  // outside (missing registration vs. forbidden origin vs. host crash), so
  // keep the raw browser message and the host's own data-dir answer visible.
  const diagnostics = $('syncDiagnostics');
  if (diagnostics) {
    const hasDetail = Boolean(sync?.lastErrorCode || sync?.lastErrorRaw || sync?.dataDir);
    diagnostics.hidden = !hasDetail;
    if (hasDetail) {
      $('syncDiagCode').textContent = sync?.lastErrorCode || '—';
      $('syncDiagRaw').textContent = sync?.lastErrorRaw || '—';
      $('syncDiagDataDir').textContent = sync?.dataDir || '—';
      $('syncDiagDataDirSource').textContent = sync?.dataDirSource || '—';
      $('syncDiagRevision').textContent = sync?.revision ? `#${sync.revision}` : '—';
    }
  }
  const conflictBox = $('syncConflictBox');
  if (sync?.conflict) {
    const local = formatSyncTime(sync.conflict.localUpdated);
    const remote = formatSyncTime(sync.conflict.remoteUpdated);
    const reason = sync.conflict.message ? `${tr(sync.conflict.message)} ` : '';
    $('syncConflictText').textContent =
      `${reason}${tr('本机版本：')}${local}${tr('；远端版本：')}${remote}${tr(
        '。保留本机版本会覆盖远端。',
      )}`;
    conflictBox.hidden = false;
  } else {
    conflictBox.hidden = true;
  }
}

function renderWebdavConfig(config = state.syncConfig) {
  if (!$('webdavUrl')) return;
  const has = Boolean(config?.webdav?.url);
  if (document.activeElement !== $('webdavUrl')) $('webdavUrl').value = config?.webdav?.url || '';
  if (document.activeElement !== $('webdavUsername')) $('webdavUsername').value = config?.webdav?.username || '';
  $('webdavPassword').value = '';
  $('webdavPassword').placeholder = has ? '留空则保持原密码' : 'WebDAV 密码';
  $('webdavStatus').textContent = has ? '已保存 WebDAV 配置。' : '尚未配置 WebDAV。';
  $('webdavClearBtn').hidden = !has;
  $('webdavError').hidden = true;
}

async function refreshWebdavConfig() {
  if (state.locked || !$('webdavUrl')) return null;
  const result = await send('SV_GET_SYNC_CONFIG');
  if (!result.ok) return null;
  state.syncConfig = result;
  renderWebdavConfig(result);
  void refreshWebdavBackupStatus();
  return result;
}

async function saveWebdavConfig() {
  const error = $('webdavError');
  error.hidden = true;
  const url = $('webdavUrl').value.trim();
  if (!url) {
    error.textContent = '请填写 WebDAV 地址';
    error.hidden = false;
    return;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    error.textContent = 'WebDAV 地址格式不正确';
    error.hidden = false;
    return;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    error.textContent = 'WebDAV 地址必须使用 HTTPS（本机测试可用 http://127.0.0.1）';
    error.hidden = false;
    return;
  }
  const button = $('webdavSaveBtn');
  setBusy(button, true, '保存中…');
  const result = await send('SV_SET_WEBDAV', {
    webdav: {
      url,
      username: $('webdavUsername').value.trim(),
      password: $('webdavPassword').value,
    },
  });
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || '保存 WebDAV 配置失败';
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  toast('WebDAV 配置已保存');
  state.syncConfig = { ...result, ok: true };
  renderWebdavConfig(state.syncConfig);
  await refreshWebdavBackupStatus();
}

async function clearWebdavConfig() {
  if (!window.confirm('清除 WebDAV 配置？已保存的地址和凭据会从密码库中删除。')) return;
  const result = await send('SV_CLEAR_WEBDAV');
  if (!result.ok) {
    toast(result.error || '清除失败', { error: true });
    return;
  }
  state.syncConfig = { ok: true, configured: false, webdav: null };
  renderWebdavConfig(state.syncConfig);
  toast('WebDAV 配置已清除');
  await refreshWebdavBackupStatus();
}

function renderWebdavBackupStatus(status = state.webdavBackup) {
  state.webdavBackup = status || null;
  if (!$('webdavBackupTag')) return;
  const configured = Boolean(status?.configured ?? state.syncConfig?.configured);
  const tag = $('webdavBackupTag');
  if (!configured) {
    tag.textContent = '未配置';
    tag.className = 'tag';
  } else if (status?.lastError) {
    tag.textContent = '备份失败';
    tag.className = 'tag warn';
  } else if (status?.lastBackupAt) {
    tag.textContent = '已备份';
    tag.className = 'tag ok';
  } else {
    tag.textContent = '已配置';
    tag.className = 'tag';
  }
  $('webdavBackupBtn').disabled = !configured;
  const meta = $('webdavBackupMeta');
  if (!configured) {
    meta.textContent = '保存 WebDAV 配置后即可备份。';
  } else {
    const at = status?.lastBackupAt ? formatSyncTime(status.lastBackupAt) : '从未';
    const revision = status?.lastRevision ? ` · ${tr('远端 #')}${status.lastRevision}` : '';
    const name = status?.lastName ? ` · ${status.lastName}` : '';
    meta.textContent = `${tr('上次备份：')}${at}${name}${revision}`;
  }
  if (status?.lastError) {
    $('webdavError').textContent = status.lastError;
    $('webdavError').hidden = false;
  } else if ($('webdavError')) {
    $('webdavError').hidden = true;
  }
  renderWebdavAutoBackup(status);
}

function renderWebdavAutoBackup(status = state.webdavBackup) {
  if (!$('webdavAutoBackup')) return;
  const s = status || {};
  const enabled = Boolean(s.autoBackup);
  const toggle = $('webdavAutoBackup');
  if (document.activeElement !== toggle) toggle.checked = enabled;
  for (const [id, value] of [
    ['webdavAutoBackupHours', s.autoBackupHours ?? 24],
    ['webdavKeepCopies', s.keepCopies ?? 10],
    ['webdavArchiveDays', s.archiveDays ?? 0],
  ]) {
    const input = $(id);
    if (input && document.activeElement !== input) input.value = String(value);
  }
  const meta = $('webdavAutoMeta');
  if (!meta) return;
  if (!s.configured) {
    meta.textContent = '配置 WebDAV 后可开启自动备份。';
  } else if (!enabled) {
    meta.textContent = '自动备份已关闭。';
  } else if (s.nextAutoBackupAt) {
    meta.textContent = `下次自动备份：${formatSyncTime(s.nextAutoBackupAt)}`;
  } else {
    meta.textContent = '保存配置后会在解锁状态下按间隔自动备份。';
  }
}

function renderWebdavHistory(result) {
  const list = $('webdavHistoryList');
  if (!list) return;
  const archives = Array.isArray(result?.archives) ? result.archives : [];
  list.replaceChildren();
  if (!archives.length) {
    list.hidden = false;
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '远端还没有历史副本。';
    list.append(empty);
    return;
  }
  archives.forEach((archive, index) => {
    const row = document.createElement('div');
    row.className = `archive-row${index === 0 ? ' is-newest' : ''}`;
    const name = document.createElement('span');
    name.className = 'archive-name';
    name.textContent = archive.name || '未知文件';
    name.title = archive.name || '';
    const meta = document.createElement('span');
    meta.className = 'archive-meta';
    const size = Number(archive.size) > 0 ? ` · ${formatBytes(Number(archive.size))}` : '';
    meta.textContent = `${formatSyncTime(archive.modified || 0)}${size}`;
    row.append(name, meta);
    list.append(row);
  });
  list.hidden = false;
}

async function loadWebdavHistory() {
  const button = $('webdavHistoryBtn');
  setBusy(button, true, '读取中…');
  const result = await send('SV_WEBDAV_HISTORY');
  setBusy(button, false);
  if (!result?.ok) {
    toast(result?.error || '无法读取历史副本', { error: true });
    return;
  }
  renderWebdavHistory(result);
  toast(result.count ? `远端有 ${result.count} 份历史副本` : '远端没有历史副本');
}

async function pruneWebdavHistory() {
  const keep = Math.max(0, Math.min(200, Math.floor(Number($('webdavKeepCopies')?.value) || 0)));
  const olderThanDays = Math.max(
    0,
    Math.min(3650, Math.floor(Number($('webdavArchiveDays')?.value) || 0)),
  );
  if (!keep && !olderThanDays) {
    toast('保留份数与过期天数都为 0 时不会删除任何副本', { error: true });
    return;
  }
  if (
    !window.confirm(
      `按规则清理远端历史副本？保留最近 ${keep} 份${olderThanDays ? `，删除超过 ${olderThanDays} 天的副本` : ''}。此操作不可撤销。`,
    )
  ) {
    return;
  }
  const button = $('webdavPruneBtn');
  setBusy(button, true, '清理中…');
  const result = await send('SV_WEBDAV_PRUNE', { keep, olderThanDays });
  setBusy(button, false);
  if (!result?.ok) {
    toast(result?.error || '清理历史副本失败', { error: true });
    return;
  }
  toast(
    `已删除 ${result.deleted.length} 份副本，剩余 ${result.remaining} 份` +
      (result.failures.length ? `，${result.failures.length} 份失败` : ''),
    { error: Boolean(result.failures.length) },
  );
  await loadWebdavHistory();
}

async function saveWebdavAutoSettings(patch) {
  const ok = await saveSettings(patch);
  if (ok) await refreshWebdavBackupStatus();
}

async function refreshWebdavBackupStatus() {
  if (state.locked || !$('webdavBackupTag')) return null;
  const result = await send('SV_WEBDAV_BACKUP_STATUS');
  if (!result?.ok) return null;
  renderWebdavBackupStatus(result);
  return result;
}

async function backupWebdavNow() {
  const error = $('webdavError');
  error.hidden = true;
  const button = $('webdavBackupBtn');
  setBusy(button, true, '备份中…');
  const result = await send('SV_WEBDAV_BACKUP_NOW');
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || '备份失败';
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  if (result.archiveError) {
    toast(`已备份到 WebDAV（远端 #${result.revision || '?'}），但历史副本写入失败`, { error: true });
  } else {
    toast(`已备份到 WebDAV：${result.name || '备份文件'}（远端 #${result.revision || '?'}）`);
  }
  await refreshWebdavBackupStatus();
}

async function restoreWebdavBackup() {
  const error = $('webdavError');
  error.hidden = true;
  const password = $('webdavRestorePassword').value;
  if (!password) {
    error.textContent = '请输入用于恢复的主密码';
    error.hidden = false;
    return;
  }
  if (!window.confirm('从 WebDAV 恢复会覆盖当前密码库，并要求重新解锁。继续？')) return;
  let keyFileBase64 = '';
  if ($('webdavRestoreKeyFile')?.files?.length) {
    keyFileBase64 = await readFileBase64($('webdavRestoreKeyFile').files[0]);
  }
  const button = $('webdavRestoreBtn');
  setBusy(button, true, '恢复中…');
  const result = await send('SV_WEBDAV_RESTORE', { password, keyFileBase64 });
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || '恢复失败';
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  toast(
    result.conflict
      ? `已从 WebDAV 恢复 ${result.entries || 0} 个账号；同步宿主上还有另一份，解锁后请到同步页选择保留哪个版本`
      : `已从 WebDAV 恢复 ${result.entries || 0} 个账号，请重新解锁`,
  );
  showGate('unlock');
}

/* ------------------------------------------------------------------ */
/* Extra backup providers: local directory and S3-compatible storage   */
/* ------------------------------------------------------------------ */

const backupProviderInfo = {
  localdir: { label: '本地目录' },
  s3: { label: 'S3 兼容存储' },
};
const backupProviderState = {
  localdir: { config: null, status: null },
  s3: { config: null, status: null },
};

function renderBackupProviderConfig(provider) {
  const config = backupProviderState[provider].config;
  const has = provider === 'localdir' ? Boolean(config?.dir) : Boolean(config?.endpoint);
  if (provider === 'localdir') {
    const input = $('localdirDir');
    if (input && document.activeElement !== input) input.value = config?.dir || '';
    if ($('localdirStatus')) $('localdirStatus').textContent = has ? '已保存本地目录配置。' : '尚未配置本地目录。';
  } else {
    for (const [id, key, fallback] of [
      ['s3Endpoint', 'endpoint', ''],
      ['s3Region', 'region', 'us-east-1'],
      ['s3Bucket', 'bucket', ''],
      ['s3Prefix', 'prefix', 'subvault'],
      ['s3AccessKey', 'accessKey', ''],
    ]) {
      const input = $(id);
      if (input && document.activeElement !== input) input.value = config?.[key] || fallback;
    }
    const secret = $('s3SecretKey');
    if (secret) {
      secret.value = '';
      secret.placeholder = config?.hasSecretKey ? '留空则保持原 Secret Key' : 'S3 Secret Key';
    }
    if ($('s3PathStyle')) $('s3PathStyle').checked = config ? config.pathStyle !== false : true;
    if ($('s3Status')) $('s3Status').textContent = has ? '已保存 S3 配置。' : '尚未配置 S3 兼容存储。';
  }
  if ($(`${provider}ClearBtn`)) $(`${provider}ClearBtn`).hidden = !has;
  if ($(`${provider}Error`)) $(`${provider}Error`).hidden = true;
}

function renderBackupProviderStatus(provider, status) {
  backupProviderState[provider].status = status || null;
  const tag = $(`${provider}BackupTag`);
  if (!tag) return;
  const configured = Boolean(status?.configured ?? backupProviderState[provider].config);
  if (!configured) {
    tag.textContent = '未配置';
    tag.className = 'tag';
  } else if (status?.lastError) {
    tag.textContent = '备份失败';
    tag.className = 'tag warn';
  } else if (status?.lastBackupAt) {
    tag.textContent = '已备份';
    tag.className = 'tag ok';
  } else {
    tag.textContent = '已配置';
    tag.className = 'tag';
  }
  if ($(`${provider}BackupBtn`)) $(`${provider}BackupBtn`).disabled = !configured;
  const meta = $(`${provider}BackupMeta`);
  if (meta) {
    if (!configured) {
      meta.textContent = `保存${backupProviderInfo[provider].label}配置后即可备份。`;
    } else {
      const at = status?.lastBackupAt ? formatSyncTime(status.lastBackupAt) : '从未';
      const revision = status?.lastRevision ? ` · 远端 #${status.lastRevision}` : '';
      const name = status?.lastName ? ` · ${status.lastName}` : '';
      meta.textContent = `上次备份：${at}${name}${revision}`;
    }
  }
  const err = $(`${provider}Error`);
  if (err) {
    if (status?.lastError) {
      err.textContent = status.lastError;
      err.hidden = false;
    } else {
      err.hidden = true;
    }
  }
  renderBackupProviderAuto(provider, status);
}

function renderBackupProviderAuto(provider, status) {
  const toggle = $(`${provider}AutoBackup`);
  if (!toggle) return;
  const s = status || {};
  const enabled = Boolean(s.autoBackup);
  if (document.activeElement !== toggle) toggle.checked = enabled;
  for (const [suffix, value] of [
    ['AutoBackupHours', s.autoBackupHours ?? 24],
    ['KeepCopies', s.keepCopies ?? 10],
    ['ArchiveDays', s.archiveDays ?? 0],
  ]) {
    const input = $(`${provider}${suffix}`);
    if (input && document.activeElement !== input) input.value = String(value);
  }
  const meta = $(`${provider}AutoMeta`);
  if (!meta) return;
  if (!s.configured) {
    meta.textContent = `配置${backupProviderInfo[provider].label}后可开启自动备份。`;
  } else if (!enabled) {
    meta.textContent = '自动备份已关闭。';
  } else if (s.nextAutoBackupAt) {
    meta.textContent = `下次自动备份：${formatSyncTime(s.nextAutoBackupAt)}`;
  } else {
    meta.textContent = '保存配置后会在解锁状态下按间隔自动备份。';
  }
}

async function refreshBackupProvider(provider) {
  if (state.locked) return null;
  const configResult = await send('SV_BACKUP_GET_CONFIG', { provider });
  if (configResult?.ok) {
    backupProviderState[provider].config = configResult.config;
    renderBackupProviderConfig(provider);
  }
  const statusResult = await send('SV_BACKUP_STATUS', { provider });
  if (statusResult?.ok) renderBackupProviderStatus(provider, statusResult);
  return configResult;
}

async function saveBackupProviderConfig(provider) {
  const label = backupProviderInfo[provider].label;
  const error = $(`${provider}Error`);
  error.hidden = true;
  let config;
  if (provider === 'localdir') {
    const dir = $('localdirDir').value.trim();
    if (!dir) {
      error.textContent = '请填写本地备份目录的绝对路径';
      error.hidden = false;
      return;
    }
    config = { dir };
  } else {
    config = {
      endpoint: $('s3Endpoint').value.trim(),
      region: $('s3Region').value.trim(),
      bucket: $('s3Bucket').value.trim(),
      prefix: $('s3Prefix').value.trim(),
      accessKey: $('s3AccessKey').value.trim(),
      secretKey: $('s3SecretKey').value,
      pathStyle: Boolean($('s3PathStyle')?.checked),
    };
  }
  const button = $(`${provider}SaveBtn`);
  setBusy(button, true, '保存中…');
  const result = await send('SV_SET_BACKUP_CONFIG', { provider, config });
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || `保存${label}配置失败`;
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  toast(`${label}配置已保存`);
  backupProviderState[provider].config = result.config;
  renderBackupProviderConfig(provider);
  await refreshBackupProvider(provider);
}

async function clearBackupProviderConfig(provider) {
  const label = backupProviderInfo[provider].label;
  if (!window.confirm(`清除${label}配置？已保存的地址和凭据会从密码库中删除。`)) return;
  const result = await send('SV_CLEAR_BACKUP_CONFIG', { provider });
  if (!result.ok) {
    toast(result.error || '清除失败', { error: true });
    return;
  }
  backupProviderState[provider].config = null;
  renderBackupProviderConfig(provider);
  toast(`${label}配置已清除`);
  await refreshBackupProvider(provider);
}

async function backupProviderNow(provider) {
  const label = backupProviderInfo[provider].label;
  const error = $(`${provider}Error`);
  error.hidden = true;
  const button = $(`${provider}BackupBtn`);
  setBusy(button, true, '备份中…');
  const result = await send('SV_BACKUP_NOW', { provider });
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || '备份失败';
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  if (result.archiveError) {
    toast(`已备份到${label}（远端 #${result.revision || '?'}），但历史副本写入失败`, { error: true });
  } else {
    toast(`已备份到${label}：${result.name || '备份文件'}（远端 #${result.revision || '?'}）`);
  }
  await refreshBackupProvider(provider);
}

function renderBackupProviderHistory(provider, result) {
  const list = $(`${provider}HistoryList`);
  if (!list) return;
  const archives = Array.isArray(result?.archives) ? result.archives : [];
  list.replaceChildren();
  if (!archives.length) {
    list.hidden = false;
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '远端还没有历史副本。';
    list.append(empty);
    return;
  }
  archives.forEach((archive, index) => {
    const row = document.createElement('div');
    row.className = `archive-row${index === 0 ? ' is-newest' : ''}`;
    const name = document.createElement('span');
    name.className = 'archive-name';
    name.textContent = archive.name || '未知文件';
    name.title = archive.name || '';
    const meta = document.createElement('span');
    meta.className = 'archive-meta';
    const size = Number(archive.size) > 0 ? ` · ${formatBytes(Number(archive.size))}` : '';
    meta.textContent = `${formatSyncTime(archive.modified || 0)}${size}`;
    row.append(name, meta);
    list.append(row);
  });
  list.hidden = false;
}

async function loadBackupProviderHistory(provider) {
  const button = $(`${provider}HistoryBtn`);
  setBusy(button, true, '读取中…');
  const result = await send('SV_BACKUP_HISTORY', { provider });
  setBusy(button, false);
  if (!result?.ok) {
    toast(result?.error || '无法读取历史副本', { error: true });
    return;
  }
  renderBackupProviderHistory(provider, result);
  toast(result.count ? `远端有 ${result.count} 份历史副本` : '远端没有历史副本');
}

async function pruneBackupProviderHistory(provider) {
  const keep = Math.max(0, Math.min(200, Math.floor(Number($(`${provider}KeepCopies`)?.value) || 0)));
  const olderThanDays = Math.max(
    0,
    Math.min(3650, Math.floor(Number($(`${provider}ArchiveDays`)?.value) || 0)),
  );
  if (!keep && !olderThanDays) {
    toast('保留份数与过期天数都为 0 时不会删除任何副本', { error: true });
    return;
  }
  if (
    !window.confirm(
      `按规则清理远端历史副本？保留最近 ${keep} 份${olderThanDays ? `，删除超过 ${olderThanDays} 天的副本` : ''}。此操作不可撤销。`,
    )
  ) {
    return;
  }
  const button = $(`${provider}PruneBtn`);
  setBusy(button, true, '清理中…');
  const result = await send('SV_BACKUP_PRUNE', { provider, keep, olderThanDays });
  setBusy(button, false);
  if (!result?.ok) {
    toast(result?.error || '清理历史副本失败', { error: true });
    return;
  }
  toast(
    `已删除 ${result.deleted.length} 份副本，剩余 ${result.remaining} 份` +
      (result.failures.length ? `，${result.failures.length} 份失败` : ''),
    { error: Boolean(result.failures.length) },
  );
  await loadBackupProviderHistory(provider);
}

async function restoreBackupProvider(provider) {
  const label = backupProviderInfo[provider].label;
  const error = $(`${provider}Error`);
  error.hidden = true;
  const password = $(`${provider}RestorePassword`).value;
  if (!password) {
    error.textContent = '请输入用于恢复的主密码';
    error.hidden = false;
    return;
  }
  if (!window.confirm(`从${label}恢复会覆盖当前密码库，并要求重新解锁。继续？`)) return;
  let keyFileBase64 = '';
  if ($(`${provider}RestoreKeyFile`)?.files?.length) {
    keyFileBase64 = await readFileBase64($(`${provider}RestoreKeyFile`).files[0]);
  }
  const button = $(`${provider}RestoreBtn`);
  setBusy(button, true, '恢复中…');
  const result = await send('SV_BACKUP_RESTORE', { provider, password, keyFileBase64 });
  setBusy(button, false);
  if (!result.ok) {
    error.textContent = result.error || '恢复失败';
    error.hidden = false;
    toast(error.textContent, { error: true });
    return;
  }
  toast(
    result.conflict
      ? `已从${label}恢复 ${result.entries || 0} 个账号；同步宿主上还有另一份，解锁后请到同步页选择保留哪个版本`
      : `已从${label}恢复 ${result.entries || 0} 个账号，请重新解锁`,
  );
  showGate('unlock');
}

async function testBackupProviderConnection(provider) {
  const label = backupProviderInfo[provider].label;
  const button = $(`${provider}TestBtn`);
  const box = $(`${provider}TestResult`);
  if (button) setBusy(button, true, '测试中…');
  if (box) box.textContent = `正在测试${label}连接…`;
  try {
    const result = await send('SV_BACKUP_TEST', { provider });
    if (!result.ok) {
      if (box) box.textContent = `连接失败：${result.error || '未知错误'}`;
      toast(`${label}连接测试失败`, { error: true, detail: result.error || '' });
      return;
    }
    const parts = [`连接正常 · ${result.latencyMs} ms`];
    parts.push(result.exists ? '远端已有备份文件' : '远端尚无备份文件，首次备份会自动创建');
    if (result.exists && result.updatedAt) parts.push(`最近更新 ${formatDateTime(result.updatedAt)}`);
    if (box) box.textContent = parts.join(' · ');
    toast(`${label}连接正常`, `${result.latencyMs} ms`);
  } catch (error) {
    if (box) box.textContent = `连接失败：${error?.message || '未知错误'}`;
  } finally {
    if (button) setBusy(button, false);
  }
}

function bindBackupProviderEvents(provider) {
  $(`${provider}SaveBtn`)?.addEventListener('click', () => void saveBackupProviderConfig(provider));
  $(`${provider}ClearBtn`)?.addEventListener('click', () => void clearBackupProviderConfig(provider));
  $(`${provider}TestBtn`)?.addEventListener('click', () => void testBackupProviderConnection(provider));
  $(`${provider}BackupBtn`)?.addEventListener('click', () => void backupProviderNow(provider));
  $(`${provider}HistoryBtn`)?.addEventListener('click', () => void loadBackupProviderHistory(provider));
  $(`${provider}PruneBtn`)?.addEventListener('click', () => void pruneBackupProviderHistory(provider));
  $(`${provider}RestoreBtn`)?.addEventListener('click', () => void restoreBackupProvider(provider));
  for (const [suffix, min, max, fallback] of [
    ['AutoBackupHours', 1, 168, 24],
    ['KeepCopies', 0, 200, 10],
    ['ArchiveDays', 0, 3650, 0],
  ]) {
    const input = $(`${provider}${suffix}`);
    input?.addEventListener('change', () => {
      const raw = Number(input.value);
      const value = Number.isFinite(raw) ? Math.max(min, Math.min(max, Math.round(raw))) : fallback;
      input.value = String(value);
      void saveSettings({ [input.id]: value }).then((ok) => {
        if (ok) void refreshBackupProvider(provider);
      });
    });
  }
}

async function refreshSyncCenter(options = {}) {
  const result = await send('SV_SYNC_STATUS');
  void refreshWebdavSnapshot();
  if (result?.ok) {
    renderSyncCenter(result, options);
    return result;
  }
  renderSyncCenter({ state: 'unavailable', lastError: result?.error || '无法读取同步状态' });
  return result;
}

async function refreshWebdavSnapshot() {
  const row = $('syncSnapshotRow');
  if (!row) return;
  const result = await send('SV_GET_WEBDAV_SNAPSHOT');
  if (!result?.ok || !result.exists) {
    state.snapshot = null;
    row.hidden = true;
    return;
  }
  state.snapshot = result;
  row.hidden = false;
  $('syncSnapshotText').textContent = `${formatDateTime(result.savedAt)} · ${tr(
    '远端版本',
  )} #${result.remoteRevision || 0}；${tr('恢复后需要重新解锁')}`;
}

async function restoreWebdavSnapshot() {
  if (!state.snapshot?.exists) return;
  if (!window.confirm('恢复同步前的本机快照？当前密码库会被快照覆盖，并需要重新解锁。')) return;
  const button = $('syncRestoreSnapshotBtn');
  setBusy(button, true, '正在恢复…');
  const result = await send('SV_RESTORE_WEBDAV_SNAPSHOT');
  setBusy(button, false);
  if (!result.ok) {
    toast(result.error || '恢复快照失败', { error: true });
    return;
  }
  toast('已恢复同步前的本机快照');
  setTimeout(() => location.reload(), 600);
}

async function syncNow() {
  const button = $('syncNowBtn');
  setBusy(button, true, '同步中…');
  const result = await send('SV_SYNC_NOW');
  setBusy(button, false);
  if (!result.ok) {
    toast(result.error || '同步失败', { error: true });
    await refreshSyncCenter();
    return;
  }
  renderSyncCenter(result);
  if (result.conflict) {
    toast('检测到同步冲突', { error: true });
    return;
  }
  toast('同步完成');
  await loadAll();
}

async function resolveSyncConflict(strategy) {
  if (strategy === 'local' && !window.confirm('保留本机版本会覆盖远端密码库，确定继续？')) return;
  const button = strategy === 'local' ? $('syncKeepLocalBtn') : $('syncKeepRemoteBtn');
  setBusy(button, true, '处理中…');
  const result = await send('SV_SYNC_RESOLVE', { strategy });
  setBusy(button, false);
  if (!result.ok) {
    toast(result.error || '处理冲突失败', { error: true });
    await refreshSyncCenter();
    return;
  }
  toast(strategy === 'remote' ? '已使用远端版本' : '已保留本机版本');
  await loadAll();
}

// renderSyncCenter() runs on every sync broadcast, and asking the host "is the
// remote vault a different one?" is not free (it may pull the whole vault to
// learn its identity). Share one in-flight probe and rate-limit repeats, or the
// status render and the probe end up driving each other.
let takeoverProbe = null;
let takeoverProbedAt = 0;
const TAKEOVER_PROBE_INTERVAL = 15_000;

async function refreshSyncTakeover(force = false) {
  const row = $('syncTakeoverRow');
  if (!row) return;
  if (!state.initialized || state.locked) {
    row.hidden = true;
    return;
  }
  if (!force && Date.now() - takeoverProbedAt < TAKEOVER_PROBE_INTERVAL) return;
  if (takeoverProbe) return takeoverProbe;
  takeoverProbedAt = Date.now();
  takeoverProbe = (async () => {
    try {
      const info = await send('SV_SYNC_REMOTE_INFO');
      row.hidden = !(info?.ok && info.exists && info.differs);
      if ($('syncTakeoverKeyFileRow')) $('syncTakeoverKeyFileRow').hidden = !info?.remoteKeyFile;
    } catch {
      /* the row simply stays as it was */
    } finally {
      takeoverProbe = null;
    }
  })();
  return takeoverProbe;
}

/** Read the optional .svkey chosen next to a takeover button. */
async function takeoverKeyFileBase64(inputId) {
  const file = $(inputId)?.files?.[0];
  if (!file) return '';
  return (await describeKeyFile(await readFileBase64(file))).base64;
}

async function takeoverSyncVault() {
  const password = window.prompt(
    '输入同步目录里那个密码库的主密码。\n\n当前本机密码库会被替换，替换前会自动保留一份快照（同步 → 恢复快照可还原）。',
  );
  if (!password) return;
  const keyFileBase64 = await takeoverKeyFileBase64('syncTakeoverKeyFile');
  const button = $('syncTakeoverBtn');
  setBusy(button, true, '正在替换…');
  const result = await send('SV_SYNC_TAKEOVER', { password, keyFileBase64 });
  setBusy(button, false);
  if (!result.ok) {
    toast(result.error || '替换失败', { error: true });
    return;
  }
  toast(`已改用同步目录里的密码库（${result.count} 个账号）`);
  setTimeout(() => location.reload(), 600);
}

async function syncPullExisting() {
  const password = window.prompt(
    '检测到本机已有 SubVault 密码库。\n\n同步会使用已有密码库的主密码；当前新密码库为空，同步后当前主密码将被替换。\n请输入浏览器 A 的主密码：',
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
  toast(`已同步 ${result.count} 个账号；请使用浏览器 A 的主密码解锁`);
  await loadAll();
}

async function refreshVaultManage() {
  const result = await send('SV_GET_VAULTS');
  if (!result.ok) return;
  const list = $('vaultManageList');
  if (!list) return;
  list.replaceChildren();
  for (const vault of result.vaults || []) {
    const row = document.createElement('div');
    row.className = 'vault-manage-row';
    row.dataset.vaultId = vault.id;
    const copy = document.createElement('div');
    copy.className = 'vault-manage-copy';
    const name = document.createElement('strong');
    name.textContent = vault.name;
    const meta = document.createElement('small');
    meta.textContent = vault.id === result.activeVaultId
      ? tr('当前密码库')
      : `${tr('创建于')} ${formatDateTime(vault.createdAt)}${vault.keyFile ? ` · ${tr('需密钥文件')}` : ''}`;
    copy.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'vault-manage-actions';
    if (vault.id !== result.activeVaultId) {
      const merge = document.createElement('button');
      merge.className = 'btn small';
      merge.type = 'button';
      merge.textContent = '合并到此库';
      merge.addEventListener('click', () => void mergeVaultFromSettings(vault.id, vault.name));
      actions.append(merge);
      const use = document.createElement('button');
      use.className = 'btn small';
      use.type = 'button';
      use.textContent = '切换';
      use.addEventListener('click', () => void switchVault(vault.id));
      actions.append(use);
    }
    const rename = document.createElement('button');
    rename.className = 'btn small';
    rename.type = 'button';
    rename.textContent = '重命名';
    rename.addEventListener('click', () => void renameVaultFromSettings(vault.id, vault.name));
    actions.append(rename);
    if ((result.vaults || []).length > 1) {
      const remove = document.createElement('button');
      remove.className = 'btn small danger-ghost';
      remove.type = 'button';
      remove.textContent = '删除';
      remove.addEventListener('click', () => void deleteVaultFromSettings(vault.id, vault.name));
      actions.append(remove);
    }
    row.append(copy, actions);
    list.append(row);
  }
}

async function switchVault(id) {
  const result = await send('SV_SELECT_VAULT', { vaultId: id });
  if (!result.ok) return toast(result.error || '切换失败', { error: true });
  showGate('unlock');
}

async function createVaultFromSettings() {
  const name = $('newVaultName').value.trim();
  const password = $('newVaultPassword').value;
  if (!name) return setError($('vaultManageError'), '请输入密码库名称');
  if (password.length < 10) return setError($('vaultManageError'), '主密码至少 10 个字符');
  const strength = await evaluateMasterPassword(password);
  if (strength.blocked) return setError($('vaultManageError'), strength.message || '主密码强度不足');
  if (
    strength.needsConfirm &&
    !window.confirm(`${strength.message || '该主密码强度一般'}。仍要使用这个主密码创建密码库吗？`)
  ) {
    return;
  }
  setError($('vaultManageError'), '');
  const button = $('newVaultCreateBtn');
  setBusy(button, true, '创建中…');
  const result = await send('SV_CREATE_VAULT', { name, password, weakAck: Boolean(strength.needsConfirm) });
  setBusy(button, false);
  if (!result.ok) return setError($('vaultManageError'), result.error || '创建失败');
  $('newVaultName').value = '';
  $('newVaultPassword').value = '';
  showGate('unlock');
}

async function mergeVaultFromSettings(id, name) {
  const password = window.prompt(`输入密码库“${name}”的主密码以合并到当前库`);
  if (!password) return;
  const result = await send('SV_MERGE_VAULT', { vaultId: id, password });
  if (!result.ok) return toast(result.error || '合并失败', { error: true });
  toast(`已合并 ${result.imported + result.updated} 条账号`, `当前密码库共 ${result.total} 条`);
  await loadAll();
}

async function renameVaultFromSettings(id, current) {
  const name = window.prompt('新的密码库名称', current);
  if (name === null) return;
  const result = await send('SV_RENAME_VAULT', { vaultId: id, name: name.trim() });
  if (!result.ok) return toast(result.error || '重命名失败', { error: true });
  await refreshVaultManage();
}

async function deleteVaultFromSettings(id, name) {
  if (!window.confirm(`确定删除密码库“${name}”？该库数据无法恢复。`)) return;
  const password = window.prompt('输入该密码库的主密码以确认删除');
  if (!password) return;
  const result = await send('SV_DELETE_VAULT', { vaultId: id, password });
  if (!result.ok) return toast(result.error || '删除失败', { error: true });
  await refreshVaultManage();
  const status = await send('SV_GET_STATUS');
  if (status.ok && !status.unlocked && status.initialized) showGate('unlock');
}

let profileCache = [];

async function refreshProfilesManage() {
  const result = await send('SV_LIST_PROFILES');
  if (!result.ok) return;
  profileCache = Array.isArray(result.profiles) ? result.profiles : [];
  const select = $('profileSelectOptions');
  if (!select) return;
  const current = select.value;
  select.replaceChildren();
  const fresh = document.createElement('option');
  fresh.value = '';
  fresh.textContent = '新建资料';
  select.append(fresh);
  for (const profile of profileCache) {
    const option = document.createElement('option');
    option.value = profile.id;
    option.textContent = profile.name;
    select.append(option);
  }
  if (current && profileCache.some((profile) => profile.id === current)) {
    select.value = current;
  } else {
    select.value = '';
    clearProfileForm();
  }
}

function clearProfileForm() {
  for (const id of ['profileName', 'profileFullName', 'profileEmail', 'profilePhone', 'profileCompany', 'profileWebsite', 'profileAddress', 'profileNotes', 'profileCardNumber', 'profileCardHolder', 'profileCardExpiry', 'profileCardCvc']) {
    if ($(id)) $(id).value = '';
  }
  if ($('profileDeleteBtn')) $('profileDeleteBtn').hidden = true;
  setError($('profileError'), '');
}

function loadProfileIntoForm(id) {
  const profile = profileCache.find((item) => item.id === id);
  if (!profile) {
    clearProfileForm();
    return;
  }
  $('profileName').value = profile.name || '';
  $('profileFullName').value = profile.fullName || '';
  $('profileEmail').value = profile.email || '';
  $('profilePhone').value = profile.phone || '';
  $('profileCompany').value = profile.company || '';
  $('profileWebsite').value = profile.website || '';
  $('profileAddress').value = profile.address || '';
  $('profileNotes').value = profile.notes || '';
  $('profileCardNumber').value = profile.cardNumber || '';
  $('profileCardHolder').value = profile.cardHolder || '';
  $('profileCardExpiry').value = profile.cardExpiry || '';
  $('profileCardCvc').value = profile.cardCvc || '';
  $('profileDeleteBtn').hidden = false;
  setError($('profileError'), '');
}

async function saveProfileFromSettings() {
  const id = $('profileSelectOptions').value;
  const profile = {
    id: id || undefined,
    name: $('profileName').value.trim() || '默认资料',
    fullName: $('profileFullName').value,
    email: $('profileEmail').value,
    phone: $('profilePhone').value,
    company: $('profileCompany').value,
    website: $('profileWebsite').value,
    address: $('profileAddress').value,
    notes: $('profileNotes').value,
    cardNumber: $('profileCardNumber').value,
    cardHolder: $('profileCardHolder').value,
    cardExpiry: $('profileCardExpiry').value,
    cardCvc: $('profileCardCvc').value,
  };
  setError($('profileError'), '');
  const result = await send('SV_SAVE_PROFILE', { profile });
  if (!result.ok) return setError($('profileError'), result.error || '保存失败');
  toast('资料模板已保存');
  await refreshProfilesManage();
  $('profileSelectOptions').value = result.profile?.id || '';
  loadProfileIntoForm(result.profile?.id || '');
}

async function deleteProfileFromSettings() {
  const id = $('profileSelectOptions').value;
  if (!id || !window.confirm('确定删除该资料模板？')) return;
  const result = await send('SV_DELETE_PROFILE', { id });
  if (!result.ok) return toast(result.error || '删除失败', { error: true });
  clearProfileForm();
  await refreshProfilesManage();
}

async function refreshPslStatus() {
  const result = await send('SV_GET_CUSTOM_PSL');
  const rules = Number(result.rules) || 0;
  if ($('pslRuleCount')) $('pslRuleCount').textContent = rules > 0 ? `${rules} 条自定义` : '内置';
  if ($('pslStatus') && rules === 0) {
    $('pslStatus').textContent = '未导入自定义规则，使用内置完整 PSL。';
  }
  if ($('pslClearBtn')) $('pslClearBtn').hidden = rules === 0;
}

async function loadAll() {
  await refreshPslStatus();
  if (state.loadingAll) return;
  state.loadingAll = true;
  const settingsEpochAtStart = settingsEpoch;
  try {
    const [entriesResult, settingsResult, takeoverResult, usageResult, statusResult, syncResult, activityResult] =
      await Promise.all([
        send('SV_LIST_ENTRIES'),
        send('SV_GET_SETTINGS'),
        send('SV_GET_TAKEOVER_STATUS'),
        send('SV_GET_USAGE'),
        send('SV_GET_STATUS'),
        send('SV_SYNC_STATUS'),
        send('SV_GET_ACTIVITY'),
      ]);

    if (!entriesResult.ok) {
      handleError(entriesResult, '无法读取密码库');
      return;
    }
    if (state.locked) return;

    state.entries = Array.isArray(entriesResult.entries) ? entriesResult.entries : [];
    state.stats = entriesResult.stats || null;
    if (settingsResult.ok && settingsResult.settings && settingsEpochAtStart === settingsEpoch) {
      state.settings = {
        ...state.settings,
        ...settingsResult.settings,
        isolatedDomains: Array.isArray(settingsResult.settings.isolatedDomains)
          ? settingsResult.settings.isolatedDomains
          : [],
      };
    }
    state.takeover = takeoverResult.ok ? takeoverResult.status : { supported: false };
    if (statusResult?.ok) state.keyFile = Boolean(statusResult.keyFile);
    state.usage = usageResult.ok ? usageResult : null;
    state.sync = syncResult?.ok ? syncResult : null;
    state.activity = activityResult?.ok && Array.isArray(activityResult.entries) ? activityResult.entries : [];
    state.loaded = true;
    state.locked = false;
    state.initialized = true;
    updateLockUi();
    startEntryOtpTimer();
    applySettings();
    renderStats();
    renderVaultInsights();
    renderVaultFilters();
    renderSavedViews();
    renderVault();
    renderActivity();
    renderDomains();
    renderExceptions();
    renderAutoFillHosts();
    renderPreview();
    renderTakeover();
    renderUsage();
    renderKeyFile();
    renderMigration();
    void refreshMigrationStatus();
    void refreshDeviceBinding();
    renderShareEntries();
    void refreshTrash();
    if (!state.locked) {
      try {
        await refreshTravel();
      } catch {
        /* travel mode is optional */
      }
    }
    renderSyncCenter(syncResult?.ok ? syncResult : null);
    void refreshWebdavBackupStatus();
    void refreshBackupProvider('localdir');
    void refreshBackupProvider('s3');
    void refreshClipboardPermission();
    void refreshSyncBanner();
    void refreshBackupHealth();
    $('versionLabel').textContent = `v${chrome.runtime.getManifest().version}`;
  } finally {
    state.loadingAll = false;
  }
}

function shareMatches(entry, needle) {
  if (!needle) return true;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  const haystack = [entry.title, entry.host, entry.username, entry.email, ...tags]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return needle.split(/\s+/).every((token) => haystack.includes(token));
}

function renderShareEntries() {
  const list = $('shareEntryList');
  if (!list) return;
  const known = new Set(state.entries.map((entry) => entry.id));
  for (const id of state.shareSelected) if (!known.has(id)) state.shareSelected.delete(id);
  const needle = state.shareFilter.trim().toLowerCase();
  const visible = state.entries.filter((entry) => shareMatches(entry, needle));
  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = needle ? '没有匹配的账号' : '密码库中还没有账号。';
    list.appendChild(empty);
  }
  for (const entry of visible) {
    const row = document.createElement('label');
    row.className = 'share-entry-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.shareId = entry.id;
    input.checked = state.shareSelected.has(entry.id);
    const text = document.createElement('span');
    text.className = 'share-entry-text';
    const title = document.createElement('strong');
    title.textContent = entry.title || entry.host;
    const sub = document.createElement('small');
    sub.textContent = `${entry.host} · ${entry.username || '无用户名'}`;
    text.append(title, sub);
    row.append(input, text);
    list.appendChild(row);
  }
  updateShareSelectionUi();
}

function updateShareSelectionUi() {
  const inputs = [...document.querySelectorAll('#shareEntryList input[data-share-id]')];
  const checked = state.shareSelected.size;
  if ($('shareSelectionCount')) {
    $('shareSelectionCount').textContent = `${checked} / ${state.entries.length}`;
  }
  if ($('shareSelectAllBtn')) {
    const allChecked = inputs.length > 0 && inputs.every((input) => input.checked);
    $('shareSelectAllBtn').disabled = inputs.length === 0;
    $('shareSelectAllBtn').textContent = allChecked ? '取消全选当前' : '全选当前';
  }
  if ($('shareExportBtn')) {
    $('shareExportBtn').disabled = checked === 0;
    $('shareExportBtn').textContent = checked ? `导出 ${checked} 个账号` : '导出 .svshare';
  }
}

async function exportShare() {
  const { createSharePackage, defaultShareExpiry } = await import('../lib/share.js');
  const button = $('shareExportBtn');
  setError($('shareError'), '');
  const password = $('sharePassword').value;
  if (password.length < 12) {
    setError($('shareError'), '分享密码至少需要 12 个字符');
    return;
  }
  if (!state.shareSelected.size) {
    setError($('shareError'), '请至少选择一个账号');
    return;
  }
  setBusy(button, true, '正在加密…');
  try {
    const secrets = await send('SV_GET_ALL_SECRETS');
    if (!secrets.ok) throw new Error(secrets.error || '无法读取账号密码');
    const entries = (secrets.entries || []).filter((entry) => state.shareSelected.has(entry.id));
    if (!entries.length) throw new Error('选中的账号没有可分享的密码');
    const days = Number($('shareExpiry').value) || 1;
    const withKeyFile = Boolean($('shareExportKeyFile')?.checked);
    const keyFile = withKeyFile ? createKeyFile() : null;
    const pkg = await createSharePackage(entries, {
      password,
      expiresAt: defaultShareExpiry(days),
      keyFileBase64: keyFile ? keyFile.base64 : '',
    });
    const stamp = new Date().toISOString().slice(0, 10);
    downloadBytes(
      `subvault-share-${stamp}.svshare`,
      await packContainer(pkg),
      'application/octet-stream',
    );
    let keyLabelText = '';
    if (keyFile) {
      downloadBytes(`subvault-share-${stamp}.${KEY_FILE_EXTENSION}`, keyFile.bytes);
      keyLabelText = keyFileLabel((await sha256Hex(keyFile.base64)).slice(0, 16));
    }
    $('sharePassword').value = '';
    if ($('shareExportKeyFile')) $('shareExportKeyFile').checked = false;
    toast(
      keyFile
        ? `已导出 ${entries.length} 个账号和密钥文件 ${keyLabelText}`
        : `已导出 ${entries.length} 个账号的分享文件`,
      keyFile ? '接收方必须同时拿到 .svshare 和 .svkey 才能解密。' : '',
    );
  } catch (error) {
    setError($('shareError'), error?.message || '分享文件生成失败');
  } finally {
    setBusy(button, false);
  }
}

async function detectShareKeyFile() {
  const row = $('shareImportKeyFileRow');
  if (!row) return;
  const file = $('shareFile').files?.[0];
  if (!file) {
    row.hidden = true;
    return;
  }
  try {
    const pkg = await unpackContainer(new Uint8Array(await file.arrayBuffer()));
    const needsKey = Boolean(pkg?.keyFile);
    row.hidden = !needsKey;
    if (!needsKey && $('shareImportKeyFile')) $('shareImportKeyFile').value = '';
  } catch {
    row.hidden = true;
  }
}

async function importShare() {
  const { openSharePackage } = await import('../lib/share.js');
  const button = $('shareImportBtn');
  setError($('shareError'), '');
  const file = $('shareFile').files?.[0];
  if (!file) {
    setError($('shareError'), '请选择 .svshare 文件');
    return;
  }
  const password = $('shareImportPassword').value;
  if (!password) {
    setError($('shareError'), '请输入分享密码');
    return;
  }
  setBusy(button, true, '正在解密…');
  try {
    if (file.size > 10 * 1024 * 1024) throw new Error('分享文件超过 10 MB');
    const pkg = await unpackContainer(new Uint8Array(await file.arrayBuffer()));
    if ($('shareImportKeyFileRow')) $('shareImportKeyFileRow').hidden = !pkg?.keyFile;
    let keyFileBase64 = '';
    if (pkg?.keyFile) {
      const keyFile = $('shareImportKeyFile')?.files?.[0];
      if (!keyFile) throw new Error('该分享文件需要配套的密钥文件才能解密');
      keyFileBase64 = (await describeKeyFile(await readFileBase64(keyFile))).base64;
    }
    const opened = await openSharePackage(pkg, password, keyFileBase64);
    const entries = opened.entries;
    const preview = await send('SV_PREVIEW_IMPORT_ROWS', {
      entries,
      total: entries.length,
      format: 'SVSHARE',
      warnings: [],
    });
    if (!preview.ok) throw new Error(preview.error || '导入预演失败');
    state.pendingImport = {
      kind: 'rows',
      entries,
      skipped: 0,
      total: entries.length,
      format: 'SVSHARE',
      warnings: [],
      fileName: file.name,
    };
    selectSection('transfer', 'import');
    showImportPreview(preview, file.name);
    $('shareFile').value = '';
    $('shareImportPassword').value = '';
    if ($('shareImportKeyFile')) $('shareImportKeyFile').value = '';
    if ($('shareImportKeyFileRow')) $('shareImportKeyFileRow').hidden = true;
    toast(`已解密 ${entries.length} 个账号，请确认导入`);
  } catch (error) {
    setError($('shareError'), error?.message || '分享文件导入失败');
  } finally {
    setBusy(button, false);
  }
}

async function refreshTravel() {
  if (!$('travelEnabled')) return;
  const [travel, list] = await Promise.all([
    send('SV_GET_TRAVEL'),
    send('SV_LIST_ENTRIES', { includeHidden: true }),
  ]);
  if (!travel.ok) throw new Error(travel.error || '无法读取旅行模式');
  state.travel = travel;
  state.travelEntries = list.ok ? list.entries || [] : [];
  state.travelHidden = new Set(travel.hiddenEntryIds || []);
  $('travelEnabled').checked = Boolean(travel.enabled);
  $('travelHiddenHosts').value = (travel.hiddenHosts || []).join('\n');
  $('travelHiddenTags').value = (travel.hiddenTags || []).join(', ');
  $('travelAutoRestore').value = '0';
  $('travelDisableRow').hidden = !travel.enabled;
  $('travelStatus').textContent = travel.enabled
    ? travel.autoRestoreAt
      ? `已启用，将在 ${formatDateTime(travel.autoRestoreAt)} 自动关闭`
      : '已启用，仅在本机生效'
    : '未启用';
  renderTravelEntries();
}

function travelEntryHiddenByRule(entry) {
  const travel = state.travel || {};
  if ((travel.hiddenEntryIds || []).includes(entry.id)) return true;
  const hiddenHosts = travel.hiddenHosts || [];
  const isolated = state.settings?.isolatedDomains || [];
  const portIsolation = Boolean(state.settings?.portIsolation);
  if (
    hiddenHosts.some((hidden) =>
      matchesHost(entry, hidden, isolated, {
        port: normalizePort(entry.port),
        portIsolation,
        url: entry.url || '',
      }),
    )
  ) {
    return true;
  }
  const hiddenTags = new Set((travel.hiddenTags || []).map((tag) => String(tag).toLowerCase()));
  return (entry.tags || []).some((tag) => hiddenTags.has(String(tag).toLowerCase()));
}

function renderTravelEntries() {
  const list = $('travelEntryList');
  if (!list) return;
  list.replaceChildren();
  state.travelHidden = new Set();
  if (!state.travelEntries.length) {
    const empty = document.createElement('p');
    empty.className = 'muted-text';
    empty.textContent = '密码库中还没有账号。';
    list.appendChild(empty);
    return;
  }
  for (const entry of state.travelEntries) {
    const row = document.createElement('label');
    row.className = 'share-entry-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.travelId = entry.id;
    const ruleHidden = travelEntryHiddenByRule(entry);
    input.checked = ruleHidden;
    input.disabled = ruleHidden &&
      !(state.travel?.hiddenEntryIds || []).includes(entry.id);
    if (input.checked) state.travelHidden.add(entry.id);
    const text = document.createElement('span');
    text.className = 'share-entry-text';
    const title = document.createElement('strong');
    title.textContent = entry.title || entry.host;
    const sub = document.createElement('small');
    sub.textContent = `${entry.host} · ${entry.username || '无用户名'}`;
    text.append(title, sub);
    row.append(input, text);
    if (input.disabled) row.title = '由隐藏站点或标签规则隐藏';
    list.appendChild(row);
  }
}

async function saveTravel() {
  const button = $('travelSaveBtn');
  setError($('travelError'), '');
  if (!$('travelEnabled').checked) {
    setError($('travelError'), '请先勾选“启用旅行模式”');
    return;
  }
  const ids = [...document.querySelectorAll('#travelEntryList input[data-travel-id]')]
    .filter((input) => input.checked)
    .map((input) => input.dataset.travelId);
  const hosts = $('travelHiddenHosts')
    .value.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tags = $('travelHiddenTags')
    .value.split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
  setBusy(button, true, '正在保存…');
  try {
    const result = await send('SV_SET_TRAVEL', {
      travel: {
        enabled: true,
        hiddenEntryIds: ids,
        hiddenHosts: hosts,
        hiddenTags: tags,
      },
      autoRestoreHours: Number($('travelAutoRestore').value) || 0,
    });
    if (!result.ok) throw new Error(result.error || '保存旅行模式失败');
    toast('旅行模式已更新');
    await refreshTravel();
    await loadAll();
  } catch (error) {
    setError($('travelError'), error?.message || '保存旅行模式失败');
  } finally {
    setBusy(button, false);
  }
}

async function disableTravelMode() {
  const button = $('travelDisableBtn');
  setError($('travelError'), '');
  const password = $('travelPassword').value;
  if (!password) {
    setError($('travelError'), '请输入主密码');
    return;
  }
  setBusy(button, true, '正在关闭…');
  try {
    const result = await send('SV_SET_TRAVEL', {
      travel: { enabled: false },
      password,
    });
    if (!result.ok) throw new Error(result.error || '关闭旅行模式失败');
    $('travelPassword').value = '';
    toast('旅行模式已关闭');
    await refreshTravel();
    await loadAll();
  } catch (error) {
    setError($('travelError'), error?.message || '关闭旅行模式失败');
  } finally {
    setBusy(button, false);
  }
}

function renderKeyFile() {
  if (!$('keyFileStatus')) return;
  const enabled = Boolean(state.keyFile);
  $('keyFileStatus').textContent = enabled ? '已启用' : '未启用';
  $('keyFileCurrentRow').hidden = !enabled;
  $('keyFileDisableBtn').hidden = !enabled;
}

function renderMigration() {
  if (!$('migrationCard')) return;
  if (state.locked) {
    $('migrationCard').hidden = true;
    return;
  }
  $('migrationCard').hidden = false;
  const info = state.migration || {};
  const version = Number(info.currentVersion) || 0;
  $('migrationTag').textContent = version ? `v${version}` : tr('未知');
  if (version >= 4) {
    $('migrationStatus').textContent = info.exists
      ? `${tr('当前已是 v4（VaultKey 包装）。迁移备份保存于')} ${formatDateTime(info.savedAt)}${tr('，可回滚到迁移前格式。')}`
      : tr('当前已是 v4（VaultKey 包装）。主密码只用于包装 VaultKey，修改主密码不会重新加密整个密码库。');
  } else {
    $('migrationStatus').textContent = tr('当前仍是旧格式，下次使用主密码解锁时会自动迁移到 v4。');
  }
  $('migrationRollbackRow').hidden = !info.exists;
  $('migrationKeyFileRow').hidden = !info.keyFile;
}

async function refreshMigrationStatus() {
  if (state.locked || !$('migrationCard')) return null;
  const result = await send('SV_GET_MIGRATION_STATUS');
  if (!result.ok) return null;
  state.migration = result;
  renderMigration();
  return result;
}

async function rollbackMigration() {
  const button = $('migrationRollbackBtn');
  setError($('migrationError'), '');
  const password = $('migrationPassword').value;
  if (!password) {
    setError($('migrationError'), tr('请输入主密码'));
    return;
  }
  if (!window.confirm(tr('回滚会用迁移前的密文备份覆盖当前密码库，确定继续？'))) return;
  setBusy(button, true, tr('正在回滚…'));
  try {
    const keyFile = $('migrationKeyFile')?.files?.[0];
    const keyFileBase64 = keyFile ? await readFileBase64(keyFile) : '';
    const result = await send('SV_ROLLBACK_MIGRATION', { password, keyFileBase64 });
    if (!result.ok) throw new Error(result.error || tr('回滚失败'));
    $('migrationPassword').value = '';
    if ($('migrationKeyFile')) $('migrationKeyFile').value = '';
    toast(`${tr('已回滚到 v')}${result.version}${tr('，请重新解锁以再次迁移')}`);
    await loadAll();
    showGate('unlock');
  } catch (error) {
    setError($('migrationError'), error?.message || tr('回滚失败'));
  } finally {
    setBusy(button, false);
  }
}

async function refreshGateDeviceUnlock() {
  const button = $('gateDeviceUnlockBtn');
  if (!button) return;
  const vaultId = $('gateVaultSelect')?.value || '';
  try {
    const status = await send('SV_DEVICE_STATUS', { vaultId });
    const available = Boolean(status.ok && status.supported && status.exists);
    const ready = Boolean(available && status.credentialId && !status.needsHello);
    button.hidden = !available;
    button.disabled = !ready;
    button.dataset.credentialId = status.credentialId || '';
    button.title = ready
      ? tr('使用 Windows Hello 解锁')
      : tr('此绑定缺少 Windows Hello 验证，请用主密码解锁后在设置页重新启用');
    const hint = $('gateDeviceHint');
    if (hint) {
      hint.hidden = !available;
      hint.textContent = ready
        ? tr('解锁时需要 Windows Hello 验证')
        : tr('旧绑定缺少 Windows Hello 验证，请用主密码解锁后在设置页重新启用');
    }
  } catch {
    button.hidden = true;
    if ($('gateDeviceHint')) $('gateDeviceHint').hidden = true;
  }
}

async function deviceUnlockFromGate() {
  const { assertDeviceCredential, describeVerificationError } = await import('../lib/webauthn.js');
  const button = $('gateDeviceUnlockBtn');
  setError($('gateError'), '');
  const vaultId = $('gateVaultSelect')?.value || '';
  const credentialId = button.dataset.credentialId || '';
  setBusy(button, true, tr('正在验证…'));
  try {
    if (!credentialId) throw new Error(tr('此设备绑定缺少 Windows Hello 验证，请用主密码解锁后在设置页重新启用'));
    await assertDeviceCredential(credentialId);
    setBusy(button, true, tr('正在解锁…'));
    const result = await send('SV_DEVICE_UNLOCK', { vaultId, credentialId });
    if (!result.ok) throw new Error(result.error || tr('设备快速解锁失败，请使用主密码解锁'));
    hideGate();
    await loadAll();
  } catch (error) {
    setError($('gateError'), error?.name ? describeVerificationError(error) : (error?.message || tr('设备快速解锁失败，请使用主密码解锁')));
  } finally {
    setBusy(button, false);
  }
}

async function refreshDeviceBinding() {
  if (!$('deviceUnlockCard')) return null;
  try {
    const status = await send('SV_DEVICE_STATUS', {});
    const supported = Boolean(status.ok && status.supported);
    const needsHello = Boolean(status.needsHello || (status.exists && !status.credentialId));
    $('deviceBindTag').textContent = !supported
      ? tr('不可用')
      : status.exists
        ? (needsHello ? tr('需重新启用') : tr('已启用'))
        : tr('未启用');
    if (!supported) {
      $('deviceBindStatus').textContent = status.error || tr('当前同步宿主不支持设备快速解锁（仅 Windows DPAPI）。');
    } else if (needsHello) {
      $('deviceBindStatus').textContent = tr('旧绑定缺少 Windows Hello 验证，无法绕过 PIN 直接解锁；请重新启用设备快速解锁。');
    } else if (status.exists) {
      $('deviceBindStatus').textContent = `${tr('已在本机绑定')} · ${formatDateTime(status.createdAt)} · ${tr('解锁时需要 Windows Hello 验证')}`;
    } else {
      $('deviceBindStatus').textContent = tr('尚未启用。启用时需要密码库已解锁。');
    }
    $('deviceEnableBtn').hidden = !supported || (Boolean(status.exists) && !needsHello);
    $('deviceDisableBtn').hidden = !supported || !status.exists;
    return status;
  } catch (error) {
    $('deviceBindTag').textContent = tr('不可用');
    $('deviceBindStatus').textContent = error?.message || tr('无法读取设备绑定状态');
    $('deviceEnableBtn').hidden = true;
    $('deviceDisableBtn').hidden = true;
    return null;
  }
}

async function enableDeviceBinding() {
  const { createDeviceCredential, describeVerificationError, deviceVerificationSupported, platformVerifierAvailable } = await import('../lib/webauthn.js');
  const button = $('deviceEnableBtn');
  setError($('deviceBindError'), '');
  setBusy(button, true, tr('正在验证…'));
  try {
    if (!deviceVerificationSupported()) throw new Error(tr('当前浏览器不支持 Windows Hello 验证'));
    if (!(await platformVerifierAvailable())) throw new Error(tr('当前设备没有可用的 Windows Hello 验证器'));
    const credentialId = await createDeviceCredential();
    setBusy(button, true, tr('正在启用…'));
    const result = await send('SV_DEVICE_ENABLE', { credentialId });
    if (!result.ok) throw new Error(result.error || tr('启用失败'));
    toast(tr('已启用设备快速解锁'));
    await refreshDeviceBinding();
  } catch (error) {
    setError($('deviceBindError'), error?.name ? describeVerificationError(error) : (error?.message || tr('启用失败')));
  } finally {
    setBusy(button, false);
  }
}

async function disableDeviceBinding() {
  const button = $('deviceDisableBtn');
  if (!window.confirm(tr('移除后只能使用主密码解锁，确定移除本机设备绑定？'))) return;
  setError($('deviceBindError'), '');
  setBusy(button, true, tr('正在移除…'));
  try {
    const result = await send('SV_DEVICE_DISABLE');
    if (!result.ok) throw new Error(result.error || tr('移除失败'));
    toast(tr('已移除本机设备绑定'));
    await refreshDeviceBinding();
  } catch (error) {
    setError($('deviceBindError'), error?.message || tr('移除失败'));
  } finally {
    setBusy(button, false);
  }
}

function renderStats() {
  const stats = state.stats || {
    total: state.entries.length,
    hosts: new Set(state.entries.map((entry) => entry.host)).size,
    weak: 0,
    reused: 0,
    old: 0,
  };
  $('statTotal').textContent = stats.total ?? 0;
  $('statHosts').textContent = stats.hosts ?? 0;
  $('statWeak').textContent = stats.weak ?? 0;
  if ($('statBreached')) $('statBreached').textContent = stats.breached ?? 0;
  $('statReused').textContent = stats.reused ?? 0;
  $('statOld').textContent = stats.old ?? 0;
  $('statHttp').textContent = stats.http ?? 0;
  if ($('statExpired')) $('statExpired').textContent = stats.expired ?? 0;
  if ($('statExpiring')) $('statExpiring').textContent = stats.expiring ?? 0;
  const maxAge = Number(stats.maxAgeDays ?? state.settings?.passwordMaxAgeDays ?? 365);
  const ageLabel = ageLabelText(maxAge);
  const statLabel = $('statOldLabel');
  if (statLabel) statLabel.textContent = ageLabel;
  const oldOption = $('filterOldOption');
  if (oldOption) oldOption.textContent = ageLabel;
}

/** Human label for the password-age threshold; 0 means the reminder is off. */
function ageLabelText(days) {
  if (!days || days <= 0) return tr('已关闭');
  if (days === 365) return tr('超过 1 年');
  if (days % 365 === 0) return tr('超过 {n} 年').replace('{n}', String(days / 365));
  return tr('超过 {n} 天').replace('{n}', String(days));
}

function filteredEntries() {
  const query = state.search.trim().toLowerCase();
  let list = state.entries.filter((entry) => {
    if (query && !entryMatchesQuery(entry, query)) return false;
    if (state.filter === 'favorite' && !entry.favorite) return false;
    if (state.filter === 'recent' && !entry.lastUsedAt) return false;
    if (state.filter === 'weak' && !entry.weak) return false;
    if (state.filter === 'breached' && !entry.breached) return false;
    if (state.filter === 'reused' && !entry.reused) return false;
    if (state.filter === 'old' && !entry.old) return false;
    if (state.filter === 'http' && !entry.http) return false;
    if (state.filter === 'totp' && !entry.hasTotp) return false;
    if (state.filter === 'expired' && entry.expiry !== 'expired') return false;
    if (state.filter === 'expiring' && entry.expiry !== 'expiring') return false;
    if (state.filter === 'attachments' && !entry.hasAttachments) return false;
    if (state.filter === 'custom' && !(entry.customFieldCount > 0)) return false;
    if (state.filter === 'reauth' && !entry.requireReauth) return false;
    if (
      state.filter === 'issues' &&
      !(entry.weak || entry.breached || entry.reused || entry.old || entry.http || entry.expiry === 'expired' || entry.expiry === 'expiring')
    ) {
      return false;
    }
    if (state.hostFilter && entry.host !== state.hostFilter) return false;
    if (state.tagFilter && !(entry.tags || []).includes(state.tagFilter)) return false;
    return true;
  });

  if (state.sort === 'recent') {
    list = [...list].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  } else if (state.sort === 'updated') {
    list = [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } else if (state.sort === 'changed') {
    list = [...list].sort((a, b) => (b.passwordChangedAt || 0) - (a.passwordChangedAt || 0));
  } else {
    list = [...list].sort(
      (a, b) =>
        Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
        a.host.localeCompare(b.host) ||
        (a.username || '').localeCompare(b.username || ''),
    );
  }
  return list;
}

function renderVaultInsights() {
  const entries = state.entries || [];
  const stats = state.stats || {};
  const weak = Number(stats.weak ?? entries.filter((entry) => entry.weak).length);
  const breached = Number(stats.breached ?? entries.filter((entry) => entry.breached).length);
  const reused = Number(stats.reused ?? entries.filter((entry) => entry.reused).length);
  const old = Number(stats.old ?? entries.filter((entry) => entry.old).length);
  const http = Number(stats.http ?? entries.filter((entry) => entry.http).length);
  const expired = Number(stats.expired ?? entries.filter((entry) => entry.expiry === 'expired').length);
  const expiring = Number(stats.expiring ?? entries.filter((entry) => entry.expiry === 'expiring').length);
  const maxAge = Number(stats.maxAgeDays ?? state.settings?.passwordMaxAgeDays ?? 365);
  const penalty = weak * 9 + breached * 12 + reused * 7 + old * 5 + http * 4 + expired * 8 + expiring * 3;
  const score = Math.max(0, Math.min(100, 100 - penalty));
  if ($('healthRing')) $('healthRing').style.setProperty('--score', String(score));
  if ($('healthScore')) $('healthScore').textContent = String(score);
  if ($('healthHint')) {
    const issues = [];
    if (weak) issues.push(tr('{n} 个弱密码').replace('{n}', String(weak)));
    if (breached) issues.push(tr('{n} 个已泄露').replace('{n}', String(breached)));
    if (reused) issues.push(tr('{n} 个重复使用').replace('{n}', String(reused)));
    if (old) issues.push(tr('{n} 个{label}').replace('{n}', String(old)).replace('{label}', ageLabelText(maxAge)));
    if (http) issues.push(tr('{n} 个 HTTP 明文').replace('{n}', String(http)));
    if (expired) issues.push(tr('{n} 个已过期').replace('{n}', String(expired)));
    if (expiring) issues.push(tr('{n} 个 30 天内到期').replace('{n}', String(expiring)));
    $('healthHint').textContent = issues.length
      ? `${tr('需要处理：')}${issues.join(tr('、'))}${tr('。')}`
      : tr('未发现明显风险，继续保持。');
  }

  renderHealthTools();

  const counts = new Map();
  for (const entry of entries) counts.set(entry.host, (counts.get(entry.host) || 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const chart = $('hostChart');
  if (!chart) return;
  chart.replaceChildren();
  if (!top.length) {
    chart.appendChild(div('host-chart-empty', tr('还没有账号数据')));
    return;
  }
  const max = top[0][1] || 1;
  for (const [host, count] of top) {
    const row = div('host-bar');
    row.append(span('', host));
    const track = div('host-track');
    const fill = div('host-fill');
    fill.style.width = `${Math.max(6, Math.round((count / max) * 100))}%`;
    track.appendChild(fill);
    row.append(track, document.createElement('b'));
    row.lastChild.textContent = String(count);
    chart.appendChild(row);
  }
}

function formatBreachTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

function renderHealthTools() {
  const status = state.stats?.breachDict || {};
  const hint = $('breachStatus');
  const clearBtn = $('clearBreachBtn');
  const upgradeBtn = $('upgradeHttpBtn');
  const httpCount = Number(state.stats?.http ?? 0);
  if (upgradeBtn) {
    upgradeBtn.disabled = httpCount === 0;
    upgradeBtn.title = httpCount
      ? tr('把 {n} 个 HTTP 网址改为 HTTPS（不改动站点与账号）').replace('{n}', String(httpCount))
      : tr('没有需要升级的 HTTP 网址');
  }
  if (clearBtn) clearBtn.hidden = !(status.count > 0);
  if (hint) {
    if (status.count > 0) {
      const parts = [
        tr('已导入离线词典：{n} 条哈希').replace('{n}', String(status.count)),
      ];
      if (status.name) parts.push(status.name);
      if (status.importedAt) parts.push(tr('导入于 {time}').replace('{time}', formatBreachTime(status.importedAt)));
      parts.push(tr('命中 {n} 个账号').replace('{n}', String(state.stats?.breached ?? 0)));
      hint.textContent = parts.join(tr(' · '));
    } else {
      hint.textContent = tr('未导入离线泄露词典。词典只保存在本机，不会上传，也不会联网查询。');
    }
  }
}

async function importBreachDictionaryFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    if (!text.trim()) throw new Error(tr('词典文件为空'));
    const result = await send('SV_IMPORT_BREACH_DICT', { text, name: file.name });
    await loadAll();
    toast(tr('已导入 {n} 条哈希，命中 {m} 个账号').replace('{n}', String(result.count)).replace('{m}', String(state.stats?.breached ?? 0)));
  } catch (error) {
    toast(tr('导入词典失败：') + (error?.message || String(error)), 'error');
  }
}

async function clearBreachDictionary() {
  try {
    await send('SV_CLEAR_BREACH_DICT');
    toast(tr('已清除离线泄露词典'));
    await loadAll();
  } catch (error) {
    toast(tr('清除词典失败：') + (error?.message || String(error)), 'error');
  }
}

async function upgradeHttpEntries() {
  const count = Number(state.stats?.http ?? 0);
  if (!count) return;
  try {
    const result = await send('SV_UPGRADE_HTTP_ENTRIES', {});
    toast(tr('已把 {n} 个网址升级为 HTTPS').replace('{n}', String(result.upgraded ?? 0)));
    await loadAll();
  } catch (error) {
    toast(tr('升级失败：') + (error?.message || String(error)), 'error');
  }
}

function bindHealthToolEvents() {
  if ($('importBreachBtn')) {
    $('importBreachBtn').addEventListener('click', () => $('importBreachFile')?.click());
  }
  if ($('importBreachFile')) {
    $('importBreachFile').addEventListener('change', async (event) => {
      const input = event.target;
      const file = input.files && input.files[0];
      input.value = '';
      await importBreachDictionaryFile(file);
    });
  }
  if ($('clearBreachBtn')) $('clearBreachBtn').addEventListener('click', () => void clearBreachDictionary());
  if ($('upgradeHttpBtn')) $('upgradeHttpBtn').addEventListener('click', () => void upgradeHttpEntries());
}

function renderVaultFilters() {
  const hostSelect = $('hostFilter');
  const tagSelect = $('tagFilter');
  if (!hostSelect || !tagSelect) return;
  const hosts = [...new Set((state.entries || []).map((entry) => entry.host))].sort((a, b) =>
    a.localeCompare(b),
  );
  const tags = [
    ...new Set((state.entries || []).flatMap((entry) => (Array.isArray(entry.tags) ? entry.tags : []))),
  ].sort((a, b) => a.localeCompare(b));
  hostSelect.replaceChildren(new Option('全部站点', ''));
  for (const host of hosts) hostSelect.appendChild(new Option(host, host));
  tagSelect.replaceChildren(new Option('全部标签', ''));
  for (const tag of tags) tagSelect.appendChild(new Option(`#${tag}`, tag));
  hostSelect.value = hosts.includes(state.hostFilter) ? state.hostFilter : '';
  tagSelect.value = tags.includes(state.tagFilter) ? state.tagFilter : '';
  state.hostFilter = hostSelect.value;
  state.tagFilter = tagSelect.value;
}

function renderSavedViews() {
  const select = $('savedViewsSelect');
  if (!select) return;
  const views = Array.isArray(state.settings?.savedViews) ? state.settings.savedViews : [];
  select.replaceChildren(new Option('选择已保存的视图', ''));
  for (const view of views) select.appendChild(new Option(view.name, view.id));
  select.value = views.some((view) => view.id === state.savedViewId) ? state.savedViewId : '';
  if ($('deleteViewBtn')) $('deleteViewBtn').disabled = !select.value;
}

function applySavedView(id) {
  state.savedViewId = id;
  const view = (state.settings?.savedViews || []).find((item) => item.id === id);
  if (!view) {
    renderSavedViews();
    return;
  }
  state.search = view.query || '';
  state.filter = view.filter || 'all';
  state.hostFilter = view.host || '';
  state.tagFilter = view.tag || '';
  state.sort = view.sort || 'host';
  state.limit = 100;
  if ($('searchInput')) $('searchInput').value = state.search;
  if ($('filterSelect')) $('filterSelect').value = state.filter;
  if ($('sortSelect')) $('sortSelect').value = state.sort;
  renderVaultFilters();
  renderVault();
  if ($('savedViewsSelect')) $('savedViewsSelect').value = id;
  if ($('deleteViewBtn')) $('deleteViewBtn').disabled = false;
}

async function saveCurrentView() {
  const nameInput = $('savedViewName');
  const rawName = nameInput ? nameInput.value.trim() : '';
  const query = state.search.trim();
  const filter = state.filter || 'all';
  if (!rawName) {
    toast('请先输入视图名称', { error: true });
    if (nameInput) nameInput.focus();
    return;
  }
  const name = rawName.slice(0, 40);
  const views = (Array.isArray(state.settings?.savedViews) ? state.settings.savedViews : []).filter(
    (view) => String(view.name || '').toLowerCase() !== name.toLowerCase(),
  );
  const view = {
    id: `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name,
    query,
    filter,
    host: state.hostFilter || '',
    tag: state.tagFilter || '',
    sort: state.sort || 'host',
  };
  views.unshift(view);
  const saved = await saveSettings({ savedViews: views.slice(0, 30) });
  if (!saved) return;
  state.savedViewId = view.id;
  if (nameInput) nameInput.value = '';
  renderSavedViews();
  toast('已保存智能视图', name);
}

async function deleteCurrentView() {
  const id = $('savedViewsSelect')?.value || '';
  if (!id) {
    toast('请先选择要删除的视图', { error: true });
    return;
  }
  const views = (Array.isArray(state.settings?.savedViews) ? state.settings.savedViews : []).filter(
    (view) => view.id !== id,
  );
  const saved = await saveSettings({ savedViews: views });
  if (!saved) return;
  state.savedViewId = '';
  renderSavedViews();
  toast('已删除智能视图');
}

const ACTIVITY_LABELS = {
  unlock: '解锁',
  lock: '锁定',
  reauth: '二次验证',
  fill: '填充',
  add: '新增账号',
  update: '更新账号',
  delete: '删除账号',
  export: '导出',
  import: '导入',
};

function renderActivity() {
  const list = $('activityList');
  if (!list) return;
  const entries = Array.isArray(state.activity) ? state.activity : [];
  list.replaceChildren();
  if (!entries.length) {
    list.appendChild(div('activity-empty', tr('还没有活动记录')));
    return;
  }
  for (const item of entries.slice(0, 50)) {
    const row = div('activity-row');
    row.append(span('activity-action', tr(ACTIVITY_LABELS[item.action] || item.action || '操作')));
    row.append(span('activity-detail', item.detail || '—'));
    row.append(span('activity-time', formatDateTime(item.at)));
    list.appendChild(row);
  }
}

async function clearActivity() {
  const result = await send('SV_CLEAR_ACTIVITY');
  if (!result.ok) {
    handleError(result, '清空活动记录失败');
    return;
  }
  state.activity = [];
  renderActivity();
  toast('已清空活动记录');
}

async function testWebdavConnection() {
  const button = $('webdavTestBtn');
  const box = $('webdavTestResult');
  if (button) setBusy(button, true, '测试中…');
  if (box) box.textContent = '正在测试 WebDAV 连接…';
  try {
    const result = await send('SV_WEBDAV_TEST');
    if (!result.ok) {
      if (box) box.textContent = `连接失败：${result.error || '未知错误'}`;
      toast('WebDAV 连接测试失败', { error: true, detail: result.error || '' });
      return;
    }
    const parts = [`连接正常 · ${result.latencyMs} ms`];
    parts.push(result.exists ? '远程已有备份文件' : '远程尚无备份文件，首次备份会自动创建');
    if (result.exists && result.updatedAt) parts.push(`最近更新 ${formatDateTime(result.updatedAt)}`);
    if (box) box.textContent = parts.join(' · ');
    toast('WebDAV 连接正常', `${result.latencyMs} ms`);
  } catch (error) {
    if (box) box.textContent = `连接失败：${error?.message || '未知错误'}`;
  } finally {
    if (button) setBusy(button, false);
  }
}

let trashUndoTimer = 0;

function hideUndoToast() {
  clearTimeout(trashUndoTimer);
  const toastEl = $('undoToast');
  if (!toastEl) return;
  toastEl.hidden = true;
  toastEl.classList.remove('is-running');
}

function showUndoToast(count, trashIds, onUndone) {
  const toastEl = $('undoToast');
  const bar = $('undoToastBar');
  if (!toastEl || !bar) return;
  clearTimeout(trashUndoTimer);
  $('undoToastTitle').textContent = count > 1 ? `已删除 ${count} 个账号` : '已删除账号';
  $('undoToastDetail').textContent = '已移入回收站，5 秒内可撤销。';
  toastEl.hidden = false;
  toastEl.classList.remove('is-running');
  bar.style.transition = 'none';
  bar.style.width = '100%';
  void bar.offsetWidth;
  bar.style.transition = 'width 5000ms linear';
  bar.style.width = '0%';
  toastEl.classList.add('is-running');
  $('undoToastBtn').onclick = async () => {
    hideUndoToast();
    for (const id of trashIds) await send('SV_RESTORE_TRASH', { id });
    toast('已恢复删除的账号');
    if (onUndone) await onUndone();
  };
  trashUndoTimer = setTimeout(hideUndoToast, 5000);
}

function renderTrash() {
  const list = $('trashList');
  const items = Array.isArray(state.trash) ? state.trash : [];
  if ($('trashCount')) {
    $('trashCount').hidden = items.length === 0;
    $('trashCount').textContent = String(items.length);
  }
  if (!list) return;
  list.replaceChildren();
  $('trashEmpty').hidden = items.length > 0;
  if ($('emptyTrashBtn')) $('emptyTrashBtn').hidden = items.length === 0;
  const retention = Number(state.settings?.trashRetentionDays ?? 30);
  const retentionText =
    retention > 0
      ? tr('超过 {n} 天会自动清除').replace('{n}', String(retention))
      : tr('永久保留（最多 100 条）');
  $('trashHint').textContent = items.length
    ? tr('最近删除 {n} 条，可恢复或清空；{rule}。')
        .replace('{n}', String(items.length))
        .replace('{rule}', retentionText)
    : tr('删除的账号会保留在这里，可随时恢复。');
  for (const item of items) {
    const row = div('trash-row');
    const meta = div('trash-meta');
    const title = document.createElement('strong');
    title.textContent = item.title || item.host || '未命名账号';
    const sub = document.createElement('small');
    sub.textContent = `${item.host || '无站点'} · ${item.username || '无用户名'} · ${formatDateTime(
      item.deletedAt,
    )}`;
    meta.append(title, sub);
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.className = 'btn subtle';
    restore.textContent = '恢复';
    restore.addEventListener('click', async () => {
      const result = await send('SV_RESTORE_TRASH', { id: item.id });
      if (!result.ok) {
        handleError(result, '恢复失败');
        return;
      }
      toast('已恢复账号');
      await loadAll();
    });
    row.append(meta, restore);
    list.appendChild(row);
  }
}

async function refreshTrash() {
  const result = await send('SV_LIST_TRASH');
  if (!result.ok) return;
  state.trash = Array.isArray(result.items) ? result.items : [];
  state.trashLoaded = true;
  renderTrash();
}

function renderVault() {
  for (const timer of state.revealTimers.values()) clearTimeout(timer);
  state.revealTimers.clear();
  const list = filteredEntries();
  const visible = list.slice(0, state.limit);
  const container = $('vaultList');
  container.replaceChildren();

  for (const entry of visible) container.appendChild(renderEntry(entry));

  $('vaultEmpty').hidden = list.length > 0;
  const emptyTitle = $('vaultEmpty').querySelector('h3');
  const emptyText = $('vaultEmpty').querySelector('p');
  if (state.entries.length === 0) {
    emptyTitle.textContent = '这里还没有密码';
    emptyText.textContent = '导入浏览器密码，或手动添加第一条账号。';
  } else {
    emptyTitle.textContent = '没有符合条件的账号';
    emptyText.textContent = '换个搜索词或筛选条件试试。';
  }

  const remaining = list.length - visible.length;
  $('loadMoreBtn').hidden = remaining <= 0;
  $('loadMoreBtn').textContent = tr('显示更多（剩余 {n} 条）').replace('{n}', String(remaining));
  renderBulkBar();
  void updateEntryOtps(true);
}

function renderBulkBar() {
  for (const id of [...state.selected]) {
    if (!state.entries.some((entry) => entry.id === id)) state.selected.delete(id);
  }
  const bar = $('bulkBar');
  bar.hidden = state.selected.size === 0;
  $('bulkCount').textContent = `已选 ${state.selected.size} 项`;
}

async function bulkUpdate(patch, successLabel) {
  if (state.selected.size === 0) return;
  const result = await send('SV_BULK_UPDATE', {
    ids: [...state.selected],
    ...patch,
  });
  if (!result.ok) {
    handleError(result, '批量更新失败');
    return;
  }
  toast(successLabel.replace('{n}', String(result.updated || 0)));
  state.selected.clear();
  await loadAll();
}

async function bulkSetFavorite(favorite) {
  await bulkUpdate({ favorite }, '已更新 {n} 个账号的收藏状态');
}

async function bulkMoveFolder() {
  const folder = $('bulkFolder').value.trim();
  await bulkUpdate(
    { folder },
    folder ? `已把 {n} 个账号移动到「${folder}」` : '已把 {n} 个账号移出文件夹',
  );
  $('bulkFolder').value = '';
}

async function bulkEditTags(add) {
  const raw = $('bulkTags').value.trim();
  if (!raw) {
    toast('请先输入标签');
    return;
  }
  await bulkUpdate(
    add ? { addTags: raw } : { removeTags: raw },
    add ? '已为 {n} 个账号添加标签' : '已从 {n} 个账号移除标签',
  );
  $('bulkTags').value = '';
}

function selectAllFiltered() {
  const list = filteredEntries();
  if (!list.length) {
    toast('当前筛选没有可选择的账号');
    return;
  }
  const allSelected = list.every((entry) => state.selected.has(entry.id));
  for (const entry of list) {
    if (allSelected) state.selected.delete(entry.id);
    else state.selected.add(entry.id);
  }
  renderVault();
  toast(allSelected ? '已取消全选当前筛选结果' : `已选中 ${list.length} 个账号`);
}

async function bulkDelete() {
  if (state.selected.size === 0) return;
  if (
    !window.confirm(
      `将选中的 ${state.selected.size} 个账号移入回收站？删除后 5 秒内可撤销。`,
    )
  ) {
    return;
  }
  const result = await send('SV_BULK_DELETE', { ids: [...state.selected] });
  if (!result.ok) {
    handleError(result, '批量删除失败');
    return;
  }
  state.selected.clear();
  showUndoToast(result.deleted || 0, result.trashIds || [], async () => {
    await loadAll();
  });
  await loadAll();
}

function renderEntry(entry) {
  const card = div('entry-card');
  const select = document.createElement('input');
  select.type = 'checkbox';
  select.className = 'entry-select';
  select.checked = state.selected.has(entry.id);
  select.title = '选择此账号';
  select.addEventListener('change', () => {
    if (select.checked) state.selected.add(entry.id);
    else state.selected.delete(entry.id);
    renderBulkBar();
  });
  const avatar = div('entry-avatar');
  const letter = (entry.title || entry.host || '?').trim().charAt(0).toUpperCase() || '?';
  avatar.textContent = letter;
  const icon = faviconUrl(entry.host, 32);
  if (icon) {
    const img = document.createElement('img');
    img.className = 'entry-favicon';
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('load', () => avatar.classList.add('has-favicon'));
    img.addEventListener('error', () => img.remove());
    img.src = icon;
    avatar.appendChild(img);
  }

  const main = div('entry-main');
  const titleRow = div('entry-title-row');
  titleRow.appendChild(div('entry-title', entry.title || entry.host));
  if (entry.weak) titleRow.appendChild(span('badge weak', '弱密码'));
  if (entry.breached) titleRow.appendChild(span('badge breached', '已泄露'));
  if (entry.reused) titleRow.appendChild(span('badge reused', '重复使用'));
  if (entry.old) titleRow.appendChild(span('badge old', '超过 1 年'));
  if (entry.http) titleRow.appendChild(span('badge http', 'HTTP 明文'));
  if (entry.expiry === 'expired') titleRow.appendChild(span('badge expired', '已过期'));
  if (entry.expiry === 'expiring') titleRow.appendChild(span('badge expiring', '即将到期'));
  if (entry.requireReauth) titleRow.appendChild(span('badge scope', '需二次验证'));
  const isolated = isHostIsolated(entry.host, state.settings.isolatedDomains || []);
  titleRow.appendChild(span('badge scope', isolated ? '独立子域' : '主域共享'));

  const sub = div('entry-sub');
  sub.append(span('', entry.port ? `${entry.host}:${entry.port}` : entry.host));
  sub.append(span('dot'));
  sub.append(span('', entry.username || '无用户名'));
  if (entry.aliasEmail) sub.append(span('badge scope', `别名 ${entry.aliasEmail}`));
  if (entry.hasPasskey) sub.append(span('badge scope', 'Passkey'));
  if (entry.customFieldCount > 0) sub.append(span('badge scope', `自定义字段 ${entry.customFieldCount}`));
  if (entry.hasAttachments) sub.append(span('badge scope', `附件 ${entry.attachmentCount || ''}`.trim()));
  if (entry.folder) sub.append(span('badge scope', entry.folder));
  for (const tag of (entry.tags || []).slice(0, 3)) {
    sub.append(span('badge tag', `#${tag}`));
  }

  const meta = div(
    'entry-meta',
    `${tr('记录于')} ${formatDateTime(entry.passwordChangedAt)} · ${formatRelative(
      entry.passwordChangedAt,
    )}${entry.expiresAt ? ` · ${tr('到期')} ${entry.expiresAt}` : ''}`,
  );
  main.append(titleRow, sub, meta);

  let totpChip = null;
  if (entry.hasTotp) {
    totpChip = document.createElement('button');
    totpChip.type = 'button';
    totpChip.className = 'entry-totp';
    totpChip.title = tr('查看动态码');
    totpChip.setAttribute('aria-label', `${entry.title || entry.host} ${tr('的动态码')}`);
    const codeNode = document.createElement('strong');
    codeNode.dataset.entryOtpCode = entry.id;
    codeNode.textContent = '------';
    const metaNode = span('', '');
    metaNode.dataset.entryOtpMeta = entry.id;
    totpChip.append(codeNode, metaNode);
    totpChip.addEventListener('click', () => void openTotp(entry));
  }

  const actions = div('entry-actions');
  const favoriteButton = miniButton(entry.favorite ? '★' : '☆');
  favoriteButton.classList.add('favorite', 'icon-mini');
  favoriteButton.title = entry.favorite ? '取消收藏' : '收藏账号';
  favoriteButton.setAttribute('aria-label', favoriteButton.title);
  favoriteButton.addEventListener('click', async () => {
    const result = await send('SV_TOGGLE_FAVORITE', { id: entry.id });
    if (!result.ok) {
      handleError(result, '更新收藏失败');
      return;
    }
    entry.favorite = Boolean(result.favorite);
    renderVault();
  });
  const copyButton = miniButton('复制密码', 'primary-mini');
  const copyUserButton = entry.username ? miniButton('复制用户名') : null;
  if (copyUserButton) {
    copyUserButton.addEventListener('click', async () => {
      const seconds = Number(state.settings.clipboardClearSeconds) || 0;
      const ok = await copyText(entry.username, { clearAfterSeconds: seconds });
      toast(
        ok ? clipboardMessage('用户名已复制', seconds) : '复制失败，请手动选择',
        ok ? {} : { error: true },
      );
    });
  }
  const copySiteButton =
    entry.host && (entry.kind || 'login') === 'login' ? miniButton('复制本站到新地址') : null;
  if (copySiteButton) {
    copySiteButton.title = tr('把 {host} 下的全部登录账号和密码复制到另一个地址').replace('{host}', entry.host);
    copySiteButton.addEventListener('click', () =>
      openCopySiteDialog(entry.host, entry.port || ''),
    );
  }
  const revealButton = miniButton('显示密码');
  const editButton = miniButton('编辑');
  const deleteButton = miniButton('删除', 'danger');
  const historyButton = entry.historyCount ? miniButton('密码历史') : null;
  if (historyButton) historyButton.addEventListener('click', () => void openHistory(entry));
  const attachmentsButton = entry.hasAttachments ? miniButton('附件') : null;
  if (attachmentsButton) attachmentsButton.addEventListener('click', () => void openAttachments(entry));

  actions.append(
    favoriteButton,
    copyButton,
    ...(copyUserButton ? [copyUserButton] : []),
    ...(copySiteButton ? [copySiteButton] : []),
    ...(historyButton ? [historyButton] : []),
    ...(attachmentsButton ? [attachmentsButton] : []),
    revealButton,
    editButton,
    deleteButton,
  );

  const secretRow = div('secret-row');
  secretRow.hidden = true;
  const secretValue = div('secret-value');
  const secretCopy = miniButton('复制密码');
  secretRow.append(secretValue, secretCopy);

  const clearReveal = () => {
    const timer = state.revealTimers.get(entry.id);
    if (timer) clearTimeout(timer);
    state.revealTimers.delete(entry.id);
    secretRow.hidden = true;
    revealButton.textContent = '显示';
  };

  revealButton.addEventListener('click', async () => {
    if (!secretRow.hidden) {
      clearReveal();
      return;
    }
    const result = await send('SV_GET_SECRET', { id: entry.id });
    if (!result.ok) {
      handleError(result, '无法读取密码');
      return;
    }
    secretValue.textContent = result.password;
    secretRow.hidden = false;
    revealButton.textContent = '隐藏';
    const timer = setTimeout(clearReveal, 20_000);
    state.revealTimers.set(entry.id, timer);
  });

  copyButton.addEventListener('click', () => void copyPassword(entry.id, copyButton));
  secretCopy.addEventListener('click', () => void copyPassword(entry.id, secretCopy));
  editButton.addEventListener('click', () => void openEntryDialog(entry.id));
  deleteButton.addEventListener('click', () => void deleteEntry(entry));

  card.append(
    select,
    avatar,
    main,
    ...(totpChip ? [totpChip] : []),
    actions,
    secretRow,
  );
  return card;
}

function miniButton(label, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `mini-btn ${extraClass}`.trim();
  button.textContent = label;
  return button;
}

async function copyPassword(id, button) {
  const result = await send('SV_GET_SECRET', { id });
  if (!result.ok) {
    handleError(result, '无法读取密码');
    return;
  }
  const seconds = Number(state.settings.clipboardClearSeconds) || 0;
  const ok = await copyText(result.password, { clearAfterSeconds: seconds });
  if (ok) {
    toast(clipboardMessage('密码已复制', seconds));
    const original = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => {
      button.textContent = original;
    }, 1200);
  } else {
    toast('复制失败，请手动选择', { error: true });
  }
}

async function deleteEntry(entry) {
  if (
    !window.confirm(
      `将 ${entry.host} 的账号“${entry.username || '无用户名'}”移入回收站？删除后 5 秒内可撤销。`,
    )
  ) {
    return;
  }
  const result = await send('SV_DELETE_ENTRY', { id: entry.id });
  if (!result.ok) {
    handleError(result, '删除失败');
    return;
  }
  showUndoToast(1, result.trashId ? [result.trashId] : [], async () => {
    await loadAll();
  });
  await loadAll();
}

let totpTimer = 0;
let totpRemaining = 0;
let totpPeriod = 30;
let totpId = '';
let totpKind = 'totp';
let totpCounter = 0;
let totpUsername = '';

function updateTotpProgress() {
  const bar = $('totpProgressBar');
  if (!bar) return;
  const ratio = totpPeriod > 0 ? Math.max(0, Math.min(1, totpRemaining / totpPeriod)) : 0;
  bar.style.width = `${ratio * 100}%`;
  bar.dataset.low = ratio <= 0.2 ? 'true' : 'false';
}

function totpMetaText() {
  const user = totpUsername || '无用户名';
  if (totpKind === 'hotp') return `${user} · 计数器 #${totpCounter}（点击按钮后 +1）`;
  if (totpKind === 'steam') return `${user} · Steam Guard · ${totpRemaining} 秒后刷新`;
  return `${user} · ${totpRemaining} 秒后刷新`;
}

function applyTotpResult(result) {
  totpKind = result.type || 'totp';
  totpUsername = result.username || '';
  totpCounter = Number(result.counter) || 0;
  $('totpCode').textContent = result.code;
  $('totpCode').dataset.kind = totpKind;
  totpRemaining = Number(result.remaining) || 0;
  totpPeriod = Number(result.period) || 30;
  const isHotp = totpKind === 'hotp';
  $('totpProgress').hidden = isHotp;
  $('totpNextBtn').hidden = !isHotp;
  $('totpTitle').textContent = `${$('totpTitle').dataset.entryLabel || '动态码'}${
    totpKind === 'hotp' ? ' · HOTP' : totpKind === 'steam' ? ' · Steam Guard' : ''
  }`;
  updateTotpProgress();
  $('totpMeta').textContent = totpMetaText();
}

async function loadTotpCode(options = {}) {
  if (!totpId) return;
  const result = await send('SV_GET_TOTP_CODE', {
    id: totpId,
    advance: Boolean(options.advance),
    ...(options.advance ? { counter: totpCounter + 1 } : {}),
  });
  if (!result.ok) {
    handleError(result, '无法生成动态码');
    return;
  }
  applyTotpResult(result);
}

/**
 * Keep the inline TOTP chips on the vault list ticking. Chips are rebuilt on
 * every render, so this only touches their text nodes.
 */
async function updateEntryOtps(force = false) {
  const chips = [...document.querySelectorAll('[data-entry-otp-code]')];
  if (!chips.length) return;
  const now = Date.now();
  for (const chip of chips) {
    const id = chip.dataset.entryOtpCode;
    let record = state.rowOtps.get(id);
    const stale = !record || (record.type !== 'hotp' && record.expiresAt <= now);
    if (force || stale) {
      const result = await send('SV_GET_TOTP_CODE', { id });
      if (!result?.ok) continue;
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
    chip.textContent = record.code;
    chip.dataset.entryOtpKind = record.type;
    const metaNode = document.querySelector(
      `[data-entry-otp-meta="${CSS.escape(id)}"]`,
    );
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

function startEntryOtpTimer() {
  clearInterval(state.rowOtpTimer);
  state.rowOtpTimer = setInterval(() => void updateEntryOtps(), 1000);
}

async function openTotp(entry) {
  const result = await send('SV_GET_TOTP_CODE', { id: entry.id });
  if (!result.ok) {
    handleError(result, '无法生成动态码');
    return;
  }
  totpId = entry.id;
  $('totpTitle').dataset.entryLabel = `${entry.title || entry.host} 的动态码`;
  if ($('totpQrBox')) $('totpQrBox').hidden = true;
  applyTotpResult(result);
  $('totpDialog').showModal();
  clearInterval(totpTimer);
  totpTimer = setInterval(() => {
    if (totpKind === 'hotp') return;
    totpRemaining -= 1;
    if (totpRemaining <= 0) {
      void loadTotpCode();
      return;
    }
    updateTotpProgress();
    $('totpMeta').textContent = totpMetaText();
  }, 1000);
}

function closeTotp() {
  clearInterval(totpTimer);
  totpTimer = 0;
  totpId = '';
  totpRemaining = 0;
  totpKind = 'totp';
  totpCounter = 0;
  updateTotpProgress();
  $('totpCode').textContent = '------';
  $('totpCode').dataset.kind = '';
  $('totpProgress').hidden = false;
  $('totpNextBtn').hidden = true;
  $('totpMeta').textContent = '';
  if ($('totpQrBox')) $('totpQrBox').hidden = true;
}

function buildOtpAuthUri(entry) {
  if (!entry || !entry.totpSecret) return '';
  const secret = String(entry.totpSecret || '');
  if (/^(otpauth|steam):\/\//i.test(secret)) return secret;
  const kind = entry.totpType === 'hotp' ? 'hotp' : 'totp';
  const label = encodeURIComponent(entry.title || entry.host || 'SubVault');
  if (entry.totpType === 'steam') {
    return `otpauth://totp/Steam:${label}?secret=${encodeURIComponent(secret)}&issuer=Steam`;
  }
  const params = [
    `secret=${encodeURIComponent(secret)}`,
    `digits=${Number(entry.totpDigits) === 8 ? 8 : 6}`,
    `period=${Number(entry.totpPeriod) || 30}`,
    `algorithm=${encodeURIComponent(entry.totpAlgorithm || 'SHA1')}`,
  ];
  if (kind === 'hotp') params.push(`counter=${Number(entry.totpCounter) || 0}`);
  return `otpauth://${kind}/${label}?${params.join('&')}`;
}

async function toggleTotpQr() {
  const { drawQrToCanvas } = await import('../lib/qr.js');
  const box = $('totpQrBox');
  const canvas = $('totpQrCanvas');
  if (!box || !canvas || !totpId) return;
  if (!box.hidden) {
    box.hidden = true;
    return;
  }
  const result = await send('SV_GET_SECRET', { id: totpId });
  if (!result.ok) {
    handleError(result, '无法读取动态码密钥');
    return;
  }
  const uri = buildOtpAuthUri(result);
  if (!uri) {
    toast('该账号没有可导出的动态码密钥', { error: true });
    return;
  }
  try {
    drawQrToCanvas(canvas, uri, { size: 240 });
    box.hidden = false;
  } catch (error) {
    toast(error?.message || '无法生成二维码', { error: true });
  }
}

async function openHistory(entry) {
  const result = await send('SV_GET_HISTORY', { id: entry.id });
  if (!result.ok) {
    handleError(result, '无法读取密码历史');
    return;
  }
  const list = $('historyList');
  list.replaceChildren();
  if (result.history.length === 0) {
    list.append(div('muted-text', '没有历史密码'));
  }
  for (let index = 0; index < result.history.length; index += 1) {
    const item = result.history[index];
    const card = div('history-item');
    card.append(div('history-time', formatDateTime(item.changedAt)));
    const secret = div('history-secret', '••••••••');
    const actions = div('history-actions');
    const reveal = miniButton('显示');
    reveal.addEventListener('click', () => {
      const hidden = secret.textContent === '••••••••';
      secret.textContent = hidden ? item.password : '••••••••';
      reveal.textContent = hidden ? '隐藏' : '显示';
    });
    const copy = miniButton('复制');
    copy.addEventListener('click', async () => {
      const seconds = Number(state.settings.clipboardClearSeconds) || 0;
      const ok = await copyText(item.password, { clearAfterSeconds: seconds });
      toast(ok ? clipboardMessage('历史密码已复制', seconds) : '复制失败', { error: !ok });
    });
    const restore = miniButton('恢复此密码', 'danger');
    restore.addEventListener('click', async () => {
      if (!window.confirm('把这个历史密码恢复为当前密码？当前密码会进入历史。')) return;
      const restored = await send('SV_RESTORE_HISTORY', { id: entry.id, index });
      if (!restored.ok) {
        handleError(restored, '恢复历史密码失败');
        return;
      }
      toast('历史密码已恢复');
      $('historyDialog').close();
      await loadAll();
    });
    actions.append(reveal, copy, restore);
    card.append(secret, actions);
    list.appendChild(card);
  }
  $('historyDialog').showModal();
}

async function findDuplicates() {
  const result = await send('SV_FIND_DUPLICATES');
  if (!result.ok) {
    handleError(result, '检查重复失败');
    return;
  }
  renderDuplicates(result.groups || []);
}

function renderDuplicates(groups) {
  const panel = $('duplicatesPanel');
  panel.replaceChildren();
  if (groups.length === 0) {
    panel.className = 'result';
    panel.append(div('result-title', '没有发现重复账号'), div('', '同一站点桶、同一账号目前只有一条记录。'));
    panel.hidden = false;
    return;
  }
  panel.className = 'result preview';
  panel.append(
    div(
      'result-title',
      `发现 ${groups.length} 组重复账号，可合并 ${groups.reduce(
        (sum, group) => sum + group.count - 1,
        0,
      )} 条`,
    ),
    div('', '合并会保留记录时间最新的一条，并保留已有备注；操作前建议先导出备份。'),
  );
  for (const group of groups) {
    const row = document.createElement('div');
    row.className = 'conflict-item';
    const head = document.createElement('strong');
    head.textContent = `${group.host} · ${group.username || '无用户名'}`;
    row.appendChild(head);
    row.appendChild(
      document.createTextNode(
        ` — ${group.count} 条记录；保留 ${formatDateTime(group.entries[0].passwordChangedAt)} 的密码`,
      ),
    );
    const merge = miniButton('合并保留最新');
    merge.addEventListener('click', () => void mergeDuplicateGroup(group));
    row.appendChild(merge);
    panel.appendChild(row);
  }
  panel.hidden = false;
}

async function mergeDuplicateGroup(group) {
  if (
    !window.confirm(
      `合并 ${group.host} / ${group.username || '无用户名'} 的 ${group.count} 条记录，只保留最新密码？`,
    )
  ) {
    return;
  }
  const snapshot = await send('SV_EXPORT_BACKUP');
  if (!snapshot.ok) {
    toast(snapshot.error || '合并前快照失败，已取消合并', { error: true });
    return;
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  downloadBytes(
    `subvault-pre-merge-${stamp}.${CONTAINER_EXTENSION}`,
    base64ToBytes(snapshot.backupBase64),
  );
  const result = await send('SV_MERGE_DUPLICATES', { key: group.key });
  if (!result.ok) {
    handleError(result, '合并失败');
    return;
  }
  toast(`已合并 ${result.merged || 0} 条重复记录`);
  await loadAll();
  await findDuplicates();
}

const FILL_SEQUENCE_PRESETS = {
  '': [],
  username: [{ type: 'username' }],
  'username-wait-password': [
    { type: 'username' },
    { type: 'wait', ms: 300 },
    { type: 'password' },
  ],
  'username-password-totp-enter': [
    { type: 'username' },
    { type: 'password' },
    { type: 'totp' },
    { type: 'enter' },
  ],
};

function formatFillSequence(steps) {
  if (!Array.isArray(steps)) return '';
  return steps
    .map((step) => (step.type === 'wait' ? `wait ${step.ms}` : step.type === 'click' ? `click ${step.selector}` : step.type))
    .join('\n');
}

function parseFillSequence(text) {
  const steps = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().toLowerCase();
    if (!line) continue;
    if (line.startsWith('wait')) {
      steps.push({ type: 'wait', ms: Math.min(10000, Math.max(0, Number(line.slice(4)) || 300)) });
    } else if (line.startsWith('click ')) {
      steps.push({ type: 'click', selector: raw.trim().slice(6).slice(0, 200) });
    } else if (['username', 'password', 'totp', 'tab', 'enter'].includes(line)) {
      steps.push({ type: line });
    } else {
      throw new Error(`无法识别填充步骤：${raw.trim()}`);
    }
  }
  return steps.slice(0, 20);
}

function addCustomFieldRow(field = {}) {
  const box = $('entryCustomFields');
  if (!box) return;
  if (box.children.length >= 30) {
    toast('最多添加 30 个自定义字段', { error: true });
    return;
  }
  const row = div('custom-field-row');
  const label = document.createElement('input');
  label.type = 'text';
  label.className = 'custom-field-label';
  label.placeholder = '字段名称';
  label.maxLength = 100;
  label.value = field.label || '';
  const type = document.createElement('select');
  type.className = 'custom-field-type';
  for (const [typeValue, typeLabel] of [
    ['text', '文本'],
    ['url', '网址'],
    ['date', '日期'],
    ['otp', '动态码种子'],
    ['password', '密码'],
  ]) {
    const option = document.createElement('option');
    option.value = typeValue;
    option.textContent = typeLabel;
    type.appendChild(option);
  }
  const initialType = ['text', 'url', 'date', 'otp', 'password'].includes(field.type)
    ? field.type
    : field.secret
      ? 'password'
      : 'text';
  type.value = initialType;
  const value = document.createElement('input');
  value.type = initialType === 'password' ? 'password' : 'text';
  value.className = 'custom-field-value';
  value.placeholder =
    initialType === 'date'
      ? 'YYYY-MM-DD'
      : initialType === 'url'
        ? 'https://…'
        : initialType === 'otp'
          ? 'Base32 密钥或 otpauth:// 链接'
          : '字段值';
  value.maxLength = 2000;
  value.value = field.value || '';
  const secretLabel = document.createElement('label');
  secretLabel.className = 'check';
  const secret = document.createElement('input');
  secret.type = 'checkbox';
  secret.className = 'custom-field-secret';
  secret.checked = Boolean(field.secret) || initialType === 'password';
  secret.addEventListener('change', () => {
    value.type = secret.checked ? 'password' : 'text';
  });
  type.addEventListener('change', () => {
    if (type.value === 'password') secret.checked = true;
    value.type = secret.checked ? 'password' : 'text';
    value.placeholder =
      type.value === 'date'
        ? 'YYYY-MM-DD'
        : type.value === 'url'
          ? 'https://…'
          : type.value === 'otp'
            ? 'Base32 密钥或 otpauth:// 链接'
            : '字段值';
  });
  secretLabel.append(secret, span('', '敏感'));
  const remove = miniButton('移除', 'danger');
  remove.addEventListener('click', () => row.remove());
  row.append(label, type, value, secretLabel, remove);
  box.appendChild(row);
}

function renderEntryCustomFields(fields = []) {
  const box = $('entryCustomFields');
  if (!box) return;
  box.replaceChildren();
  for (const field of Array.isArray(fields) ? fields : []) addCustomFieldRow(field);
}

function collectEntryCustomFields() {
  const box = $('entryCustomFields');
  if (!box) return [];
  const fields = [];
  for (const row of box.querySelectorAll('.custom-field-row')) {
    const label = row.querySelector('.custom-field-label')?.value.trim() || '';
    const type = row.querySelector('.custom-field-type')?.value || 'text';
    const value = row.querySelector('.custom-field-value')?.value || '';
    const secret =
      Boolean(row.querySelector('.custom-field-secret')?.checked) || type === 'password';
    if (label || value) fields.push({ label, value, type, secret });
  }
  return fields;
}

function renderEntryAttachments() {
  const box = $('entryAttachments');
  if (!box) return;
  box.replaceChildren();
  const list = Array.isArray(state.entryAttachments) ? state.entryAttachments : [];
  if (!list.length) {
    box.appendChild(div('muted-text', '还没有附件'));
    return;
  }
  for (const item of list) {
    const row = div('attachment-row');
    row.append(span('attachment-name', item.name));
    row.append(span('muted-text', formatBytes(item.size)));
    const remove = miniButton('移除', 'danger');
    remove.addEventListener('click', () => {
      state.entryAttachments = state.entryAttachments.filter((item2) => item2.id !== item.id);
      renderEntryAttachments();
    });
    row.append(remove);
    box.appendChild(row);
  }
}

async function addEntryAttachments(fileList) {
  const files = [...(fileList || [])];
  for (const file of files) {
    if (state.entryAttachments.length >= 10) {
      toast('每个账号最多 10 个附件', { error: true });
      break;
    }
    if (file.size > 256 * 1024) {
      toast(`附件 ${file.name} 超过 256 KB 上限`, { error: true });
      continue;
    }
    try {
      const data = await readFileBase64(file);
      state.entryAttachments.push({
        id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name.slice(0, 200),
        mime: file.type || 'application/octet-stream',
        size: file.size,
        data,
      });
    } catch {
      toast(`无法读取附件 ${file.name}`, { error: true });
    }
  }
  renderEntryAttachments();
}

async function openAttachments(entry) {
  const result = await send('SV_GET_SECRET', { id: entry.id });
  if (!result.ok) {
    handleError(result, '无法读取附件');
    return;
  }
  const list = $('attachmentsList');
  if (!list) return;
  list.replaceChildren();
  const attachments = Array.isArray(result.attachments) ? result.attachments : [];
  if (!attachments.length) list.appendChild(div('muted-text', '该账号没有附件'));
  for (const item of attachments) {
    const row = div('attachment-row');
    row.append(span('attachment-name', item.name));
    row.append(span('muted-text', formatBytes(item.size)));
    const download = miniButton('下载', 'primary-mini');
    download.addEventListener('click', () => {
      try {
        downloadBytes(item.name, base64ToBytes(item.data), item.mime || 'application/octet-stream');
        toast('已下载附件', item.name);
      } catch {
        toast('附件下载失败', { error: true });
      }
    });
    row.append(download);
    list.appendChild(row);
  }
  $('attachmentsDialog').showModal();
}

async function openEntryDialog(id = null) {
  setError($('entryError'), '');
  state.editingId = id;
  state.entryTotpMeta = null;
  $('entryDialogTitle').textContent = id ? '编辑账号' : '添加账号';
  $('entryPassword').type = 'password';
  $('entryReveal').textContent = '显示';
  $('entryTimeLabel').textContent = '';

  if (id) {
    const result = await send('SV_GET_SECRET', { id });
    if (!result.ok) {
      handleError(result, '无法读取账号');
      return;
    }
    $('entryHost').value = result.port
      ? `${result.host}:${result.port}`
      : result.host || '';
    $('entryUrls').value = Array.isArray(result.urls) ? result.urls.join('\n') : '';
    if ($('entryKind')) $('entryKind').value = result.kind || 'login';
    if ($('entryMatchDetection')) $('entryMatchDetection').value = result.matchDetection || 'default';
    $('entryTitle').value = result.title || '';
    $('entryUsername').value = result.username || '';
    $('entryAliasEmail').value = result.aliasEmail || '';
    $('entryAliasProvider').value = result.aliasProvider || '';
    $('entryPasskeyCredential').value = result.passkey?.credentialId || '';
    $('entryPasskeyRp').value = result.passkey?.rpId || '';
    $('entryPasskeyUsername').value = result.passkey?.username || '';
    $('entryPasskeyNote').value = result.passkey?.note || '';
    $('entryFillSteps').value = formatFillSequence(result.fillSequence);
    $('entryFillPreset').value = '';
    $('entryPassword').value = result.password || '';
    $('entryNotes').value = result.notes || '';
    $('entryTotp').value = result.totpSecret || '';
    state.entryTotpMeta = result.totpSecret
      ? {
          type: result.totpType || 'totp',
          counter: result.totpCounter || 0,
          digits: result.totpDigits || 6,
          period: result.totpPeriod || 30,
          algorithm: result.totpAlgorithm || 'SHA1',
        }
      : null;
    $('entryTotpType').value = state.entryTotpMeta?.type || 'totp';
    $('entryTotpCounter').value = String(state.entryTotpMeta?.counter || 0);
    syncEntryTotpType();
    $('entryTotpHint').textContent = result.totpSecret
      ? '已配置动态码；可粘贴新的 otpauth 链接替换。'
      : '';
    $('entryFolder').value = result.folder || '';
    $('entryTags').value = Array.isArray(result.tags) ? result.tags.join(', ') : '';
    $('entryFavorite').checked = Boolean(result.favorite);
    renderEntryCustomFields(result.customFields || []);
    $('entryExpiresAt').value = result.expiresAt || '';
    $('entryRequireReauth').checked = Boolean(result.requireReauth);
    state.entryAttachments = Array.isArray(result.attachments)
      ? result.attachments.map((item) => ({ ...item }))
      : [];
    renderEntryAttachments();
    $('entryTimeLabel').textContent = `密码记录于 ${formatDateTime(
      result.passwordChangedAt,
    )}；修改密码会更新为当前时间。`;
  } else {
    $('entryHost').value = '';
    $('entryUrls').value = '';
    if ($('entryKind')) $('entryKind').value = 'login';
    if ($('entryMatchDetection')) $('entryMatchDetection').value = 'default';
    $('entryTitle').value = '';
    $('entryUsername').value = '';
    $('entryAliasEmail').value = '';
    $('entryAliasProvider').value = '';
    $('entryPasskeyCredential').value = '';
    $('entryPasskeyRp').value = '';
    $('entryPasskeyUsername').value = '';
    $('entryPasskeyNote').value = '';
    $('entryFillSteps').value = '';
    $('entryFillPreset').value = '';
    $('entryPassword').value = '';
    $('entryNotes').value = '';
    $('entryTotp').value = '';
    $('entryTotpType').value = 'totp';
    $('entryTotpCounter').value = '0';
    syncEntryTotpType();
    $('entryTotpHint').textContent = '';
    $('entryFolder').value = '';
    $('entryTags').value = '';
    $('entryFavorite').checked = false;
    renderEntryCustomFields([]);
    $('entryExpiresAt').value = '';
    $('entryRequireReauth').checked = false;
    state.entryAttachments = [];
    renderEntryAttachments();
  }

  syncEntryKind();
  updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  $('entryDialog').showModal();
  setTimeout(() => {
    ($('entryHost').value ? $('entryUsername') : $('entryHost')).focus();
  }, 40);
}

function syncEntryKind() {
  const kind = $('entryKind')?.value || 'login';
  const match = $('entryMatchDetection');
  if (match) match.disabled = kind !== 'login';
  updateEntryPolicyHint();
}

function openCopySiteDialog(sourceHost, sourcePort) {
  state.copySite = { sourceHost, sourcePort: sourcePort || '' };
  $('copySiteSource').textContent = sourcePort ? `${sourceHost}:${sourcePort}` : sourceHost;
  $('copySiteTarget').value = '';
  setError($('copySiteError'), '');
  $('copySiteDialog').showModal();
  $('copySiteTarget').focus();
}

async function confirmCopySite() {
  const source = state.copySite;
  if (!source) return;
  const target = $('copySiteTarget').value.trim();
  if (!target) {
    setError($('copySiteError'), '请输入新地址，例如 https://new.example.com');
    return;
  }
  const button = $('copySiteConfirm');
  setBusy(button, true, '复制中…');
  const result = await send('SV_COPY_SITE_ENTRIES', {
    sourceHost: source.sourceHost,
    sourcePort: source.sourcePort,
    target,
  });
  setBusy(button, false);
  if (!result.ok) {
    setError($('copySiteError'), result.error || '复制失败');
    return;
  }
  $('copySiteDialog').close();
  toast(
    `已复制 ${result.copied} 个账号到 ${result.targetHost}${
      result.skipped ? `（跳过 ${result.skipped} 个重复）` : ''
    }`,
  );
  await loadAll();
}

function updateEntryPolicyHint() {
  const host = normalizeHost($('entryHost').value);
  const hint = $('entryPolicyHint');
  const kind = $('entryKind')?.value || 'login';
  if (kind !== 'login') {
    hint.textContent = '非登录条目（笔记、密钥、资料等）不会出现在网站填充候选中，网站域名可留空。';
    return;
  }
  if (!host) {
    hint.textContent = '输入完整域名后显示匹配规则';
    return;
  }
  if (isHostIsolated(host, state.settings.isolatedDomains || [])) {
    hint.textContent = `独立子域：账号只匹配 ${host}，不会与同主域的其他子域共享。`;
  } else {
    hint.textContent = `主域共享：${suggestBaseDomain(host)} 下的所有子域共用这个账号。`;
  }
}

/**
 * Decode a QR code from an image file.
 *
 * Chrome's built-in BarcodeDetector is used when available; every other
 * Chromium build falls back to the bundled jsQR decoder so the feature works
 * offline without any network access.
 */
async function decodeQrImage(file) {
  if ('BarcodeDetector' in window) {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const bitmap = await createImageBitmap(file);
      const codes = await detector.detect(bitmap);
      const raw = codes[0]?.rawValue?.trim();
      if (raw) return raw;
    } catch {
      /* fall through to jsQR */
    }
  }
  let jsQR;
  try {
    jsQR = await loadJsQr();
  } catch {
    return '';
  }
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context2d = canvas.getContext('2d', { willReadFrequently: true });
  if (!context2d) return '';
  context2d.drawImage(bitmap, 0, 0);
  const pixels = context2d.getImageData(0, 0, canvas.width, canvas.height);
  const decoded = jsQR(pixels.data, pixels.width, pixels.height, {
    inversionAttempts: 'attemptBoth',
  });
  return decoded?.data?.trim() || '';
}

async function importTotpQr(file) {
  if (!file) return;
  const { parseOtpAuthUri } = await import('../lib/totp.js');
  const hint = $('entryTotpHint');
  try {
    const raw = await decodeQrImage(file);
    if (!raw) throw new Error('图片中没有识别到二维码');
    if (parseOtpAuthUri(raw)) {
      $('entryTotp').value = raw;
      hint.textContent = '已识别 otpauth 链接，保存时会解析密钥和参数。';
    } else if (/^[A-Z2-7\s-]+=*$/i.test(raw)) {
      $('entryTotp').value = raw;
      hint.textContent = '已识别 Base32 密钥。';
    } else {
      throw new Error('二维码不是 TOTP 密钥');
    }
  } catch (error) {
    hint.textContent = error?.message || '二维码识别失败';
  }
}

function syncEntryTotpType() {
  const type = $('entryTotpType').value;
  $('entryTotpCounterRow').hidden = type !== 'hotp';
  $('entryTotpHint').dataset.type = type;
}

async function saveEntry() {
  setError($('entryError'), '');
  const kind = $('entryKind')?.value || 'login';
  const isLogin = kind === 'login';
  const rawHost = $('entryHost').value.trim();
  const parsedHost = parseHttpUrl(rawHost) || (rawHost ? parseHttpUrl(`https://${rawHost}`) : null);
  const host = normalizeHost(parsedHost?.hostname || rawHost);
  if (isLogin && !host) {
    setError($('entryError'), '请输入有效的网站域名，例如 example.com');
    return;
  }
  if (host && !isValidHost(host)) {
    setError($('entryError'), '请输入有效的网站域名，例如 example.com');
    return;
  }
  const port = normalizePort(parsedHost?.port || '');
  const password = $('entryPassword').value;
  const passkey = {
    credentialId: $('entryPasskeyCredential').value.trim(),
    rpId: $('entryPasskeyRp').value.trim(),
    username: $('entryPasskeyUsername').value.trim(),
    note: $('entryPasskeyNote').value.trim(),
  };
  const hasPasskey = Boolean(passkey.credentialId || passkey.rpId || passkey.username || passkey.note);
  const hasOtherContent =
    Boolean($('entryNotes').value.trim()) ||
    collectEntryCustomFields().length > 0 ||
    (state.entryAttachments || []).length > 0;
  if (isLogin && !password && !hasPasskey) {
    setError($('entryError'), '密码不能为空；只有 Passkey 记录时可以留空');
    return;
  }
  if (!isLogin && !password && !hasPasskey && !hasOtherContent) {
    setError($('entryError'), '请至少填写备注、自定义字段、附件或密码之一');
    return;
  }

  let fillSequence;
  try {
    fillSequence = parseFillSequence($('entryFillSteps').value);
  } catch (error) {
    setError($('entryError'), error.message);
    return;
  }

  const button = $('entrySave');
  setBusy(button, true, '保存中…');
  const editing = Boolean(state.editingId);
  const payload = {
    kind,
    matchDetection: isLogin ? $('entryMatchDetection')?.value || 'default' : 'default',
    host,
    port,
    title: $('entryTitle').value.trim(),
    username: $('entryUsername').value.trim(),
    aliasEmail: $('entryAliasEmail').value.trim(),
    aliasProvider: $('entryAliasProvider').value.trim(),
    passkey: hasPasskey ? passkey : null,
    fillSequence,
    password,
    notes: $('entryNotes').value,
    totpSecret: $('entryTotp').value.trim(),
    totpType: state.entryTotpMeta?.type || $('entryTotpType').value,
    totpCounter: state.entryTotpMeta?.counter ?? (Number($('entryTotpCounter').value) || 0),
    totpDigits: state.entryTotpMeta?.digits,
    totpPeriod: state.entryTotpMeta?.period,
    totpAlgorithm: state.entryTotpMeta?.algorithm,
    favorite: $('entryFavorite').checked,
    tags: $('entryTags').value,
    folder: $('entryFolder').value.trim(),
    customFields: collectEntryCustomFields(),
    expiresAt: $('entryExpiresAt').value || '',
    requireReauth: $('entryRequireReauth').checked,
    attachments: state.entryAttachments,
    url: parsedHost?.href || (host ? `https://${host}${port ? `:${port}` : ''}/` : ''),
    urls: $('entryUrls').value,
  };
  const result = state.editingId
    ? await send('SV_UPDATE_ENTRY', { entry: { id: state.editingId, ...payload } })
    : await send('SV_ADD_ENTRY', { entry: payload });
  setBusy(button, false);

  if (!result.ok) {
    setError($('entryError'), result.error || '保存失败');
    return;
  }
  $('entryDialog').close();
  const account = payload.username || '无用户名';
  toast(account, `已${editing ? '更新' : '新增'}账号${payload.host ? ` · ${payload.host}` : ''}`);
  await loadAll();
}

async function saveSettings(patch) {
  const result = await send('SV_SET_SETTINGS', { settings: patch });
  if (!result.ok) {
    handleError(result, '保存设置失败');
    applySettings();
    return false;
  }
  state.settings = {
    ...state.settings,
    ...result.settings,
    isolatedDomains: Array.isArray(result.settings.isolatedDomains)
      ? result.settings.isolatedDomains
      : [],
  };
  applySettings();
  renderVault();
  renderDomains();
  renderExceptions();
  renderAutoFillHosts();
  renderPreview();
  renderTakeover();
  toast('设置已保存');
  return true;
}

function applyTheme() {
  const theme = state.settings?.theme || 'system';
  if (theme === 'system') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
  }
  const material = ['solid', 'glass', 'liquid'].includes(state.settings?.material)
    ? state.settings.material
    : 'solid';
  document.documentElement.dataset.material = material;
  const accent = ['indigo', 'ocean', 'emerald', 'rose', 'amber', 'violet'].includes(state.settings?.accentColor)
    ? state.settings.accentColor
    : 'indigo';
  document.documentElement.dataset.accent = accent;
  const glass = ['soft', 'strong', 'ultra'].includes(state.settings?.glassStrength)
    ? state.settings.glassStrength
    : 'strong';
  document.documentElement.dataset.glass = glass;
  const radius = ['soft', 'round', 'square'].includes(state.settings?.uiRadius)
    ? state.settings.uiRadius
    : 'soft';
  document.documentElement.dataset.radius = radius;
  document.querySelectorAll('#accentPicker .accent-swatch').forEach((swatch) => {
    const active = swatch.dataset.accentValue === accent;
    swatch.classList.toggle('is-active', active);
    swatch.setAttribute('aria-checked', active ? 'true' : 'false');
  });
}

const AUTO_LOCK_NEVER_NOTE =
  '已选择“永不锁定”：不按时间、系统锁屏或系统空闲自动锁定，重启浏览器或电脑后仍保持解锁（解锁密钥保存在本机浏览器配置中，能使用此浏览器配置的人即可访问密码库）；仍可手动锁定。';
const AUTO_LOCK_DEFAULT_NOTE =
  '自动锁定按“最后一次 SubVault 操作”计时；系统锁屏/系统空闲锁定是独立开关，不受这里的分钟数影响。';

function applyAutoLockControls() {
  const minutes = Number(state.settings?.autoLockMinutes ?? 15);
  const never = minutes < 0;
  for (const id of ['lockOnSystemLockToggle', 'lockOnSystemIdleToggle']) {
    const input = $(id);
    if (!input) continue;
    input.disabled = never;
    input.closest('.switch-row')?.classList.toggle('is-disabled', never);
  }
  const note = document.querySelector('.auto-lock-note');
  if (note) {
    const next = tr(never ? AUTO_LOCK_NEVER_NOTE : AUTO_LOCK_DEFAULT_NOTE);
    if (note.textContent !== next) note.textContent = next;
  }
}

function applySettings() {
  const settings = state.settings;
  applyTheme();
  $('autoLockSelect').value = String(settings.autoLockMinutes ?? 15);
  applyAutoLockControls();
  if ($('passwordMaxAgeSelect')) {
    $('passwordMaxAgeSelect').value = String(settings.passwordMaxAgeDays ?? 365);
  }
  if ($('trashRetentionSelect')) {
    $('trashRetentionSelect').value = String(settings.trashRetentionDays ?? 30);
  }
  $('clipboardClearSelect').value = String(settings.clipboardClearSeconds ?? 30);
  $('kdfSelect').value = settings.kdfAlgorithm || 'argon2id';
  if ($('syncTriggerSelect')) {
    const triggers = ['realtime', 'interval', 'scheduled', 'unlock', 'manual'];
    const trigger = triggers.includes(settings.syncTrigger) ? settings.syncTrigger : 'realtime';
    $('syncTriggerSelect').value = trigger;
    $('syncIntervalRow').hidden = trigger !== 'interval';
    $('syncScheduleRow').hidden = trigger !== 'scheduled';
    $('syncIntervalMinutes').value = String(settings.syncIntervalMinutes ?? 15);
    $('syncScheduleTime').value = settings.syncScheduleTime || '09:00';
  }
  $('savePromptPositionSelect').value = settings.savePromptPosition || 'top-right';
  if ($('otpToastSecondsSelect')) {
    $('otpToastSecondsSelect').value = String(settings.otpToastSeconds || 5);
  }
  applyGeneratorOptions(settings.generatorOptions || {});
  renderGenSiteRules();
  $('themeSelect').value = settings.theme || 'system';
  $('materialSelect').value = settings.material || 'solid';
  if ($('glassStrengthSelect')) $('glassStrengthSelect').value = settings.glassStrength || 'strong';
  if ($('uiRadiusSelect')) $('uiRadiusSelect').value = settings.uiRadius || 'soft';
  if ($('uiLanguageSelect')) {
    $('uiLanguageSelect').value = ['auto', 'zh-CN', 'en'].includes(settings.uiLanguage)
      ? settings.uiLanguage
      : 'auto';
  }
  for (const key of [
    'savePrompt',
    'showIcon',
    'autoFill',
    'autoOpenOnFocus',
    'autoFillOnPageLoad',
    'allowSequenceSubmit',
    'privacyShieldOnBlur',
    'takeoverMode',
    'clearNativeAutofill',
    'lockOnSystemLock',
    'lockOnSystemIdle',
  ]) {
    const input = document.querySelector(`[data-setting="${key}"]`);
    if (input) input.checked = Boolean(settings[key]);
  }
  const notify = normalizeNotify(settings.notify);
  document.querySelectorAll('[data-notify]').forEach((input) => {
    input.checked = notify[input.dataset.notify] !== false;
  });
  $('chromeSaveToggle').checked = Boolean(settings.disableChromeSavePrompt);
  const onboarding = $('onboardingCard');
  if (onboarding) onboarding.hidden = Boolean(settings.onboardingDone);
}

function hasClipboardReadPermission() {
  return new Promise((resolve) => {
    try {
      if (!chrome.permissions?.contains) {
        resolve(false);
        return;
      }
      chrome.permissions.contains({ permissions: ['clipboardRead'] }, (granted) => {
        resolve(Boolean(granted) && !chrome.runtime.lastError);
      });
    } catch {
      resolve(false);
    }
  });
}

async function refreshClipboardPermission() {
  const granted = await hasClipboardReadPermission();
  $('enableClipboardReadBtn').hidden = granted;
  $('clipboardReadStatus').textContent = granted
    ? tr('已允许读取剪贴板，自动清除会校验内容后再清空。')
    : tr('未允许读取剪贴板；自动清除会跳过，仍可用“立即清除剪贴板”。');
}

async function requestClipboardReadPermission() {
  try {
    const granted = await new Promise((resolve) => {
      chrome.permissions.request({ permissions: ['clipboardRead'] }, (value) => {
        if (chrome.runtime.lastError) resolve(false);
        else resolve(Boolean(value));
      });
    });
    toast(granted ? '已启用剪贴板自动清除校验' : '未授予剪贴板读取权限', {
      error: !granted,
    });
    await refreshClipboardPermission();
  } catch {
    toast('无法请求剪贴板读取权限', { error: true });
  }
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function renderUsage() {
  const box = $('storageUsage');
  if (!state.usage) {
    box.className = 'status-box';
    box.textContent = '本地存储：无法读取';
    return;
  }
  const { bytes = 0, quota = 10 * 1024 * 1024, entries = 0 } = state.usage;
  const percent = quota > 0 ? bytes / quota : 0;
  box.className = `status-box${percent > 0.85 ? ' warn' : ''}`;
  box.textContent = `${tr('本地存储：{used} / {quota} · {n} 条账号')
    .replace('{used}', formatBytes(bytes))
    .replace('{quota}', formatBytes(quota))
    .replace('{n}', String(entries))}${
    percent > 0.85 ? tr(' · 接近配额，请导出备份并清理') : ''
  }`;
}

function renderTakeover() {  const status = state.takeover;
  const toggle = $('chromeSaveToggle');
  const badge = $('takeoverBadge');
  const box = $('takeoverStatus');
  const restore = $('restoreChromeBtn');

  if (!status) {
    badge.textContent = '检测中';
    box.textContent = '正在读取 Chrome 设置…';
    box.className = 'status-box';
    return;
  }

  if (status.needsPermission) {
    badge.textContent = '按需授权';
    badge.className = 'tag';
    toggle.disabled = false;
    toggle.checked = Boolean(state.settings.disableChromeSavePrompt);
    restore.hidden = true;
    box.className = 'status-box';
    box.textContent = '接管 Chrome 保存提示需要额外的 privacy 权限；打开上方开关时浏览器会请求授权。';
    return;
  }

  if (!status.supported) {
    badge.textContent = '需手动设置';
    badge.className = 'tag danger';
    toggle.disabled = true;
    restore.hidden = true;
    box.className = 'status-box warn';
    box.textContent =
      '当前浏览器不支持 chrome.privacy 密码设置接口。请在 Chrome 设置 → 密码管理器中手动关闭“提示保存密码”。SubVault 的页面接管仍会生效。';
    return;
  }

  badge.textContent = 'API 可用';
  badge.className = 'tag';
  const controllable = ['', 'controllable_by_this_extension', 'controlled_by_this_extension'].includes(
    status.levelOfControl || '',
  );
  toggle.disabled = !controllable;
  toggle.checked = Boolean(state.settings.disableChromeSavePrompt);

  if (!controllable) {
    box.className = 'status-box warn';
    box.textContent = `Chrome 的“保存密码”设置当前由策略或其他扩展控制，无法从 SubVault 修改（${status.levelOfControl}）。`;
    restore.hidden = !status.changedByUs;
    return;
  }

  if (status.chromeValue) {
    box.className = 'status-box';
    box.textContent = `Chrome 当前会提示保存密码${
      status.changedByUs ? '（SubVault 已请求关闭，但当前仍为开启）' : ''
    }。`;
  } else {
    box.className = 'status-box ok';
    box.textContent = status.changedByUs
      ? 'Chrome 的“保存密码”提示已由 SubVault 关闭。'
      : 'Chrome 的“保存密码”提示当前已关闭（不是由 SubVault 修改）。';
  }
  restore.hidden = !status.changedByUs;
}

function renderDomains() {
  const list = Array.isArray(state.settings.isolatedDomains)
    ? state.settings.isolatedDomains
    : [];
  $('domainCount').textContent = `${list.length} 个`;
  $('domainEmpty').hidden = list.length > 0;
  const container = $('domainList');
  container.replaceChildren();

  for (const domain of list) {
    const row = div('domain-row');
    const copy = div('');
    copy.append(div('domain-name', domain));
    copy.append(div('domain-desc', '该主域下所有子域各自独立保存与匹配'));
    const remove = miniButton('移除', 'danger');
    remove.addEventListener('click', () => void removeDomain(domain));
    row.append(copy, remove);
    container.appendChild(row);
  }
}

function renderPreview() {
  const target = $('previewResult');
  const raw = $('previewHost').value;
  if (!raw.trim()) {
    target.textContent = '输入域名后显示结果';
    return;
  }
  const parsed = parseHttpUrl(raw) || parseHttpUrl(`https://${raw}`);
  const host = normalizeHost(parsed?.hostname || raw);
  if (!host || !isValidHost(host)) {
    target.textContent = '域名格式无效';
    return;
  }
  const port = normalizePort(parsed?.port || '');
  const list = state.settings.isolatedDomains || [];
  const isolated = isHostIsolated(host, list);
  const key = siteKeyFor(host, list, {
    port,
    portIsolation: Boolean(state.settings.portIsolation),
  });
  target.replaceChildren();
  const line1 = div('');
  line1.append(document.createTextNode('存储桶：'));
  const mono = span('mono', key);
  line1.appendChild(mono);
  const line2 = div(
    '',
    isolated
      ? '独立子域：该域名及子域各自使用完整主机名匹配。'
      : `主域共享：与 ${suggestBaseDomain(host)} 下所有子域共用账号。`,
  );
  if (port) {
    line2.append(
      document.createTextNode(
        state.settings.portIsolation
          ? ` 端口 ${port} 参与 localhost/IP 匹配。`
          : ' 普通域名匹配忽略端口。',
      ),
    );
  }
  target.append(line1, line2);
}

async function addDomain(event) {
  event.preventDefault();
  setError($('domainError'), '');
  const host = normalizeHost($('domainInput').value);
  if (!host || !isValidHost(host)) {
    setError($('domainError'), '请输入有效的主域名，例如 example.com');
    return;
  }
  const list = Array.isArray(state.settings.isolatedDomains)
    ? [...state.settings.isolatedDomains]
    : [];
  if (list.includes(host)) {
    setError($('domainError'), '这个域名已经在独立列表中');
    return;
  }
  const covering = list.find((domain) => host === domain || host.endsWith(`.${domain}`));
  if (covering) {
    setError($('domainError'), `该域名已被 ${covering} 覆盖，无需重复添加`);
    return;
  }
  const next = list.filter((domain) => !(domain === host || domain.endsWith(`.${host}`)));
  next.push(host);
  const ok = await saveSettings({ isolatedDomains: next });
  if (ok) {
    $('domainInput').value = '';
    toast(`${host} 已设为独立主域`);
  }
}

async function removeDomain(domain) {
  const list = (state.settings.isolatedDomains || []).filter((item) => item !== domain);
  const ok = await saveSettings({ isolatedDomains: list });
  if (ok) toast(`${domain} 已恢复为主域共享`);
}

function renderAutoFillHosts() {
  const count = $('autoFillHostsCount');
  if (!count) return;
  const list = Array.isArray(state.settings.autoFillPageLoadHosts)
    ? state.settings.autoFillPageLoadHosts
    : [];
  count.textContent = `${list.length} 个`;
  $('autoFillHostsEmpty').hidden = list.length > 0;
  const container = $('autoFillHostsList');
  container.replaceChildren();
  for (const domain of list) {
    const row = div('domain-row');
    const copy = div('');
    copy.append(div('domain-name', domain));
    copy.append(div('domain-desc', '仅该域名及其子域在页面加载时自动填充'));
    const remove = miniButton('移除', 'danger');
    remove.addEventListener('click', () => void removeAutoFillHost(domain));
    row.append(copy, remove);
    container.appendChild(row);
  }
}

async function addAutoFillHost(event) {
  event.preventDefault();
  setError($('autoFillHostsError'), '');
  const host = normalizeHost($('autoFillHostsInput').value);
  if (!host || !isValidHost(host)) {
    setError($('autoFillHostsError'), '请输入有效域名，例如 example.com');
    return;
  }
  const list = Array.isArray(state.settings.autoFillPageLoadHosts)
    ? [...state.settings.autoFillPageLoadHosts]
    : [];
  if (list.includes(host)) {
    setError($('autoFillHostsError'), '这个域名已经在白名单中');
    return;
  }
  const ok = await saveSettings({ autoFillPageLoadHosts: [...list, host] });
  if (ok) {
    $('autoFillHostsInput').value = '';
    toast(`${host} 已加入页面加载自动填充白名单`);
  }
}

async function removeAutoFillHost(domain) {
  const list = (state.settings.autoFillPageLoadHosts || []).filter((item) => item !== domain);
  const ok = await saveSettings({ autoFillPageLoadHosts: list });
  if (ok) toast(`${domain} 已从白名单移除`);
}

function renderExceptions() {
  const exceptions = state.settings.siteExceptions || {};
  const hosts = Object.keys(exceptions).sort();
  $('exceptionEmpty').hidden = hosts.length > 0;
  const container = $('exceptionList');
  container.replaceChildren();
  for (const host of hosts) {
    const policy = exceptions[host] || {};
    const labels = [];
    if (policy.disableTakeover) labels.push('不接管');
    if (policy.disableSavePrompt) labels.push('不提示保存');
    if (policy.hideIcon) labels.push('隐藏按钮');
    const row = div('domain-row');
    const copy = div('');
    copy.append(div('domain-name', host));
    copy.append(div('domain-desc', labels.join(' · ') || '默认'));
    const remove = miniButton('移除', 'danger');
    remove.addEventListener('click', () => void removeException(host));
    row.append(copy, remove);
    container.appendChild(row);
  }
}

async function addException(event) {
  event.preventDefault();
  setError($('exceptionError'), '');
  const host = normalizeHost($('exceptionHost').value);
  if (!host || !isValidHost(host)) {
    setError($('exceptionError'), '请输入有效的完整主机名，例如 mail.example.com');
    return;
  }
  const policy = {};
  if ($('exceptionTakeover').checked) policy.disableTakeover = true;
  if ($('exceptionSave').checked) policy.disableSavePrompt = true;
  if ($('exceptionHide').checked) policy.hideIcon = true;
  if (Object.keys(policy).length === 0) {
    setError($('exceptionError'), '请至少选择一项例外行为');
    return;
  }
  const next = { ...(state.settings.siteExceptions || {}), [host]: policy };
  const ok = await saveSettings({ siteExceptions: next });
  if (ok) {
    $('exceptionHost').value = '';
    $('exceptionTakeover').checked = false;
    $('exceptionSave').checked = false;
    $('exceptionHide').checked = false;
    toast(`${host} 的站点例外已保存`);
  }
}

async function removeException(host) {
  const next = { ...(state.settings.siteExceptions || {}) };
  delete next[host];
  const ok = await saveSettings({ siteExceptions: next });
  if (ok) toast(`${host} 的站点例外已移除`);
}

let kdbxArgonReady = false;

async function kdbxEngine() {
  const kdbx = await loadKdbxWeb();
  if (!kdbxArgonReady) {
    const haswasm = globalThis.hashwasm;
    if (haswasm?.argon2id) {
      kdbx.CryptoEngine.setArgon2Impl((password, salt, memory, iterations, length, parallelism, type) => {
        const fn =
          type === 0 ? haswasm.argon2d
          : type === 1 ? haswasm.argon2i
          : haswasm.argon2id;
        return fn({
          password: new Uint8Array(password),
          salt: new Uint8Array(salt),
          parallelism: Math.max(1, parallelism || 1),
          iterations: Math.max(1, iterations || 1),
          memorySize: Math.max(8, memory || 8),
          hashLength: length || 32,
          outputType: 'binary',
        }).then((result) => result.buffer);
      });
    }
    kdbxArgonReady = true;
  }
  return kdbx;
}

async function importKdbxFile() {
  const { collectKdbxRows } = await import('../lib/kdbx-map.js');
  setError($('kdbxError'), '');
  const file = $('kdbxFile').files?.[0];
  const password = $('kdbxPassword').value;
  const keyFile = $('kdbxKeyFile')?.files?.[0] || null;
  if (!file) {
    setError($('kdbxError'), '请选择 .kdbx 文件');
    return;
  }
  if (!password) {
    setError($('kdbxError'), '请输入该 KDBX 的密码');
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    setError($('kdbxError'), '文件超过 25 MB，无法导入');
    return;
  }
  const button = $('kdbxImportBtn');
  setBusy(button, true, '正在解析 KDBX…');
  try {
    const kdbx = await kdbxEngine();
    const credentials = new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
    if (keyFile) {
      if (keyFile.size > 1024 * 1024) throw new Error('KDBX 密钥文件超过 1 MB');
      await credentials.setKeyFile(await keyFile.arrayBuffer());
    }
    const db = await kdbx.Kdbx.load(await file.arrayBuffer(), credentials);
    const rows = collectKdbxRows(db.groups?.[0]);
    if (rows.length === 0) throw new Error('KDBX 中没有带网址和密码的登录条目');
    const preview = await send('SV_PREVIEW_IMPORT_ROWS', {
      entries: rows,
      total: rows.length,
      format: 'KDBX',
      warnings: [],
    });
    if (!preview.ok) throw new Error(preview.error || '导入预演失败');
    state.pendingImport = {
      kind: 'rows',
      entries: rows,
      skipped: 0,
      total: rows.length,
      format: 'KDBX',
      warnings: [],
      fileName: file.name,
    };
    showImportPreview(preview, file.name);
    $('kdbxPassword').value = '';
    $('kdbxFile').value = '';
    if ($('kdbxKeyFile')) $('kdbxKeyFile').value = '';
  } catch (error) {
    const message = String(error?.message || '');
    setError(
      $('kdbxError'),
      /InvalidKey|Invalid key/i.test(message) ? 'KDBX 密码错误或文件已损坏' : message || 'KDBX 解析失败',
    );
  } finally {
    setBusy(button, false);
  }
}

async function exportKdbx() {
  setError($('kdbxError'), '');
  const password = $('kdbxExportPassword').value;
  if (password.length < 10) {
    setError($('kdbxError'), '导出密码至少需要 10 位');
    return;
  }
  const button = $('kdbxExportBtn');
  setBusy(button, true, '正在生成 KDBX…');
  try {
    const kdbx = await kdbxEngine();
    const credentials = new kdbx.Credentials(kdbx.ProtectedValue.fromString(password));
    const db = kdbx.Kdbx.create(credentials, 'SubVault');
    const root = db.getDefaultGroup();
    const groupCache = new Map([['', root]]);
    const groupFor = (folder) => {
      const path = String(folder || '')
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean);
      let parent = root;
      let key = '';
      for (const name of path) {
        key = key ? `${key}/${name}` : name;
        if (!groupCache.has(key)) groupCache.set(key, db.createGroup(parent, name));
        parent = groupCache.get(key);
      }
      return parent;
    };
    const secrets = await send('SV_GET_ALL_SECRETS');
    if (!secrets.ok) throw new Error(secrets.error || '读取账号失败');
    for (const entry of secrets.entries) {
      const item = db.createEntry(groupFor(entry.folder));
      item.fields.set('Title', entry.title || entry.host);
      item.fields.set('UserName', entry.username || '');
      if (entry.aliasEmail) item.fields.set('alias_email', entry.aliasEmail);
      if (entry.aliasProvider) item.fields.set('alias_provider', entry.aliasProvider);
      if (entry.passkey?.credentialId) item.fields.set('passkey_credential_id', entry.passkey.credentialId);
      if (entry.passkey?.rpId) item.fields.set('passkey_rp_id', entry.passkey.rpId);
      if (entry.passkey?.username) item.fields.set('passkey_username', entry.passkey.username);
      if (entry.passkey?.note) item.fields.set('passkey_note', entry.passkey.note);
      item.fields.set('Password', kdbx.ProtectedValue.fromString(entry.password || ''));
      item.fields.set('URL', entry.url || (entry.host ? `https://${entry.host}` : ''));
      item.fields.set('Notes', entry.notes || '');
      if (Array.isArray(entry.tags) && entry.tags.length) item.tags = [...entry.tags];
      if (entry.totpSecret) {
        item.fields.set(
          'otp',
          /^otpauth:\/\//i.test(entry.totpSecret)
            ? entry.totpSecret
            : `otpauth://totp/${encodeURIComponent(entry.title || entry.host || 'SubVault')}?secret=${encodeURIComponent(
                entry.totpSecret,
              )}&digits=${Number(entry.totpDigits) === 8 ? 8 : 6}&period=${
                Number(entry.totpPeriod) || 30
              }&algorithm=${encodeURIComponent(entry.totpAlgorithm || 'SHA1')}`,
        );
      }
      if (Array.isArray(entry.customFields) && entry.customFields.length) {
        item.fields.set('sv_custom_fields', JSON.stringify(entry.customFields));
      }
      if (Array.isArray(entry.attachments) && entry.attachments.length) {
        const meta = {};
        for (const attachment of entry.attachments) {
          try {
            const bytes = base64ToBytes(attachment.data || '');
            if (!bytes.length) continue;
            const binary = await db.createBinary(bytes);
            const name = attachment.name || 'file';
            item.binaries.set(name, binary);
            meta[name] = attachment.mime || 'application/octet-stream';
          } catch {
            /* skip an attachment that cannot be decoded */
          }
        }
        if (Object.keys(meta).length) {
          item.fields.set('sv_attachment_meta', JSON.stringify(meta));
        }
      }
    }
    const buffer = await db.save();
    const blob = new Blob([buffer], { type: 'application/octet-stream' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `subvault-${new Date().toISOString().slice(0, 10)}.kdbx`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    $('kdbxExportPassword').value = '';
    toast(`已导出 ${secrets.entries.length} 个账号到 KDBX`);
  } catch (error) {
    setError($('kdbxError'), error?.message || 'KDBX 导出失败');
  } finally {
    setBusy(button, false);
  }
}

async function importCsvFile(file) {
  const { parseImportFile } = await import('../lib/importers.js');
  $('importResult').hidden = true;
  $('importPreview').hidden = true;
  setError($('importResult'), '');
  state.pendingImport = null;
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    showImportError('文件超过 25 MB，无法导入');
    return;
  }
  const zone = $('dropZone');
  zone.classList.add('busy');
  try {
    const lowerName = file.name.toLowerCase();
    if (!/\.(csv|json|1pux)$/i.test(lowerName)) {
      throw new Error('请选择 CSV、Bitwarden JSON 或 1PUX 文件');
    }
    if (!lowerName.endsWith('.csv')) {
      const parsed = await parseImportFile(file);
      const preview = await send('SV_PREVIEW_IMPORT_ROWS', {
        entries: parsed.entries,
        skipped: parsed.skipped,
        total: parsed.total,
        format: parsed.format,
        warnings: parsed.warnings,
      });
      if (!preview.ok) {
        showImportError(preview.error || '导入预演失败');
        return;
      }
      state.pendingImport = {
        kind: 'rows',
        entries: parsed.entries,
        skipped: parsed.skipped,
        total: parsed.total,
        format: parsed.format,
        warnings: parsed.warnings,
        fileName: file.name,
      };
      showImportPreview(preview, file.name);
      return;
    }
    const text = await file.text();
    const preview = await send('SV_PREVIEW_CSV', {
      text,
      fileLastModified: file.lastModified,
      fileName: file.name,
    });
    if (!preview.ok) {
      showImportError(preview.error || '导入预演失败');
      return;
    }
    state.pendingImport = {
      kind: 'csv',
      text,
      fileLastModified: file.lastModified,
      fileName: file.name,
    };
    showImportPreview(preview, file.name);
  } catch (error) {
    showImportError(error?.message || '读取文件失败');
  } finally {
    zone.classList.remove('busy');
    $('csvFile').value = '';
  }
}

function updatePreviewSelectionUi() {
  const rows = state.pendingImport?.previewRows || [];
  const selection = state.pendingImport?.selection;
  if (!Array.isArray(rows) || !(selection instanceof Set)) return;
  const count = $('importPreview').querySelector('.preview-rows-count');
  if (count) count.textContent = `已选择 ${selection.size} / ${rows.length} 条`;
  const all = $('importPreview').querySelector('.preview-select-all');
  if (all) {
    all.checked = rows.length > 0 && selection.size === rows.length;
    all.indeterminate = selection.size > 0 && selection.size < rows.length;
  }
  const confirm = $('importPreview').querySelector('[data-preview-confirm]');
  if (confirm) confirm.disabled = selection.size === 0;
}

function buildPreviewRows(rows) {
  const section = div('preview-rows');
  const head = div('preview-rows-head');
  const toggle = document.createElement('label');
  const all = document.createElement('input');
  all.type = 'checkbox';
  all.className = 'preview-select-all';
  all.checked = state.pendingImport.selection.size === rows.length;
  all.addEventListener('change', () => {
    state.pendingImport.selection = new Set(
      all.checked ? rows.map((row) => row.index) : [],
    );
    for (const checkbox of section.querySelectorAll('.preview-row-check')) {
      checkbox.checked = all.checked;
    }
    updatePreviewSelectionUi();
  });
  toggle.append(all, document.createTextNode('全选（已存在的默认不勾选）'));
  const count = document.createElement('span');
  count.className = 'preview-rows-count';
  count.textContent = `已选择 ${state.pendingImport.selection.size} / ${rows.length} 条`;
  head.append(toggle, count);
  section.appendChild(head);

  const list = div('preview-row-list');
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const item = document.createElement('label');
    item.className = `preview-row${row.duplicate ? ' is-duplicate' : ''}`;
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'preview-row-check';
    checkbox.checked = state.pendingImport.selection.has(row.index);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.pendingImport.selection.add(row.index);
      else state.pendingImport.selection.delete(row.index);
      updatePreviewSelectionUi();
    });
    const title = document.createElement('span');
    title.className = 'preview-row-title';
    title.textContent = row.title || row.host;
    const meta = document.createElement('span');
    meta.className = 'preview-row-meta';
    meta.textContent = `${row.host}${row.username ? ` · ${row.username}` : ''}`;
    const badge = document.createElement('span');
    badge.className = 'preview-row-badge';
    badge.textContent = row.duplicate ? '已存在' : '新增';
    item.append(checkbox, title, meta, badge);
    fragment.appendChild(item);
  }
  list.appendChild(fragment);
  section.appendChild(list);
  return section;
}

function showImportPreview(result, fileName) {
  const box = $('importPreview');
  box.className = 'result preview';
  box.replaceChildren();
  box.append(div('result-title', `导入预演 · ${result.format || 'CSV'}`));
  box.append(
    div(
      '',
      `${fileName || '文件'}：将新增 ${result.imported || 0} 条，更新 ${
        result.updated || 0
      } 条，合并 ${result.merged || 0} 条，跳过 ${result.skipped || 0} 条。`,
    ),
  );
  box.append(
    div(
      '',
      result.hasTimestamps
        ? `时间依据：${result.format || '导入文件'} 中的密码更改时间。`
        : '时间依据：文件没有时间信息，使用当前时间或文件修改时间。',
    ),
  );

  if (Array.isArray(result.rows) && result.rows.length > 0) {
    state.pendingImport.previewRows = result.rows;
    state.pendingImport.selection = new Set(
      result.rows.filter((row) => !row.duplicate).map((row) => row.index),
    );
    box.append(buildPreviewRows(result.rows));
  }

  if (result.conflictCount > 0) {
    box.append(
      div(
        '',
        `发现 ${result.conflictCount} 组同站点同账号的密码差异（显示前 ${
          result.conflicts?.length || 0
        } 组）：`,
      ),
    );
    const list = document.createElement('ul');
    list.className = 'conflict-list';
    for (const conflict of result.conflicts || []) {
      const item = document.createElement('li');
      item.className = `conflict-item ${conflict.result}`;
      const head = document.createElement('strong');
      head.textContent = `${conflict.host} · ${conflict.username || '无用户名'}`;
      item.appendChild(head);
      item.appendChild(
        document.createTextNode(
          ` — 导入 ${formatDateTime(conflict.incomingTime)}，现有 ${formatDateTime(
            conflict.existingTime,
          )}；${conflict.result === 'update' ? '将用导入密码更新' : '保留现有密码'}`,
        ),
      );
      list.appendChild(item);
    }
    box.appendChild(list);
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    const list = document.createElement('ul');
    for (const warning of result.warnings.slice(0, 8)) {
      const item = document.createElement('li');
      item.textContent = warning;
      list.appendChild(item);
    }
    box.appendChild(list);
  }

  const actions = div('preview-actions');
  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'btn primary';
  confirm.dataset.previewConfirm = '1';
  confirm.textContent = '确认导入（先自动保存快照）';
  confirm.addEventListener('click', () => void confirmCsvImport(confirm));
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn';
  cancel.textContent = '取消';
  cancel.addEventListener('click', () => {
    state.pendingImport = null;
    box.hidden = true;
  });
  actions.append(confirm, cancel);
  box.appendChild(actions);
  box.hidden = false;
  updatePreviewSelectionUi();
}

async function confirmCsvImport(button) {
  if (!state.pendingImport) return;
  setBusy(button, true, '正在创建快照…');
  try {
    const snapshot = await send('SV_EXPORT_BACKUP');
    if (!snapshot.ok) {
      toast(snapshot.error || '导入前快照失败，已取消导入', { error: true });
      return;
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    downloadBytes(
      `subvault-pre-import-${stamp}.${CONTAINER_EXTENSION}`,
      base64ToBytes(snapshot.backupBase64),
    );

    button.textContent = '正在导入…';
    let entries = state.pendingImport.entries;
    let skipped = state.pendingImport.skipped;
    let selectedIndexes = null;
    if (
      state.pendingImport.selection instanceof Set &&
      Array.isArray(state.pendingImport.previewRows)
    ) {
      const selection = state.pendingImport.selection;
      if (Array.isArray(entries)) {
        const allRows = entries;
        entries = allRows.filter((_, index) => selection.has(index));
        skipped += allRows.length - entries.length;
      } else {
        // CSV imports keep the raw text; the row indexes come from the preview.
        selectedIndexes = [...selection].sort((a, b) => a - b);
      }
      const chosen = selectedIndexes ? selectedIndexes.length : entries.length;
      if (chosen === 0) {
        toast('请至少勾选一条要导入的记录', { error: true });
        button.textContent = '确认导入（先自动保存快照）';
        return;
      }
    }
    const result =
      state.pendingImport.kind === 'rows'
        ? await send('SV_IMPORT_ROWS', {
            entries,
            skipped,
            total: entries.length,
            format: state.pendingImport.format,
            warnings: state.pendingImport.warnings,
          })
        : await send('SV_IMPORT_CSV', {
            text: state.pendingImport.text,
            fileLastModified: state.pendingImport.fileLastModified,
            fileName: state.pendingImport.fileName,
            selectedIndexes,
          });
    if (!result.ok) {
      showImportError(result.error || '导入失败');
      return;
    }
    $('importPreview').hidden = true;
    const fileName = state.pendingImport.fileName;
    state.pendingImport = null;
    showImportResult(result, fileName);
    await loadAll();
  } finally {
    setBusy(button, false);
  }
}

function showImportError(message) {
  const box = $('importResult');
  $('importPreview').hidden = true;
  box.className = 'result error';
  box.replaceChildren(div('result-title', '导入失败'), div('', message));
  box.hidden = false;
}

function showImportResult(result, fileName) {
  $('importPreview').hidden = true;
  const box = $('importResult');
  box.className = 'result';
  box.hidden = false;
  box.replaceChildren();
  box.append(div('result-title', `导入完成 · ${result.format || 'CSV'}`));
  box.append(
    div(
      '',
      `${fileName || '文件'}：新增 ${result.imported || 0} 条，更新 ${
        result.updated || 0
      } 条，合并 ${result.merged || 0} 条，跳过 ${result.skipped || 0} 条。`,
    ),
  );
  box.append(
    div(
      '',
      result.hasTimestamps
        ? '时间依据：CSV 中的密码更改时间列。'
        : '时间依据：文件没有时间列，使用文件修改时间。',
    ),
  );
  box.append(
    div(
      '',
      (state.settings.isolatedDomains || []).length > 0
        ? '合并规则：默认主域按最新时间合并；独立主域下的每个子域分别合并。'
        : '合并规则：同一主域、同一账号按最新时间合并为一条记录。',
    ),
  );
  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    const list = document.createElement('ul');
    for (const warning of result.warnings.slice(0, 8)) {
      const item = document.createElement('li');
      item.textContent = warning;
      list.appendChild(item);
    }
    box.appendChild(list);
  }
}

async function exportCsv() {
  if (
    !window.confirm(
      'CSV 是明文密码文件，任何拿到文件的人都能读取全部密码。确定导出吗？',
    )
  ) {
    return;
  }
  const password = window.prompt('请输入主密码以导出明文 CSV：');
  if (!password) return;
  const result = await send('SV_EXPORT_CSV', { password });
  if (!result.ok) {
    handleError(result, '导出失败');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 10);
  downloadText(`subvault-passwords-${stamp}.csv`, result.csv, 'text/csv;charset=utf-8');
  toast('明文 CSV 已导出，请妥善保管');
}

async function refreshBackupHealth() {
  const box = $('backupHealth');
  let meta = null;
  try {
    meta = (await chrome.storage.local.get('backupMeta')).backupMeta || null;
  } catch {
    meta = null;
  }
  if (!meta?.at) {
    box.className = 'status-box warn';
    box.textContent = '最近备份：尚未记录。建议立即导出一次加密备份。';
    return;
  }
  const days = Math.floor((Date.now() - Number(meta.at)) / 86_400_000);
  box.className = days > 30 ? 'status-box warn' : 'status-box';
  box.textContent = `${tr('最近备份：')}${formatDateTime(meta.at)}${tr('（{n} 天前）').replace(
    '{n}',
    String(days),
  )}${meta.checksum ? ` · SHA-256 ${meta.checksum.slice(0, 12)}…` : ''}${
    days > 30 ? tr('。建议重新备份。') : ''
  }`;
}

async function verifyBackupStructure() {
  if (!state.backupBase64) {
    toast('请先选择备份文件', { error: true });
    return;
  }
  try {
    const parsed = await unpackContainer(base64ToBytes(state.backupBase64));
    if (!parsed || typeof parsed !== 'object' || !parsed.box) {
      throw new Error('不是 SubVault 加密备份');
    }
    toast(
      '备份结构有效',
      parsed.keyFile
        ? `该备份绑定了密钥文件 ${keyFileLabel(parsed.keyFileFingerprint)}，恢复时必须一并选择。`
        : '加密数据存在，恢复时仍需校验密码。',
    );
  } catch (error) {
    toast('备份校验失败', error?.message || '文件格式无效', { error: true });
  }
}

function recoveryKitLines() {
  return [
    'SubVault Recovery Kit',
    '',
    `生成时间：${formatDateTime(Date.now())}`,
    `扩展版本：${chrome.runtime.getManifest().version}`,
    `账号数量：${state.entries.length}`,
    '',
    '重要说明：',
    '1. SubVault 没有云端账号，也没有服务器端恢复通道。',
    '2. 加密备份必须配合备份创建时的主密码或独立备份密码使用。',
    '3. 主密码、独立备份密码和恢复文件应分开保存在安全位置。',
    '4. 不要通过聊天软件、邮件或普通网盘明文传输主密码。',
    '',
    '恢复步骤：',
    '1. 安装同版本或更新版本的 SubVault。',
    '2. 打开设置 → 导入与导出。',
    '3. 选择加密备份文件（.svbak）并输入对应密码。',
    '4. 先在空密码库或合并模式中验证账号，再执行覆盖恢复。',
    '',
    '如需重新导出，请在设置页点击“导出加密备份”。',
  ];
}

function openRecoveryKitDialog() {
  const pre = $('recoveryKitText');
  if (pre) pre.textContent = recoveryKitLines().join('\n');
  $('recoveryKitDialog')?.showModal();
}

async function downloadRecoveryKit() {
  const stamp = new Date().toISOString().slice(0, 10);
  const record = {
    app: 'SubVault',
    format: 'subvault-recovery-kit',
    version: 1,
    generatedAt: Date.now(),
    lines: recoveryKitLines(),
  };
  downloadBytes(
    `subvault-recovery-kit-${stamp}.${CONTAINER_EXTENSION}`,
    await packContainer(record),
  );
  toast('恢复说明已下载', '私有格式，需在 SubVault 设置页查看。');
}

async function exportBackup() {
  const backupPassword = $('exportBackupPassword').value;
  const withKeyFile = Boolean($('exportBackupKeyFile')?.checked);
  if (backupPassword && backupPassword.length < 10) {
    toast('独立备份密码至少需要 10 个字符', { error: true });
    return;
  }
  if (withKeyFile && !backupPassword) {
    toast('启用密钥文件时必须填写独立备份密码', { error: true });
    return;
  }
  const expiryDays = Number($('exportBackupExpiry').value) || 0;
  if (expiryDays && !backupPassword) {
    toast('设置备份有效期时必须填写独立备份密码', { error: true });
    return;
  }
  if (
    !backupPassword &&
    !window.confirm(
      '未填写独立备份密码，将导出由主密码保护的原始密码库密文。继续导出吗？',
    )
  ) {
    return;
  }
  const backupExpiresAt = expiryDays ? Date.now() + expiryDays * 86400000 : 0;
  const keyFile = withKeyFile ? createKeyFile() : null;
  const result = await send('SV_EXPORT_BACKUP', {
    backupPassword,
    backupExpiresAt,
    keyFileBase64: keyFile ? keyFile.base64 : '',
  });
  if (!result.ok) {
    handleError(result, '导出备份失败');
    return;
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  const bytes = base64ToBytes(result.backupBase64);
  const fileName = `subvault-backup-${stamp}.${CONTAINER_EXTENSION}`;
  const checksum = await sha256Hex(bytes);
  downloadBytes(fileName, bytes);
  downloadText(`subvault-backup-${stamp}.sha256`, `${checksum}  ${fileName}\n`);
  let keyFileLabelText = '';
  if (keyFile) {
    const keyName = `subvault-backup-${stamp}.${KEY_FILE_EXTENSION}`;
    downloadBytes(keyName, keyFile.bytes);
    keyFileLabelText = keyFileLabel((await sha256Hex(keyFile.base64)).slice(0, 16));
  }
  await chrome.storage.local.set({
    backupMeta: { at: Date.now(), checksum, independent: Boolean(result.independent) },
  });
  await refreshBackupHealth();
  $('exportBackupPassword').value = '';
  $('exportBackupExpiry').value = '0';
  if ($('exportBackupKeyFile')) $('exportBackupKeyFile').checked = false;
  toast(
    keyFile
      ? `已导出备份和密钥文件 ${keyFileLabelText}`
      : result.independent
        ? '已导出独立密码加密的备份，请单独保管该密码'
        : '已导出主密码加密的备份',
    keyFile
      ? '请把 .svkey 与 .svbak 分开存放；恢复时两者都必须提供。'
      : `SHA-256 ${checksum.slice(0, 12)}…`,
  );
}

async function importBackup() {
  if (!state.backupBase64) {
    toast('请先选择备份文件', { error: true });
    return;
  }
  const password = $('backupPassword').value;
  if (!password) {
    toast('请输入该备份文件的密码', { error: true });
    return;
  }
  let keyFileBase64 = '';
  if (!$('backupKeyFileRow')?.hidden) {
    const keyFile = $('backupKeyFile')?.files?.[0];
    if (!keyFile) {
      toast('该备份需要配套的密钥文件', { error: true });
      return;
    }
    try {
      keyFileBase64 = (await describeKeyFile(await readFileBase64(keyFile))).base64;
    } catch (error) {
      toast(error?.message || '密钥文件无法读取', { error: true });
      return;
    }
  }
  const mode = $('backupRestoreMode').value;
  const restoreSettings = $('backupRestoreSettings').checked;
  if (mode === 'replace') {
    if (
      !window.confirm(
        '覆盖恢复会删除当前密码库中的全部账号，并用备份内容替换。当前数据会先自动导出为快照，确定继续吗？',
      )
    ) {
      return;
    }
    const snapshot = await send('SV_EXPORT_BACKUP');
    if (!snapshot.ok) {
      toast(snapshot.error || '覆盖前快照失败，已取消恢复', { error: true });
      return;
    }
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    downloadBytes(
      `subvault-pre-restore-${stamp}.${CONTAINER_EXTENSION}`,
      base64ToBytes(snapshot.backupBase64),
    );
  }

  const button = $('importBackupBtn');
  setBusy(button, true, '恢复中…');
  const result = await send('SV_IMPORT_BACKUP', {
    base64: state.backupBase64,
    password,
    keyFileBase64,
    mode,
    restoreSettings,
  });
  setBusy(button, false);
  if (!result.ok) {
    handleError(result, '恢复备份失败');
    return;
  }
  $('backupPassword').value = '';
  if ($('backupKeyFile')) $('backupKeyFile').value = '';
  if ($('backupKeyFileRow')) $('backupKeyFileRow').hidden = true;
  if (result.conflict) {
    toast('已覆盖恢复，但同步宿主上还有另一份；请到同步页选择保留哪个版本', { error: true });
  } else {
    toast(
      result.replaced
        ? `已覆盖恢复 ${result.total || 0} 条账号${result.settingsRestored ? '，设置已恢复' : ''}`
        : `备份已合并：新增 ${result.imported || 0} 条，更新 ${result.updated || 0} 条${
            result.settingsRestored ? '，设置已恢复' : ''
          }`,
    );
  }
  await loadAll();
}

async function changeMasterPassword() {
  setError($('changePasswordError'), '');
  const current = $('currentPassword').value;
  const next = $('newPassword').value;
  const confirm = $('confirmPassword').value;
  if (!current) {
    setError($('changePasswordError'), '请输入当前主密码');
    return;
  }
  if (next.length < 10) {
    setError($('changePasswordError'), '新主密码至少需要 10 个字符');
    return;
  }
  if (next !== confirm) {
    setError($('changePasswordError'), '两次输入的新主密码不一致');
    return;
  }
  const strength = await evaluateMasterPassword(next);
  if (strength.blocked) {
    setError($('changePasswordError'), strength.message || '新主密码强度不足');
    return;
  }
  if (strength.needsConfirm && !$('newPasswordAck').checked) {
    setError($('changePasswordError'), strength.message || '该主密码强度一般，请勾选确认后继续');
    return;
  }
  const button = $('changePasswordBtn');
  setBusy(button, true, '正在重新加密…');
  const result = await send('SV_CHANGE_MASTER', {
    currentPassword: current,
    newPassword: next,
    weakAck: Boolean(strength.needsConfirm),
  });
  setBusy(button, false);
  if (!result.ok) {
    setError($('changePasswordError'), result.error || '修改失败');
    return;
  }
  $('currentPassword').value = '';
  $('newPassword').value = '';
  $('confirmPassword').value = '';
  $('newPasswordAck').checked = false;
  refreshNewPasswordStrength();
  toast('主密码已修改，密码库已重新加密');
}

function openDanger(mode) {
  state.dangerMode = mode;
  setError($('dangerError'), '');
  $('dangerPassword').value = '';
  $('dangerConfirm').value = '';
  const reset = mode === 'reset';
  $('dangerTitle').textContent = reset ? '重置密码库' : '清空密码库';
  $('dangerMessage').textContent = reset
    ? '如果忘记了主密码，只能删除整个密码库并重新创建。所有已保存账号将被永久删除，且无法恢复。'
    : '这会删除本机密码库中的全部账号和密码，且无法撤销。建议先导出加密备份。';
  $('dangerPasswordField').hidden = reset;
  $('dangerAction').textContent = reset ? '确认重置' : '确认清空';
  $('dangerDialog').showModal();
  setTimeout(() => {
    (reset ? $('dangerConfirm') : $('dangerPassword')).focus();
  }, 40);
}

async function runDangerAction() {
  setError($('dangerError'), '');
  if ($('dangerConfirm').value.trim() !== '清空密码库') {
    setError($('dangerError'), '请输入确认文字：清空密码库');
    return;
  }
  const reset = state.dangerMode === 'reset';
  const password = $('dangerPassword').value;
  if (!reset && !password) {
    setError($('dangerError'), '请输入主密码以确认');
    return;
  }
  const button = $('dangerAction');
  setBusy(button, true, '处理中…');
  const result = reset
    ? await send('SV_RESET_VAULT', { confirm: '清空密码库' })
    : await send('SV_WIPE', { password, confirm: '清空密码库' });
  setBusy(button, false);
  if (!result.ok) {
    setError($('dangerError'), result.error || '操作失败');
    return;
  }
  $('dangerDialog').close();
  state.initialized = false;
  state.locked = true;
  state.entries = [];
  state.stats = null;
  toast(reset ? '密码库已重置' : '密码库已清空');
  showGate('setup');
}

async function setChromeSavePrompt(disabled) {
  if (
    disabled &&
    !window.confirm(
      '这会修改 Chrome 的全局设置，关闭浏览器自带的“保存密码”提示。卸载 SubVault 前请先在设置中恢复。继续吗？',
    )
  ) {
    $('chromeSaveToggle').checked = false;
    return;
  }
  if (disabled) {
    // B11: "privacy" is an optional permission; ask for it in the same click.
    let granted = true;
    try {
      granted = await new Promise((resolve) => {
        chrome.permissions.contains({ permissions: ['privacy'] }, (has) => resolve(Boolean(has)));
      });
      if (!granted) {
        granted = await new Promise((resolve) => {
          chrome.permissions.request({ permissions: ['privacy'] }, (ok) => resolve(Boolean(ok)));
        });
      }
    } catch {
      granted = false;
    }
    if (!granted) {
      $('chromeSaveToggle').checked = false;
      toast('未获得 privacy 权限，无法自动修改 Chrome 设置；可在 chrome://password-manager/settings 手动关闭', { error: true });
      return;
    }
  }
  const result = await send('SV_SET_CHROME_SAVE_PROMPT', { disabled });
  if (!result.ok) {
    $('chromeSaveToggle').checked = !disabled;
    handleError(result, '无法修改 Chrome 设置');
    return;
  }
  state.takeover = result.status;
  state.settings.disableChromeSavePrompt = Boolean(result.status?.enabled);
  renderTakeover();
  if (!disabled && state.settings.disableChromeSavePrompt) {
    toast('Chrome 设置未能恢复，请手动关闭 SubVault 或修改 Chrome 设置', { error: true });
  } else {
    toast(disabled ? '已请求关闭 Chrome 保存密码提示' : '已恢复 Chrome 保存密码提示');
  }
}

async function restoreChrome() {
  await setChromeSavePrompt(false);
}

async function openChromeSettings() {
  const url = 'chrome://password-manager/settings';
  try {
    await chrome.tabs.create({ url });
  } catch {
    const ok = await copyText(url);
    toast(ok ? '无法自动打开，地址已复制到剪贴板' : '请手动打开 chrome://password-manager/settings', {
      error: true,
    });
  }
}

function arrangeSettingsSections() {
  mirrorStatusBadges();
}

/** Keep the sync sub-tab badges in step with the status tags inside each panel. */
function mirrorStatusBadges() {
  for (const target of document.querySelectorAll('[data-mirror]')) {
    const source = $(target.dataset.mirror);
    if (!source) continue;
    const sync = () => {
      const text = (source.textContent || '').trim();
      if (target.textContent !== text) target.textContent = text;
      target.hidden = !text;
      target.className = 'subtab-badge';
      for (const cls of ['ok', 'warn', 'danger']) {
        if (source.classList.contains(cls)) target.classList.add(cls);
      }
    };
    sync();
    new MutationObserver(sync).observe(source, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  }
}

function clearSettingsSearch() {
  const input = $('settingsSearch');
  if (input && input.value) input.value = '';
  for (const card of document.querySelectorAll('.section .card')) {
    card.hidden = false;
  }
}

function applySettingsSearch(query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) {
    clearSettingsSearch();
    selectSection(state.section);
    return;
  }
  for (const section of document.querySelectorAll('.section')) {
    let any = false;
    for (const card of section.querySelectorAll('.card')) {
      const match = (card.textContent || '').toLowerCase().includes(needle);
      card.hidden = !match;
      if (match) any = true;
    }
    // A search result may live in any sub-tab: temporarily reveal every panel.
    for (const panel of section.querySelectorAll('.tab-panel')) panel.hidden = false;
    section.hidden = !any;
  }
}

/** Parse `#section` or `#section/tab` (edit deep links fall back to the vault page). */
function parseHash(hash) {
  const raw = decodeURIComponent(String(hash || '').replace(/^#/, ''));
  if (!raw || raw.startsWith('edit=')) return { section: 'vault', tab: '' };
  const [section, tab = ''] = raw.split('/');
  return { section, tab };
}

function sectionHash(section) {
  const tab = state.tabs[section];
  return `#${section}${tab ? `/${tab}` : ''}`;
}

function selectTab(section, tab) {
  const tabs = SECTION_TABS[section];
  if (!tabs) return '';
  const active = tabs.some(([id]) => id === tab) ? tab : tabs[0][0];
  state.tabs[section] = active;
  const root = `section-${section}`;
  const container = $(root);
  if (!container) return active;
  for (const button of container.querySelectorAll('.subtab')) {
    const on = button.dataset.tab === active;
    button.classList.toggle('active', on);
    button.setAttribute('aria-selected', on ? 'true' : 'false');
    button.tabIndex = on ? 0 : -1;
  }
  for (const panel of container.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.dataset.tabPanel !== active;
  }
  return active;
}

function selectSection(name, tab) {
  const section = PAGE_META[name] ? name : 'vault';
  state.section = section;
  clearSettingsSearch();
  for (const element of document.querySelectorAll('.section')) {
    element.hidden = element.id !== `section-${section}`;
  }
  for (const button of document.querySelectorAll('.nav-item')) {
    button.classList.toggle('active', button.dataset.section === section);
  }
  if (SECTION_TABS[section]) selectTab(section, tab || state.tabs[section]);
  const [title, subtitle] = PAGE_META[section];
  $('pageTitle').textContent = title;
  $('pageSub').textContent = subtitle;
  $('headAddBtn').hidden = section !== 'vault';
  const hash = sectionHash(section);
  if (location.hash !== hash) {
    history.replaceState(null, '', hash);
  }
  if (section === 'fill' || section === 'security' || section === 'preferences') {
    applySettings();
  }
  if (section === 'fill') {
    void refreshProfilesManage();
    renderTakeover();
    renderDomains();
    renderExceptions();
    renderAutoFillHosts();
    renderPreview();
  }
  if (section === 'security') {
    void refreshVaultManage();
    void refreshMigrationStatus();
    void refreshDeviceBinding();
  }
  if (section === 'security' || section === 'sync') {
    void refreshSyncCenter();
    void refreshWebdavConfig();
    void refreshWebdavBackupStatus();
    void refreshBackupProvider('localdir');
    void refreshBackupProvider('s3');
  }
  if (section === 'preferences') {
    const sample = $('formatSample');
    if (sample) sample.textContent = formatDateTime(Date.now());
  }
  if (section === 'transfer') {
    renderShareEntries();
    void refreshTravel().catch(() => {});
  }
}

function enhanceFilePickers() {
  const valueDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  for (const input of document.querySelectorAll('input[type="file"]:not([hidden])')) {
    if (input.dataset.filePickerReady) continue;
    input.dataset.filePickerReady = '1';
    input.classList.add('file-native');
    const picker = document.createElement('div');
    picker.className = 'file-picker';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ghost file-picker-btn';
    button.textContent = '选择文件';
    const label = document.createElement('span');
    label.className = 'file-picker-name';
    const sync = () => {
      const file = input.files && input.files[0];
      label.textContent = file ? file.name : '未选择文件';
      label.title = label.textContent;
    };
    picker.append(button, label);
    input.after(picker);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      input.click();
    });
    input.addEventListener('change', sync);
    if (valueDescriptor?.get && valueDescriptor?.set) {
      Object.defineProperty(input, 'value', {
        configurable: true,
        get() {
          return valueDescriptor.get.call(this);
        },
        set(value) {
          valueDescriptor.set.call(this, value);
          sync();
        },
      });
    }
    sync();
  }
}

let generatorSaveTimer = 0;

function generatorOptionsFromUi() {
  const pin = false;
  const length = Math.min(128, Math.max(8, Number($('genLengthInput')?.value) || 20));
  const separators = ['-', '.', '_', ' ', '+', ':'];
  const separator = separators.includes($('genSeparatorSelect')?.value) ? $('genSeparatorSelect').value : '-';
  return {
    mode: $('genModeSelect')?.value === 'passphrase' ? 'passphrase' : 'password',
    length,
    lower: $('genLower') ? $('genLower').checked : true,
    upper: $('genUpper') ? $('genUpper').checked : true,
    digits: $('genDigits') ? $('genDigits').checked : true,
    symbols: $('genSymbols') ? $('genSymbols').checked : true,
    pin,
    readable: $('genReadable') ? $('genReadable').checked : true,
    words: Math.min(12, Math.max(3, Math.round(Number($('genWordsInput')?.value) || 5))),
    separator,
    capitalize: $('genCapitalize') ? $('genCapitalize').checked : true,
    includeNumber: $('genIncludeNumber') ? $('genIncludeNumber').checked : true,
  };
}

function applyGeneratorOptions(options = {}) {
  if ($('genModeSelect')) $('genModeSelect').value = options.mode === 'passphrase' ? 'passphrase' : 'password';
  if ($('genLengthInput')) $('genLengthInput').value = String(options.length || 20);
  if ($('genLower')) $('genLower').checked = options.lower !== false;
  if ($('genUpper')) $('genUpper').checked = options.upper !== false;
  if ($('genDigits')) $('genDigits').checked = options.digits !== false;
  if ($('genSymbols')) $('genSymbols').checked = options.symbols !== false;
  if ($('genReadable')) $('genReadable').checked = options.readable !== false;
  if ($('genWordsInput')) $('genWordsInput').value = String(options.words || 5);
  if ($('genSeparatorSelect')) {
    const separators = ['-', '.', '_', ' ', '+', ':'];
    $('genSeparatorSelect').value = separators.includes(options.separator) ? options.separator : '-';
  }
  if ($('genCapitalize')) $('genCapitalize').checked = options.capitalize !== false;
  if ($('genIncludeNumber')) $('genIncludeNumber').checked = options.includeNumber !== false;
  const passphrase = options.mode === 'passphrase';
  if ($('genPasswordOptions')) $('genPasswordOptions').hidden = passphrase;
  if ($('genPassphraseOptions')) $('genPassphraseOptions').hidden = !passphrase;
}

function previewGeneratedPassword() {
  const options = generatorOptionsFromUi();
  if (
    options.mode !== 'passphrase' &&
    !options.lower &&
    !options.upper &&
    !options.digits &&
    !options.symbols
  ) {
    toast('至少选择一种字符类型', { error: true });
    return;
  }
  const value = options.mode === 'passphrase' ? generatePassphrase(options) : generatePassword(options);
  if ($('genPreview')) $('genPreview').textContent = value;
  const bits =
    options.mode === 'passphrase'
      ? passphraseEntropyBits(options.words, options)
      : passwordEntropyBits(options);
  const label = bits >= 100 ? '很强' : bits >= 70 ? '较强' : bits >= 50 ? '一般' : '偏弱';
  if ($('genEntropy')) $('genEntropy').textContent = `约 ${bits} bits 熵 · ${label}`;
  state.generatorPreview = value;
}

async function persistGeneratorOptions() {
  const options = generatorOptionsFromUi();
  try {
    const result = await send('SV_SET_SETTINGS', { settings: { generatorOptions: options } });
    if (result.ok) state.settings.generatorOptions = result.settings.generatorOptions;
  } catch {
    /* best-effort; the preview still works */
  }
}

function scheduleGeneratorSave() {
  clearTimeout(generatorSaveTimer);
  generatorSaveTimer = setTimeout(() => void persistGeneratorOptions(), 300);
}

function generateExportSecret(inputId) {
  const input = $(inputId);
  if (!input) return;
  const options = generatorOptionsFromUi();
  if (
    options.mode !== 'passphrase' &&
    !options.lower &&
    !options.upper &&
    !options.digits &&
    !options.symbols
  ) {
    toast('至少选择一种字符类型', { error: true });
    return;
  }
  input.value = options.mode === 'passphrase' ? generatePassphrase(options) : generatePassword(options);
  input.type = 'text';
  toast(options.mode === 'passphrase' ? '已生成随机密码短语' : '已生成强随机密码', '请立即复制保存；关闭页面后无法恢复');
}

function generatorRuleSummary(options) {
  if (options.mode === 'passphrase') {
    const separator = options.separator === ' ' ? '空格' : options.separator;
    return `密码短语 · ${options.words} 词 · 分隔符“${separator}”`;
  }
  const parts = [];
  if (options.upper) parts.push('A-Z');
  if (options.lower) parts.push('a-z');
  if (options.digits) parts.push('0-9');
  if (options.symbols) parts.push('符号');
  if (options.readable) parts.push('易读');
  return `随机密码 · ${options.length} 位 · ${parts.join('/') || '无字符集'}`;
}

function renderGenSiteRules() {
  const list = $('genRuleList');
  if (!list) return;
  const rules = state.settings?.generatorSiteRules || {};
  const hosts = Object.keys(rules).sort();
  list.replaceChildren();
  if (!hosts.length) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = '尚未设置站点级规则。';
    list.append(empty);
    return;
  }
  for (const host of hosts) {
    const row = document.createElement('div');
    row.className = 'gen-rule-row';
    row.dataset.host = host;
    const name = document.createElement('code');
    name.className = 'gen-rule-host';
    name.textContent = host;
    const summary = document.createElement('span');
    summary.className = 'gen-rule-summary';
    summary.textContent = generatorRuleSummary(rules[host]);
    const edit = document.createElement('button');
    edit.className = 'btn subtle gen-rule-edit';
    edit.type = 'button';
    edit.textContent = '载入';
    edit.addEventListener('click', () => {
      if ($('genRuleHost')) $('genRuleHost').value = host;
      applyGeneratorOptions(rules[host]);
      previewGeneratedPassword();
      toast(`已载入 ${host} 的生成规则，修改后点击“保存为站点规则”覆盖`);
    });
    const del = document.createElement('button');
    del.className = 'btn danger-ghost gen-rule-delete';
    del.type = 'button';
    del.textContent = '删除';
    del.addEventListener('click', () => void deleteGenSiteRule(host));
    row.append(name, summary, edit, del);
    list.append(row);
  }
}

async function saveGenSiteRule() {
  const host = normalizeHost($('genRuleHost')?.value || '');
  if (!host || !isValidHost(host)) {
    toast('请输入有效的站点主机名，例如 example.com', { error: true });
    return;
  }
  const options = generatorOptionsFromUi();
  if (options.mode !== 'passphrase' && !options.lower && !options.upper && !options.digits && !options.symbols) {
    toast('至少选择一种字符类型', { error: true });
    return;
  }
  const rules = { ...(state.settings?.generatorSiteRules || {}), [host]: options };
  const result = await send('SV_SET_SETTINGS', { settings: { generatorSiteRules: rules } });
  if (!result.ok) {
    toast(result.error || '保存站点规则失败', { error: true });
    return;
  }
  state.settings.generatorSiteRules = result.settings.generatorSiteRules;
  renderGenSiteRules();
  toast(`已保存 ${host} 的生成规则`);
}

async function deleteGenSiteRule(host) {
  const rules = { ...(state.settings?.generatorSiteRules || {}) };
  delete rules[host];
  const result = await send('SV_SET_SETTINGS', { settings: { generatorSiteRules: rules } });
  if (!result.ok) {
    toast(result.error || '删除站点规则失败', { error: true });
    return;
  }
  state.settings.generatorSiteRules = result.settings.generatorSiteRules;
  renderGenSiteRules();
  toast(`已删除 ${host} 的生成规则`);
}

function bindEvents() {
  bindHealthToolEvents();
  $('hostFilter')?.addEventListener('change', () => {
    state.hostFilter = $('hostFilter').value;
    state.limit = 100;
    renderVault();
  });
  $('tagFilter')?.addEventListener('change', () => {
    state.tagFilter = $('tagFilter').value;
    state.limit = 100;
    renderVault();
  });
  for (const id of [
    'genModeSelect',
    'genLengthInput',
    'genLower',
    'genUpper',
    'genDigits',
    'genSymbols',
    'genReadable',
    'genWordsInput',
    'genSeparatorSelect',
    'genCapitalize',
    'genIncludeNumber',
  ]) {
    const input = $(id);
    if (!input) continue;
    input.addEventListener('input', () => {
      if (id === 'genModeSelect') applyGeneratorOptions({ ...state.settings.generatorOptions, mode: input.value });
      previewGeneratedPassword();
      scheduleGeneratorSave();
    });
    input.addEventListener('change', () => {
      if (id === 'genModeSelect') applyGeneratorOptions({ ...state.settings.generatorOptions, mode: input.value });
      previewGeneratedPassword();
      scheduleGeneratorSave();
    });
  }
  $('generatorPreviewBtn')?.addEventListener('click', previewGeneratedPassword);
  $('genRuleSaveBtn')?.addEventListener('click', () => void saveGenSiteRule());
  $('genCopyBtn')?.addEventListener('click', async () => {
    const value = state.generatorPreview || $('genPreview')?.textContent || '';
    if (!value || value === '点击“生成预览”') {
      previewGeneratedPassword();
      return;
    }
    const ok = await copyText(value);
    toast(ok ? '已复制生成的密码' : '复制失败，请手动选择', ok ? undefined : { error: true });
  });
  $('openTrashBtn')?.addEventListener('click', () => {
    void refreshTrash().then(() => $('trashDialog')?.showModal());
  });
  $('trashClose')?.addEventListener('click', () => $('trashDialog')?.close());
  $('trashDialog')?.addEventListener('close', () => {
    $('trashList')?.replaceChildren();
  });
  $('emptyTrashBtn')?.addEventListener('click', async () => {
    if (!state.trash.length) return;
    if (!window.confirm(`确定清空回收站中的 ${state.trash.length} 条记录？此操作不可恢复。`)) return;
    const result = await send('SV_EMPTY_TRASH');
    if (!result.ok) {
      handleError(result, '清空回收站失败');
      return;
    }
    toast(`已清空 ${result.emptied || 0} 条回收站记录`);
    await loadAll();
    if ($('trashDialog')?.open) void refreshTrash();
  });
  $('otpToastSecondsSelect')?.addEventListener('change', () => {
    void saveSettings({ otpToastSeconds: Number($('otpToastSecondsSelect').value) });
  });
  $('migrationRollbackBtn')?.addEventListener('click', () => void rollbackMigration());
  $('gateDeviceUnlockBtn')?.addEventListener('click', () => void deviceUnlockFromGate());
  $('deviceEnableBtn')?.addEventListener('click', () => void enableDeviceBinding());
  $('deviceDisableBtn')?.addEventListener('click', () => void disableDeviceBinding());
  $('newVaultCreateBtn')?.addEventListener('click', () => void createVaultFromSettings());
  $('profileSelectOptions')?.addEventListener('change', (event) => loadProfileIntoForm(event.target.value));
  $('profileSaveBtn')?.addEventListener('click', () => void saveProfileFromSettings());
  $('profileDeleteBtn')?.addEventListener('click', () => void deleteProfileFromSettings());
  $('gateKeyFileToggle')?.addEventListener('change', () => {
    $('gateKeyFileRow').hidden = !$('gateKeyFileToggle').checked;
  });

  $('keyFileSaveBtn')?.addEventListener('click', async () => {
    setError($('keyFileError'), '');
    const password = $('keyFilePassword').value;
    if (!password) {
      setError($('keyFileError'), '请输入当前主密码');
      return;
    }
    const nextFile = $('keyFileNew').files?.[0];
    if (!nextFile) {
      setError($('keyFileError'), '请选择新密钥文件');
      return;
    }
    let currentKeyFileBase64 = '';
    if (state.keyFile) {
      const currentFile = $('keyFileCurrent').files?.[0];
      if (!currentFile) {
        setError($('keyFileError'), '当前已启用密钥文件，请先选择当前密钥文件');
        return;
      }
      currentKeyFileBase64 = await readFileBase64(currentFile);
    }
    const newKeyFileBase64 = await readFileBase64(nextFile);
    const result = await send('SV_SET_KEY_FILE', {
      password,
      currentKeyFileBase64,
      newKeyFileBase64,
    });
    if (!result.ok) {
      setError($('keyFileError'), result.error || '设置失败');
      return;
    }
    $('keyFilePassword').value = '';
    $('keyFileNew').value = '';
    if ($('keyFileCurrent')) $('keyFileCurrent').value = '';
    state.keyFile = Boolean(result.keyFile);
    renderKeyFile();
    toast('密钥文件已启用');
  });

  $('keyFileDisableBtn')?.addEventListener('click', async () => {
    setError($('keyFileError'), '');
    const password = $('keyFilePassword').value;
    if (!password) {
      setError($('keyFileError'), '请输入当前主密码');
      return;
    }
    const currentFile = $('keyFileCurrent').files?.[0];
    if (!currentFile) {
      setError($('keyFileError'), '请选择当前密钥文件');
      return;
    }
    const result = await send('SV_SET_KEY_FILE', {
      password,
      currentKeyFileBase64: await readFileBase64(currentFile),
      newKeyFileBase64: '',
    });
    if (!result.ok) {
      setError($('keyFileError'), result.error || '停用失败');
      return;
    }
    $('keyFilePassword').value = '';
    if ($('keyFileCurrent')) $('keyFileCurrent').value = '';
    state.keyFile = false;
    renderKeyFile();
    toast('密钥文件已停用');
  });
  document.querySelectorAll('.nav-item').forEach((button) => {
    button.addEventListener('click', () => selectSection(button.dataset.section));
  });
  for (const bar of document.querySelectorAll('.subtabs')) {
    bar.addEventListener('click', (event) => {
      const button = event.target.closest?.('.subtab');
      if (!button || !bar.contains(button)) return;
      selectTab(state.section, button.dataset.tab);
      const hash = sectionHash(state.section);
      if (location.hash !== hash) history.replaceState(null, '', hash);
    });
    bar.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const buttons = [...bar.querySelectorAll('.subtab')];
      if (!buttons.length) return;
      const current = Math.max(0, buttons.findIndex((item) => item.classList.contains('active')));
      let next = current;
      if (event.key === 'ArrowLeft') next = (current - 1 + buttons.length) % buttons.length;
      if (event.key === 'ArrowRight') next = (current + 1) % buttons.length;
      if (event.key === 'Home') next = 0;
      if (event.key === 'End') next = buttons.length - 1;
      event.preventDefault();
      const button = buttons[next];
      selectTab(state.section, button.dataset.tab);
      button.focus();
      const hash = sectionHash(state.section);
      if (location.hash !== hash) history.replaceState(null, '', hash);
    });
  }
  $('settingsSearch')?.addEventListener('input', (event) => {
    applySettingsSearch(event.target.value);
  });

  $('headAddBtn').addEventListener('click', () => void openEntryDialog());
  $('lockNow').addEventListener('click', async () => {
    await send('SV_LOCK');
    showGate('unlock');
  });

  $('pslImportBtn')?.addEventListener('click', async () => {
    const file = $('pslFile')?.files?.[0];
    setError($('pslError'), '');
    if (!file) {
      setError($('pslError'), '请先选择 PSL 文件');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setError($('pslError'), 'PSL 文件过大（上限 2 MB）');
      return;
    }
    const button = $('pslImportBtn');
    setBusy(button, true, '导入中…');
    try {
      const text = await file.text();
      const result = await send('SV_SET_CUSTOM_PSL', { text });
      if (!result.ok) {
        setError($('pslError'), result.error || '导入失败');
      } else {
        $('pslStatus').textContent = `已导入 ${result.accepted} 条规则，共 ${result.rules} 条自定义规则。`;
        await refreshPslStatus();
      }
    } finally {
      setBusy(button, false);
      if ($('pslFile')) $('pslFile').value = '';
    }
  });

  $('pslClearBtn')?.addEventListener('click', async () => {
    await send('SV_CLEAR_CUSTOM_PSL');
    await refreshPslStatus();
  });

  $('gateVaultSelect')?.addEventListener('change', syncGateVaultMeta);
  $('gateUnlockForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    setError($('gateError'), '');
    const password = $('gatePassword').value;
    if (!password) {
      setError($('gateError'), '请输入主密码');
      return;
    }
    let keyFileBase64 = '';
    if (!$('gateUnlockKeyFileRow').hidden) {
      const file = $('gateUnlockKeyFile').files?.[0];
      if (!file) {
        setError($('gateError'), '请选择密钥文件');
        return;
      }
      keyFileBase64 = await readFileBase64(file);
    }
    const button = $('gateUnlockBtn');
    setBusy(button, true, '正在解锁…');
    const vaultId = $('gateVaultSelect')?.value || '';
    const result = await send('SV_UNLOCK', { password, keyFileBase64, vaultId });
    setBusy(button, false);
    if (!result.ok) {
      setError($('gateError'), result.error || '解锁失败');
      return;
    }
    $('gatePassword').value = '';
    if ($('gateUnlockKeyFile')) $('gateUnlockKeyFile').value = '';
    hideGate();
    await loadAll();
  });

  $('gateWebdavOpen').addEventListener('click', () => {
    $('gateSetupForm').hidden = true;
    $('gateImportPrompt').hidden = true;
    $('gateImportForm').hidden = true;
    $('gateWebdavForm').hidden = false;
    $('gateWebdavOpen').hidden = true;
    $('gateTitle').textContent = '从 WebDAV 恢复';
    $('gateSub').textContent = '填写远端地址和该备份的主密码，恢复后自动解锁。';
    setError($('gateError'), '');
    $('gateWebdavUrl').focus();
  });

  $('gateWebdavBack').addEventListener('click', () => {
    $('gateWebdavForm').hidden = true;
    $('gateSetupForm').hidden = false;
    $('gateWebdavOpen').hidden = false;
    $('gateTitle').textContent = '创建本地密码库';
    $('gateSub').textContent = '设置一个主密码。它只在本机用于加密，忘记后无法找回。';
    setError($('gateError'), '');
  });

  $('gateWebdavBtn').addEventListener('click', () => void restoreFromWebdavOnGate());

  $('gateImportChoose').addEventListener('click', () => {
    $('gateImportPrompt').hidden = true;
    $('gateImportForm').hidden = false;
    setError($('gateError'), '');
    $('gateImportPassword').focus();
  });

  $('gateImportBack').addEventListener('click', () => {
    $('gateImportForm').hidden = true;
    $('gateImportPrompt').hidden = false;
    setError($('gateError'), '');
  });

  $('gateNewInstall').addEventListener('click', async () => {
    await setSyncPromptDismissed(true);
    $('gateImportPrompt').hidden = true;
    $('gateImportForm').hidden = true;
    $('gateSetupForm').hidden = false;
    $('gateTitle').textContent = '创建本地密码库';
    $('gateSub').textContent = '设置一个主密码。它只在本机用于加密，忘记后无法找回。';
    $('gateNewPassword').focus();
  });

  $('gateTakeoverBtn')?.addEventListener('click', async () => {
    const password = window.prompt(
      '输入同步目录里那个密码库的主密码。\n\n当前本机密码库会被替换（替换前自动保留一份快照，可在设置页恢复）。',
    );
    if (!password) return;
    const keyFileBase64 = await takeoverKeyFileBase64('gateTakeoverKeyFile');
    const button = $('gateTakeoverBtn');
    setBusy(button, true, '正在替换…');
    const result = await send('SV_SYNC_TAKEOVER', { password, keyFileBase64 });
    setBusy(button, false);
    if (!result.ok) {
      setError($('gateError'), result.error || '替换失败');
      return;
    }
    hideGate();
    await loadAll();
    toast(`已改用同步目录里的密码库（${result.count} 个账号）`);
  });

  $('gateImportBtn').addEventListener('click', async () => {
    const password = $('gateImportPassword').value;
    if (!password) {
      setError($('gateError'), '请输入已有密码库的主密码');
      return;
    }
    const button = $('gateImportBtn');
    setBusy(button, true, '正在导入…');
    const file = $('gateImportKeyFile')?.files?.[0];
    const keyFileBase64 = file ? await readFileBase64(file) : '';
    const result = await send('SV_SYNC_IMPORT', { password, keyFileBase64 });
    setBusy(button, false);
    if (!result.ok) {
      setError($('gateError'), result.error || '导入失败');
      return;
    }
    await setSyncPromptDismissed(false);
    $('gateImportPassword').value = '';
    hideGate();
    await loadAll();
    toast(`已导入 ${result.count} 个账号；主密码已使用原密码库的主密码`);
  });

  $('gateSetupForm').addEventListener('submit', async (event) => {    event.preventDefault();
    setError($('gateError'), '');
    const password = $('gateNewPassword').value;
    if (password.length < 10) {
      setError($('gateError'), '主密码至少需要 10 个字符');
      return;
    }
    if (password !== $('gateConfirmPassword').value) {
      setError($('gateError'), '两次输入的主密码不一致');
      return;
    }
    if (!$('gateAck').checked) {
      setError($('gateError'), '请确认你已了解主密码无法找回');
      return;
    }
    const strength = await evaluateMasterPassword(password);
    if (strength.blocked) {
      setError($('gateError'), strength.message || '主密码强度不足');
      return;
    }
    if (strength.needsConfirm && !$('gateStrengthAck').checked) {
      setError($('gateError'), strength.message || '该主密码强度一般，请勾选确认后继续');
      return;
    }
    let keyFileBase64 = '';
    if ($('gateKeyFileToggle').checked) {
      const file = $('gateKeyFile').files?.[0];
      if (!file) {
        setError($('gateError'), '请选择密钥文件，或取消勾选');
        return;
      }
      keyFileBase64 = await readFileBase64(file);
    }
    const button = $('gateSetupBtn');
    setBusy(button, true, '正在创建加密密码库…');
    const result = await send('SV_SETUP', { password, keyFileBase64, weakAck: Boolean(strength.needsConfirm) });
    setBusy(button, false);
    if (!result.ok) {
      setError($('gateError'), result.error || '创建失败');
      return;
    }
    $('gateNewPassword').value = '';
    $('gateConfirmPassword').value = '';
    $('gateStrengthAck').checked = false;
    refreshGateStrength();
    hideGate();
    await loadAll();
    toast('密码库已创建');
  });

  document.querySelectorAll('.reveal[data-target]').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.target);
      if (!input) return;
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      button.textContent = reveal ? '隐藏' : '显示';
    });
  });

  let searchRenderTimer = 0;
  $('searchInput').addEventListener('input', () => {
    state.search = $('searchInput').value;
    state.limit = 200;
    // The list re-renders on every keystroke otherwise; coalesce bursts.
    clearTimeout(searchRenderTimer);
    searchRenderTimer = setTimeout(() => {
      searchRenderTimer = 0;
      renderVault();
    }, 140);
  });
  $('filterSelect').addEventListener('change', () => {
    state.filter = $('filterSelect').value;
    state.limit = 200;
    renderVault();
  });
  document.querySelectorAll('[data-stat-filter]').forEach((card) => {
    card.addEventListener('click', () => {
      const target = card.dataset.statFilter;
      if (target === 'hosts') {
        $('hostFilter').focus();
        return;
      }
      state.filter = target;
      state.hostFilter = '';
      $('hostFilter').value = '';
      $('filterSelect').value = target;
      state.limit = 200;
      renderVault();
    });
  });
  $('healthRing')?.addEventListener('click', () => {
    state.filter = 'issues';
    state.hostFilter = '';
    $('hostFilter').value = '';
    $('filterSelect').value = 'issues';
    state.limit = 200;
    renderVault();
    const first = $('vaultList').querySelector('.entry-card');
    if (first) first.scrollIntoView({ block: 'nearest' });
  });
  $('sortSelect').addEventListener('change', () => {
    state.sort = $('sortSelect').value;
    renderVault();
  });
  $('loadMoreBtn').addEventListener('click', () => {
    state.limit += 200;
    renderVault();
  });
  $('findDuplicatesBtn').addEventListener('click', () => void findDuplicates());
  $('bulkFavoriteBtn').addEventListener('click', () => void bulkSetFavorite(true));
  $('bulkUnfavoriteBtn').addEventListener('click', () => void bulkSetFavorite(false));
  $('bulkMoveBtn').addEventListener('click', () => void bulkMoveFolder());
  $('bulkAddTagBtn').addEventListener('click', () => void bulkEditTags(true));
  $('bulkRemoveTagBtn').addEventListener('click', () => void bulkEditTags(false));
  $('selectAllBtn').addEventListener('click', selectAllFiltered);
  $('bulkDeleteBtn').addEventListener('click', () => void bulkDelete());
  $('bulkClearBtn').addEventListener('click', () => {
    state.selected.clear();
    renderVault();
  });

  $('entryClose').addEventListener('click', () => $('entryDialog').close());
  $('entryCancel').addEventListener('click', () => $('entryDialog').close());
  $('entryDialog').addEventListener('click', (event) => {
    if (event.target === $('entryDialog')) $('entryDialog').close();
  });
  $('entryDialog').addEventListener('close', () => {
    $('entryPassword').value = '';
    $('entryNotes').value = '';
    $('entryTotp').value = '';
    $('entryPassword').type = 'password';
    $('entryReveal').textContent = '显示';
    state.editingId = null;
  });
  $('entryFillPreset').addEventListener('change', () => {
    const preset = $('entryFillPreset').value;
    $('entryFillSteps').value = formatFillSequence(FILL_SEQUENCE_PRESETS[preset] || []);
  });
  $('entrySave').addEventListener('click', () => void saveEntry());
  $('entryPasskeyClear').addEventListener('click', () => {
    $('entryPasskeyCredential').value = '';
    $('entryPasskeyRp').value = '';
    $('entryPasskeyUsername').value = '';
    $('entryPasskeyNote').value = '';
  });
  $('entryHost').addEventListener('input', updateEntryPolicyHint);
  $('entryPassword').addEventListener('input', () => {
    updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  });
  $('entryGenerate').addEventListener('click', () => {
    const options = $('genLengthInput') ? generatorOptionsFromUi() : state.settings?.generatorOptions || {};
    $('entryPassword').value = options.pin
      ? generatePin(options.length)
      : generatePassword({
          length: options.length || 20,
          lower: options.lower !== false,
          upper: options.upper !== false,
          digits: options.digits !== false,
          symbols: options.symbols !== false,
          readable: options.readable !== false,
        });
    $('entryPassword').type = 'text';
    $('entryReveal').textContent = '隐藏';
    updateStrength($('entryPassword'), $('entryStrengthBar'), $('entryStrengthText'));
  });
  $('entryTotp').addEventListener('input', async () => {
    const { parseOtpAuthUri } = await import('../lib/totp.js');
    state.entryTotpMeta = null;
    const raw = $('entryTotp').value.trim();
    if (!raw) {
      $('entryTotpHint').textContent = '';
      return;
    }
    try {
      const parsed = parseOtpAuthUri(raw);
      if (parsed) {
        $('entryTotpType').value = parsed.type || 'totp';
        if (parsed.type === 'hotp') $('entryTotpCounter').value = String(parsed.counter || 0);
        syncEntryTotpType();
      }
      $('entryTotpHint').textContent = parsed
        ? `${parsed.issuer || parsed.type.toUpperCase()} · ${parsed.account || '账号'} · ${
            parsed.type === 'hotp'
              ? `计数器 #${parsed.counter}`
              : parsed.type === 'steam'
                ? 'Steam Guard / 30s'
                : `${parsed.algorithm} / ${parsed.period}s`
          }`
        : 'Base32 密钥；保存时校验。';
    } catch (error) {
      $('entryTotpHint').textContent = error?.message || 'otpauth 链接无效';
    }
  });
  $('entryTotpType').addEventListener('change', () => {
    state.entryTotpMeta = null;
    syncEntryTotpType();
  });
  $('entryTotpCounter').addEventListener('input', () => {
    state.entryTotpMeta = null;
  });
  $('entryTotpQrBtn').addEventListener('click', () => $('entryTotpQrFile').click());
  $('entryTotpQrFile').addEventListener('change', () => {
    const file = $('entryTotpQrFile').files?.[0];
    void importTotpQr(file).finally(() => {
      $('entryTotpQrFile').value = '';
    });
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

  $('domainForm').addEventListener('submit', (event) => void addDomain(event));
  $('autoFillHostsForm').addEventListener('submit', (event) => void addAutoFillHost(event));
  $('exceptionForm').addEventListener('submit', (event) => void addException(event));
  $('previewHost').addEventListener('input', renderPreview);

  $('autoLockSelect').addEventListener('change', () => {
    void saveSettings({ autoLockMinutes: Number($('autoLockSelect').value) });
  });
  $('kdfSelect').addEventListener('change', () => {
    void saveSettings({ kdfAlgorithm: $('kdfSelect').value });
  });
  $('passwordMaxAgeSelect')?.addEventListener('change', () => {
    void saveSettings({ passwordMaxAgeDays: Number($('passwordMaxAgeSelect').value) });
  });
  $('trashRetentionSelect')?.addEventListener('change', () => {
    void saveSettings({ trashRetentionDays: Number($('trashRetentionSelect').value) });
  });
  $('savePromptPositionSelect').addEventListener('change', () => {
    void saveSettings({ savePromptPosition: $('savePromptPositionSelect').value });
  });
  $('themeSelect').addEventListener('change', () => {
    void saveSettings({ theme: $('themeSelect').value });
  });
  $('materialSelect').addEventListener('change', () => {
    void saveSettings({ material: $('materialSelect').value });
  });
  $('glassStrengthSelect').addEventListener('change', () => {
    void saveSettings({ glassStrength: $('glassStrengthSelect').value });
  });
  $('uiRadiusSelect').addEventListener('change', () => {
    void saveSettings({ uiRadius: $('uiRadiusSelect').value });
  });
  document.querySelectorAll('#accentPicker .accent-swatch').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      void saveSettings({ accentColor: swatch.dataset.accentValue });
    });
  });
  $('uiLanguageSelect')?.addEventListener('change', async () => {
    const language = $('uiLanguageSelect').value;
    setUiLanguage(language);
    if (isEnglish()) await loadI18nDictionary();
    applyI18n(document.body);
    await saveSettings({ uiLanguage: language });
    const target = parseHash(location.hash);
    selectSection(target.section, target.tab);
  });
  $('clipboardClearSelect').addEventListener('change', () => {
    void saveSettings({ clipboardClearSeconds: Number($('clipboardClearSelect').value) });
  });
  $('clearClipboardBtn').addEventListener('click', async () => {
    const ok = await clearClipboard();
    toast(ok ? '剪贴板已清空' : '无法清空剪贴板，请手动覆盖', { error: !ok });
  });
  $('enableClipboardReadBtn').addEventListener('click', () => void requestClipboardReadPermission());
  document.querySelectorAll('[data-setting]').forEach((input) => {
    input.addEventListener('change', () => {
      const key = input.dataset.setting;
      const patch = { [key]: input.checked };
      void saveSettings(patch).then((ok) => {
        if (
          ok &&
          ['takeoverMode', 'clearNativeAutofill', 'savePrompt', 'showIcon', 'autoFill', 'autoOpenOnFocus'].includes(
            key,
          )
        ) {
          toast('已保存；刷新已打开的网页后完全生效');
        }
        if (ok && key === 'webdavAutoBackup') {
          toast(input.checked ? '已开启定时自动备份' : '已关闭定时自动备份');
          void refreshWebdavBackupStatus();
        }
        if (ok && ['localdirAutoBackup', 's3AutoBackup'].includes(key)) {
          const provider = key.startsWith('localdir') ? 'localdir' : 's3';
          toast(input.checked ? '已开启定时自动备份' : '已关闭定时自动备份');
          void refreshBackupProvider(provider);
        }
      });
    });
  });

  document.querySelectorAll('[data-notify]').forEach((input) => {
    input.addEventListener('change', () => {
      void saveSettings({ notify: { [input.dataset.notify]: input.checked } });
    });
  });

  document.querySelectorAll('[data-notify-preset]').forEach((button) => {
    button.addEventListener('click', () => {
      const preset = button.dataset.notifyPreset;
      const keys = Object.keys(NOTIFY_DEFAULTS);
      let notify;
      if (preset === 'all') notify = { ...NOTIFY_DEFAULTS };
      else if (preset === 'none') notify = Object.fromEntries(keys.map((key) => [key, false]));
      else notify = Object.fromEntries(keys.map((key) => [key, ['saveNew', 'saveUpdate', 'saveResult'].includes(key)]));
      void saveSettings({ notify });
    });
  });

  $('chromeSaveToggle').addEventListener('change', () => {
    void setChromeSavePrompt($('chromeSaveToggle').checked);
  });
  $('restoreChromeBtn').addEventListener('click', () => void restoreChrome());
  $('openChromeSettingsBtn').addEventListener('click', () => void openChromeSettings());

  $('changePasswordBtn').addEventListener('click', () => void changeMasterPassword());
  $('newPassword').addEventListener('input', refreshNewPasswordStrength);
  $('gateNewPassword').addEventListener('input', refreshGateStrength);

  $('wipeBtn').addEventListener('click', () => openDanger('wipe'));
  $('resetBtn').addEventListener('click', () => openDanger('reset'));
  $('dangerClose').addEventListener('click', () => $('dangerDialog').close());
  $('dangerCancel').addEventListener('click', () => $('dangerDialog').close());
  $('dangerDialog').addEventListener('click', (event) => {
    if (event.target === $('dangerDialog')) $('dangerDialog').close();
  });
  $('dangerDialog').addEventListener('close', () => {
    $('dangerPassword').value = '';
    $('dangerConfirm').value = '';
    state.dangerMode = '';
  });
  $('dangerAction').addEventListener('click', () => void runDangerAction());

  $('totpClose').addEventListener('click', () => $('totpDialog').close());
  $('totpDialog').addEventListener('close', closeTotp);
  $('totpCopyBtn').addEventListener('click', async () => {
    const code = $('totpCode').textContent;
    if (!code || code === '------') return;
    const ok = await copyText(code);
    toast(ok ? '动态码已复制' : '复制失败', { error: !ok });
  });
  $('totpNextBtn').addEventListener('click', () => void loadTotpCode({ advance: true }));
  $('totpQrBtn')?.addEventListener('click', () => void toggleTotpQr());
  $('historyClose').addEventListener('click', () => $('historyDialog').close());
  $('historyDialog').addEventListener('close', () => {
    $('historyList').replaceChildren();
  });

  $('kdbxImportBtn')?.addEventListener('click', () => void importKdbxFile());
  $('kdbxExportBtn')?.addEventListener('click', () => void exportKdbx());
  $('kdbxExportGenerate')?.addEventListener('click', () => generateExportSecret('kdbxExportPassword'));
  $('exportBackupGenerate')?.addEventListener('click', () => generateExportSecret('exportBackupPassword'));
  $('shareGenerate')?.addEventListener('click', () => generateExportSecret('sharePassword'));

  $('chooseCsvBtn').addEventListener('click', () => $('csvFile').click());
  $('csvFile').addEventListener('change', () => {
    const file = $('csvFile').files?.[0];
    if (file) void importCsvFile(file);
  });
  const zone = $('dropZone');
  zone.addEventListener('dragover', (event) => {
    event.preventDefault();
    zone.classList.add('dragover');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', (event) => {
    event.preventDefault();
    zone.classList.remove('dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) void importCsvFile(file);
  });

  $('exportCsvBtn').addEventListener('click', () => void exportCsv());
  $('exportBackupBtn').addEventListener('click', () => void exportBackup());
  $('recoveryKitBtn').addEventListener('click', () => void downloadRecoveryKit());
  $('recoveryKitViewBtn').addEventListener('click', openRecoveryKitDialog);
  $('recoveryKitDownload').addEventListener('click', () => void downloadRecoveryKit());
  $('recoveryKitCopy').addEventListener('click', async () => {
    const text = $('recoveryKitText').textContent || '';
    const ok = await copyText(text);
    toast(ok ? '恢复说明已复制' : '复制失败，请手动选择', ok ? undefined : { error: true });
  });
  $('recoveryKitClose').addEventListener('click', () => $('recoveryKitDialog').close());
  $('verifyBackupBtn').addEventListener('click', () => void verifyBackupStructure());
  $('chooseBackupBtn').addEventListener('click', () => $('backupFile').click());
  $('backupFile').addEventListener('change', async () => {
    const file = $('backupFile').files?.[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      toast('备份文件超过 25 MB', { error: true });
      return;
    }
    try {
      state.backupBase64 = await readFileBase64(file);
      state.backupName = file.name;
      $('backupFileName').textContent = `已选择：${file.name}`;
      $('backupFileName').hidden = false;
      let needsKeyFile = false;
      try {
        const parsed = await unpackContainer(base64ToBytes(state.backupBase64));
        needsKeyFile = Boolean(parsed?.keyFile);
        if (needsKeyFile) {
          $('backupFileName').textContent =
            `已选择：${file.name}（绑定密钥文件 ${keyFileLabel(parsed.keyFileFingerprint)}）`;
        }
      } catch {
        needsKeyFile = false;
      }
      if ($('backupKeyFileRow')) {
        $('backupKeyFileRow').hidden = !needsKeyFile;
        if (!needsKeyFile && $('backupKeyFile')) $('backupKeyFile').value = '';
      }
    } catch {
      toast('读取备份文件失败', { error: true });
    }
  });
  $('importBackupBtn').addEventListener('click', () => void importBackup());
  $('syncPullBtn').addEventListener('click', () => void syncPullExisting());
  $('syncTakeoverBtn')?.addEventListener('click', () => void takeoverSyncVault());
  $('syncTriggerSelect')?.addEventListener('change', () => {
    const trigger = $('syncTriggerSelect').value;
    $('syncIntervalRow').hidden = trigger !== 'interval';
    $('syncScheduleRow').hidden = trigger !== 'scheduled';
    void saveSettings({ syncTrigger: trigger });
  });
  $('syncIntervalMinutes')?.addEventListener('change', () => {
    const minutes = Math.min(1440, Math.max(5, Math.round(Number($('syncIntervalMinutes').value) || 15)));
    $('syncIntervalMinutes').value = String(minutes);
    void saveSettings({ syncIntervalMinutes: minutes });
  });
  $('syncScheduleTime')?.addEventListener('change', () => {
    void saveSettings({ syncScheduleTime: $('syncScheduleTime').value || '09:00' });
  });
  $('webdavBackupBtn')?.addEventListener('click', () => void backupWebdavNow());
  $('webdavRestoreBtn')?.addEventListener('click', () => void restoreWebdavBackup());
  $('webdavSaveBtn')?.addEventListener('click', () => void saveWebdavConfig());
  $('webdavClearBtn')?.addEventListener('click', () => void clearWebdavConfig());
  $('webdavHistoryBtn')?.addEventListener('click', () => void loadWebdavHistory());
  $('webdavPruneBtn')?.addEventListener('click', () => void pruneWebdavHistory());
  $('webdavTestBtn')?.addEventListener('click', () => void testWebdavConnection());
  bindBackupProviderEvents('localdir');
  bindBackupProviderEvents('s3');
  $('savedViewsSelect')?.addEventListener('change', () => applySavedView($('savedViewsSelect').value));
  $('saveViewBtn')?.addEventListener('click', () => void saveCurrentView());
  $('deleteViewBtn')?.addEventListener('click', () => void deleteCurrentView());
  $('activityClearBtn')?.addEventListener('click', () => void clearActivity());
  $('entryAddCustomField')?.addEventListener('click', () => addCustomFieldRow());
  $('entryAddAttachment')?.addEventListener('click', () => $('entryAttachmentInput')?.click());
  $('entryAttachmentInput')?.addEventListener('change', () => {
    const input = $('entryAttachmentInput');
    void addEntryAttachments(input.files).then(() => {
      input.value = '';
    });
  });
  $('attachmentsClose')?.addEventListener('click', () => $('attachmentsDialog')?.close());
  $('entryKind')?.addEventListener('change', () => syncEntryKind());
  $('onboardingDoneBtn')?.addEventListener('click', () =>
    void saveSettings({ onboardingDone: true }),
  );
  $('copySiteClose')?.addEventListener('click', () => $('copySiteDialog')?.close());
  $('copySiteCancel')?.addEventListener('click', () => $('copySiteDialog')?.close());
  $('copySiteConfirm')?.addEventListener('click', () => void confirmCopySite());
  const autoRanges = {
    webdavAutoBackupHours: [1, 168, 24],
    webdavKeepCopies: [0, 200, 10],
    webdavArchiveDays: [0, 3650, 0],
  };
  for (const [id, [min, max, fallback]] of Object.entries(autoRanges)) {
    $(id)?.addEventListener('change', () => {
      const raw = Number($(id).value);
      const value = Number.isFinite(raw)
        ? Math.max(min, Math.min(max, Math.round(raw)))
        : fallback;
      $(id).value = String(value);
      void saveWebdavAutoSettings({ [id]: value });
    });
  }
  $('syncNowBtn')?.addEventListener('click', () => void syncNow());
  $('syncRefreshBtn')?.addEventListener('click', () => void refreshSyncCenter({ forceProbe: true }));
  $('syncKeepRemoteBtn')?.addEventListener('click', () => void resolveSyncConflict('remote'));
  $('syncKeepLocalBtn')?.addEventListener('click', () => void resolveSyncConflict('local'));
  $('syncRestoreSnapshotBtn')?.addEventListener('click', () => void restoreWebdavSnapshot());

  $('shareEntryList')?.addEventListener('change', (event) => {
    const input = event.target.closest?.('input[data-share-id]');
    if (!input) return;
    if (input.checked) state.shareSelected.add(input.dataset.shareId);
    else state.shareSelected.delete(input.dataset.shareId);
    updateShareSelectionUi();
  });
  $('shareSearch')?.addEventListener('input', (event) => {
    state.shareFilter = event.target.value;
    renderShareEntries();
  });
  $('shareSelectAllBtn')?.addEventListener('click', () => {
    const inputs = [...document.querySelectorAll('#shareEntryList input[data-share-id]')];
    const allChecked = inputs.length > 0 && inputs.every((input) => input.checked);
    for (const input of inputs) {
      input.checked = !allChecked;
      if (input.checked) state.shareSelected.add(input.dataset.shareId);
      else state.shareSelected.delete(input.dataset.shareId);
    }
    updateShareSelectionUi();
  });
  $('shareExportBtn')?.addEventListener('click', () => void exportShare());
  $('shareImportBtn')?.addEventListener('click', () => void importShare());
  $('shareFile')?.addEventListener('change', () => void detectShareKeyFile());

  $('travelEntryList')?.addEventListener('change', (event) => {
    const input = event.target.closest?.('input[data-travel-id]');
    if (!input) return;
    if (input.checked) state.travelHidden.add(input.dataset.travelId);
    else state.travelHidden.delete(input.dataset.travelId);
  });
  $('travelSelectAllBtn')?.addEventListener('click', () => {
    const inputs = [...document.querySelectorAll('#travelEntryList input[data-travel-id]')];
    const allChecked = inputs.length > 0 && inputs.every((input) => input.checked);
    for (const input of inputs) {
      input.checked = !allChecked;
      if (input.checked) state.travelHidden.add(input.dataset.travelId);
      else state.travelHidden.delete(input.dataset.travelId);
    }
  });
  $('travelSaveBtn')?.addEventListener('click', () => void saveTravel());
  $('travelDisableBtn')?.addEventListener('click', () => void disableTravelMode());

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'SV_SYNC_CHANGED' && message.sync && !state.locked) {
      renderSyncCenter(message.sync);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) {
      settingsEpoch += 1;
      state.settings = { ...state.settings, ...changes.settings.newValue };
      applySettings();
      return;
    }
    if (area !== 'session' || !changes.session) return;
    const value = changes.session.newValue;
    if (value?.keyJwk) {
      if (state.locked || !state.loaded) {
        hideGate();
        void loadAll();
      }
    } else if (state.initialized) {
      showGate('unlock');
    }
  });
}

async function bootstrap() {
  installI18n(document.body);
  installPrivacyShield();
  arrangeSettingsSections();
  enhanceFilePickers();
  bindEvents();
  const initial = parseHash(location.hash);
  selectSection(initial.section, initial.tab);
  window.addEventListener('hashchange', () => {
    const next = parseHash(location.hash);
    if (next.section !== state.section || (next.tab && next.tab !== state.tabs[next.section])) {
      selectSection(next.section, next.tab);
    }
  });
  await loadSettings();
  if (isEnglish()) {
    await loadI18nDictionary();
    applyI18n(document.body);
  }

  const status = await send('SV_GET_STATUS');
  if (!status.ok) {
    showGate('unlock');
    setError($('gateError'), status.error || '无法读取密码库状态');
    return;
  }

  state.initialized = Boolean(status.initialized);
  state.locked = Boolean(status.locked);
  updateLockUi();

  if (!state.initialized) {
    showGate('setup');
    return;
  }

  if (state.locked) {
    showGate('unlock');
    return;
  }

  hideGate();
  await loadAll();
  const editMatch = /(?:^#|&)edit=([^&]+)/.exec(location.hash || '');
  if (editMatch) {
    const editId = decodeURIComponent(editMatch[1]);
    if (state.entries.some((item) => item.id === editId)) await openEntryDialog(editId);
  }
}

void bootstrap();
