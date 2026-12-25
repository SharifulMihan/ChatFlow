/**
 * whatsapp.js
 * ChatFlow platform adapter for WhatsApp Web (https://web.whatsapp.com/*).
 * Implements the BaseAdapter interface. Encapsulates all WhatsApp DOM selectors,
 * contact name parsing (skipping presence text), phone-sync trigger auto-click,
 * and message normalization.
 */

import { BaseAdapter } from './base.js';
import {
  sanitizeChatName,
  sanitizeSenderName,
  validatePersonName,
  isTickLabel,
  isLocalizedYou,
  truncateQuoteText,
  OUTGOING_TICK_SELECTORS,
  INTRO_BLOCK_PATTERNS,
  LOCALIZED_DELETED_PATTERNS,
  LOCALIZED_SYSTEM_PATTERNS,
  containsEmojiGlyph,
  extractValidReactions,
  isPhoneNumberLike,
  parseDateSeparatorText,
  looksLikeDateOrTimeSeparator,
  isTimeOrDateString,
  isBlockedUiName,
  detectDateFormat
} from '../selectors.js';
import { geometryVote, nameVote } from '../direction.js';

export class WhatsAppAdapter extends BaseAdapter {
  constructor() {
    super('WhatsApp');

    this.promptClickCount = 0;
    this.lastPromptClickTime = 0;
    this.detectedDateFormat = null;
    this.activeDateSeparator = null;
    this.groupJidNames = new Map();
    this._lastValidPaneRect = null;
    this.resetAuditStats();

    this.selectors = {
      scrollContainer: {
        primary: '#main div[data-testid="conversation-panel-messages"]',
        fallbacks: [
          '#main div[tabindex="-1"][data-tab]',
          '#main .copyable-area [role="application"]',
          '#main div[role="region"]',
          '#main [data-tab="8"]',
          '#main [data-tab="7"]',
          '#main [data-tab="6"]',
          '#main .message-list-v2',
          '#main [class*="message-list"]',
          '#main [class*="msg-container"]',
          '#main div[tabindex="0"]'
        ]
      },
      messageRow: {
        primary: '#main [data-id]',
        fallbacks: [
          '[data-id]',
          '#main .message-in, #main .message-out',
          '.message-in, .message-out',
          '[class*="message-in"], [class*="message-out"]',
          '[data-testid="msg-container"]'
        ]
      },
      messageText: {
        primary: '[data-testid="msg-container"] span.selectable-text',
        fallbacks: [
          'span.selectable-text.copyable-text',
          'span.selectable-text',
          '[class*="copyable-text"] span',
          '.copyable-text'
        ]
      },
      chatHeader: {
        primary: '#main header [data-testid="conversation-info-header-chat-title"] span[title]',
        fallbacks: [
          '#main header [data-testid="conversation-info-header-chat-title"] span',
          '#main header [data-testid="conversation-info-header-chat-title"]',
          '#main header div[role="button"] > div:first-child span[title]',
          '#main header div[role="button"] > div:first-child span[dir="auto"]',
          '#main header h2 span[title]',
          '#main header h2 span[dir="auto"]',
          '#main header h2',
          '[data-testid="conversation-info-header-chat-title"] span'
        ]
      },
      replyQuote: {
        primary: '[data-testid="quoted-message"]',
        fallbacks: [
          'div[aria-label*="Quoted"]',
          '[class*="quoted-message"]'
        ]
      }
    };
  }

  detect(url = window.location.href) {
    if (!url || typeof url !== 'string') return false;
    return url.startsWith('https://web.whatsapp.com') || url.startsWith('http://web.whatsapp.com');
  }

  /**
   * Filter out presence and status indicators.
   */
  isValidContactName(text) {
    if (!text || typeof text !== 'string') return false;
    const t = text.trim();
    if (!t) return false;

    const presencePatterns = [
      /\blast seen\b/i,
      /^online$/i,
      /^typing\b/i,
      /^recording audio\b/i,
      /^click here for (contact|group) info/i,
      /\btoday at\b/i,
      /\byesterday at\b/i,
      /\b\d{1,2}:\d{2}\s*(am|pm)\b/i,
      /^mute notifications/i,
      /^custom notifications/i
    ];

    for (const pat of presencePatterns) {
      if (pat.test(t)) return false;
    }
    return true;
  }

  cleanChatName(str) {
    return sanitizeChatName(str, '');
  }

  getChatName(doc = document) {
    // 1. Direct title selectors
    for (const sel of [this.selectors.chatHeader.primary, ...this.selectors.chatHeader.fallbacks]) {
      try {
        const el = doc.querySelector(sel);
        if (el) {
          const val = el.getAttribute('title') || el.innerText || el.textContent || '';
          const clean = sanitizeChatName(val, '');
          if (clean && this.isValidContactName(clean)) return clean;
        }
      } catch (_) {}
    }

    // 2. Scan header elements, deliberately skipping conversation-info-header-chat-status
    try {
      const mainHeader = doc.querySelector('#main header');
      if (mainHeader) {
        const statusBox = mainHeader.querySelector('[data-testid="conversation-info-header-chat-status"]');
        const candidates = mainHeader.querySelectorAll('span[title], span[dir="auto"], div[title]');
        for (const el of candidates) {
          if (statusBox && statusBox.contains(el)) continue;
          const val = el.getAttribute('title') || el.innerText || el.textContent || '';
          const clean = sanitizeChatName(val, '');
          if (clean && this.isValidContactName(clean)) return clean;
        }
      }
    } catch (_) {}

    // 3. Fallback: check active item in left sidebar list (#pane-side)
    try {
      const activeItem = doc.querySelector('#pane-side [aria-selected="true"], #pane-side [class*="active"], #pane-side [class*="selected"]');
      if (activeItem) {
        const candidates = activeItem.querySelectorAll('span[title], span[dir="auto"]');
        for (const el of candidates) {
          const val = el.getAttribute('title') || el.innerText || el.textContent || '';
          const clean = sanitizeChatName(val, '');
          if (clean && this.isValidContactName(clean)) return clean;
        }
      }
    } catch (_) {}

    return 'WhatsApp chat';
  }

  /**
   * Detect whether the active WhatsApp chat is 'one-to-one' or 'group'.
   * Uses protocol-level @g.us data-id ground truth first, then #main header hints.
   * @param {Document} [doc=document]
   * @returns {'one-to-one'|'group'}
   */
  detectChatType(doc = document) {
    try {
      // 1. Protocol-level ground truth: WhatsApp group message IDs contain "@g.us"
      const rows = doc.querySelectorAll('#main [data-id]');
      const limit = Math.min(rows.length, 25);
      for (let i = 0; i < limit; i++) {
        const dataId = rows[i]?.getAttribute?.('data-id') || '';
        if (dataId.includes('@g.us')) return 'group';
      }

      const mainHeader = doc.querySelector('#main header');
      if (!mainHeader) return 'one-to-one';

      // Explicit group icon/testid hints
      if (mainHeader.querySelector('[data-testid="default-group"], [data-icon*="group"], [data-testid*="group"]')) {
        return 'group';
      }

      const chatTitle = sanitizeChatName(this.getChatName(doc) || '', '').toLowerCase();
      const headerText = (mainHeader.innerText || mainHeader.textContent || '').trim();
      if (/click here for group info|tap here for group info|group info/i.test(headerText)) {
        return 'group';
      }

      // Collect subtitle candidates, deliberately skipping the title itself
      const subtitleCandidates = [];
      const explicitStatus = mainHeader.querySelector('[data-testid="conversation-info-header-chat-status"]');
      if (explicitStatus) {
        subtitleCandidates.push((explicitStatus.getAttribute?.('title') || explicitStatus.innerText || explicitStatus.textContent || '').trim());
      }
      const headerNodes = mainHeader.querySelectorAll('span[title], span[dir="auto"], div[dir="auto"]');
      for (const node of headerNodes) {
        const val = (node.getAttribute?.('title') || node.innerText || node.textContent || '').trim();
        if (!val) continue;
        if (chatTitle && sanitizeChatName(val, '').toLowerCase() === chatTitle) continue;
        subtitleCandidates.push(val);
      }

      // Also check headerText lines after the title line
      const headerLines = headerText.split(/\r?\n+/).map(l => l.trim()).filter(Boolean);
      for (let i = 1; i < headerLines.length; i++) {
        subtitleCandidates.push(headerLines[i]);
      }

      for (const sub of subtitleCandidates) {
        if (/click here for group info|tap here for group info|group info/i.test(sub)) {
          return 'group';
        }
        // Subtitle listing member names separated by commas (e.g. "Arif, Hamid, Masum, ...")
        if (sub.includes(',') && !/\b(?:last seen|today|yesterday)\b/i.test(sub)) {
          const parts = sub.split(',').map(p => p.trim()).filter(Boolean);
          if (parts.length >= 2) return 'group';
        }
        if (/^(?:online|typing\.{0,3}|recording audio\.{0,3}|last seen\b.*|click here for contact info)$/i.test(sub)) {
          return 'one-to-one';
        }
      }
    } catch (_) {}

    return 'one-to-one';
  }

