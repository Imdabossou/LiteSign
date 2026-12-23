// Tests for what goes into the signed PDF: signature images, positions, text.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { PDFDocument, PDFName, degrees } = require('pdf-lib');
const { cleanPng } = require('../server/png');
const { buildSignedPdf } = require('../server/stamp');
const fontkit = require('@pdf-lib/fontkit');
const { BUILT_IN, chooseFonts, fontFile } = require('../server/fonts');
const { fontGaps } = require('../server/text');

// 1x1 transparent PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function png(width, height, raw) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head), chunk('tEXt', Buffer.from('a\0b')), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('signature images are fully checked', () => {
  const good = png(3, 2, Buffer.alloc(2 * (1 + 3 * 4)));
  const cleaned = cleanPng(good);
  assert.ok(cleaned && !cleaned.includes('tEXt'), 'extra chunks dropped');
  assert.ok(cleanPng(Buffer.from(PNG.split(',')[1], 'base64')));
  assert.equal(cleanPng(png(3, 2, Buffer.alloc(5))), null, 'too little data');
  assert.equal(cleanPng(png(1, 1, Buffer.alloc(50 * 1024 * 1024))), null, 'inflates to more than its size');
  assert.equal(cleanPng(png(60000, 60000, Buffer.alloc(5))), null, 'too many pixels');
  assert.equal(cleanPng(good.subarray(0, good.length - 12)), null, 'truncated');
});

// Read the stamped text back with PDF.js, in the same page coordinates the
// editor uses (fractions from the top left of the page as displayed).
test('fields land where they were placed, on any page', async () => {
  const src = await PDFDocument.create();
  for (const angle of [0, 90, 180, 270]) src.addPage([600, 800]).setRotation(degrees(angle));
  src.addPage([600, 800]).setCropBox(100, 150, 400, 600);
  const long = 'several words that go on '.repeat(20).trim();
  const box = { type: 'text', x: 0.1, y: 0.2, width: 0.3, height: 0.05 };
  const fields = [0, 1, 2, 3, 4].flatMap(page => [
    { ...box, page, value: 'Łódź Αθήνα' },
    { ...box, page, y: 0.6, value: long }
  ]);
  const bytes = await buildSignedPdf({
    srcBytes: await src.save(), fields, completedAt: '2026-01-01T00:00:00.000Z',
    doc: { id: 'x', title: 'Geometry' }, signers: [{ name: 'Łukasz', signed_at: '2026-01-01T00:00:00.000Z' }]
  });

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  for (let n = 1; n <= 5; n++) {
    const page = await pdf.getPage(n);
    const view = page.getViewport({ scale: 1 });
    const items = (await page.getTextContent()).items.filter(i => i.str.trim());
    assert.equal(items[0].str, 'Łódź Αθήνα');
    assert.equal(items.map(i => i.str).slice(1).join(' ').replace(/\s+/g, ' '), long, 'nothing cut off');
    for (const [i, item] of items.entries()) {
      const top = i === 0 ? 0.2 : 0.6;
      const [x, y] = view.convertToViewportPoint(item.transform[4], item.transform[5]);
      const where = `page ${n}, line ${i}: ${x / view.width}, ${y / view.height}`;
      assert.ok(x / view.width >= 0.1 && x / view.width < 0.12, where);
      assert.ok(y / view.height > top && y / view.height < top + 0.05, where);
      const [endX, endY] = view.convertToViewportPoint(
        item.transform[4] + item.width * item.transform[0] / item.height,
        item.transform[5] + item.width * item.transform[1] / item.height);
      assert.ok(Math.abs(endY - y) < 0.01 && endX > x && endX / view.width <= 0.4, `reads left to right inside the box, ${where}`);
    }
  }
  const cert = (await (await pdf.getPage(6)).getTextContent()).items.map(i => i.str);
  assert.ok(cert.includes('Łukasz'));
  await pdf.loadingTask.destroy();
});

