/**
 * scanner.js
 * Platform-independent ChatFlow scanning orchestrator.
 * Explicit Two-Phase state machine with Snapshot Overlap Merging:
 *   Phase 1 ("up"): Navigate to conversation beginning with multi-factor top detection
 *   Phase 2 ("down"): Forward sweep (at most 50% viewport) with DOM-settle wait & order-based overlap merging
 *   Phase 3 ("finalize"): Date validation, integrity report, and clean master transcript
 */

import { getAdapter } from './adapters/index.js';
import {
  resolveDirection,
  finalizeSenders,
  participantWarnings,
  quickDirectionCheck,
  toList
} from './direction.js';
import {
  isValidConversationDate,
  sanitizeSenderName,
  isTimeOrDateString,
  isBlockedUiName,
  isPhoneNumberLike,
  validatePersonName,
  cleanReactionsList
} from './selectors.js';

// ─── Constants ──────────────────────────────────────────────────────────────

const DOWNWARD_STEP_RATIO = 0.60;      // Step size ~60% of container clientHeight (~40% overlap)
const WHATSAPP_DOWNWARD_STEP_RATIO = 0.45; // Tighter step (~55% overlap) for tall WhatsApp document/media stacks
const VERIFY_STEP_RATIO = 0.30;        // Pass 2 verification step size (30% of clientHeight)
const DOM_QUIET_MS = 300;              // Required ms of no DOM mutations before reading
const DOM_MAX_WAIT_MS = 1500;          // Ceiling on DOM settle wait
const MUTATION_WAIT_MS = 1200;         // Max ms to wait for MutationObserver in Phase 1
export const BACKGROUND_STALL_MS = 30000;        // Relaxed stall timeout while tab is hidden
export const BACKGROUND_DOM_QUIET_MS = 350;      // Quiet window while virtualizer hydrates offscreen
export const BACKGROUND_DOM_MAX_WAIT_MS = 1400;  // Max settle wait in background tab
export const BACKGROUND_MUTATION_WAIT_MS = 2200; // Longer mutation wait in Phase 1 when hidden

function isTabHidden(doc = (typeof document !== 'undefined' ? document : null)) {
  return Boolean(doc && doc.hidden === true);
}

// ─── Debug Logger ────────────────────────────────────────────────────────────

function isDebugEnabled() {
  try {
    return window.__CHATFLOW_DEBUG__ === true ||
      (typeof localStorage !== 'undefined' && localStorage.getItem('chatflow_debug') === 'true');
  } catch (_) {
    return false;
  }
}

function debugLog(...args) {
  if (isDebugEnabled()) {
    console.log('[ChatFlow Scanner]', ...args);
  }
}

/**
 * Count out-of-order timestamps (>60s backwards jump in reading order) before clamping.
 * @param {Object[]} messages
 * @returns {number}
 */
export function countReadingOrderDateViolations(messages = []) {
  if (!Array.isArray(messages) || messages.length === 0) return 0;
  let count = 0;
  let runMs = null;
  for (const msg of messages) {
    if (!msg?.timestamp) continue;
    const d = new Date(msg.timestamp);
    if (!isValidConversationDate(d)) continue;
    const ms = d.getTime();
    if (runMs !== null && ms < runMs - 60000) {
      count++;
    } else {
      runMs = ms;
    }
  }
  return count;
}

/**
 * Decide whether Smart Verification (Pass 2) must run based on Pass 1 signals.
 * @param {Object} [signals={}]
 * @returns {{ needed: boolean, reasons: string[] }}
 */
export function shouldRunSmartVerification({
  noOverlapEventsCount = 0,
  gapEventsCount = 0,
  uniqueUnrecognized = 0,
  orphanRepliesCount = 0,
  directionLowConfidence = false,
  dateOrderViolationsCount = 0,
  stepErrorsCount = 0,
  backgroundStallSteps = 0
} = {}) {
  const reasons = [];
  if (noOverlapEventsCount > 0 || gapEventsCount > 0) reasons.push('gap_or_no_overlap');
  if (uniqueUnrecognized > 0) reasons.push('unrecognized_rows');
  if (orphanRepliesCount > 0) reasons.push('orphan_replies');
  if (directionLowConfidence) reasons.push('direction_warning');
  if (dateOrderViolationsCount > 0) reasons.push('date_order_violation');
  if (stepErrorsCount > 0) reasons.push('step_error');
  if (backgroundStallSteps > 0) reasons.push('background_stall_recovery');
  return { needed: reasons.length > 0, reasons };
}

// ─── Utilities ──────────────────────────────────────────────────────────────

/**
 * Sleep for `ms`, resolving early (without throwing) as soon as `signal` aborts
 * or `ctrl` is cancelled/finalized.
 * @param {number} ms
 * @param {AbortSignal|null} [signal]
 * @param {Object|null} [ctrl]
 * @returns {Promise<void>}
 */
export function abortableSleep(ms, signal = null, ctrl = null) {
  const sig = signal || ctrl?.signal || null;
  if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
    return Promise.resolve();
  }
  if (typeof ctrl?.sleepFn === 'function') {
    return Promise.resolve(ctrl.sleepFn(Math.max(0, ms), sig, ctrl));
  }
  return new Promise(resolve => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (sig && typeof sig.removeEventListener === 'function') {
        try { sig.removeEventListener('abort', finish); } catch (_) { }
      }
      resolve();
    };
    if (sig && typeof sig.addEventListener === 'function') {
      try { sig.addEventListener('abort', finish, { once: true }); } catch (_) { }
    }
    timer = setTimeout(finish, Math.max(0, ms));
    if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
      finish();
    }
  });
}

function randomDelay(min = 100, max = 200, ctrl = null) {
  const ms = min + Math.random() * (max - min);
  return abortableSleep(ms, ctrl?.signal || null, ctrl);
}

/**
 * Wait for DOM to be quiet (no mutations for quietMs, or max timeout maxWaitMs).
 * Uses ctrl.sleepFn when available so background-tab timers stay unthrottled.
 */
function waitForDomQuiet(container, quietMs = DOM_QUIET_MS, maxWaitMs = DOM_MAX_WAIT_MS, ctrl = null) {
  const sig = ctrl?.signal || null;
  if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
    return Promise.resolve();
  }
  const hidden = isTabHidden(ctrl?.doc);
  const effQuietMs = hidden ? Math.max(quietMs, BACKGROUND_DOM_QUIET_MS) : quietMs;
  const effMaxMs = hidden ? Math.max(maxWaitMs, BACKGROUND_DOM_MAX_WAIT_MS) : maxWaitMs;
  const useSleepFn = hidden && typeof ctrl?.sleepFn === 'function';

  return new Promise(resolve => {
    let resolved = false;
    let quietTimer = null;
    let maxTimer = null;
    let quietToken = 0;

    const cleanup = () => {
      if (!resolved) {
        resolved = true;
        if (quietTimer) clearTimeout(quietTimer);
        if (maxTimer) clearTimeout(maxTimer);
        try { obs.disconnect(); } catch (_) { }
        if (sig && typeof sig.removeEventListener === 'function') {
          try { sig.removeEventListener('abort', cleanup); } catch (_) { }
        }
        resolve();
      }
    };

    const resetQuietTimer = () => {
      if (resolved) return;
      const myToken = ++quietToken;
      if (useSleepFn) {
        Promise.resolve(ctrl.sleepFn(effQuietMs, sig, ctrl)).then(() => {
          if (!resolved && myToken === quietToken) cleanup();
        });
      } else {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(cleanup, effQuietMs);
      }
    };

    const obs = new MutationObserver(() => {
      resetQuietTimer();
    });

    if (sig && typeof sig.addEventListener === 'function') {
      try { sig.addEventListener('abort', cleanup, { once: true }); } catch (_) { }
    }

    try {
      obs.observe(container, { childList: true, subtree: true });
    } catch (_) {
      cleanup();
      return;
    }
    resetQuietTimer();
    if (useSleepFn) {
      Promise.resolve(ctrl.sleepFn(effMaxMs, sig, ctrl)).then(cleanup);
    } else {
      maxTimer = setTimeout(cleanup, effMaxMs);
    }

    if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
      cleanup();
    }
  });
}

function waitForMutations(container, timeoutMs = MUTATION_WAIT_MS, ctrl = null) {
  const sig = ctrl?.signal || null;
  if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
    return Promise.resolve(false);
  }
  const hidden = isTabHidden(ctrl?.doc);
  const effTimeoutMs = hidden ? Math.max(timeoutMs, BACKGROUND_MUTATION_WAIT_MS) : timeoutMs;
  const useSleepFn = hidden && typeof ctrl?.sleepFn === 'function';

  return new Promise(resolve => {
    let resolved = false;
    let timer = null;

    const cleanup = (val = false) => {
      if (!resolved) {
        resolved = true;
        if (timer) clearTimeout(timer);
        try { obs.disconnect(); } catch (_) { }
        if (sig && typeof sig.removeEventListener === 'function') {
          try { sig.removeEventListener('abort', onAbort); } catch (_) { }
        }
        resolve(Boolean(val));
      }
    };

    const onAbort = () => cleanup(false);

    const obs = new MutationObserver(() => cleanup(true));
    if (sig && typeof sig.addEventListener === 'function') {
      try { sig.addEventListener('abort', onAbort, { once: true }); } catch (_) { }
    }

    try {
      obs.observe(container, { childList: true, subtree: true });
    } catch (_) {
      cleanup(false);
      return;
    }

    if (useSleepFn) {
      Promise.resolve(ctrl.sleepFn(effTimeoutMs, sig, ctrl)).then(() => cleanup(false));
    } else {
      timer = setTimeout(() => cleanup(false), effTimeoutMs);
    }

    if (sig?.aborted || ctrl?.cancelled || ctrl?.finalized) {
      cleanup(false);
    }
  });
}

// ─── Snapshot Overlap Merging ───────────────────────────────────────────────

