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
const { pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setFillingRgbColor, setTextMatrix, showText, PDFHexString } = require('pdf-lib');

const PDFJS_FONTS = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
const OWN_FONTS = path.join(__dirname, 'fonts');

// In order of preference. Liberation Sans matches Helvetica exactly.
const SCRIPTS = ['Arabic', 'Hebrew', 'Thai', 'Devanagari', 'Bengali', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Gujarati',
  'Gurmukhi', 'Oriya', 'Sinhala', 'Khmer', 'Lao', 'Myanmar', 'Georgian', 'Armenian', 'Ethiopic'];
const SHARED = ['NotoSans-Regular', ...SCRIPTS.map(s => `NotoSans${s}-Regular`), 'DroidSansFallbackFull', 'NotoEmoji-Regular']
  .map(f => path.join(OWN_FONTS, `${f}.ttf`));
const fallbackFiles = bold => [path.join(PDFJS_FONTS, `LiberationSans-${bold ? 'Bold' : 'Regular'}.ttf`), ...SHARED];
// A plain pixel font with nearly every character there is, for when no proper font has it.
const DEFAULT_FILES = ['Unifont.ttf', 'UnifontUpper.ttf'].map(f => path.join(OWN_FONTS, f));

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

async function shapedFont(pdfDoc, file) {
  const hb = await import('harfbuzzjs');
  const source = fontFile(file);
  if (!source.shaper) {
    const face = new hb.Face(new hb.Blob(source.bytes));
    source.shaper = { font: new hb.Font(face) };
  }
  const pdfFont = await pdfDoc.embedFont(source.bytes, { subset: true });
  const { embedder } = pdfFont;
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

module.exports = { fallbackFiles, DEFAULT_FILES, fontFile, covers, standardFont, shapedFont };
