'use strict';
// Valida as rotas novas do servidor de integração com os navegadores: lote,
// varredura de página, mídias detectadas e o controle de origem/token.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const assert = require('assert');
const { IntegrationServer, parseProtocolUrl } = require(APP_ROOT + '/src/main/integration-server');
const sniffer = require(APP_ROOT + '/src/main/link-sniffer');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

function req(port, method, path, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { 'content-type': 'application/json', ...(headers || {}), ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) }
    }, (res) => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, body: j, headers: res.headers }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const PAGE = `<html><head><title>Arquivos</title></head><body>
    <a href="/f/a.zip">A</a><a href="/f/b.mp4">B</a><a href="/f/c.jpg">C</a></body></html>`;
  const web = http.createServer((_q, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });
  const webPort = await new Promise(r => web.listen(0, '127.0.0.1', () => r(web.address().port)));

  const added = [], batches = [], grabbed = [], medias = [];
  let n = 0;

  const srv = new IntegrationServer({
    onAdd: (o) => { added.push(o); return { id: 'id' + (++n) }; },
    onBatch: (items) => { batches.push(items); return items.map(() => ({ id: 'b' + (++n) })); },
    onSniff: (p) => sniffer.sniff(p.url, { html: p.html, filter: p.filter, probe: p.probe }),
    onGrab: (r) => grabbed.push(r),
    onMedia: (m) => medias.push(m),
    version: '9.9.9'
  });
  const port = await srv.start(0);
  ok('servidor de integração subiu em 127.0.0.1:' + port);

  const ping = await req(port, 'GET', '/ping');
  assert.strictEqual(ping.status, 200);
  assert.strictEqual(ping.body.version, '9.9.9');
  for (const c of ['add', 'add-batch', 'sniff', 'grab', 'media']) assert.ok(ping.body.capabilities.includes(c), 'falta ' + c);
  assert.strictEqual(ping.body.needsToken, false);
  ok('GET /ping anuncia versão e as 5 capacidades (add, add-batch, sniff, grab, media)');

  const pre = await req(port, 'OPTIONS', '/add', null, { origin: 'chrome-extension://abc' });
  assert.strictEqual(pre.status, 204);
  assert.ok(/x-dh-token/i.test(pre.headers['access-control-allow-headers']));
  ok('OPTIONS devolve o preflight CORS com X-DH-Token permitido');

  const one = await req(port, 'POST', '/add',
    { url: 'https://site.com/x.zip', referer: 'https://site.com/p', cookie: 'a=1', userAgent: 'UA/1', filename: 'x.zip' },
    { origin: 'chrome-extension://abc' });
  assert.strictEqual(one.status, 200);
  assert.strictEqual(one.body.id, 'id1');
  assert.strictEqual(added[0].cookie, 'a=1');
  assert.strictEqual(added[0].referer, 'https://site.com/p');
  assert.strictEqual(added[0].userAgent, 'UA/1');
  assert.strictEqual(added[0].filename, 'x.zip');
  ok('POST /add repassa URL + referer + cookie + user-agent + nome (sessão preservada)');

  assert.strictEqual((await req(port, 'POST', '/add', { url: 'javascript:alert(1)' }, { origin: 'chrome-extension://a' })).status, 400);
  assert.strictEqual((await req(port, 'POST', '/add', { url: '' }, { origin: 'chrome-extension://a' })).status, 400);
  ok('POST /add recusa esquema perigoso (javascript:) e URL vazia');

  const batch = await req(port, 'POST', '/add-batch', {
    links: [{ url: 'https://s/1.zip' }, 'https://s/2.zip', { url: 'javascript:x' }, { url: 'magnet:?xt=urn:btih:AA' }],
    destDir: '/tmp/dh', cookie: 'sid=9'
  }, { origin: 'moz-extension://xyz' });
  assert.strictEqual(batch.status, 200);
  assert.strictEqual(batch.body.added, 3);
  assert.strictEqual(batch.body.ids.length, 3);
  assert.strictEqual(batches[0][0].destDir, '/tmp/dh');
  assert.strictEqual(batches[0][1].cookie, 'sid=9');
  ok('POST /add-batch aceita texto e objeto, filtra inválidos e herda destino/cookie do lote (3 de 4)');

  const sn = await req(port, 'POST', '/sniff', {
    url: `http://127.0.0.1:${webPort}/pagina`,
    html: '<a href="https://x.com/vid.mp4">v</a><a href="https://x.com/doc.pdf">d</a>',
    filter: { kinds: ['video'] }
  }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(sn.status, 200);
  assert.strictEqual(sn.body.links.length, 1);
  assert.strictEqual(sn.body.links[0].kind, 'video');
  assert.strictEqual(sn.body.total, 2);
  assert.strictEqual(grabbed.length, 0);
  ok('POST /sniff usa o HTML enviado pela aba e aplica o filtro (1 vídeo de 2) sem abrir a UI');

  const gr = await req(port, 'POST', '/grab', { url: `http://127.0.0.1:${webPort}/pagina` }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(gr.status, 200);
  assert.strictEqual(gr.body.links.length, 3);
  assert.strictEqual(gr.body.title, 'Arquivos');
  assert.strictEqual(grabbed.length, 1);
  assert.strictEqual(grabbed[0].links.length, 3);
  ok('POST /grab baixa a página real, classifica 3 links e dispara o seletor no app');

  assert.strictEqual((await req(port, 'POST', '/grab', { url: 'ftp://x/y' }, { origin: 'chrome-extension://a' })).status, 400);
  ok('POST /grab recusa endereço que não seja HTTP/HTTPS');

  const md = await req(port, 'POST', '/media', {
    tabUrl: 'https://tv.com/ep1', tabTitle: 'Ep 1',
    items: [{ url: 'https://cdn/live.m3u8', type: 'application/x-mpegurl' }, { url: 'https://cdn/v.mp4', type: 'video/mp4', size: 500 }, { url: 'lixo' }]
  }, { origin: 'chrome-extension://abc' });
  assert.strictEqual(md.body.count, 2);
  assert.strictEqual(medias.length, 1);
  const list = await req(port, 'GET', '/media', null, { origin: 'chrome-extension://abc' });
  assert.strictEqual(list.body.items.length, 2);
  assert.strictEqual(list.body.items[0].tabTitle, 'Ep 1');
  await req(port, 'POST', '/media', { tabUrl: 'https://tv.com/ep1', items: [{ url: 'https://cdn/live.m3u8' }] }, { origin: 'chrome-extension://a' });
  assert.strictEqual(srv.listMedia().length, 2);
  ok('POST/GET /media registram HLS e MP4, descartam lixo e não duplicam reenvios');

  const evil = await req(port, 'POST', '/add', { url: 'https://mal.com/x.exe' }, { origin: 'https://site-qualquer.com' });
  assert.strictEqual(evil.status, 403);
  assert.strictEqual(added.length, 1, 'uma página comum conseguiu enfileirar!');
  assert.strictEqual((await req(port, 'POST', '/add-batch', { links: ['https://mal.com/y.exe'] }, { origin: 'http://outro.site' })).status, 403);
  assert.strictEqual((await req(port, 'POST', '/grab', { url: 'https://x.com' }, { origin: 'https://outro.site' })).status, 403);
  ok('origem de página comum (http/https) é bloqueada em /add, /add-batch e /grab — sem CSRF de download');

  assert.strictEqual((await req(port, 'POST', '/add', { url: 'https://ok.com/z.zip' })).status, 200);
  ok('chamada sem Origin (bookmarklet/CLI) continua funcionando');

  srv.token = 'segredo';
  assert.strictEqual((await req(port, 'POST', '/add', { url: 'https://a/b.zip' }, { origin: 'chrome-extension://abc' })).status, 403);
  assert.strictEqual((await req(port, 'POST', '/add', { url: 'https://a/b.zip' }, { 'x-dh-token': 'errado' })).status, 403);
  assert.strictEqual((await req(port, 'POST', '/add', { url: 'https://a/b.zip' }, { 'x-dh-token': 'segredo', origin: 'https://qualquer.com' })).status, 200);
  assert.strictEqual((await req(port, 'GET', '/ping')).body.needsToken, true);
  srv.token = null;
  ok('com token: extensão sem token barrada, token errado barrado, token certo passa de qualquer origem');

  const big = await req(port, 'POST', '/add', JSON.stringify({ url: 'https://a/b', pad: 'x'.repeat(3 * 1024 * 1024) }));
  assert.ok(big.status === 413 || big.status >= 400, 'corpo enorme deveria falhar, veio ' + big.status);
  ok('corpo acima do limite é recusado (proteção de memória)');

  assert.strictEqual((await req(port, 'GET', '/nada')).status, 404);
  assert.strictEqual((await req(port, 'POST', '/nada', {})).status, 404);
  ok('rota inexistente devolve 404 sem derrubar o servidor');

  const boom = new IntegrationServer({ onAdd: () => { throw new Error('falha proposital'); } });
  const bport = await boom.start(0);
  const br = await req(bport, 'POST', '/add', { url: 'https://a/b.zip' });
  assert.strictEqual(br.status, 500);
  assert.match(br.body.error, /falha proposital/);
  boom.stop();
  ok('exceção no manipulador vira erro 500 estruturado e o servidor segue vivo');

  const p1 = parseProtocolUrl('downloadsheaven://add?url=' + encodeURIComponent('https://s/a.zip') + '&referer=' + encodeURIComponent('https://s/p'));
  assert.strictEqual(p1.action, 'add');
  assert.strictEqual(p1.url, 'https://s/a.zip');
  const p2 = parseProtocolUrl('downloadsheaven://grab?url=' + encodeURIComponent('https://s/pagina'));
  assert.strictEqual(p2.action, 'grab');
  assert.strictEqual(parseProtocolUrl('downloadsheaven://grab?url=' + encodeURIComponent('magnet:?xt=1')), null);
  assert.strictEqual(parseProtocolUrl('downloadsheaven://add?url=javascript:alert(1)'), null);
  assert.strictEqual(parseProtocolUrl('http://site.com'), null);
  assert.strictEqual(parseProtocolUrl('lixo'), null);
  ok('protocolo downloadsheaven:// entende add e grab e rejeita entradas maliciosas');

  srv.stop(); web.close();
  console.log(`\n${pass} verificações da integração com navegadores passaram ✔`);
})().catch(e => { console.error('\nFALHA:', e); process.exit(1); });
