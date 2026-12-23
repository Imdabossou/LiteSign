const express = require('express');
const multer = require('multer');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { PDFDocument } = require('pdf-lib');
const config = require('./config');
const db = require('./db');
const { checkAdminPassword, passwordMatches, sessionMiddleware, markLoggedIn, isLoggedIn, requireAuth } = require('./auth');
const mailer = require('./mailer');
const { cleanPng } = require('./png');
const { buildSignedPdf } = require('./stamp');
const { isBlank, fontGaps } = require('./text');
const { checkFont } = require('./fonts');
const fontstore = require('./fontstore');

checkAdminPassword();

const { FILES_DIR, BASE_URL } = config;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));

const FIELD_TYPES = ['signature', 'initials', 'text', 'date'];
const MAX_SIGNATURE_BYTES = 512 * 1024;

const app = express();
app.set('trust proxy', config.TRUST_PROXY);
app.disable('x-powered-by');

// Security headers. All scripts are served from this app (no inline script,
// no CDN), so the CSP can lock scripts down to 'self'. PDF.js needs a worker,
// WebAssembly for some image formats, and data:/blob: images.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      'script-src': ["'self'", "'wasm-unsafe-eval'"],
      'worker-src': ["'self'"],
      'img-src': ["'self'", 'data:', 'blob:'],
      'upgrade-insecure-requests': config.SECURE_COOKIES ? [] : null
    }
  },
  crossOriginEmbedderPolicy: false
}));

// Submitted signatures are the only large JSON bodies. That route parses its
// own, after rate limiting and checking the link.
const parseJson = express.json();
app.use((req, res, next) => (/^\/api\/sign\//i.test(req.path) ? next() : parseJson(req, res, next)));
// Documents and signer details must not linger in browser or proxy caches.
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.use(sessionMiddleware());

// Defence in depth against cross-site requests: a browser always sends Origin
// on cross-site POST/DELETE, so reject any state-changing API call from a
// different origin. (The SameSite=Lax cookie already blocks most of these.)
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  let host;
  try { host = new URL(origin).host; } catch { host = null; }
  const allowed = [req.get('host'), config.BASE_HOST].filter(Boolean);
  if (host && allowed.includes(host)) return next();
  res.status(403).json({ error: 'Cross-origin request blocked' });
});

// Slow down credential-guessing against the single admin account.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: 'Too many login attempts. Try again later.' }
});

// Public signer endpoints are internet-facing and unauthenticated by design
// (the token *is* the credential), so rate-limit them against brute forcing
// or scraping the token space.
const textCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again later.' }
});
const publicSignLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many requests. Try again later.' }
});

const uploadTo = (destination, extension) => multer({
  storage: multer.diskStorage({
    destination,
    filename: (req, file, cb) => cb(null, `${newId()}${extension}`)
  }),
  defParamCharset: 'utf8', // browsers send file names as UTF-8
  limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 }
});
const upload = uploadTo(FILES_DIR, '.pdf');
const uploadFont = uploadTo(config.FONTS_DIR, '.font');

