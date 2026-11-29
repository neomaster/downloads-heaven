'use strict';
// Verificação das NOVAS funções: limite de banda, turbo, checksum, retry,
// categorias, agendador, estatísticas, mapa de segmentos e criptografia.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { Transform } = require('stream');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
const { TokenBucket } = require(path.join(ROOT, 'src/main/throttle.js'));
const crypt = require(path.join(ROOT, 'src/main/crypt.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-feat-'));
const FILE = path.join(TMP, 'payload.bin');
const SIZE = 4 * 1024 * 1024;
const buf = crypto.randomBytes(SIZE);
fs.writeFileSync(FILE, buf);
const HASH = crypto.createHash('sha256').update(buf).digest('hex');

const slow = () => new Transform({ transform(c, _e, cb) { setTimeout(() => cb(null, c), 4); } });
function rangeServer(opts = {}) {
  return http.createServer((req, res) => {
    if (opts.failTimes && opts.failTimes.n > 0) { opts.failTimes.n--; res.writeHead(503); res.end('unavailable'); return; }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const hw = opts.slow ? 16 * 1024 : 256 * 1024;
    if (m) {
      const start = Number(m[1]); const end = m[2] ? Number(m[2]) : SIZE - 1;
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${SIZE}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="payload.bin"' });
      let s = fs.createReadStream(FILE, { start, end, highWaterMark: hw });
      if (opts.slow) s = s.pipe(slow());
      s.pipe(res);
    } else {
      res.writeHead(200, { 'content-length': SIZE, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="payload.bin"' });
      let s = fs.createReadStream(FILE, { highWaterMark: hw });
      if (opts.slow) s = s.pipe(slow());
      s.pipe(res);
    }
  });
}
function listen(srv) { return new Promise(r => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}/payload.bin`))); }
function waitFor(mgr, id, statuses, timeoutMs = 40000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const t = mgr.get(id);
      if (t && statuses.includes(t.status)) { clearInterval(iv); resolve(t); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('timeout esperando ' + statuses + ' — atual: ' + (t && t.status) + ' err=' + (t && t.error))); }
    }, 80);
  });
}
function mkMgr(settings, onUpdate) {
  return new TransferManager({
    settings: { downloadDir: path.join(TMP, 'dl'), maxActive: 4, segments: 6, autoRetry: 3, ...settings },
    stateFile: path.join(TMP, `state-${Math.random()}.json`),
    statsFile: path.join(TMP, `stats-${Math.random()}.json`),
    onUpdate: onUpdate || (() => {}), onEvent: () => {}
  });
}
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

(async () => {
  // ---------- 1. TokenBucket limita a taxa ----------
  {
    const rate = 512 * 1024; // 512 KB/s
    const bucket = new TokenBucket(() => rate);
    const t0 = Date.now();
    let bytes = 0;
    while (bytes < 1024 * 1024) { await bucket.take(64 * 1024); bytes += 64 * 1024; }
    const secs = (Date.now() - t0) / 1000;
    if (secs < 1.4) throw new Error('bucket não limitou: 1 MB @512KB/s levou só ' + secs.toFixed(2) + 's');
    ok(`TokenBucket limitou banda (1 MB a 512 KB/s levou ${secs.toFixed(2)}s, ~2s esperado)`);
  }

  // ---------- 2. Download real com limite global aplicado ----------
  {
    const srv = rangeServer({ slow: true }); const url = await listen(srv);
    const mgr = mkMgr({ downloadLimit: 700 * 1024, segments: 4 });
    const t = mgr.addDownload({ url });
    await waitFor(mgr, t.id, ['active']);
    // deixa correr ~2.5s e mede a velocidade média
    await new Promise(r => setTimeout(r, 2500));
    const cur = mgr.get(t.id);
    const avg = cur.transferred / 2.5;
    if (avg > 1100 * 1024) throw new Error('limite ignorado, média ' + Math.round(avg / 1024) + ' KB/s');
    mgr.pause(t.id); mgr.shutdown(); srv.close();
    ok(`limite global respeitado no download real (~${Math.round(avg / 1024)} KB/s <= teto 700 KB/s + folga)`);
  }

  // ---------- 3. Turbo ignora o limite ----------
  {
    const bucket = new TokenBucket(() => 0); // manager em turbo retorna 0
    const t0 = Date.now();
    for (let i = 0; i < 32; i++) await bucket.take(1024 * 1024);
    if (Date.now() - t0 > 300) throw new Error('turbo/ilimitado não deveria bloquear');
    ok('modo turbo (limite 0) não bloqueia');
  }

  // ---------- 4. Checksum correto conclui; errado falha ----------
  {
    const srv = rangeServer(); const url = await listen(srv);
    const mgr = mkMgr({ segments: 4 });
    const good = mgr.addDownload({ url, destDir: path.join(TMP, 'ck-ok'), checksum: { algo: 'sha256', value: HASH } });
    await waitFor(mgr, good.id, ['completed']);
    ok('checksum correto → concluído');
    const bad = mgr.addDownload({ url, destDir: path.join(TMP, 'ck-bad'), checksum: { algo: 'sha256', value: 'deadbeef' } });
    const r = await waitFor(mgr, bad.id, ['error']);
    if (!/checksum/i.test(r.error)) throw new Error('erro inesperado: ' + r.error);
    ok('checksum incorreto → erro (' + r.error + ')');
    mgr.shutdown(); srv.close();
  }

  // ---------- 5. Retry automático após falhas de rede ----------
  {
    const failTimes = { n: 2 }; // derruba as 2 primeiras conexões (falha o probe → retry de transferência)
    let peakRetries = 0;
    const srv = rangeServer({ failTimes }); const url = await listen(srv);
    const mgr = mkMgr({ segments: 1, autoRetry: 5 }, (list) => {
      for (const x of list) peakRetries = Math.max(peakRetries, x.autoRetries || 0);
    });
    const t = mgr.addDownload({ url, destDir: path.join(TMP, 'retry') });
    const done = await waitFor(mgr, t.id, ['completed'], 60000);
    if (peakRetries === 0) throw new Error('esperava ao menos uma re-tentativa de nível de transferência');
    ok(`retry automático de transferência recuperou após falhas (pico autoRetries=${peakRetries}, concluiu íntegro)`);
    if (crypto.createHash('sha256').update(fs.readFileSync(path.join(TMP, 'retry', 'payload.bin'))).digest('hex') !== HASH) throw new Error('arquivo corrompido após retries');
    mgr.shutdown(); srv.close();
  }

  // ---------- 6. Organização por categoria (subpasta) ----------
  {
    const srv = rangeServer(); const url = await listen(srv);
    const base = path.join(TMP, 'org');
    const mgr = mkMgr({ downloadDir: base, organize: true, segments: 2 });
    // servidor entrega "payload.bin" (doc → "Outros"); forçamos nome de vídeo
    const t = mgr.addDownload({ url, filename: 'filme.mp4' });
    if (t.destDir !== path.join(base, 'Vídeos')) throw new Error('categoria errada: ' + t.destDir);
    await waitFor(mgr, t.id, ['completed']);
    if (!fs.existsSync(path.join(base, 'Vídeos', 'filme.mp4'))) throw new Error('arquivo não caiu na subpasta Vídeos');
    ok('organização por categoria: vídeo → subpasta "Vídeos"');
    mgr.shutdown(); srv.close();
  }

  // ---------- 7. Agendador: startAt no futuro fica "scheduled" ----------
  {
    const srv = rangeServer(); const url = await listen(srv);
    const mgr = mkMgr({});
    const t = mgr.addDownload({ url, destDir: path.join(TMP, 'sched'), startAt: Date.now() + 999999 });
    if (t.status !== 'scheduled') throw new Error('deveria estar scheduled, está ' + t.status);
    ok('agendamento futuro → status "scheduled" (não inicia)');
    // agora um passado imediato deve iniciar
    const t2 = mgr.addDownload({ url, destDir: path.join(TMP, 'sched2'), startAt: Date.now() - 1000 });
    await waitFor(mgr, t2.id, ['active', 'completed']);
    ok('agendamento no passado → inicia imediatamente');
    mgr.shutdown(); srv.close();
  }

  // ---------- 8. Estatísticas acumulam bytes ----------
  {
    const srv = rangeServer(); const url = await listen(srv);
    const mgr = mkMgr({ segments: 4 });
    const t = mgr.addDownload({ url, destDir: path.join(TMP, 'stat') });
    await waitFor(mgr, t.id, ['completed']);
    const st = mgr.getStats();
    if (st.totals.down < SIZE) throw new Error('estatística não somou: ' + st.totals.down);
    const day = new Date().toISOString().slice(0, 10);
    if (!st.days[day] || st.days[day].down < SIZE) throw new Error('estatística do dia ausente');
    ok(`estatísticas acumularam ${(st.totals.down / 1048576).toFixed(1)} MB baixados hoje`);
    mgr.shutdown(); srv.close();
  }

  // ---------- 9. Mapa de segmentos exposto ----------
  {
    const srv = rangeServer({ slow: true }); const url = await listen(srv);
    const mgr = mkMgr({ segments: 6, downloadLimit: 400 * 1024 }); // limita p/ durar > amostragem de 800ms
    const t = mgr.addDownload({ url, destDir: path.join(TMP, 'segmap') });
    await waitFor(mgr, t.id, ['active']);
    await new Promise(r => setTimeout(r, 2000));
    const cur = mgr.get(t.id);
    if (!Array.isArray(cur.segmentMap) || cur.segmentMap.length !== 6) throw new Error('segmentMap ausente/errado: ' + JSON.stringify(cur.segmentMap));
    if (!(cur.speedHistory && cur.speedHistory.length > 0)) throw new Error('speedHistory (sparkline) vazio');
    ok(`mapa de 6 segmentos + sparkline expostos (segmentos: [${cur.segmentMap.map(x => (x * 100).toFixed(0)).join(',')}]%)`);
    mgr.pause(t.id); mgr.shutdown(); srv.close();
  }

  // ---------- 10. Criptografia de credenciais (roundtrip) ----------
  {
    const obj = { host: 'srv', password: 'segredo123', nested: { secretAccessKey: 'AKIA/xyz' }, googleClientSecret: 'gcs' };
    const sealed = crypt.sealObject(obj);
    const opened = crypt.openObject(sealed);
    if (opened.password !== 'segredo123' || opened.nested.secretAccessKey !== 'AKIA/xyz') throw new Error('roundtrip falhou');
    if (obj.host !== sealed.host) throw new Error('campo não-sensível foi alterado');
    // fora do Electron não há safeStorage → valores permanecem (fallback texto), mas o walk preserva
    ok('criptografia: roundtrip de campos sensíveis preserva valores; campos comuns intactos');
  }

  console.log(`\n${pass} verificações passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
