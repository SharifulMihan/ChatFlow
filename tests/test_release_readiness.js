/**
 * tests/test_release_readiness.js
 * Verification suite covering Phases 1–3 public-release readiness checks.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { readDocxXml } from './helpers/zip.js';
import { APP_VERSION } from '../src/version.js';
import { buildPdfHtml } from '../lib/exporter-pdf.js';
import { buildDocxDocument } from '../lib/exporter-docx.js';
import { buildMarkdownContent, buildJsonContent } from '../lib/exporter-structured.js';
import {
  prepareMessagesForExport,
  parseFilterDateBound,
  formatLocalDateInput,
  formatMediaChip
} from '../lib/transcript.js';
import { handleScanComplete } from '../background/service-worker.js';
import { WhatsAppAdapter } from '../content/adapters/whatsapp.js';
import { parseDateSeparatorText } from '../content/selectors.js';
import { buildErrorDetailsText } from '../sidepanel/sidepanel.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err?.stack || err}`);
    failed++;
  }
}

function loadDocxLib() {
  const code = fs.readFileSync(path.resolve('lib/vendor/docx.min.js'), 'utf8');
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    Uint8Array,
    ArrayBuffer,
    Buffer,
    TextEncoder,
    TextDecoder,
    URL,
    Blob: class Blob { constructor(parts) { this.parts = parts; } }
  };
  ctx.window = ctx;
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx, { filename: 'docx.min.js' });
  return ctx.docx;
}

console.log('=== RELEASE READINESS VERIFICATION SUITE ===');

await test('1. PDF HTML has no inline <script>, includes toolbar, plain layout, safe links & A4 fallback', () => {
  const msgs = [
    {
      id: 'm1',
      sender: 'Alice',
      isMe: false,
      type: 'text',
      text: 'See https://example.com',
      timestamp: new Date(2026, 4, 10, 14, 0, 0),
      replyTo: { sender: 'Me', text: 'Send the link', type: 'text' }
    }
  ];
  const html = buildPdfHtml(msgs, { chatName: 'Alice', platform: 'WhatsApp' }, {
    layout: 'plain',
    pageSize: 'InvalidSize',
    platform: 'WhatsApp',
    chatName: 'Alice'
  });

  // No inline script body (only optional external src script)
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scriptTags) {
    assert.ok(/\bsrc\s*=/.test(attrs), `Unexpected inline script tag: <script${attrs}>`);
    assert.strictEqual(body.trim(), '', 'Script tag body must be empty');
  }
  assert.ok(html.includes('print-toolbar no-print'), 'Missing print toolbar');
  assert.ok(html.includes('id="cf-print-btn"'), 'Missing print button');
  assert.ok(html.includes('id="cf-close-btn"'), 'Missing close button');
  assert.ok(html.includes('class="plain-line"'), 'Missing distinct plain layout class');
  assert.ok(html.includes('rel="noopener noreferrer"'), 'Links must include rel="noopener noreferrer"');
  assert.ok(html.includes('@page { size: A4;'), 'Invalid pageSize must fall back to A4');
});

await test('2. Date filter YYYY-MM-DD bounds use local end-of-day inclusive semantics', () => {
  const endBound = new Date(parseFilterDateBound('2026-05-10', true));
  assert.strictEqual(endBound.getFullYear(), 2026);
  assert.strictEqual(endBound.getMonth(), 4);
  assert.strictEqual(endBound.getDate(), 10);
  assert.strictEqual(endBound.getHours(), 23);
  assert.strictEqual(endBound.getMinutes(), 59);
  assert.strictEqual(formatLocalDateInput(new Date(2026, 4, 10, 0, 5, 0)), '2026-05-10');

  const msgs = [
    { id: '1', sender: 'Me', isMe: true, type: 'text', text: 'Late msg', timestamp: new Date(2026, 4, 10, 23, 30, 0) },
    { id: '2', sender: 'Me', isMe: true, type: 'text', text: 'Next day', timestamp: new Date(2026, 4, 11, 0, 5, 0) }
  ];
  const filtered = prepareMessagesForExport(msgs, {
    dateRangeStart: '2026-05-10',
    dateRangeEnd: '2026-05-10'
  });
  assert.strictEqual(filtered.length, 1);
  assert.strictEqual(filtered[0].text, 'Late msg');
});

await test('3. DOCX enables updateFields for >3 month chats and renders distinct plain layout', async () => {
  const docxLib = loadDocxLib();
  const msgs = [
    { id: '1', sender: 'Me', isMe: true, type: 'text', text: 'Start', timestamp: new Date(2026, 0, 1, 9, 0, 0) },
    { id: '2', sender: 'Bob', isMe: false, type: 'text', text: 'Later', timestamp: new Date(2026, 5, 1, 10, 0, 0) }
  ];
  const { doc, Packer } = await buildDocxDocument(
    msgs,
    { chatName: 'Bob', platform: 'WhatsApp' },
    { layout: 'plain', colorMode: 'color', includeSummary: true, platform: 'WhatsApp', chatName: 'Bob' },
    () => {},
    docxLib
  );
  const buf = await Packer.toBuffer(doc);
  const settingsXml = readDocxXml(buf, 'word/settings.xml');
  const documentXml = readDocxXml(buf, 'word/document.xml');
  assert.ok(settingsXml.includes('updateFields'), 'settings.xml should include updateFields for >3 month chats');
  assert.ok(documentXml.includes('Consolas'), 'Plain layout should use Consolas monospace font');
  assert.ok(!documentXml.includes('E8F5EE'), 'Plain layout must not render green bubble fill');
});

await test('4. Service worker compacts session messages and gracefully skips oversized session payloads', async () => {
  const saved = {};
  let cleared = false;
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: APP_VERSION }) },
    storage: {
      session: {
        set: async (obj) => { Object.assign(saved, obj); },
        clear: async () => { cleared = true; }
      }
    }
  };
  try {
    const smallRes = await handleScanComplete({
      chatName: 'Alice',
      platform: 'WhatsApp',
      messages: [{
        id: '1',
        sender: 'Me',
        isMe: true,
        type: 'text',
        text: 'hello',
        timestamp: new Date(2026, 4, 1, 10, 0, 0).toISOString(),
        dirVotes: { geometry: 'me', ticks: 'me' },
        fingerprint: 'fp_secret_123'
      }]
    });
    assert.strictEqual(smallRes.ok, true);
    assert.strictEqual(smallRes.sessionCached, true);
    const parsed = JSON.parse(saved.messages);
    assert.strictEqual(parsed[0].dirVotes, undefined, 'dirVotes must be stripped');
    assert.strictEqual(parsed[0].fingerprint, undefined, 'fingerprint must be stripped');

    const hugeText = 'x'.repeat(2_000_000);
    const bigMsgs = Array.from({ length: 5 }, (_, i) => ({
      id: `big_${i}`,
      sender: 'Me',
      isMe: true,
      type: 'text',
      text: hugeText,
      timestamp: new Date(2026, 4, 1, 10, i, 0).toISOString()
    }));
    const bigRes = await handleScanComplete({
      chatName: 'Huge Chat',
      platform: 'WhatsApp',
      messages: bigMsgs
    });
    assert.strictEqual(bigRes.ok, true);
    assert.strictEqual(bigRes.sessionCached, false);
    assert.strictEqual(bigRes.sessionCacheSkippedReason, 'payload_exceeds_session_quota');
    assert.strictEqual(cleared, true, 'Stale session cache should be cleared when skipped');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

await test('5. WhatsApp adapter honors MDY/DMY hint, rejects fallback chatName in healthCheck, and keeps captions', () => {
  const adapter = new WhatsAppAdapter();
  const dMdy = adapter.parseDateTime('03/04/2026', '10:15 AM', 'MDY');
  const dDmy = adapter.parseDateTime('03/04/2026', '10:15 AM', 'DMY');
  assert.strictEqual(dMdy.getMonth(), 2, 'MDY 03/04/2026 should be March');
  assert.strictEqual(dMdy.getDate(), 4, 'MDY 03/04/2026 day should be 4');
  assert.strictEqual(dDmy.getMonth(), 3, 'DMY 03/04/2026 should be April');
  assert.strictEqual(dDmy.getDate(), 3, 'DMY 03/04/2026 day should be 3');

  const fakeDoc = {
    querySelector: (sel) => {
      if (sel.includes('conversation-panel-messages') || sel === '#main') return {};
      return null;
    },
    querySelectorAll: () => []
  };
  const health = adapter.healthCheck(fakeDoc);
  const headerItem = health.results.find(r => r.name === 'chatHeader');
  assert.strictEqual(headerItem.found, false, 'Fallback "WhatsApp chat" must not pass chatHeader healthCheck');

  const captionEl = {
    querySelectorAll: (sel) => sel.includes('selectable-text')
      ? [{ innerText: 'Sunset over Cox\'s Bazar', textContent: 'Sunset over Cox\'s Bazar' }]
      : [],
    querySelector: () => null,
    innerText: 'Sunset over Cox\'s Bazar',
    textContent: 'Sunset over Cox\'s Bazar'
  };
  const extracted = adapter.extractText(captionEl, 'image', null);
  assert.strictEqual(extracted, '[image] Sunset over Cox\'s Bazar');
  assert.strictEqual(formatMediaChip({ type: 'image', text: extracted }), '📷 Photo — Sunset over Cox\'s Bazar');
});

await test('6. Midnight rollover advances time-only separator past midnight to next day', () => {
  const base = new Date(2025, 11, 10, 14, 19, 0); // Dec 10, 2025 2:19 PM
  const next = parseDateSeparatorText('12:45 AM', 'MDY', base, base);
  assert.ok(next instanceof Date, '12:45 AM should parse');
  assert.strictEqual(next.getFullYear(), 2025);
  assert.strictEqual(next.getMonth(), 11);
  assert.strictEqual(next.getDate(), 11, 'Should roll forward to Dec 11');
  assert.strictEqual(next.getHours(), 0);
  assert.strictEqual(next.getMinutes(), 45);
});

await test('7. buildErrorDetailsText redacts chatName for privacy', () => {
  const raw = buildErrorDetailsText({ step: 'export_pdf', message: 'Boom' });
  const parsed = JSON.parse(raw);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(parsed, 'chatName'), false);
  assert.strictEqual(parsed.version, APP_VERSION);
});

await test('8. manifest.json enforces minimal permissions, HTTPS host_permissions, and content-only WAR', () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve('manifest.json'), 'utf8'));
  assert.deepStrictEqual(manifest.permissions.slice().sort(), ['scripting', 'sidePanel', 'storage']);
  for (const hp of manifest.host_permissions) {
    assert.ok(hp.startsWith('https://'), `host_permissions entry must use https://: ${hp}`);
  }
  const warEntries = manifest.web_accessible_resources || [];
  for (const war of warEntries) {
    for (const res of war.resources) {
      assert.ok(res.startsWith('content/'), `web_accessible_resources must stay under content/: ${res}`);
    }
    for (const match of war.matches || []) {
      assert.match(match, /^https:\/\/[^/]+\/\*$/, `web_accessible_resources match must be origin-only (/*): ${match}`);
    }
  }
});

await test('9. Markdown and JSON exporters produce clean output, strip internal fields, and honor includeSenders', () => {
  const msgs = [
    {
      id: 'm1',
      sender: 'Me',
      isMe: true,
      type: 'text',
      text: 'Hi Alice',
      timestamp: new Date(2026, 4, 1, 10, 0, 0),
      dirVotes: { geometry: 'me' },
      fingerprint: 'fp1'
    },
    {
      id: 'm2',
      sender: 'Alice',
      isMe: false,
      type: 'text',
      text: 'Hey!',
      timestamp: new Date(2026, 4, 1, 10, 1, 0),
      dirVotes: { geometry: 'contact' },
      fingerprint: 'fp2'
    }
  ];
  const md = buildMarkdownContent(msgs, { chatName: 'Alice', platform: 'WhatsApp' }, {
    includeSenders: ['Alice'],
    chatName: 'Alice',
    platform: 'WhatsApp'
  });
  assert.ok(md.includes(`ChatFlow v${APP_VERSION}`), 'Markdown should stamp dynamic version');
  assert.ok(md.includes('Hey!'), 'Markdown should include selected sender');
  assert.ok(!md.includes('Hi Alice'), 'Markdown should exclude filtered-out sender');

  const jsonStr = buildJsonContent(msgs, { chatName: 'Alice', platform: 'WhatsApp' }, {
    includeSenders: ['Alice'],
    chatName: 'Alice',
    platform: 'WhatsApp'
  });
  const json = JSON.parse(jsonStr);
  assert.strictEqual(json.version, APP_VERSION);
  assert.strictEqual(json.messageCount, 1);
  assert.strictEqual(json.messages[0].text, 'Hey!');
  assert.strictEqual(json.messages[0].dirVotes, undefined);
  assert.strictEqual(json.messages[0].fingerprint, undefined);
  assert.strictEqual(json.messages[0]._origSender, undefined);
});

await test('10. All 11 locales share 100% key parity and cover all data-i18n keys in sidepanel/index.html', () => {
  const html = fs.readFileSync(path.resolve('sidepanel/index.html'), 'utf8');
  const htmlKeys = [...new Set([...html.matchAll(/data-i18n="([^"]+)"/g)].map(m => m[1]))];
  const localeDirs = fs.readdirSync(path.resolve('_locales')).sort();
  assert.strictEqual(localeDirs.length, 11, 'Expected 11 locales');

  const en = JSON.parse(fs.readFileSync(path.resolve('_locales/en/messages.json'), 'utf8'));
  const enKeys = Object.keys(en).sort();
  for (const key of htmlKeys) {
    assert.ok(en[key]?.message?.trim(), `HTML data-i18n key "${key}" missing in en/messages.json`);
  }
  for (const dir of localeDirs) {
    const data = JSON.parse(fs.readFileSync(path.resolve('_locales', dir, 'messages.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(data).sort(), enKeys, `Locale ${dir} key set diverges from en`);
    for (const key of enKeys) {
      assert.ok(typeof data[key]?.message === 'string' && data[key].message.trim().length > 0, `Empty value for ${dir}.${key}`);
    }
  }
});

await test('11. Zero undefined CSS custom properties across sidepanel HTML, CSS, and JS', () => {
  const tokensCss = fs.readFileSync(path.resolve('sidepanel/css/tokens.css'), 'utf8');
  const defined = new Set([...tokensCss.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map(m => m[1]));
  const files = [
    'sidepanel/index.html',
    'sidepanel/sidepanel.js',
    ...fs.readdirSync(path.resolve('sidepanel/css')).map(f => path.join('sidepanel/css', f))
  ];
  const missing = [];
  for (const rel of files) {
    const txt = fs.readFileSync(path.resolve(rel), 'utf8');
    for (const m of txt.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
      if (!defined.has(m[1])) missing.push(`${rel}: ${m[1]}`);
    }
  }
  assert.deepStrictEqual(missing, [], `Undefined CSS variables found: ${missing.join(', ')}`);
});

console.log(`\n=============================================`);
console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
if (failed > 0) process.exit(1);