function newId(bytes = 12) { return crypto.randomBytes(bytes).toString('base64url'); }
function now() { return new Date().toISOString(); }
// req.ip honours the "trust proxy" setting; reading X-Forwarded-For directly
// would let anyone write whatever IP they like into the audit log.
function clientIp(req) { return (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, ''); }
function signUrl(token) { return `${BASE_URL}/sign.html?token=${token}`; }
// Any language is fine; only drop what file systems reject.
function safeFilename(title) {
  const name = [...String(title || '').replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, '_')].slice(0, 100).join('').replace(/^[. ]+/, '');
  return name || 'document';
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function httpError(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

function logAudit(documentId, event, detail, ip) {
  // Does nothing if the document was deleted meanwhile (e.g. while emails were going out).
  db.prepare(`INSERT INTO audit_log (document_id, event, detail, ip, created_at)
    SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM documents WHERE id = ?)`)
    .run(documentId, event, detail || null, ip || null, now(), documentId);
}

// What to tell people about text no proper font is installed for, or null.
function fontWarning(texts, fonts = fontstore.currentFonts()) {
  const { basic, missing } = fontGaps(texts.join('\n'), fonts);
  const quote = parts => {
    const shown = parts.slice(0, 3).map(p => `“${[...p].slice(0, 20).join('')}${[...p].length > 20 ? '…' : ''}”`).join(', ');
    return parts.length > 3 ? `${shown} and more` : shown;
  };
  return [
    basic.length && `No matching font is installed for ${quote(basic)}. The signed PDF will show it in a basic default font.`,
    missing.length && `No font is installed for ${quote(missing)}. The signed PDF will show “?” instead.`
  ].filter(Boolean).join(' ') || null;
}

const getDoc = id => db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
const getSigners = docId => db.prepare('SELECT * FROM signers WHERE document_id = ? ORDER BY order_index').all(docId);
const getFields = docId => db.prepare('SELECT * FROM fields WHERE document_id = ?').all(docId);

function loadDoc(req) {
  const doc = getDoc(req.params.id);
  if (!doc) throw httpError(404, 'Not found');
  return doc;
}

function requireDraft(doc) {
  if (doc.status !== 'draft') throw httpError(409, 'This document has already been sent and can no longer be edited');
}

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

const EMAIL_RE = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

// ---------- Health ----------
app.get('/healthz', (req, res) => {
  db.prepare('SELECT 1').get();
  res.json({ ok: true });
});

// ---------- Auth ----------
app.post('/api/login', loginLimiter, (req, res, next) => {
  const { password } = req.body || {};
  if (!passwordMatches(password)) return res.status(401).json({ error: 'Incorrect password' });
  // The browser would silently drop the cookie and land back on the login page.
  if (config.SECURE_COOKIES && !req.secure) {
    return res.status(400).json({ error: `Log in at ${BASE_URL}. If you are already there, check that your reverse proxy sends X-Forwarded-Proto and that TRUST_PROXY is set.` });
  }
  // New session ID on login, so a session ID planted before login is useless.
  req.session.regenerate(err => {
    if (err) return next(err);
    markLoggedIn(req.session);
    req.session.save(err2 => err2 ? next(err2) : res.json({ ok: true }));
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('litesign.sid');
    res.json({ ok: true });
  });
});

app.get('/api/session', (req, res) => {
  res.json({ authed: isLoggedIn(req) });
});

app.get('/api/mailer/status', requireAuth, (req, res) => {
  res.json({ configured: mailer.isConfigured() });
});

// ---------- Documents (admin) ----------
app.post('/api/documents', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) throw httpError(400, 'No file uploaded');
  const filePath = req.file.path;
  let pageCount, hash;
  try {
    const bytes = fs.readFileSync(filePath);
    if (bytes.subarray(0, 1024).indexOf('%PDF-') === -1) throw httpError(400, 'That file is not a PDF');
    try {
      pageCount = (await PDFDocument.load(bytes)).getPageCount();
    } catch (e) {
      throw httpError(400, /encrypt/i.test(e.message)
        ? 'This PDF is password-protected or encrypted. Remove the protection and upload it again.'
        : 'This PDF could not be read. Try re-saving or printing it to a new PDF.');
    }
    if (pageCount === 0) throw httpError(400, 'This PDF has no pages');
    hash = sha256(bytes);
  } catch (e) {
    fs.rmSync(filePath, { force: true });
    throw e;
  }

  const id = newId();
  const title = str(req.body.title, 200) || str(req.file.originalname, 200).replace(/\.pdf$/i, '') || 'Untitled';
  db.prepare(`INSERT INTO documents (id, title, original_filename, status, created_at, page_count, original_sha256)
    VALUES (?, ?, ?, 'draft', ?, ?, ?)`)
    .run(id, title, req.file.filename, now(), pageCount, hash);
  logAudit(id, 'document_created', `${title} (${pageCount} page${pageCount === 1 ? '' : 's'}, sha256:${hash})`, clientIp(req));
  res.json({ id });
});

app.get('/api/documents', requireAuth, (req, res) => {
  const docs = db.prepare('SELECT * FROM documents ORDER BY created_at DESC').all();
  const signerStmt = db.prepare('SELECT id, name, email, status, signed_at, viewed_at FROM signers WHERE document_id = ? ORDER BY order_index');
  res.json(docs.map(d => ({ ...d, signers: signerStmt.all(d.id) })));
});

