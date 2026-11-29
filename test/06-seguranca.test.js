'use strict';
// Teste de segurança WHITE-BOX + estresse/fuzzing.
// Prova: (1) path traversal bloqueado ponta-a-ponta, (2) injeção de comando
// bloqueada, (3) parsers resistem a entrada hostil sem crashar (fuzzing),
// (4) estresse de concorrência sem vazamento/quebra, (5) decode malformado
// não derruba o download, (6) esquema não-http em HLS é rejeitado.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
const { safeName, safeJoin } = require(path.join(ROOT, 'src/main/safe-path.js'));
const postActions = require(path.join(ROOT, 'src/main/post-actions.js'));
const hls = require(path.join(ROOT, 'src/main/protocols/hls.js'));
const { parseMetalink } = require(path.join(ROOT, 'src/main/protocols/metalink.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-sec-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
function mkMgr(settings) {
  return new TransferManager({
    settings: { downloadDir: path.join(TMP, 'dl'), maxActive: 8, segments: 4, autoRetry: 0, ...settings },
    stateFile: path.join(TMP, `s${Math.random()}.json`), statsFile: path.join(TMP, `st${Math.random()}.json`),
    onUpdate: () => {}, onEvent: () => {}
  });
}
function waitFor(mgr, id, statuses, ms = 20000) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const t = mgr.get(id);
      if (t && statuses.includes(t.status)) { clearInterval(iv); res(t); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout ' + (t && t.status))); }
    }, 60);
  });
}

