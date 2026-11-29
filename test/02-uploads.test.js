'use strict';
// Teste do upload HTTP (multipart e PUT) do Downloads Heaven

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-up-'));
const FILE = path.join(TMP, 'enviar.bin');
const SIZE = 2 * 1024 * 1024;
const buf = crypto.randomBytes(SIZE);
fs.writeFileSync(FILE, buf);
const expectedHash = crypto.createHash('sha256').update(buf).digest('hex');

let received = {};
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', d => chunks.push(d));
  req.on('end', () => {
    received[req.method] = Buffer.concat(chunks);
    res.writeHead(200);
    res.end('ok');
  });
});

function waitFor(mgr, id, statuses, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const t = mgr.get(id);
      if (t && statuses.includes(t.status)) { clearInterval(iv); resolve(t); }
      else if (t && t.status === 'error') { clearInterval(iv); reject(new Error(t.error)); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('timeout')); }
    }, 100);
  });
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const mgr = new TransferManager({
    settings: { downloadDir: TMP, maxActive: 4, segments: 4 },
    stateFile: path.join(TMP, 'state.json'),
    onUpdate: () => {}
  });

  // multipart POST
  const t1 = mgr.addUpload({ filePath: FILE, protocol: 'http', target: { url: base + '/up', method: 'POST', fieldName: 'file' } });
  await waitFor(mgr, t1.id, ['completed']);
  const body = received.POST.toString('latin1');
  if (!body.includes('filename="enviar.bin"')) throw new Error('multipart sem filename');
  const start = received.POST.indexOf(Buffer.from('\r\n\r\n')) + 4;
  const end = received.POST.lastIndexOf(Buffer.from('\r\n--'));
  const payload = received.POST.slice(start, end);
  if (crypto.createHash('sha256').update(payload).digest('hex') !== expectedHash) throw new Error('multipart: payload corrompido');
  console.log('UPLOAD 1 OK — POST multipart/form-data íntegro');

  // PUT direto
  const t2 = mgr.addUpload({ filePath: FILE, protocol: 'http', target: { url: base + '/put', method: 'PUT' } });
  await waitFor(mgr, t2.id, ['completed']);
  if (crypto.createHash('sha256').update(received.PUT).digest('hex') !== expectedHash) throw new Error('PUT: payload corrompido');
  console.log('UPLOAD 2 OK — PUT direto íntegro');

  mgr.shutdown();
  server.close();
  console.log('\nUPLOADS OK ✔');
  process.exit(0);
})().catch(err => { console.error('FALHA:', err); process.exit(1); });
