'use strict';
/**
 * Teste de aceitação do APLICATIVO COMPILADO (Tauri + sidecar).
 *
 * Sobe o binário real num display virtual, conversa com ele pelo servidor de
 * integração (o mesmo caminho que a extensão do navegador usa) e confere:
 * handshake, coleta de links de uma página real, download efetivo em disco e
 * resposta de erro estruturada.
 */

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

function temXvfb() {
  return require('child_process').spawnSync('which', ['xvfb-run']).status === 0;
}

const APP_ROOT = require('path').join(__dirname, '..');
const APP = path.join(APP_ROOT, 'src-tauri', 'target', 'release', 'downloads-heaven');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-app-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function req(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: 47921, method, path: pathname, timeout: 15000,
      headers: { 'content-type': 'application/json', ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) }
    }, (res) => {
      let b = ''; res.on('data', d => b += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject);
    r.on('timeout', () => { r.destroy(new Error('timeout')); });
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // este teste só roda quando o aplicativo já foi compilado (npm run tauri:build)
  // e existe um display (ou xvfb) disponível
  if (!fs.existsSync(APP)) {
    console.log('— pulado: o aplicativo ainda não foi compilado (npm run tauri:build)');
    process.exit(0);
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !temXvfb()) {
    console.log('— pulado: sem display nem xvfb-run disponível');
    process.exit(0);
  }

  // Se já houver um Downloads Heaven ouvindo na porta padrão (o próprio app do
  // usuário, ou uma sobra de execução anterior), este teste conversaria com ele
  // em vez do binário recém-construído. Melhor pular do que dar falso resultado.
  const portaOcupada = await new Promise((resolve) => {
    const s = require('net').createServer();
    s.once('error', () => resolve(true));
    s.once('listening', () => s.close(() => resolve(false)));
    s.listen(47921, '127.0.0.1');
  });
  if (portaOcupada) {
    console.log('— pulado: a porta 47921 já está em uso por outra instância');
    process.exit(0);
  }

  // página + arquivo servidos localmente
  const CONTEUDO = Buffer.alloc(64 * 1024, 9);
  const PAGE = `<html><head><title>Downloads do curso</title></head><body>
    <a href="/arquivos/aula.mp4">Aula</a>
    <a href="/arquivos/material.zip">Material</a>
    <a href="/sobre.html">Sobre</a></body></html>`;
  const web = http.createServer((q, res) => {
    if (q.url === '/pagina') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); return; }
    const m = /bytes=(\d+)-(\d*)/.exec(q.headers.range || '');
    if (m) {
      const s = +m[1], e = m[2] ? +m[2] : CONTEUDO.length - 1;
      res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${CONTEUDO.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' });
      res.end(CONTEUDO.subarray(s, e + 1));
      return;
    }
    res.writeHead(200, { 'content-length': CONTEUDO.length, 'accept-ranges': 'bytes' });
    res.end(CONTEUDO);
  });
  const porta = await new Promise(r => web.listen(0, '127.0.0.1', () => r(web.address().port)));

  // sobe o app num display virtual
  const usarXvfb = process.platform === 'linux' && temXvfb();
  const app = usarXvfb
    ? spawn('xvfb-run', ['-a', '--server-args=-screen 0 1280x900x24', APP], {
    env: { ...process.env, WEBKIT_DISABLE_COMPOSITING_MODE: '1', WEBKIT_DISABLE_DMABUF_RENDERER: '1', HOME: TMP },
      stdio: ['ignore', 'pipe', 'pipe'], detached: true
    })
    : spawn(APP, [], { env: { ...process.env, HOME: TMP }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let saida = '';
  app.stdout.on('data', d => { saida += d; });
  app.stderr.on('data', d => { saida += d; });

  const encerrar = () => { try { process.kill(-app.pid, 'SIGKILL'); } catch (_) {} };
  process.on('exit', encerrar);

  // espera o servidor de integração responder (prova que o sidecar subiu)
  let ping = null;
  for (let i = 0; i < 40 && !ping; i++) {
    await sleep(500);
    try { const r = await req('GET', '/ping'); if (r.status === 200) ping = r.body; } catch (_) { /* ainda subindo */ }
  }
  assert.ok(ping, 'o app não abriu o servidor de integração em 20s.\nSaída:\n' + saida.slice(-1500));
  assert.strictEqual(ping.app, 'Downloads Heaven');
  ok(`aplicativo compilado sobe e o núcleo responde na porta 47921 (versão ${ping.version})`);

  assert.deepStrictEqual(ping.capabilities.sort(), ['add', 'add-batch', 'grab', 'media', 'sniff']);
  ok('o binário anuncia as 5 capacidades — as camadas novas foram para dentro do executável');

  // coleta de links numa página real
  const sniff = await req('POST', '/sniff', { url: `http://127.0.0.1:${porta}/pagina` });
  assert.strictEqual(sniff.status, 200);
  assert.strictEqual(sniff.body.title, 'Downloads do curso');
  assert.strictEqual(sniff.body.links.length, 3);
  assert.ok(sniff.body.links.find(l => l.kind === 'video'));
  assert.ok(sniff.body.links.find(l => l.kind === 'archive'));
  ok('identificação de links funcionando no binário: 3 links classificados de uma página real');

  // download de verdade, gravado em disco
  const destino = path.join(TMP, 'baixados');
  const add = await req('POST', '/add', { url: `http://127.0.0.1:${porta}/arquivos/material.zip`, destDir: destino });
  assert.strictEqual(add.status, 200);
  assert.ok(add.body.id, 'sem id de transferência');

  let arquivo = null;
  for (let i = 0; i < 40 && !arquivo; i++) {
    await sleep(500);
    try {
      const f = fs.readdirSync(destino).filter(n => !n.endsWith('.dh.json'));
      if (f.length && fs.statSync(path.join(destino, f[0])).size === CONTEUDO.length) arquivo = f[0];
    } catch (_) { /* ainda não criou */ }
  }
  assert.ok(arquivo, 'o arquivo não foi baixado em 20s');
  assert.ok(fs.readFileSync(path.join(destino, arquivo)).equals(CONTEUDO), 'conteúdo divergente');
  ok(`download real concluído pelo aplicativo compilado: ${arquivo} (${CONTEUDO.length} bytes, íntegro)`);

  // lote com item inválido: relatório parcial atravessa o binário
  const lote = await req('POST', '/add-batch', {
    links: [`http://127.0.0.1:${porta}/arquivos/a.bin`, 'javascript:alert(1)'],
    destDir: path.join(TMP, 'lote')
  });
  assert.strictEqual(lote.status, 200);
  assert.strictEqual(lote.body.added, 1);
  ok('lote pelo binário: 1 aceito e o item perigoso descartado');

  // erro estruturado
  const erro = await req('POST', '/grab', { url: 'ftp://x/y' });
  assert.strictEqual(erro.status, 400);
  assert.strictEqual(erro.body.code, 'input.page_invalid', JSON.stringify(erro.body));
  assert.strictEqual(erro.body.category, 'input');
  ok('erro estruturado (code + category) sai correto do aplicativo compilado');

  // segurança preservada no binário
  const bloqueado = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ url: 'https://mal/x.exe' });
    const r = http.request({
      host: '127.0.0.1', port: 47921, method: 'POST', path: '/add',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), origin: 'https://site-qualquer.com' }
    }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(b || '{}') })); });
    r.on('error', reject); r.write(data); r.end();
  });
  assert.strictEqual(bloqueado.status, 403);
  assert.strictEqual(bloqueado.body.code, 'sec.origin_denied');
  ok('uma página comum continua sem conseguir enfileirar downloads no app instalado (403)');

  encerrar();
  web.close();
  console.log(`\n${pass} verificações do APLICATIVO COMPILADO passaram ✔`);
  process.exit(0);
})().catch((e) => {
  console.error('\nFALHA:', e);
  process.exit(1);
});
