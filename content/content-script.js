/**
 * content-script.js
 * ChatFlow content script for WhatsApp Web and Facebook Messenger.
 * Runs on https://web.whatsapp.com/*, https://www.messenger.com/*, https://www.facebook.com/messages/*
 * MV3 content scripts dynamically import scanner modules via chrome.runtime.getURL.
 * READ-ONLY: never sends messages, never clicks chats, never modifies user content.
 *
 * Scan protocol (the panel drives every transition; nothing starts counting on its own):
 *   LOAD_HISTORY   -> Phase 1 (loads history, no counting). Responds when Phase 1 ends ("ready").
 *   STOP_LOADING   -> ends Phase 1 early (goes to "ready", never counts)
 *   START_READING  -> Phase 2 + 3 (the ONLY pass that counts). Responds with the result.
 *   CANCEL_SCAN    -> discards everything
 *   SESSION_STATUS -> { state } so the panel can detect reloads/resets
 */

(() => {
  // Active scan session (persists between "Ready to scan" and "Start scan")
  let session = null;
  let scannerModule = null;

  const BUSY_STATES = new Set(['loading', 'reading', 'verifying', 'preparing']);

  function getContentScriptVersion() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getManifest === 'function') {
        const v = chrome.runtime.getManifest()?.version;
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
    } catch (_) {}
    if (scannerModule && typeof scannerModule.APP_VERSION === 'string') {
      return scannerModule.APP_VERSION;
    }
    return '';
  }

  function hasExpectedVersionMismatch(msg) {
    if (!msg || !msg.expectedVersion) return false;
    const current = getContentScriptVersion();
    return Boolean(current && msg.expectedVersion !== current);
  }

  async function loadScanner() {
    if (!scannerModule) {
      scannerModule = await import(chrome.runtime.getURL('content/scanner.js'));
    }
    return scannerModule;
  }

  function sendProgress(payload) {
    chrome.runtime.sendMessage({ type: 'SCAN_PROGRESS', payload }).catch(() => {});
  }

  function discardSession() {
    if (session) {
      try { session.cancel(); } catch (_) {}
    }
    session = null;
  }

  // ─── Message Router ──────────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case 'PING':
        sendResponse({ ok: true, version: getContentScriptVersion(), url: location.href });
        break;

      case 'LOAD_HISTORY':
        if (hasExpectedVersionMismatch(msg)) {
          sendResponse({
            ok: false,
            versionMismatch: true,
            contentVersion: getContentScriptVersion(),
            error: 'ChatFlow was updated. Reload this chat tab to finish updating.'
          });
          break;
        }
        handleLoadHistory(sendResponse, msg.options || {});
        return true; // async

      case 'START_SCAN':
        if (hasExpectedVersionMismatch(msg)) {
          sendResponse({
            ok: false,
            versionMismatch: true,
            contentVersion: getContentScriptVersion(),
            error: 'ChatFlow was updated. Reload this chat tab to finish updating.'
          });
          break;
        }
        handleLegacyStartScan(msg.options || {}, sendResponse);
        return true; // async

      case 'STOP_LOADING':
      case 'FINALIZE_SCAN': // legacy alias: no longer starts counting
        handleStopLoading(sendResponse);
        return true; // async

      case 'START_READING':
        if (hasExpectedVersionMismatch(msg)) {
          sendResponse({
            ok: false,
            versionMismatch: true,
            contentVersion: getContentScriptVersion(),
            error: 'ChatFlow was updated. Reload this chat tab to finish updating.'
          });
          break;
        }
        handleStartReading(msg.options || {}, sendResponse);
        return true; // async

      case 'CANCEL_SCAN':
        discardSession();
        sendResponse({ ok: true });
        break;

      case 'SESSION_STATUS':
        sendResponse({ ok: true, version: getContentScriptVersion(), state: session ? session.state : 'none', url: location.origin });
        break;

      case 'SET_DEBUG':
        try { window.__CHATFLOW_DEBUG__ = Boolean(msg.enabled); } catch (_) {}
        sendResponse({ ok: true });
        break;

      case 'GET_CHAT_INFO':
        handleGetChatInfo(sendResponse);
        return true; // async

      case 'RUN_HEALTHCHECK':
        handleHealthCheck(sendResponse);
        return true; // async

      case 'VERIFY_SCAN':
        handleVerifyScan(msg.masterList, sendResponse);
        return true; // async

      case 'VERIFY_NOW':
        if (hasExpectedVersionMismatch(msg)) {
          sendResponse({
            ok: false,
            versionMismatch: true,
            contentVersion: getContentScriptVersion(),
            error: 'ChatFlow was updated. Reload this chat tab to finish updating.'
          });
          break;
        }
        handleVerifyNow(msg.payload || {}, sendResponse);
        return true; // async

      default:
        sendResponse({ error: 'Unknown message type' });
    }
  });

  // ─── Handlers ────────────────────────────────────────────────────────────────

  async function handleLoadHistory(sendResponse, options = {}) {
    try {
      if (typeof options.debug === 'boolean') {
        try { window.__CHATFLOW_DEBUG__ = options.debug; } catch (_) {}
      }
      const mod = await loadScanner();
      if (!session || session.cancelled || session.state === 'done') {
        session = mod.createSession(sendProgress);
      }
      if (BUSY_STATES.has(session.state)) {
        if (session.state === 'loading') {
          try { session.stopLoading(); } catch (_) {}
        } else {
          sendResponse({ ok: false, error: 'A scan step is already running.' });
          return;
        }
      }
      const mySession = session;
      const info = await mySession.loadHistory(options);
      sendResponse({
        ok: true,
        state: 'ready',
        ...info,
        chatName: mySession.chatName,
        platform: mySession.adapter?.name,
        detectedMyName: info.detectedMyName || mySession.profileName || null
      });
    } catch (err) {
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    }
  }

  async function handleStopLoading(sendResponse) {
    try {
      if (session) {
        const snap = session.stopLoading();
        sendResponse({
          ok: true,
          status: 'phase1_stopped',
          state: 'ready',
          ...snap,
          chatName: session.chatName,
          platform: session.adapter?.name,
          detectedMyName: snap.detectedMyName || session.profileName || null
        });
        return;
      }
      // If STOP_LOADING arrived when no active session existed, create a passive ready session
      const mod = await loadScanner();
      session = mod.createSession(sendProgress);
      session._init();
      session.beginningReached = false;
      session.endReason = 'user_stop';
      session._enterReady();
      const readySnap = session.readySnapshot();
      sendResponse({
        ok: true,
        status: 'phase1_stopped',
        state: 'ready',
        ...readySnap,
        chatName: session.chatName,
        platform: session.adapter?.name,
        detectedMyName: readySnap.detectedMyName || session.profileName || null
      });
    } catch (err) {
      sendResponse({
        ok: true,
        status: 'phase1_stopped',
        state: 'ready',
        beginningReached: false,
        reason: 'user_stop',
        oldestDate: null,
        warning: err.message
      });
    }
  }

  async function handleStartReading(options, sendResponse) {
    try {
      const mod = await loadScanner();
      if (!session || session.cancelled) {
        session = mod.createSession(sendProgress);
        session._init();
        session.beginningReached = false;
        session.endReason = 'user_stop';
        session.state = 'ready';
      }
      if (session.state === 'loading') {
        session.stopLoading();
      }
      const mySession = session;
      const result = await mySession.startReading(options);
      session = null;
      sendResponse({ ok: true, payload: result });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    }
  }

  async function handleLegacyStartScan(options, sendResponse) {
    try {
      const mod = await loadScanner();
      if (!session || session.cancelled || session.state === 'done') {
        session = mod.createSession(sendProgress);
      }
      const mySession = session;
      await mySession.loadHistory();
      const result = await mySession.startReading(options);
      session = null;
      sendResponse({ ok: true, payload: result });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    }
  }

  async function handleVerifyScan(masterList, sendResponse) {
    try {
      const { getAdapter } = await import(chrome.runtime.getURL('content/adapters/index.js'));
      const adapter = getAdapter(window.location.href);
      if (!adapter) {
        sendResponse({ ok: false, error: 'Unsupported platform' });
        return;
      }
      const container = adapter.getScrollContainer(document);
      if (!container) {
        sendResponse({ ok: false, error: 'Scroll container not found' });
        return;
      }
      const { verifyScan } = await import(chrome.runtime.getURL('content/scanner.js'));
      const result = await verifyScan(container, masterList);
      sendResponse({ ok: true, result });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  }

  async function handleVerifyNow(payload, sendResponse) {
    try {
      const mod = await loadScanner();
      if (session && BUSY_STATES.has(session.state)) {
        sendResponse({ ok: false, error: 'A scan step is already running.' });
        return;
      }
      session = mod.createSession(sendProgress);
      const mySession = session;
      const result = await mySession.runOnDemandVerification(payload);
      session = null;
      sendResponse({ ok: true, payload: result });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err?.message || 'Verification failed' });
      }
    }
  }

  async function handleGetChatInfo(sendResponse) {
    try {
      const { getAdapter } = await import(chrome.runtime.getURL('content/adapters/index.js'));
      const adapter = getAdapter(window.location.href);
      if (!adapter) {
        sendResponse({ ok: true, hasOpenChat: false, chatName: '', platform: null, detectedMyName: null });
        return;
      }
      const hasOpenChat = adapter.name === 'WhatsApp'
        ? Boolean(document.querySelector('#main'))
        : Boolean(
          adapter.getScrollContainer(document) ||
          document.querySelector('div[role="main"] header, div[role="main"] [role="row"], div[role="main"] [role="gridcell"]')
        );
      const chatName = hasOpenChat ? (adapter.getChatName(document) || '') : '';
      const detectedMyName = (hasOpenChat && typeof adapter.detectMyProfileName === 'function')
        ? (adapter.detectMyProfileName(document) || null)
        : null;
      sendResponse({ ok: true, hasOpenChat, chatName, platform: adapter.name, detectedMyName });
    } catch (err) {
      sendResponse({ ok: false, hasOpenChat: false, chatName: '', error: err?.message || 'Failed to read chat info' });
    }
  }

  async function handleHealthCheck(sendResponse) {
    try {
      const { getAdapter } = await import(chrome.runtime.getURL('content/adapters/index.js'));
      const adapter = getAdapter(window.location.href);
      if (!adapter) {
        sendResponse({ ok: false, error: 'Unsupported platform' });
        return;
      }
      const health = adapter.healthCheck(document);
      const chatName = adapter.getChatName(document);
      sendResponse({ ok: true, health, chatName, platform: adapter.name });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  }

  // ─── Instant Chat Switch & Rename Observer ─────────────────────────────────
  let lastReportedChatName = '';
  let switchDebounceTimer = null;
  let headerObserver = null;
  let observedHeaderEl = null;
  let bootstrapObserver = null;
  let lastBootstrapCheckAt = 0;

  function findChatHeaderTarget() {
    return document.querySelector('#main header') ||
      document.querySelector('div[role="main"] header') ||
      document.querySelector('div[role="main"]');
  }

  function disconnectBootstrapObserver() {
    if (bootstrapObserver) {
      bootstrapObserver.disconnect();
      bootstrapObserver = null;
    }
  }

  function attachHeaderObserver() {
    const target = findChatHeaderTarget();
    if (target) {
      disconnectBootstrapObserver();
      if (observedHeaderEl !== target) {
        if (headerObserver) headerObserver.disconnect();
        observedHeaderEl = target;
        headerObserver = new MutationObserver(notifyChatChange);
        headerObserver.observe(target, { childList: true, characterData: true, subtree: true });
      }
      return;
    }

    if (headerObserver) {
      headerObserver.disconnect();
      headerObserver = null;
      observedHeaderEl = null;
    }

    if (!bootstrapObserver && document.body) {
      bootstrapObserver = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastBootstrapCheckAt < 1000) return;
        lastBootstrapCheckAt = now;
        if (findChatHeaderTarget()) {
          attachHeaderObserver();
          notifyChatChange();
        }
      });
      bootstrapObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  function notifyChatChange() {
    attachHeaderObserver();
    // Never interrupt an active step. In "Ready to scan" a chat switch resets to idle.
    if (session && BUSY_STATES.has(session.state)) return;
    if (switchDebounceTimer) clearTimeout(switchDebounceTimer);

    switchDebounceTimer = setTimeout(async () => {
      try {
        const { getAdapter } = await import(chrome.runtime.getURL('content/adapters/index.js'));
        const adapter = getAdapter(window.location.href);
        if (!adapter) return;

        const currentName = adapter.getChatName(document);
        if (currentName &&
            currentName !== lastReportedChatName &&
            currentName !== 'Messenger chat' &&
            currentName !== 'WhatsApp chat' &&
            currentName !== 'Unknown Chat') {
          const switched = lastReportedChatName !== '';
          lastReportedChatName = currentName;
          if (switched && session && session.state === 'ready' && session.chatName !== currentName) {
            discardSession();
          }
          chrome.runtime.sendMessage({
            type: 'CHAT_CHANGED',
            payload: { chatName: currentName, platform: adapter.name }
          }).catch(() => {});
        }
      } catch (_) {}
    }, 280);
  }

  window.addEventListener('popstate', notifyChatChange);
  window.addEventListener('hashchange', notifyChatChange);

  // Observe title element for conversation navigation / rename
  const titleEl = document.querySelector('title');
  if (titleEl) {
    new MutationObserver(notifyChatChange).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }

  attachHeaderObserver();

  // ─── Global Error Capture (extension-origin only) ──────────────────────────
  let lastReportedErrorAt = 0;
  function getExtensionUrlPrefix() {
    try {
      return (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function')
        ? chrome.runtime.getURL('')
        : '';
    } catch (_) {
      return '';
    }
  }

  function isExtensionErrorEvent(step, event) {
    const extPrefix = getExtensionUrlPrefix();
    if (!extPrefix) return true;
    if (step === 'window.onerror') {
      if (event?.filename && event.filename.startsWith(extPrefix)) return true;
      return !event?.filename && String(event?.error?.stack || '').includes(extPrefix);
    }
    if (step === 'unhandledrejection') {
      return String(event?.reason?.stack || '').includes(extPrefix);
    }
    return true;
  }

  function reportContentScriptError(step, errOrEvent) {
    if (!isExtensionErrorEvent(step, errOrEvent)) return;
    const now = Date.now();
    if (now - lastReportedErrorAt < 500) return;
    lastReportedErrorAt = now;
    try {
      const errObj = errOrEvent?.error || errOrEvent?.reason || errOrEvent;
      const message = errObj?.message || errOrEvent?.message || String(errObj || 'Unknown content script error');
      const stack = errObj?.stack || (errOrEvent?.filename ? `${errOrEvent.filename}:${errOrEvent.lineno}:${errOrEvent.colno}` : '');
      chrome.runtime.sendMessage({
        type: 'RUNTIME_ERROR',
        payload: {
          source: 'content-script',
          step,
          message,
          stack,
          url: typeof location !== 'undefined' ? location.origin : ''
        }
      }).catch(() => {});
    } catch (_) {}
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('error', (event) => {
      reportContentScriptError('window.onerror', event);
    });
    window.addEventListener('unhandledrejection', (event) => {
      reportContentScriptError('unhandledrejection', event);
    });
  }
})();
