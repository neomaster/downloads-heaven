'use strict';
// Valida o identificador de links: classificação, extração de HTML, filtros,
// varredura real por HTTP e sondagem de tamanho.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const assert = require('assert');
const S = require(APP_ROOT + '/src/main/link-sniffer');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// ---------------------------------------------------------------- classify
{
  const c = S.classify('https://cdn.exemplo.com/pasta/Filme%20Bom.mkv?token=1');
  assert.strictEqual(c.kind, 'video');
  assert.strictEqual(c.ext, 'mkv');
  assert.strictEqual(c.filename, 'Filme Bom.mkv');
  assert.strictEqual(c.host, 'cdn.exemplo.com');
  ok('classify: vídeo com %-encode, query ignorada no nome');
}
{
  const casos = [
    ['https://a/b.mp3', 'audio'], ['https://a/b.png', 'image'], ['https://a/b.7z', 'archive'],
    ['https://a/b.pdf', 'document'], ['https://a/x.exe', 'program'], ['https://a/l.srt', 'subtitle'],
    ['https://a/live.m3u8', 'stream'], ['https://a/live.mpd', 'stream'], ['https://a/x.torrent', 'torrent'],
    ['https://a/x.meta4', 'metalink'], ['https://a/page.html', 'page'], ['https://a/sem-ext', 'page'],
    ['ftp://srv/arq.bin', 'other'], ['sftp://srv/arq.zip', 'archive']
  ];
  for (const [u, k] of casos) assert.strictEqual(S.classify(u).kind, k, u + ' -> ' + S.classify(u).kind);
  ok('classify: 14 categorias (vídeo/áudio/imagem/arquivo/doc/programa/legenda/stream/torrent/metalink/página/ftp/sftp)');
}
{
  const c = S.classify('magnet:?xt=urn:btih:ABCDEF0123456789&dn=Distro+Linux+ISO&tr=udp://t');
  assert.strictEqual(c.kind, 'magnet');
  assert.strictEqual(c.filename, 'Distro Linux ISO');
  assert.strictEqual(c.host, 'abcdef0123456789');
  ok('classify: magnet com dn (nome) e btih (hash)');
}
{
  assert.strictEqual(S.classify('').kind, 'invalid');
  assert.strictEqual(S.classify('nao é url').kind, 'invalid');
  assert.strictEqual(S.classify('javascript:alert(1)').kind, 'unsupported');
  assert.strictEqual(S.classify('data:text/html,<b>x').kind, 'unsupported');
  assert.strictEqual(S.classify(null).kind, 'invalid');
  assert.strictEqual(S.classify({}).kind, 'invalid');
  ok('classify: entradas inválidas/perigosas rejeitadas sem lançar (javascript:, data:, null, objeto)');
}
{
  const c = S.classify('https://api.site/download?id=9', { mime: 'video/mp4', size: 1234 });
  assert.strictEqual(c.kind, 'video');
  assert.strictEqual(c.size, 1234);
  ok('classify: dica de MIME resolve URL sem extensão (video/mp4)');
}

// ------------------------------------------------------------- extractLinks
const HTML = `<!doctype html><html><head><title> Página &amp; Teste </title>
<base href="https://cdn.exemplo.com/base/">
<meta property="og:video" content="promo.mp4">
</head><body>
<a href="/abs/arquivo.zip">Baixar &quot;ZIP&quot;</a>
<a href='rel/doc.pdf'>Manual <b>PDF</b></a>
<a href=semquote.mp3>Musica</a>
<a href="#topo">âncora</a>
<a href="javascript:void(0)">js</a>
<a href="mailto:a@b.c">mail</a>
<img src="foto.jpg" srcset="foto-1x.jpg 1x, foto-2x.jpg 2x">
<video poster="capa.png"><source src="//outro.host/video.webm"></video>
<a href="magnet:?xt=urn:btih:DEADBEEF&dn=Teste">magnet</a>
<script>var cfg={file:"https://stream.host/live/index.m3u8",bk:'https://stream.host/back.mp4'};</script>
<a href="/abs/arquivo.zip">duplicado</a>
</body></html>`;

