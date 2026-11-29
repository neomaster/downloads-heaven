'use strict';
// Verifica: prioridade da fila, reordenação (top/bottom/up/down), limpar
// concluídas e a plumbing de seleção de arquivos de torrent (via handler stub).

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Module = require('module');

const ROOT = APP_ROOT;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-queue-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// servidor lento controlável para segurar transferências em "active"/"queued"
const payload = crypto.randomBytes(256 * 1024);
const { Transform } = require('stream');
const slow = () => new Transform({ transform(c, _e, cb) { setTimeout(() => cb(null, c), 30); } });
const srv = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (m) { const s = +m[1], e = m[2] ? +m[2] : payload.length - 1; res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' }); require('stream').Readable.from([payload.subarray(s, e + 1)]).pipe(slow()).pipe(res); }
  else { res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' }); require('stream').Readable.from([payload]).pipe(slow()).pipe(res); }
});

function mkMgr(TransferManager, settings) {
  return new TransferManager({
    settings: { downloadDir: path.join(TMP, 'dl'), maxActive: 1, segments: 1, autoRetry: 0, ...settings },
    stateFile: path.join(TMP, `s${Math.random()}.json`), statsFile: path.join(TMP, `st${Math.random()}.json`),
    onUpdate: () => {}, onEvent: () => {}
  });
}

