/**
 * exporter-structured.js
 * Generates Markdown (.md) and JSON (.json) exports from ChatFlow conversations.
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
import { isValidConversationDate, cleanReactionsList } from '../content/selectors.js';
import { getExtensionVersion } from '../src/version.js';

function sanitizeFilenamePart(value, fallback) {
  return (value || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
}

function triggerFileDownload(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return filename;
}

function escapeMdInline(text) {
  return String(text || '').replace(/\r?\n/g, '  \n');
}

export function buildMarkdownContent(messages, stats = {}, options = DEFAULT_EXPORT_OPTIONS) {
  if (!stats || typeof stats !== 'object') stats = {};
  const opts = normalizeExportOptions(options, {
    chatName: (options && options.chatName) || stats.chatName || '',
    platform: (options && options.platform) || stats.platform || 'WhatsApp'
  });
  const {
    includeSummary,
    includeTimestamps,
    groupBySender,
    showReactions,
    showMediaLabels,
    hideQuotedReplies,
    dateFormat,
    timeFormat,
    chatName,
    platform
  } = opts;

  const prepared = prepareMessagesForExport(messages, opts);
  const { days, participants } = groupMessagesForExport(prepared, { groupBySender });
  const isGroupChat = participants.length > 2 || stats?.chatType === 'group';
  const resolvedMyName = resolveMyExportName({
    myNameSetting: opts.myName || '',
    detectedName: opts.detectedMyName || '',
    contactName: chatName
  });
  const extVersion = getExtensionVersion();
  const titleName = chatName || stats.chatName || 'Conversation';

  const lines = [];
  lines.push(`# ${titleName}`);
  lines.push('');

  if (includeSummary) {
    lines.push(`- **Platform:** ${platform}`);
    lines.push(`- **Exported with:** ChatFlow v${extVersion}`);
    lines.push(`- **Exported on:** ${formatExportDate(new Date(), dateFormat)}`);
    lines.push(`- **Total messages:** ${prepared.length.toLocaleString()}`);

    const validDates = prepared
      .map(m => (m.timestamp ? new Date(m.timestamp) : null))
      .filter(d => isValidConversationDate(d))
      .sort((a, b) => a - b);

    if (validDates.length > 0) {
      const startStr = formatExportDate(validDates[0], dateFormat);
      const endStr = formatExportDate(validDates[validDates.length - 1], dateFormat);
      const daysSpan = Math.max(1, Math.round((validDates[validDates.length - 1] - validDates[0]) / (1000 * 60 * 60 * 24)) + 1);
      lines.push(`- **Date range:** ${startStr} – ${endStr} (${daysSpan} days)`);
    }

    if (stats.isPartial) {
      const oldest = stats.oldestTimestamp || validDates[0];
      lines.push('');
      lines.push(`> **Notice:** Partial export — starts from ${formatExportDate(oldest, dateFormat)}`);
    }
    if (stats.integrity?.hasWarning && stats.integrity?.warningMessage) {
      lines.push('');
      lines.push(`> **Notice:** ${stats.integrity.warningMessage}`);
    }

    lines.push('');
    lines.push(`## Participants (${participants.length})`);
    lines.push('');
    for (const p of participants) {
      lines.push(`- **${p.name}**: ${p.count.toLocaleString()} messages (${p.sharePct}%)`);
    }
    if (includeTimestamps && prepared.some(m => m.timestampApproximate)) {
      lines.push('');
      lines.push('> *~ Approximate time (Messenger shows exact times only at some points in the chat).*');
    }
    lines.push('');
  } else {
    lines.push(`*${platform} · Exported with ChatFlow v${extVersion}*`);
    lines.push('');
  }

  for (const day of days) {
    lines.push(`## ${day.dayLabel}`);
    lines.push('');

    for (const block of day.blocks) {
      if (block.isSystem) {
        const sysText = block.items[0]?.msg?.text || '';
        lines.push(`*System: ${escapeMdInline(sysText)}*`);
        lines.push('');
        continue;
      }

      const firstItem = block.items[0];
      const firstTime = includeTimestamps
        ? formatExportTime(firstItem.msg.timestamp, timeFormat, firstItem.msg.timestampApproximate, platform)
        : '';

      if (groupBySender) {
        lines.push(firstTime ? `**${block.sender}** *(${firstTime})*` : `**${block.sender}**`);
      }

      for (let i = 0; i < block.items.length; i++) {
        const { msg, showTime } = block.items[i];
        const isUnrecognized = msg.type === 'unrecognized';
        const isLike = msg.type === 'like';
        const isMedia = !isUnrecognized && !isLike && msg.type && msg.type !== 'text' && msg.type !== 'deleted';
        if (isMedia && !showMediaLabels) continue;

        if (!hideQuotedReplies && msg.replyTo && typeof msg.replyTo === 'object') {
          const parts = formatReplyQuoteParts(msg.replyTo, msg, {
            myName: resolvedMyName,
            chatName,
            isGroup: isGroupChat
          });
          if (parts && (parts.headerText || parts.bodyText)) {
            const quoteText = [parts.headerText, parts.bodyText].filter(Boolean).join(': ');
            lines.push(`> ${escapeMdInline(quoteText)}`);
          }
        }

        let body = msg.type === 'deleted'
          ? '*This message was deleted*'
          : (isLike ? '👍' : (isUnrecognized || isMedia ? formatMediaChip(msg) : escapeMdInline(msg.text || '')));
        if (msg.isEdited) body += ' *(edited)*';

        const rxList = cleanReactionsList(Array.isArray(msg.reactions) ? msg.reactions : [], { myName: resolvedMyName });
        const rxStr = (showReactions && rxList.length > 0)
          ? ` _[Reactions: ${rxList.join(' ')}]_`
          : '';

        const tStr = (includeTimestamps && (!groupBySender || (i > 0 && showTime)))
          ? `\`[${formatExportTime(msg.timestamp, timeFormat, msg.timestampApproximate, platform)}]\` `
          : '';

        if (groupBySender) {
          lines.push(`${tStr}${body}${rxStr}`);
        } else {
          lines.push(`${tStr}**${block.sender}:** ${body}${rxStr}`);
        }
        lines.push('');
      }
    }
  }

  lines.push('---');
  lines.push('');
  lines.push(`*Exported with ChatFlow v${extVersion}. Nothing leaves your device.*`);
  return lines.join('\n');
}

export function downloadMarkdown(content, chatName, platform = 'Chat') {
  const safePlatform = sanitizeFilenamePart(platform, 'Chat');
  const safeName = sanitizeFilenamePart(chatName, 'Conversation');
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `${safePlatform} Chat - ${safeName} - ${dateStr}.md`;
  return triggerFileDownload(content, filename, 'text/markdown;charset=utf-8');
}

export function buildJsonContent(messages, stats = {}, options = DEFAULT_EXPORT_OPTIONS) {
  if (!stats || typeof stats !== 'object') stats = {};
  const opts = normalizeExportOptions(options, {
    chatName: (options && options.chatName) || stats.chatName || '',
    platform: (options && options.platform) || stats.platform || 'WhatsApp'
  });
  const prepared = prepareMessagesForExport(messages, opts);
  const { participants } = groupMessagesForExport(prepared, { groupBySender: false });
  const resolvedMyName = resolveMyExportName({
    myNameSetting: opts.myName || '',
    detectedName: opts.detectedMyName || '',
    contactName: opts.chatName
  });
  const extVersion = getExtensionVersion();

  const cleanMessages = prepared
    .filter(m => {
      const isUnrecognized = m.type === 'unrecognized';
      const isLike = m.type === 'like';
      const isMedia = !isUnrecognized && !isLike && m.type && m.type !== 'text' && m.type !== 'deleted';
      if (isMedia && !opts.showMediaLabels) return false;
      return true;
    })
    .map(m => {
      const ts = m.timestamp ? (m.timestamp instanceof Date ? m.timestamp : new Date(m.timestamp)) : null;
      const isoTs = ts && !isNaN(ts.getTime()) ? ts.toISOString() : null;
      const reactions = opts.showReactions
        ? cleanReactionsList(Array.isArray(m.reactions) ? m.reactions : [], { myName: resolvedMyName })
        : [];
      const replyTo = (!opts.hideQuotedReplies && m.replyTo && typeof m.replyTo === 'object')
        ? {
          ...(m.replyTo.sender ? { sender: m.replyTo.sender } : {}),
          ...(m.replyTo.text ? { text: m.replyTo.text } : {})
        }
        : null;

      return {
        id: m.id ?? null,
        sender: m.sender || '',
        isMe: Boolean(m.isMe),
        type: m.type || 'text',
        text: m.type === 'deleted' ? 'This message was deleted' : (m.text || ''),
        timestamp: opts.includeTimestamps ? isoTs : null,
        timestampApproximate: Boolean(opts.includeTimestamps && m.timestampApproximate),
        isEdited: Boolean(m.isEdited),
        reactions,
        replyTo
      };
    });

  const payload = {
    exporter: 'ChatFlow',
    version: extVersion,
    exportedAt: new Date().toISOString(),
    platform: opts.platform,
    chatName: opts.chatName || stats.chatName || 'Conversation',
    chatType: opts.chatType || stats.chatType || 'one-to-one',
    isPartial: Boolean(stats.isPartial || opts.isPartial),
    messageCount: cleanMessages.length,
    participants: participants.map(p => ({
      name: p.name,
      isMe: Boolean(p.isMe),
      count: p.count,
      sharePct: p.sharePct
    })),
    messages: cleanMessages
  };

  return JSON.stringify(payload, null, 2);
}

export function downloadJson(content, chatName, platform = 'Chat') {
  const safePlatform = sanitizeFilenamePart(platform, 'Chat');
  const safeName = sanitizeFilenamePart(chatName, 'Conversation');
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `${safePlatform} Chat - ${safeName} - ${dateStr}.json`;
  return triggerFileDownload(content, filename, 'application/json;charset=utf-8');
}
