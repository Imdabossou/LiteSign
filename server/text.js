// Text layout for stamped PDFs: choosing fonts, breaking lines, fitting boxes
// and right-to-left order.
const bidi = require('bidi-js')(); // the Unicode rules for mixing text directions
const { chooseFonts, fontFile, covers, standardFont, shapedFont } = require('./fonts');

const LINE_HEIGHT = 1.15;

// Scripts written without spaces, where a line may end after any character.
const BREAK_ANYWHERE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\u3000-\u303f\uff00-\uffef]/u;
// Closing punctuation that shouldn't start a line.
const STAYS_WITH_PREVIOUS = /[、。，．）］｝」』】〉》！？：；ー々]/u;

// Written without spaces between words, so finding a place to break takes a dictionary.
const UNSPACED = /[\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const wordFinder = new Intl.Segmenter('th', { granularity: 'word' });

// Cut a stretch of text without spaces between words, in scripts like Thai.
function pieces(chunk) {
  return UNSPACED.test(chunk) ? [...wordFinder.segment(chunk)].map(s => s.segment) : [chunk];
}

function tidy(value) {
  return String(value == null ? '' : value).normalize('NFC')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    // Invisible characters (except those that affect how letters join) and
    // emoji variations that have no glyph of their own.
    .replace(/(?![\u200c\u200d])[\p{Cf}\ufe00-\ufe0f\u{1f3fb}-\u{1f3ff}]/gu, '')
    .trim();
}

const fileCovering = (files, text) => files.find(f => covers(fontFile(f).chars, text));

// The parts of a text no proper font is installed for: `basic` parts are
// stamped in the default font, `missing` ones as "?".
function fontGaps(value, fonts = chooseFonts()) {
  const proper = [...fonts.preferred, ...fonts.regular];
  const gaps = { basic: new Set(), missing: new Set() };
  let part = '';
  let kind = null;
  const flush = () => { if (kind) gaps[kind].add(part); part = ''; };
  for (const ch of tidy(value)) {
    const own = fileCovering(proper, ch) ? null : fileCovering(fonts.basic, ch) ? 'basic' : 'missing';
    if (own !== kind) { flush(); kind = own; }
    if (own) part += ch;
  }
  flush();
  return { basic: [...gaps.basic], missing: [...gaps.missing] };
}

function createTypesetter(pdfDoc, fonts = chooseFonts()) {
  const ready = new Map(); // fonts already embedded in this document
  const use = async (key, make) => {
    if (!ready.has(key)) ready.set(key, await make());
    return ready.get(key);
  };

  // Turn a value into words, each a list of { text, font } runs.
  // `helvetica` is the already embedded standard font to use.
  return async function typeset(value, helvetica, bold = false) {
    const standard = await use(helvetica, () => standardFont(helvetica));
    const embed = file => (file ? use(file, () => shapedFont(pdfDoc, file)) : null);
    // The first font with every character, or null.
    const pick = async text => {
      const preferred = fileCovering(fonts.preferred, text);
      if (!preferred && standard.covers(text)) return standard;
      return embed(preferred || fileCovering(bold ? fonts.bold : fonts.regular, text));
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
          let f = await pick(ch) || await embed(fileCovering(fonts.basic, ch));
          if (!f) { out = '?'; f = standard; }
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
  if (run.unitWidth === undefined) run.unitWidth = run.font.width(run.text);
  return run.unitWidth * size;
}
const wordWidth = (word, size) => word.runs.reduce((sum, r) => sum + runWidth(r, size), 0);
const spaceWidth = (word, size) => (word.space ? word.runs[0].font.space * size : 0);

// A word cut into whole letters (with their accents and vowel signs), kept so
// trying the next size doesn't measure them all again.
const segmenter = new Intl.Segmenter();
function lettersOf(word) {
  if (!word.letters) {
    const letters = word.runs.flatMap(run => [...segmenter.segment(run.text)]
      .map(({ segment }) => ({ runs: [{ text: segment, font: run.font }], space: false })));
    letters[0].space = word.space;
    word.letters = letters;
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

// Reorder pieces of a line from the order they are read in to the order they
// appear in, left to right (rule L2 of the Unicode Bidirectional Algorithm).
function visualOrder(segments) {
  let order = segments;
  for (let level = Math.max(...segments.map(s => s.level)); level > 0; level--) {
    const out = [];
    let stretch = [];
    for (const s of order) {
      if (s.level >= level) { stretch.unshift(s); continue; }
      out.push(...stretch, s);
      stretch = [];
    }
    order = [...out, ...stretch];
  }
  return order;
}

// Draw one line. at(x) gives the position options for a point along it.
function drawLine(page, line, size, baseRtl, at, color) {
  // The line as one string, and the font of each character. A space goes with
  // the word before it if its font can draw one; otherwise it's just a gap.
  let text = '';
  const fonts = [];
  const push = (t, font) => { text += t; for (let i = 0; i < t.length; i++) fonts.push(font); };
  line.forEach((word, i) => {
    if (i > 0 && word.space) push(' ', fonts[fonts.length - 1]?.joins ? fonts[fonts.length - 1] : null);
    for (const run of word.runs) push(run.text, run.font);
  });
  if (!text) return;

  const { levels } = bidi.getEmbeddingLevels(text, baseRtl ? 'rtl' : 'ltr');
  const segments = [];
  for (let i = 0; i < text.length; i++) {
    const last = segments[segments.length - 1];
    if (last && last.font === fonts[i] && last.level === levels[i]) last.text += text[i];
    else segments.push({ text: text[i], font: fonts[i], level: levels[i] });
  }
  let x = 0;
  for (const { text: t, font, level } of visualOrder(segments)) {
    if (!font) { x += line[0].runs[0].font.space * size; continue; }
    const start = x;
    const rtl = level % 2 === 1;
    font.draw(page, t, { size, color, rtl, at: along => at(start + along) });
    x += font.width(t, rtl) * size;
  }
}

// A paragraph runs right to left if its first letter does.
function startsRtl(words) {
  const text = words.flatMap(w => w.runs.map(r => r.text)).join(' ');
  return bidi.getEmbeddingLevels(text).paragraphs[0]?.level === 1;
}

// Whether anything would be visible: a value of only invisible characters isn't an answer.
const isBlank = value => tidy(value).replace(/[\u200c\u200d\s]/g, '') === '';

module.exports = { createTypesetter, wrap, fit, drawLine, startsRtl, isBlank, fontGaps, LINE_HEIGHT };