test('text in many languages is stamped, with nothing lost', async () => {
  const src = await PDFDocument.create();
  src.addPage([600, 800]);
  const values = ['Nguyễn Văn Ạnh', '王小明、山田太郎 김철수', 'Θανάσης Иван', 'สมชาย ใจดี', 'שלום', 'Team 🎉 ok',
    'ՀԱՅԿ', 'გიორგი', 'አበበ', 'ລາວ'];
  const complex = ['রবীন্দ্রনাথ ঠাকুর', 'தமிழ்ச்செல்வி', 'శ్రీనివాస్', 'ಕೃಷ್ಣ', 'കൃഷ്ണൻ', 'કૃષ્ણ', 'ਗੁਰਪ੍ਰੀਤ', 'ଶ୍ରୀ', 'ශ්‍රී ලංකා', 'សុខា', 'မြန်မာ'];
  const awkward = [...complex, 'محمد عبد الله ACME أحمد', 'अमित शर्मा क्षत्रिय', '\ud800 ᚠ', '👨‍👩‍👧', '\u0301', 'क्'.repeat(200), 'ลำ้'.repeat(80)];
  const bytes = await buildSignedPdf({
    srcBytes: await src.save(), completedAt: '2026-01-01T00:00:00.000Z',
    fields: [...values, ...awkward].map((value, i) => ({ type: 'text', page: 0, x: 0.1, y: 0.02 + i * 0.03, width: 0.6, height: 0.028, value })),
    doc: { id: 'x', title: '契約書 – العقد' }, signers: [...values, ...awkward].map(name => ({ name }))
  });
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const text = (await (await pdf.getPage(1)).getTextContent()).items.map(i => i.str).join('').replace(/\s/g, '');
  for (const v of values) assert.ok(text.includes(v.replace(/\s/g, '')), v);
  const cert = (await (await pdf.getPage(2)).getTextContent()).items.map(i => i.str).join('');
  assert.equal(text.split('?').length - 1, 1, 'only the character no font has');
  assert.ok(text.includes('ᚠ'), 'drawn in the default font');
  assert.ok(cert.includes('契約書'), 'no gaps inside words');
  await pdf.loadingTask.destroy();
});

// fontkit loses glyphs from fonts whose glyph data isn't padded to even
// lengths: the text is in the PDF but nothing shows.
test('every bundled font can be embedded', () => {
  const { regular, bold, basic } = chooseFonts();
  for (const file of new Set([...regular, ...bold, ...basic])) {
    const { offsets } = fontkit.create(fontFile(file).bytes).loca;
    assert.ok(offsets.length > 1 && offsets.every(o => o % 2 === 0), file);
  }
});

test('text without a proper font is reported', () => {
  assert.deepEqual(fontGaps('Łukasz 王小明 שלום สมชาย 🎉 👨‍👩‍👧'), { basic: [], missing: [] });
  assert.deepEqual(fontGaps('Dan བཀྲ་ཤིས་, ᚠ བཀྲ་ཤིས་ 𒀀𒀁'), { basic: ['བཀྲ་ཤིས་', 'ᚠ'], missing: ['𒀀𒀁'] });
});

