// End-to-end API tests: start a real server against a throwaway data
// directory and walk a document from upload to completion.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');
const { cleanPng } = require('../server/png');
const { buildSignedPdf } = require('../server/stamp');

const PORT = 38000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'correct-horse-battery';
// 1x1 transparent PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

let server, dataDir, cookie = '';

async function api(method, url, body, { auth = true, headers = {} } = {}) {
  const opts = { method, headers: { ...headers } };
  if (auth && cookie) opts.headers.cookie = cookie;
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && auth) cookie = setCookie.split(';')[0];
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data };
}

async function makePdf(pages = 2) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) pdf.addPage().drawText(`Page ${i + 1}`, { x: 50, y: 700, font, size: 20 });
  return Buffer.from(await pdf.save());
}

async function uploadPdf(bytes, title = 'Test NDA', filename = 'test.pdf') {
  const fd = new FormData();
  fd.append('title', title);
  fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
  return api('POST', '/api/documents', fd);
}

async function startServer(password, env = {}) {
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
    env: { ...process.env, PORT, DATA_DIR: dataDir, ADMIN_PASSWORD: password, BASE_URL: BASE, TRUST_PROXY: '0', SMTP_HOST: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/healthz')).ok) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start:\n' + log);
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litesign-test-'));
  await startServer(PASSWORD);
});

after(() => {
  server.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('refuses to start without a real admin password', async () => {
  for (const pw of ['', 'changeme']) {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'server.js')], {
      env: { ...process.env, PORT: PORT + 1, DATA_DIR: dataDir, ADMIN_PASSWORD: pw }, stdio: 'ignore'
    });
    const code = await new Promise(r => p.on('exit', r));
    assert.equal(code, 1);
  }
});

test('admin API requires login', async () => {
  assert.equal((await api('GET', '/api/documents', undefined, { auth: false })).status, 401);
  assert.equal((await api('POST', '/api/login', { password: 'nope' }, { auth: false })).status, 401);
  const r = await api('POST', '/api/login', { password: PASSWORD });
  assert.equal(r.status, 200);
  assert.ok(cookie.startsWith('litesign.sid='));
  assert.equal((await api('GET', '/api/documents')).status, 200);
});

test('rejects cross-origin state changes', async () => {
  const r = await api('POST', '/api/documents/x/send', {}, { headers: { origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
});

test('rejects non-PDF and broken uploads with a JSON error', async () => {
  const notPdf = await uploadPdf(Buffer.from('hello world'));
  assert.equal(notPdf.status, 400);
  assert.match(notPdf.data.error, /not a PDF/);
  const broken = await uploadPdf(Buffer.from('%PDF-1.7\ngarbage'));
  assert.equal(broken.status, 400);
  assert.match(broken.data.error, /could not be read/);
  // Rejected uploads don't leave files behind.
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'files')), []);
});

