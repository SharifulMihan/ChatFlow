/**
 * service-worker.js
 * Background service worker for ChatFlow (MV3).
 * Handles side panel opening, toolbar icon switching, and session message storage.
 * Completely local — zero external network calls.
 */

import { buildStats } from '../lib/transcript.js';
import { isBlockedUiName } from '../content/selectors.js';
import { getExtensionVersion } from '../src/version.js';

const MAX_SESSION_CACHE_BYTES = 8.5 * 1024 * 1024;

export const OBSOLETE_STORAGE_KEYS = [
  'chatflow_legacy_options',
  'chatflow_always_verify',
  'chatflow_old_cache'
];

const VERSION_MIGRATIONS = [
  {
    id: 'normalize-settings-and-prune-legacy',
    run: (data, patch, removeKeys) => {
      // Force "Group messages by sender" OFF by default across updates
      if (data.chatflow_group_by_sender !== false) {
        patch.chatflow_group_by_sender = false;
      }

      // Preserve user's saved display name unless it was an accidentally captured UI label
      if (typeof data.chatflow_my_name === 'string' && isBlockedUiName(data.chatflow_my_name)) {
        patch.chatflow_my_name = '';
      }
      if (data.chatflow_my_name_by_platform && typeof data.chatflow_my_name_by_platform === 'object') {
        const cleanedMap = { ...data.chatflow_my_name_by_platform };
        let changed = false;
        for (const [k, v] of Object.entries(cleanedMap)) {
          if (typeof v === 'string' && isBlockedUiName(v)) {
            cleanedMap[k] = '';
            changed = true;
          }
        }
        if (changed) patch.chatflow_my_name_by_platform = cleanedMap;
      }

      for (const obsoleteKey of OBSOLETE_STORAGE_KEYS) {
        if (obsoleteKey in data) removeKeys.push(obsoleteKey);
      }
    }
  }
];

function storageLocalGet(keys) {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) {
    return Promise.resolve({});
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = chrome.storage.local.get(keys, (res) => {
        if (chrome.runtime?.lastError) {
          resolve({});
          return;
        }
        resolve(res || {});
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((res) => resolve(res || {})).catch(() => resolve({}));
      }
    } catch (_) {
      resolve({});
    }
  });
}

function storageLocalSet(patch) {
  if (!patch || Object.keys(patch).length === 0) return Promise.resolve();
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = chrome.storage.local.set(patch, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message || 'Storage set failed'));
          return;
        }
        resolve();
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve).catch(reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

function storageLocalRemove(keys) {
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [keys].filter(Boolean);
  if (list.length === 0) return Promise.resolve();
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.remove) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = chrome.storage.local.remove(list, () => {
        void chrome.runtime?.lastError;
        resolve();
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve).catch(() => resolve());
      }
    } catch (_) {
      resolve();
    }
  });
}

/**
 * Run keyed storage migrations on extension install, update, or startup.
 * Never throws so broken storage cannot block the side panel or scans.
 */
export async function runVersionMigrations({
  previousVersion = null,
  currentVersion = getExtensionVersion(),
  reason = 'startup'
} = {}) {
  try {
    const keysToRead = [
      'chatflow_schema_version',
      'chatflow_my_name',
      'chatflow_my_name_by_platform',
      'chatflow_chat_prefs',
      'chatflow_theme',
      'chatflow_auto_start',
      'chatflow_thorough_scan',
      'chatflow_hide_ready_tip',
      'chatflow_group_by_sender',
      ...OBSOLETE_STORAGE_KEYS
    ];
    const data = await storageLocalGet(keysToRead);
    const patch = {};
    const removeKeys = [];

    for (const step of VERSION_MIGRATIONS) {
      step.run(data, patch, removeKeys, { previousVersion, currentVersion, reason });
    }

    if (data.chatflow_schema_version !== currentVersion) {
      patch.chatflow_schema_version = currentVersion;
    }

    if (Object.keys(patch).length > 0) {
      await storageLocalSet(patch);
    }
    if (removeKeys.length > 0) {
      await storageLocalRemove(removeKeys);
    }

    return {
      ok: true,
      currentVersion,
      previousVersion,
      updatedKeys: Object.keys(patch),
      removedKeys: removeKeys
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      previousVersion,
      error: err?.message || String(err)
    };
  }
}

export const SESSION_FIELD_KEYS = ['messages', 'chatName', 'platform', 'stats'];