function mergeRowMetadata(mItem, sItem) {
  if (!mItem || !sItem) return;
  if (sItem.reactions && sItem.reactions.length > 0) {
    mItem.reactions = Array.from(new Set([...(mItem.reactions || []), ...sItem.reactions]));
  }
  if (!mItem.timestamp && sItem.timestamp) {
    mItem.timestamp = sItem.timestamp;
    mItem.timestampSource = sItem.timestampSource || null;
    mItem.timestampApproximate = sItem.timestampApproximate;
    if (sItem.timestampSource === 'explicit') mItem.bubbleTime = null;
  } else if (mItem.timestampSource === 'inferred' && sItem.timestamp) {
    if (sItem.timestampSource === 'explicit') {
      mItem.timestamp = sItem.timestamp;
      mItem.timestampSource = 'explicit';
      mItem.bubbleTime = null;
      mItem.timestampApproximate = sItem.timestampApproximate;
    } else if (sItem.timestampSource === 'inferred') {
      const mMs = new Date(mItem.timestamp).getTime();
      const sMs = new Date(sItem.timestamp).getTime();
      if (!isNaN(sMs) && (isNaN(mMs) || sMs > mMs)) {
        mItem.timestamp = sItem.timestamp;
      }
    }
  }
  if (!mItem.bubbleTime && sItem.bubbleTime && mItem.timestampSource !== 'explicit') {
    mItem.bubbleTime = sItem.bubbleTime;
  }
  if (!mItem.authorJid && sItem.authorJid) {
    mItem.authorJid = sItem.authorJid;
  }
  if (!mItem.senderRaw && sItem.senderRaw) {
    mItem.senderRaw = sItem.senderRaw;
  } else if (mItem.senderRaw && sItem.senderRaw && isPhoneNumberLike(mItem.senderRaw) && !isPhoneNumberLike(sItem.senderRaw)) {
    mItem.senderRaw = sItem.senderRaw;
  }
  if (!mItem.replyTo && sItem.replyTo) {
    mItem.replyTo = sItem.replyTo;
  }
}

/**
 * Compare two message rows for equality.
 * Uses authoritative DOM IDs if present; otherwise matches type, text, and sender/direction.
 */
export function isRowMatch(a, b) {
  if (!a || !b) return false;
  if (a.domId && b.domId) return a.domId === b.domId;
  if (a.type !== b.type || a.text !== b.text) return false;
  if (a.sender !== b.sender && Boolean(a.isMe) !== Boolean(b.isMe)) return false;
  // If reply quotes exist, verify they match
  const qA = typeof a.replyTo === 'object' ? a.replyTo?.text : a.replyTo;
  const qB = typeof b.replyTo === 'object' ? b.replyTo?.text : b.replyTo;
  if (qA && qB && qA !== qB) return false;
  return true;
}

/**
 * Append rows from snapshot to masterList while skipping any row already present
 * in masterList (by domId or recent tail match).
 * @param {Object[]} masterList
 * @param {Object[]} rows
 * @returns {number} count of newly appended rows
 */
export function appendDeduplicated(masterList, rows, opts = {}) {
  const { domIdOnly = false } = opts;
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const existingDomIds = new Set();
  for (let i = 0; i < masterList.length; i++) {
    if (masterList[i]?.domId) existingDomIds.add(masterList[i].domId);
  }
  const tailStart = Math.max(0, masterList.length - 80);
  let appended = 0;
  for (const sItem of rows) {
    if (!sItem) continue;
    if (sItem.domId && existingDomIds.has(sItem.domId)) continue;
    if (!sItem.domId && !domIdOnly) {
      let dupInTail = false;
      for (let mIdx = masterList.length - 1; mIdx >= tailStart; mIdx--) {
        if (isRowMatch(masterList[mIdx], sItem)) {
          dupInTail = true;
          break;
        }
      }
      if (dupInTail) continue;
    }
    masterList.push(sItem);
    if (sItem.domId) existingDomIds.add(sItem.domId);
    appended++;
  }
  return appended;
}

/**
 * Merge a new snapshot into masterList by finding the longest overlap between
 * the end of masterList and the start of snapshot, with an anchor/subsequence
 * fallback for virtualized DOMs where an older top row remains mounted or an
 * intermediate row is lazily rendered.
 * Preserves identical consecutive messages ("Ok", "Ok", "Ok").
 * @param {Object[]} masterList
 * @param {Object[]} snapshot
 * @returns {{ overlap: number, appended: number }}
 */
export function mergeSnapshot(masterList, snapshot) {
  if (!snapshot || snapshot.length === 0) {
    return { overlap: 0, appended: 0 };
  }

  if (masterList.length === 0) {
    masterList.push(...snapshot);
    return { overlap: 0, appended: snapshot.length };
  }

  // Pass 1: Fast exact contiguous suffix-of-masterList to prefix-of-snapshot match
  const maxK = Math.min(snapshot.length, masterList.length);
  let bestK = 0;

  for (let k = maxK; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      const mIdx = masterList.length - k + i;
      if (!isRowMatch(masterList[mIdx], snapshot[i])) {
        match = false;
        break;
      }
    }
    if (match) {
      bestK = k;
      break;
    }
  }

  if (bestK > 0) {
    // Merge newer metadata (reactions, explicit timestamps) into overlapping rows
    for (let i = 0; i < bestK; i++) {
      mergeRowMetadata(masterList[masterList.length - bestK + i], snapshot[i]);
    }

    const toAppend = snapshot.slice(bestK);
    const appended = appendDeduplicated(masterList, toAppend, { domIdOnly: true });
    return { overlap: bestK, appended };
  }

  // Pass 2: Anchor / Subsequence overlap fallback in the recent tail of masterList
  // Handles virtualized DOM re-ordering, backtracks, or a lazy-rendered row in the overlap window.
  const tailWindow = Math.min(masterList.length, 200);
  const tailStart = masterList.length - tailWindow;
  let matchedCount = 0;
  let lastMatchedSnapIdx = -1;
  let searchFromMasterIdx = tailStart;
  const matchedSnapToMaster = new Map();

  for (let sIdx = 0; sIdx < snapshot.length; sIdx++) {
    const sItem = snapshot[sIdx];
    if (!sItem) continue;

    let foundMIdx = -1;
    // Prefer exact domId match anywhere in the tail window
    if (sItem.domId) {
      for (let mIdx = masterList.length - 1; mIdx >= tailStart; mIdx--) {
        if (masterList[mIdx]?.domId === sItem.domId) {
          foundMIdx = mIdx;
          break;
        }
      }
    } else {
      // Order-preserving match in the tail window for rows without domId
      for (let mIdx = searchFromMasterIdx; mIdx < masterList.length; mIdx++) {
        if (isRowMatch(masterList[mIdx], sItem)) {
          foundMIdx = mIdx;
          break;
        }
      }
    }

    if (foundMIdx !== -1) {
      mergeRowMetadata(masterList[foundMIdx], sItem);
      matchedCount++;
      lastMatchedSnapIdx = sIdx;
      matchedSnapToMaster.set(sIdx, foundMIdx);
      searchFromMasterIdx = Math.max(searchFromMasterIdx, foundMIdx + 1);
    }
  }

  if (matchedCount > 0) {
    let insertedInterior = 0;
    const allDomIds = new Set();
    for (let i = 0; i < masterList.length; i++) {
      if (masterList[i]?.domId) allDomIds.add(masterList[i].domId);
    }

    // Recover interior lazy-rendered rows (both with new domId and non-domId rows absent between anchors)
    for (let sIdx = 0; sIdx < lastMatchedSnapIdx; sIdx++) {
      if (matchedSnapToMaster.has(sIdx)) continue;
      const sItem = snapshot[sIdx];
      if (!sItem) continue;

      let prevM = -1;
      for (let p = sIdx - 1; p >= 0; p--) {
        if (matchedSnapToMaster.has(p)) {
          prevM = matchedSnapToMaster.get(p);
          break;
        }
      }
      let nextM = -1;
      for (let n = sIdx + 1; n <= lastMatchedSnapIdx; n++) {
        if (matchedSnapToMaster.has(n)) {
          nextM = matchedSnapToMaster.get(n);
          break;
        }
      }

      if (sItem.domId) {
        if (allDomIds.has(sItem.domId)) continue;
      } else {
        if (prevM === -1 || nextM === -1) continue;
        let dupBetween = false;
        for (let m = prevM; m <= nextM; m++) {
          if (isRowMatch(masterList[m], sItem)) {
            dupBetween = true;
            break;
          }
        }
        if (dupBetween) continue;
      }

      const insertAt = prevM !== -1 ? prevM + 1 : nextM;
      if (insertAt >= 0) {
        masterList.splice(insertAt, 0, sItem);
        if (sItem.domId) allDomIds.add(sItem.domId);
        insertedInterior++;
        for (const [k, v] of matchedSnapToMaster.entries()) {
          if (v >= insertAt) matchedSnapToMaster.set(k, v + 1);
        }
        matchedSnapToMaster.set(sIdx, insertAt);
      }
    }

    const remaining = snapshot.slice(lastMatchedSnapIdx + 1);
    const appended = insertedInterior + appendDeduplicated(masterList, remaining);
    return { overlap: matchedCount, appended };
  }

  return { overlap: 0, appended: 0 };
}

/**
 * Reconcile a second verification pass (`verifyList`) against Pass 1 (`masterList`)
 * in reading order. Any row seen in `verifyList` but absent from `masterList` is
 * inserted at its anchored reading-order position; any row present in `masterList`
 * within the covered range that `verifyList` missed is reported as a difference.
 *
 * @param {Object[]} masterList
 * @param {Object[]} verifyList
 * @returns {{ differencesCount: number, recoveredCount: number, missedInPass1: Object[], missedInPass2: Object[], details: Object[] }}
 */
