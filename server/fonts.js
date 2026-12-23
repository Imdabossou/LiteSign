// The fonts used in stamped PDFs. Each has the same small interface:
//   width(text, rtl)  its width at size 1
//   space            the width of a gap between words at size 1
//   joins            whether it has a normal space, so words can be drawn as one string
//   draw(page, text, { size, at, color, rtl })   at(x) places a point along the line
//
// Helvetica is built into PDF viewers but only covers Western European
// letters. Other text uses the files in ./fonts, shaped by HarfBuzz (the
// engine browsers use), which joins, stacks and orders letters correctly.
const fs = require('fs');
const path = require('path');
const fontkit = require('@pdf-lib/fontkit');
const bidi = require('bidi-js')();
const { PDFDocument, pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setFillingRgbColor, setTextMatrix, showText, PDFHexString } = require('pdf-lib');

const PDFJS_FONTS = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
const OWN_FONTS = path.join(__dirname, 'fonts');

const own = (id, name) => ({ id, name, files: [path.join(OWN_FONTS, `${id}.ttf`)] });
const noto = script => own(`NotoSans${script}-Regular`, `Noto Sans ${script}`);
// In order of preference.
const BUILT_IN = [
  own('NotoSans-Regular', 'Noto Sans (Latin, Greek, Cyrillic)'),
  ...['Arabic', 'Hebrew', 'Thai', 'Devanagari', 'Bengali', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Gujarati',
    'Gurmukhi', 'Oriya', 'Sinhala', 'Khmer', 'Lao', 'Myanmar', 'Georgian', 'Armenian', 'Ethiopic'].map(noto),
  own('DroidSansFallbackFull', 'Droid Sans Fallback (Chinese, Japanese, Korean)'),
  own('NotoEmoji-Regular', 'Noto Emoji'),
  // A plain pixel font with nearly every character there is, for when no proper font has it.
  { id: 'Unifont', name: 'GNU Unifont (basic default font)', basic: true, files: ['Unifont.ttf', 'UnifontUpper.ttf'].map(f => path.join(OWN_FONTS, f)) }
];
// Liberation Sans matches Helvetica exactly and has more letters.
const liberation = weight => path.join(PDFJS_FONTS, `LiberationSans-${weight}.ttf`);

// Lists of font files, each in the order to try them. `preferred` come before
// Helvetica and `gaps` after every built-in font; `off` holds built-in ids.
function chooseFonts({ off = new Set(), preferred = [], gaps = [] } = {}) {
  const on = BUILT_IN.filter(f => !off.has(f.id));
  const shared = [...on.filter(f => !f.basic).flatMap(f => f.files), ...gaps];
  return {
    preferred,
    regular: [liberation('Regular'), ...shared],
    bold: [liberation('Bold'), ...shared],
    basic: on.filter(f => f.basic).flatMap(f => f.files)
  };
}

const RTL = /[\p{sc=Arabic}\p{sc=Hebrew}]/u;
const JOINERS = /[\u200c\u200d]/g; // affect how neighbouring letters join; nothing to see themselves
const MAX_GAP = 0.3; // the emoji font's space is as wide as an emoji
const DEFAULT_GAP = 0.28;

// Read each font file once, when it is first needed.
const loaded = new Map();
function fontFile(file) {
  if (!loaded.has(file)) {
    const bytes = fs.readFileSync(file);
    loaded.set(file, { bytes, chars: new Set(fontkit.create(bytes).characterSet), shaper: null });
  }
  return loaded.get(file);
}
const forgetFont = file => loaded.delete(file);
const covers = (chars, text) => [...text.replace(JOINERS, '')].every(ch => ch === ' ' || chars.has(ch.codePointAt(0)));

function standardFont(pdfFont) {
  const chars = new Set(pdfFont.getCharacterSet());
  const plain = text => text.replace(JOINERS, '');
  // Punctuation inside right-to-left text: brackets turn round.
  const flipped = text => [...plain(text)].reverse().map(ch => bidi.getMirroredCharacter(ch) || ch).join('');
  return {
    covers: text => covers(chars, text),
    width: text => pdfFont.widthOfTextAtSize(plain(text), 1),
    space: pdfFont.widthOfTextAtSize(' ', 1),
    joins: true,
    draw: (page, text, { size, at, color, rtl }) => page.drawText(rtl ? flipped(text) : plain(text), { ...at(0), size, color, font: pdfFont })
  };
}