{
  const links = S.extractLinks(HTML, 'https://origem.com/pagina.html');
  const urls = links.map(l => l.url);
  const has = (u) => assert.ok(urls.includes(u), 'faltou ' + u + '\n' + urls.join('\n'));

  has('https://cdn.exemplo.com/abs/arquivo.zip');   // <base> aplicado
  has('https://cdn.exemplo.com/base/rel/doc.pdf');
  has('https://cdn.exemplo.com/base/semquote.mp3'); // atributo sem aspas
  has('https://cdn.exemplo.com/base/foto.jpg');
  has('https://cdn.exemplo.com/base/foto-2x.jpg');  // srcset
  has('https://cdn.exemplo.com/base/capa.png');     // poster
  has('https://outro.host/video.webm');             // protocol-relative
  has('https://cdn.exemplo.com/base/promo.mp4');    // meta og:
  has('https://stream.host/live/index.m3u8');       // embutido em JS
  has('https://stream.host/back.mp4');
  assert.ok(urls.some(u => u.startsWith('magnet:?xt=urn:btih:DEADBEEF')));
  ok('extractLinks: <base>, relativo, sem aspas, srcset, poster, og:, //host, JS embutido, magnet');

  assert.ok(!urls.some(u => /^javascript:|^mailto:/i.test(u)), 'esquema perigoso vazou');
  assert.ok(!urls.some(u => u.endsWith('#topo')), 'âncora vazou');
  assert.strictEqual(urls.filter(u => u === 'https://cdn.exemplo.com/abs/arquivo.zip').length, 1);
  ok('extractLinks: descarta javascript:/mailto:/âncoras e deduplica');

  const zip = links.find(l => l.url.endsWith('/abs/arquivo.zip'));
  assert.strictEqual(zip.text, 'Baixar "ZIP"');
  const pdf = links.find(l => l.url.endsWith('doc.pdf'));
  assert.strictEqual(pdf.text, 'Manual PDF');
  ok('extractLinks: texto da âncora com entidades e tags internas resolvido');

  assert.strictEqual(S.extractTitle(HTML), 'Página & Teste');
  ok('extractTitle: título com entidade decodificada');
}
{
  assert.deepStrictEqual(S.extractLinks('', 'https://a/'), []);
  assert.deepStrictEqual(S.extractLinks(null, null), []);
  assert.deepStrictEqual(S.extractLinks('<a href="rel.zip">x</a>', null), []); // sem base, relativo é descartado
  ok('extractLinks: HTML vazio/nulo e relativo sem base não quebram');
}

// --------------------------------------------------------------- parseLinks
{
  const txt = `Olha:
   https://a.com/1.zip , https://a.com/2.zip;
   ftp://b.net/c.iso
   magnet:?xt=urn:btih:AA&dn=X
   (https://a.com/3.mp4)
   nada aqui`;
  const got = S.parseLinks(txt);
  assert.ok(got.includes('https://a.com/1.zip') && got.includes('https://a.com/2.zip'));
  assert.ok(got.includes('ftp://b.net/c.iso') && got.includes('https://a.com/3.mp4'));
  assert.ok(got.some(u => u.startsWith('magnet:')));
  ok('parseLinks: texto solto com vírgula/parênteses/quebras -> ' + got.length + ' links');
}

// -------------------------------------------------------------- filterLinks
{
  const links = [
    { url: 'https://a/f.mp4', kind: 'video', ext: 'mp4', host: 'a', size: 5e6, text: 'Aula 1', filename: 'f.mp4' },
    { url: 'https://a/f.zip', kind: 'archive', ext: 'zip', host: 'a', size: 100, text: '', filename: 'f.zip' },
    { url: 'https://b/g.mp4', kind: 'video', ext: 'mp4', host: 'b', size: 9e6, text: 'Trailer', filename: 'g.mp4' }
  ];
  assert.strictEqual(S.filterLinks(links, { kinds: ['video'] }).length, 2);
  assert.strictEqual(S.filterLinks(links, { exts: ['.zip'] }).length, 1);
  assert.strictEqual(S.filterLinks(links, { sameHost: true, host: 'a' }).length, 2);
  assert.strictEqual(S.filterLinks(links, { minSize: 1e6 }).length, 2);
  assert.strictEqual(S.filterLinks(links, { include: 'aula' }).length, 1);
  assert.strictEqual(S.filterLinks(links, { exclude: 'trailer' }).length, 2);
  assert.strictEqual(S.filterLinks(links, { include: '[' }).length, 3); // regex inválida é ignorada
  ok('filterLinks: tipo, extensão, host, tamanho, incluir/excluir; regex inválida não derruba');
}