export function reconcileVerificationPass(masterList, verifyList) {
  const details = [];
  const missedInPass1 = [];
  const missedInPass2 = [];
  if (!Array.isArray(verifyList) || verifyList.length === 0) {
    return { differencesCount: 0, recoveredCount: 0, missedInPass1, missedInPass2, details };
  }

  // Track which masterList indices were matched (and preserve non-decreasing order)
  const usedMasterIdx = new Set();
  const verifyToMaster = new Array(verifyList.length).fill(-1);
  let cursor = 0;

  for (let vIdx = 0; vIdx < verifyList.length; vIdx++) {
    const vItem = verifyList[vIdx];
    if (!vItem) continue;
    let foundIdx = -1;
    // First search forward from cursor to respect order with repeated short texts ("Ok", "Ho")
    for (let mIdx = cursor; mIdx < masterList.length; mIdx++) {
      if (!usedMasterIdx.has(mIdx) && isRowMatch(masterList[mIdx], vItem)) {
        foundIdx = mIdx;
        break;
      }
    }
    // Fallback: search slightly before cursor by domId if virtualized order shifted
    if (foundIdx === -1 && vItem.domId) {
      for (let mIdx = 0; mIdx < masterList.length; mIdx++) {
        if (!usedMasterIdx.has(mIdx) && masterList[mIdx]?.domId === vItem.domId) {
          foundIdx = mIdx;
          break;
        }
      }
    }
    if (foundIdx !== -1) {
      usedMasterIdx.add(foundIdx);
      verifyToMaster[vIdx] = foundIdx;
      mergeRowMetadata(masterList[foundIdx], vItem);
      if (foundIdx >= cursor) cursor = foundIdx + 1;
    }
  }

  // Determine range of masterList covered by verifyList so we can detect Pass 2 misses too
  const matchedMasterIndices = verifyToMaster.filter(idx => idx !== -1).sort((a, b) => a - b);
  if (matchedMasterIndices.length > 0) {
    const spanStart = matchedMasterIndices[0];
    const spanEnd = matchedMasterIndices[matchedMasterIndices.length - 1];
    for (let mIdx = spanStart; mIdx <= spanEnd; mIdx++) {
      if (!usedMasterIdx.has(mIdx)) {
        const mItem = masterList[mIdx];
        missedInPass2.push(mItem);
        details.push({
          kind: 'missed_in_pass2',
          masterIndex: mIdx,
          type: mItem?.type || 'text',
          preview: (mItem?.text || '').slice(0, 40)
        });
      }
    }
  }

  // Insert items from verifyList that Pass 1 missed at their anchored position.
  // Walk backwards or adjust offsets as we splice so indices stay valid.
  let insertedCount = 0;
  for (let vIdx = 0; vIdx < verifyList.length; vIdx++) {
    if (verifyToMaster[vIdx] !== -1) continue;
    const vItem = verifyList[vIdx];
    if (!vItem) continue;

    // Find closest previous matched anchor in verifyList
    let insertAt = -1;
    for (let p = vIdx - 1; p >= 0; p--) {
      if (verifyToMaster[p] !== -1) {
        insertAt = verifyToMaster[p] + 1;
        break;
      }
    }
    if (insertAt === -1) {
      // Find closest next matched anchor
      for (let n = vIdx + 1; n < verifyList.length; n++) {
        if (verifyToMaster[n] !== -1) {
          insertAt = verifyToMaster[n];
          break;
        }
      }
    }
    if (insertAt === -1) {
      insertAt = masterList.length;
    }

    masterList.splice(insertAt, 0, vItem);
    verifyToMaster[vIdx] = insertAt;
    // Shift subsequent cached master indices >= insertAt by +1
    for (let k = vIdx + 1; k < verifyToMaster.length; k++) {
      if (verifyToMaster[k] >= insertAt) verifyToMaster[k]++;
    }
    insertedCount++;
    missedInPass1.push(vItem);
    details.push({
      kind: 'recovered_in_pass2',
      insertedAt: insertAt,
      type: vItem?.type || 'text',
      preview: (vItem?.text || '').slice(0, 40)
    });
  }

  return {
    differencesCount: missedInPass1.length + missedInPass2.length,
    recoveredCount: insertedCount,
    missedInPass1,
    missedInPass2,
    details
  };
}

// ─── Scan Session (3-phase state machine, manual start) ──────────────────────
//
//   idle ──loadHistory()──▶ loading ──(beginning | stall | stop)──▶ ready
//   ready ──loadHistory()──▶ loading            (Load more history)
//   ready ──startReading()──▶ reading ──▶ preparing ──▶ done
//   any ──cancel()──▶ cancelled (everything discarded)
//
// Phase 1 ("loading") only loads history into the page. It NEVER extracts or counts messages.
// "ready" is completely passive: read-only MutationObserver for the oldest date, nothing else.
// Phase 2 ("reading") is the ONLY pass that collects and counts messages (counter starts at 0).
// Phase 3 ("preparing") finalizes: direction, names, dates, integrity, stats.

export const STALL_MS = 10000;             // no growth for ~10s => stalled
export const PHASE1_SAFETY_CAP_MS = 15 * 60 * 1000;
export const UI_EMIT_INTERVAL_MS = 250;    // <= 4 UI updates per second
export const READY_WATCH_INTERVAL_MS = 500; // <= 2 updates per second
export const DIRECTION_CHECK_EVERY = 200;

// Reasons that prove we are at the REAL beginning of the chat
export const TRUE_BEGINNING_REASONS = new Set([
  'whatsapp_encryption_notice',
  'chat_secure_notice',
  'intro_block_detected'
]);

export class ScanController {
  constructor() {
    this.cancelled = false;
    this.finalized = false; // adapters read this as "stop loading now"
    this.stopReason = null;
    this.phaseController = null;
  }
  get signal() {
    return this.phaseController ? this.phaseController.signal : null;
  }
  resetPhaseSignal() {
    if (this.phaseController) {
      try { this.phaseController.abort('phase_reset'); } catch (_) { }
    }
    this.phaseController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    return this.signal;
  }
  cancel() {
    this.cancelled = true;
    this.stopReason = 'user_cancel';
    if (this.phaseController) {
      try { this.phaseController.abort('user_cancel'); } catch (_) { }
    }
  }
  finalize() {
    this.finalized = true;
    this.stopReason = 'user_stop';
    if (this.phaseController) {
      try { this.phaseController.abort('user_stop'); } catch (_) { }
    }
  }
}

export class ScanSession extends ScanController {
  /**
   * @param {(payload:Object)=>void} onEvent receives progress/state payloads
   * @param {{adapter?:Object, container?:Element, doc?:Document}} [env] injectable for tests
   */
  constructor(onEvent = () => { }, env = {}) {
    super();
    this.onEvent = onEvent;
    this.env = env;
    this.state = 'idle';
    this.adapter = null;
    this.container = null;
    this.chatName = '';
    this.chatType = 'one-to-one';
    this.profileName = null;
    this.beginningReached = false;
    this.endReason = null;
    this.oldestDate = null;
    this.rounds = 0;
    this._lastEmit = 0;
    this._observer = null;
    this._watchTimer = null;
    this.phase1StartedAt = 0;
    this.sleepFn = typeof env.sleep === 'function' ? env.sleep : null;
    this.wasBackgrounded = false;
    this.lastProgress = null;
    this.backgroundStallSteps = 0;
  }

  // ── plumbing ──────────────────────────────────────────────────────────────

  get doc() { return this.env.doc || document; }

  emit(payload, force = false) {
    const full = {
      state: this.state,
      chatName: this.chatName,
      platform: this.adapter?.name,
      ...payload
    };
    this.lastProgress = full;
    const now = Date.now();
    if (!force && now - this._lastEmit < UI_EMIT_INTERVAL_MS) return;
    this._lastEmit = now;
    try {
      this.onEvent(full);
    } catch (_) { }
  }

  setState(state, extra = {}) {
    this.state = state;
    this.emit({ phase: state, ...extra }, true);
  }

  _init() {
    if (this.adapter) return;
    const adapter = this.env.adapter || getAdapter(window.location.href);
    if (!adapter) {
      throw new Error('Unsupported platform. ChatFlow supports WhatsApp Web and Facebook Messenger.');
    }
    this.adapter = adapter;
    try {
      const health = adapter.healthCheck ? adapter.healthCheck(this.doc) : { ok: true, results: [] };
      if (health && !health.ok) {
        const missing = toList(health.results).filter(r => r && !r.found).map(r => r.name).join(', ');
        debugLog(`${adapter.name} selector warning:`, missing);
      }
    } catch (err) {
      debugLog('healthCheck warning:', err);
    }
    this.container = this.env.container || adapter.getScrollContainer(this.doc);
    if (!this.container) {
      throw new Error(`Unable to locate ${adapter.name} message container. Please make sure a chat is open.`);
    }
    this.chatName = adapter.getChatName(this.doc);
    this.chatType = adapter.detectChatType ? adapter.detectChatType(this.doc) : 'one-to-one';
    this.profileName = adapter.detectMyProfileName ? adapter.detectMyProfileName(this.doc) : null;
  }

  _check() {
    if (this.cancelled) throw new Error('CANCELLED');
  }

  _peekOldest() {
    try {
      const d = this.adapter?.peekOldestDate?.(this.doc);
      if (d && isValidConversationDate(d)) {
        if (!this.oldestDate || d < this.oldestDate) this.oldestDate = d;
        return d;
      }
    } catch (_) { }
    return this.oldestDate;
  }

  // ── Phase 1: load history (no extraction, no counting) ────────────────────