  /**
   * Detect the current user's display name from profile/account element or outgoing messages.
   * @param {Document} [doc=document]
   * @returns {string|null}
   */
  detectMyProfileName(doc = document) {
    try {
      const contactName = this.getChatName ? (this.getChatName(doc) || '') : '';
      const profileSelectors = [
        'header [data-testid="menu-bar-user-avatar"] img[alt]',
        '[data-testid="drawer-left"] [data-testid="col-main-profile"] span[dir="auto"]',
        'header img[alt][src*="pp"]'
      ];
      for (const sel of profileSelectors) {
        const el = doc.querySelector(sel);
        if (el) {
          // Skip interface button labels unless it's an avatar img alt that passes strict person-name validation
          if (el.tagName !== 'IMG' && el.closest?.('button, [role="button"]')) continue;
          const raw = el.getAttribute('alt') || el.textContent || '';
          const clean = validatePersonName(raw, { contactName });
          if (clean) return clean;
        }
      }
    } catch (_) {}
    return null;
  }

  _isForbiddenScrollEl(el) {
    if (!el) return true;
    try {
      if (el.closest?.('#main header, #main footer, #pane-side')) return true;
      if (el.getAttribute?.('contenteditable') === 'true') return true;
      if (el.getAttribute?.('role') === 'textbox') return true;
    } catch (_) {}
    return false;
  }

  _hasScrollableOverflow(el) {
    try {
      if (typeof getComputedStyle === 'function' && el?.nodeType === 1) {
        const oy = getComputedStyle(el)?.overflowY || '';
        return /(auto|scroll|overlay)/i.test(oy);
      }
    } catch (_) {}
    return false;
  }

  _isActivelyScrollable(el) {
    return Boolean(
      el &&
      typeof el.scrollHeight === 'number' &&
      typeof el.clientHeight === 'number' &&
      el.scrollHeight > el.clientHeight + 5 &&
      el.clientHeight > 120
    );
  }

  getScrollContainer(doc = document) {
    const mainEl = doc.querySelector('#main');
    const scope = mainEl || doc;

    // 1. Anchor ancestor walk: find a message row or application grid and walk up to the real scroller
    let overflowCandidate = null;
    try {
      const anchor =
        scope.querySelector?.('#main [data-id], [data-id]') ||
        scope.querySelector?.('.message-in, .message-out') ||
        scope.querySelector?.('[role="application"]');
      if (anchor) {
        let node = anchor.parentElement || null;
        while (node && node !== mainEl && node !== doc && node !== doc.body) {
          if (!this._isForbiddenScrollEl(node)) {
            if (this._isActivelyScrollable(node)) return node;
            if (!overflowCandidate && this._hasScrollableOverflow(node)) {
              overflowCandidate = node;
            }
          }
          node = node.parentElement || null;
        }
        if (mainEl && !this._isForbiddenScrollEl(mainEl) && this._isActivelyScrollable(mainEl)) {
          return mainEl;
        }
      }
    } catch (_) {}

    // 2. Scrollable selector match
    const allSelectors = [this.selectors.scrollContainer.primary, ...this.selectors.scrollContainer.fallbacks];
    for (const sel of allSelectors) {
      try {
        const el = doc.querySelector(sel);
        if (el && !this._isForbiddenScrollEl(el) && this._isActivelyScrollable(el)) {
          return el;
        }
      } catch (_) {}
    }

    // 3. Dynamic scrollable scan inside #main (preferring container holding messages)
    try {
      const candidates = scope.querySelectorAll?.('div') || [];
      let fallbackScrollable = null;
      for (const cand of candidates) {
        if (this._isForbiddenScrollEl(cand) || !this._isActivelyScrollable(cand)) continue;
        if (cand.querySelector?.('[data-id], .message-in, .message-out, [role="application"]')) {
          return cand;
        }
        if (!fallbackScrollable) fallbackScrollable = cand;
      }
      if (fallbackScrollable) return fallbackScrollable;
    } catch (_) {}

    // 4. Short 1-screen chat whose ancestor explicitly has scrollable overflow
    if (overflowCandidate) return overflowCandidate;

    // 5. Fallback for short chats & unit-test mocks
    for (const sel of allSelectors) {
      try {
        const el = doc.querySelector(sel);
        if (!el || this._isForbiddenScrollEl(el)) continue;
        if (
          el.getAttribute?.('role') === 'application' &&
          el.parentElement &&
          el.parentElement !== mainEl &&
          !this._isForbiddenScrollEl(el.parentElement) &&
          el.parentElement.clientHeight > 0
        ) {
          return el.parentElement;
        }
        return el;
      } catch (_) {}
    }

    return null;
  }

  /**
   * Determine whether the conversation beginning / top has been reached in WhatsApp.
   * @param {HTMLElement} container
   * @param {Document|Element} [doc=document]
   * @param {Object} [tracker=null]
   * @returns {{ reached: boolean, reason?: string }}
   */
  hasReachedTop(container, doc = (typeof document !== 'undefined' ? document : null), tracker = null) {
    if (!container) return { reached: true, reason: 'no_container' };

    // 1. Check for encryption banner (English & Bengali)
    const textSample = (container.innerText || container.textContent || '').slice(0, 3000);
    for (const rx of INTRO_BLOCK_PATTERNS) {
      if (rx.test(textSample)) {
        return { reached: true, reason: 'whatsapp_encryption_notice' };
      }
    }

    if (doc) {
      const secureNotice = doc.querySelector('[data-testid="chat-secure-notice"]');
      if (secureNotice) {
        return { reached: true, reason: 'chat_secure_notice' };
      }
    }

    // 2. scrollTop <= 2 and no older messages trigger present
    const minZeroChecks = tracker?.isBackground ? 4 : 2;
    const minStableChecks = tracker?.isBackground ? 5 : 3;
    const hasOlderTrigger = doc ? !!this.findOlderMessagesTrigger(doc) : false;
    if (container.scrollTop <= 2 && !hasOlderTrigger) {
      if (tracker && tracker.scrollTopZeroChecks >= minZeroChecks) {
        return { reached: true, reason: 'whatsapp_top_idle' };
      }
    }

    // 3. Static message signature for consecutive checks
    if (tracker) {
      const firstRow = doc?.querySelector(this.selectors.messageRow.primary) || container.querySelector?.('[data-id]');
      if (firstRow) {
        const sig = (firstRow.getAttribute?.('data-id') || firstRow.innerText || '').slice(0, 40) + '@' + (firstRow.offsetTop || 0);
        if (tracker.lastTopSig && tracker.lastTopSig === sig) {
          tracker.topStableCount = (tracker.topStableCount || 0) + 1;
          if (tracker.topStableCount >= minStableChecks && !hasOlderTrigger) {
            return { reached: true, reason: 'top_element_static_3_checks' };
          }
        } else {
          tracker.topStableCount = 0;
          tracker.lastTopSig = sig;
        }
      }

      // 4. Hard cap
      if (tracker.attempts >= 45) {
        return { reached: true, reason: 'phase1_attempts_cap_45' };
      }
    }

    return { reached: false };
  }

  /**
   * Determine whether the conversation bottom has been reached in WhatsApp.
   * @param {HTMLElement} container
   * @param {Document|Element} [doc=(typeof document !== 'undefined' ? document : null)]
   * @returns {{ reached: boolean, reason?: string }}
   */
  hasReachedBottom(container, _doc = (typeof document !== 'undefined' ? document : null)) {
    if (!container) return { reached: true, reason: 'no_container' };
    const atBottom = (container.scrollTop + container.clientHeight >= container.scrollHeight - 6);
    return { reached: atBottom, reason: atBottom ? 'scroll_at_bottom' : 'scrolling' };
  }

