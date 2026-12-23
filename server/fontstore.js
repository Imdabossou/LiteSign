// Which fonts signed PDFs use: the ones the admin added (kept in
// DATA_DIR/fonts) and which built-in ones are switched on.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const config = require('./config');
const { BUILT_IN, chooseFonts, forgetFont } = require('./fonts');

const MODES = ['off', 'gaps', 'preferred'];
const fileOf = font => path.join(config.FONTS_DIR, path.basename(font.filename));
const added = () => db.prepare('SELECT * FROM fonts ORDER BY added_at, id').all()
  .map(f => ({ ...f, available: fs.existsSync(fileOf(f)) })); // e.g. a backup restored without its files
const switchedOff = () => new Set(JSON.parse(db.getSetting('fonts_off') || '[]'));

function listFonts() {
  const off = switchedOff();
  return {
    added: added().map(({ filename, ...f }) => f),
    builtIn: BUILT_IN.map(({ id, name }) => ({ id, name, on: !off.has(id) }))
  };
}

// The current choice, for stamping. Without `withAdded`, built-in fonts only.
function currentFonts({ withAdded = true } = {}) {
  const using = mode => (withAdded ? added().filter(f => f.available && f.mode === mode).map(fileOf) : []);
  return chooseFonts({ off: switchedOff(), preferred: using('preferred'), gaps: using('gaps') });
}

// New fonts start switched off: adding one never changes documents by itself.
function addFont({ id, name, filename, size, characters, addedAt }) {
  db.prepare("INSERT INTO fonts (id, name, filename, size, characters, mode, added_at) VALUES (?, ?, ?, ?, ?, 'off', ?)")
    .run(id, name, filename, size, characters, addedAt);
}

// Both return false if there is no such font or setting.
function setFont(id, { mode, on }) {
  if (BUILT_IN.some(f => f.id === id)) {
    if (typeof on !== 'boolean') return false;
    const off = switchedOff();
    if (on) off.delete(id); else off.add(id);
    db.setSetting('fonts_off', JSON.stringify([...off]));
    return true;
  }
  return MODES.includes(mode) && db.prepare('UPDATE fonts SET mode = ? WHERE id = ?').run(mode, id).changes > 0;
}

function removeFont(id) {
  const font = db.prepare('SELECT * FROM fonts WHERE id = ?').get(id);
  if (!font) return false;
  db.prepare('DELETE FROM fonts WHERE id = ?').run(id);
  forgetFont(fileOf(font));
  fs.rmSync(fileOf(font), { force: true });
  return true;
}

module.exports = { listFonts, currentFonts, addFont, setFont, removeFont };