  /**
   * Loads as much history as possible, then enters "ready". Never starts Phase 2.
   * @returns {Promise<{beginningReached:boolean, reason:string, oldestDate:string|null, stalled:boolean}>}
   */
  async loadHistory(options = {}) {
    if (typeof options?.debug === 'boolean' && typeof window !== 'undefined') {
      try { window.__CHATFLOW_DEBUG__ = options.debug; } catch (_) { }
    }
    this._init();
    this._check();
    this.stopWatching();
    this.finalized = false; // a previous "Stop loading" must not stop this new round
    this.stopReason = null;
    const phaseSignal = this.resetPhaseSignal();
    this.rounds++;
    this.adapter.promptClickCount = 0;
    this.adapter.resetSessionDates?.();

    const container = this.container;
    const adapter = this.adapter;
    this.setState('loading', { oldestDate: this._iso(this._peekOldest()), elapsedMs: 0, stalled: false });

    const tracker = { attempts: 0, scrollTopZeroChecks: 0, topStableCount: 0, lastTopSig: null, isBackground: isTabHidden(this.doc) };
    if (tracker.isBackground) this.wasBackgrounded = true;
    const startedAt = Date.now();
    this.phase1StartedAt = startedAt;
    let lastGrowthAt = startedAt;
    let lastHeight = container.scrollHeight;
    let lastOldest = this._peekOldest()?.getTime() || 0;
    let reason = 'stalled';
    let beginning = false;
    let stalled = false;

    while (true) {
      this._check();
      if (this.finalized || phaseSignal?.aborted) { reason = 'user_stop'; break; }

      const hidden = isTabHidden(this.doc);
      if (hidden) this.wasBackgrounded = true;
      tracker.isBackground = hidden;
      const effectiveStallMs = hidden ? BACKGROUND_STALL_MS : STALL_MS;
      const effectiveMutMs = hidden ? BACKGROUND_MUTATION_WAIT_MS : MUTATION_WAIT_MS;

      const top = adapter.hasReachedTop(container, this.doc, tracker);
      if (top && top.reached) {
        reason = top.reason || 'top';
        beginning = TRUE_BEGINNING_REASONS.has(reason);
        break;
      }

      const now = Date.now();
      if (now - lastGrowthAt >= effectiveStallMs) { reason = 'stalled'; stalled = true; break; }
      if (now - startedAt >= PHASE1_SAFETY_CAP_MS) { reason = 'safety_cap'; stalled = true; break; }

      tracker.attempts++;
      await adapter.scrollToLoadOlder(container, this.doc, (extra) => {
        if (this.finalized || phaseSignal?.aborted || this.state !== 'loading') return;
        this.emit({
          phase: 'loading',
          syncing: extra?.phase === 'syncing_phone',
          oldestDate: this._iso(this.oldestDate),
          elapsedMs: Date.now() - startedAt,
          stalled: Date.now() - lastGrowthAt >= effectiveStallMs * 0.6
        });
      }, this);
      this._check();
      if (this.finalized || phaseSignal?.aborted) { reason = 'user_stop'; break; }

      await waitForMutations(container, effectiveMutMs, this);
      this._check();
      if (this.finalized || phaseSignal?.aborted) { reason = 'user_stop'; break; }

      await randomDelay(80, 160, this);
      this._check();
      if (this.finalized || phaseSignal?.aborted) { reason = 'user_stop'; break; }

      tracker.scrollTopZeroChecks = container.scrollTop <= 2 ? tracker.scrollTopZeroChecks + 1 : 0;

      // Growth = the page got taller or an older date appeared
      const oldest = this._peekOldest()?.getTime() || 0;
      if (container.scrollHeight > lastHeight + 2 || (oldest && (!lastOldest || oldest < lastOldest))) {
        lastGrowthAt = Date.now();
        tracker.attempts = 0;
        tracker.topStableCount = 0;
      }
      lastHeight = container.scrollHeight;
      lastOldest = oldest || lastOldest;

      this.emit({
        phase: 'loading',
        oldestDate: this._iso(this.oldestDate),
        elapsedMs: Date.now() - startedAt,
        stalled: Date.now() - lastGrowthAt >= effectiveStallMs * 0.6
      });
    }

    this.beginningReached = beginning;
    this.endReason = reason;
    debugLog('Phase 1 ended', { reason, beginning, rounds: this.rounds, oldest: this.oldestDate });
    if (this.state !== 'ready') {
      this._enterReady();
    }
    return this.readySnapshot({ stalled });
  }

  /** User pressed "Stop loading": ends Phase 1 immediately and goes to "Ready to scan" (never starts counting). */
  stopLoading() {
    this.finalize();
    if (this.state === 'loading') {
      this.endReason = 'user_stop';
      this._enterReady();
    }
    return this.readySnapshot({ status: 'phase1_stopped' });
  }

  // ── Ready (passive) ───────────────────────────────────────────────────────

  readySnapshot(extra = {}) {
    return {
      beginningReached: this.beginningReached,
      reason: this.endReason,
      oldestDate: this._iso(this._peekOldest()),
      detectedMyName: validatePersonName(this.profileName, { contactName: this.chatName }) || null,
      ...extra
    };
  }

  _enterReady() {
    this.setState('ready', this.readySnapshot());
    this.startWatching();
  }

  /** Read-only observer: lets the "History loaded back to ..." line follow manual scrolling. */
  startWatching() {
    this.stopWatching();
    const container = this.container;
    if (!container || typeof MutationObserver === 'undefined') return;
    const tick = () => {
      this._watchTimer = null;
      if (this.state !== 'ready' || this.cancelled) return;
      const before = this.oldestDate ? this.oldestDate.getTime() : 0;
      const d = this._peekOldest();
      const beginning = (() => {
        try {
          const r = this.adapter.hasReachedTop(container, this.doc, null);
          return !!(r && r.reached && TRUE_BEGINNING_REASONS.has(r.reason));
        } catch (_) { return false; }
      })();
      const changed = (d ? d.getTime() : 0) !== before;
      if (changed || beginning !== this.beginningReached) {
        if (beginning) this.beginningReached = true;
        this.emit({ phase: 'ready', ...this.readySnapshot(), oldestChanged: changed }, true);
      }
    };
    this._observer = new MutationObserver(() => {
      if (!this._watchTimer) this._watchTimer = setTimeout(tick, READY_WATCH_INTERVAL_MS);
    });
    this._observer.observe(container, { childList: true, subtree: true });
  }

  stopWatching() {
    if (this._observer) { try { this._observer.disconnect(); } catch (_) { } }
    this._observer = null;
    if (this._watchTimer) clearTimeout(this._watchTimer);
    this._watchTimer = null;
  }

  // ── Phase 2 + 3: read downward (the ONLY counting pass) ───────────────────

