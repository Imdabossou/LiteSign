const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb, degrees, StandardFonts } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

// Liberation Sans ships with PDF.js, has the same metrics as Helvetica, and
// covers extended Latin, Greek and Cyrillic.
const FONT_DIR = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');

// pdf-lib's standard fonts only cover WinAnsi (roughly Latin-1) and throw on
// anything else. Returns text => { text, font }: Helvetica when it can show
// the text, otherwise an embedded Unicode font. Characters neither has (CJK,
// emoji...) lose their accents where that helps, or become "?".
async function fontPicker(pdfDoc, standard, fallbackFile) {
  const helvetica = await pdfDoc.embedFont(standard);
  const basic = new Set(helvetica.getCharacterSet());
  let fallback = null;
  let wide = null;
  const covers = (set, text) => [...text].every(ch => set.has(ch.codePointAt(0)));

  return async value => {
    // Composed form, and no control or invisible formatting characters.
    const text = String(value == null ? '' : value).normalize('NFC').replace(/[\s\p{Cc}]+/gu, ' ').replace(/\p{Cf}/gu, '');
    if (covers(basic, text)) return { text, font: helvetica };
    if (!fallback) {
      fallback = await pdfDoc.embedFont(fs.readFileSync(path.join(FONT_DIR, fallbackFile)), { subset: true });
      wide = new Set(fallback.getCharacterSet());
    }
    let out = '';
    for (const ch of text) {
      if (covers(wide, ch)) { out += ch; continue; }
      const base = ch.normalize('NFKD').replace(/\p{M}/gu, '');
      out += base && covers(wide, base) ? base : '?';
    }
    return covers(basic, out) ? { text: out, font: helvetica } : { text: out, font: fallback };
  };
}

const LINE_HEIGHT = 1.15;

