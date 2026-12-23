// Text layout for stamped PDFs. PDF viewers' built-in Helvetica only covers
// Western European letters, so other text uses the fonts in ./fonts. They are
// embedded only when needed, cut down to the characters used.
const fs = require('fs');
const path = require('path');
require('regenerator-runtime/runtime'); // fontkit needs it for Hindi and similar scripts, but doesn't load it
const fontkit = require('@pdf-lib/fontkit');

const PDFJS_FONTS = path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts');
const OWN_FONTS = path.join(__dirname, 'fonts');
const LINE_HEIGHT = 1.15;

// In order of preference. Liberation Sans matches Helvetica exactly.
const SHARED = ['NotoSans-Regular', 'NotoSansArabic-Regular', 'NotoSansHebrew-Regular', 'NotoSansThai-Regular',
  'NotoSansDevanagari-Regular', 'DroidSansFallbackFull', 'NotoEmoji-Regular'].map(f => path.join(OWN_FONTS, `${f}.ttf`));
const fallbacks = bold => [path.join(PDFJS_FONTS, `LiberationSans-${bold ? 'Bold' : 'Regular'}.ttf`), ...SHARED];

// Scripts written without spaces, where a line may end after any character.
const BREAK_ANYWHERE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\u3000-\u303f\uff00-\uffef]/u;
// Closing punctuation that shouldn't start a line.
const STAYS_WITH_PREVIOUS = /[、。，．）］｝」』】〉》！？：；ー々]/u;
// (Numbers read left to right even in Arabic.)
const RTL = /(?!\p{N})[\p{sc=Arabic}\p{sc=Hebrew}]/u;
const LTR = /[\p{L}\p{N}]/u;

// Which characters each font file has, read once.
const loaded = new Map();
function fontFile(file) {
  if (!loaded.has(file)) {
    const bytes = fs.readFileSync(file);
    loaded.set(file, { bytes, chars: new Set(fontkit.create(bytes).characterSet) });
  }
  return loaded.get(file);
}

const ARABIC_DIGITS = /[\u0660-\u0669\u06f0-\u06f9]/;
const THAI = /\p{sc=Thai}/u;
const thaiWords = new Intl.Segmenter('th', { granularity: 'word' });

// Cut a stretch of text without spaces where it changes direction (the font
// engine would print the 12 in "שקד12" backwards) and between Thai words.
function pieces(chunk) {
  const out = [];
  let direction = null;
  for (const ch of chunk) {
    const own = RTL.test(ch) ? 'rtl' : LTR.test(ch) ? 'ltr' : null; // null: punctuation, goes with its neighbour
    if (!out.length || (own && direction && own !== direction)) out.push(ch);
    else out[out.length - 1] += ch;
    if (own) direction = own;
  }
  return out
    // The font engine also prints numbers in Arabic digits backwards. Cancel that out.
    .map(p => (ARABIC_DIGITS.test(p) && !/\p{L}/u.test(p) ? [...p].reverse().join('') : p))
    .flatMap(p => (THAI.test(p) ? [...thaiWords.segment(p)].map(s => s.segment) : [p]));
}

function tidy(value) {
  return String(value == null ? '' : value).normalize('NFC')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    // Invisible characters and emoji variations that have no glyph of their own.
    .replace(/[\p{Cf}\ufe00-\ufe0f\u{1f3fb}-\u{1f3ff}]/gu, '')
    .trim();
}

function createTypesetter(pdfDoc) {
  const embedded = new Map();
  const embed = async file => {
    if (!embedded.has(file)) embedded.set(file, await pdfDoc.embedFont(fontFile(file).bytes, { subset: true }));
    return embedded.get(file);
  };

  // Turn a value into words, each a list of { text, font } runs.
  // `standard` is the already embedded Helvetica to prefer.
  return async function typeset(value, standard, bold = false) {
    const basic = new Set(standard.getCharacterSet());
    const files = fallbacks(bold);
    const has = (chars, text) => [...text].every(ch => ch === ' ' || chars.has(ch.codePointAt(0)));
    // The first font with every character, or null. Reads files only as far as needed.
    const pick = async text => {
      if (has(basic, text)) return standard;
      for (const file of files) {
        if (!has(fontFile(file).chars, text)) continue;
        const font = await embed(file);
        // Shaping unusual letter combinations can fail. That must never stop a
        // document from completing, so try it now and move on if it does.
        try { font.encodeText(text); return font; } catch { /* next font */ }
      }
      return null;
    };

    const text = tidy(value);
    const whole = await pick(text); // one font for everything looks best
    const words = [];
    const add = async (chunk, space) => {
      const font = whole || await pick(chunk);
      const runs = [];
      if (font) runs.push({ text: chunk, font });
      else {
        for (const ch of chunk) {
          let out = ch;
          let f = await pick(ch);
          if (!f) {
            out = ch.normalize('NFKD').replace(/\p{M}/gu, '') || '?';
            f = await pick(out);
            if (!f) { out = '?'; f = standard; }
          }
          const last = runs[runs.length - 1];
          if (last && last.font === f) last.text += out;
          else runs.push({ text: out, font: f });
        }
      }
      words.push({ runs, space });
    };
    const addChunk = async (chunk, space) => {
      for (const piece of pieces(chunk)) {
        await add(piece, space);
        space = false;
      }
    };
    for (const part of text.split(' ')) {
      let space = words.length > 0;
      let chunk = '';
      for (const ch of part) {
        if (STAYS_WITH_PREVIOUS.test(ch) && !chunk && !space && words.length) {
          const previous = words.pop();
          await add(previous.runs.map(r => r.text).join('') + ch, previous.space);
        } else if (BREAK_ANYWHERE.test(ch)) {
          if (chunk) { await addChunk(chunk, space); space = false; chunk = ''; }
          await add(ch, space);
          space = false;
        } else chunk += ch;
      }
      if (chunk) await addChunk(chunk, space);
    }
    return words;
  };
}

