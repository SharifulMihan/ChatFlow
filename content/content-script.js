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
  let lastProgressSnapshot = null;
  let lastReadySnapshot = null;
  let lastCompletedPayload = null;

  // Keepalive port to MV3 Service Worker for unthrottled timers while tab is hidden
  let keepAlivePort = null;
  let keepAliveRefCount = 0;
  let nextSleepId = 1;
  const pendingSleeps = new Map();

  function settlePendingSleep(id) {
    const entry = pendingSleeps.get(id);
    if (!entry) return;
    pendingSleeps.delete(id);
    if (entry.fallbackTimer) clearTimeout(entry.fallbackTimer);
    if (entry.sig && entry.onAbort && typeof entry.sig.removeEventListener === 'function') {
      try { entry.sig.removeEventListener('abort', entry.onAbort); } catch (_) {}
    }
    entry.resolve();
  }

  function acquireKeepAlivePort() {
    keepAliveRefCount++;
    if (keepAlivePort) return keepAlivePort;
    try {
      if (typeof chrome === 'undefined' || typeof chrome.runtime?.connect !== 'function') return null;
      const port = chrome.runtime.connect({ name: 'chatflow-scan-keepalive' });
      port.onMessage?.addListener?.((msg) => {
        if (msg?.type === 'SLEEP_DONE' && msg.id != null) {
          settlePendingSleep(msg.id);
        }
      });
      port.onDisconnect?.addListener?.(() => {
        if (keepAlivePort === port) keepAlivePort = null;
        for (const id of Array.from(pendingSleeps.keys())) {
          settlePendingSleep(id);
        }
      });
      keepAlivePort = port;
      return port;
    } catch (_) {
      return null;
    }
  }

  function releaseKeepAlivePort() {
    keepAliveRefCount = Math.max(0, keepAliveRefCount - 1);
    if (keepAliveRefCount > 0 || !keepAlivePort) return;
    const port = keepAlivePort;
    keepAlivePort = null;
    try { port.disconnect(); } catch (_) {}
    for (const id of Array.from(pendingSleeps.keys())) {
      settlePendingSleep(id);
    }
  }

  function backgroundAwareSleep(ms, signal = null, ctrl = null) {
    const sig = signal || ctrl?.signal || null;
    if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
      return Promise.resolve();
    }
    const delay = Math.max(0, Number(ms) || 0);
    const isHidden = typeof document !== 'undefined' && document.hidden === true;

    if (!isHidden || !keepAlivePort) {
      return new Promise(resolve => {
        let done = false;
        let timer = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          if (sig && typeof sig.removeEventListener === 'function') {
            try { sig.removeEventListener('abort', finish); } catch (_) {}
          }
          resolve();
        };
        if (sig && typeof sig.addEventListener === 'function') {
          try { sig.addEventListener('abort', finish, { once: true }); } catch (_) {}
        }
        timer = setTimeout(finish, delay);
        if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) finish();
      });
    }

    return new Promise(resolve => {
      const id = nextSleepId++;
      const onAbort = () => {
        try { keepAlivePort?.postMessage?.({ type: 'CANCEL_SLEEP', id }); } catch (_) {}
        settlePendingSleep(id);
      };
      const fallbackTimer = setTimeout(() => settlePendingSleep(id), Math.max(delay + 5000, 15000));
      pendingSleeps.set(id, { resolve, fallbackTimer, sig, onAbort });
      if (sig && typeof sig.addEventListener === 'function') {
        try { sig.addEventListener('abort', onAbort, { once: true }); } catch (_) {}
      }
      try {
        keepAlivePort.postMessage({ type: 'SLEEP', id, ms: delay });
      } catch (_) {
        settlePendingSleep(id);
      }
      if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) onAbort();
    });
  }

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
    lastProgressSnapshot = payload;
    if (payload?.phase === 'ready') {
      lastReadySnapshot = payload;
    }
    chrome.runtime.sendMessage({ type: 'SCAN_PROGRESS', payload }).catch(() => {});
  }

  async function persistAndBroadcastResult(result) {
    lastCompletedPayload = result;
    lastProgressSnapshot = { phase: 'done', count: result?.messages?.length || 0 };
    try {
      await chrome.runtime.sendMessage({ type: 'SCAN_COMPLETE', payload: result }).catch(() => {});
    } catch (_) {}
    try {
      chrome.runtime.sendMessage({ type: 'SCAN_FINISHED', payload: result }).catch(() => {});
    } catch (_) {}
  }

  function discardSession() {
    if (session) {
      try { session.cancel(); } catch (_) {}
    }
    session = null;
    lastProgressSnapshot = null;
    lastReadySnapshot = null;
    lastCompletedPayload = null;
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
        sendResponse({
          ok: true,
          version: getContentScriptVersion(),
          state: session ? session.state : 'none',
          url: location.origin,
          snapshot: lastProgressSnapshot,
          readySnapshot: lastReadySnapshot,
          hasCompletedResult: Boolean(lastCompletedPayload),
          completedChatName: lastCompletedPayload?.chatName || ''
        });
        break;

      case 'GET_LAST_RESULT':
        sendResponse({ ok: true, payload: lastCompletedPayload });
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
    acquireKeepAlivePort();
    try {
      if (typeof options.debug === 'boolean') {
        try { window.__CHATFLOW_DEBUG__ = options.debug; } catch (_) {}
      }
      lastCompletedPayload = null;
      const mod = await loadScanner();
      if (!session || session.cancelled || session.state === 'done') {
        session = mod.createSession(sendProgress, { sleep: backgroundAwareSleep });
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
      lastReadySnapshot = {
        ...info,
        chatName: mySession.chatName,
        platform: mySession.adapter?.name,
        detectedMyName: info.detectedMyName || mySession.profileName || null
      };

      // If autoStart is enabled and full history was reached, immediately run Phase 2+3 inside content script
      if (options.autoStart && info.beginningReached && !options.isLoadMore) {
        const result = await mySession.startReading(options);
        session = null;
        await persistAndBroadcastResult(result);
        sendResponse({
          ok: true,
          state: 'done',
          autoStarted: true,
          payload: result,
          alreadySaved: true
        });
        return;
      }

      sendResponse({
        ok: true,
        state: 'ready',
        ...lastReadySnapshot
      });
    } catch (err) {
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    } finally {
      releaseKeepAlivePort();
    }
  }

  async function handleStopLoading(sendResponse) {
    try {
      if (session) {
        const snap = session.stopLoading();
        lastReadySnapshot = {
          ...snap,
          chatName: session.chatName,
          platform: session.adapter?.name,
          detectedMyName: snap.detectedMyName || session.profileName || null
        };
        sendResponse({
          ok: true,
          status: 'phase1_stopped',
          state: 'ready',
          ...lastReadySnapshot
        });
        return;
      }
      // If STOP_LOADING arrived when no active session existed, create a passive ready session
      const mod = await loadScanner();
      session = mod.createSession(sendProgress, { sleep: backgroundAwareSleep });
      session._init();
      session.beginningReached = false;
      session.endReason = 'user_stop';
      session._enterReady();
      const readySnap = session.readySnapshot();
      lastReadySnapshot = {
        ...readySnap,
        chatName: session.chatName,
        platform: session.adapter?.name,
        detectedMyName: readySnap.detectedMyName || session.profileName || null
      };
      sendResponse({
        ok: true,
        status: 'phase1_stopped',
        state: 'ready',
        ...lastReadySnapshot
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
    acquireKeepAlivePort();
    try {
      const mod = await loadScanner();
      if (!session || session.cancelled) {
        session = mod.createSession(sendProgress, { sleep: backgroundAwareSleep });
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
      await persistAndBroadcastResult(result);
      sendResponse({ ok: true, payload: result, alreadySaved: true });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    } finally {
      releaseKeepAlivePort();
    }
  }

  async function handleLegacyStartScan(options, sendResponse) {
    acquireKeepAlivePort();
    try {
      const mod = await loadScanner();
      if (!session || session.cancelled || session.state === 'done') {
        session = mod.createSession(sendProgress, { sleep: backgroundAwareSleep });
      }
      const mySession = session;
      await mySession.loadHistory();
      const result = await mySession.startReading(options);
      session = null;
      await persistAndBroadcastResult(result);
      sendResponse({ ok: true, payload: result, alreadySaved: true });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err.message });
      }
    } finally {
      releaseKeepAlivePort();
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
    acquireKeepAlivePort();
    try {
      const mod = await loadScanner();
      if (session && BUSY_STATES.has(session.state)) {
        sendResponse({ ok: false, error: 'A scan step is already running.' });
        return;
      }
      session = mod.createSession(sendProgress, { sleep: backgroundAwareSleep });
      const mySession = session;
      const result = await mySession.runOnDemandVerification(payload);
      session = null;
      await persistAndBroadcastResult(result);
      sendResponse({ ok: true, payload: result, alreadySaved: true });
    } catch (err) {
      session = null;
      if (err.message === 'CANCELLED') {
        sendResponse({ ok: false, cancelled: true });
      } else {
        sendResponse({ ok: false, error: err?.message || 'Verification failed' });
      }
    } finally {
      releaseKeepAlivePort();
    }
  }

  async function handleGetChatInfo(sendResponse) {
    try {
      const adapter = await getCachedAdapter();
      if (!adapter) {
        sendResponse({ ok: true, hasOpenChat: false, chatName: '', platform: null, detectedMyName: null, chatKey: '' });
        return;
      }
      const snap = readCurrentChatSnapshot(adapter);
      if (snap.hasOpenChat && snap.chatName && !isPlaceholderChatName(snap.chatName)) {
        lastReportedKey = snap.chatKey;
      } else if (!snap.hasOpenChat) {
        lastReportedKey = snap.chatKey;
      }
      sendResponse({ ok: true, ...snap });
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
  let cachedAdapter = null;
  let lastReportedKey = '';
  let lastObservedHref = typeof location !== 'undefined' ? location.href : '';
  let switchDebounceTimer = null;
  let headerObserver = null;
  let observedHeaderEl = null;
  let mainHostObserver = null;
  let observedMainHost = null;
  let bootstrapObserver = null;
  let lastBootstrapCheckAt = 0;

  function isPlaceholderChatName(name) {
    return !name || name === 'Messenger chat' || name === 'WhatsApp chat' || name === 'Unknown Chat';
  }

  async function getCachedAdapter() {
    if (cachedAdapter && typeof cachedAdapter.detect === 'function' && cachedAdapter.detect(window.location.href)) {
      return cachedAdapter;
    }
    try {
      const { getAdapter } = await import(chrome.runtime.getURL('content/adapters/index.js'));
      cachedAdapter = getAdapter(window.location.href) || null;
      return cachedAdapter;
    } catch (_) {
      return null;
    }
  }

  function readCurrentChatSnapshot(adapter) {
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
    const chatKey = adapter.name === 'Messenger'
      ? `${adapter.name}|${hasOpenChat}|${location.pathname}|${chatName}`
      : `${adapter.name}|${hasOpenChat}|${chatName}`;
    return { hasOpenChat, chatName, platform: adapter.name, detectedMyName, chatKey };
  }

  function findMainContainerEl() {
    return document.querySelector('#main') || document.querySelector('div[role="main"]');
  }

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

  function attachChatObservers() {
    const mainEl = findMainContainerEl();
    const target = findChatHeaderTarget();

    // 1. Observe #main header (title, subtitle, attributes)
    if (target) {
      disconnectBootstrapObserver();
      if (observedHeaderEl !== target || !observedHeaderEl.isConnected) {
        if (headerObserver) headerObserver.disconnect();
        observedHeaderEl = target;
        headerObserver = new MutationObserver(() => notifyChatChange(60));
        headerObserver.observe(target, {
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['title', 'aria-label'],
          subtree: true
        });
      }
    } else if (headerObserver) {
      headerObserver.disconnect();
      headerObserver = null;
      observedHeaderEl = null;
    }

    // 2. Observe #main's parent so React unmounting/remounting #main triggers instant re-attach
    const hostEl = mainEl?.parentElement || null;
    if (hostEl && hostEl.isConnected) {
      if (observedMainHost !== hostEl) {
        if (mainHostObserver) mainHostObserver.disconnect();
        observedMainHost = hostEl;
        mainHostObserver = new MutationObserver(() => {
          attachChatObservers();
          notifyChatChange(60);
        });
        mainHostObserver.observe(hostEl, { childList: true });
      }
    } else {
      if (mainHostObserver) {
        mainHostObserver.disconnect();
        mainHostObserver = null;
        observedMainHost = null;
      }
    }

    // 3. Bootstrap observer when #main or its host is not yet mounted
    if ((!target || !hostEl || !hostEl.isConnected) && !bootstrapObserver && document.body) {
      bootstrapObserver = new MutationObserver(() => {
        const now = Date.now();
        if (now - lastBootstrapCheckAt < 150) return;
        lastBootstrapCheckAt = now;
        if (findChatHeaderTarget()) {
          attachChatObservers();
          notifyChatChange(60);
        }
      });
      bootstrapObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  async function checkAndEmitChatChange() {
    if (session && BUSY_STATES.has(session.state)) return;
    try {
      const adapter = await getCachedAdapter();
      if (!adapter) return;
      const snap = readCurrentChatSnapshot(adapter);
      if (snap.hasOpenChat && isPlaceholderChatName(snap.chatName)) return;

      if (snap.chatKey !== lastReportedKey) {
        const switched = lastReportedKey !== '';
        lastReportedKey = snap.chatKey;
        if (switched && session && session.state === 'ready' && session.chatName !== snap.chatName) {
          discardSession();
        }
        chrome.runtime.sendMessage({
          type: 'CHAT_CHANGED',
          payload: snap
        }).catch(() => {});
      }
    } catch (_) {}
  }

  function notifyChatChange(delayMs = 80) {
    attachChatObservers();
    // Never interrupt an active step. In "Ready to scan" a chat switch resets to idle.
    if (session && BUSY_STATES.has(session.state)) return;
    if (switchDebounceTimer) clearTimeout(switchDebounceTimer);
    switchDebounceTimer = setTimeout(() => {
      checkAndEmitChatChange();
    }, delayMs);
  }

  // Instant user-intent triggers: click on chat list or keyboard navigation
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || typeof t.closest !== 'function') return;
    if (t.closest('#pane-side, div[role="navigation"], [role="listitem"], [role="row"], a[href*="/t/"]')) {
      notifyChatChange(60);
      setTimeout(() => { checkAndEmitChatChange(); }, 250);
    }
  }, { capture: true, passive: true });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Enter' || e.key === 'Escape') {
      notifyChatChange(80);
      setTimeout(() => { checkAndEmitChatChange(); }, 250);
    }
  }, { passive: true });

  window.addEventListener('popstate', () => notifyChatChange(60));
  window.addEventListener('hashchange', () => notifyChatChange(60));

  // Observe title element for conversation navigation / rename
  const titleEl = document.querySelector('title');
  if (titleEl) {
    new MutationObserver(() => notifyChatChange(60)).observe(titleEl, { childList: true, characterData: true, subtree: true });
  }

  attachChatObservers();

  // Lightweight safety watchdog (750ms) to catch React unmounts, URL changes, or missed mutations
  setInterval(() => {
    if (session && BUSY_STATES.has(session.state)) return;
    const hrefNow = typeof location !== 'undefined' ? location.href : '';
    const needReattach =
      !observedHeaderEl || !observedHeaderEl.isConnected ||
      !observedMainHost || !observedMainHost.isConnected ||
      hrefNow !== lastObservedHref;
    if (needReattach) {
      lastObservedHref = hrefNow;
      attachChatObservers();
    }
    checkAndEmitChatChange();
  }, 750);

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