(async () => {
  // ===== 1. PATH TRAVERSAL ponta-a-ponta via Content-Disposition =====
  {
    const evil = '../../../../../../tmp/dh-PWNED-' + crypto.randomBytes(4).toString('hex') + '.txt';
    const srv = http.createServer((req, res) => {
      const body = Buffer.from('conteudo');
      res.writeHead(200, {
        'content-length': body.length,
        'content-disposition': `attachment; filename="${evil}"`
      });
      res.end(body);
    });
    const port = await listen(srv);
    const destDir = path.join(TMP, 'trav');
    const mgr = mkMgr({ segments: 1 });
    const t = mgr.addDownload({ url: `http://127.0.0.1:${port}/x`, destDir });
    const done = await waitFor(mgr, t.id, ['completed']);
    // o arquivo DEVE estar dentro de destDir, e o caminho traiçoeiro NÃO deve existir
    const escaped = path.resolve(destDir, evil);
    if (fs.existsSync(escaped)) throw new Error('TRAVERSAL! gravou fora: ' + escaped);
    if (path.resolve(path.dirname(done.destPath)) !== path.resolve(destDir)) throw new Error('destPath fora de destDir: ' + done.destPath);
    if (!fs.existsSync(done.destPath)) throw new Error('arquivo não foi salvo dentro do destDir');
    ok('path traversal via Content-Disposition BLOQUEADO (salvou como "' + path.basename(done.destPath) + '" dentro do destDir)');
    mgr.shutdown(); srv.close();
  }

  // ===== 2. PATH TRAVERSAL via nome no Metalink =====
  {
    const ml = parseMetalink(`<?xml version="1.0"?><metalink xmlns="urn:ietf:params:xml:ns:metalink">
      <file name="../../../../etc/evil.conf"><size>10</size>
      <url>https://mirror.example.com/x</url></file></metalink>`);
    // o parser mantém o nome bruto, mas o handler sanitiza no join:
    const joined = safeJoin(path.join(TMP, 'ml'), ml.name);
    if (!path.resolve(joined).startsWith(path.resolve(path.join(TMP, 'ml')) + path.sep)) throw new Error('metalink traversal escapou');
    ok('path traversal via nome do Metalink BLOQUEADO no join (' + path.basename(joined) + ')');
  }

  // ===== 3. INJEÇÃO DE COMANDO via nome de arquivo malicioso =====
  {
    const flag = path.join(TMP, 'INJECTED-' + crypto.randomBytes(4).toString('hex'));
    // nome que tenta injetar: fecha aspas e executa touch
    const maliciousName = `foo"; touch ${flag}; echo "`;
    const maliciousName2 = `foo$(touch ${flag}).bin`;
    const maliciousName3 = 'foo`touch ' + flag + '`.bin';
    for (const nm of [maliciousName, maliciousName2, maliciousName3]) {
      const r = await postActions.run(
        { kind: 'download', destPath: path.join(TMP, nm), filename: nm, destDir: TMP },
        { runCommand: 'echo processando {name} {path}' });
      if (!r.command || r.command.ran !== true) throw new Error('comando não rodou');
    }
    await new Promise(r => setTimeout(r, 300));
    if (fs.existsSync(flag)) throw new Error('INJEÇÃO DE COMANDO! flag criada: ' + flag);
    ok('injeção de comando via nome de arquivo (aspas, $(), backticks) BLOQUEADA (shell-quote)');
  }

  // ===== 4. FUZZING do sanitizador — nunca escapa, nunca lança, nunca vazio =====
  {
    const base = path.join(TMP, 'fuzzbase');
    for (let i = 0; i < 20000; i++) {
      const len = Math.floor(Math.random() * 40);
      let s = '';
      const alphabet = '../\\%2e.\x00nulACON:*?"<>|abc 名前.exe';
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
      let name;
      try { name = safeName(s); } catch (e) { throw new Error('safeName LANÇOU em: ' + JSON.stringify(s) + ' -> ' + e.message); }
      if (!name) throw new Error('safeName retornou vazio para: ' + JSON.stringify(s));
      if (/[\\/]/.test(name)) throw new Error('safeName deixou separador: ' + JSON.stringify(name));
      if (name === '.' || name === '..') throw new Error('safeName deixou ' + name);
      const j = safeJoin(base, s);
      if (path.resolve(j) !== path.resolve(base) && !path.resolve(j).startsWith(path.resolve(base) + path.sep))
        throw new Error('safeJoin escapou com: ' + JSON.stringify(s) + ' -> ' + j);
    }
    ok('fuzzing safeName/safeJoin: 20.000 entradas hostis — 0 exceções, 0 escapes, 0 vazios');
  }

  // ===== 5. FUZZING dos parsers HLS e Metalink (entrada aleatória) =====
  {
    for (let i = 0; i < 5000; i++) {
      const bytes = crypto.randomBytes(Math.floor(Math.random() * 300)).toString('binary');
      const seed = ['#EXTM3U\n', '#EXT-X-STREAM-INF:BANDWIDTH=', '#EXTINF:', '#EXT-X-KEY:METHOD=AES-128,URI="', bytes][Math.floor(Math.random() * 5)] + bytes;
      // throw controlado (ex.: esquema proibido) é aceitável — vira erro tratado da transferência.
      // O que NÃO pode: travar, loopar ou lançar algo que não seja Error.
      try { hls.parseMedia(seed, 'https://h/x.m3u8'); hls.pickVariant(seed, 'https://h/x.m3u8'); }
      catch (e) { if (!(e instanceof Error)) throw new Error('parseMedia lançou não-Error: ' + e); }
    }
    for (let i = 0; i < 3000; i++) {
      const xml = '<metalink><file name="' + crypto.randomBytes(8).toString('binary') + '"><url>' + crypto.randomBytes(8).toString('hex') + '</url></file></metalink>';
      try { parseMetalink(xml); } catch (_) { /* erro tratado é aceitável; não pode travar o processo */ }
    }
    ok('fuzzing parsers: 5.000 playlists HLS + 3.000 XML Metalink aleatórios — sem crash não tratado');
  }

  // ===== 6. decode malformado no Content-Disposition não derruba o download =====
  {
    const srv = http.createServer((req, res) => {
      const body = Buffer.from('ok');
      res.writeHead(200, { 'content-length': body.length, 'content-disposition': 'attachment; filename="%E0%A4%A.bin"' }); // %-seq malformada
      res.end(body);
    });
    const port = await listen(srv);
    const mgr = mkMgr({ segments: 1 });
    const t = mgr.addDownload({ url: `http://127.0.0.1:${port}/x`, destDir: path.join(TMP, 'baddecode') });
    const done = await waitFor(mgr, t.id, ['completed']);
    if (done.status !== 'completed') throw new Error('download quebrou com decode malformado');
    ok('percent-encoding malformado no filename não derruba o download (decode seguro)');
    mgr.shutdown(); srv.close();
  }

  // ===== 7. HLS rejeita esquemas não-http (anti-SSRF/leitura local) =====
  {
    let blocked = false;
    try { hls.parseMedia('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n', 'https://h/x.m3u8'); }
    catch (e) { blocked = /não permitido|not allowed|Esquema/i.test(e.message); }
    if (!blocked) throw new Error('HLS aceitou esquema file:// (risco de leitura local)');
    ok('HLS rejeita segmentos com esquema não-http (file:// bloqueado)');
  }

  // ===== 8. ESTRESSE de concorrência: 300 transferências, add/cancel/pause rápidos =====
  {
    const payload = crypto.randomBytes(96 * 1024);
    const srv = http.createServer((req, res) => {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) { const s = +m[1], e = m[2] ? +m[2] : payload.length - 1; res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' }); res.end(payload.subarray(s, e + 1)); }
      else { res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes' }); res.end(payload); }
    });
    const port = await listen(srv);
    const url = `http://127.0.0.1:${port}/f.bin`;
    const mgr = mkMgr({ maxActive: 12, segments: 3 });
    const ids = [];
    for (let i = 0; i < 300; i++) ids.push(mgr.addDownload({ url, destDir: path.join(TMP, 'stress', 'd' + i) }).id);
    // caos: pausa/retoma/cancela aleatoriamente por 2s
    const chaos = setInterval(() => {
      for (let k = 0; k < 20; k++) {
        const id = ids[Math.floor(Math.random() * ids.length)];
        const op = Math.random();
        if (op < 0.4) mgr.pause(id); else if (op < 0.7) mgr.resume(id); else if (op < 0.8) mgr.cancel(id);
      }
    }, 50);
    await new Promise(r => setTimeout(r, 2500));
    clearInterval(chaos);
    // retoma todos e espera assentar
    ids.forEach(id => mgr.resume(id));
    await new Promise(r => setTimeout(r, 4000));
    const list = mgr.list();
    const stuck = list.filter(t => t.status === 'active').length;
    const bad = list.filter(t => t.transferred > t.size && t.size > 0).length;
    if (bad) throw new Error(bad + ' transferências com bytes > tamanho (corrupção de contador)');
    // não deve haver exceção não capturada (o processo chegou até aqui)
    ok(`estresse: 300 transferências sob caos de pause/resume/cancel — sem crash, sem corrupção de contador (${list.length} vivas, ${stuck} ainda ativas)`);
    mgr.shutdown(); srv.close();
  }

  // ===== 9. Handlers de erro não lançam de forma não-capturada =====
  {
    const mgr = mkMgr({ segments: 2 });
    // host inexistente + protocolo inválido
    const t1 = mgr.addDownload({ url: 'http://127.0.0.1:1/x', destDir: path.join(TMP, 'err1') });
    let threw = false;
    try { mgr.addDownload({ url: 'gopher://x/y', destDir: TMP }); } catch (_) { threw = true; }
    if (!threw) throw new Error('protocolo desconhecido deveria lançar no add');
    const r1 = await waitFor(mgr, t1.id, ['error'], 15000);
    if (r1.status !== 'error') throw new Error('conexão recusada deveria virar erro');
    ok('erros de rede/protocolo tratados como estado "error" (sem crash do processo)');
    mgr.shutdown();
  }

  console.log(`\n${pass} verificações de segurança/estresse passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA DE SEGURANÇA:', err); process.exit(1); });