test('full signing flow', async () => {
  const up = await uploadPdf(await makePdf(2));
  assert.equal(up.status, 200);
  const docId = up.data.id;

  // Signers and fields
  const alice = (await api('POST', `/api/documents/${docId}/signers`, { name: 'Alice Łukasiewicz', email: 'alice@example.com' })).data.id;
  const bob = (await api('POST', `/api/documents/${docId}/signers`, { name: 'Bob', email: '' })).data.id;
  assert.equal((await api('POST', `/api/documents/${docId}/signers`, { name: 'X', email: 'not-an-email' })).status, 400);

  const field = (signer_id, type, page, x, y) =>
    api('POST', `/api/documents/${docId}/fields`, { signer_id, type, page, x, y, width: 0.2, height: 0.05, label: type });
  assert.equal((await field(alice, 'signature', 5, 0.1, 0.1)).status, 400, 'page out of range');
  assert.equal((await field(alice, 'bogus', 0, 0.1, 0.1)).status, 400, 'bad type');
  assert.equal((await field('nope', 'signature', 0, 0.1, 0.1)).status, 400, 'unknown signer');

  const aSig = (await field(alice, 'signature', 0, 0.1, 0.7)).data.id;
  const aText = (await field(alice, 'text', 1, 0.1, 0.2)).data.id;

  // Can't send while Bob has no fields
  const early = await api('POST', `/api/documents/${docId}/send`, {});
  assert.equal(early.status, 400);
  assert.match(early.data.error, /Bob/);

  const bDate = (await field(bob, 'date', 1, 0.5, 0.5)).data.id;
  assert.equal((await api('PATCH', `/api/fields/${bDate}`, { x: 0.6, y: 0.6 })).status, 200);
  assert.equal((await api('PATCH', `/api/fields/${bDate}`, { x: 2 })).status, 400);

  // Links aren't live before sending
  const docBefore = (await api('GET', `/api/documents/${docId}`)).data;
  const tokenOf = id => docBefore.signers.find(s => s.id === id).token;
  assert.equal((await api('GET', `/api/sign/${tokenOf(alice)}`, undefined, { auth: false })).status, 404);

  const sent = await api('POST', `/api/documents/${docId}/send`, { note: 'Please sign' });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.links.length, 2);
  assert.ok(sent.data.links[0].url.startsWith(`${BASE}/sign.html?token=`));

  // Sent documents are locked
  assert.equal((await api('POST', `/api/documents/${docId}/send`, {})).status, 409);
  assert.equal((await field(alice, 'text', 0, 0.3, 0.3)).status, 409);
  assert.equal((await api('DELETE', `/api/fields/${aSig}`)).status, 409);
  assert.equal((await api('DELETE', `/api/signers/${bob}`)).status, 409);

  // Alice signs
  const aTok = tokenOf(alice);
  const view = await api('GET', `/api/sign/${aTok}`, undefined, { auth: false });
  assert.equal(view.status, 200);
  assert.equal(view.data.fields.length, 2);
  assert.equal(view.data.fields[0].value, undefined, 'signer view does not leak values');
  const file = await api('GET', `/api/sign/${aTok}/file`, undefined, { auth: false });
  assert.equal(file.data.subarray(0, 5).toString(), '%PDF-');

  const submit = (token, body) => api('POST', `/api/sign/${token}/submit`, body, { auth: false });
  const aliceValues = [{ field_id: aSig, value: PNG }, { field_id: aText, value: 'Zażółć gęślą jaźń 🙂 ACME Ltd' }];
  assert.equal((await submit(aTok, { values: aliceValues })).status, 400, 'consent required');
  assert.equal((await submit(aTok, { values: [{ field_id: aSig, value: 'data:image/png;base64,AAAA' }, aliceValues[1]], consent: true })).status, 400, 'bad png');
  // Spoofed X-Forwarded-For must not land in the audit log (TRUST_PROXY=0 here)
  const aRes = await api('POST', `/api/sign/${aTok}/submit`, { values: aliceValues, consent: true }, { auth: false, headers: { 'x-forwarded-for': '6.6.6.6' } });
  assert.equal(aRes.status, 200);
  assert.equal(aRes.data.completed, false);
  assert.equal((await submit(aTok, { values: aliceValues, consent: true })).status, 400, 'no double signing');

  // Bob signs, document completes
  const bRes = await submit(tokenOf(bob), { values: [{ field_id: bDate, value: '2026-10-26' }], consent: true });
  assert.equal(bRes.status, 200);
  assert.equal(bRes.data.completed, true);

  const done = (await api('GET', `/api/documents/${docId}`)).data;
  assert.equal(done.status, 'completed');
  assert.match(done.completed_sha256, /^[0-9a-f]{64}$/);

  const signed = await api('GET', `/api/documents/${docId}/download`);
  assert.equal(signed.status, 200);
  const pdf = await PDFDocument.load(signed.data);
  assert.equal(pdf.getPageCount(), 3, 'original 2 pages + certificate');

  const signerCopy = await api('GET', `/api/sign/${aTok}/download`, undefined, { auth: false });
  assert.equal(signerCopy.status, 200);
  assert.ok(signerCopy.data.equals(signed.data));

  const audit = (await api('GET', `/api/documents/${docId}/audit`)).data;
  const events = audit.map(a => a.event);
  for (const e of ['document_created', 'document_sent', 'signer_viewed', 'signer_consented', 'signer_signed', 'document_completed']) {
    assert.ok(events.includes(e), `audit has ${e}`);
  }
  assert.ok(!audit.some(a => a.ip === '6.6.6.6'), 'spoofed IP not trusted');
});

test('voiding a document kills its links', async () => {
  const docId = (await uploadPdf(await makePdf(1), 'To void')).data.id;
  const s = (await api('POST', `/api/documents/${docId}/signers`, { name: 'Carol' })).data.id;
  const f = (await api('POST', `/api/documents/${docId}/fields`, { signer_id: s, type: 'text', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.04 })).data.id;
  await api('POST', `/api/documents/${docId}/send`, {});
  const token = (await api('GET', `/api/documents/${docId}`)).data.signers[0].token;

  assert.equal((await api('POST', `/api/documents/${docId}/void`, { reason: 'wrong version' })).status, 200);
  const view = await api('GET', `/api/sign/${token}`, undefined, { auth: false });
  assert.equal(view.data.document.status, 'voided');
  assert.equal((await api('GET', `/api/sign/${token}/file`, undefined, { auth: false })).status, 410);
  const r = await api('POST', `/api/sign/${token}/submit`, { values: [{ field_id: f, value: 'hi' }], consent: true }, { auth: false });
  assert.equal(r.status, 409);

  assert.equal((await api('DELETE', `/api/documents/${docId}`)).status, 200);
  assert.equal((await api('GET', `/api/documents/${docId}`)).status, 404);
});