// Work around faults in how fontkit writes the part of a font a PDF needs.
function fixSubset(subset) {
  // It works in the background, where an error would stop the whole server.
  // Report it to pdf-lib instead, so saving the PDF fails.
  const encode = subset.encode;
  subset.encode = function (stream) {
    try { encode.call(this, stream); } catch (e) { stream.emit('error', e); }
  };
  if (subset.cff) return fixCffSubset(subset);
  // It halves the glyph positions in small fonts, which loses glyphs after one
  // with an odd length: the text would be in the PDF but not show. Version 1
  // stores them in full.
  const add = subset._addGlyph;
  subset._addGlyph = function (id) {
    this.loca.version = 1;
    return add.call(this, id);
  };
}

// The same for fonts with PostScript outlines (most .otf files).
function fixCffSubset(subset) {
  // It writes this into a header field that must be 1 to 4, or strict PDF
  // viewers refuse the font.
  subset.cff = Object.create(subset.cff, { length: { value: 4 } });
  // Big fonts are made of several parts with their own subroutines. It gives
  // glyphs the part added last rather than their own.
  subset.subsetFontdict = function (topDict) {
    const { cff } = this;
    const parts = new Map(); // number in the original font -> { index, subrs used }
    const fds = this.glyphs.map(id => {
      const fd = cff.fdForGlyph(id) ?? 0;
      if (!parts.has(fd)) parts.set(fd, { index: parts.size, used: {} });
      const part = parts.get(fd);
      const glyph = this.font.getGlyph(id);
      void glyph.path; // reading it finds the subroutines used
      for (const subr of Object.keys(glyph._usedSubrs || {})) part.used[subr] = true;
      return part.index;
    });
    topDict.FDSelect = { version: 0, fds };
    topDict.FDArray = [...parts].map(([fd, { used }]) => {
      const { FontName, ...dict } = cff.topDict.FDArray[fd];
      if (dict.Private && dict.Private.Subrs) {
        dict.Private = { ...dict.Private, Subrs: this.subsetSubrs(dict.Private.Subrs, used) };
      }
      return dict;
    });
  };
}