  /**
   * Locate the "Click here to get older messages from your phone" trigger.
   * Supports English, Bengali, and additional common language localizations.
   */
  findOlderMessagesTrigger(doc = document) {
    const main = doc.querySelector('#main') || doc;

    const selectors = [
      '[data-testid="btn-load-more-messages"]',
      '[data-testid="load-older-messages"]',
      '[data-testid*="older-messages"]',
      '[data-testid*="load-more"]',
      'button[class*="load-more"]',
      'div[class*="load-more"]'
    ];

    for (const sel of selectors) {
      try {
        const el = main.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }

    // Explicit English & Bengali patterns + international variants
    const olderRx = /(older messages|get older messages|load older|see older|from your phone|messages from your phone|পুরোনো মেসেজ|পুরানো মেসেজ|ফোন থেকে পুরোনো|ফোন থেকে পুরানো|মেসেজ পেতে এখানে ক্লিক করুন|mensajes anteriores|mensajes más antiguos|mensagens anteriores|mensagens mais antigas|पुराने संदेश)/i;
    const clickables = main.querySelectorAll('button, div[role="button"], span[role="button"], [tabindex="0"], a');

    for (const el of clickables) {
      const text = (el.innerText || el.textContent || '').trim();
      if (olderRx.test(text) && text.length < 150) {
        return el;
      }
    }

    const candidates = main.querySelectorAll('span, div, p');
    for (const el of candidates) {
      if (el.children.length <= 2) {
        const text = (el.innerText || el.textContent || '').trim();
        if (olderRx.test(text) && text.length < 150) {
          const parent = el.closest('[role="button"], button, [tabindex], [class*="button"]');
          return parent || el;
        }
      }
    }

    return null;
  }

  /**
   * Dispatch full synthetic click and pointer sequence on older messages trigger.
   * Auto-retries max 3 clicks per stall with delays.
   */
  triggerLoadOlderMessages(doc = document) {
    const el = this.findOlderMessagesTrigger(doc);
    if (!el) return false;

    const now = Date.now();
    // Throttle: max 3 clicks per stall; must wait at least 2500ms between attempts
    if (this.promptClickCount >= 3) {
      if (now - this.lastPromptClickTime < 15000) {
        return false;
      } else {
        this.promptClickCount = 0; // reset after cool-down window
      }
    }

    if (now - this.lastPromptClickTime < 2200) {
      return false;
    }

    this.promptClickCount++;
    this.lastPromptClickTime = now;

    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch (_) {}

    try {
      if (typeof el.click === 'function') el.click();

      const opts = { bubbles: true, cancelable: true, view: window };
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
      el.dispatchEvent(new MouseEvent('click', opts));

      if (el.firstElementChild) {
        try {
          if (typeof el.firstElementChild.click === 'function') el.firstElementChild.click();
          el.firstElementChild.dispatchEvent(new MouseEvent('click', opts));
        } catch (_) {}
      }

      return true;
    } catch (_) {
      return false;
    }
  }

  async scrollToLoadOlder(container, doc = document, onProgress = () => {}, ctrl = null) {
    const isStopped = () => !!(ctrl?.cancelled || ctrl?.finalized || ctrl?.signal?.aborted);
    const waitMs = (ms) => {
      if (isStopped()) return Promise.resolve();
      if (typeof ctrl?.sleepFn === 'function') {
        return Promise.resolve(ctrl.sleepFn(ms, ctrl.signal, ctrl));
      }
      return new Promise(resolve => {
        const sig = ctrl?.signal;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          if (sig && typeof sig.removeEventListener === 'function') {
            try { sig.removeEventListener('abort', finish); } catch (_) {}
          }
          resolve();
        };
        if (sig && typeof sig.addEventListener === 'function') {
          try { sig.addEventListener('abort', finish, { once: true }); } catch (_) {}
        }
        const t = setTimeout(finish, ms);
      });
    };

    // 1. Scroll container to top (and nudge with wheel event for background virtualizers)
    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    if (typeof WheelEvent === 'function') {
      try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true })); } catch (_) {}
    }

    if (isStopped()) {
      return { newMessagesFound: false, atTop: false };
    }

    // 2. Check for "Click here to get older messages from your phone"
    const clickedOlder = this.triggerLoadOlderMessages(doc);
    if (clickedOlder) {
      onProgress({
        phase: 'syncing_phone',
        statusText: 'Fetching older messages from your phone...'
      });

      // Wait up to 6.5s for phone sync to deliver messages, aborting immediately on signal
      const startTime = Date.now();
      while (Date.now() - startTime < 6500) {
        if (isStopped()) break;
        await waitMs(250);
        if (isStopped()) break;

        container.scrollTop = 0;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        if (!this.findOlderMessagesTrigger(doc)) break;
      }
      return { newMessagesFound: !isStopped(), atTop: false };
    }

    // 3. Normal scroll wait with immediate signal abort
    await waitMs(440);

    if (isStopped()) {
      return { newMessagesFound: false, atTop: false };
    }

    const atTop = container.scrollTop === 0 && !this.findOlderMessagesTrigger(doc);
    return { newMessagesFound: true, atTop };
  }

  resetAuditStats() {
    this.auditUnique = {
      rows: new Set(),
      separators: new Set(),
      system: new Set(),
      replyLabels: new Set(),
      noise: new Set(),
      unrecognized: new Set()
    };
    this.auditSightings = {
      rowSightings: 0,
      separatorSightings: 0,
      systemSightings: 0,
      replyLabelSightings: 0,
      noiseSightings: 0,
      unrecognizedSightings: 0
    };
    this.unrecognizedSamples = [];
    this.selectorHits = {
      dataId: 0,
      fallbackRow: 0,
      separator: 0,
      systemRow: 0
    };
    this.resolvedWeekdays = [];
    this.rejectedSeparators = [];
    this.rejectedSeparatorsCount = 0;
  }

  getAuditSnapshot() {
    const u = this.auditUnique || {
      rows: new Set(),
      separators: new Set(),
      system: new Set(),
      replyLabels: new Set(),
      noise: new Set(),
      unrecognized: new Set()
    };
    const s = this.auditSightings || {
      rowSightings: 0,
      separatorSightings: 0,
      systemSightings: 0,
      replyLabelSightings: 0,
      noiseSightings: 0,
      unrecognizedSightings: 0
    };
    return {
      uniqueRowsSeen: u.rows.size,
      candidateRowsSeen: u.rows.size,
      uniqueSeparators: u.separators.size,
      separatorsCount: u.separators.size,
      uniqueSystemRows: u.system.size,
      systemRowsCount: u.system.size,
      uniqueReplyLabels: u.replyLabels.size,
      replyLabelsCount: u.replyLabels.size,
      orphanRepliesCount: 0,
      unparsedReplyLabelsCount: 0,
      uniqueNoiseRows: u.noise.size,
      noiseRowsCount: u.noise.size,
      uniqueUnrecognized: u.unrecognized.size,
      unrecognizedCount: u.unrecognized.size,
      unrecognizedSamples: Array.isArray(this.unrecognizedSamples) ? this.unrecognizedSamples.slice(0, 10) : [],
      selectorHits: { ...(this.selectorHits || {}) },
      resolvedWeekdays: Array.isArray(this.resolvedWeekdays) ? this.resolvedWeekdays.slice() : [],
      rejectedSeparators: Array.isArray(this.rejectedSeparators) ? this.rejectedSeparators.slice() : [],
      sightings: { ...s }
    };
  }

  resetVerificationPassState() {
    this.activeDateSeparator = null;
  }

  resetSessionDates() {
    this.detectedDateFormat = null;
    this.activeDateSeparator = null;
    this.groupJidNames = new Map();
    this.resetAuditStats();
  }

  extractGroupAuthorJid(dataId) {
    if (!dataId || typeof dataId !== 'string') return null;
    const m = dataId.match(/^(?:true|false)_[^_]+@g\.us_[^_]+_(.+)$/);
    return m ? m[1] : null;
  }

  _collectOrderedMessageCandidates(doc) {
    const scope = doc.querySelector('#main') || doc;
    const orderedRows = [];
    const seenEl = new Set();

    const addIfNew = (el) => {
      if (!el || seenEl.has(el)) return;
      seenEl.add(el);
      orderedRows.push(el);
    };

    // 1. Collect message rows first, excluding nested [data-id] and anything in header/footer
    const msgRows = [];
    for (const sel of [this.selectors.messageRow.primary, ...this.selectors.messageRow.fallbacks]) {
      try {
        const found = doc.querySelectorAll(sel);
        if (found && found.length > 0) {
          for (const el of found) {
            if (el.parentElement && el.parentElement.closest && el.parentElement.closest('[data-id]')) {
              continue;
            }
            if (el.closest && el.closest('#main header, #main footer')) {
              continue;
            }
            msgRows.push(el);
          }
          if (msgRows.length > 0) break;
        }
      } catch (_) {}
    }

    // 2. Find Lowest Common Ancestor (listContainer) of msgRows inside #main and walk children in true DOM order
    const mainEl = scope !== doc ? scope : null;
    const appEl = scope.querySelector?.('[role="application"]') || null;
    const countDataIds = (node) => {
      if (!node) return 0;
      let count = node.getAttribute?.('data-id') ? 1 : 0;
      try {
        const inner = node.querySelectorAll?.('[data-id]') || [];
        for (const el of inner) {
          if (el === node) continue;
          if (el.parentElement?.closest?.('[data-id]') && el.parentElement.closest('[data-id]') !== node) continue;
          count++;
        }
      } catch (_) {}
      return count;
    };

    const collectChildrenInOrder = (parent, depth = 0) => {
      const children = parent?.children;
      if (!children || children.length === 0) return;
      for (const ch of children) {
        if (!ch) continue;
        if (ch.closest && ch.closest('#main header, #main footer')) continue;
        if (depth < 3 && !ch.getAttribute?.('data-id') && countDataIds(ch) > 1 && ch.children && ch.children.length > 0) {
          collectChildrenInOrder(ch, depth + 1);
        } else {
          addIfNew(ch);
        }
      }
    };

    let listContainer = null;
    if (msgRows.length > 1) {
      const firstAncestors = new Set();
      let cur = msgRows[0].parentElement || null;
      while (cur && cur !== doc && cur !== doc.body) {
        firstAncestors.add(cur);
        if (cur === mainEl || cur === appEl) break;
        cur = cur.parentElement || null;
      }
      cur = msgRows[msgRows.length - 1].parentElement || null;
      while (cur && cur !== doc && cur !== doc.body) {
        if (firstAncestors.has(cur)) {
          listContainer = cur;
          break;
        }
        if (cur === mainEl || cur === appEl) break;
        cur = cur.parentElement || null;
      }
    } else if (msgRows.length === 1) {
      let cur = msgRows[0].parentElement || null;
      while (cur && cur !== doc && cur !== doc.body) {
        if (cur.children && cur.children.length > 1) {
          listContainer = cur;
          break;
        }
        if (cur === mainEl || cur === appEl) {
          listContainer = cur;
          break;
        }
        cur = cur.parentElement || null;
      }
    }

    if (listContainer) {
      collectChildrenInOrder(listContainer, 0);
    }

    // 3. Fallback: walk [role="row"] and [role="application"] children if listContainer produced nothing
    if (orderedRows.length === 0) {
      try {
        const roleRows = scope.querySelectorAll?.('[role="row"]') || [];
        for (const el of roleRows) addIfNew(el);
      } catch (_) {}

      const hasRowSeparators = orderedRows.some(r => {
        if (r.getAttribute?.('data-id') || r.querySelector?.('[data-id]')) return false;
        const txt = this._stripInvisible(r.innerText || r.textContent || '').replace(/\s+/g, ' ').trim();
        return Boolean(txt && txt.length <= 50 && looksLikeDateOrTimeSeparator(txt, this.detectedDateFormat || 'MDY'));
      });

      if (orderedRows.length === 0 || !hasRowSeparators) {
        try {
          const appChildren = appEl?.children || [];
          for (const ch of appChildren) addIfNew(ch);
        } catch (_) {}
      }
    }

    return { orderedRows, msgRows };
  }

  extractMessages(doc = document) {
    if (!this.auditUnique) this.resetAuditStats();
    if (!this.groupJidNames) this.groupJidNames = new Map();

    const { orderedRows, msgRows } = this._collectOrderedMessageCandidates(doc);
    const hasDataIdRows = msgRows.some(r => r?.getAttribute?.('data-id'));
    if (hasDataIdRows) this.selectorHits.dataId += msgRows.length;
    else if (msgRows.length > 0) this.selectorHits.fallbackRow += msgRows.length;

    const prePlainDates = [];
    for (const row of msgRows) {
      try {
        const quoteEl = this.findQuoteElement(row);
        const pre = this.findOuterPrePlainText(row, quoteEl);
        const dm = pre.match(/,\s*([0-9./-]+)\]/) || pre.match(/\[([0-9./-]+),\s*/);
        if (dm) prePlainDates.push(dm[1]);
      } catch (_) {}
    }
    if (prePlainDates.length > 0) {
      this.detectedDateFormat = detectDateFormat(prePlainDates);
    }

    const chatName = this.getChatName(doc);
    const chatType = this.detectChatType(doc);
    const profileName = this.detectMyProfileName(doc);
    const pane = this.getScrollContainer(doc);
    const rawRect = pane && pane.getBoundingClientRect ? pane.getBoundingClientRect() : null;
    if (rawRect && rawRect.width > 100) {
      this._lastValidPaneRect = rawRect;
    }
    const dateState = { current: this.activeDateSeparator };
    const context = {
      chatName: chatName && chatName !== 'WhatsApp chat' ? chatName : null,
      chatType,
      myName: profileName,
      paneRect: (rawRect && rawRect.width > 100) ? rawRect : (this._lastValidPaneRect || null),
      dateState
    };

    const messages = [];
    const seen = new Set();
    const seenRowElements = new Set();

    // Helper to inspect standalone non-message rows (date separators & system notices)
    const inspectStandaloneRow = (el) => {
      if (!el) return false;
      const dataId = el.getAttribute?.('data-id') || '';
      if (dataId || el.querySelector?.('[data-id]')) return false;
      if (el.classList?.contains?.('message-in') || el.classList?.contains?.('message-out')) return false;
      if (el.querySelector?.('.message-in, .message-out')) return false;

      const txt = this._stripInvisible(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) return false;

      // 1. Date separator pill (e.g. "Today", "Yesterday", "12/25/2026", "Monday")
      if (txt.length <= 50 && looksLikeDateOrTimeSeparator(txt, this.detectedDateFormat || 'MDY')) {
        const parsed = parseDateSeparatorText(txt, this.detectedDateFormat || 'MDY', null, new Date());
        if (parsed) {
          dateState.current = parsed;
          const prevDayStart = this.activeDateSeparator
            ? new Date(
                this.activeDateSeparator.getFullYear(),
                this.activeDateSeparator.getMonth(),
                this.activeDateSeparator.getDate()
              ).getTime()
            : -Infinity;
          if (!this.activeDateSeparator || parsed.getTime() >= prevDayStart) {
            this.activeDateSeparator = parsed;
          }
        }
        const sepKey = `sep:${txt.toLowerCase()}`;
        this.auditSightings.separatorSightings++;
        if (!this.auditUnique.separators.has(sepKey)) {
          this.auditUnique.separators.add(sepKey);
          this.selectorHits.separator++;
        }
        return true;
      }

      // 2. Standalone system / encryption banner (without [data-id])
      const isSysContainer = Boolean(el.querySelector?.('[data-testid="system-message-container"]'));
      const isIntro = INTRO_BLOCK_PATTERNS.some(rx => rx.test(txt));
      if (isSysContainer || isIntro) {
        const sysKey = `sys:${txt.slice(0, 80).toLowerCase()}`;
        this.auditSightings.systemSightings++;
        if (!this.auditUnique.system.has(sysKey)) {
          this.auditUnique.system.add(sysKey);
          this.selectorHits.systemRow++;
        }
        return true;
      }

      return false;
    };

    const processMessageRow = (row) => {
      if (!row || seenRowElements.has(row)) return;
      seenRowElements.add(row);
      const msg = this.parseMessageRow(row, context);
      if (msg) {
        const rowKey = msg.domId || msg.id;
        this.auditSightings.rowSightings++;
        this.auditUnique.rows.add(rowKey);
        if (msg.type === 'system') {
          this.auditSightings.systemSightings++;
          this.auditUnique.system.add(msg.domId || `sys:${(msg.text || '').slice(0, 80).toLowerCase()}`);
        } else if (msg.type === 'unrecognized') {
          this.auditSightings.unrecognizedSightings++;
          this.auditUnique.unrecognized.add(rowKey);
        }
        if (!seen.has(msg.id)) {
          seen.add(msg.id);
          messages.push(msg);
        }
      }
    };

    // Walk ordered [role="row"] elements first so date separators update activeDateSeparator before subsequent messages
    if (orderedRows.length > 0) {
      for (const row of orderedRows) {
        if (inspectStandaloneRow(row)) continue;
        const innerDataId = row.getAttribute?.('data-id')
          ? row
          : row.querySelector?.('[data-id]');
        if (innerDataId) {
          processMessageRow(innerDataId);
        } else if (row.classList?.contains?.('message-in') || row.classList?.contains?.('message-out')) {
          processMessageRow(row);
        }
      }
    }

    // Ensure every msgRow discovered by primary/fallback selectors is processed in DOM order
    for (const row of msgRows) {
      if (inspectStandaloneRow(row)) continue;
      processMessageRow(row);
    }

    // NOTE: display names are NOT resolved here. Direction (isMe) is decided at the end of the scan
    // by content/direction.js, and names are derived from it.

    if (messages.length > 0) {
      this.promptClickCount = 0;
    }

    return messages;
  }

  _isInside(node, container) {
    if (!node || !container) return false;
    if (node === container) return true;
    try {
      if (typeof container.contains === 'function') return Boolean(container.contains(node));
    } catch (_) {}
    let cur = node.parentElement || null;
    while (cur) {
      if (cur === container) return true;
      cur = cur.parentElement || null;
    }
    return false;
  }

  _stripInvisible(str) {
    if (!str || typeof str !== 'string') return '';
    return str.replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  }

  _stripLeadingTilde(str) {
    if (!str || typeof str !== 'string') return '';
    return this._stripInvisible(str).replace(/^~\s*(?=\p{L})/u, '').trim();
  }

  /**
   * Find the outer message's data-pre-plain-text string, strictly ignoring any node inside quoteEl.
   */
  findOuterPrePlainText(el, quoteEl = null) {
    if (!el) return '';
    const direct = el.getAttribute?.('data-pre-plain-text');
    if (direct) return direct;
    try {
      const nodes = el.querySelectorAll?.('[data-pre-plain-text]') || [];
      for (const n of nodes) {
        if (quoteEl && this._isInside(n, quoteEl)) continue;
        const val = n.getAttribute?.('data-pre-plain-text');
        if (val) return val;
      }
    } catch (_) {}
    return '';
  }

  /**
   * Find the outer message's [data-pre-plain-text] element (outside quoteEl), if any.
   */
  findOuterPrePlainEl(el, quoteEl = null) {
    if (!el) return null;
    try {
      const nodes = el.querySelectorAll?.('[data-pre-plain-text]') || [];
      for (const n of nodes) {
        if (quoteEl && this._isInside(n, quoteEl)) continue;
        return n;
      }
    } catch (_) {}
    return null;
  }

  /**
   * Recursively extract text from a DOM node while preserving inline emoji <img alt="...">
   * and <br> line breaks, and skipping excluded elements (quote, sender header, meta, reactions).
   */
  extractNodeTextWithEmojis(node, excludeEls = []) {
    if (!node) return '';
    for (const ex of excludeEls) {
      if (ex && (ex === node || this._isInside(node, ex))) return '';
    }

    // Text node
    if (node.nodeType === 3) {
      return node.nodeValue || node.textContent || '';
    }

    const tag = (node.tagName || '').toUpperCase();
    if (tag === 'SVG' || tag === 'TITLE' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') return '';
    if (tag === 'BR') return '\n';
    if (tag === 'IMG') {
      const plain = node.getAttribute?.('data-plain-text') || '';
      const alt = node.getAttribute?.('alt') || '';
      const isEmoji = Boolean(
        plain ||
        node.classList?.contains?.('emoji') ||
        containsEmojiGlyph(alt)
      );
      return isEmoji ? (plain || alt) : '';
    }

    if (node.childNodes && node.childNodes.length > 0) {
      let out = '';
      for (const child of node.childNodes) {
        out += this.extractNodeTextWithEmojis(child, excludeEls);
      }
      return out;
    }

    // Fallback for lightweight mocks that expose innerText/textContent without childNodes
    return node.innerText || node.textContent || '';
  }

  /**
   * Find the quoted-message element inside a message row, if any.
   * Supports legacy data-testid="quoted-message" as well as modern WhatsApp Web .quoted-mention wrappers.
   * @param {Element} el
   * @returns {Element|null}
   */
  findQuoteElement(el) {
    if (!el) return null;
    const outerMeta = el.querySelector?.('[data-testid="msg-meta"]') || null;
    const outerPre = el.querySelectorAll?.('[data-pre-plain-text]') || [];
    const lastOuterPre = outerPre.length > 0 ? outerPre[outerPre.length - 1] : null;

    const isSafeQuote = (cand) => {
      if (!cand || cand === el) return false;
      if (outerMeta && this._isInside(outerMeta, cand)) return false;
      if (lastOuterPre && lastOuterPre !== cand && this._isInside(lastOuterPre, cand) && outerPre.length === 1) {
        return false;
      }
      return true;
    };

    const allQuoteSelectors = [this.selectors.replyQuote.primary, ...this.selectors.replyQuote.fallbacks];
    for (const sel of allQuoteSelectors) {
      try {
        const found = el.querySelector(sel);
        if (found && isSafeQuote(found)) return found;
      } catch (_) {}
    }

    // Modern WhatsApp Web fallback 1: walk up from .quoted-mention to its quote wrapper
    try {
      const qm = el.querySelector?.('.quoted-mention');
      if (qm && qm !== el) {
        let best = qm;
        let cur = qm.parentElement || null;
        while (cur && cur !== el) {
          if (cur.getAttribute?.('data-testid') === 'msg-container') break;
          if (cur.getAttribute?.('role') === 'button' && isSafeQuote(cur)) {
            best = cur;
            break;
          }
          if (isSafeQuote(cur)) {
            best = cur;
          } else {
            break;
          }
          cur = cur.parentElement || null;
        }
        if (isSafeQuote(best)) return best;
      }
    } catch (_) {}

    // Modern WhatsApp Web fallback 2: div[role="button"] with quoted aria-label
    try {
      const buttons = el.querySelectorAll?.('div[role="button"]') || [];
      for (const btn of buttons) {
        const aria = btn.getAttribute?.('aria-label') || '';
        if (/quoted/i.test(aria) && isSafeQuote(btn)) return btn;
      }
    } catch (_) {}

    return null;
  }

  /**
   * Extract structured reply quote { sender, text, type } from a quoted-message element.
   * Quote labels belong to replyTo.sender and must never create participants.
   * @param {Element} quoteEl
   * @param {Object} context
   * @returns {{ sender: string, text: string, type: string }|null}
   */
  extractQuote(quoteEl, context = {}) {
    if (!quoteEl) return null;
    try {
      const senderNode = quoteEl.querySelector?.('span[dir="auto"], div[dir="auto"]') || null;
      const rawSender = this._stripInvisible(senderNode?.innerText || senderNode?.textContent || '').trim();
      const cleanedSender = this._stripLeadingTilde(rawSender);
      const qSender = sanitizeSenderName(cleanedSender, { myName: context.myName }) || cleanedSender || rawSender || '';

      const qType = this.detectMediaType(quoteEl, null) || 'text';

      // Extract quoted text excluding the sender header node
      let qText = '';
      const textNodes = quoteEl.querySelectorAll?.('.quoted-mention, span.selectable-text, [data-testid="quoted-text"]') || [];
      if (textNodes.length > 0) {
        qText = Array.from(textNodes)
          .filter(n => !senderNode || (n !== senderNode && !this._isInside(n, senderNode)))
          .map(n => this.extractNodeTextWithEmojis(n))
          .join(' ')
          .trim();
      }
      if (!qText) {
        const full = this.extractNodeTextWithEmojis(quoteEl, senderNode ? [senderNode] : []).trim();
        qText = rawSender && full.startsWith(rawSender)
          ? full.slice(rawSender.length).trim()
          : full;
      }
      qText = qText.replace(/\s+/g, ' ').trim();
      const mediaType = qType !== 'text' ? qType : null;
      const cleanText = mediaType && (!qText || qText === `[${qType}]`) ? '' : truncateQuoteText(qText, 140);

      if (!qSender && !cleanText && !mediaType) return null;
      return {
        sender: qSender || 'Unknown',
        text: cleanText,
        type: qType,
        mediaType,
        senderIsMe: Boolean(isLocalizedYou(cleanedSender || rawSender))
      };
    } catch (_) {
      return null;
    }
  }

  _collectBodyNodes(el, quoteEl = null, senderHeaderEl = null) {
    const excludeEls = [quoteEl, senderHeaderEl].filter(Boolean);
    const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
    if (metaEl) excludeEls.push(metaEl);
    try {
      const rxEls = el.querySelectorAll?.('[data-testid="reaction-bubble"], button[aria-label*="reaction" i], button[aria-label*="reacted" i]') || [];
      for (const r of rxEls) excludeEls.push(r);
    } catch (_) {}

    const selectors = [this.selectors.messageText.primary, ...this.selectors.messageText.fallbacks];
    let rawMatches = [];
    for (const sel of selectors) {
      try {
        const candidates = el.querySelectorAll?.(sel) || [];
        const filtered = Array.from(candidates).filter(cand => {
          if (excludeEls.some(ex => ex && (ex === cand || this._isInside(cand, ex)))) return false;
          return true;
        });
        if (filtered.length > 0) {
          rawMatches = filtered;
          break;
        }
      } catch (_) {}
    }

    // Deduplicate nested matches so a parent and child are never both extracted
    return rawMatches.filter(cand => !rawMatches.some(other => other !== cand && this._isInside(cand, other)));
  }

  /**
   * Extract the visible sender header in a WhatsApp group chat bubble (when present).
   * Prefers non-phone display name over phone number when both appear.
   */
  extractVisibleGroupSender(el, quoteEl = null, bodyNodes = []) {
    if (!el) return { name: null, el: null };

    const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
    const isExcluded = (node) => {
      if (!node) return true;
      if (quoteEl && this._isInside(node, quoteEl)) return true;
      if (metaEl && this._isInside(node, metaEl)) return true;
      if (bodyNodes.some(b => b && (b === node || this._isInside(node, b)))) return true;
      if (node.closest?.('span.selectable-text, .copyable-text, [data-testid="reaction-bubble"]')) return true;
      return false;
    };

    const isValidHeaderText = (raw) => {
      const stripped = this._stripLeadingTilde(raw);
      if (!stripped) return null;
      if (/^(?:forwarded|frequently forwarded|edited)$/i.test(stripped)) return null;
      if (isLocalizedYou(stripped) || isTimeOrDateString(stripped) || isBlockedUiName(stripped)) return null;
      return sanitizeSenderName(stripped);
    };

    // 1. Explicit author testid selectors
    try {
      const authorEls = el.querySelectorAll?.('[data-testid="author"], [data-testid="msg-author"]') || [];
      for (const node of authorEls) {
        if (quoteEl && this._isInside(node, quoteEl)) continue;
        const clean = isValidHeaderText(node.innerText || node.textContent || '');
        if (clean) return { name: clean, el: node };
      }
    } catch (_) {}

    // 2. Scan span[dir="auto"] before the first body node / [data-pre-plain-text]
    const anchorNode = bodyNodes[0] || this.findOuterPrePlainEl(el, quoteEl) || null;
    const candidates = [];
    try {
      const spans = el.querySelectorAll?.('span[dir="auto"]') || [];
      for (const sp of spans) {
        if (isExcluded(sp)) continue;
        // Ensure candidate precedes anchorNode in document order when DOM supports compareDocumentPosition
        if (anchorNode && anchorNode !== sp && typeof sp.compareDocumentPosition === 'function') {
          const pos = sp.compareDocumentPosition(anchorNode);
          // Bit 4 = DOCUMENT_POSITION_FOLLOWING (anchorNode follows sp)
          if (!(pos & 4)) continue;
        }
        const clean = isValidHeaderText(sp.innerText || sp.textContent || '');
        if (clean) candidates.push({ name: clean, el: sp });
      }
    } catch (_) {}

    if (candidates.length === 0) return { name: null, el: null };
    const nonPhone = candidates.find(c => !isPhoneNumberLike(c.name));
    return nonPhone || candidates[0];
  }

  /**
   * Read the visible time inside a bubble (fallback when data-pre-plain-text is absent, e.g. media/voice/sticker/deleted).
   */
  extractBubbleTime(el, quoteEl = null) {
    if (!el) return null;
    try {
      const timeRx = /\b(\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?)\b/i;
      const meta = el.querySelector?.('[data-testid="msg-meta"]');
      if (meta && (!quoteEl || !this._isInside(meta, quoteEl))) {
        const mText = this._stripInvisible(meta.innerText || meta.textContent || '').replace(/\u202F/g, ' ').trim();
        const tm = mText.match(timeRx);
        if (tm) return tm[1];
      }

      const spans = el.querySelectorAll?.('span') || [];
      for (let i = spans.length - 1; i >= 0; i--) {
        const sp = spans[i];
        if (quoteEl && this._isInside(sp, quoteEl)) continue;
        const txt = this._stripInvisible(sp.innerText || sp.textContent || '').replace(/\u202F/g, ' ').trim();
        if (/^\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?$/i.test(txt)) return txt;
      }
    } catch (_) {}
    return null;
  }

  _getNonQuoteText(el, quoteEl = null) {
    if (!el) return '';
    if (!quoteEl) return this._stripInvisible(el.innerText || el.textContent || '');
    return this._stripInvisible(this.extractNodeTextWithEmojis(el, [quoteEl]));
  }

  parseMessageRow(el, context = {}) {
    if (!el || (typeof Element !== 'undefined' && !(el instanceof Element))) return null;

    const dataId = el.getAttribute('data-id') || '';
    const authorJid = this.extractGroupAuthorJid(dataId);

    // 1. Detect reply/quote FIRST so all downstream checks exclude quoted content
    const quoteEl = this.findQuoteElement(el);
    const replyTo = this.extractQuote(quoteEl, context);

    // 2. Parse OUTER data-pre-plain-text "[time, date] Sender: " (never from quoteEl)
    const prePlainText = this.findOuterPrePlainText(el, quoteEl);
    let { timestamp, sender: rawPreSender } = this.parsePrePlainText(prePlainText);
    if (rawPreSender) {
      rawPreSender = this._stripLeadingTilde(rawPreSender);
    }

    // Track explicit vs inferred timestamps and keep bubbleTime on inferred/missing rows
    // NEVER fall back to new Date() (today) — defer undated leading rows to scanner.js _finalize
    let timestampSource = null;
    let timestampApproximate = false;
    let bubbleTime = null;
    if (timestamp) {
      timestampSource = 'explicit';
      if (context.dateState) {
        context.dateState.current = timestamp;
      }
      if (!this.activeDateSeparator || timestamp.getTime() >= this.activeDateSeparator.getTime()) {
        this.activeDateSeparator = timestamp;
      }
    } else {
      bubbleTime = this.extractBubbleTime(el, quoteEl);
      const refDate = context.dateState?.current || this.activeDateSeparator;
      if (bubbleTime && refDate) {
        const combined = parseDateSeparatorText(bubbleTime, this.detectedDateFormat || 'MDY', null, refDate);
        if (combined) {
          timestamp = combined;
          timestampSource = 'inferred';
          timestampApproximate = false;
        }
      }
    }

    // 3. Message type detection (ignoring quoteEl)
    const type = this.detectMessageType(el, quoteEl);

    // 4. Direction: collect independent votes (ignoring quoteEl). Final isMe is decided later by direction.js.
    const dirVotes = this.collectDirectionVotes(el, dataId, rawPreSender, context, quoteEl);
    const provisional = Object.values(dirVotes).filter(v => v === true || v === false);
    const isOutgoing = provisional.length
      ? provisional.filter(Boolean).length > provisional.length / 2
      : false;

    // 5. Collect body nodes and visible group sender header
    const bodyNodes = (type === 'text' || type === 'image' || type === 'video' || type === 'file')
      ? this._collectBodyNodes(el, quoteEl, null)
      : [];
    const isGroup = context.chatType === 'group' || dataId.includes('@g.us');
    const visibleSender = (isGroup && !isOutgoing && type !== 'system')
      ? this.extractVisibleGroupSender(el, quoteEl, bodyNodes)
      : { name: null, el: null };

    // 6. Resolve senderRaw (prefer non-phone visible header > non-phone prePlain > cached JID name > phone)
    let senderRaw = type === 'system' ? 'System' : (rawPreSender || '');
    if (isGroup && !isOutgoing && type !== 'system') {
      if (!this.groupJidNames) this.groupJidNames = new Map();
      const visName = visibleSender.name || null;
      const preName = rawPreSender || null;
      const cachedName = authorJid ? (this.groupJidNames.get(authorJid) || null) : null;

      let chosen = null;
      if (visName && !isPhoneNumberLike(visName)) chosen = visName;
      else if (preName && !isPhoneNumberLike(preName)) chosen = preName;
      else if (cachedName && !isPhoneNumberLike(cachedName)) chosen = cachedName;
      else chosen = visName || preName || cachedName || '';

      senderRaw = chosen;
      if (authorJid && chosen) {
        const prev = this.groupJidNames.get(authorJid);
        if (!prev || (isPhoneNumberLike(prev) && !isPhoneNumberLike(chosen))) {
          this.groupJidNames.set(authorJid, chosen);
        }
      }
    }

    const sender = type === 'system'
      ? 'System'
      : (isOutgoing ? (context.myName || 'Me') : (isGroup ? (senderRaw || 'Contact') : (context.chatName || 'Contact')));

    // 7. Extract message body (excluding quoteEl, sender header, meta, reactions; preserving emojis)
    let text = this.extractText(el, type, quoteEl, visibleSender.el);
    if (type === 'text') {
      // Do NOT run Messenger's cleanMessageText on WhatsApp — it strips real words like "Sent " / "Delivered "
      text = this._stripInvisible(text).trim();
      if (!text) return null;
    }

    // Verify body !== quoted text unless the bubble genuinely has its own non-quote text node
    if (replyTo && replyTo.text && text && text.trim() === replyTo.text.trim()) {
      const ownTextNodes = Array.from(el.querySelectorAll?.('span.selectable-text, .copyable-text') || [])
        .filter(n => !quoteEl || !this._isInside(n, quoteEl));
      if (ownTextNodes.length === 0 && type === 'text') {
        return null;
      }
    }

    // 8. Edited flag & reactions
    const metaText = (el.querySelector?.('[data-testid="msg-meta"]')?.textContent || '').trim();
    const isEdited = !!(el.querySelector?.('[data-testid="edited-message-label"]') || /\bEdited\b/i.test(metaText));
    const reactions = this.extractReactions(el);

    // Unique stable ID
    const tsStr = timestamp ? timestamp.toISOString() : '';
    const key = dataId || this.hashString(`${tsStr}|${sender}|${text.slice(0, 50)}`);

    const fingerprint = {
      sender,
      type,
      text: text.slice(0, 100),
      isMe: isOutgoing
    };

    return {
      id: key,
      domId: dataId || null,
      authorJid: authorJid || null,
      fingerprint,
      timestamp: timestamp ? timestamp.toISOString() : null,
      timestampSource,
      timestampApproximate,
      bubbleTime: (timestampSource === 'explicit' ? null : bubbleTime),
      sender,
      senderRaw,
      text,
      type,
      replyTo,
      isOutgoing,
      isMe: isOutgoing,
      dirVotes,
      isEdited,
      reactions
    };
  }

  /**
   * Find the visual bubble element of a row (the element that is shifted left/right).
   */
  findBubble(el, quoteEl = null) {
    const preEl = this.findOuterPrePlainEl(el, quoteEl);
    let copyableParent = null;
    try {
      const copyables = el.querySelectorAll?.('.copyable-text') || [];
      for (const c of copyables) {
        if (quoteEl && this._isInside(c, quoteEl)) continue;
        copyableParent = c.parentElement;
        break;
      }
    } catch (_) {}
    const cand = el.querySelector?.('[data-testid="msg-container"]') ||
                 preEl?.parentElement ||
                 copyableParent ||
                 el.querySelector?.('.message-in, .message-out') ||
                 null;
    return cand || el;
  }

  /** Background colour of the bubble (first non-transparent colour from bubble up to the row, or inner wrapper). */
  getBubbleColor(el, quoteEl = null) {
    const parseColor = (node) => {
      if (!node) return null;
      const bg = getComputedStyle(node).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m && (m[4] === undefined || parseFloat(m[4]) > 0.5)) {
        return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
      }
      return null;
    };

    try {
      if (typeof getComputedStyle !== 'function') return null;
      const startBubble = this.findBubble(el, quoteEl);
      let node = startBubble;
      for (let i = 0; node && i < 6; i++) {
        const col = parseColor(node);
        if (col) return col;
        if (node === el) break;
        node = node.parentElement;
      }

      // Check up to 4 levels of immediate non-quote/non-meta/non-reaction children inside the bubble
      const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
      const isSkipChild = (node) => {
        if (!node) return true;
        if (quoteEl && this._isInside(node, quoteEl)) return true;
        if (metaEl && this._isInside(node, metaEl)) return true;
        if (node.getAttribute?.('data-testid') === 'reaction-bubble') return true;
        return false;
      };
      const queue = [];
      for (const ch of startBubble?.children || []) {
        if (!isSkipChild(ch)) queue.push({ node: ch, depth: 1 });
      }
      while (queue.length > 0) {
        const { node: cur, depth } = queue.shift();
        const col = parseColor(cur);
        if (col) return col;
        if (depth < 4) {
          for (const ch of cur?.children || []) {
            if (!isSkipChild(ch)) queue.push({ node: ch, depth: depth + 1 });
          }
        }
      }
    } catch (_) {}
    return null;
  }

  /**
   * Independent direction signals. true = mine, false = contact's, null = no opinion.
   * Reply-quote labels are NOT signals (the quote element is excluded from every check).
   */
  collectDirectionVotes(el, dataId, rawPreSender, context = {}, quoteEl = null) {
    const votes = { class: null, geometry: null, ticks: null, name: null, colorRgb: null };

    // a) Container class / ancestor / data-id prefix
    try {
      const hasOut = el.classList?.contains('message-out') || !!el.closest?.('.message-out') || !!el.querySelector?.('.message-out');
      const hasIn = el.classList?.contains('message-in') || !!el.closest?.('.message-in') || !!el.querySelector?.('.message-in');
      if (hasOut && !hasIn) votes.class = true;
      else if (hasIn && !hasOut) votes.class = false;
      else if (dataId.startsWith('true_')) votes.class = true;
      else if (dataId.startsWith('false_')) votes.class = false;
    } catch (_) {}

    // b) Geometry relative to the message pane
    try {
      if (context.paneRect && typeof el.getBoundingClientRect === 'function') {
        votes.geometry = geometryVote(this.findBubble(el, quoteEl).getBoundingClientRect(), context.paneRect);
      }
    } catch (_) {}

    // c) Delivery status icons (only outgoing messages have ticks; ignore quoteEl)
    try {
      const metaCandidates = el.querySelectorAll?.('[data-testid="msg-meta"]') || [];
      let meta = Array.from(metaCandidates).find(m => !quoteEl || !this._isInside(m, quoteEl)) || null;
      if (!meta && metaCandidates.length === 0 && !quoteEl) {
        meta = el.querySelector?.('[data-testid="msg-meta"]') || null;
      }
      const tickCandidates = el.querySelectorAll?.(OUTGOING_TICK_SELECTORS) || [];
      let hasTickEl = Array.from(tickCandidates).some(t => !quoteEl || !this._isInside(t, quoteEl));
      if (!hasTickEl && tickCandidates.length === 0 && !quoteEl) {
        hasTickEl = Boolean(el.querySelector?.(OUTGOING_TICK_SELECTORS));
      }
      if (hasTickEl) {
        votes.ticks = true;
      } else {
        const labelled = Array.from(el.querySelectorAll?.('[aria-label]') || [])
          .filter(n => !quoteEl || !this._isInside(n, quoteEl))
          .some(n => isTickLabel(n.getAttribute('aria-label')));
        if (labelled) votes.ticks = true;
        else if (meta) votes.ticks = false;
      }
    } catch (_) {}

    // d) Bubble colour (clustered later across the first 50 rows)
    votes.colorRgb = this.getBubbleColor(el, quoteEl);

    // e) data-pre-plain-text name vs my profile name / chat name
    votes.name = nameVote(rawPreSender, { myName: context.myName, chatName: context.chatName, chatType: context.chatType });

    return votes;
  }

  extractReactions(el) {
    try {
      const rxEls = el.querySelectorAll?.('[data-testid="reaction-bubble"], button[aria-label*="reaction" i], button[aria-label*="reacted" i]') || [];
      const out = [];
      for (const r of rxEls) {
        const parsed = extractValidReactions(r, r.innerText || r.textContent || '');
        if (parsed.length > 0) {
          for (const p of parsed) out.push(p);
        } else {
          const fallback = (r.innerText || r.textContent || r.getAttribute?.('aria-label') || '').trim();
          if (fallback && containsEmojiGlyph(fallback)) out.push(fallback.replace(/\s+/g, ' '));
        }
      }
      return Array.from(new Set(out));
    } catch (_) {
      return [];
    }
  }

  /**
   * Cheap, read-only peek at the OLDEST loaded message date (no extraction, no counting).
   * Used by the "Loaded back to ..." status lines.
   * @returns {Date|null}
   */
  peekOldestDate(doc = document) {
    try {
      const main = doc.querySelector('#main') || doc;
      const nodes = main.querySelectorAll('[data-pre-plain-text]');
      for (let i = 0; i < nodes.length && i < 12; i++) {
        const { timestamp } = this.parsePrePlainText(nodes[i].getAttribute('data-pre-plain-text'));
        if (timestamp) return timestamp;
      }
    } catch (_) {}
    return null;
  }

  parsePrePlainText(str) {
    if (!str) return { timestamp: null, sender: null };

    // Normalize narrow no-break spaces and dotted meridiem ("a.m." / "p.m.")
    const norm = this._stripInvisible(str)
      .replace(/[\u00A0\u202F\u2007\u2009]/g, ' ')
      .replace(/\b([ap])\.m\./gi, '$1M');

    // Order A: "[1:22 AM, 11/5/2026] Name: "
    let bracketMatch = norm.match(/\[(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?),\s*([0-9./-]+)\]\s*(.+)$/);
    let timeStr, dateStr, rest;
    if (bracketMatch) {
      [, timeStr, dateStr, rest] = bracketMatch;
    } else {
      // Order B: "[11/5/2026, 1:22 AM] Name: "
      bracketMatch = norm.match(/\[([0-9./-]+),\s*(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?)\]\s*(.+)$/);
      if (!bracketMatch) return { timestamp: null, sender: null };
      [, dateStr, timeStr, rest] = bracketMatch;
    }

    const lastColonIdx = rest.lastIndexOf(':');
    const rawSender = this._stripLeadingTilde(lastColonIdx > 0 ? rest.slice(0, lastColonIdx) : rest);
    const date = this.parseDateTime(dateStr, timeStr);

    return {
      timestamp: date,
      sender: sanitizeSenderName(rawSender)
    };
  }

  parseDateTime(dateStr, timeStr, formatHint = this.detectedDateFormat) {
    try {
      const parts = dateStr.split(/[./-]/).map(Number);
      let day, month, year;
      if (parts[0] > 1000) {
        [year, month, day] = parts;
      } else {
        const [p1, p2, p3] = parts;
        if (p1 > 12 && p2 <= 12) {
          day = p1; month = p2; year = p3;
        } else if (p2 > 12 && p1 <= 12) {
          month = p1; day = p2; year = p3;
        } else {
          const fmt = formatHint || detectDateFormat([dateStr]);
          if (fmt === 'MDY') {
            month = p1; day = p2; year = p3;
          } else {
            day = p1; month = p2; year = p3;
          }
        }
      }
      if (year < 100) year += 2000;

      let hours = 0, minutes = 0;
      const tMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
      if (tMatch) {
        hours = parseInt(tMatch[1], 10);
        minutes = parseInt(tMatch[2], 10);
      }
      if (/p\.?m\.?/i.test(timeStr) && hours < 12) hours += 12;
      if (/a\.?m\.?/i.test(timeStr) && hours === 12) hours = 0;

      const d = new Date(year, month - 1, day, hours, minutes);
      return isNaN(d.getTime()) ? null : d;
    } catch {
      return null;
    }
  }

  detectMediaType(el, quoteEl = null) {
    if (!el) return null;
    const matchOutsideQuote = (sel) => {
      try {
        const nodes = el.querySelectorAll?.(sel) || [];
        for (const n of nodes) {
          if (quoteEl && this._isInside(n, quoteEl)) continue;
          return n;
        }
        if (nodes.length === 0 && !quoteEl) {
          return el.querySelector?.(sel) || null;
        }
      } catch (_) {}
      return null;
    };

    if (matchOutsideQuote('[data-testid="audio-player"], [data-icon*="audio-play"], [data-icon*="ptt"], [data-testid="ptt-play"], button[aria-label*="Play voice" i]')) return 'voice';
    if (matchOutsideQuote('[data-testid="sticker"], [data-icon*="sticker"], [class*="sticker"], img[aria-label*="Sticker" i]')) return 'sticker';
    if (matchOutsideQuote('[data-testid="media-play"], video, [data-icon*="play-arrow"], [data-icon*="video-pip"], [data-icon*="ic-pip"], [aria-label*="Play video" i]')) return 'video';

    // Modern WhatsApp Web video icon SVG <title> fallback (e.g. wds-ic-pip-*, ic-play-arrow-filled)
    try {
      const svgTitles = el.querySelectorAll?.('svg title') || [];
      for (const t of svgTitles) {
        if (quoteEl && this._isInside(t, quoteEl)) continue;
        const txt = (t.textContent || '').trim();
        if (/^(?:wds-ic-pip|ic-play-arrow|media-play)/i.test(txt)) return 'video';
      }
    } catch (_) {}

    // Image check: ignore avatars, small icons, and inline emoji <img>
    try {
      const imgCandidates = el.querySelectorAll?.(
        'img[src*="blob:"], img[src^="data:image/"], img[src*="mmg.whatsapp.net"], ' +
        '[data-testid="image-thumb"], [class*="image-thumb"], [data-testid="media-canvas"], ' +
        '[data-testid*="image-viewer"], [aria-label*="Open picture" i], ' +
        '[aria-label*="Open image" i], [aria-label*="Open photo" i]'
      ) || [];
      for (const img of imgCandidates) {
        if (quoteEl && this._isInside(img, quoteEl)) continue;
        if ((img.tagName || '').toUpperCase() === 'IMG') {
          const src = img.getAttribute?.('src') || '';
          if (/pps\.whatsapp\.net|avatar/i.test(src)) continue;
          if (img.classList?.contains?.('emoji')) continue;
          if (img.closest?.('[data-testid*="avatar"], [class*="avatar"]')) continue;
          const w = parseInt(img.getAttribute?.('width') || img.width || 0, 10);
          const h = parseInt(img.getAttribute?.('height') || img.height || 0, 10);
          if (w > 0 && h > 0 && w <= 44 && h <= 44) continue;
          if (/^data:image\//i.test(src)) {
            const isLargeDataImg = w > 48 || h > 48 || (w === 0 && h === 0 && src.length > 500);
            if (!isLargeDataImg) continue;
          }
        }
        return 'image';
      }
    } catch (_) {}

    if (matchOutsideQuote('[data-testid="document-thumb"], [data-icon*="document"]')) return 'file';
    if (matchOutsideQuote('[data-testid="location-thumb"], [data-icon*="location"]')) return 'location';
    if (matchOutsideQuote('[data-testid="vcard-container"], [data-icon="contact"], [aria-label*="View business" i]')) return 'contact';
    // Modern WhatsApp business/contact cards with action buttons ("Message" + "View business" / "Add to contacts")
    try {
      const btnTexts = Array.from(el.querySelectorAll?.('button, [role="button"]') || [])
        .filter(b => !quoteEl || !this._isInside(b, quoteEl))
        .map(b => (b.innerText || b.textContent || '').trim().toLowerCase());
      if (btnTexts.some(t => t === 'view business' || t === 'add to contacts')) {
        return 'contact';
      }
      const nonQuoteText = this._getNonQuoteText(el, quoteEl);
      if (/view\s+business\b/i.test(nonQuoteText) || (/add\s+to\s+contacts\b/i.test(nonQuoteText) && /message/i.test(nonQuoteText))) {
        return 'contact';
      }
    } catch (_) {}
    if (matchOutsideQuote('[data-testid="poll-container"], [data-icon*="poll"]')) return 'poll';
    if (matchOutsideQuote('[data-icon*="missed-call"], [data-icon="call"], [data-icon*="video-call"]')) return 'call';
    return null;
  }

  detectMessageType(el, quoteEl = null) {
    // 1. Check explicit system message container or centered system event row first
    const hasSysContainer = Boolean(el.querySelector?.('[data-testid="system-message-container"]'));
    const nonQuoteText = this._getNonQuoteText(el, quoteEl).trim();
    if (hasSysContainer || INTRO_BLOCK_PATTERNS.some(rx => rx.test(nonQuoteText))) {
      return 'system';
    }

    const hasMsgDirClass = Boolean(
      el.classList?.contains?.('message-in') ||
      el.classList?.contains?.('message-out') ||
      el.querySelector?.('.message-in, .message-out')
    );
    const hasOuterPre = Boolean(this.findOuterPrePlainText(el, quoteEl));
    if (!hasMsgDirClass && !hasOuterPre && nonQuoteText && LOCALIZED_SYSTEM_PATTERNS.some(rx => rx.test(nonQuoteText))) {
      return 'system';
    }

    // 2. Media types (excluding quoteEl)
    const media = this.detectMediaType(el, quoteEl);
    if (media) return media;

    // 3. Deleted message detection (excluding quoteEl so replying to a deleted message stays 'text')
    for (const rx of LOCALIZED_DELETED_PATTERNS) {
      if (rx.test(nonQuoteText)) return 'deleted';
    }

    return 'text';
  }

  extractCaptionText(el, quoteEl = null, senderHeaderEl = null) {
    const bodyNodes = this._collectBodyNodes(el, quoteEl, senderHeaderEl);
    const excludeEls = [quoteEl, senderHeaderEl].filter(Boolean);
    const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
    if (metaEl) excludeEls.push(metaEl);

    const parts = [];
    for (const cand of bodyNodes) {
      const txt = this._stripInvisible(this.extractNodeTextWithEmojis(cand, excludeEls)).trim();
      if (txt && !/^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?$/i.test(txt)) {
        parts.push(txt);
      }
    }
    return parts.join('\n').trim();
  }

  extractDocumentFilename(el, quoteEl = null, senderHeaderEl = null) {
    if (!el) return '';
    const excludeEls = [quoteEl, senderHeaderEl].filter(Boolean);
    const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
    if (metaEl) excludeEls.push(metaEl);

    const metadataOnlyRx = /^(?:\d+\s+pages?|\d+(?:\.\d+)?\s*(?:kb|mb|gb|bytes?|b)|pdf|pptx?|docx?|xlsx?|csv|txt|zip|rar|7z|doc|ppt|xls)$/i;
    const hasExtRx = /\.[a-z0-9]{2,5}$/i;
    const seen = new Set();
    const candidates = [];

    const addFrom = (sel) => {
      try {
        const nodes = el.querySelectorAll?.(sel) || [];
        for (const n of nodes) {
          if (excludeEls.some(ex => ex && (ex === n || this._isInside(n, ex)))) continue;
          const raw = this._stripInvisible(n.getAttribute?.('title') || n.innerText || n.textContent || '').trim();
          if (!raw || raw.length > 180) continue;
          if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?$/i.test(raw)) continue;
          if (seen.has(raw)) continue;
          seen.add(raw);
          candidates.push(raw);
        }
      } catch (_) {}
    };

    addFrom('[data-testid="document-name"]');
    addFrom('[data-testid="document-thumb"] span[title]');
    addFrom('[data-testid="document-thumb"] span[dir="auto"]');
    addFrom('span[title]');
    addFrom('span[dir="auto"]');

    if (candidates.length === 0) return '';
    const withExt = candidates.find(c => hasExtRx.test(c) && !metadataOnlyRx.test(c));
    if (withExt) return withExt;
    const nonMeta = candidates.find(c => !metadataOnlyRx.test(c));
    return nonMeta || candidates[0];
  }

  extractText(el, type, quoteEl = null, senderHeaderEl = null) {
    switch (type) {
      case 'voice': {
        const durEl = el.querySelector?.('[data-testid="audio-player"] span, [data-testid="ptt-duration"]');
        const dur = durEl ? (durEl.textContent || '').trim() : '';
        return /\d+:\d{2}/.test(dur) ? `[voice message (${dur})]` : '[voice message]';
      }
      case 'sticker': return '[sticker]';
      case 'video': {
        const cap = this.extractCaptionText(el, quoteEl, senderHeaderEl);
        return cap ? `[video] ${cap}` : '[video]';
      }
      case 'image': {
        const cap = this.extractCaptionText(el, quoteEl, senderHeaderEl);
        return cap ? `[image] ${cap}` : '[image]';
      }
      case 'file': {
        const fname = this.extractDocumentFilename(el, quoteEl, senderHeaderEl);
        const cap = this.extractCaptionText(el, quoteEl, senderHeaderEl);
        if (fname) {
          return cap && cap !== fname ? `[document: ${fname}] ${cap}` : `[document: ${fname}]`;
        }
        return cap ? `[file] ${cap}` : '[file]';
      }
      case 'location': return '[location]';
      case 'contact':  return '[contact]';
      case 'poll':     return '[poll]';
      case 'call': {
        const callTxt = this._getNonQuoteText(el, quoteEl).toLowerCase();
        return callTxt.includes('missed') ? '[call (missed)]' : '[call]';
      }
      case 'deleted': return 'This message was deleted';
      case 'system':
        return this._stripInvisible(this._getNonQuoteText(el, quoteEl))
          .replace(/\s+/g, ' ')
          .replace(/\s+([.,!?;:])/g, '$1')
          .trim();
      case 'text':
      default: {
        const excludeEls = [quoteEl, senderHeaderEl].filter(Boolean);
        const metaEl = el.querySelector?.('[data-testid="msg-meta"]') || null;
        if (metaEl) excludeEls.push(metaEl);
        try {
          const rxEls = el.querySelectorAll?.('[data-testid="reaction-bubble"], button[aria-label*="reaction" i], button[aria-label*="reacted" i]') || [];
          for (const r of rxEls) excludeEls.push(r);
        } catch (_) {}

        const bodyNodes = this._collectBodyNodes(el, quoteEl, senderHeaderEl);
        if (bodyNodes.length > 0) {
          const joined = bodyNodes
            .map(n => this.extractNodeTextWithEmojis(n, excludeEls).trim())
            .filter(Boolean)
            .join('\n')
            .trim();
          if (joined) return joined;
        }

        const copyables = Array.from(el.querySelectorAll?.('.copyable-text') || [])
          .filter(c => !excludeEls.some(ex => ex && (ex === c || this._isInside(c, ex))));
        const dedupCopyables = copyables.filter(c => !copyables.some(o => o !== c && this._isInside(c, o)));
        if (dedupCopyables.length > 0) {
          const joined = dedupCopyables
            .map(c => this.extractNodeTextWithEmojis(c, excludeEls).trim())
            .filter(Boolean)
            .join('\n')
            .trim();
          if (joined) return joined;
        }

        // Fallback: full text minus excluded elements
        let raw = this.extractNodeTextWithEmojis(el, excludeEls).trim();
        if (quoteEl) {
          const qRaw = (quoteEl.innerText || quoteEl.textContent || '').trim();
          if (qRaw && raw.startsWith(qRaw)) {
            raw = raw.slice(qRaw.length).trim();
          }
        }
        return raw;
      }
    }
  }

  hashString(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) + hash) + str.charCodeAt(i);
      hash |= 0;
    }
    return 'wa_' + Math.abs(hash).toString(36);
  }

  healthCheck(doc = document) {
    const chatName = this.getChatName(doc);
    const results = [
      { name: 'scrollContainer', found: !!this.getScrollContainer(doc), selector: this.selectors.scrollContainer.primary },
      { name: 'chatHeader', found: Boolean(chatName && chatName !== 'WhatsApp chat' && chatName !== 'Unknown Chat'), selector: this.selectors.chatHeader.primary },
      { name: 'messageRow', found: !!doc.querySelector(this.selectors.messageRow.primary), selector: this.selectors.messageRow.primary }
    ];
    return { ok: results.every(r => r.found), results };
  }
}