test('fonts are used in the order chosen', async () => {
  const thai = BUILT_IN.find(f => f.name.includes('Thai'));
  const [file] = thai.files;
  const off = new Set([thai.id]);
  const namesIn = async fonts => {
    const src = await PDFDocument.create();
    src.addPage([600, 800]);
    const bytes = await buildSignedPdf({
      srcBytes: await src.save(), completedAt: '2026-01-01T00:00:00.000Z', signers: [], doc: { id: 'x', title: 't' }, fonts,
      fields: [{ type: 'text', page: 0, x: 0.1, y: 0.1, width: 0.8, height: 0.05, value: '12 สมชาย' }]
    });
    const names = (await PDFDocument.load(bytes)).context.enumerateIndirectObjects()
      .map(([, o]) => o.dict || o).filter(o => o.get && String(o.get(PDFName.of('Type'))) === '/Font').map(o => String(o.get(PDFName.of('BaseFont'))));
    return ['Thai', 'Unifont'].filter(n => names.some(x => x.includes(n)));
  };
  assert.deepEqual(await namesIn(chooseFonts()), ['Thai']);
  assert.deepEqual(await namesIn(chooseFonts({ off })), ['Unifont']);
  assert.deepEqual(await namesIn(chooseFonts({ off, gaps: [file] })), ['Thai']);
  assert.deepEqual(await namesIn(chooseFonts({ off, preferred: [file] })), ['Thai']);
  assert.deepEqual(fontGaps('สม', chooseFonts({ off: new Set([thai.id, 'Unifont']) })), { basic: [], missing: ['สม'] });
});

test('numbers and word order survive in right-to-left text', async () => {
  const src = await PDFDocument.create();
  src.addPage([600, 800]);
  const values = ['שקד12', 'רחוב ٠١٢٣', 'Address: הרצל 34 חיפה', 'חיפה, Israel (שלום).', 'Dan: חיפה, Israel'];
  const bytes = await buildSignedPdf({
    srcBytes: await src.save(), completedAt: '2026-01-01T00:00:00.000Z', signers: [], doc: { id: 'x', title: 't' },
    fields: values.map((value, i) => ({ type: 'text', page: 0, x: 0.1, y: 0.1 + i * 0.15, width: 0.8, height: 0.05, value }))
  });
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  // The glyphs exactly as painted, from left to right on each line.
  const page = await pdf.getPage(1);
  const ops = await page.getOperatorList();
  const lines = new Map();
  let at = null;
  ops.fnArray.forEach((fn, i) => {
    const args = ops.argsArray[i];
    if (fn === pdfjs.OPS.setTextMatrix) at = [...(args.length === 1 ? args[0] : args)];
    if (fn !== pdfjs.OPS.showText) return;
    const text = args[0].filter(g => typeof g === 'object').map(g => g.unicode).join('');
    const y = Math.round(at[5]);
    lines.set(y, [...(lines.get(y) || []), { x: at[4], text }]);
  });
  const painted = [...lines.entries()].sort((a, b) => b[0] - a[0])
    .map(([, runs]) => runs.sort((a, b) => a.x - b.x).map(r => r.text).join('').replace(/\s/g, ''));
  const flip = s => [...s].reverse().join('');
  assert.equal(painted[0], `12${flip('שקד')}`);
  assert.equal(painted[1], `٠١٢٣${flip('רחוב')}`);
  assert.equal(painted[2], `Address:${flip('חיפה')}34${flip('הרצל')}`);
  assert.equal(painted[3], `.(${flip('שלום')})Israel,${flip('חיפה')}`);
  assert.equal(painted[4], `Dan:${flip('חיפה')},Israel`);
  await pdf.loadingTask.destroy();
});

test('scripts that stack and reorder letters are shaped like a browser does', async () => {
  const { shapedFont } = require('../server/fonts');
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(require('@pdf-lib/fontkit'));
  const font = name => shapedFont(pdfDoc, chooseFonts().regular.find(f => f.includes(name)));
  const width = async (name, text) => (await font(name)).width(text);
  // Conjuncts and stacked vowels take less room than their letters side by side.
  for (const [name, joined, apart] of [
    ['Bengali', 'ন্দ্র', ['ন', 'দ', 'র']], ['Myanmar', 'နို', ['န', 'န']], ['Lao', 'ສີ', ['ສ', 'ສ']], ['Sinhala', 'ශ්‍රී', ['ශ', 'ර']]
  ]) {
    const sum = (await Promise.all(apart.map(a => width(name, a)))).reduce((a, b) => a + b);
    assert.ok(await width(name, joined) < sum, name);
  }
});