export function getTabSessionKey(tabId, key) {
  return tabId != null ? `tab_${tabId}_${key}` : key;
}

export function getTabSessionKeys(tabId, keys = SESSION_FIELD_KEYS) {
  return keys.map(k => getTabSessionKey(tabId, k));
}

export function clearTabSession(tabId, storageSession = (typeof chrome !== 'undefined' ? chrome.storage?.session : null)) {
  if (!storageSession) return Promise.resolve();
  try {
    if (tabId != null && typeof storageSession.remove === 'function') {
      const p = storageSession.remove(getTabSessionKeys(tabId));
      return p && typeof p.then === 'function' ? p.catch(() => {}) : Promise.resolve();
    }
    if (tabId == null && typeof storageSession.clear === 'function') {
      const p = storageSession.clear();
      return p && typeof p.then === 'function' ? p.catch(() => {}) : Promise.resolve();
    }
  } catch (_) {}
  return Promise.resolve();
}

export function configureDefaultSidePanel(sidePanelApi = (typeof chrome !== 'undefined' ? chrome.sidePanel : null)) {
  if (!sidePanelApi) return;
  try {
    sidePanelApi.setPanelBehavior?.({ openPanelOnActionClick: false })?.catch?.(() => {});
  } catch (_) {}
  try {
    sidePanelApi.setOptions?.({ enabled: false })?.catch?.(() => {});
  } catch (_) {}
}

export function openSidePanelForTab(tab, sidePanelApi = (typeof chrome !== 'undefined' ? chrome.sidePanel : null)) {
  if (!tab?.id || !sidePanelApi) return false;
  const tabId = tab.id;
  try {
    // Keep setOptions and open synchronous inside the click user gesture (no await between them)
    sidePanelApi.setOptions?.({
      tabId,
      path: `sidepanel/index.html?tabId=${tabId}`,
      enabled: true
    })?.catch?.(() => {});
  } catch (_) {}
  try {
    sidePanelApi.open?.({ tabId })?.catch?.(() => {});
  } catch (_) {}
  return true;
}

export async function handleInstalled(details = {}) {
  const reason = details?.reason || 'install';
  const previousVersion = details?.previousVersion || null;
  const currentVersion = getExtensionVersion();

  configureDefaultSidePanel();
  const migrationResult = await runVersionMigrations({ previousVersion, currentVersion, reason });

  try {
    if (reason === 'update' && previousVersion && previousVersion !== currentVersion) {
      await storageLocalSet({
        chatflow_update_notice: {
          updatedFrom: previousVersion,
          updatedTo: currentVersion,
          dismissed: false,
          updatedAt: new Date().toISOString()
        }
      });
    } else if (reason === 'install') {
      await storageLocalRemove(['chatflow_update_notice', 'chatflow_dismissed_whats_new_version']);
    }
  } catch (_) {}

  return {
    ok: true,
    reason,
    previousVersion,
    currentVersion,
    migrationResult
  };
}

const IS_SERVICE_WORKER_CONTEXT = typeof chrome !== 'undefined' && typeof window === 'undefined';

if (IS_SERVICE_WORKER_CONTEXT) {
  configureDefaultSidePanel();
}

if (IS_SERVICE_WORKER_CONTEXT && chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener((details) => {
    handleInstalled(details).catch(() => {});
  });
}

// Open per-tab isolated side panel when extension action icon is clicked (no await to preserve user gesture)
if (IS_SERVICE_WORKER_CONTEXT && chrome.action?.onClicked) {
  chrome.action.onClicked.addListener((tab) => {
    openSidePanelForTab(tab);
  });
}

// ─── Toolbar Icon Synchronization ─────────────────────────────────────────────

async function syncToolbarIcon(tabId) {
  if (!tabId || typeof chrome === 'undefined' || !chrome.tabs) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = (tab?.url || '').toLowerCase();

    let folder = 'icons/neutral';
    if (url.includes('web.whatsapp.com')) {
      folder = 'icons/whatsapp';
    } else if (url.includes('messenger.com') || url.includes('facebook.com/messages')) {
      folder = 'icons/messenger';
    }

    chrome.action?.setIcon?.({
      tabId,
      path: {
        16: `/${folder}/icon16.png`,
        32: `/${folder}/icon32.png`,
        48: `/${folder}/icon48.png`,
        128: `/${folder}/icon128.png`
      }
    }).catch(() => {});
  } catch (_) {}
}