app.get('/api/documents/:id', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  const signers = getSigners(doc.id).map(s => ({ ...s, url: signUrl(s.token) }));
  const fields = getFields(doc.id).map(({ value, ...f }) => ({ ...f, filled: value != null }));
  res.json({ ...doc, signers, fields, smtpConfigured: mailer.isConfigured(), fontWarning: fontWarning([doc.title, ...signers.map(s => s.name)]) });
});

app.delete('/api/documents/:id', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  db.transaction(() => {
    db.prepare('DELETE FROM fields WHERE document_id = ?').run(doc.id);
    db.prepare('DELETE FROM signers WHERE document_id = ?').run(doc.id);
    db.prepare('DELETE FROM audit_log WHERE document_id = ?').run(doc.id);
    db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
  })();
  for (const f of [doc.original_filename, `completed_${doc.id}.pdf`]) {
    fs.rmSync(path.join(FILES_DIR, path.basename(f)), { force: true });
  }
  res.json({ ok: true });
});

app.get('/api/documents/:id/file', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  res.sendFile(path.join(FILES_DIR, path.basename(doc.original_filename)));
});

app.get('/api/documents/:id/download', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  if (doc.status !== 'completed') throw httpError(404, 'Not completed yet');
  const p = path.join(FILES_DIR, `completed_${doc.id}.pdf`);
  if (!fs.existsSync(p)) throw httpError(404, 'File missing');
  res.download(p, `${safeFilename(doc.title)}_signed.pdf`);
});

app.get('/api/documents/:id/audit', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  res.json(db.prepare('SELECT * FROM audit_log WHERE document_id = ? ORDER BY id').all(doc.id));
});

app.post('/api/documents/:id/void', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  if (doc.status !== 'pending') throw httpError(409, 'Only documents that are out for signing can be cancelled');
  db.prepare("UPDATE documents SET status = 'voided', voided_at = ? WHERE id = ?").run(now(), doc.id);
  logAudit(doc.id, 'document_voided', str(req.body && req.body.reason, 500) || null, clientIp(req));
  res.json({ ok: true });
});

// Re-run completion if it failed part way (e.g. disk full) after everyone signed.
app.post('/api/documents/:id/finalize', requireAuth, async (req, res) => {
  const doc = loadDoc(req);
  if (doc.status !== 'pending') throw httpError(409, 'Document is not awaiting completion');
  const remaining = db.prepare("SELECT COUNT(*) AS c FROM signers WHERE document_id = ? AND status != 'signed'").get(doc.id).c;
  if (remaining > 0) throw httpError(409, 'Not everyone has signed yet');
  await finalizeDocument(doc.id);
  res.json({ ok: true });
});

// ---------- Fonts (admin) ----------
app.get('/api/fonts', requireAuth, (req, res) => {
  res.json(fontstore.listFonts());
});

app.post('/api/fonts', requireAuth, uploadFont.single('file'), async (req, res) => {
  if (!req.file) throw httpError(400, 'No file uploaded');
  try {
    const { name, characters } = await checkFont(fs.readFileSync(req.file.path)).catch(e => { throw httpError(400, e.message); });
    const id = newId();
    fontstore.addFont({
      id, characters, name: name || str(req.file.originalname, 200) || 'Unnamed font',
      filename: req.file.filename, size: req.file.size, addedAt: now()
    });
    res.json({ id });
  } catch (e) {
    fs.rmSync(req.file.path, { force: true });
    throw e;
  }
});

app.patch('/api/fonts/:id', requireAuth, (req, res) => {
  if (!fontstore.setFont(req.params.id, req.body || {})) throw httpError(400, 'That font or setting doesn\'t exist');
  res.json({ ok: true });
});

app.delete('/api/fonts/:id', requireAuth, (req, res) => {
  if (!fontstore.removeFont(req.params.id)) throw httpError(404, 'Not found');
  res.json({ ok: true });
});

// ---------- Signers (admin) ----------
app.post('/api/documents/:id/signers', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  requireDraft(doc);
  const name = str(req.body && req.body.name, 200);
  const email = str(req.body && req.body.email, 254);
  if (!name) throw httpError(400, 'Name is required');
  if (email && !EMAIL_RE.test(email)) throw httpError(400, 'That email address doesn\'t look right');
  const id = newId();
  const next = db.prepare('SELECT COALESCE(MAX(order_index) + 1, 0) AS n FROM signers WHERE document_id = ?').get(doc.id).n;
  db.prepare("INSERT INTO signers (id, document_id, name, email, token, order_index, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')")
    .run(id, doc.id, name, email || null, newId(24), next);
  res.json({ id });
});

