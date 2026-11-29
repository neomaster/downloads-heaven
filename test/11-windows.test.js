'use strict';
// Verifica: limite por transferência, espaço em disco, Não Perturbe, parsing de
// argumentos de lançamento (Jump List/Explorer), comparação de versão e a
// configuração de build do Windows (WCO, fileAssociations, NSIS include).

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Transform } = require('stream');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
const { parseLaunchArgs } = require(path.join(ROOT, 'src/main/launch-args.js'));
const { combined, TokenBucket } = require(path.join(ROOT, 'src/main/throttle.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-win-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const slow = () => new Transform({ transform(c, _e, cb) { setTimeout(() => cb(null, c), 25); } });

const payload = crypto.randomBytes(3 * 1024 * 1024);
function server() {
  return http.createServer((req, res) => {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const hw = 16 * 1024;
    if (m) { const s = +m[1], e = m[2] ? +m[2] : payload.length - 1; res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' }); require('stream').Readable.from([payload.subarray(s, e + 1)]).pipe(slow()).pipe(res); }
    else { res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' }); require('stream').Readable.from([payload]).pipe(slow()).pipe(res); }
  });
}
function mkMgr(settings) {
  return new TransferManager({ settings: { downloadDir: path.join(TMP, 'dl'), maxActive: 4, segments: 2, autoRetry: 0, checkDiskSpace: false, ...settings }, stateFile: path.join(TMP, `s${Math.random()}.json`), statsFile: path.join(TMP, `st${Math.random()}.json`), onUpdate: () => {}, onEvent: () => {} });
}
function waitFor(mgr, id, statuses, ms = 25000) {
  return new Promise((res, rej) => { const t0 = Date.now(); const iv = setInterval(() => { const t = mgr.get(id); if (t && statuses.includes(t.status)) { clearInterval(iv); res(t); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout ' + (t && t.status))); } }, 60); });
}

(async () => {
  // ===== 1. Balde combinado: respeita o mais restritivo =====
  {
    const g = new TokenBucket(() => 0);            // global ilimitado
    const per = new TokenBucket(() => 256 * 1024); // 256 KB/s individual
    const b = combined([g, per]);
    const t0 = Date.now(); let bytes = 0;
    while (bytes < 512 * 1024) { await b.take(64 * 1024); bytes += 64 * 1024; }
    const secs = (Date.now() - t0) / 1000;
    if (secs < 1.3) throw new Error('balde combinado não limitou (' + secs.toFixed(2) + 's)');
    ok(`balde combinado aplica o limite individual (512 KB @256KB/s ~${secs.toFixed(2)}s)`);
  }

  // ===== 2. Limite por transferência num download real =====
  {
    const srv = server(); const port = await listen(srv);
    const mgr = mkMgr({ segments: 3 });
    const t = mgr.addDownload({ url: `http://127.0.0.1:${port}/f.bin` });
    mgr.setSpeedLimit(t.id, 400 * 1024); // 400 KB/s
    await waitFor(mgr, t.id, ['active']);
    await new Promise(r => setTimeout(r, 2500));
    const avg = mgr.get(t.id).transferred / 2.5;
    if (avg > 650 * 1024) throw new Error('limite individual ignorado (~' + Math.round(avg / 1024) + ' KB/s)');
    ok(`limite por transferência respeitado no download real (~${Math.round(avg / 1024)} KB/s <= 400 + folga)`);
    mgr.pause(t.id); mgr.shutdown(); srv.close();
  }

  // ===== 3. Verificação de espaço em disco: exige mais que o livre => erro =====
  {
    const srv = server(); const port = await listen(srv);
    const mgr = mkMgr({ checkDiskSpace: true });
    // monkeypatch statfs para simular disco quase cheio
    const orig = fs.promises.statfs;
    fs.promises.statfs = async () => ({ bavail: 1, bsize: 1024 }); // ~1 KB livre
    const t = mgr.addDownload({ url: `http://127.0.0.1:${port}/f.bin`, destDir: path.join(TMP, 'nospace') });
    const r = await waitFor(mgr, t.id, ['error'], 15000);
    fs.promises.statfs = orig;
    if (!/insuficiente/i.test(r.error)) throw new Error('erro de espaço não acionado: ' + r.error);
    ok('verificação de espaço: aborta com "insuficiente" quando o livre < tamanho');
    mgr.shutdown(); srv.close();
  }
  // ...e NÃO aborta quando há espaço
  {
    const srv = server(); const port = await listen(srv);
    const mgr = mkMgr({ checkDiskSpace: true, segments: 2 });
    const orig = fs.promises.statfs;
    fs.promises.statfs = async () => ({ bavail: 1e9, bsize: 4096 }); // muito espaço
    const t = mgr.addDownload({ url: `http://127.0.0.1:${port}/f.bin`, destDir: path.join(TMP, 'space') });
    await waitFor(mgr, t.id, ['completed']);
    fs.promises.statfs = orig;
    ok('verificação de espaço: conclui normalmente quando há espaço suficiente');
    mgr.shutdown(); srv.close();
  }

  // ===== 4. Não Perturbe: bloqueia novas e pausa ativas; ao desligar retoma =====
  {
    const srv = server(); const port = await listen(srv);
    const mgr = mkMgr({ maxActive: 2, segments: 1 });
    const a = mgr.addDownload({ url: `http://127.0.0.1:${port}/f.bin`, destDir: path.join(TMP, 'dnd1') });
    await waitFor(mgr, a.id, ['active']);
    mgr.setDnd(true);
    if (mgr.get(a.id).status !== 'paused') throw new Error('DND não pausou a ativa');
    // nova transferência não deve iniciar sob DND
    const b = mgr.addDownload({ url: `http://127.0.0.1:${port}/f.bin`, destDir: path.join(TMP, 'dnd2') });
    await new Promise(r => setTimeout(r, 400));
    if (mgr.get(b.id).status === 'active') throw new Error('DND deixou nova iniciar');
    mgr.setDnd(false);
    // a que foi pausada pelo DND volta
    await waitFor(mgr, a.id, ['active', 'completed']);
    ok('Não Perturbe: pausa ativas, bloqueia novas e retoma ao desligar');
    mgr.shutdown(); srv.close();
  }

  // ===== 5. parseLaunchArgs (Jump List / Explorer / protocolo) =====
  {
    const a1 = parseLaunchArgs(['electron', '.', '--new-download']);
    if (!a1.newDownload) throw new Error('--new-download não detectado');
    const a2 = parseLaunchArgs(['app.exe', '--paste-url']);
    if (!a2.pasteUrl) throw new Error('--paste-url não detectado');
    const a3 = parseLaunchArgs(['app.exe', 'downloadsheaven://add?url=https%3A%2F%2Fx']);
    if (a3.protocolUrl !== 'downloadsheaven://add?url=https%3A%2F%2Fx') throw new Error('protocolo não detectado');
    const a4 = parseLaunchArgs(['app.exe', 'C:\\Users\\n\\ubuntu.torrent', '/tmp/x.metalink', '--flag']);
    if (a4.files.length !== 2) throw new Error('arquivos .torrent/.metalink não coletados: ' + JSON.stringify(a4.files));
    ok('parseLaunchArgs: --new-download, --paste-url, protocolo e arquivos .torrent/.metalink');
  }

  // ===== 6. Config de build do Windows (WCO, associações, NSIS include) =====
  {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const b = pkg.build;
    if (!Array.isArray(b.protocols) || b.protocols[0].schemes[0] !== 'downloadsheaven') throw new Error('protocolo não registrado no build');
    const exts = (b.fileAssociations || []).map(f => f.ext);
    if (!(exts.includes('torrent') && exts.includes('metalink'))) throw new Error('fileAssociations incompletas');
    if (b.nsis.include !== 'build/installer.nsh') throw new Error('NSIS include ausente');
    if (!fs.existsSync(path.join(ROOT, 'build/installer.nsh'))) throw new Error('installer.nsh ausente');
    const nsh = fs.readFileSync(path.join(ROOT, 'build/installer.nsh'), 'utf8');
    if (!/customInstall/.test(nsh) || !/shell\\DownloadsHeaven/.test(nsh)) throw new Error('include NSIS sem o menu de contexto');
    // ícones de thumbar existem
    if (!fs.existsSync(path.join(ROOT, 'build/thumb-pause.png')) || !fs.existsSync(path.join(ROOT, 'build/thumb-play.png'))) throw new Error('ícones de thumbar ausentes');
    ok('build Windows: protocolo + fileAssociations (.torrent/.metalink) + NSIS include + ícones de thumbar');
  }

  // ===== 7. pasta de download em disco ausente não pode derrubar o boot =====
  {
    const settingsStore = require(path.join(ROOT, 'src/core/settings'));
    const missing = 'H:\\Neomaster-disco-que-nao-existe\\fila';
    const usable = settingsStore.ensureDownloadDir(missing);
    if (!usable || usable === missing) throw new Error('ensureDownloadDir devolveu o disco ausente: ' + usable);
    if (!fs.existsSync(usable)) throw new Error('fallback não foi criado: ' + usable);
    const same = settingsStore.ensureDownloadDir(usable);
    if (same !== usable) throw new Error('pasta válida foi trocada: ' + same);
    ok('ensureDownloadDir: disco ausente cai para pasta local em vez de abortar o IPC');
  }

  console.log(`\n${pass} verificações dos recursos Windows/motor passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