if (IS_SERVICE_WORKER_CONTEXT && chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(({ tabId }) => syncToolbarIcon(tabId));
}
if (IS_SERVICE_WORKER_CONTEXT && chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url || changeInfo.status === 'complete') {
      syncToolbarIcon(tabId);
    }
  });
}
if (IS_SERVICE_WORKER_CONTEXT && chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabSession(tabId);
  });
}

export function handleKeepAlivePort(port) {
  if (!port || port.name !== 'chatflow-scan-keepalive') return;
  const timers = new Map();

  port.onMessage?.addListener?.((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'PING') {
      try { port.postMessage({ type: 'PONG' }); } catch (_) {}
      return;
    }
    if (msg.type === 'SLEEP' && msg.id != null) {
      const delay = Math.min(30000, Math.max(0, Number(msg.ms) || 0));
      if (timers.has(msg.id)) {
        clearTimeout(timers.get(msg.id));
        timers.delete(msg.id);
      }
      const t = setTimeout(() => {
        timers.delete(msg.id);
        try { port.postMessage({ type: 'SLEEP_DONE', id: msg.id }); } catch (_) {}
      }, delay);
      timers.set(msg.id, t);
      return;
    }
    if (msg.type === 'CANCEL_SLEEP' && msg.id != null) {
      if (timers.has(msg.id)) {
        clearTimeout(timers.get(msg.id));
        timers.delete(msg.id);
      }
    }
  });

  port.onDisconnect?.addListener?.(() => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  });
}

if (IS_SERVICE_WORKER_CONTEXT && chrome.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener(handleKeepAlivePort);
}

// ─── Message Router ──────────────────────────────────────────────────────────

if (IS_SERVICE_WORKER_CONTEXT && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'SCAN_PROGRESS':
      case 'SCAN_FINISHED':
      case 'CHAT_CHANGED':
        // Direct runtime messages from content scripts already reach the open side panel.
        sendResponse({ ok: true });
        break;

      case 'SCAN_COMPLETE': {
        const tabId = msg.payload?.tabId ?? _sender?.tab?.id ?? null;
        const payload = tabId != null ? { ...(msg.payload || {}), tabId } : msg.payload;
        handleScanComplete(payload, sendResponse);
        return true;
      }

      case 'CLEAR_SESSION': {
        const tabId = msg.tabId ?? _sender?.tab?.id ?? null;
        if (tabId != null && typeof chrome.storage.session.remove === 'function') {
          chrome.storage.session.remove(getTabSessionKeys(tabId), () => sendResponse({ ok: true }));
        } else {
          chrome.storage.session.clear(() => sendResponse({ ok: true }));
        }
        return true;
      }

      case 'GET_SESSION': {
        const tabId = msg.tabId ?? _sender?.tab?.id ?? null;
        if (tabId != null) {
          const reqKeys = Array.isArray(msg.keys) && msg.keys.length > 0 ? msg.keys : SESSION_FIELD_KEYS;
          const prefixed = getTabSessionKeys(tabId, reqKeys);
          const prefix = `tab_${tabId}_`;
          chrome.storage.session.get(prefixed, (raw) => {
            const data = {};
            if (raw && typeof raw === 'object') {
              for (const k of reqKeys) {
                const pk = `${prefix}${k}`;
                if (pk in raw) data[k] = raw[pk];
              }
            }
            sendResponse({ ok: true, data });
          });
        } else {
          chrome.storage.session.get(msg.keys || null, (data) => sendResponse({ ok: true, data }));
        }
        return true;
      }

      case 'SET_SESSION': {
        const tabId = msg.tabId ?? _sender?.tab?.id ?? null;
        if (tabId != null && msg.data && typeof msg.data === 'object') {
          const prefixedData = {};
          for (const [k, v] of Object.entries(msg.data)) {
            prefixedData[getTabSessionKey(tabId, k)] = v;
          }
          chrome.storage.session.set(prefixedData, () => sendResponse({ ok: true }));
        } else {
          chrome.storage.session.set(msg.data, () => sendResponse({ ok: true }));
        }
        return true;
      }

      case 'RUNTIME_ERROR':
        sendResponse({ ok: true });
        break;

      default:
        sendResponse({ error: 'Unknown message type: ' + msg?.type });
    }
  });
}

