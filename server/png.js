const zlib = require('zlib');

const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 8 * 1000 * 1000;
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 }; // colour type -> channels (no palettes; browsers never export them)

// Check that a signature really decodes, and return it with only the chunks
// needed to draw it (or null). Checking the first bytes isn't enough: an
// image that fails while stamping would stop the document from ever
// completing, and a tiny file can inflate to gigabytes.
function cleanPng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(MAGIC)) return null;
  const kept = [MAGIC];
  const idat = [];
  let header = null;
  let ended = false;
  for (let pos = 8; pos + 12 <= buf.length && !ended;) {
    const length = buf.readUInt32BE(pos);
    const end = pos + 12 + length;
    if (end > buf.length) return null;
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (!header && type !== 'IHDR') return null;
    if (type === 'IHDR') {
      if (header || length !== 13) return null;
      header = data;
    }
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') ended = true;
    if (type === 'IHDR' || type === 'IDAT' || type === 'IEND') kept.push(buf.subarray(pos, end));
    pos = end;
  }
  if (!header || !ended || !idat.length) return null;

  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const channels = CHANNELS[header[9]];
  // 8 bits per channel, standard compression and filtering, not interlaced:
  // what a browser canvas produces.
  if (!width || !height || width * height > MAX_PIXELS) return null;
  if (header[8] !== 8 || !channels || header[10] || header[11] || header[12]) return null;
  const rowBytes = 1 + width * channels;
  const expected = rowBytes * height;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected }); } catch { return null; }
  if (raw.length !== expected) return null;
  for (let i = 0; i < expected; i += rowBytes) if (raw[i] > 4) return null;
  return Buffer.concat(kept);
}

module.exports = { cleanPng };
