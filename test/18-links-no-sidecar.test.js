'use strict';
// Ponta a ponta no sidecar: sobe o núcleo headless, exercita os métodos de
// identificação de links por JSON-RPC e simula o navegador falando com o
// servidor de integração do próprio sidecar (coleta -> evento na UI).

const APP_ROOT = require('path').join(__dirname, '..');

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const assert = require('assert');

const ROOT = APP_ROOT;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-links-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

let child, nextId = 1;
const pending = new Map();
const events = [];

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)); } }, 20000);
  });
}
const waitEvent = (name, ms = 8000) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const chk = () => {
    const e = events.find(x => x.event === name);
    if (e) return resolve(e);
    if (Date.now() - t0 > ms) return reject(new Error('sem evento ' + name));
    setTimeout(chk, 40);
  };
  chk();
});

function post(port, pathname, body, headers) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, method: 'POST', path: pathname,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(headers || {}) }
    }, (res) => {
      let b = ''; res.on('data', d => b += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject); r.write(data); r.end();
  });
}

(async () => {
  // página de teste "do navegador"
  const PAGE = `<html><head><title>Aula 3</title></head><body>
    <a href="/vid/aula3.mp4">Aula 3 completa</a>
    <a href="/doc/apostila.pdf">Apostila</a>
    <a href="/img/capa.jpg">capa</a>
    <a href="/pack/material.zip">Material</a>
    <a href="magnet:?xt=urn:btih:FEEDBEEF&dn=Extra">extra</a></body></html>`;
  const web = http.createServer((req, res) => {
    if (req.url.startsWith('/pagina')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
    const buf = Buffer.alloc(2048, 3);
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    if (m) { res.writeHead(206, { 'content-range': `bytes 0-0/${buf.length}`, 'content-length': 1, 'accept-ranges': 'bytes' }); res.end(buf.subarray(0, 1)); return; }
    res.writeHead(200, { 'content-length': buf.length, 'accept-ranges': 'bytes' }); res.end(buf);
  });
  const webPort = await new Promise(r => web.listen(0, '127.0.0.1', () => r(web.address().port)));
  const PAGE_URL = `http://127.0.0.1:${webPort}/pagina`;

  child = spawn(process.execPath, [path.join(ROOT, 'src/core/server.js')], {
    env: { ...process.env, DH_USERDATA: TMP }, stdio: ['pipe', 'pipe', 'inherit']
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    line = line.trim(); if (!line) return;
    let msg; try { msg = JSON.parse(line); } catch (_) { return; }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result);
    } else if (msg.event) events.push(msg);
  });
  await waitEvent('ready');
  ok('sidecar iniciou com os métodos de links registrados');

  // ---- links.classify ----
  const c = await call('links.classify', { url: 'https://cdn.x/Serie%20S01E01.mkv' });
  assert.strictEqual(c.kind, 'video');
  assert.strictEqual(c.filename, 'Serie S01E01.mkv');
  assert.strictEqual((await call('links.classify', { url: 'magnet:?xt=urn:btih:AB&dn=Y' })).kind, 'magnet');
  assert.strictEqual((await call('links.classify', { url: 'javascript:1' })).kind, 'unsupported');
  ok('links.classify via RPC: vídeo, magnet e esquema não suportado');

  // ---- links.parse ----
  const parsed = await call('links.parse', { text: 'a https://s/1.zip b https://s/2.mp4\nmagnet:?xt=urn:btih:CC lixo' });
  assert.strictEqual(parsed.length, 3);
  ok('links.parse via RPC extraiu 3 links de um texto solto');

  // ---- links.sniff: página real ----
  const r1 = await call('links.sniff', { url: PAGE_URL });
  assert.strictEqual(r1.title, 'Aula 3');
  assert.strictEqual(r1.links.length, 5);
  assert.ok(r1.links.find(l => l.kind === 'video' && l.text === 'Aula 3 completa'));
  assert.ok(r1.links.find(l => l.kind === 'magnet'));
  ok('links.sniff via RPC varreu a página real: 5 links classificados, com texto da âncora');

  // ---- links.sniff: filtro + sondagem de tamanho ----
  const r2 = await call('links.sniff', { url: PAGE_URL, filter: { kinds: ['archive', 'document'] }, probe: true });
  assert.strictEqual(r2.links.length, 2);
  assert.ok(r2.links.every(l => l.size === 2048), 'tamanhos: ' + r2.links.map(l => l.size));
  ok('links.sniff com filtro e sondagem: 2 arquivos, tamanho real medido (2048 B cada)');

  // ---- links.probe isolado ----
  const probed = await call('links.probe', { links: [{ url: `http://127.0.0.1:${webPort}/pack/material.zip`, kind: 'archive' }] });
  assert.strictEqual(probed[0].size, 2048);
  assert.strictEqual(probed[0].ranges, true);
  ok('links.probe mede tamanho e detecta suporte a Range (download segmentado)');

  // ---- transfers.addMany ----
  const dest = path.join(TMP, 'lote');
  const many = await call('transfers.addMany', {
    items: [
      { url: `http://127.0.0.1:${webPort}/pack/material.zip`, destDir: dest },
      { url: `http://127.0.0.1:${webPort}/doc/apostila.pdf`, destDir: dest },
      { url: 'esquema://invalido', destDir: dest }
    ]
  });
  assert.strictEqual(many.added.length, 2, 'deviam entrar 2 itens');
  assert.strictEqual(many.failed.length, 1, 'o item inválido devia ser reportado');
  assert.strictEqual(many.total, 3);
  assert.strictEqual(many.ok, false);
  assert.strictEqual(many.failed[0].error.code, 'input.url_unsupported', JSON.stringify(many.failed[0]));
  assert.ok(many.added.every(t => t.id));
  ok('transfers.addMany: 2 na fila e 1 recusado com código de erro (input.url_unsupported) — nada some em silêncio');

  await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(async () => {
      const list = await call('transfers.list');
      const mine = list.filter(t => many.added.some(m => m.id === t.id));
      if (mine.every(t => t.status === 'completed')) { clearInterval(iv); resolve(); }
      else if (mine.some(t => t.status === 'error')) { clearInterval(iv); reject(new Error('erro: ' + mine.map(t => t.error).join(', '))); }
      else if (Date.now() - t0 > 15000) { clearInterval(iv); reject(new Error('timeout do lote')); }
    }, 200);
  });
  assert.strictEqual(fs.readdirSync(dest).filter(f => !f.endsWith('.dh.json')).length, 2);
  ok('o lote baixou de verdade: 2 arquivos gravados em disco');

  // ---- token da integração ----
  const info = await call('integration.info');
  const iport = info.port;
  assert.strictEqual((await call('integration.setToken', { token: 'chave-forte' })).needsToken, true);
  const disk = fs.readFileSync(path.join(TMP, 'settings.json'), 'utf8');
  assert.ok(!disk.includes('chave-forte'), 'TOKEN EM TEXTO PURO NO DISCO!');
  assert.ok(disk.includes('enc:v2:'));
  const barred = await post(iport, '/add', { url: 'https://x/y.zip' }, { origin: 'chrome-extension://a' });
  assert.strictEqual(barred.status, 403);
  await call('integration.setToken', { token: '' });
  ok('integration.setToken passa a exigir o token no servidor local e o grava cifrado (enc:v2)');

  // ---- navegador -> sidecar: coleta abre o seletor na UI ----
  events.length = 0;
  const grab = await post(iport, '/grab', { url: PAGE_URL }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(grab.status, 200);
  assert.strictEqual(grab.body.links.length, 5);
  const ev = await waitEvent('links:found');
  assert.strictEqual(ev.data.links.length, 5);
  assert.strictEqual(ev.data.title, 'Aula 3');
  ok('extensão -> /grab no sidecar -> evento links:found chega à interface com os 5 links');

  // ---- navegador -> sidecar: mídias detectadas ----
  events.length = 0;
  const med = await post(iport, '/media', {
    tabUrl: 'https://tv/ep', tabTitle: 'Ep',
    items: [{ url: 'https://cdn/stream.m3u8', type: 'application/x-mpegurl' }]
  }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(med.status, 200);
  const evm = await waitEvent('media:found');
  assert.strictEqual(evm.data[0].url, 'https://cdn/stream.m3u8');
  assert.strictEqual((await call('integration.media')).length, 1);
  assert.strictEqual(await call('integration.clearMedia'), true);
  assert.strictEqual((await call('integration.media')).length, 0);
  ok('extensão -> /media -> evento media:found + integration.media/clearMedia via RPC');

  // ---- navegador -> sidecar: lote ----
  const before = (await call('transfers.list')).length;
  const bt = await post(iport, '/add-batch', {
    links: [`http://127.0.0.1:${webPort}/a.bin`, `http://127.0.0.1:${webPort}/b.bin`], destDir: path.join(TMP, 'ext')
  }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(bt.body.added, 2);
  assert.strictEqual((await call('transfers.list')).length, before + 2);
  ok('extensão -> /add-batch no sidecar enfileira 2 downloads reais');

  // ---- erros ----
  let err = '';
  try { await call('links.sniff', { url: 'ftp://x/y' }); } catch (e) { err = e.message; }
  assert.match(err, /HTTP\/HTTPS/);
  try { await call('links.sniff', {}); } catch (e) { err = e.message; }
  assert.match(err, /ausente/);
  ok('links.sniff devolve erro estruturado para entrada inválida (sidecar segue vivo)');
  assert.strictEqual((await call('ping')).ok, true);

  child.kill('SIGTERM'); web.close();
  console.log(`\n${pass} verificações de links no sidecar passaram ✔`);
  process.exit(0);
})().catch(e => { console.error('\nFALHA:', e); try { child.kill('SIGTERM'); } catch (_) {} process.exit(1); });