  /**
   * @param {{myNameOverride?:string}} [options]
   */
  async startReading(options = {}) {
    if (typeof options?.debug === 'boolean' && typeof window !== 'undefined') {
      try { window.__CHATFLOW_DEBUG__ = options.debug; } catch (_) { }
    }
    this._init();
    this._check();
    if (this.state === 'loading') throw new Error('Still loading history. Stop loading first.');
    this.stopWatching();
    this.finalized = false;
    this.stopReason = null;
    const phaseSignal = this.resetPhaseSignal();

    const adapter = this.adapter;
    const container = this.container;
    const isWhatsApp = adapter.name === 'WhatsApp';

    // Phase 2 starts: counter resets to 0, scroll to the very top of what is loaded
    const masterList = [];
    let overlapMergesCount = 0;
    let noOverlapEventsCount = 0;
    let pass1StepErrors = Number(options.stepErrorCount) || 0;
    const gapEvents = [];
    const startedAt = Date.now();
    let lastPercent = 0;
    let directionLowLive = false;
    let nextDirectionCheck = DIRECTION_CHECK_EVERY;

    const progressPayload = () => {
      const maxScroll = Math.max(1, container.scrollHeight - container.clientHeight);
      const raw = Math.round((container.scrollTop / maxScroll) * 100);
      lastPercent = Math.min(100, Math.max(lastPercent, raw)); // monotonic
      const elapsed = (Date.now() - startedAt) / 1000;
      const rate = elapsed > 0.5 ? masterList.length / elapsed : 0;
      const eta = lastPercent >= 3 ? Math.round(elapsed * (100 - lastPercent) / lastPercent) : null;
      let current = null;
      for (let i = masterList.length - 1; i >= 0; i--) {
        if (masterList[i].timestamp) { current = masterList[i].timestamp; break; }
      }
      return {
        phase: 'reading',
        count: masterList.length,
        percent: lastPercent,
        currentDate: current,
        rate: Math.round(rate * 10) / 10,
        etaSec: eta,
        elapsedMs: Date.now() - startedAt,
        directionLow: directionLowLive
      };
    };

    this.setState('reading', { count: 0, percent: 0, currentDate: null, rate: 0, etaSec: null, elapsedMs: 0 });

    adapter.resetSessionDates?.();
    adapter.resetAuditStats?.();
    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    await waitForDomQuiet(container, DOM_QUIET_MS, DOM_MAX_WAIT_MS, this);
    this._check();

    // Re-anchor to true top if older messages were prepended while settling
    if (container.scrollTop > 20) {
      container.scrollTop = 0;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
      await waitForDomQuiet(container, DOM_QUIET_MS, DOM_MAX_WAIT_MS, this);
      this._check();
    }

    mergeSnapshot(masterList, adapter.extractMessages(this.doc));
    this.emit(progressPayload());

    if (isTabHidden(this.doc)) this.wasBackgrounded = true;
    const onVisChange = () => {
      if (isTabHidden(this.doc)) this.wasBackgrounded = true;
    };
    if (this.doc && typeof this.doc.addEventListener === 'function') {
      try { this.doc.addEventListener('visibilitychange', onVisChange); } catch (_) { }
    }

    let atBottomCount = 0;
    let lastScrollTop = -1;
    let forwardSteps = 0;
    let consecutiveEmptyBgSteps = 0;
    const maxForwardSteps = 20000;
    let userStopped = false;

    try {
      while (forwardSteps < maxForwardSteps) {
        this._check();
        if (this.finalized || phaseSignal?.aborted) { userStopped = true; break; }

        const hidden = isTabHidden(this.doc);
        if (hidden) this.wasBackgrounded = true;
        const atBottomTarget = hidden ? 4 : 3;
        if (atBottomCount >= atBottomTarget) break;

        const prevScrollTop = container.scrollTop;
        const stepRatio = hidden
          ? (isWhatsApp ? 0.40 : 0.45)
          : (isWhatsApp ? WHATSAPP_DOWNWARD_STEP_RATIO : DOWNWARD_STEP_RATIO);
        const step = Math.max(180, Math.floor(container.clientHeight * stepRatio));
        container.scrollTop += step;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        if (hidden && typeof WheelEvent === 'function') {
          try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: step, bubbles: true })); } catch (_) {}
        }
        forwardSteps++;

        await waitForDomQuiet(
          container,
          hidden ? BACKGROUND_DOM_QUIET_MS : DOM_QUIET_MS,
          hidden ? BACKGROUND_DOM_MAX_WAIT_MS : DOM_MAX_WAIT_MS,
          this
        );
        this._check();
        if (this.finalized || phaseSignal?.aborted) { userStopped = true; break; }

        let snapshot = adapter.extractMessages(this.doc);
        let mergeRes = mergeSnapshot(masterList, snapshot);

        if (mergeRes.appended > 0) {
          consecutiveEmptyBgSteps = 0;
        } else if (
          hidden &&
          container.scrollTop !== prevScrollTop &&
          !adapter.hasReachedBottom(container, this.doc).reached
        ) {
          consecutiveEmptyBgSteps++;
          // Only nudge when completely blank or stuck for 2+ consecutive steps (avoid stalling on single tall images)
          if (snapshot.length === 0 || consecutiveEmptyBgSteps >= 2) {
            const curTop = container.scrollTop;
            container.scrollTop = Math.max(0, curTop - 2);
            container.scrollTop = curTop;
            container.dispatchEvent(new Event('scroll', { bubbles: true }));
            if (typeof WheelEvent === 'function') {
              try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true })); } catch (_) {}
            }
            await waitForMutations(container, 700, this);
            await waitForDomQuiet(container, BACKGROUND_DOM_QUIET_MS, 1000, this);
            this._check();
            snapshot = adapter.extractMessages(this.doc);
            mergeRes = mergeSnapshot(masterList, snapshot);
            if (mergeRes.appended > 0) {
              consecutiveEmptyBgSteps = 0;
            } else if (snapshot.length === 0 || consecutiveEmptyBgSteps >= 3) {
              this.backgroundStallSteps++;
            }
          }
        }

        if (mergeRes.overlap > 0) {
          overlapMergesCount++;
        } else if (snapshot.length > 0 && masterList.length > 0 && container.scrollTop !== prevScrollTop) {
          const retryScrollTop = prevScrollTop + Math.max(80, Math.floor(step * 0.5));
          container.scrollTop = retryScrollTop;
          container.dispatchEvent(new Event('scroll', { bubbles: true }));
          await waitForDomQuiet(
            container,
            hidden ? BACKGROUND_DOM_QUIET_MS : DOM_QUIET_MS,
            hidden ? BACKGROUND_DOM_MAX_WAIT_MS : DOM_MAX_WAIT_MS,
            this
          );
          this._check();
          const retrySnap = adapter.extractMessages(this.doc);
          const retryMerge = mergeSnapshot(masterList, retrySnap);
          const gapEvent = {
            step: forwardSteps,
            prevScrollTop,
            failedScrollTop: prevScrollTop + step,
            retryScrollTop,
            recovered: retryMerge.overlap > 0,
            retryOverlap: retryMerge.overlap,
            appended: retryMerge.appended
          };
          gapEvents.push(gapEvent);
          if (retryMerge.overlap > 0) {
            overlapMergesCount++;
          } else {
            noOverlapEventsCount++;
            debugLog('No overlap detected after backtrack. Appending deduplicated snapshot to avoid message loss.');
            appendDeduplicated(masterList, retrySnap);
          }
        }

        // Live direction self-check every 200 messages (cheap, non-mutating, non-fatal)
        if (masterList.length >= nextDirectionCheck) {
          nextDirectionCheck = masterList.length + DIRECTION_CHECK_EVERY;
          try {
            const q = quickDirectionCheck(masterList, this.chatType);
            directionLowLive = !!q.low;
            if (q.low) debugLog('Live direction check: LOW CONFIDENCE', q);
          } catch (liveErr) {
            pass1StepErrors++;
            debugLog('Live direction check warning:', liveErr);
          }
        }

        this.emit(progressPayload());

        const bottomResult = adapter.hasReachedBottom(container, this.doc);
        const isStuck = (container.scrollTop === lastScrollTop);
        if (bottomResult.reached || isStuck) {
          atBottomCount++;
          await abortableSleep(hidden ? 400 : 220, phaseSignal, this);
          this._check();
          if (this.finalized || phaseSignal?.aborted) { userStopped = true; break; }
          mergeSnapshot(masterList, adapter.extractMessages(this.doc));
        } else {
          atBottomCount = 0;
          lastScrollTop = container.scrollTop;
        }
      }
    } finally {
      if (this.doc && typeof this.doc.removeEventListener === 'function') {
        try { this.doc.removeEventListener('visibilitychange', onVisChange); } catch (_) { }
      }
    }
    this._check();

    if (!userStopped) {
      container.scrollTop = container.scrollHeight;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
      await waitForDomQuiet(container, DOM_QUIET_MS, 1000, this);
      this._check();
      mergeSnapshot(masterList, adapter.extractMessages(this.doc));
    }

    // Last Pass 1 reading counter == Pass 1 captured count (forced, un-throttled)
    lastPercent = 100;
    this.emit({ ...progressPayload(), percent: 100 }, true);
    const pass1DurationMs = Date.now() - startedAt;

    // Snapshot primary sweep audit before verification pass runs (avoids double-counting candidate rows)
    const pass1Audit = adapter.getAuditSnapshot ? adapter.getAuditSnapshot() : null;

    // Smart Verification trigger evaluation (or Thorough Scan override)
    let smartCheck = { needed: false, reasons: [] };
    if (!userStopped) {
      let dirWarn = directionLowLive;
      let resolvedChatType = this.chatType;
      try {
        if (isWhatsApp && masterList.some(m => typeof m.domId === 'string' && m.domId.includes('@g.us'))) {
          resolvedChatType = 'group';
          this.chatType = 'group';
        } else if (!isWhatsApp && !adapter.detectChatType) {
          const namesMap = new Map();
          for (const m of masterList) {
            if (m.type === 'system' || m.isMe) continue;
            const c = sanitizeSenderName(m.sender);
            if (c) namesMap.set(c, (namesMap.get(c) || 0) + 1);
          }
          resolvedChatType = [...namesMap.values()].filter(n => n >= 3).length >= 2 ? 'group' : 'one-to-one';
        }
        const dirRes = resolveDirection(masterList, {
          chatType: resolvedChatType,
          chatName: this.chatName,
          myName: validatePersonName(this.profileName, { contactName: this.chatName })
        });
        dirWarn = Boolean(dirRes?.lowConfidence);
      } catch (checkErr) {
        pass1StepErrors++;
        debugLog('Post-Pass1 direction check error:', checkErr);
      }
      const pass1Unrec = Math.max(
        masterList.filter(m => m.type === 'unrecognized').length,
        pass1Audit?.uniqueUnrecognized ?? pass1Audit?.unrecognizedCount ?? 0
      );
      const pass1Orphan = pass1Audit?.orphanRepliesCount || 0;
      const pass1DateViolations = countReadingOrderDateViolations(masterList);
      smartCheck = shouldRunSmartVerification({
        noOverlapEventsCount,
        gapEventsCount: gapEvents.length,
        uniqueUnrecognized: pass1Unrec,
        orphanRepliesCount: pass1Orphan,
        directionLowConfidence: dirWarn,
        dateOrderViolationsCount: pass1DateViolations,
        stepErrorsCount: pass1StepErrors,
        backgroundStallSteps: this.backgroundStallSteps
      });
    }

    const thoroughRequested = Boolean(options.thoroughVerify || options.verifyPass);
    const scrollable = container.scrollHeight > container.clientHeight + 20;
    let verificationResult = { differencesCount: 0, recoveredCount: 0, details: [], durationMs: 0, ran: false };
    const shouldVerifyPass2 = !userStopped && scrollable && (
      thoroughRequested || smartCheck.needed
    );
    if (shouldVerifyPass2) {
      verificationResult = await this._runVerificationPass(container, adapter, masterList, phaseSignal);
      verificationResult.ran = true;
    }

    // ─── Phase 3: prepare summary ─────────────────────────────────────────
    this.setState('preparing', { count: masterList.length });
    const result = this._finalize(masterList, {
      overlapMergesCount,
      noOverlapEventsCount,
      gapEvents,
      pass1Audit,
      verificationResult,
      verificationTriggerReasons: thoroughRequested && !smartCheck.needed
        ? ['thorough_scan_enabled']
        : smartCheck.reasons,
      thoroughRequested,
      pass1DurationMs,
      userStopped,
      myNameOverride: options.myNameOverride,
      isWhatsApp
    });
    this.setState('done', { count: masterList.length });
    return result;
  }

  async _runVerificationPass(container, adapter, masterList, phaseSignal) {
    const verifyList = [];
    const fixedReadCount = masterList.length;
    const verifyStartedAt = Date.now();
    let verifyPercent = 0;

    const emitVerify = (forcedPct = null, force = false) => {
      const maxScroll = Math.max(1, container.scrollHeight - container.clientHeight);
      const raw = Math.round((container.scrollTop / maxScroll) * 100);
      verifyPercent = Math.min(100, Math.max(verifyPercent, typeof forcedPct === 'number' ? forcedPct : raw));
      this.emit({
        phase: 'verifying',
        count: fixedReadCount,
        percent: verifyPercent,
        verifyPercent,
        elapsedMs: Date.now() - verifyStartedAt
      }, force);
    };

    this.setState('verifying', { count: fixedReadCount, percent: 0, verifyPercent: 0, elapsedMs: 0 });
    if (adapter.resetVerificationPassState) {
      adapter.resetVerificationPassState();
    } else {
      adapter.resetSessionDates?.();
    }

    // Start at the very top so leading date separators are never skipped in Pass 2
    container.scrollTop = 0;
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    const initHidden = isTabHidden(this.doc);
    if (initHidden && typeof WheelEvent === 'function') {
      try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); } catch (_) {}
    }
    await waitForDomQuiet(
      container,
      initHidden ? BACKGROUND_DOM_QUIET_MS : DOM_QUIET_MS,
      initHidden ? BACKGROUND_DOM_MAX_WAIT_MS : DOM_MAX_WAIT_MS,
      this
    );
    this._check();
    if (this.finalized || phaseSignal?.aborted) {
      return { differencesCount: 0, recoveredCount: 0, details: [], durationMs: Date.now() - verifyStartedAt, aborted: true };
    }

    mergeSnapshot(verifyList, adapter.extractMessages(this.doc));
    emitVerify(null, true);

    let atBottom = 0;
    let lastTop = -1;
    let steps = 0;
    const maxSteps = 25000;
    const step = Math.max(120, Math.floor(container.clientHeight * VERIFY_STEP_RATIO));

    while (atBottom < 2 && steps < maxSteps) {
      this._check();
      if (this.finalized || phaseSignal?.aborted) break;

      const hidden = isTabHidden(this.doc);
      const prevTop = container.scrollTop;
      container.scrollTop = prevTop + step;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
      if (hidden && typeof WheelEvent === 'function') {
        try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: step, bubbles: true })); } catch (_) {}
      }
      steps++;

      await waitForDomQuiet(
        container,
        hidden ? BACKGROUND_DOM_QUIET_MS : DOM_QUIET_MS,
        hidden ? BACKGROUND_DOM_MAX_WAIT_MS : DOM_MAX_WAIT_MS,
        this
      );
      this._check();
      if (this.finalized || phaseSignal?.aborted) break;

      const snap = adapter.extractMessages(this.doc);
      const res = mergeSnapshot(verifyList, snap);
      if (res.overlap === 0 && snap.length > 0 && verifyList.length > 0 && container.scrollTop !== prevTop) {
        container.scrollTop = prevTop + Math.max(60, Math.floor(step * 0.5));
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
        if (hidden && typeof WheelEvent === 'function') {
          try { container.dispatchEvent(new WheelEvent('wheel', { deltaY: Math.max(60, Math.floor(step * 0.5)), bubbles: true })); } catch (_) {}
        }
        await waitForDomQuiet(
          container,
          hidden ? BACKGROUND_DOM_QUIET_MS : DOM_QUIET_MS,
          hidden ? BACKGROUND_DOM_MAX_WAIT_MS : DOM_MAX_WAIT_MS,
          this
        );
        this._check();
        const retrySnap = adapter.extractMessages(this.doc);
        const retryRes = mergeSnapshot(verifyList, retrySnap);
        if (retryRes.overlap === 0) appendDeduplicated(verifyList, retrySnap);
      }

      emitVerify();

      const bottomResult = adapter.hasReachedBottom(container, this.doc);
      const isStuck = (container.scrollTop === lastTop);
      if (bottomResult.reached || isStuck) {
        atBottom++;
        await abortableSleep(160, phaseSignal, this);
        this._check();
        mergeSnapshot(verifyList, adapter.extractMessages(this.doc));
      } else {
        atBottom = 0;
        lastTop = container.scrollTop;
      }
    }

    container.scrollTop = container.scrollHeight;
    container.dispatchEvent(new Event('scroll', { bubbles: true }));
    await waitForDomQuiet(container, 250, 800, this);
    this._check();
    mergeSnapshot(verifyList, adapter.extractMessages(this.doc));
    emitVerify(100, true);

    const rec = reconcileVerificationPass(masterList, verifyList);
    return {
      verifyCount: verifyList.length,
      differencesCount: rec.differencesCount,
      recoveredCount: rec.recoveredCount,
      missedInPass1Count: rec.missedInPass1.length,
      missedInPass2Count: rec.missedInPass2.length,
      details: rec.details,
      durationMs: Date.now() - verifyStartedAt
    };
  }

  /**
   * Run Pass 2 verification on-demand after a scan has already completed.
   * @param {{ masterList?: Object[], scanMeta?: Object }} [payload={}]
   * @returns {Promise<Object>} Updated finalized scan payload
   */
  async runOnDemandVerification({ masterList = [], scanMeta = {} } = {}) {
    if (typeof scanMeta?.debug === 'boolean' && typeof window !== 'undefined') {
      try { window.__CHATFLOW_DEBUG__ = scanMeta.debug; } catch (_) { }
    }
    this._init();
    this._check();
    this.finalized = false;
    this.stopReason = null;
    const phaseSignal = this.resetPhaseSignal();

    const adapter = this.adapter;
    const container = this.container;
    const isWhatsApp = adapter.name === 'WhatsApp';
    if (scanMeta.chatName) this.chatName = scanMeta.chatName;
    if (scanMeta.chatType) this.chatType = scanMeta.chatType;
    this.beginningReached = scanMeta.beginningReached !== undefined ? Boolean(scanMeta.beginningReached) : true;
    this.endReason = scanMeta.endReason || 'on_demand_verify';

    const listCopy = Array.isArray(masterList) ? masterList.map(m => ({ ...m })) : [];
    const verificationResult = await this._runVerificationPass(container, adapter, listCopy, phaseSignal);
    verificationResult.ran = true;

    this.setState('preparing', { count: listCopy.length });
    const result = this._finalize(listCopy, {
      overlapMergesCount: scanMeta.overlapMergesCount || 0,
      noOverlapEventsCount: scanMeta.noOverlapEventsCount || 0,
      gapEvents: Array.isArray(scanMeta.gapEvents) ? scanMeta.gapEvents : [],
      pass1Audit: scanMeta.pass1Audit || null,
      verificationResult,
      verificationTriggerReasons: ['manual_verify_now'],
      thoroughRequested: true,
      pass1DurationMs: scanMeta.pass1DurationMs || 0,
      myNameOverride: scanMeta.myNameOverride,
      isWhatsApp
    });
    this.setState('done', { count: listCopy.length });
    return result;
  }

  _finalize(masterList, {
    overlapMergesCount,
    noOverlapEventsCount,
    gapEvents = [],
    pass1Audit = null,
    verificationResult = null,
    verificationTriggerReasons = [],
    thoroughRequested = false,
    pass1DurationMs = 0,
    myNameOverride,
    isWhatsApp
  }) {
    const adapter = this.adapter || this.env?.adapter || { name: isWhatsApp ? 'WhatsApp' : 'Messenger', rejectedSeparatorsCount: 0 };

    // Dates: WhatsApp times are exact; only Messenger may be approximate.
    // Enforce non-decreasing timestamps in reading order without re-sorting messages.
    const applyTimeToCalendarDate = (baseIso, bubbleTimeStr, { rollForwardAfterMs = null, clampBeforeMs = null } = {}) => {
      if (!baseIso || !bubbleTimeStr) return null;
      const base = new Date(baseIso);
      if (isNaN(base.getTime())) return null;
      const m = String(bubbleTimeStr).replace(/[\u00A0\u202F]/g, ' ').match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i);
      if (!m) return null;
      let hours = parseInt(m[1], 10);
      const minutes = parseInt(m[2], 10);
      const mer = (m[3] || '').replace(/\./g, '').toLowerCase();
      if (mer === 'pm' && hours < 12) hours += 12;
      if (mer === 'am' && hours === 12) hours = 0;
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hours, minutes, 0, 0);
      if (rollForwardAfterMs != null && d.getTime() < rollForwardAfterMs - 60000) {
        const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hours, minutes, 0, 0);
        if (nextDay.getTime() - rollForwardAfterMs <= 16 * 60 * 60 * 1000) {
          return nextDay.toISOString();
        }
      }
      if (clampBeforeMs != null && d.getTime() > clampBeforeMs + 60000) {
        const prevDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, hours, minutes, 0, 0);
        return prevDay.toISOString();
      }
      return d.toISOString();
    };

    const dateOrderViolations = [];
    let firstValidTimestamp = null;
    for (const m of masterList) {
      if (m.timestamp && !m.timestampApproximate && isValidConversationDate(new Date(m.timestamp))) {
        firstValidTimestamp = m.timestamp;
        break;
      }
    }
    if (!firstValidTimestamp) {
      for (const m of masterList) {
        if (m.timestamp && isValidConversationDate(new Date(m.timestamp))) {
          firstValidTimestamp = m.timestamp;
          break;
        }
      }
    }
    if (firstValidTimestamp) {
      const firstMs = new Date(firstValidTimestamp).getTime();
      for (const msg of masterList) {
        if (!msg.timestamp) {
          const resolved = msg.bubbleTime
            ? applyTimeToCalendarDate(firstValidTimestamp, msg.bubbleTime, { clampBeforeMs: firstMs })
            : null;
          msg.timestamp = resolved || firstValidTimestamp;
          msg.timestampApproximate = !isWhatsApp;
        } else {
          break;
        }
      }
    }
    let runningDate = null;
    for (let i = 0; i < masterList.length; i++) {
      const msg = masterList[i];
      if (msg.timestamp) {
        const d = new Date(msg.timestamp);
        if (!isValidConversationDate(d)) {
          msg.timestamp = runningDate;
          msg.timestampApproximate = !isWhatsApp;
        } else if (runningDate) {
          const runMs = new Date(runningDate).getTime();
          const curMs = d.getTime();
          if (curMs < runMs - 60000) {
            if (msg.timestampSource === 'inferred' && msg.bubbleTime) {
              const resolved = applyTimeToCalendarDate(runningDate, msg.bubbleTime, { rollForwardAfterMs: runMs });
              const resDate = resolved ? new Date(resolved) : null;
              if (resDate && isValidConversationDate(resDate) && resDate.getTime() >= runMs - 60000) {
                msg.timestamp = resolved;
                runningDate = resolved;
                msg.timestampApproximate = !isWhatsApp;
                if (isWhatsApp) msg.timestampApproximate = false;
                delete msg.bubbleTime;
                delete msg.timestampSource;
                continue;
              }
            }
            dateOrderViolations.push({
              index: i,
              foundTimestamp: msg.timestamp,
              previousTimestamp: runningDate,
              preview: (msg.text || '').slice(0, 50)
            });
            msg.timestamp = runningDate;
            msg.timestampApproximate = !isWhatsApp;
          } else {
            runningDate = msg.timestamp;
          }
        } else {
          runningDate = msg.timestamp;
        }
      } else if (runningDate) {
        const runMs = new Date(runningDate).getTime();
        const resolved = msg.bubbleTime
          ? applyTimeToCalendarDate(runningDate, msg.bubbleTime, { rollForwardAfterMs: runMs })
          : null;
        msg.timestamp = resolved || runningDate;
        msg.timestampApproximate = !isWhatsApp;
      }
      if (isWhatsApp) msg.timestampApproximate = false;
      if ('bubbleTime' in msg) delete msg.bubbleTime;
      if ('timestampSource' in msg) delete msg.timestampSource;
    }

    const validDates = masterList
      .map(m => (m.timestamp ? new Date(m.timestamp) : null))
      .filter(d => isValidConversationDate(d))
      .sort((a, b) => a - b);
    const startDate = validDates[0] ? validDates[0].toISOString() : null;
    const endDate = validDates[validDates.length - 1] ? validDates[validDates.length - 1].toISOString() : null;

    // Chat type: WhatsApp @g.us ground truth; Messenger infers groups from distinct names
    let chatType = this.chatType;
    if (isWhatsApp && masterList.some(m => typeof m.domId === 'string' && m.domId.includes('@g.us'))) {
      chatType = 'group';
      this.chatType = 'group';
    } else if (adapter.name !== 'WhatsApp' && !adapter.detectChatType) {
      const names = new Map();
      for (const m of masterList) {
        if (m.type === 'system' || m.isMe) continue;
        const c = sanitizeSenderName(m.sender);
        if (c) names.set(c, (names.get(c) || 0) + 1);
      }
      const real = [...names.values()].filter(n => n >= 3).length;
      chatType = real >= 2 ? 'group' : 'one-to-one';
    }

    // DIRECTION decides the split. Names are derived afterwards.
    // Wrapped in try/catch so a diagnostic or self-check error is NEVER fatal.
    let checksIncomplete = false;
    let diagnosticsError = null;
    let direction = {
      lowConfidence: false,
      reason: 'ok',
      comboId: 'all',
      comboUsed: ['all'],
      tried: ['all'],
      triedDetails: [],
      meCount: 0,
      themCount: 0,
      counts: { me: 0, contact: 0 },
      agreement: {},
      log: []
    };
    const safeOverride = (myNameOverride && !isBlockedUiName(myNameOverride)) ? myNameOverride.trim() : '';
    const safeProfile = validatePersonName(this.profileName, { contactName: this.chatName });
    let names = {
      myName: safeOverride || safeProfile || 'Me',
      contactName: this.chatName || 'Contact',
      participants: [],
      counts: {},
      changed: 0
    };
    let warnings = [];

    try {
      direction = resolveDirection(masterList, { chatType, chatName: this.chatName, myName: safeProfile });
      direction.comboUsed = toList(direction.comboUsed).map(String);
      if (direction.comboUsed.length === 0) direction.comboUsed = ['all'];
      direction.tried = toList(direction.tried).map(String);
    } catch (dirErr) {
      checksIncomplete = true;
      diagnosticsError = `Direction self-check error: ${dirErr?.message || String(dirErr)}`;
      direction.log = [diagnosticsError];
      debugLog('Non-fatal direction self-check error:', dirErr);
    }

    try {
      names = finalizeSenders(masterList, {
        chatType, chatName: this.chatName, profileName: safeProfile, myNameOverride: safeOverride
      });
      warnings = toList(participantWarnings(masterList, chatType, names.counts));
      if (direction.lowConfidence) {
        warnings.unshift('Could not tell which messages are yours. Please confirm who is who.');
      }
    } catch (nameErr) {
      checksIncomplete = true;
      const msg = `Sender finalization warning: ${nameErr?.message || String(nameErr)}`;
      diagnosticsError = diagnosticsError ? `${diagnosticsError}; ${msg}` : msg;
      debugLog('Non-fatal sender finalization error:', nameErr);
    }

    const senderCounts = {};
    for (const m of masterList) {
      if (m.type === 'system') continue;
      const s = m.sender || (m.isMe ? names.myName : names.contactName) || 'Participant';
      m.sender = s;
      senderCounts[s] = (senderCounts[s] || 0) + 1;
      if (Array.isArray(m.reactions) && m.reactions.length > 0) {
        m.reactions = cleanReactionsList(m.reactions, { myName: names.myName });
      }
    }

    // Duplicate check
    let duplicates = 0;
    const seenIds = new Set();
    for (let i = 0; i < masterList.length; i++) {
      const m = masterList[i];
      if (m.domId) {
        if (seenIds.has(m.domId)) duplicates++;
        seenIds.add(m.domId);
      }
    }

    const auditSrc = pass1Audit || (adapter.getAuditSnapshot ? adapter.getAuditSnapshot() : null);
    const unrecognizedListCount = masterList.filter(m => m.type === 'unrecognized').length;
    const uniqueUnrecognized = Math.max(unrecognizedListCount, auditSrc?.uniqueUnrecognized ?? auditSrc?.unrecognizedCount ?? 0);
    const orphanRepliesCount = auditSrc?.orphanRepliesCount || 0;
    const verificationDifferencesCount = verificationResult?.differencesCount || 0;
    const verificationRecoveredCount = verificationResult?.recoveredCount || 0;
    const gapsCount = noOverlapEventsCount;
    const healthy = (
      uniqueUnrecognized === 0 &&
      gapsCount === 0 &&
      verificationDifferencesCount === 0 &&
      orphanRepliesCount === 0 &&
      !checksIncomplete &&
      !direction.lowConfidence
    );

    const verificationRan = Boolean(verificationResult?.ran);
    const verificationSkipped = !verificationRan;
    const verificationStatus = verificationSkipped
      ? 'Skipped'
      : (verificationRecoveredCount > 0
        ? `Recovered ${verificationRecoveredCount} message${verificationRecoveredCount === 1 ? '' : 's'}`
        : 'Ran');
    const verificationLabel = verificationSkipped
      ? 'Verification: not needed'
      : (verificationRecoveredCount > 0
        ? `Verification: recovered ${verificationRecoveredCount} message${verificationRecoveredCount === 1 ? '' : 's'}`
        : (verificationDifferencesCount > 0
          ? `Verification: ran (${verificationDifferencesCount} differences)`
          : 'Verification: ran cleanly (0 differences)'));

    const uniqueRowsSeen = Math.max(auditSrc?.uniqueRowsSeen ?? auditSrc?.candidateRowsSeen ?? 0, masterList.length);
    const uniqueSeparators = auditSrc?.uniqueSeparators ?? auditSrc?.separatorsCount ?? 0;
    const uniqueSystemRows = Math.max(
      auditSrc?.uniqueSystemRows ?? auditSrc?.systemRowsCount ?? 0,
      masterList.filter(m => m.type === 'system').length
    );
    const uniqueReplyLabels = auditSrc?.uniqueReplyLabels ?? auditSrc?.replyLabelsCount ?? 0;
    const uniqueNoiseRows = auditSrc?.uniqueNoiseRows ?? auditSrc?.noiseRowsCount ?? 0;

    const audit = {
      uniqueRowsSeen,
      candidateRowsSeen: uniqueRowsSeen,
      messagesExported: masterList.length,
      uniqueSeparators,
      separatorsCount: uniqueSeparators,
      uniqueSystemRows,
      systemRowsCount: uniqueSystemRows,
      uniqueReplyLabels,
      replyLabelsCount: uniqueReplyLabels,
      orphanRepliesCount,
      unparsedReplyLabelsCount: auditSrc?.unparsedReplyLabelsCount ?? 0,
      uniqueNoiseRows,
      noiseRowsCount: uniqueNoiseRows,
      uniqueUnrecognized,
      unrecognizedCount: uniqueUnrecognized,
      otherIconMessagesCount: auditSrc?.otherIconMessagesCount ?? 0,
      classifyCallsCount: auditSrc?.classifyCallsCount ?? 0,
      rowParseCacheHits: auditSrc?.rowParseCacheHits ?? 0,
      sightings: auditSrc?.sightings || null,
      unrecognizedSamples: auditSrc?.unrecognizedSamples || [],
      gapsCount,
      gapRetriesCount: gapEvents.length,
      gapEvents,
      verificationRan,
      verificationSkipped,
      verificationStatus,
      verificationLabel,
      verificationMode: thoroughRequested ? 'thorough' : 'smart',
      verificationTriggerReasons: Array.isArray(verificationTriggerReasons) ? verificationTriggerReasons : [],
      pass1DurationMs: Math.max(0, Math.round(pass1DurationMs || 0)),
      pass2DurationMs: Math.max(0, Math.round(verificationResult?.durationMs || 0)),
      verificationDifferencesCount,
      verificationRecoveredCount,
      verificationDetails: verificationResult?.details || [],
      dateOrderViolations,
      finalTotal: masterList.length,
      senderCounts,
      selectorHits: auditSrc?.selectorHits || {},
      resolvedWeekdays: auditSrc?.resolvedWeekdays || [],
      rejectedSeparators: auditSrc?.rejectedSeparators || [],
      wasBackgrounded: this.wasBackgrounded,
      backgroundStallSteps: this.backgroundStallSteps,
      healthy
    };

    const hasWarning = (
      noOverlapEventsCount > 0 ||
      warnings.length > 0 ||
      checksIncomplete ||
      uniqueUnrecognized > 0 ||
      orphanRepliesCount > 0 ||
      verificationDifferencesCount > 0
    );

    let warningMessage = null;
    if (noOverlapEventsCount > 0) {
      warningMessage = 'Some messages may be missing, rescan recommended (snapshot gap detected).';
    } else if (uniqueUnrecognized > 0) {
      const sampleDescs = (audit.unrecognizedSamples || []).slice(0, 3).map(s => {
        const parts = [s.direction || 'unknown', s.typeGuess || 'unknown'];
        if (Array.isArray(s.labels) && s.labels.length > 0) parts.push(s.labels[0]);
        else if (s.ariaLabel) parts.push(`aria="${s.ariaLabel}"`);
        return `[${parts.join(', ')}]`;
      });
      warningMessage = sampleDescs.length > 0
        ? `${uniqueUnrecognized} unique unrecognized row(s) (${sampleDescs.join('; ')}) exported as "[Unrecognized message]".`
        : `${uniqueUnrecognized} unique unrecognized row(s) encountered during scan; exported as "[Unrecognized message]".`;
    } else if (verificationDifferencesCount > 0) {
      warningMessage = `Verification pass found ${verificationDifferencesCount} difference(s) (${verificationRecoveredCount} recovered).`;
    } else if (orphanRepliesCount > 0) {
      warningMessage = `${orphanRepliesCount} reply label(s) could not be paired with a reply bubble.`;
    } else if (warnings[0]) {
      warningMessage = warnings[0];
    } else if (checksIncomplete) {
      warningMessage = 'Some checks could not run';
    }

    const integrity = {
      totalMessages: masterList.length,
      totalCaptured: masterList.length,
      senderCounts,
      chatType,
      detectedMyName: names.myName,
      overlapMergesCount,
      overlapMerges: overlapMergesCount,
      noOverlapEventsCount,
      noOverlapEvents: noOverlapEventsCount,
      rejectedSeparatorsCount: pass1Audit?.rejectedSeparators?.length ?? adapter.rejectedSeparatorsCount ?? 0,
      duplicates,
      beginningReached: this.beginningReached,
      endReason: this.endReason,
      direction,
      checksIncomplete,
      diagnosticsError,
      audit,
      sanityCheck: {
        correctedCount: names.changed,
        warnings,
        myName: names.myName,
        contactName: names.contactName,
        participants: toList(names.participants)
      },
      hasWarning,
      warningMessage
    };

    try {
      debugLog('Scan completed', { total: masterList.length, startDate, endDate, direction: toList(direction.comboUsed) });
    } catch (_) { }

    return {
      messages: masterList,
      chatName: this.chatName,
      platform: adapter.name,
      chatType,
      isPartial: !this.beginningReached,
      dateRange: { start: startDate, end: endDate },
      oldestTimestamp: startDate,
      integrity
    };
  }

  _iso(d) { return d ? new Date(d).toISOString() : null; }

  cancel() {
    super.cancel();
    this.stopWatching();
    this.state = 'cancelled';
  }
}