app.delete('/api/signers/:id', requireAuth, (req, res) => {
  const signer = db.prepare('SELECT * FROM signers WHERE id = ?').get(req.params.id);
  if (!signer) throw httpError(404, 'Not found');
  requireDraft(getDoc(signer.document_id));
  db.transaction(() => {
    db.prepare('DELETE FROM fields WHERE signer_id = ?').run(signer.id);
    db.prepare('DELETE FROM signers WHERE id = ?').run(signer.id);
  })();
  res.json({ ok: true });
});

// ---------- Fields (admin) ----------
function fieldGeometry(body, doc, current = {}) {
  const pick = k => (body[k] !== undefined ? body[k] : current[k]);
  const g = { page: pick('page'), x: pick('x'), y: pick('y'), width: pick('width'), height: pick('height') };
  if (!Number.isInteger(g.page) || g.page < 0 || (doc.page_count != null && g.page >= doc.page_count)) {
    throw httpError(400, 'Invalid page');
  }
  for (const k of ['x', 'y', 'width', 'height']) {
    if (typeof g[k] !== 'number' || !Number.isFinite(g[k]) || g[k] < 0 || g[k] > 1) throw httpError(400, `Invalid ${k}`);
  }
  if (g.width < 0.01 || g.height < 0.005) throw httpError(400, 'Field is too small');
  g.x = Math.min(g.x, 1 - g.width);
  g.y = Math.min(g.y, 1 - g.height);
  return g;
}