function compactMessageForSession(m) {
  return {
    id: m.id,
    domId: m.domId ?? null,
    timestamp: m.timestamp ? (m.timestamp instanceof Date ? m.timestamp.toISOString() : m.timestamp) : null,
    timestampApproximate: Boolean(m.timestampApproximate),
    sender: m.sender,
    senderRaw: m.senderRaw,
    text: m.text,
    type: m.type,
    ...(m.mediaDescription ? { mediaDescription: m.mediaDescription } : {}),
    ...(m.duration ? { duration: m.duration } : {}),
    ...(m.forwarded ? { forwarded: true } : {}),
    ...(m.incomplete ? { incomplete: true } : {}),
    replyTo: m.replyTo ?? null,
    isOutgoing: Boolean(m.isOutgoing),
    isMe: Boolean(m.isMe),
    ...(m.side ? { side: m.side } : {}),
    ...(m.isEdited ? { isEdited: true } : {}),
    reactions: Array.isArray(m.reactions) ? m.reactions : []
  };
}

export async function handleScanComplete(payload = {}, sendResponse = () => {}) {
  const stepErrors = [];
  const record = (step, err) => {
    stepErrors.push({
      step,
      message: err?.message || String(err),
      stack: err?.stack || ''
    });
  };

  try {
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    const {
      messages: rawMessages,
      chatName,
      platform = 'WhatsApp',
      isPartial = false,
      oldestTimestamp = null,
      integrity = null,
      chatType = null,
      tabId = null
    } = safePayload;

    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      const res = {
        ok: false,
        error: 'No messages could be extracted from this conversation.',
        stepErrors: [{ step: 'validate_messages', message: 'Empty or missing messages array', stack: '' }]
      };
      sendResponse(res);
      return res;
    }

    const messages = rawMessages.map(m => ({
      ...(m && typeof m === 'object' ? m : {}),
      timestamp: m?.timestamp ? new Date(m.timestamp) : null
    }));

    let stats;
    try {
      stats = buildStats(messages, chatName, platform);
      stats.isPartial = isPartial;
      stats.oldestTimestamp = oldestTimestamp;
      stats.integrity = integrity;
      stats.chatType = chatType;
    } catch (err) {
      record('service_worker_build_stats', err);
      stats = {
        chatName: chatName || 'Conversation',
        platform,
        totalMessages: messages.length,
        dateRange: { start: null, end: null },
        senderCounts: {},
        typeCounts: {},
        isPartial,
        oldestTimestamp,
        integrity,
        chatType
      };
    }

    let sessionCached = false;
    let sessionCacheSkippedReason = null;
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.session?.set) {
        const compactedJson = JSON.stringify(messages.map(compactMessageForSession));
        const statsJson = JSON.stringify(stats);
        const estimatedBytes = compactedJson.length + statsJson.length + String(chatName || '').length + String(platform || '').length + 256;

        if (estimatedBytes > MAX_SESSION_CACHE_BYTES) {
          sessionCached = false;
          sessionCacheSkippedReason = 'payload_exceeds_session_quota';
          if (tabId != null && typeof chrome.storage.session.remove === 'function') {
            await clearTabSession(tabId, chrome.storage.session);
          } else if (chrome.storage.session.clear) {
            await chrome.storage.session.clear().catch(() => {});
          }
        } else {
          const entry = {
            [getTabSessionKey(tabId, 'messages')]: compactedJson,
            [getTabSessionKey(tabId, 'chatName')]: chatName,
            [getTabSessionKey(tabId, 'platform')]: platform,
            [getTabSessionKey(tabId, 'stats')]: statsJson
          };
          await chrome.storage.session.set(entry);
          sessionCached = true;
        }
      }
    } catch (err) {
      const errMsg = err?.message || String(err);
      if (/quota/i.test(errMsg)) {
        sessionCached = false;
        sessionCacheSkippedReason = 'payload_exceeds_session_quota';
      } else {
        record('service_worker_storage_save', err);
      }
    }

    const res = {
      ok: true,
      stats,
      sessionCached,
      ...(sessionCacheSkippedReason ? { sessionCacheSkippedReason } : {}),
      stepErrors
    };
    sendResponse(res);
    return res;
  } catch (err) {
    const res = {
      ok: false,
      error: err?.message || String(err),
      stack: err?.stack || '',
      stepErrors
    };
    sendResponse(res);
    return res;
  }
}
