'use strict';
// Teste de fumaça do Downloads Heaven: motor HTTP segmentado + TransferManager + Metalink parser

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
const { parseMetalink } = require(path.join(ROOT, 'src/main/protocols/metalink.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-test-'));
const FILE = path.join(TMP, 'payload.bin');
const SIZE = 5 * 1024 * 1024;

// arquivo de 5 MB pseudo-aleatório
const buf = crypto.randomBytes(SIZE);
fs.writeFileSync(FILE, buf);
const expectedHash = crypto.createHash('sha256').update(buf).digest('hex');

// servidor HTTP com suporte a Range
const server = http.createServer((req, res) => {
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : SIZE - 1;
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': end - start + 1,
      'accept-ranges': 'bytes',
      'content-disposition': 'attachment; filename="payload.bin"'
    });
    fs.createReadStream(FILE, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'content-length': SIZE, 'accept-ranges': 'bytes' });
    fs.createReadStream(FILE).pipe(res);
  }
});

function waitFor(mgr, id, statuses, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const t = mgr.get(id);
      if (t && statuses.includes(t.status)) { clearInterval(iv); resolve(t); }
      else if (t && t.status === 'error') { clearInterval(iv); reject(new Error('transferência com erro: ' + t.error)); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('timeout esperando ' + statuses + ' (status atual: ' + (t && t.status) + ')')); }
    }, 100);
  });
}

(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/payload.bin`;
  const destDir = path.join(TMP, 'downloads');

  const mgr = new TransferManager({
    settings: { downloadDir: destDir, maxActive: 4, segments: 6, preferHttp3: false, seedAfterDone: false },
    stateFile: path.join(TMP, 'state.json'),
    onUpdate: () => {}
  });

  // --- Teste 1: download segmentado completo ---
  const t1 = mgr.addDownload({ url, segments: 6 });
  await waitFor(mgr, t1.id, ['completed']);
  const got = fs.readFileSync(path.join(destDir, 'payload.bin'));
  const gotHash = crypto.createHash('sha256').update(got).digest('hex');
  if (gotHash !== expectedHash) throw new Error('TESTE 1 FALHOU: checksum divergente');
  if (fs.existsSync(path.join(destDir, 'payload.bin.dh.json'))) throw new Error('TESTE 1: meta não foi removida');
  console.log('TESTE 1 OK — download segmentado (6 conexões), sha256 confere');

  // --- Teste 2: pausa e retomada (servidor com velocidade limitada) ---
  const { Transform } = require('stream');
  const slow = () => new Transform({
    transform(chunk, _e, cb) { setTimeout(() => cb(null, chunk), 8); }
  });
  const slowServer = http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : SIZE - 1;
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${SIZE}`,
        'content-length': end - start + 1,
        'accept-ranges': 'bytes'
      });
      fs.createReadStream(FILE, { start, end, highWaterMark: 16 * 1024 }).pipe(slow()).pipe(res);
    } else {
      res.writeHead(200, { 'content-length': SIZE, 'accept-ranges': 'bytes' });
      fs.createReadStream(FILE, { highWaterMark: 16 * 1024 }).pipe(slow()).pipe(res);
    }
  });
  await new Promise(r => slowServer.listen(0, '127.0.0.1', r));
  const destDir2 = path.join(TMP, 'downloads2');
  const t2 = mgr.addDownload({ url: `http://127.0.0.1:${slowServer.address().port}/payload.bin`, destDir: destDir2, segments: 4 });
  // espera transferir algo antes de pausar
  await new Promise((r, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (mgr.get(t2.id).transferred > 100 * 1024) { clearInterval(iv); r(); }
      else if (Date.now() - t0 > 20000) { clearInterval(iv); rej(new Error('nada transferido no servidor lento')); }
    }, 20);
  });
  mgr.pause(t2.id);
  await waitFor(mgr, t2.id, ['paused'], 10000);
  const partial = mgr.get(t2.id).transferred;
  console.log('  pausado com', (partial / 1024 / 1024).toFixed(2), 'MB');
  if (!fs.existsSync(path.join(destDir2, 'payload.bin.dh.json'))) throw new Error('TESTE 2: meta de retomada ausente');
  mgr.resume(t2.id);
  await waitFor(mgr, t2.id, ['completed']);
  const got2 = fs.readFileSync(path.join(destDir2, 'payload.bin'));
  if (crypto.createHash('sha256').update(got2).digest('hex') !== expectedHash) throw new Error('TESTE 2 FALHOU: checksum após retomada');
  console.log('TESTE 2 OK — pausa e retomada preservam integridade');
  slowServer.close();

  // --- Teste 3: parser de Metalink ---
  const ml = parseMetalink(`<?xml version="1.0"?>
    <metalink xmlns="urn:ietf:params:xml:ns:metalink">
      <file name="ubuntu.iso">
        <size>123456</size>
        <hash type="sha-256">abc123</hash>
        <url priority="2">https://mirror2.example.com/ubuntu.iso</url>
        <url priority="1">https://mirror1.example.com/ubuntu.iso</url>
        <url priority="3">ftp://old.example.com/ubuntu.iso</url>
      </file>
    </metalink>`);
  if (ml.name !== 'ubuntu.iso' || ml.size !== 123456) throw new Error('TESTE 3: metadados errados');
  if (ml.urls[0] !== 'https://mirror1.example.com/ubuntu.iso' || ml.urls.length !== 2) throw new Error('TESTE 3: ordenação/filtragem de espelhos errada: ' + JSON.stringify(ml.urls));
  if (ml.hashes.sha256 !== 'abc123') throw new Error('TESTE 3: hash não extraído');
  console.log('TESTE 3 OK — parser Metalink (prioridade, filtro HTTP, checksum)');

  // --- Teste 4: fallback sem Range (stream único) ---
  const noRange = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': SIZE });
    fs.createReadStream(FILE).pipe(res);
  });
  await new Promise(r => noRange.listen(0, '127.0.0.1', r));
  const destDir3 = path.join(TMP, 'downloads3');
  const t4 = mgr.addDownload({ url: `http://127.0.0.1:${noRange.address().port}/payload.bin`, destDir: destDir3 });
  await waitFor(mgr, t4.id, ['completed']);
  const got4 = fs.readFileSync(path.join(destDir3, 'payload.bin'));
  if (crypto.createHash('sha256').update(got4).digest('hex') !== expectedHash) throw new Error('TESTE 4 FALHOU: checksum stream único');
  console.log('TESTE 4 OK — servidor sem Range cai para stream único');
  noRange.close();

  mgr.shutdown();
  server.close();
  console.log('\nTODOS OS TESTES PASSARAM ✔');
  process.exit(0);
})().catch(err => { console.error('FALHA:', err); process.exit(1); });