async function shapedFont(pdfDoc, file, source = fontFile(file)) {
  const hb = await import('harfbuzzjs');
  if (!source.shaper) {
    const face = new hb.Face(new hb.Blob(source.bytes));
    source.shaper = { font: new hb.Font(face) };
  }
  const pdfFont = await pdfDoc.embedFont(source.bytes, { subset: true });
  const { embedder } = pdfFont;
  fixSubset(embedder.subset);
  const kit = embedder.font;
  const em = kit.unitsPerEm;

  const cache = new Map();
  function shape(text, rtl = RTL.test(text)) {
    const key = (rtl ? '<' : '>') + text;
    if (cache.has(key)) return cache.get(key);
    const buffer = new hb.Buffer();
    buffer.addText(text);
    buffer.guessSegmentProperties();
    buffer.setDirection(rtl ? hb.Direction.RTL : hb.Direction.LTR);
    hb.shape(source.shaper.font, buffer);
    const infos = buffer.getGlyphInfos();
    const positions = buffer.getGlyphPositions();

    // Record which characters each glyph stands for, so the PDF's text can
    // still be searched and copied.
    const single = new Map([...text].map(ch => [kit.glyphForCodePoint(ch.codePointAt(0)).id, [ch.codePointAt(0)]]));
    const starts = [...new Set(infos.map(i => i.cluster))].sort((a, b) => a - b);
    const own = infos.map(i => single.get(i.codepoint));
    const claimed = new Set();
    let width = 0;
    const glyphs = infos.map(({ codepoint: id, cluster }, i) => {
      let codePoints = own[i];
      if (!codePoints) {
        const end = starts[starts.indexOf(cluster) + 1] ?? text.length;
        // A combined shape stands for the characters no other glyph in its group shows.
        const shown = infos.flatMap((other, j) => (other.cluster === cluster && own[j] ? own[j] : []));
        codePoints = claimed.has(cluster) ? []
          : [...text.slice(cluster, end)].map(ch => ch.codePointAt(0)).filter(cp => !shown.includes(cp));
        claimed.add(cluster);
      }
      const p = positions[i];
      const glyph = { kit: kit.getGlyph(id, codePoints), x: (width + p.xOffset) / em, y: p.yOffset / em };
      width += p.xAdvance;
      return glyph;
    });
    const result = { glyphs, width: width / em };
    cache.set(key, result);
    return result;
  }
  const keys = new Map(); // the font's name on each page
  // pdf-lib asks the font to lay text out; hand it the glyphs already chosen.
  let next = [];
  kit.layout = () => ({ glyphs: next });

  return {
    covers: text => covers(source.chars, text),
    width: (text, rtl) => shape(text, rtl).width,
    space: source.chars.has(32) ? Math.min(shape(' ').width, MAX_GAP) : DEFAULT_GAP,
    joins: source.chars.has(32) && shape(' ').width < MAX_GAP,
    draw(page, text, { size, at, color, rtl }) {
      if (!keys.has(page)) keys.set(page, page.node.newFontDictionary(pdfFont.name, pdfFont.ref));
      const { glyphs } = shape(text, rtl);
      next = glyphs.map(g => g.kit);
      const codes = pdfFont.encodeText(text).asString().match(/.{4}/g) || [];
      const operators = [pushGraphicsState(), beginText(), setFillingRgbColor(color.red, color.green, color.blue),
        setFontAndSize(keys.get(page), size)];
      // Glyphs that simply follow each other go out as one string.
      let codesSoFar = '';
      let start = null;
      let expected = 0;
      const flush = () => {
        if (!codesSoFar) return;
        const { x, y, rotate } = at(start.x * size);
        const angle = rotate ? rotate.angle * Math.PI / 180 : 0;
        const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
        const up = start.y * size;
        operators.push(setTextMatrix(cos, sin, -sin, cos, x - sin * up, y + cos * up), showText(PDFHexString.of(codesSoFar)));
        codesSoFar = '';
      };
      glyphs.forEach((g, i) => {
        if (!codesSoFar || g.y !== start.y || Math.abs(g.x - expected) > 0.0005) {
          flush();
          start = g;
          expected = g.x;
        }
        codesSoFar += codes[i];
        expected += g.kit.advanceWidth / em;
      });
      flush();
      page.pushOperators(...operators, endText(), popGraphicsState());
    }
  };
}

// Check that an uploaded file is a font that works in a PDF, by using it.
// Returns its name and number of characters, or throws an Error to show.
async function checkFont(bytes) {
  let kit;
  try { kit = fontkit.create(bytes); } catch { /* not a font */ }
  if (kit && kit.fonts) throw new Error('This is a collection of several fonts. Extract the one you want and add that.');
  const magic = bytes.subarray(0, 4).toString('latin1');
  if (!kit || !['\0\x01\0\0', 'true', 'OTTO'].includes(magic)) throw new Error('That file is not a TrueType (.ttf) or OpenType (.otf) font.');
  const { noEmbedding, noSubsetting, bitmapOnly } = (kit['OS/2'] && kit['OS/2'].fsType) || {};
  if (noEmbedding || noSubsetting || bitmapOnly) throw new Error('This font is marked as not allowed in PDFs by its maker.');
  try {
    const usable = kit.characterSet.filter(c => c > 32);
    if (!usable.length) throw new Error('no characters');
    const step = Math.ceil(usable.length / 200);
    const sample = String.fromCodePoint(...usable.filter((c, i) => i % step === 0));
    const pdfDoc = await PDFDocument.create();
    pdfDoc.registerFontkit(fontkit);
    const font = await shapedFont(pdfDoc, null, { bytes, chars: new Set(usable), shaper: null });
    font.draw(pdfDoc.addPage(), sample, { size: 10, color: { red: 0, green: 0, blue: 0 }, rtl: false, at: x => ({ x, y: 10 }) });
    await pdfDoc.save();
    const name = [kit.familyName, kit.subfamilyName].filter(n => typeof n === 'string' && n && n !== 'Regular').join(' ');
    return { name: name.slice(0, 200), characters: usable.length };
  } catch {
    throw new Error('This font can\'t be used in PDFs. If there is a TrueType (.ttf) version, try that.');
  }
}

module.exports = { BUILT_IN, chooseFonts, checkFont, fontFile, forgetFont, covers, standardFont, shapedFont };
