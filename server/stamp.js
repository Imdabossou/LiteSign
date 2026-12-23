const { PDFDocument, rgb, degrees, StandardFonts } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { createTypesetter, wrap, fit, drawLine, startsRtl, LINE_HEIGHT } = require('./text');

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
  const helvetica = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const typeset = createTypesetter(pdfDoc);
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
      const words = await typeset(f.value, helvetica);
      const { size, lines } = fit(words, Math.max(1, boxWidth - 4), boxHeight);
      const step = size * LINE_HEIGHT;
      const top = boxY + (boxHeight + (lines.length - 1) * step - size) / 2 + size * 0.2;
      lines.forEach((l, i) => {
        drawLine(page, l, size, startsRtl(words), x => view.at(boxX + 2 + x, top - i * step), { color: rgb(0.05, 0.05, 0.05) });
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
  const line = async (value, { size = 11, bold = false, color = rgb(0, 0, 0), indent = 0, gap = 4 } = {}) => {
    const words = await typeset(value, bold ? helveticaBold : helvetica, bold);
    for (const l of wrap(words, size, width - indent)) {
      if (y - size < margin) newPage();
      y -= size;
      drawLine(page, l, size, startsRtl(words), x => ({ x: margin + indent + x, y }), { color });
      y -= gap;
    }
  };
  const grey = rgb(0.38, 0.38, 0.38);

  newPage();
  await line('Signature Certificate', { size: 18, bold: true, gap: 14 });
  await line(`Document: ${doc.title}`);
  await line(`Document ID: ${doc.id}`, { size: 9, color: grey });
  if (doc.original_sha256) await line(`Original file SHA-256: ${doc.original_sha256}`, { size: 9, color: grey });
  if (doc.sent_at) await line(`Sent for signing: ${fmtTime(doc.sent_at)}`, { size: 9, color: grey });
  await line(`Completed: ${fmtTime(completedAt)}`, { gap: 18 });

  for (const s of signers) {
    await line(`${s.name}${s.email ? ` <${s.email}>` : ''}`, { bold: true });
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
