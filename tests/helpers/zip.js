import assert from 'node:assert/strict';
import zlib from 'node:zlib';

/**
 * Pure-Node ZIP reader supporting stored (method 0) and deflate (method 8) entries.
 * Reads compressed sizes from the Central Directory so it handles archives created
 * with streaming data descriptors (such as .docx files from JSZip/docx).
 *
 * @param {Buffer|Uint8Array} input
 * @returns {Map<string, Buffer>}
 */
export function readZipEntriesFromBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65558);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP End of Central Directory not found');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.strictEqual(buf.readUInt32LE(pos), 0x02014b50, 'Invalid Central Directory signature');
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const fileName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/')) continue;
    assert.strictEqual(buf.readUInt32LE(localOffset), 0x04034b50, `Invalid local header for ${fileName}`);
    const lhNameLen = buf.readUInt16LE(localOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? raw : zlib.inflateRawSync(raw);
    entries.set(fileName, Buffer.from(data));
  }
  return entries;
}

/**
 * Extract an XML entry (default: word/document.xml) from an in-memory .docx buffer.
 *
 * @param {Buffer|Uint8Array} input
 * @param {string} [entryPath='word/document.xml']
 * @returns {string}
 */
export function readDocxXml(input, entryPath = 'word/document.xml') {
  const entries = readZipEntriesFromBuffer(input);
  const entry = entries.get(entryPath);
  assert.ok(entry, `Missing "${entryPath}" in .docx archive`);
  return entry.toString('utf8');
}