// ------------------------------------------------------ sniff real por HTTP
(async () => {
  const PAGE = `<html><head><title>Downloads</title></head><body>
    <a href="/files/a.zip">A</a><a href="/files/b.mp4">B</a>
    <a href="/files/c.jpg">C</a><a href="/outra.html">Outra</a></body></html>`;
  const BIN = Buffer.alloc(4096, 7);

  const srv = http.createServer((req, res) => {
    if (req.url === '/pagina') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); return; }
    if (req.url === '/direto.bin') { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BIN.length }); res.end(BIN); return; }
    if (req.url.startsWith('/files/')) {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (m) { res.writeHead(206, { 'content-range': `bytes 0-0/${BIN.length}`, 'content-length': 1, 'accept-ranges': 'bytes' }); res.end(BIN.subarray(0, 1)); return; }
      res.writeHead(200, { 'content-length': BIN.length, 'accept-ranges': 'bytes' }); res.end(BIN); return;
    }
    res.writeHead(404); res.end();
  });
  const port = await new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  const BASE = `http://127.0.0.1:${port}`;

  const r1 = await S.sniff(`${BASE}/pagina`);
  assert.strictEqual(r1.title, 'Downloads');
  assert.strictEqual(r1.total, 4);
  assert.ok(r1.links.find(l => l.kind === 'video' && l.filename === 'b.mp4'));
  ok(`sniff: baixou a página real e classificou ${r1.total} links`);

  const r2 = await S.sniff(`${BASE}/pagina`, { filter: { kinds: ['archive', 'video'] } });
  assert.strictEqual(r2.links.length, 2);
  ok('sniff: filtro por categoria aplicado na varredura (2 de 4)');

  const r3 = await S.sniff(`${BASE}/pagina`, { filter: { kinds: ['archive'] }, probe: true });
  assert.strictEqual(r3.links[0].size, BIN.length);
  assert.strictEqual(r3.links[0].ranges, true);
  ok('sniff+probe: tamanho real (' + r3.links[0].size + ' B) e suporte a Range detectados');

  const r4 = await S.sniff(`${BASE}/direto.bin`);
  assert.strictEqual(r4.total, 1);
  assert.strictEqual(r4.links[0].url, `${BASE}/direto.bin`);
  ok('sniff: endereço que não é HTML vira o próprio arquivo (não tenta varrer)');

  const r5 = await S.sniff(`${BASE}/pagina`, { html: '<a href="https://x.com/z.iso">z</a>' });
  assert.strictEqual(r5.links.length, 1);
  assert.strictEqual(r5.links[0].kind, 'archive');
  ok('sniff: aceita HTML pronto do navegador (preserva sessão/JS) sem refazer a requisição');

  let err = '';
  try { await S.sniff(`${BASE}/inexistente`); } catch (e) { err = e.message; }
  assert.match(err, /HTTP 404/);
  try { await S.sniff(''); } catch (e) { err = e.message; }
  assert.match(err, /ausente/);
  try { await S.sniff('magnet:?xt=1'); } catch (e) { err = e.message; }
  assert.match(err, /HTTP\/HTTPS/);
  ok('sniff: erros tratados (404, URL vazia, esquema não varrível)');

  srv.close();
  console.log(`\n${pass} verificações do identificador de links passaram ✔`);
})().catch(e => { console.error('\nFALHA:', e); process.exit(1); });
