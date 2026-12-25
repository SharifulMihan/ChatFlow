/**
 * exporter-pdf.js
 * Generates a print-ready HTML document matching the ChatFlow .docx layout
 * and triggers browser Save-as-PDF (100% local, full Unicode/RTL/Emoji support).
 */

import {
  DEFAULT_EXPORT_OPTIONS,
  normalizeExportOptions,
  prepareMessagesForExport,
  groupMessagesForExport,
  formatExportDate,
  formatExportTime,
  formatMediaChip,
  formatReplyQuoteParts,
  resolveMyExportName
} from './transcript.js';
import { isValidConversationDate, isRtlText, cleanReactionsList } from '../content/selectors.js';
import { getExtensionVersion } from '../src/version.js';

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function linkify(str) {
  return esc(str).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>').replace(/\n/g, '<br>');
}

export function buildPdfHtml(messages, stats = {}, options = DEFAULT_EXPORT_OPTIONS) {
  if (!stats || typeof stats !== 'object') stats = {};
  const opts = normalizeExportOptions(options, {
    chatName: (options && options.chatName) || stats.chatName || 'Conversation',
    platform: (options && options.platform) || stats.platform || 'WhatsApp'
  });
  const {
    layout,
    dateFormat,
    timeFormat,
    includeSummary,
    includeTimestamps,
    groupBySender,
    showReactions,
    showMediaLabels,
    hideQuotedReplies,
    pageSize,
    fontSize,
    colorMode,
    chatName,
    platform
  } = opts;

  const prepared = prepareMessagesForExport(messages, opts);
  const { days, participants } = groupMessagesForExport(prepared, { groupBySender, colorMode });
  const colorBySender = new Map(participants.map(p => [p.name, p.colorHex]));
  const isGroupChat = participants.length > 2 || stats?.chatType === 'group';
  const resolvedMyName = resolveMyExportName({
    myNameSetting: opts.myName || '',
    detectedName: opts.detectedMyName || '',
    contactName: chatName
  });
  const extVersion = getExtensionVersion();

  const safePageSize = pageSize === 'Letter' ? 'Letter' : 'A4';
  const isBW = colorMode === 'bw';
  const isMessenger = (platform || '').toLowerCase().includes('messenger');
  const brandHex = isBW ? '#111827' : (isMessenger ? '#2563EB' : '#1B7A50');
  const myBubbleBg = isBW ? '#E5E7EB' : (isMessenger ? '#EFF6FF' : '#E8F5EE');
  const baseFontPx = fontSize === 'S' ? '12.5px' : (fontSize === 'L' ? '15px' : '13.5px');

  const validDates = prepared
    .map(m => (m.timestamp ? new Date(m.timestamp) : null))
    .filter(d => isValidConversationDate(d))
    .sort((a, b) => a - b);

  const startDateObj = validDates[0] || null;
  const endDateObj = validDates[validDates.length - 1] || null;
  const durationDays = (startDateObj && endDateObj)
    ? Math.max(1, Math.round((endDateObj - startDateObj) / (1000 * 60 * 60 * 24)) + 1)
    : 0;

  let summaryHtml = '';
  if (includeSummary) {
    const dateRangeText = (startDateObj && endDateObj)
      ? `${formatExportDate(startDateObj, 'medium')} – ${formatExportDate(endDateObj, 'medium')}`
      : 'N/A';

    const participantRows = participants.map(p => `
      <tr>
        <td style="font-weight:600;color:#${p.colorHex}">${esc(p.name)}</td>
        <td>${p.count.toLocaleString()}</td>
        <td>
          <span class="bar-wrap"><span class="bar-fill" style="width:${Math.max(4, p.sharePct)}%;background:#${p.colorHex}"></span></span>
          ${p.sharePct}%
        </td>
        <td class="muted">${p.firstTimestamp ? esc(formatExportDate(p.firstTimestamp, dateFormat)) : '-'}</td>
        <td class="muted">${p.lastTimestamp ? esc(formatExportDate(p.lastTimestamp, dateFormat)) : '-'}</td>
      </tr>
    `).join('');

    const unrecognizedCount = Math.max(
      prepared.filter(m => m.type === 'unrecognized').length,
      stats.integrity?.audit?.unrecognizedCount || 0
    );

    summaryHtml = `
      <section class="cover-page">
        <div class="brand-line"><span style="color:${brandHex};font-weight:700;">💬 ChatFlow v${esc(extVersion)}</span> <span class="muted">· Chat export</span></div>
        <h1 class="chat-title">${esc(chatName)}</h1>
        <div class="platform-pill" style="color:${brandHex}">${esc(platform.toUpperCase())}</div>

        <table class="info-table">
          <tr><th>Platform</th><td>${esc(platform)}</td></tr>
          <tr><th>Exported on</th><td>${esc(formatExportDate(new Date(), 'medium'))}</td></tr>
          <tr><th>Date range</th><td>${esc(dateRangeText)}</td></tr>
          <tr><th>Total messages</th><td>${prepared.length.toLocaleString()}</td></tr>
          <tr><th>Duration</th><td>${durationDays ? `${durationDays.toLocaleString()} day${durationDays === 1 ? '' : 's'}` : 'N/A'}</td></tr>
          <tr><th>Participants</th><td>${participants.length}</td></tr>
          ${unrecognizedCount > 0 ? `<tr><th>Unrecognized rows</th><td>${unrecognizedCount.toLocaleString()}</td></tr>` : ''}
        </table>

        ${participants.length ? `
          <h2 class="section-sub">Participants</h2>
          <table class="part-table">
            <thead><tr><th>Name</th><th>Messages</th><th>Share (%)</th><th>First message</th><th>Last message</th></tr></thead>
            <tbody>${participantRows}</tbody>
          </table>
        ` : ''}

        ${stats.isPartial ? `<p class="notice">Partial export: starts from ${esc(formatExportDate(stats.oldestTimestamp || startDateObj, dateFormat))}</p>` : ''}
        ${stats.integrity?.hasWarning && stats.integrity?.warningMessage ? `<p class="notice">${esc(stats.integrity.warningMessage)}</p>` : ''}
        ${(includeTimestamps && prepared.some(m => m.timestampApproximate)) ? '<p class="muted italic" style="margin-top:8px;color:#6B7280;font-style:italic;font-size:11px;">~ Approximate time (Messenger shows exact times only at some points in the chat).</p>' : ''}

        <p class="cover-footer">Exported with ChatFlow v${esc(extVersion)}. Nothing leaves your device.</p>
      </section>
    `;
  }

  let bodyHtml = '';
  for (const day of days) {
    bodyHtml += `<div class="date-divider"><span>${esc(day.dayLabel)}</span></div>`;

    for (const block of day.blocks) {
      if (block.isSystem) {
        const sysText = block.items[0]?.msg?.text || '';
        const rtlAttr = isRtlText(sysText) ? ' dir="rtl"' : '';
        bodyHtml += `<div class="sys-msg"${rtlAttr}>${esc(sysText)}</div>`;
        continue;
      }

      if (layout === 'plain') {
        block.items.forEach((item) => {
          const { msg } = item;
          const isUnrecognized = msg.type === 'unrecognized';
          const isLike = msg.type === 'like';
          const isMedia = !isUnrecognized && !isLike && msg.type && msg.type !== 'text' && msg.type !== 'deleted';
          if (isMedia && !showMediaLabels) return;

          const text = msg.type === 'deleted'
            ? 'This message was deleted'
            : (isLike ? (msg.text || '👍') : (isUnrecognized || isMedia ? formatMediaChip(msg) : (msg.text || '')));
          const rtlAttr = isRtlText(text) ? ' dir="rtl"' : '';
          const tStr = (includeTimestamps && msg.timestamp)
            ? `[${esc(formatExportTime(msg.timestamp, timeFormat, msg.timestampApproximate, platform))}] `
            : '';

          let quotePlain = '';
          if (!hideQuotedReplies && msg.replyTo && typeof msg.replyTo === 'object') {
            const parts = formatReplyQuoteParts(msg.replyTo, msg, {
              myName: resolvedMyName,
              chatName,
              isGroup: isGroupChat,
              colorMode,
              colorBySender
            });
            if (parts && (parts.headerText || parts.bodyText)) {
              const qSummary = `${parts.headerText}${parts.bodyText ? `: "${parts.bodyText}"` : ''}`;
              quotePlain = `<div class="plain-quote">${esc(qSummary)}</div>`;
            }
          }

          const likeSuffix = (isLike && showMediaLabels) ? ' Like' : '';
          const editedSuffix = msg.isEdited ? ' (edited)' : '';
          const rxList = cleanReactionsList(Array.isArray(msg.reactions) ? msg.reactions : [], { myName: resolvedMyName });
          const rxSuffix = (showReactions && rxList.length > 0) ? ` <span class="muted">[Reactions: ${esc(rxList.join(' '))}]</span>` : '';

          bodyHtml += `<div class="plain-line"${rtlAttr}>${tStr}<strong>${esc(block.sender)}:</strong> ${linkify(text)}${esc(likeSuffix)}${esc(editedSuffix)}${rxSuffix}${quotePlain}</div>`;
        });
        continue;
      }

      const firstTime = includeTimestamps && block.firstTimestamp
        ? formatExportTime(block.firstTimestamp, timeFormat, block.items[0]?.msg?.timestampApproximate, platform)
        : '';

      let itemsHtml = '';
      block.items.forEach((item, idx) => {
        const { msg, showTime } = item;
        const isUnrecognized = msg.type === 'unrecognized';
        const isLike = msg.type === 'like';
        const isMedia = !isUnrecognized && !isLike && msg.type && msg.type !== 'text' && msg.type !== 'deleted';
        if (isMedia && !showMediaLabels) return;

        const text = msg.type === 'deleted'
          ? 'This message was deleted'
          : (isLike ? (msg.text || '👍') : (isUnrecognized || isMedia ? formatMediaChip(msg) : (msg.text || '')));
        const rtlAttr = isRtlText(text) ? ' dir="rtl"' : '';

        if (!hideQuotedReplies && msg.replyTo && typeof msg.replyTo === 'object') {
          const parts = formatReplyQuoteParts(msg.replyTo, msg, {
            myName: resolvedMyName,
            chatName,
            isGroup: isGroupChat,
            colorMode,
            colorBySender
          });
          if (parts && (parts.headerText || parts.bodyText)) {
            const qHex = isBW ? '6B7280' : (parts.borderColorHex || '6B7280');
            const qRtl = isRtlText(parts.bodyText || parts.headerText) ? ' dir="rtl"' : '';
            itemsHtml += `<div class="quote-box" style="border-inline-start:3pt solid #${qHex}"${qRtl}>` +
              `<div class="quote-hdr">${esc(parts.headerText)}</div>` +
              (parts.bodyText ? `<div class="quote-body">${esc(parts.bodyText)}</div>` : '') +
              `</div>`;
          }
        }

        const timePrefix = (includeTimestamps && idx > 0 && showTime && msg.timestamp)
          ? `<span class="msg-time">${esc(formatExportTime(msg.timestamp, timeFormat, msg.timestampApproximate, platform))}</span> `
          : '';
        const likeLabelHtml = (isLike && showMediaLabels)
          ? ' <span class="muted italic" style="font-size:0.85em;color:#6B7280;">Like</span>'
          : '';
        const editedSpan = msg.isEdited ? ' <span class="muted">(edited)</span>' : '';
        const msgClass = (msg.type === 'deleted' || isUnrecognized || isMedia) ? 'msg-line muted italic' : 'msg-line';

        itemsHtml += `<div class="${msgClass}"${rtlAttr}>${timePrefix}${linkify(text)}${likeLabelHtml}${editedSpan}</div>`;

        const rxList = cleanReactionsList(Array.isArray(msg.reactions) ? msg.reactions : [], { myName: resolvedMyName });
        if (showReactions && rxList.length > 0) {
          itemsHtml += `<div class="reactions-line">Reactions: ${esc(rxList.join(' '))}</div>`;
        }
      });

      const bubbleClass = layout === 'bubbles'
        ? (block.isMe ? 'bubble-row me' : 'bubble-row other')
        : 'compact-block';
      const bubbleStyle = layout === 'bubbles'
        ? `style="background:${block.isMe ? myBubbleBg : '#F3F4F6'}"`
        : '';

      bodyHtml += `
        <div class="${bubbleClass}">
          <div class="bubble-card" ${bubbleStyle}>
            <div class="block-header">
              <span class="sender-name" style="color:#${block.colorHex}">${esc(block.sender)}</span>
              ${firstTime ? `<span class="msg-time">${esc(firstTime)}</span>` : ''}
            </div>
            ${itemsHtml}
          </div>
        </div>
      `;
    }
  }

  const printScriptTag = (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function')
    ? `<script src="${esc(chrome.runtime.getURL('sidepanel/print.js'))}"></script>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(platform)} Chat - ${esc(chatName)}</title>
<style>
  @page { size: ${safePageSize}; margin: 2cm; }
  * { box-sizing: border-box; }
  body {
    font-family: "Segoe UI", "Nirmala UI", "Noto Sans Arabic", "Noto Sans CJK SC", system-ui, sans-serif;
    font-size: ${baseFontPx};
    line-height: 1.45;
    color: #111827;
    margin: 0;
    padding: 0;
  }
  .print-toolbar {
    position: sticky;
    top: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 16px;
    background: #161824;
    color: #E8EAF2;
    border-bottom: 1px solid #34384F;
    font-size: 13px;
  }
  .print-toolbar-title { font-weight: 600; }
  .print-toolbar-actions { display: flex; gap: 8px; }
  .print-toolbar button {
    border: 1px solid #34384F;
    border-radius: 6px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    background: #262839;
    color: #E8EAF2;
  }
  .print-toolbar #cf-print-btn {
    background: ${brandHex};
    border-color: ${brandHex};
    color: #FFFFFF;
  }
  @media print {
    .no-print { display: none !important; }
  }
  .muted { color: #6B7280; }
  .italic { font-style: italic; }
  .cover-page { page-break-after: always; text-align: center; padding-top: 24px; }
  .brand-line { font-size: 14px; margin-bottom: 12px; }
  .chat-title { font-size: 28px; margin: 0 0 6px; }
  .platform-pill { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; margin-bottom: 24px; }
  .info-table, .part-table { width: 100%; border-collapse: collapse; text-align: left; margin: 12px 0 22px; font-size: 12.5px; }
  .info-table th, .info-table td, .part-table th, .part-table td {
    padding: 7px 10px;
    border-bottom: 1px solid #E5E7EB;
  }
  .info-table th { width: 35%; color: #6B7280; font-weight: 600; }
  .part-table th { background: #F9FAFB; color: #6B7280; font-size: 11.5px; }
  .section-sub { text-align: left; font-size: 14px; margin: 18px 0 6px; }
  .bar-wrap { display: inline-block; width: 46px; height: 6px; background: #E5E7EB; border-radius: 3px; vertical-align: middle; margin-right: 6px; overflow: hidden; }
  .bar-fill { display: block; height: 100%; }
  .notice { color: #B45309; font-style: italic; font-size: 12px; margin: 10px 0; }
  .cover-footer { color: #6B7280; font-style: italic; font-size: 11px; margin-top: 28px; }
  .date-divider { text-align: center; margin: 18px 0 10px; page-break-after: avoid; }
  .date-divider span { background: #F3F4F6; color: #4B5563; font-size: 11.5px; font-weight: 600; padding: 3px 12px; border-radius: 999px; }
  .bubble-row { display: flex; margin-bottom: 8px; page-break-inside: avoid; }
  .bubble-row.me { justify-content: flex-end; }
  .bubble-row.other { justify-content: flex-start; }
  .bubble-row .bubble-card { max-width: 72%; padding: 8px 12px; border-radius: 10px; }
  .compact-block { margin-bottom: 10px; page-break-inside: avoid; }
  .plain-line { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; line-height: 1.4; margin: 3px 0; word-wrap: break-word; }
  .plain-quote { color: #6B7280; padding-inline-start: 14px; font-style: italic; font-size: 0.92em; }
  .block-header { margin-bottom: 3px; }
  .sender-name { font-weight: 700; font-size: 12.5px; margin-inline-end: 6px; }
  .msg-time { color: #6B7280; font-size: 11px; }
  .msg-line { margin: 2px 0; word-wrap: break-word; }
  .quote-box { background: rgba(0, 0, 0, 0.06); border-radius: 4px; padding: 4pt 6pt; margin: 2pt 0 4pt; }
  .quote-hdr { font-size: 8.5pt; font-weight: 700; color: #6B7280; }
  .quote-body { font-size: 9pt; font-style: italic; color: #6B7280; margin-top: 1pt; }
  .reactions-line { color: #6B7280; font-size: 11px; margin-top: 2px; }
  .sys-msg { text-align: center; color: #6B7280; font-style: italic; font-size: 11.5px; margin: 10px 0; }
</style>
</head>
<body>
  <div class="print-toolbar no-print">
    <span class="print-toolbar-title">ChatFlow Print / PDF Preview</span>
    <div class="print-toolbar-actions">
      <button id="cf-print-btn" type="button">Print / Save as PDF</button>
      <button id="cf-close-btn" type="button">Close</button>
    </div>
  </div>
  ${summaryHtml}
  <main>${bodyHtml}</main>
  ${printScriptTag}
</body>
</html>`;
}

export function exportPdf(messages, stats = {}, options = DEFAULT_EXPORT_OPTIONS) {
  const safeStats = stats && typeof stats === 'object' ? stats : {};
  const opts = normalizeExportOptions(options);
  const html = buildPdfHtml(messages, safeStats, opts);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, '_blank');
  if (!win) {
    throw new Error('Popup blocked. Please allow popups to open PDF print preview.');
  }
  try {
    win.addEventListener('load', () => {
      try {
        if (win.__cfPrintInit) return;
        const doc = win.document;
        doc?.getElementById('cf-print-btn')?.addEventListener('click', () => win.print());
        doc?.getElementById('cf-close-btn')?.addEventListener('click', () => win.close());
        if (!win.__cfPrintAutoTriggered) {
          win.__cfPrintAutoTriggered = true;
          setTimeout(() => { try { win.print(); } catch (_) {} }, 250);
        }
      } catch (_) {}
    }, { once: true });
  } catch (_) {}
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