// Widths scale with size, so measure each run once.
function runWidth(run, size) {
  if (run.unitWidth === undefined) run.unitWidth = run.font.widthOfTextAtSize(run.text, 1);
  return run.unitWidth * size;
}
const wordWidth = (word, size) => word.runs.reduce((sum, r) => sum + runWidth(r, size), 0);
// (Capped: the emoji font's space is as wide as an emoji.)
const MAX_GAP = 0.3;
const gaps = new WeakMap();
function gapWidth(font, size) {
  if (!gaps.has(font)) gaps.set(font, font.widthOfTextAtSize(' ', 1));
  return Math.min(gaps.get(font), MAX_GAP) * size;
}
const hasNormalSpace = font => gapWidth(font, 1) < MAX_GAP;
const spaceWidth = (word, size) => (word.space ? gapWidth(word.runs[0].font, size) : 0);

// A word cut into whole letters (with their accents and vowel signs), kept so
// trying the next size doesn't measure them all again.
const segmenter = new Intl.Segmenter();
function lettersOf(word) {
  if (!word.letters) {
    word.letters = word.runs.flatMap(run => [...segmenter.segment(run.text)]
      .map(({ segment }) => ({ runs: [{ text: segment, font: run.font }], space: false })));
    word.letters[0].space = word.space;
  }
  return word.letters;
}

// Split words into lines that fit maxWidth. A word wider than the line is cut.
function wrap(words, size, maxWidth) {
  const lines = [];
  let line = [];
  let used = 0;
  const place = word => {
    const gap = line.length ? spaceWidth(word, size) : 0;
    const width = wordWidth(word, size);
    if (line.length && used + gap + width > maxWidth) {
      lines.push(line);
      line = [];
      used = 0;
    }
    used += (line.length ? gap : 0) + width;
    line.push(word);
  };
  for (const word of words) {
    if (wordWidth(word, size) <= maxWidth) { place(word); continue; }
    for (const letter of lettersOf(word)) place(letter);
  }
  if (line.length) lines.push(line);
  return lines;
}

// The largest size at which the words fit inside a box. Words are only cut
// once the text is already tiny.
function fit(words, boxWidth, boxHeight) {
  for (let size = Math.min(12, boxHeight * 0.7); ; size -= size > 5 ? 0.5 : 0.25) {
    if (size > 5 && words.some(w => wordWidth(w, size) > boxWidth)) continue;
    const lines = wrap(words, size, boxWidth);
    if (size <= 1.5 || lines.length <= 1 || lines.length * size * LINE_HEIGHT <= boxHeight) return { size, lines };
  }
}

const isRtl = word => word.runs.some(r => RTL.test(r.text));
const isLtr = word => !isRtl(word) && word.runs.some(r => LTR.test(r.text));

// Reverse each stretch of consecutive items for which test() is true.
function reverseStretches(items, test) {
  const out = [];
  let stretch = [];
  for (const item of items) {
    if (test(item)) { stretch.unshift(item); continue; }
    out.push(...stretch, item);
    stretch = [];
  }
  return [...out, ...stretch];
}

// Left-to-right order for drawing. (Letters within an Arabic or Hebrew word
// are already ordered by the font engine.)
function visualOrder(line, baseRtl) {
  if (!line.some(isRtl)) return line;
  // A number or punctuation between two right-to-left words belongs with them.
  const inRtl = word => {
    if (isRtl(word)) return true;
    if (word.runs.some(r => /\p{L}/u.test(r.text))) return false;
    const i = line.indexOf(word);
    const nearest = words => words.find(w => w.runs.some(r => /\p{L}/u.test(r.text)));
    const before = nearest(line.slice(0, i).reverse());
    const after = nearest(line.slice(i + 1));
    return !!before && !!after && isRtl(before) && isRtl(after);
  };
  const order = baseRtl ? reverseStretches([...line].reverse(), isLtr) : reverseStretches(line, inRtl);
  // `space` means "after the previous word", so work it out for the new neighbours.
  return order.map((word, i) => {
    if (i === 0) return word;
    const [a, b] = [line.indexOf(order[i - 1]), line.indexOf(word)];
    return { ...word, space: Math.abs(a - b) === 1 ? line[Math.max(a, b)].space : true };
  });
}

// Draw one line. at(x) gives the position options for a point along it.
function drawLine(page, line, size, baseRtl, at, options) {
  const segments = []; // neighbouring words in one font become one string
  for (const [i, word] of visualOrder(line, baseRtl).entries()) {
    const rtl = isRtl(word);
    word.runs.forEach((run, j) => {
      const gap = i > 0 && j === 0 && word.space;
      const last = segments[segments.length - 1];
      if (last && last.font === run.font && !rtl && !last.rtl && (!gap || hasNormalSpace(run.font))) last.text += (gap ? ' ' : '') + run.text;
      else segments.push({ text: run.text, font: run.font, rtl, gap });
    });
  }
  let x = 0;
  for (const s of segments) {
    if (s.gap) x += gapWidth(s.font, size);
    page.drawText(s.text, { ...options, ...at(x), size, font: s.font });
    x += runWidth(s, size);
  }
}

// A paragraph runs right to left if its first letter does.
function startsRtl(words) {
  const first = words.find(w => isRtl(w) || isLtr(w));
  return !!first && isRtl(first);
}

// Whether anything would be visible: a value of only invisible characters isn't an answer.
const isBlank = value => tidy(value) === '';

module.exports = { createTypesetter, wrap, fit, drawLine, startsRtl, isBlank, LINE_HEIGHT };