export function createSession(onEvent, env) {
  return new ScanSession(onEvent, env);
}

/**
 * Convenience wrapper to run Pass 2 verification on-demand after a completed scan.
 * @param {{ masterList?: Object[], scanMeta?: Object }} payload
 * @param {(payload: Object) => void} [onProgress]
 * @param {Object} [env]
 * @returns {Promise<Object>}
 */
export async function runOnDemandVerification(payload, onProgress, env) {
  const session = new ScanSession(onProgress, env);
  return session.runOnDemandVerification(payload);
}

/**
 * Backwards-compatible wrapper that runs loadHistory() followed by startReading().
 * Note: The side panel uses the two-step protocol (LOAD_HISTORY -> ready -> START_READING).
 * @param {(payload: Object) => void} [onProgress]
 * @returns {ScanSession}
 */
export function startScan(onProgress) {
  const session = new ScanSession(onProgress);
  session.promise = (async () => {
    await session.loadHistory();
    return session.startReading();
  })();
  return session;
}

/**
 * Verification pass: scrolls up sample distance and checks that visible messages
 * are present in masterList in the same relative order.
 * @param {HTMLElement} container
 * @param {Object[]} masterList
 * @returns {Promise<{ ok: boolean, sampledCount: number, matchedCount: number, error?: string }>}
 */
