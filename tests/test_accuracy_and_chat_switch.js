/**
 * tests/test_accuracy_and_chat_switch.js
 * Comprehensive regression tests for:
 *  1. WhatsApp group chat scanning accuracy ("Shathi" scenario):
 *     - getScrollContainer picks real scrollable ancestor over non-scrollable [role="application"]
 *     - detectChatType detects @g.us data-id and multi-span[title] group headers
 *     - Full extraction with modern .quoted-mention replies, inline emoji <img alt>, emoji-only rows,
 *       reaction <img alt>, unsaved phone numbers, authorJid correlation, date separators + bubble time fallback,
 *       centered system messages, and text starting with "Sent "
 *     - sanitizeSenderName accepts phone numbers while still rejecting times/dates/emojis/UI labels
 *     - mergeSnapshot Pass 2 recovers lazy-rendered interior rows with new domIds
 *  2. Group-aware Scan Health & Instant Chat Switching in sidepanel.js:
 *     - renderCompleteCard shows "N participants identified (...)" for group chats
 *     - handleChatChanged immediately transitions state-complete (Chat A) -> state-ready (Chat B)
 *     - clears cachedMessages/cachedStats, updates title/avatar/ready text
 *     - ignores redundant same-chat events, handles hasOpenChat: false, handles tab-settings
 *     - never interrupts active loading/reading/verifying/preparing scans
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WhatsAppAdapter } from '../content/adapters/whatsapp.js';
import { APP_VERSION } from '../src/version.js';
import { sanitizeSenderName, isPhoneNumberLike } from '../content/selectors.js';
import { resolveDirection, finalizeSenders } from '../content/direction.js';
import {
  mergeSnapshot,
  ScanSession,
  shouldRunSmartVerification,
  BACKGROUND_STALL_MS
} from '../content/scanner.js';
import {
  configureDefaultSidePanel,
  openSidePanelForTab,
  handleScanComplete,
  handleKeepAlivePort,
  clearTabSession,
  getTabSessionKey
} from '../background/service-worker.js';
import {
  handleChatChanged,
  renderCompleteDashboard,
  setPanelTestState,
  getPanelTestState,
  parseBoundTabId,
  shouldAcceptTabMessage
} from '../sidepanel/sidepanel.js';

let passed = 0;
let failed = 0;
const pending = [];

function test(name, fn) {
  const run = async () => {
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(`    ${err?.stack || err}`);
      failed++;
    }
  };
  pending.push(run);
}

// ─── Minimal DOM Helper for Realistic WhatsApp Trees ─────────────────────────

function makeNode(tag, {
  attrs = {},
  classes = [],
  children = [],
  text = '',
  nodeType = 1,
  nodeValue = null,
  scrollHeight = 0,
  clientHeight = 0,
  rect = null,
  bg = 'rgba(0, 0, 0, 0)',
  overflowY = 'visible'
} = {}) {
  const el = {
    tagName: tag ? tag.toUpperCase() : undefined,
    nodeType,
    nodeValue: nodeType === 3 ? (nodeValue ?? text) : null,
    parentElement: null,
    children: [],
    childNodes: [],
    scrollHeight,
    clientHeight,
    __bg: bg,
    __overflowY: overflowY,
    __rect: rect,
    classList: {
      contains: (c) => classes.includes(c),
      add: (c) => { if (!classes.includes(c)) classes.push(c); },
      remove: (c) => { const idx = classes.indexOf(c); if (idx >= 0) classes.splice(idx, 1); },
      toggle: (c, force) => {
        const has = classes.includes(c);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) classes.push(c);
        if (!want && has) classes.splice(classes.indexOf(c), 1);
        return want;
      }
    },
    getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    setAttribute: (k, v) => { attrs[k] = String(v); },
    getBoundingClientRect: () => el.__rect || { left: 0, right: 400, width: 400, top: 0, bottom: 50, height: 50 },
    contains: (target) => target === el || el.childNodes.some(c => c === target || (c.contains && c.contains(target))),
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue || '';
      if (this.childNodes.length === 0) return text;
      return this.childNodes.map(c => c.textContent).join('');
    },
    get innerText() {
      if (this.nodeType === 3) return this.nodeValue || '';
      if (this.childNodes.length === 0) return text;
      return this.childNodes.map(c => c.innerText).join('');
    },
    compareDocumentPosition(other) {
      // Compute preorder index inside root
      let root = this;
      while (root.parentElement) root = root.parentElement;
      const list = [];
      const walk = (n) => {
        list.push(n);
        for (const ch of n.childNodes || []) walk(ch);
      };
      walk(root);
      const iA = list.indexOf(this);
      const iB = list.indexOf(other);
      if (iA < 0 || iB < 0 || iA === iB) return 0;
      return iA < iB ? 4 : 2; // 4 = FOLLOWING, 2 = PRECEDING
    },
    closest(sel) {
      const parts = sel.split(',').map(s => s.trim());
      let cur = this;
      while (cur) {
        if (parts.some(p => matchesSimpleSelector(cur, p))) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const selectors = sel.split(',').map(s => s.trim()).filter(Boolean);
      const walk = (n) => {
        for (const ch of n.childNodes || []) {
          if (ch.nodeType === 1) {
            if (selectors.some(s => matchesSelectorChain(ch, s))) {
              out.push(ch);
            }
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  };

  for (const ch of children) {
    const childNode = typeof ch === 'string'
      ? makeNode(null, { nodeType: 3, nodeValue: ch, text: ch })
      : ch;
    childNode.parentElement = el;
    el.childNodes.push(childNode);
    if (childNode.nodeType === 1) el.children.push(childNode);
  }
  return el;
}

function matchesSimpleSelector(el, raw) {
  if (!el || el.nodeType !== 1) return false;
  let s = raw.trim();
  if (!s) return false;

  // Handle :first-child etc. lightly
  s = s.replace(/:first-child/g, '');

  // ID
  const idMatch = s.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.getAttribute('id') !== idMatch[1]) return false;
    s = s.replace(idMatch[0], '');
  }

  // Attribute selectors [attr], [attr="val"], [attr*="val"], [attr^="val"]
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*^]?=)"([^"]*)"(?:\s+i)?)?\]/gi;
  let am;
  while ((am = attrRe.exec(s)) !== null) {
    const [, attrName, op, val] = am;
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (op === '=') {
      if (actual.toLowerCase() !== val.toLowerCase() && am[0].toLowerCase().includes(' i]')) return false;
      if (!am[0].toLowerCase().includes(' i]') && actual !== val) return false;
    } else if (op === '*=') {
      if (!actual.toLowerCase().includes(val.toLowerCase())) return false;
    } else if (op === '^=') {
      if (!actual.toLowerCase().startsWith(val.toLowerCase())) return false;
    }
  }
  s = s.replace(attrRe, '');

  // Classes
  const classRe = /\.([a-zA-Z0-9_-]+)/g;
  let cm;
  while ((cm = classRe.exec(s)) !== null) {
    if (!el.classList.contains(cm[1])) return false;
  }
  s = s.replace(classRe, '');

  // Tag
  const tag = s.trim();
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  return true;
}

function matchesSelectorChain(el, chain) {
  const parts = chain.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    let found = false;
    while (cur) {
      if (matchesSimpleSelector(cur, parts[i])) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

// ─── Install computed style stub ─────────────────────────────────────────────
const prevGetComputedStyle = globalThis.getComputedStyle;
globalThis.getComputedStyle = (node) => ({
  backgroundColor: node?.__bg || 'rgba(0, 0, 0, 0)',
  overflowY: node?.__overflowY || 'visible'
});

console.log('=== 1. Phone Number Sender Sanitizer ===');
test('isPhoneNumberLike & sanitizeSenderName accept phone numbers and reject non-names', () => {
  assert.strictEqual(isPhoneNumberLike('+880 1712-345678'), true);
  assert.strictEqual(isPhoneNumberLike('(555) 123-4567'), true);
  assert.strictEqual(isPhoneNumberLike('01712345678'), true);
  assert.strictEqual(sanitizeSenderName('+880 1712-345678'), '+880 1712-345678');

  // Must still reject times, dates, short numbers, emojis, and UI labels
  assert.strictEqual(isPhoneNumberLike('1:22 AM'), false);
  assert.strictEqual(isPhoneNumberLike('12/25/2026'), false);
  assert.strictEqual(isPhoneNumberLike('12345'), false);
  assert.strictEqual(sanitizeSenderName('1:22 AM'), null);
  assert.strictEqual(sanitizeSenderName('12/25/2026'), null);
  assert.strictEqual(sanitizeSenderName('12345'), null);
  assert.strictEqual(sanitizeSenderName('👍🔥'), null);
  assert.strictEqual(sanitizeSenderName('Controls and Settings'), null);
});

console.log('\n=== 2. WhatsApp getScrollContainer & detectChatType ===');
test('getScrollContainer picks scrollable ancestor over non-scrollable [role="application"] and skips header/footer', () => {
  const header = makeNode('header', { scrollHeight: 500, clientHeight: 200, overflowY: 'auto' });
  const footer = makeNode('footer', { scrollHeight: 500, clientHeight: 200, overflowY: 'auto' });
  const textbox = makeNode('div', { attrs: { role: 'textbox', contenteditable: 'true' }, scrollHeight: 500, clientHeight: 200 });
  const msgRow = makeNode('div', { attrs: { 'data-id': 'true_123@g.us_AAA_me' }, classes: ['message-out'] });
  const appGrid = makeNode('div', { attrs: { role: 'application' }, scrollHeight: 600, clientHeight: 600, children: [msgRow] });
  const realScroller = makeNode('div', {
    attrs: { id: 'real-scroller', tabindex: '-1' },
    scrollHeight: 2400,
    clientHeight: 600,
    overflowY: 'auto',
    children: [appGrid]
  });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [header, realScroller, footer, textbox] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  const found = wa.getScrollContainer(doc);
  assert.strictEqual(found, realScroller, 'Must pick real scrollable ancestor #real-scroller, not [role="application"] or header/footer');
});

test('detectChatType detects group chat from @g.us data-id and multi-span[title] header without testid status', () => {
  const wa = new WhatsAppAdapter();

  // Case A: header has multiple span[title] (title = "Shathi", subtitle = "Arif, Hamid, Masum, ...") and NO status testid
  const titleSpan = makeNode('span', { attrs: { title: 'Shathi', dir: 'auto' }, text: 'Shathi' });
  const membersSpan = makeNode('span', { attrs: { title: 'Arif, Hamid, Masum, Munim, Nahid, Rafsan, Sajid' }, text: 'Arif, Hamid, Masum, Munim, Nahid, Rafsan, Sajid' });
  const header = makeNode('header', { children: [titleSpan, membersSpan] });
  const mainA = makeNode('div', { attrs: { id: 'main' }, children: [header] });
  const docA = {
    body: mainA,
    querySelector: (s) => matchesSelectorChain(mainA, s) ? mainA : mainA.querySelector(s),
    querySelectorAll: (s) => mainA.querySelectorAll(s)
  };
  assert.strictEqual(wa.detectChatType(docA), 'group');

  // Case B: header lacks member list, but message data-id contains @g.us
  const rowB = makeNode('div', { attrs: { 'data-id': 'false_120363012345@g.us_MSG1_8801711111111@c.us' } });
  const mainB = makeNode('div', { attrs: { id: 'main' }, children: [makeNode('header', { children: [titleSpan] }), rowB] });
  const docB = {
    body: mainB,
    querySelector: (s) => matchesSelectorChain(mainB, s) ? mainB : mainB.querySelector(s),
    querySelectorAll: (s) => mainB.querySelectorAll(s)
  };
  assert.strictEqual(wa.detectChatType(docB), 'group');
});

console.log('\n=== 3. Full "Shathi" Group Chat Accuracy Test ===');
test('extracts all Shathi group messages with emojis, modern quotes, phone/authorJid correlation, separators, and system rows', () => {
  const PANE_RECT = { left: 0, right: 500, width: 500, top: 0, bottom: 700, height: 700 };
  const LEFT_RECT = { left: 16, right: 280, width: 264, top: 0, bottom: 50, height: 50 };
  const RIGHT_RECT = { left: 220, right: 484, width: 264, top: 0, bottom: 50, height: 50 };
  const ME_BG = 'rgb(0, 92, 75)';
  const OTHER_BG = 'rgb(32, 44, 51)';

  const makeMeta = (timeStr, hasTicks = false) => makeNode('div', {
    attrs: { 'data-testid': 'msg-meta' },
    children: [
      makeNode('span', { text: timeStr }),
      ...(hasTicks ? [makeNode('span', { attrs: { 'data-icon': 'msg-dblcheck' } })] : [])
    ]
  });

  // Row 0: Centered system message (no .message-in/.message-out, no pre-plain-text)
  const sysRow = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'sys_12036301@g.us_SYS1' },
        children: [makeNode('span', { text: 'You created group "Shathi"' })]
      })
    ]
  });

  // Row 1: Date separator pill
  const dateSepRow = makeNode('div', {
    attrs: { role: 'row' },
    children: [makeNode('span', { text: 'Today' })]
  });

  // Row 2: Outgoing "@all kalke kothao jawar bepare apnader mota mot ki"
  const r2 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'true_12036301@g.us_M1_me@c.us' },
        classes: ['message-out'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: RIGHT_RECT,
            bg: ME_BG,
            children: [
              makeNode('div', {
                attrs: { 'data-pre-plain-text': '[10:36 PM, 12/24/2026] S.I.MiHAN: ' },
                classes: ['copyable-text'],
                children: [
                  makeNode('span', { classes: ['selectable-text'], children: ['@all\nkalke kothao jawar bepare apnader mota mot ki'] })
                ]
              }),
              makeMeta('10:36 PM', true)
            ]
          })
        ]
      })
    ]
  });

  // Row 3: Incoming reply by Hamid Vai ME using modern .quoted-mention (NO data-testid="quoted-message"!)
  const r3 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_12036301@g.us_M2_8801710000001@c.us' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: LEFT_RECT,
            bg: OTHER_BG,
            children: [
              makeNode('span', { attrs: { dir: 'auto' }, text: 'Hamid Vai ME' }),
              makeNode('div', {
                attrs: { role: 'button' },
                children: [
                  makeNode('span', { attrs: { dir: 'auto' }, text: 'You' }),
                  makeNode('span', { classes: ['quoted-mention'], text: '@all kalke kothao jawar bepare apnader mota mot ki' })
                ]
              }),
              makeNode('div', {
                attrs: { 'data-pre-plain-text': '[1:01 AM, 12/25/2026] Hamid Vai ME: ' },
                classes: ['copyable-text'],
                children: [
                  makeNode('span', { classes: ['selectable-text'], text: 'after fajar football?' })
                ]
              }),
              makeMeta('1:01 AM', false)
            ]
          })
        ]
      })
    ]
  });

  // Row 4: Incoming by unsaved contact Nahid Vai Tex (phone in data-pre-plain-text, visible ~Nahid Vai Tex header!)
  const r4 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_12036301@g.us_M3_8801712345678@c.us' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: LEFT_RECT,
            bg: OTHER_BG,
            children: [
              makeNode('span', { attrs: { dir: 'auto' }, text: '+880 1712-345678' }),
              makeNode('span', { attrs: { dir: 'auto' }, text: '~Nahid Vai Tex' }),
              makeNode('div', {
                attrs: { 'data-pre-plain-text': '[10:51 AM, 12/25/2026] +880 1712-345678: ' },
                classes: ['copyable-text'],
                children: [
                  makeNode('span', { classes: ['selectable-text'], text: 'Poll dao Ekta kothai jawa jai' })
                ]
              }),
              makeMeta('10:51 AM', false)
            ]
          })
        ]
      })
    ]
  });

  // Row 5: Incoming by Masum Vai IPE with Bengali + emoji <img alt="😊"> + reaction <img alt="👍">
  const r5 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_12036301@g.us_M4_8801722222222@c.us' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: LEFT_RECT,
            bg: OTHER_BG,
            children: [
              makeNode('span', { attrs: { dir: 'auto' }, text: 'Masum Vai IPE' }),
              makeNode('div', {
                attrs: { 'data-pre-plain-text': '[1:54 PM, 12/25/2026] Masum Vai IPE: ' },
                classes: ['copyable-text'],
                children: [
                  makeNode('span', {
                    classes: ['selectable-text'],
                    children: [
                      'Okay ',
                      makeNode('img', { attrs: { alt: '😊', src: 'data:image/png;base64,x' }, classes: ['emoji'] })
                    ]
                  })
                ]
              }),
              makeMeta('1:54 PM', false)
            ]
          }),
          makeNode('button', {
            attrs: { 'data-testid': 'reaction-bubble', 'aria-label': 'reaction 👍' },
            children: [
              makeNode('img', { attrs: { alt: '👍', src: 'data:image/png;base64,y' }, classes: ['emoji'] })
            ]
          })
        ]
      })
    ]
  });

  // Row 6: Emoji-only message by Masum Vai IPE (same authorJid, NO data-pre-plain-text, uses bubble time fallback!)
  const r6 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_12036301@g.us_M5_8801722222222@c.us' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: LEFT_RECT,
            bg: OTHER_BG,
            children: [
              makeNode('span', {
                classes: ['selectable-text'],
                children: [makeNode('img', { attrs: { alt: '🔥' }, classes: ['emoji'] })]
              }),
              makeMeta('1:55 PM', false)
            ]
          })
        ]
      })
    ]
  });

  // Row 7: Outgoing text starting with "Sent " (must NOT be stripped by Messenger's cleanMessageText!)
  const r7 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'true_12036301@g.us_M6_me@c.us' },
        classes: ['message-out'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-container' },
            rect: RIGHT_RECT,
            bg: ME_BG,
            children: [
              makeNode('div', {
                attrs: { 'data-pre-plain-text': '[2:00 PM, 12/25/2026] S.I.MiHAN: ' },
                classes: ['copyable-text'],
                children: [
                  makeNode('span', { classes: ['selectable-text'], text: 'Sent you the file' })
                ]
              }),
              makeMeta('2:00 PM', true)
            ]
          })
        ]
      })
    ]
  });

  const scroller = makeNode('div', {
    attrs: { 'data-testid': 'conversation-panel-messages' },
    scrollHeight: 1600,
    clientHeight: 700,
    overflowY: 'auto',
    rect: PANE_RECT,
    children: [sysRow, dateSepRow, r2, r3, r4, r5, r6, r7]
  });
  const header = makeNode('header', {
    children: [
      makeNode('span', { attrs: { title: 'Shathi', dir: 'auto' }, text: 'Shathi' }),
      makeNode('span', { attrs: { title: 'Arif, Hamid, Masum, Nahid' }, text: 'Arif, Hamid, Masum, Nahid' })
    ]
  });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [header, scroller] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  wa.resetSessionDates();
  const extracted = wa.extractMessages(doc);

  assert.strictEqual(extracted.length, 7, 'Must extract 1 system + 6 real messages');

  const dirRes = resolveDirection(extracted, { chatType: 'group', chatName: 'Shathi', myName: 'S.I.MiHAN' });
  const fin = finalizeSenders(extracted, { chatType: 'group', chatName: 'Shathi', profileName: 'S.I.MiHAN' });

  assert.strictEqual(dirRes.lowConfidence, false);
  assert.strictEqual(fin.counts.Contact || 0, 0, 'Zero messages should fall back to "Contact"');
  assert.strictEqual(fin.counts['S.I.MiHAN'], 2);
  assert.strictEqual(fin.counts['Hamid Vai ME'], 1);
  assert.strictEqual(fin.counts['Nahid Vai Tex'], 1);
  assert.strictEqual(fin.counts['Masum Vai IPE'], 2);

  // Verify system row
  assert.strictEqual(extracted[0].type, 'system');
  assert.strictEqual(extracted[0].text, 'You created group "Shathi"');

  // Verify modern quote extracted & body NOT polluted with quote text
  assert.strictEqual(extracted[2].text, 'after fajar football?');
  assert.ok(extracted[2].replyTo, 'Modern .quoted-mention reply must populate replyTo');
  assert.strictEqual(extracted[2].replyTo.sender, 'S.I.MiHAN');
  assert.ok(extracted[2].replyTo.text.includes('kalke kothao'));

  // Verify inline emoji <img alt="😊"> & reaction <img alt="👍">
  assert.strictEqual(extracted[4].text, 'Okay 😊');
  assert.ok(extracted[4].reactions.some(r => r.includes('👍')), `Expected 👍 reaction, got ${JSON.stringify(extracted[4].reactions)}`);

  // Verify emoji-only row kept & timestamp recovered via bubble time + date separator
  assert.strictEqual(extracted[5].text, '🔥');
  assert.strictEqual(extracted[5].sender, 'Masum Vai IPE');
  assert.ok(extracted[5].timestamp, 'Emoji-only row must inherit date separator + bubble time');

  // Verify "Sent " prefix was NOT stripped on WhatsApp
  assert.strictEqual(extracted[6].text, 'Sent you the file');

  // Verify audit snapshot counted separator & system rows
  const audit = wa.getAuditSnapshot();
  assert.ok(audit.uniqueSeparators >= 1, 'Audit must record date separator');
  assert.ok(audit.uniqueSystemRows >= 1, 'Audit must record system row');
});

console.log('\n=== 4. Scanner mergeSnapshot Pass 2 Interior Row Recovery ===');
test('mergeSnapshot Pass 2 inserts lazy-rendered interior row with new domId instead of dropping it', () => {
  const mk = (id) => ({ id: `id_${id}`, domId: `dom_${id}`, type: 'text', text: `msg ${id}`, sender: 'A', isMe: false });
  const master = [mk(1), mk(2), mk(4), mk(5)];
  // Snapshot reveals lazy-rendered dom_3 between dom_2 and dom_4, plus dom_6 at the end
  const snap = [mk(2), mk(3), mk(4), mk(6)];
  const res = mergeSnapshot(master, snap);
  assert.ok(res.overlap >= 2);
  assert.strictEqual(res.appended, 2);
  assert.deepStrictEqual(master.map(m => m.domId), ['dom_1', 'dom_2', 'dom_3', 'dom_4', 'dom_5', 'dom_6']);
});

console.log('\n=== 5. Sidepanel Group Health & Instant Chat Switching ===');
function createSidepanelDom() {
  const elements = new Map();
  const makeEl = (id, tag = 'div', hidden = false) => {
    const classes = new Set(hidden ? ['hidden'] : []);
    const attrs = {};
    const el = {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      children: [],
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          const want = force === undefined ? !classes.has(c) : Boolean(force);
          if (want) classes.add(c); else classes.delete(c);
          return want;
        }
      },
      setAttribute: (k, v) => { attrs[k] = String(v); },
      getAttribute: (k) => attrs[k] ?? null,
      appendChild: (ch) => { el.children.push(ch); return ch; },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {}
    };
    elements.set(id, el);
    return el;
  };

  for (const id of [
    'state-not-supported', 'state-select-chat', 'state-ready', 'state-scanning', 'state-complete', 'state-error',
    'tab-settings', 'tab-overview', 'tab-participants', 'tab-export',
    'nav-btn-overview', 'nav-btn-participants', 'nav-btn-export', 'nav-btn-settings',
    'btn-settings-back', 'top-chat-title', 'top-avatar', 'top-platform-badge', 'ready-title-text',
    'select-chat-desc', 'complete-card', 'complete-check-icon', 'complete-title',
    'cc-total', 'cc-range', 'cc-participants', 'cc-split', 'health-list',
    'cc-incomplete-banner', 'cc-incomplete-reason', 'cc-debug-bar',
    'direction-backdrop', 'popover-backdrop', 'partial-scan-banner', 'sender-warning-banner'
  ]) {
    makeEl(id, 'div', id !== 'state-complete');
  }
  makeEl('btn-export-docx', 'button', false);

  return {
    elements,
    document: {
      documentElement: { setAttribute: () => {}, dir: 'ltr', lang: 'en' },
      activeElement: null,
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeEl(`__tmp_${Math.random()}`, tag, false),
      querySelector: (sel) => {
        if (sel === 'main > section:not(.hidden)') {
          for (const id of ['state-not-supported', 'state-select-chat', 'state-ready', 'state-scanning', 'state-complete', 'state-error', 'tab-settings']) {
            const e = elements.get(id);
            if (e && !e.classList.contains('hidden')) return e;
          }
        }
        return null;
      },
      querySelectorAll: () => []
    }
  };
}

test('renderCompleteCard displays group participant count and handleChatChanged switches instantly', () => {
  const prevDoc = globalThis.document;
  const prevChrome = globalThis.chrome;
  const dom = createSidepanelDom();
  globalThis.document = dom.document;
  globalThis.chrome = {
    action: { setIcon: () => Promise.resolve() },
    runtime: { getManifest: () => ({ version: APP_VERSION }) },
    storage: { local: { get: (_k, cb) => cb?.({}) } }
  };

  try {
    const groupMsgs = [
      { id: '1', sender: 'S.I.MiHAN', isMe: true, type: 'text', text: 'hi', timestamp: new Date('2026-12-25T01:00:00Z') },
      { id: '2', sender: 'Hamid Vai ME', isMe: false, type: 'text', text: 'yo', timestamp: new Date('2026-12-25T01:01:00Z') },
      { id: '3', sender: 'Nahid Vai Tex', isMe: false, type: 'text', text: 'poll', timestamp: new Date('2026-12-25T01:02:00Z') },
      { id: '4', sender: 'Masum Vai IPE', isMe: false, type: 'text', text: 'ok', timestamp: new Date('2026-12-25T01:03:00Z') }
    ];
    const groupStats = {
      chatName: 'Shathi',
      platform: 'WhatsApp',
      chatType: 'group',
      totalMessages: 4,
      dateRange: { start: '2026-12-25T01:00:00Z', end: '2026-12-25T01:03:00Z' },
      senderCounts: { 'S.I.MiHAN': 1, 'Hamid Vai ME': 1, 'Nahid Vai Tex': 1, 'Masum Vai IPE': 1 },
      integrity: { chatType: 'group', direction: { lowConfidence: false }, audit: {} }
    };

    setPanelTestState({ messages: groupMsgs, stats: groupStats, platform: 'WhatsApp', scanPhase: 'idle' });
    renderCompleteDashboard();

    // 1. Group health item must say "4 participants identified", NOT "Both participants identified"
    const healthChildren = dom.elements.get('health-list').children;
    const firstHtml = healthChildren[0]?.innerHTML || '';
    assert.ok(firstHtml.includes('4 participants identified'), `Expected group health text, got: ${firstHtml}`);
    assert.ok(!firstHtml.includes('Both participants identified'), 'Must not say Both participants for group chat');

    // 2. Redundant event for the SAME chat ("Shathi") must NOT clear results
    handleChatChanged({ hasOpenChat: true, chatName: 'Shathi', platform: 'WhatsApp' });
    assert.strictEqual(getPanelTestState().cachedMessages.length, 4);
    assert.strictEqual(dom.elements.get('state-complete').classList.contains('hidden'), false);

    // 3. Switching to another person ("Arif") from state-complete must IMMEDIATELY clear old scan and show state-ready
    handleChatChanged({ hasOpenChat: true, chatName: 'Arif', platform: 'WhatsApp' });
    assert.strictEqual(getPanelTestState().cachedMessages, null);
    assert.strictEqual(getPanelTestState().cachedStats, null);
    assert.strictEqual(dom.elements.get('state-ready').classList.contains('hidden'), false);
    assert.strictEqual(dom.elements.get('state-complete').classList.contains('hidden'), true);
    assert.strictEqual(dom.elements.get('top-chat-title').textContent, 'Arif');
    assert.strictEqual(dom.elements.get('ready-title-text').textContent, 'Scan "Arif"');

    // 4. Switching while on tab-settings updates header & clears stale data without stealing view
    setPanelTestState({ messages: groupMsgs, stats: groupStats, platform: 'WhatsApp', scanPhase: 'idle' });
    dom.elements.get('state-ready').classList.add('hidden');
    dom.elements.get('tab-settings').classList.remove('hidden');
    handleChatChanged({ hasOpenChat: true, chatName: 'Munim', platform: 'WhatsApp' });
    assert.strictEqual(getPanelTestState().cachedMessages, null);
    assert.strictEqual(dom.elements.get('top-chat-title').textContent, 'Munim');
    assert.strictEqual(dom.elements.get('tab-settings').classList.contains('hidden'), false, 'Settings tab stays open');

    // 5. Active scan phase must NOT be interrupted
    setPanelTestState({ messages: groupMsgs, stats: groupStats, platform: 'WhatsApp', scanPhase: 'reading' });
    handleChatChanged({ hasOpenChat: true, chatName: 'Sajid', platform: 'WhatsApp' });
    assert.strictEqual(getPanelTestState().cachedMessages.length, 4, 'Active scan must not be cleared');

    // 6. hasOpenChat: false clears data and moves to SELECT_CHAT
    setPanelTestState({ messages: groupMsgs, stats: groupStats, platform: 'WhatsApp', scanPhase: 'idle' });
    dom.elements.get('tab-settings').classList.add('hidden');
    dom.elements.get('state-complete').classList.remove('hidden');
    handleChatChanged({ hasOpenChat: false, platform: 'WhatsApp' });
    assert.strictEqual(getPanelTestState().cachedMessages, null);
    assert.strictEqual(dom.elements.get('state-select-chat').classList.contains('hidden'), false);
    assert.strictEqual(dom.elements.get('top-chat-title').textContent, 'No chat open');
  } finally {
    globalThis.document = prevDoc;
    globalThis.chrome = prevChrome;
    setPanelTestState({ messages: null, stats: null, scanPhase: 'idle' });
  }
});

console.log('\n=== 6. Per-Tab Isolated Side Panels & Session Storage ===');
test('manifest.json has no global side_panel.default_path and keeps minimal permissions', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve('manifest.json'), 'utf8'));
  assert.strictEqual(manifest.side_panel, undefined, 'Global side_panel must be removed for strict per-tab behavior');
  assert.deepStrictEqual(manifest.permissions.slice().sort(), ['scripting', 'sidePanel', 'storage']);
});

test('configureDefaultSidePanel disables global panel and openSidePanelForTab binds synchronously', () => {
  const calls = [];
  const fakeSidePanel = {
    setPanelBehavior: (arg) => { calls.push(['setPanelBehavior', arg]); return Promise.resolve(); },
    setOptions: (arg) => { calls.push(['setOptions', arg]); return Promise.resolve(); },
    open: (arg) => { calls.push(['open', arg]); return Promise.resolve(); }
  };

  configureDefaultSidePanel(fakeSidePanel);
  assert.deepStrictEqual(calls[0], ['setPanelBehavior', { openPanelOnActionClick: false }]);
  assert.deepStrictEqual(calls[1], ['setOptions', { enabled: false }]);

  calls.length = 0;
  const ok = openSidePanelForTab({ id: 101 }, fakeSidePanel);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(calls, [
    ['setOptions', { tabId: 101, path: 'sidepanel/index.html?tabId=101', enabled: true }],
    ['open', { tabId: 101 }]
  ]);
});

test('handleScanComplete and clearTabSession isolate tab 101 and tab 202 session keys', async () => {
  const store = {};
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: APP_VERSION }) },
    storage: {
      session: {
        set: async (obj) => { Object.assign(store, obj); },
        remove: async (keys) => { for (const k of keys) delete store[k]; },
        clear: async () => { for (const k of Object.keys(store)) delete store[k]; }
      }
    }
  };

  try {
    await handleScanComplete({
      tabId: 101,
      chatName: 'Shathi',
      platform: 'WhatsApp',
      messages: [{ id: 'a1', sender: 'Me', isMe: true, type: 'text', text: 'Tab 101 msg', timestamp: '2026-12-25T01:00:00Z' }]
    });
    await handleScanComplete({
      tabId: 202,
      chatName: 'Arif',
      platform: 'Messenger',
      messages: [{ id: 'b1', sender: 'Arif', isMe: false, type: 'text', text: 'Tab 202 msg', timestamp: '2026-12-25T02:00:00Z' }]
    });

    assert.strictEqual(store[getTabSessionKey(101, 'chatName')], 'Shathi');
    assert.strictEqual(store[getTabSessionKey(202, 'chatName')], 'Arif');
    assert.strictEqual(store.chatName, undefined, 'Per-tab scans must not write global unprefixed keys');

    // Oversized payload for tab 202 must clear ONLY tab 202 keys
    const huge = 'x'.repeat(2_000_000);
    await handleScanComplete({
      tabId: 202,
      chatName: 'Huge',
      platform: 'Messenger',
      messages: Array.from({ length: 5 }, (_, i) => ({ id: `h${i}`, sender: 'Arif', isMe: false, type: 'text', text: huge, timestamp: '2026-12-25T02:00:00Z' }))
    });
    assert.strictEqual(store[getTabSessionKey(101, 'chatName')], 'Shathi', 'Tab 101 session must remain intact');
    assert.strictEqual(store[getTabSessionKey(202, 'chatName')], undefined, 'Tab 202 session must be removed');

    // Explicit clearTabSession(101) clears tab 101
    await clearTabSession(101, globalThis.chrome.storage.session);
    assert.strictEqual(store[getTabSessionKey(101, 'chatName')], undefined);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('parseBoundTabId and shouldAcceptTabMessage enforce strict per-tab isolation', () => {
  assert.strictEqual(parseBoundTabId('?tabId=101'), 101);
  assert.strictEqual(parseBoundTabId('?foo=bar&tabId=42'), 42);
  assert.strictEqual(parseBoundTabId('?tabId=abc'), null);
  assert.strictEqual(parseBoundTabId('?tabId=-5'), null);
  assert.strictEqual(parseBoundTabId('?tabId=0'), null);
  assert.strictEqual(parseBoundTabId(''), null);

  assert.strictEqual(shouldAcceptTabMessage(101, 101), true);
  assert.strictEqual(shouldAcceptTabMessage(202, 101), false);
  assert.strictEqual(shouldAcceptTabMessage(undefined, 101), true);
});

console.log('\n=== 7. Real-World WhatsApp 2026 Debug Report Regressions ===');
test('leading undated docs do not poison dates with today; zero dateOrderViolations', () => {
  const docMsg1 = makeNode('div', {
    attrs: { 'data-id': 'false_123@c.us_D1' },
    classes: ['message-in'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('span', { attrs: { 'data-icon': 'document' } }),
          makeNode('span', { attrs: { title: '3 pages' }, text: '3 pages' }),
          makeNode('span', { attrs: { title: 'PDF' }, text: 'PDF' }),
          makeNode('span', { attrs: { title: 'Lab_Report_3.pdf' }, text: 'Lab_Report_3.pdf' }),
          makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, children: [makeNode('span', { text: '10:30 AM' })] })
        ]
      })
    ]
  });
  const textMsg2 = makeNode('div', {
    attrs: { 'data-id': 'true_123@c.us_T1' },
    classes: ['message-out'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('div', {
            attrs: { 'data-pre-plain-text': '[3:42 PM, 5/4/2026] S.I.MiHAN: ' },
            classes: ['copyable-text'],
            children: [makeNode('span', { classes: ['selectable-text'], text: 'Abdul Hasib' })]
          }),
          makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, children: [makeNode('span', { text: '3:42 PM' })] })
        ]
      })
    ]
  });
  const docMsg3 = makeNode('div', {
    attrs: { 'data-id': 'false_123@c.us_D2' },
    classes: ['message-in'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('span', { attrs: { 'data-icon': 'document' } }),
          makeNode('span', { attrs: { title: 'PPTX' }, text: 'PPTX' }),
          makeNode('span', { attrs: { title: 'Slides.pptx' }, text: 'Slides.pptx' }),
          makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, children: [makeNode('span', { text: '4:15 PM' })] })
        ]
      })
    ]
  });

  const app = makeNode('div', { attrs: { role: 'application' }, children: [docMsg1, textMsg2, docMsg3] });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [makeNode('header', { children: [makeNode('span', { attrs: { title: 'Hasib Vai Tex' }, text: 'Hasib Vai Tex' })] }), app] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  wa.resetSessionDates();
  const extracted = wa.extractMessages(doc);
  assert.strictEqual(extracted.length, 3);
  assert.strictEqual(extracted[0].timestamp, null, 'Leading undated doc must NOT fall back to today');
  assert.strictEqual(extracted[0].bubbleTime, '10:30 AM');
  assert.strictEqual(extracted[0].text, '[document: Lab_Report_3.pdf]', 'Must prefer real filename over "3 pages"/"PDF"');
  assert.strictEqual(extracted[2].text, '[document: Slides.pptx]', 'Must prefer real filename over "PPTX"');

  const session = new ScanSession(() => {}, { adapter: wa, doc });
  session.chatName = 'Hasib Vai Tex';
  session.chatType = 'one-to-one';
  const fin = session._finalize(extracted, {
    overlapMergesCount: 0,
    noOverlapEventsCount: 0,
    isWhatsApp: true
  });
  assert.strictEqual(fin.integrity.audit.dateOrderViolations.length, 0, 'Must produce 0 false dateOrderViolations');
  const d0 = new Date(fin.messages[0].timestamp);
  assert.strictEqual(d0.getFullYear(), 2026);
  assert.strictEqual(d0.getMonth(), 4, 'Leading doc must inherit May (month 4) from first real dated message');
  assert.strictEqual(d0.getDate(), 4);
  assert.strictEqual(d0.getHours(), 10);
  assert.strictEqual(d0.getMinutes(), 30);
  assert.strictEqual('bubbleTime' in fin.messages[0], false, 'Internal bubbleTime must be deleted after finalize');
});

test('modern WhatsApp video SVG <title>, business contact card, inner bubble color, and non-row date separator', () => {
  const videoRow = makeNode('div', {
    attrs: { 'data-id': 'false_123@c.us_V1' },
    classes: ['message-in'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('div', {
            bg: 'rgb(32, 44, 51)',
            children: [
              makeNode('svg', { children: [makeNode('title', { text: 'wds-ic-pip-left-bottom-to-top-right' })] }),
              makeNode('svg', { children: [makeNode('title', { text: 'ic-play-arrow-filled' })] }),
              makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, children: [makeNode('span', { text: '10:49 PM' })] })
            ]
          })
        ]
      })
    ]
  });
  const contactRow = makeNode('div', {
    attrs: { 'data-id': 'false_123@c.us_C1' },
    classes: ['message-in'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('span', { text: 'Jobayer Ngn' }),
          makeNode('button', { text: 'Message' }),
          makeNode('button', { text: 'View business' }),
          makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, children: [makeNode('span', { text: '8:00 AM' })] })
        ]
      })
    ]
  });
  const sepPill = makeNode('div', { children: [makeNode('span', { text: 'Yesterday' })] });
  const app = makeNode('div', { attrs: { role: 'application' }, children: [sepPill, videoRow, contactRow] });
  const main = makeNode('div', {
    attrs: { id: 'main' },
    children: [makeNode('header', { children: [makeNode('span', { attrs: { title: 'Hasib Vai Tex' }, text: 'Hasib Vai Tex' })] }), app]
  });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  wa.resetSessionDates();
  const extracted = wa.extractMessages(doc);
  assert.strictEqual(extracted.length, 2);
  assert.strictEqual(extracted[0].type, 'video');
  assert.strictEqual(extracted[0].text, '[video]');
  assert.ok(!extracted[0].text.includes('wds-ic-pip'), 'SVG title must never leak into message text');
  assert.deepStrictEqual(extracted[0].dirVotes.colorRgb, [32, 44, 51], 'Must read bubble color from inner wrapper');
  assert.strictEqual(extracted[1].type, 'contact');
  assert.strictEqual(extracted[1].text, '[contact]');
  assert.ok(wa.getAuditSnapshot().uniqueSeparators >= 1, 'Must count standalone separator directly inside [role="application"]');
});

console.log('\n=== 8. Background-Tab Scanning & Keepalive Port ===');
test('handleKeepAlivePort resolves SLEEP, cancels CANCEL_SLEEP, and clears timers on disconnect', async () => {
  const msgListeners = [];
  const discListeners = [];
  const posted = [];
  const port = {
    name: 'chatflow-scan-keepalive',
    onMessage: { addListener: (fn) => msgListeners.push(fn) },
    onDisconnect: { addListener: (fn) => discListeners.push(fn) },
    postMessage: (msg) => posted.push(msg)
  };
  handleKeepAlivePort(port);

  msgListeners[0]({ type: 'PING' });
  assert.deepStrictEqual(posted[0], { type: 'PONG' });

  msgListeners[0]({ type: 'SLEEP', id: 1, ms: 20 });
  msgListeners[0]({ type: 'SLEEP', id: 2, ms: 40 });
  msgListeners[0]({ type: 'CANCEL_SLEEP', id: 2 });
  msgListeners[0]({ type: 'SLEEP', id: 3, ms: 5000 });

  await new Promise(r => setTimeout(r, 70));
  assert.ok(posted.some(m => m.type === 'SLEEP_DONE' && m.id === 1), 'SLEEP id 1 must resolve');
  assert.ok(!posted.some(m => m.type === 'SLEEP_DONE' && m.id === 2), 'CANCEL_SLEEP id 2 must not resolve');

  // Disconnect cleans up pending timer id 3
  discListeners[0]();
  assert.ok(!posted.some(m => m.type === 'SLEEP_DONE' && m.id === 3));
});

test('ScanSession uses env.sleep, BACKGROUND_STALL_MS, hydration guard, and records wasBackgrounded', async () => {
  assert.ok(BACKGROUND_STALL_MS >= 30000);
  assert.deepStrictEqual(
    shouldRunSmartVerification({ backgroundStallSteps: 1 }),
    { needed: true, reasons: ['background_stall_recovery'] }
  );

  let sleepCalls = 0;
  let stepReads = 0;
  let hydrated = false;
  const container = {
    _top: 0,
    scrollHeight: 1500,
    clientHeight: 500,
    get scrollTop() { return this._top; },
    set scrollTop(v) {
      this._top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight));
      if (this._top > 200 && stepReads >= 2) hydrated = true;
    },
    dispatchEvent() {}
  };
  const fakeDoc = {
    hidden: true,
    body: container,
    querySelector: () => container,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };
  const baseRows = [
    { id: 'bg1', domId: 'bg1', type: 'text', text: 'msg 1', sender: 'A', isMe: false, timestamp: '2026-12-25T10:00:00.000Z' },
    { id: 'bg2', domId: 'bg2', type: 'text', text: 'msg 2', sender: 'Me', isMe: true, timestamp: '2026-12-25T10:01:00.000Z' }
  ];
  const laterRows = [
    ...baseRows,
    { id: 'bg3', domId: 'bg3', type: 'text', text: 'msg 3', sender: 'A', isMe: false, timestamp: '2026-12-25T10:02:00.000Z' }
  ];
  const adapter = {
    name: 'WhatsApp',
    resetSessionDates() {},
    resetAuditStats() {},
    getChatName: () => 'BgTest',
    detectChatType: () => 'one-to-one',
    detectMyProfileName: () => 'Me',
    hasReachedBottom: (c) => ({ reached: c.scrollTop + c.clientHeight >= c.scrollHeight - 6 }),
    extractMessages: () => {
      stepReads++;
      return hydrated ? laterRows.map(r => ({ ...r })) : baseRows.map(r => ({ ...r }));
    }
  };
  const prevMO = globalThis.MutationObserver;
  const prevEv = globalThis.Event;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.Event = globalThis.Event || class {};

  try {
    const session = new ScanSession(() => {}, {
      adapter,
      container,
      doc: fakeDoc,
      sleep: async () => { sleepCalls++; }
    });
    session.state = 'ready';
    session.beginningReached = true;
    const res = await session.startReading({});
    assert.ok(sleepCalls > 0, 'Hidden tab scan must route delays through env.sleep');
    assert.strictEqual(res.integrity.audit.wasBackgrounded, true);
    assert.strictEqual(res.messages.length, 3, 'Hydration guard nudge must capture bg3');
  } finally {
    globalThis.MutationObserver = prevMO;
    globalThis.Event = prevEv;
  }
});

test('WhatsAppAdapter caches _lastValidPaneRect when background pane rect collapses to width 0', () => {
  const LEFT_RECT = { left: 16, right: 260, width: 244, top: 0, bottom: 40, height: 40 };
  const RIGHT_RECT = { left: 240, right: 484, width: 244, top: 0, bottom: 40, height: 40 };
  const r1 = makeNode('div', {
    attrs: { 'data-id': 'false_1@c.us_A' },
    classes: ['message-in'],
    children: [makeNode('div', { attrs: { 'data-testid': 'msg-container' }, rect: LEFT_RECT, children: [makeNode('span', { classes: ['selectable-text'], text: 'hi' })] })]
  });
  const r2 = makeNode('div', {
    attrs: { 'data-id': 'true_1@c.us_B' },
    classes: ['message-out'],
    children: [makeNode('div', { attrs: { 'data-testid': 'msg-container' }, rect: RIGHT_RECT, children: [makeNode('span', { classes: ['selectable-text'], text: 'hello' })] })]
  });
  let paneWidth = 500;
  const scroller = makeNode('div', {
    attrs: { 'data-testid': 'conversation-panel-messages' },
    scrollHeight: 1000,
    clientHeight: 500,
    overflowY: 'auto',
    children: [r1, r2]
  });
  scroller.getBoundingClientRect = () => ({ left: 0, right: paneWidth, width: paneWidth, top: 0, bottom: 500, height: 500 });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [scroller] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  const visible = wa.extractMessages(doc);
  assert.strictEqual(visible[0].dirVotes.geometry, false);
  assert.strictEqual(visible[1].dirVotes.geometry, true);

  // Now simulate background tab where pane rect collapses to width 0
  paneWidth = 0;
  const hiddenMsgs = wa.extractMessages(doc);
  assert.strictEqual(hiddenMsgs[0].dirVotes.geometry, false, 'Must keep geometry vote using cached _lastValidPaneRect');
  assert.strictEqual(hiddenMsgs[1].dirVotes.geometry, true, 'Must keep geometry vote using cached _lastValidPaneRect');
});

console.log('\n=== 9. WhatsApp Group Debug Report v2.7.0 Regressions ===');

test('group message-history system notice classified as system (not Contact) and added notice whitespace normalized', () => {
  const sysHistoryRow = makeNode('div', {
    attrs: { 'data-id': 'false_120363999@g.us_HIST1_123@lid' },
    children: [
      makeNode('span', { text: 'Aiman sent Sadik message history that started on 12/20/2026' })
    ]
  });
  const sysAddedRow = makeNode('div', {
    attrs: { 'data-id': 'false_120363999@g.us_ADD1_123@lid' },
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'system-message-container' },
        text: 'Aiman\n added \nSadik\n. View members'
      })
    ]
  });
  const app = makeNode('div', {
    attrs: { role: 'application' },
    children: [sysAddedRow, sysHistoryRow]
  });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [app] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  const msgs = wa.extractMessages(doc);
  assert.strictEqual(msgs.length, 2);
  assert.strictEqual(msgs[0].type, 'system');
  assert.strictEqual(msgs[0].sender, 'System');
  assert.strictEqual(msgs[0].text, 'Aiman added Sadik. View members');
  assert.strictEqual(msgs[1].type, 'system');
  assert.strictEqual(msgs[1].sender, 'System');
});

test('unhydrated background-tab data:image/jpeg (>500 chars) detected as image instead of dropped', () => {
  const bigDataUri = 'data:image/jpeg;base64,' + 'A'.repeat(600);
  const imgRow = makeNode('div', {
    attrs: { 'data-id': 'false_120363999@g.us_IMG1_456@lid' },
    classes: ['message-in'],
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'msg-container' },
        children: [
          makeNode('img', { attrs: { src: bigDataUri } }),
          makeNode('div', { attrs: { 'data-testid': 'msg-meta' }, text: '10:33 PM' })
        ]
      })
    ]
  });
  const app = makeNode('div', { attrs: { role: 'application' }, children: [imgRow] });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [app] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  const msgs = wa.extractMessages(doc);
  assert.strictEqual(msgs.length, 1);
  assert.strictEqual(msgs[0].type, 'image');
  assert.strictEqual(msgs[0].text, '[image]');
});

test('DOM-order date separators parsed before wrapper-nested [role="row"] messages and survive overlapping snapshots', () => {
  const sep1 = makeNode('div', { text: '12/21/2026' });
  const m1 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_120363999@g.us_M1_111@lid' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-pre-plain-text': '[10:00 PM, 12/21/2026] Aiman: ' },
            children: [makeNode('span', { classes: ['selectable-text'], text: 'msg day 1' })]
          })
        ]
      })
    ]
  });
  const sep2 = makeNode('div', { text: '12/22/2026' });
  const m2 = makeNode('div', {
    attrs: { role: 'row' },
    children: [
      makeNode('div', {
        attrs: { 'data-id': 'false_120363999@g.us_M2_111@lid' },
        classes: ['message-in'],
        children: [
          makeNode('div', {
            attrs: { 'data-testid': 'msg-meta' },
            text: '10:33 PM'
          }),
          makeNode('img', { attrs: { src: 'blob:https://web.whatsapp.com/abc', width: '200', height: '200' } })
        ]
      })
    ]
  });
  const wrapper = makeNode('div', { children: [sep1, m1, sep2, m2] });
  const app = makeNode('div', { attrs: { role: 'application' }, children: [wrapper] });
  const main = makeNode('div', { attrs: { id: 'main' }, children: [app] });
  const doc = {
    body: main,
    querySelector: (s) => matchesSelectorChain(main, s) ? main : main.querySelector(s),
    querySelectorAll: (s) => main.querySelectorAll(s)
  };

  const wa = new WhatsAppAdapter();
  const snap1 = wa.extractMessages(doc);
  assert.strictEqual(snap1.length, 2);
  assert.strictEqual(new Date(snap1[1].timestamp).getDate(), 22, 'Image after 12/22/2026 separator must get Dec 22');
  assert.strictEqual(snap1[1].timestampSource, 'inferred');
  assert.strictEqual(snap1[1].bubbleTime, '10:33 PM');

  // Overlapping re-scan must still count separators cleanly without rejecting same-day separator
  const snap2 = wa.extractMessages(doc);
  const audit = wa.getAuditSnapshot();
  assert.strictEqual(audit.uniqueSeparators, 2);
  assert.ok(audit.selectorHits.separator >= 2);
  assert.strictEqual(new Date(snap2[1].timestamp).getDate(), 22);
});

test('inferred bubble-time re-resolution prevents false dateOrderViolations and strips temp fields', () => {
  const session = new ScanSession(() => {}, {
    adapter: { name: 'WhatsApp', rejectedSeparatorsCount: 0 }
  });
  session.chatName = 'Group';
  session.chatType = 'group';
  session.beginningReached = true;

  const masterList = [
    {
      id: 'm1', domId: 'false_1@g.us_1_a', type: 'text', text: 'earlier', sender: 'Aiman', isMe: false,
      timestamp: new Date(2026, 11, 22, 22, 31, 0).toISOString(), timestampSource: 'explicit', bubbleTime: null
    },
    {
      id: 'm2', domId: 'false_1@g.us_2_a', type: 'image', text: '[image]', sender: 'Aiman', isMe: false,
      timestamp: new Date(2026, 11, 21, 22, 33, 0).toISOString(), timestampSource: 'inferred', bubbleTime: '10:33 PM'
    },
    {
      id: 'm3', domId: 'false_1@g.us_3_a', type: 'text', text: 'later', sender: 'Aiman', isMe: false,
      timestamp: new Date(2026, 11, 22, 22, 41, 0).toISOString(), timestampSource: 'explicit', bubbleTime: null
    },
    {
      id: 'm4', domId: 'false_1@g.us_4_a', type: 'deleted', text: 'This message was deleted', sender: 'Aiman', isMe: false,
      timestamp: new Date(2026, 11, 21, 23, 39, 0).toISOString(), timestampSource: 'inferred', bubbleTime: '11:39 PM'
    }
  ];

  const res = session._finalize(masterList, {
    overlapMergesCount: 1,
    noOverlapEventsCount: 0,
    isWhatsApp: true
  });

  assert.strictEqual(res.integrity.audit.dateOrderViolations.length, 0, 'Must re-resolve inferred bubbleTime instead of flagging violation');
  const d2 = new Date(res.messages[1].timestamp);
  const d4 = new Date(res.messages[3].timestamp);
  assert.strictEqual(d2.getDate(), 22);
  assert.strictEqual(d2.getHours(), 22);
  assert.strictEqual(d2.getMinutes(), 33);
  assert.strictEqual(d4.getDate(), 22);
  assert.strictEqual(d4.getHours(), 23);
  assert.strictEqual(d4.getMinutes(), 39);
  for (const m of res.messages) {
    assert.strictEqual('bubbleTime' in m, false);
    assert.strictEqual('timestampSource' in m, false);
  }
});

test('background-tab Pass 1 does not trigger backgroundStallSteps on a single tall-image empty step', async () => {
  let stepCount = 0;
  const container = {
    _top: 0,
    scrollHeight: 1100,
    clientHeight: 500,
    get scrollTop() { return this._top; },
    set scrollTop(v) {
      this._top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight));
    },
    dispatchEvent() {}
  };
  const fakeDoc = {
    hidden: true,
    body: container,
    querySelector: () => container,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };
  const r1 = { id: 't1', domId: 't1', type: 'text', text: 'top', sender: 'A', isMe: false, timestamp: '2026-12-22T10:00:00.000Z' };
  const r2 = { id: 't2', domId: 't2', type: 'image', text: '[image]', sender: 'A', isMe: false, timestamp: '2026-12-22T10:01:00.000Z' };
  const r3 = { id: 't3', domId: 't3', type: 'text', text: 'bottom', sender: 'Me', isMe: true, timestamp: '2026-12-22T10:02:00.000Z' };
  const adapter = {
    name: 'WhatsApp',
    resetSessionDates() {},
    resetAuditStats() {},
    getChatName: () => 'TallImageBg',
    detectChatType: () => 'one-to-one',
    detectMyProfileName: () => 'Me',
    hasReachedBottom: (c) => ({ reached: c.scrollTop + c.clientHeight >= c.scrollHeight - 6 }),
    extractMessages: () => {
      stepCount++;
      // Step 2 (first downward scroll over tall image) returns same overlap [r1, r2] (0 appended)
      if (stepCount <= 2) return [{ ...r1 }, { ...r2 }];
      return [{ ...r1 }, { ...r2 }, { ...r3 }];
    }
  };
  const prevMO = globalThis.MutationObserver;
  const prevEv = globalThis.Event;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.Event = globalThis.Event || class {};

  try {
    const session = new ScanSession(() => {}, {
      adapter,
      container,
      doc: fakeDoc,
      sleep: async () => {}
    });
    session.state = 'ready';
    session.beginningReached = true;
    const res = await session.startReading({});
    assert.strictEqual(res.integrity.audit.backgroundStallSteps, 0, 'Single tall-image overlap step must not increment backgroundStallSteps');
    assert.strictEqual(res.messages.length, 3);
  } finally {
    globalThis.MutationObserver = prevMO;
    globalThis.Event = prevEv;
  }
});

(async () => {
  for (const run of pending) await run();
  globalThis.getComputedStyle = prevGetComputedStyle;
  console.log(`\n=============================================`);
  console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  if (failed > 0) process.exit(1);
})();