test('non-English file names survive as titles and download names', async () => {
  const docId = (await uploadPdf(await makePdf(1), '', 'Umowa Zażółć.pdf')).data.id;
  assert.equal((await api('GET', `/api/documents/${docId}`)).data.title, 'Umowa Zażółć');
  const s = (await api('POST', `/api/documents/${docId}/signers`, { name: 'Dan' })).data.id;
  const f = (await api('POST', `/api/documents/${docId}/fields`, { signer_id: s, type: 'signature', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.04 })).data.id;
  await api('POST', `/api/documents/${docId}/send`, {});
  const token = (await api('GET', `/api/documents/${docId}`)).data.signers[0].token;
  const submit = value => api('POST', `/api/sign/${token}/submit`, { values: [{ field_id: f, value }], consent: true }, { auth: false });

  // Right first bytes, broken image: must be refused, or the document could never complete.
  const broken = Buffer.concat([Buffer.from(PNG.split(',')[1], 'base64').subarray(0, 8), Buffer.alloc(40)]);
  assert.equal((await submit(`data:image/png;base64,${broken.toString('base64')}`)).status, 400);
  assert.equal((await submit(PNG)).data.completed, true);

  const res = await fetch(`${BASE}/api/sign/${token}/download`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(decodeURIComponent(res.headers.get('content-disposition')).includes('Umowa Zażółć_signed.pdf'));
  await res.arrayBuffer();
});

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

test('sessions survive a logout/login cycle and logout works', async () => {
  assert.equal((await api('POST', '/api/logout')).status, 200);
  assert.equal((await api('GET', '/api/documents')).status, 401);
  await api('POST', '/api/login', { password: PASSWORD });
  assert.equal((await api('GET', '/api/documents')).status, 200);
});

test('changing the admin password ends existing sessions', async () => {
  server.kill();
  await new Promise(r => server.on('exit', r));
  await startServer(PASSWORD);
  assert.equal((await api('GET', '/api/documents')).status, 200, 'a plain restart keeps you logged in');
  server.kill();
  await new Promise(r => server.on('exit', r));
  await startServer('a-different-password');
  assert.equal((await api('GET', '/api/documents')).status, 401);
});

test('the finished PDF is emailed to signers and NOTIFY_EMAIL, even while shutting down', async () => {
  const mails = [];
  const smtp = net.createServer(sock => {
    let buf = '', inData = false;
    sock.on('error', () => {});
    sock.write('220 test\r\n');
    sock.on('data', d => {
      buf += d;
      if (inData) {
        if (!buf.endsWith('\r\n.\r\n')) return;
        mails.push(buf);
        buf = '';
        inData = false;
        setTimeout(() => sock.write('250 ok\r\n'), 200); // slow enough to be interrupted
        return;
      }
      if (!buf.endsWith('\r\n')) return;
      const command = buf.slice(0, 4).toUpperCase();
      buf = '';
      if (command === 'DATA') inData = true;
      sock.write(inData ? '354 go\r\n' : command === 'QUIT' ? '221 bye\r\n' : '250 ok\r\n');
    });
  });
  await new Promise(r => smtp.listen(0, '127.0.0.1', r));
  try {
    server.kill();
    await new Promise(r => server.on('exit', r));
    await startServer(PASSWORD, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_FROM: 'app@example.com', NOTIFY_EMAIL: 'owner@example.com' });
    await api('POST', '/api/login', { password: PASSWORD });

    const docId = (await uploadPdf(await makePdf(1), 'Mailed')).data.id;
    const s = (await api('POST', `/api/documents/${docId}/signers`, { name: 'Eve', email: 'eve@example.com' })).data.id;
    const f = (await api('POST', `/api/documents/${docId}/fields`, { signer_id: s, type: 'text', page: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.04 })).data.id;
    const sent = await api('POST', `/api/documents/${docId}/send`, {});
    assert.equal(sent.data.links[0].emailed, true);
    const token = new URL(sent.data.links[0].url).searchParams.get('token');
    const r = await api('POST', `/api/sign/${token}/submit`, { values: [{ field_id: f, value: 'Eve' }], consent: true }, { auth: false });
    assert.equal(r.data.completed, true);

    server.kill();
    await new Promise(r2 => server.on('exit', r2));
    const to = mails.map(m => /^To: (.*)$/m.exec(m)[1].trim());
    assert.deepEqual(to, ['eve@example.com', 'eve@example.com', 'owner@example.com']);
    assert.ok(mails[2].includes('Mailed_signed.pdf'));
  } finally { smtp.close(); }
});