export async function verifyScan(container, masterList) {
  if (!container || !masterList || masterList.length === 0) {
    return { ok: false, error: 'No scan data to verify.' };
  }

  const adapter = getAdapter(window.location.href);
  if (!adapter) return { ok: false, error: 'No adapter.' };

  const currentScroll = container.scrollTop;
  // Scroll up ~20% of scrollHeight to sample earlier visible rows
  const sampleTarget = Math.max(0, currentScroll - Math.floor(container.clientHeight * 2));
  container.scrollTop = sampleTarget;
  container.dispatchEvent(new Event('scroll', { bubbles: true }));

  await new Promise(r => setTimeout(r, 400));
  const sample = adapter.extractMessages(document);

  if (!sample || sample.length === 0) {
    return { ok: true, sampledCount: 0, matchedCount: 0, message: 'No messages in sampled view.' };
  }

  let matched = 0;
  for (const s of sample) {
    const exists = masterList.some(m => isRowMatch(m, s));
    if (exists) matched++;
  }

  // Restore scroll
  container.scrollTop = currentScroll;
  container.dispatchEvent(new Event('scroll', { bubbles: true }));

  const matchRatio = matched / sample.length;
  return {
    ok: matchRatio >= 0.9,
    sampledCount: sample.length,
    matchedCount: matched,
    matchRatio: Math.round(matchRatio * 100),
    message: matchRatio >= 0.9
      ? `Verification passed: ${matched}/${sample.length} sampled messages confirmed in transcript.`
      : `Verification warning: ${matched}/${sample.length} messages matched.`
  };
}