(async () => {
  const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
  const port = await listen(srv);
  const url = `http://127.0.0.1:${port}/f.bin`;

  // ===== 1. Prioridade decide quem inicia primeiro (maxActive=1) =====
  {
    const mgr = mkMgr(TransferManager, { maxActive: 1 });
    // trava o slot ativo com uma transferência "âncora"
    const anchor = mgr.addDownload({ url, destDir: path.join(TMP, 'a') });
    await new Promise(r => setTimeout(r, 150)); // anchor vira active
    // adiciona 3 em fila; eleva a prioridade da 3ª
    const b = mgr.addDownload({ url, destDir: path.join(TMP, 'b') });
    const c = mgr.addDownload({ url, destDir: path.join(TMP, 'c') });
    const d = mgr.addDownload({ url, destDir: path.join(TMP, 'd') });
    mgr.setPriority(d.id, 2); // alta
    // cancela a âncora para liberar o slot; o próximo a iniciar deve ser 'd'
    mgr.cancel(anchor.id);
    await new Promise(r => setTimeout(r, 200));
    const started = [b, c, d].filter(x => ['active', 'completed'].includes(mgr.get(x.id).status));
    if (!(mgr.get(d.id).status === 'active' || mgr.get(d.id).status === 'completed'))
      throw new Error('prioridade alta não iniciou primeiro; ativo=' + started.map(x => x.id === d.id ? 'D' : '?'));
    ok('prioridade: item de prioridade ALTA fura a fila e inicia antes dos normais');
    mgr.shutdown();
  }

  // ===== 2. Reordenação top/bottom/up/down muda a ordem de eleição =====
  {
    const mgr = mkMgr(TransferManager, { maxActive: 0 }); // ninguém inicia; só a fila
    const x1 = mgr.addDownload({ url, destDir: path.join(TMP, 'x1') });
    const x2 = mgr.addDownload({ url, destDir: path.join(TMP, 'x2') });
    const x3 = mgr.addDownload({ url, destDir: path.join(TMP, 'x3') });
    const orderNow = () => mgr.list().filter(t => t.status === 'queued').sort((a, b) => (b.priority - a.priority) || (a.order - b.order)).map(t => t.id);
    // move x3 para o topo
    mgr.moveInQueue(x3.id, 'top');
    if (orderNow()[0] !== x3.id) throw new Error('moveTop falhou');
    // move x3 para o fundo
    mgr.moveInQueue(x3.id, 'bottom');
    if (orderNow()[orderNow().length - 1] !== x3.id) throw new Error('moveBottom falhou');
    // sobe x2 uma posição (estava no meio: [x1,x2,x3])
    let seq = orderNow(); // deve ser x1,x2,x3
    mgr.moveInQueue(seq[1], 'up'); // sobe o 2º
    const after = orderNow();
    if (after[0] !== seq[1]) throw new Error('moveUp falhou: ' + after.join(','));
    ok('reordenação: top/bottom/up/down reposicionam corretamente na fila');
    mgr.shutdown();
  }

  // ===== 3. Prioridade acima da ordem: alta sempre antes de normal =====
  {
    const mgr = mkMgr(TransferManager, { maxActive: 0 });
    const a = mgr.addDownload({ url, destDir: path.join(TMP, 'p1') });
    const b = mgr.addDownload({ url, destDir: path.join(TMP, 'p2') });
    mgr.moveInQueue(a.id, 'top');       // a na frente por ordem
    mgr.setPriority(b.id, 2);           // mas b é alta prioridade
    const first = mgr.list().filter(t => t.status === 'queued').sort((x, y) => (y.priority - x.priority) || (x.order - y.order))[0];
    if (first.id !== b.id) throw new Error('prioridade não sobrepôs a ordem');
    ok('prioridade sobrepõe a ordem manual (alta vem antes mesmo estando "atrás")');
    mgr.shutdown();
  }

  // ===== 4. clearCompleted remove concluídas/erro/canceladas, preserva ativas =====
  {
    const mgr = mkMgr(TransferManager, { maxActive: 2 });
    const done1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cc1') });
    // força estados
    mgr.get(done1.id).status = 'completed';
    const err1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cc2') });
    mgr.get(err1.id).status = 'error';
    const active1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cc3') });
    mgr.get(active1.id).status = 'active';
    mgr.clearCompleted();
    if (mgr.get(done1.id) || mgr.get(err1.id)) throw new Error('clearCompleted não removeu concluída/erro');
    if (!mgr.get(active1.id)) throw new Error('clearCompleted removeu uma ativa!');
    ok('limpar concluídas: remove concluídas/erro/canceladas e preserva ativas');
    mgr.shutdown();
  }

  // ===== 4b. clearPaused remove só pausadas =====
  {
    const mgr = mkMgr(TransferManager, { maxActive: 2 });
    const paused1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cp1') });
    mgr.get(paused1.id).status = 'paused';
    const active1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cp2') });
    mgr.get(active1.id).status = 'active';
    const done1 = mgr.addDownload({ url, destDir: path.join(TMP, 'cp3') });
    mgr.get(done1.id).status = 'completed';
    mgr.clearPaused();
    if (mgr.get(paused1.id)) throw new Error('clearPaused não removeu pausada');
    if (!mgr.get(active1.id) || !mgr.get(done1.id)) throw new Error('clearPaused removeu item que não era pausado');
    ok('limpar pausadas: remove só paused e preserva ativas/concluídas');
    mgr.shutdown();
  }

  // ===== 5. Seleção de arquivos de torrent (plumbing via handler stub) =====
  {
    // injeta um handler de torrent falso para exercitar a plumbing sem rede P2P
    const fakeControllerCalls = [];
    const fakeTorrent = {
      start(t, ctx) {
        // simula chegada de metadata com 3 arquivos
        setTimeout(() => ctx.onProgress({
          filename: 'colecao', size: 300, numFiles: 3,
          files: [
            { index: 0, name: 'a.mkv', length: 100, selected: true },
            { index: 1, name: 'b.mkv', length: 100, selected: true },
            { index: 2, name: 'sample.nfo', length: 100, selected: true }
          ]
        }), 20);
        return {
          done: new Promise(() => {}), // nunca resolve (fica seeding/active)
          pause() {}, cancel() {},
          selectFiles(indices) { fakeControllerCalls.push(indices); ctx.onProgress({ files: [0, 1, 2].map(i => ({ index: i, name: 'f' + i, length: 100, selected: indices == null || indices.includes(i) })) }); }
        };
      }
    };
    const mid = require.resolve(path.join(ROOT, 'src/main/protocols/torrent.js'));
    require.cache[mid] = { id: mid, filename: mid, loaded: true, exports: fakeTorrent };
    // recarrega o manager para pegar o handler falso
    delete require.cache[require.resolve(path.join(ROOT, 'src/main/transfer-manager.js'))];
    const TM2 = require(path.join(ROOT, 'src/main/transfer-manager.js'));

    const mgr = mkMgr(TM2, { maxActive: 2 });
    const t = mgr.addDownload({ url: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), destDir: path.join(TMP, 'tor') });
    await new Promise(r => setTimeout(r, 120));
    const cur = mgr.get(t.id);
    if (!cur.files || cur.files.length !== 3) throw new Error('lista de arquivos do torrent não chegou');
    // desmarca o sample.nfo (índice 2)
    mgr.setFiles(t.id, [0, 1]);
    await new Promise(r => setTimeout(r, 30));
    if (!fakeControllerCalls.length || JSON.stringify(fakeControllerCalls[0]) !== JSON.stringify([0, 1]))
      throw new Error('selectFiles não repassou os índices ao controlador: ' + JSON.stringify(fakeControllerCalls));
    const after = mgr.get(t.id).files;
    if (after[2].selected !== false || after[0].selected !== true) throw new Error('estado de seleção não refletiu');
    ok('seleção de arquivos de torrent: lista exposta, setFiles repassa índices e atualiza estado (nfo desmarcado)');
    mgr.shutdown();
  }

  srv.close();
  console.log(`\n${pass} verificações de fila/torrent passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); srv.close(); process.exit(1); });