app.post('/api/documents/:id/fields', requireAuth, (req, res) => {
  const doc = loadDoc(req);
  requireDraft(doc);
  const body = req.body || {};
  if (!FIELD_TYPES.includes(body.type)) throw httpError(400, 'Invalid field type');
  const signer = db.prepare('SELECT id FROM signers WHERE id = ? AND document_id = ?').get(body.signer_id, doc.id);
  if (!signer) throw httpError(400, 'Unknown signer');
  const g = fieldGeometry(body, doc);
  const id = newId();
  db.prepare(`INSERT INTO fields (id, document_id, signer_id, type, page, x, y, width, height, label)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, doc.id, signer.id, body.type, g.page, g.x, g.y, g.width, g.height, str(body.label, 100) || null);
  res.json({ id });
});

app.patch('/api/fields/:id', requireAuth, (req, res) => {
  const field = db.prepare('SELECT * FROM fields WHERE id = ?').get(req.params.id);
  if (!field) throw httpError(404, 'Not found');
  const doc = getDoc(field.document_id);
  requireDraft(doc);
  const body = req.body || {};
  const g = fieldGeometry(body, doc, field);
  const label = body.label !== undefined ? (str(body.label, 100) || null) : field.label;
  db.prepare('UPDATE fields SET page = ?, x = ?, y = ?, width = ?, height = ?, label = ? WHERE id = ?')
    .run(g.page, g.x, g.y, g.width, g.height, label, field.id);
  res.json({ ok: true });
});

app.delete('/api/fields/:id', requireAuth, (req, res) => {
  const field = db.prepare('SELECT * FROM fields WHERE id = ?').get(req.params.id);
  if (!field) throw httpError(404, 'Not found');
  requireDraft(getDoc(field.document_id));
  db.prepare('DELETE FROM fields WHERE id = ?').run(field.id);
  res.json({ ok: true });
});

// ---------- Sending ----------
async function emailSigner(doc, signer, note, ip, event) {
  const url = signUrl(signer.token);
  if (!signer.email || !mailer.isConfigured()) return { emailed: false, emailError: null };
  if (!BASE_URL) return { emailed: false, emailError: 'BASE_URL is not set on the server, so links can\'t be emailed' };
  try {
    await mailer.sendSigningRequest({ to: signer.email, signerName: signer.name, documentTitle: doc.title, signUrl: url, senderNote: note });
    logAudit(doc.id, event, `signing request to ${signer.email}`, ip);
    return { emailed: true, emailError: null };
  } catch (e) {
    logAudit(doc.id, 'email_failed', `${signer.email}: ${e.message}`, ip);
    return { emailed: false, emailError: e.message };
  }
}

app.post('/api/documents/:id/send', requireAuth, async (req, res) => {
  const doc = loadDoc(req);
  requireDraft(doc);
  const signers = getSigners(doc.id);
  if (signers.length === 0) throw httpError(400, 'Add at least one signer first');
  const counts = db.prepare('SELECT signer_id, COUNT(*) AS c FROM fields WHERE document_id = ? GROUP BY signer_id').all(doc.id);
  const withFields = new Set(counts.map(r => r.signer_id));
  const missing = signers.filter(s => !withFields.has(s.id));
  if (missing.length) {
    throw httpError(400, `Place at least one field for ${missing.map(s => s.name).join(', ')}`);
  }

  // Flip to pending before the (slow) emails go out, so a double-click can't send twice.
  const changed = db.prepare("UPDATE documents SET status = 'pending', sent_at = ? WHERE id = ? AND status = 'draft'").run(now(), doc.id);
  if (changed.changes === 0) throw httpError(409, 'This document has already been sent');
  const ip = clientIp(req);
  logAudit(doc.id, 'document_sent', `${signers.length} signer(s)`, ip);

  const note = str(req.body && req.body.note, 1000) || null;
  const links = [];
  for (const s of signers) {
    const result = await emailSigner(doc, s, note, ip, 'email_sent');
    links.push({ signer: s.name, email: s.email, url: signUrl(s.token), ...result });
  }
  res.json({ ok: true, smtpConfigured: mailer.isConfigured(), links });
});

app.post('/api/signers/:id/resend', requireAuth, async (req, res) => {
  const signer = db.prepare('SELECT * FROM signers WHERE id = ?').get(req.params.id);
  if (!signer) throw httpError(404, 'Not found');
  const doc = getDoc(signer.document_id);
  const url = signUrl(signer.token);
  if (doc.status !== 'pending') return res.status(409).json({ error: 'This document is not out for signing', url });
  if (signer.status === 'signed') return res.status(400).json({ error: 'This signer has already signed', url });
  if (!signer.email) return res.status(400).json({ error: 'This signer has no email on file', url });
  if (!mailer.isConfigured()) return res.status(400).json({ error: 'SMTP is not configured on the server', url });
  const result = await emailSigner(doc, signer, str(req.body && req.body.note, 1000) || null, clientIp(req), 'email_resent');
  if (!result.emailed) return res.status(502).json({ error: result.emailError, url });
  res.json({ ok: true, url });
});

// ---------- Public signer routes (token-based) ----------
function loadSigner(req, res, next) {
  const signer = db.prepare('SELECT * FROM signers WHERE token = ?').get(req.params.token);
  const doc = signer && getDoc(signer.document_id);
  // Links aren't live until the document is sent.
  if (!signer || !doc || doc.status === 'draft') return res.status(404).json({ error: 'Invalid link' });
  req.signer = signer;
  req.doc = doc;
  next();
}

// Checked while typing, so it has its own limit and can't use up the one for signing.
app.post('/api/sign/:token/check-text', textCheckLimiter, loadSigner, parseJson, (req, res) => {
  res.json({ warning: fontWarning([str(req.body && req.body.text, 500)]) });
});

const signRouter = express.Router({ mergeParams: true });
app.use('/api/sign/:token', publicSignLimiter, loadSigner, signRouter);

signRouter.get('/', (req, res) => {
  const { signer, doc } = req;
  if (!signer.viewed_at && doc.status === 'pending') {
    const t = now();
    db.prepare('UPDATE signers SET viewed_at = ? WHERE id = ?').run(t, signer.id);
    signer.viewed_at = t;
    logAudit(doc.id, 'signer_viewed', signer.name, clientIp(req));
  }
  const fields = db.prepare('SELECT id, type, page, x, y, width, height, label FROM fields WHERE signer_id = ? ORDER BY page, y, x').all(signer.id);
  res.json({
    document: { title: doc.title, status: doc.status },
    signer: { name: signer.name, status: signer.status, signed_at: signer.signed_at },
    fields
  });
});

signRouter.get('/file', (req, res) => {
  if (req.doc.status === 'voided') return res.status(410).json({ error: 'This document has been cancelled' });
  res.sendFile(path.join(FILES_DIR, path.basename(req.doc.original_filename)));
});

// Signers can download the finished copy too, e.g. if they gave no email address.
signRouter.get('/download', (req, res) => {
  const { doc } = req;
  const p = path.join(FILES_DIR, `completed_${doc.id}.pdf`);
  if (doc.status !== 'completed' || !fs.existsSync(p)) return res.status(404).json({ error: 'Not completed yet' });
  res.download(p, `${safeFilename(doc.title)}_signed.pdf`);
});

// Returns the value to store, or null if it isn't acceptable.
function cleanValue(field, value) {
  if (typeof value !== 'string' || isBlank(value)) return null;
  if (field.type === 'signature' || field.type === 'initials') {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!m) return null;
    const bytes = Buffer.from(m[1], 'base64');
    const png = bytes.length <= MAX_SIGNATURE_BYTES ? cleanPng(bytes) : null;
    return png && `data:image/png;base64,${png.toString('base64')}`;
  }
  return value.length <= (field.type === 'date' ? 50 : 500) ? value.trim() : null;
}

signRouter.post('/submit', express.json({ limit: '5mb' }), async (req, res) => {
  const { signer, doc } = req;
  if (signer.status === 'signed') throw httpError(400, 'You have already signed this document');
  if (doc.status !== 'pending') throw httpError(409, doc.status === 'voided' ? 'This document has been cancelled' : 'This document is no longer accepting signatures');
  const { values, consent } = req.body || {};
  if (consent !== true) throw httpError(400, 'Please agree to sign electronically');
  if (!Array.isArray(values)) throw httpError(400, 'Missing values');

  const fields = db.prepare('SELECT * FROM fields WHERE signer_id = ?').all(signer.id);
  const submitted = new Map(values.filter(v => v && typeof v === 'object').map(v => [v.field_id, v.value]));
  const clean = new Map();
  for (const f of fields) {
    const value = cleanValue(f, submitted.get(f.id));
    if (value === null) throw httpError(400, `Field "${f.label || f.type}" is missing or invalid`);
    clean.set(f.id, value);
  }

  const ip = clientIp(req);
  const signed = db.transaction(() => {
    // Re-check inside the transaction so a double submit can't sign twice.
    const r = db.prepare("UPDATE signers SET status = 'signed', signed_at = ?, signed_ip = ? WHERE id = ? AND status != 'signed'")
      .run(now(), ip, signer.id);
    if (r.changes === 0) return false;
    const setValue = db.prepare('UPDATE fields SET value = ? WHERE id = ?');
    for (const f of fields) setValue.run(clean.get(f.id), f.id);
    logAudit(doc.id, 'signer_consented', `${signer.name} agreed to sign electronically`, ip);
    logAudit(doc.id, 'signer_signed', signer.name, ip);
    return true;
  })();
  if (!signed) throw httpError(400, 'You have already signed this document');

  const remaining = db.prepare("SELECT COUNT(*) AS c FROM signers WHERE document_id = ? AND status != 'signed'").get(doc.id).c;
  let completed = false;
  if (remaining === 0) {
    try {
      await finalizeDocument(doc.id);
      completed = true;
    } catch (e) {
      // The signature itself is saved; the sender can retry completion from the dashboard.
      // (Status 409 means they cancelled it in the meantime; nothing failed.)
      if (e.status !== 409) {
        console.error(`[finalize] ${doc.id}:`, e);
        logAudit(doc.id, 'completion_failed', e.message, null);
      }
    }
  }
  res.json({ ok: true, completed });
});

// Two overlapping runs would each write a file with a different hash, so a
// second call (e.g. a double-clicked retry) joins the one in progress.
const finalizing = new Map();
function finalizeDocument(documentId) {
  if (!finalizing.has(documentId)) {
    finalizing.set(documentId, completeDocument(documentId).finally(() => finalizing.delete(documentId)));
  }
  return finalizing.get(documentId);
}

async function completeDocument(documentId) {
  const doc = getDoc(documentId);
  const signers = getSigners(documentId);
  const fields = getFields(documentId);
  const completedAt = now();

  const srcBytes = fs.readFileSync(path.join(FILES_DIR, path.basename(doc.original_filename)));
  let fonts = fontstore.currentFonts();
  let fontProblem = null;
  const build = async () => Buffer.from(await buildSignedPdf({ srcBytes, doc, signers, fields, completedAt, fonts }));
  const finalBytes = await build().catch(e => {
    // A faulty added font mustn't stop a document from completing.
    const builtIn = fontstore.currentFonts({ withAdded: false });
    if (JSON.stringify(builtIn) === JSON.stringify(fonts)) throw e;
    console.error(`[fonts] ${documentId}: retrying without the added fonts:`, e);
    fonts = builtIn;
    fontProblem = 'An added font didn\'t work, so only the built-in fonts were used.';
    return build();
  });
  const hash = sha256(finalBytes);
  const typed = fields.filter(f => f.type === 'text' || f.type === 'date').map(f => f.value || '');
  const fontNote = [fontProblem, fontWarning([doc.title, ...signers.map(s => s.name), ...typed], fonts)].filter(Boolean).join(' ');

  const outPath = path.join(FILES_DIR, `completed_${documentId}.pdf`);
  const tmpPath = `${outPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, finalBytes);
    db.transaction(() => {
      // The sender may have cancelled or deleted it while the PDF was being built.
      const r = db.prepare("UPDATE documents SET status = 'completed', completed_at = ?, completed_sha256 = ? WHERE id = ? AND status = 'pending'")
        .run(completedAt, hash, documentId);
      if (r.changes === 0) throw httpError(409, 'This document is no longer awaiting completion');
      logAudit(documentId, 'document_completed', `sha256:${hash}`, null);
      if (fontNote) logAudit(documentId, 'font_missing', fontNote, null);
      fs.renameSync(tmpPath, outPath);
    })();
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }

  // Not awaited: the last signer shouldn't have to wait for everyone's email.
  const job = sendCompletionEmails(doc, signers, finalBytes)
    .catch(e => console.error(`[mailer] ${documentId}:`, e))
    .finally(() => emailJobs.delete(job));
  emailJobs.add(job);
}

const emailJobs = new Set(); // shutdown waits for these
async function sendCompletionEmails(doc, signers, content) {
  if (!mailer.isConfigured()) return;
  const recipients = signers.filter(s => s.email).map(s => ({ email: s.email, name: s.name }));
  const notify = config.NOTIFY_EMAIL;
  if (notify && !recipients.some(r => r.email.toLowerCase() === notify.toLowerCase())) recipients.push({ email: notify, name: 'there' });
  for (const r of recipients) {
    try {
      await mailer.sendCompletionCopy({
        to: r.email,
        signerName: r.name,
        documentTitle: doc.title,
        downloadNote: 'A copy of the fully signed document is attached.',
        attachment: { filename: `${safeFilename(doc.title)}_signed.pdf`, content }
      });
      logAudit(doc.id, 'completion_email_sent', r.email, null);
    } catch (e) {
      logAudit(doc.id, 'completion_email_failed', `${r.email}: ${e.message}`, null);
    }
  }
}

// ---------- Static frontend ----------
// PDF.js is served from the installed npm package, so signers' browsers never
// touch a third-party CDN. The URLs carry no version, so browsers must check
// for changes: after an upgrade, a mix of old and new files doesn't work.
for (const dir of ['build', 'cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  app.use(`/vendor/pdfjs/${dir}`, express.static(path.join(PDFJS_DIR, dir)));
}
app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'), err => {
    if (err && !res.headersSent) res.send('Not found');
  });
});

// Every error becomes a JSON response the frontend can show, instead of an
// HTML stack trace.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  let status = err.status || err.statusCode || 500;
  let message = err.expose ? err.message : 'Something went wrong';
  if (err instanceof multer.MulterError) {
    status = 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? `File is too large (max ${config.MAX_UPLOAD_MB} MB)` : err.message;
  } else if (err.type === 'entity.too.large') {
    message = 'Request is too large';
  }
  if (status >= 500) console.error(err);
  if (res.headersSent) return next(err);
  res.status(status).json({ error: message });
});

const server = app.listen(config.PORT, err => {
  if (err) {
    console.error(`[server] Could not listen on port ${config.PORT}: ${err.message}`);
    process.exit(1);
  }
  console.log(`LiteSign listening on port ${config.PORT}`);
  if (!BASE_URL) console.warn('[config] BASE_URL is not set; signing links will be relative and won\'t work in emails.');
});

function shutdown() {
  server.close(async () => {
    await Promise.all(emailJobs);
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 9000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