// Split text into lines that fit maxWidth at the given size.
function wrap(text, font, size, maxWidth) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) { line = candidate; continue; }
    if (line) lines.push(line);
    // A single word wider than the line: hard-break it.
    line = word;
    while (font.widthOfTextAtSize(line, size) > maxWidth && line.length > 1) {
      let cut = line.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

// The largest size (and line breaks) at which text fits inside a box. Words
// are only split once the text is already tiny.
function fitText(text, font, boxWidth, boxHeight) {
  const words = text.split(' ');
  for (let size = Math.min(12, boxHeight * 0.7); ; size -= size > 5 ? 0.5 : 0.25) {
    const smallest = size <= 1.5;
    const splits = words.some(w => font.widthOfTextAtSize(w, size) > boxWidth);
    if (splits && size > 5) continue;
    const lines = wrap(text, font, size, boxWidth);
    if (smallest || lines.length === 1 || lines.length * size * LINE_HEIGHT <= boxHeight) return { size, lines };
  }
}

// Field positions are fractions of the page as people see it: cropped to the
// CropBox and turned by the page's rotation. PDF drawing uses the unrotated
// page, so scans (often stored sideways) need converting. Returns the visible
// size and a function from visible coordinates (origin bottom-left) to page ones.
function visiblePage(page) {
  const m = page.getMediaBox();
  const c = page.getCropBox();
  let x0 = Math.max(m.x, c.x), x1 = Math.min(m.x + m.width, c.x + c.width);
  let y0 = Math.max(m.y, c.y), y1 = Math.min(m.y + m.height, c.y + c.height);
  if (x1 <= x0 || y1 <= y0) [x0, y0, x1, y1] = [m.x, m.y, m.x + m.width, m.y + m.height];
  let angle = ((page.getRotation().angle % 360) + 360) % 360;
  if (angle % 90) angle = 0; // invalid; viewers ignore it too
  const sideways = angle === 90 || angle === 270;
  const toPage = {
    0: (u, v) => ({ x: x0 + u, y: y0 + v }),
    90: (u, v) => ({ x: x1 - v, y: y0 + u }),
    180: (u, v) => ({ x: x1 - u, y: y1 - v }),
    270: (u, v) => ({ x: x0 + v, y: y1 - u })
  }[angle];
  return {
    width: sideways ? y1 - y0 : x1 - x0,
    height: sideways ? x1 - x0 : y1 - y0,
    at: (u, v) => ({ ...toPage(u, v), rotate: degrees(angle) })
  };
}

function fmtTime(iso) {
  if (!iso) return '-';
  return iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC');
}

// Stamp every field value into the original PDF and append a signature
// certificate. Returns the finished PDF bytes.
async function buildSignedPdf({ srcBytes, doc, signers, fields, completedAt }) {
  const pdfDoc = await PDFDocument.load(srcBytes);
  pdfDoc.registerFontkit(fontkit);
  const regular = await fontPicker(pdfDoc, StandardFonts.Helvetica, 'LiberationSans-Regular.ttf');
  const bold = await fontPicker(pdfDoc, StandardFonts.HelveticaBold, 'LiberationSans-Bold.ttf');
  const pages = pdfDoc.getPages();
  const images = new Map(); // the same signature is often used in several fields

  for (const f of fields) {
    const page = pages[f.page];
    if (!page || f.value == null) continue;
    const view = visiblePage(page);
    const boxX = f.x * view.width;
    const boxWidth = f.width * view.width;
    const boxHeight = f.height * view.height;
    const boxY = view.height - f.y * view.height - boxHeight; // stored top-down

    if (f.type === 'signature' || f.type === 'initials') {
      if (!images.has(f.value)) {
        images.set(f.value, await pdfDoc.embedPng(Buffer.from(String(f.value).split(',')[1] || '', 'base64')));
      }
      const png = images.get(f.value);
      const scale = Math.min(boxWidth / png.width, boxHeight / png.height);
      const drawW = png.width * scale;
      const drawH = png.height * scale;
      page.drawImage(png, {
        ...view.at(boxX + (boxWidth - drawW) / 2, boxY + (boxHeight - drawH) / 2),
        width: drawW,
        height: drawH
      });
    } else {
      const { text, font } = await regular(f.value);
      const { size, lines } = fitText(text, font, Math.max(1, boxWidth - 4), boxHeight);
      const step = size * LINE_HEIGHT;
      const top = boxY + (boxHeight + (lines.length - 1) * step - size) / 2 + size * 0.2;
      lines.forEach((l, i) => {
        page.drawText(l, { ...view.at(boxX + 2, top - i * step), size, font, color: rgb(0.05, 0.05, 0.05) });
      });
    }
  }

  // Signature certificate, flowing onto extra pages if there are many signers.
  const margin = 50;
  let page, y, width;
  const newPage = () => {
    page = pdfDoc.addPage();
    width = page.getWidth() - margin * 2;
    y = page.getHeight() - margin;
  };
  const line = async (value, { size = 11, pick = regular, color = rgb(0, 0, 0), indent = 0, gap = 4 } = {}) => {
    const { text, font } = await pick(value);
    for (const l of wrap(text, font, size, width - indent)) {
      if (y - size < margin) newPage();
      y -= size;
      page.drawText(l, { x: margin + indent, y, size, font, color });
      y -= gap;
    }
  };
  const grey = rgb(0.38, 0.38, 0.38);

  newPage();
  await line('Signature Certificate', { size: 18, pick: bold, gap: 14 });
  await line(`Document: ${doc.title}`);
  await line(`Document ID: ${doc.id}`, { size: 9, color: grey });
  if (doc.original_sha256) await line(`Original file SHA-256: ${doc.original_sha256}`, { size: 9, color: grey });
  if (doc.sent_at) await line(`Sent for signing: ${fmtTime(doc.sent_at)}`, { size: 9, color: grey });
  await line(`Completed: ${fmtTime(completedAt)}`, { gap: 18 });

  for (const s of signers) {
    await line(`${s.name}${s.email ? ` <${s.email}>` : ''}`, { pick: bold });
    if (s.viewed_at) await line(`First viewed: ${fmtTime(s.viewed_at)}`, { size: 9, color: grey, indent: 10 });
    await line(`Signed: ${fmtTime(s.signed_at)}`, { size: 9, color: grey, indent: 10 });
    await line(`IP address: ${s.signed_ip || '-'}`, { size: 9, color: grey, indent: 10, gap: 14 });
  }

  y -= 6;
  await line('Each signer was sent a unique signing link and agreed to sign electronically before signing. ' +
    'The SHA-256 hash of this finished file is recorded in the sender\'s audit log.', { size: 8, color: grey });

  return pdfDoc.save();
}

module.exports = { buildSignedPdf };