/**
 * Post-scan participant sanity check & automatic correction.
 * - Sanitizes all sender names and maps localized "You" to myName.
 * - In one-to-one chats, enforces exactly 2 participants (me & contact).
 * - In group chats, merges case/whitespace variants.
 * - Flags anomalies: 1-to-1 with >2 senders, <3 messages in 100+ message chat, or time-pattern senders.
 * @param {Object[]} messages
 * @param {{ platform?: string, chatType?: 'one-to-one'|'group', chatName?: string, myName?: string|null }} [options={}]
 * @returns {{ correctedCount: number, warnings: string[], myName: string, contactName: string|null, participants: string[] }}
 */
export function runParticipantSanityCheck(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { correctedCount: 0, warnings: [], myName: options.myName || 'Me', contactName: null, participants: [] };
  }

  const chatType = options.chatType || 'one-to-one';
  const rawChatName = options.chatName && !/^(?:WhatsApp chat|Messenger chat|Unknown Chat|Chat)$/i.test(options.chatName)
    ? options.chatName
    : null;

  // 1. Detect raw anomalies before correction
  const rawSenders = new Set();
  let hadTimeSender = false;
  for (const m of messages) {
    if (m.type === 'system') continue;
    const s = (m.sender || '').trim();
    if (s) rawSenders.add(s);
    if (isTimeOrDateString(s)) hadTimeSender = true;
  }

  // 2. Determine myName (from options, or most frequent outgoing non-"You"/non-UI-label sender)
  let myName = (options.myName && !isBlockedUiName(options.myName)) ? sanitizeSenderName(options.myName) : null;
  if (!myName) {
    const outCounts = {};
    for (const m of messages) {
      if (m.type === 'system') continue;
      if (m.isMe || m.isOutgoing) {
        const clean = validatePersonName(m.sender, { contactName: rawChatName || '' });
        if (clean) {
          outCounts[clean] = (outCounts[clean] || 0) + 1;
        }
      }
    }
    myName = Object.entries(outCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Me';
  }

  // 3. Determine contactName for 1-to-1 chats
  let contactName = rawChatName ? sanitizeSenderName(rawChatName) : null;
  if (chatType === 'one-to-one' && !contactName) {
    const inCounts = {};
    for (const m of messages) {
      if (m.type === 'system') continue;
      if (!m.isMe && !m.isOutgoing) {
        const clean = sanitizeSenderName(m.sender, { myName });
        if (clean && clean !== myName) {
          inCounts[clean] = (inCounts[clean] || 0) + 1;
        }
      }
    }
    contactName = Object.entries(inCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Contact';
  }

  // 4. Normalize & enforce
  let correctedCount = 0;
  const canonicalGroupNames = new Map(); // lowercase collapsed -> canonical display name

  for (const m of messages) {
    if (m.type === 'system') {
      m.sender = 'System';
      continue;
    }

    const original = m.sender;
    const isOut = !!(m.isMe || m.isOutgoing);
    let clean = sanitizeSenderName(original, { myName });

    if (chatType === 'one-to-one') {
      const target = isOut ? myName : (contactName || 'Contact');
      if (!clean || clean !== target) {
        clean = target;
      }
    } else {
      if (!clean) {
        clean = isOut ? myName : 'Contact';
      } else {
        const key = clean.toLowerCase().replace(/\s+/g, ' ');
        if (!canonicalGroupNames.has(key)) {
          canonicalGroupNames.set(key, clean);
        }
        clean = canonicalGroupNames.get(key);
      }
    }

    if (clean !== original) {
      m.sender = clean;
      if (m.fingerprint) m.fingerprint.sender = clean;
      correctedCount++;
    }
  }

  // 5. Post-correction checks & warnings
  const finalCounts = {};
  for (const m of messages) {
    if (m.type === 'system') continue;
    finalCounts[m.sender] = (finalCounts[m.sender] || 0) + 1;
  }

  const warnings = [];
  if (hadTimeSender) {
    warnings.push('Detected and corrected timestamp-like sender names.');
  }
  if (chatType === 'one-to-one' && rawSenders.size > 2) {
    warnings.push(`One-to-one chat had ${rawSenders.size} raw sender labels; normalized to ${Object.keys(finalCounts).length} participants.`);
  }
  if (messages.length >= 100) {
    for (const [name, cnt] of Object.entries(finalCounts)) {
      if (cnt < 3) {
        warnings.push(`Participant "${name}" has only ${cnt} message(s) in a ${messages.length}-message chat.`);
      }
    }
  }

  return {
    correctedCount,
    warnings,
    myName,
    contactName,
    participants: Object.keys(finalCounts)
  };
}
