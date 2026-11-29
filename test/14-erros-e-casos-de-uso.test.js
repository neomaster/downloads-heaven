'use strict';
/**
 * Camada de erros estruturados e camada de casos de uso.
 * Verifica classificação de falhas, decisão de nova tentativa, transporte pela
 * ponte, validação de entrada e o relatório de sucesso parcial dos lotes.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const E = require(APP_ROOT + '/src/core/errors');
const { createUseCases } = require(APP_ROOT + '/src/core/usecases');
const TransferManager = require(APP_ROOT + '/src/main/transfer-manager');
const { IntegrationServer } = require(APP_ROOT + '/src/main/integration-server');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// ============================================================ erros

{
  const e = E.appError('disk.no_space', { data: { need: 10 } });
  assert.strictEqual(e.code, 'disk.no_space');
  assert.strictEqual(e.category, 'disk');
  assert.strictEqual(e.retryable, false);
  assert.match(e.message, /insuficiente/i);
  assert.strictEqual(e.data.need, 10);
  assert.strictEqual(e.name, 'AppError');
  assert.ok(e instanceof Error, 'AppError precisa continuar sendo um Error');
  ok('AppError carrega código, categoria, retryable e dados — e ainda é um Error');
}
{
  const e = E.appError('input.url_unsupported', { detail: 'ftp2://x' });
  assert.match(e.message, /ftp2:\/\/x$/);
  ok('detail completa a mensagem padrão sem perder o código');
}
{
  // erros de sistema viram categorias tratáveis
  const casos = [
    ['ENOTFOUND', 'net.dns', true], ['ECONNREFUSED', 'net.refused', true],
    ['ECONNRESET', 'net.reset', true], ['ETIMEDOUT', 'net.timeout', true],
    ['ENOSPC', 'disk.no_space', false], ['EACCES', 'disk.permission', false],
    ['ENOENT', 'disk.not_found', false], ['EMFILE', 'disk.too_many_files', true]
  ];
  for (const [syscall, code, retry] of casos) {
    const raw = Object.assign(new Error('falhou'), { code: syscall });
    const e = E.wrap(raw);
    assert.strictEqual(e.code, code, syscall + ' -> ' + e.code);
    assert.strictEqual(e.retryable, retry, syscall + ' retryable');
    assert.strictEqual(e.data.syscall, syscall);
  }
  ok('8 erros de sistema (ENOTFOUND, ENOSPC, EACCES…) mapeados para código, categoria e política de retry');
}
{
  const casos = [[401, 'http.unauthorized', false], [403, 'http.forbidden', false], [404, 'http.not_found', false],
                 [429, 'net.timeout', true], [500, 'http.server_error', true], [503, 'http.server_error', true],
                 [418, 'http.client_error', false]];
  for (const [status, code, retry] of casos) {
    const e = E.wrap(new Error('HTTP ' + status));
    assert.strictEqual(e.code, code, status + ' -> ' + e.code);
    assert.strictEqual(e.retryable, retry, status + ' retryable');
    assert.strictEqual(e.data.status, status);
  }
  ok('status HTTP viram códigos: 401/403/404 não repetem, 429/5xx repetem');
}
{
  assert.strictEqual(E.wrap(new Error('Checksum sha256 não confere')).code, 'integrity.checksum');
  assert.strictEqual(E.wrap(new Error('interrompido')).code, 'state.interrupted');
  assert.strictEqual(E.wrap(new Error('servidor sem suporte a Range (HTTP 200)')).code, 'http.range_unsupported');
  assert.strictEqual(E.wrap(new Error('Excesso de redirecionamentos')).code, 'net.redirect_loop');
  assert.strictEqual(E.wrap(new Error('self-signed certificate in chain')).code, 'net.tls');
  ok('mensagens de bibliotecas (checksum, Range, redirecionamentos, TLS) reconhecidas por padrão');
}
{
  const original = E.appError('auth.expired');
  assert.strictEqual(E.wrap(original), original, 'wrap não deve reembrulhar');
  const comDados = E.wrap(original, 'app.unknown', { id: 7 });
  assert.strictEqual(comDados.data.id, 7);
  ok('wrap é idempotente e acumula dados de contexto');
}
{
  for (const v of [null, undefined, '', 0, {}, [], 'texto solto']) {
    const e = E.wrap(v);
    assert.ok(e.code, 'sem código para ' + JSON.stringify(v));
    assert.strictEqual(typeof e.message, 'string');
  }
  ok('wrap aceita qualquer entrada (null, objeto, texto) sem lançar');
}
{
  // transporte pela ponte (IPC do Electron / comando do Tauri)
  const wire = E.toWire(E.appError('http.not_found', { data: { url: 'https://x/y' } }));
  assert.ok(wire.startsWith('DH_ERR:'));
  const back = E.fromWire('Error invoking remote method: Error: ' + wire);
  assert.strictEqual(back.code, 'http.not_found');
  assert.strictEqual(back.category, 'http');
  assert.strictEqual(back.data.url, 'https://x/y');
  const cru = E.fromWire('Error: coisa qualquer');
  assert.strictEqual(cru.code, 'app.unknown');
  assert.strictEqual(cru.message, 'coisa qualquer');
  ok('toWire/fromWire preservam o erro através da ponte, mesmo com o prefixo do Electron');
}
{
  // o decodificador embutido no preload (sandbox) entende o mesmo formato
  const preload = fs.readFileSync(APP_ROOT + '/src/preload.js', 'utf8');
  const bridge = fs.readFileSync(APP_ROOT + '/src/renderer/bridge-tauri.js', 'utf8');
  assert.ok(preload.includes("WIRE_PREFIX = 'DH_ERR:'"), 'preload sem o mesmo prefixo');
  assert.ok(bridge.includes("WIRE_PREFIX = 'DH_ERR:'"), 'ponte do Tauri sem o mesmo prefixo');
  assert.ok(!/require\('\.\/core/.test(preload), 'preload em sandbox não pode carregar módulos do projeto');
  ok('preload e ponte decodificam o mesmo formato — e o preload não depende de require (sandbox)');
}

// ============================================================ casos de uso

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-uc-'));
const eventos = [];
const avisos = [];
let janelas = 0;

const settings = {
  downloadDir: path.join(TMP, 'dl'), maxActive: 2, segments: 2, autoRetry: 0,
  browserIntegration: false, integrationToken: '', organize: false, checkDiskSpace: false,
  speedSchedule: [], rssFeeds: []
};
fs.mkdirSync(settings.downloadDir, { recursive: true });

const manager = new TransferManager({
  settings,
  stateFile: path.join(TMP, 'transfers.json'),
  statsFile: path.join(TMP, 'stats.json'),
  onUpdate: () => {}
});
const integration = new IntegrationServer({ onAdd: () => ({ id: 'x' }) });
let salvou = 0;

const uc = createUseCases({
  manager, integration, settings,
  saveSettings: () => { salvou++; },
  host: {
    showWindow: () => { janelas++; },
    notify: (t, b) => avisos.push({ t, b }),
    emit: (ev, data) => eventos.push({ ev, data }),
    startIntegration: () => { eventos.push({ ev: 'integration:start' }); },
    stopIntegration: () => { eventos.push({ ev: 'integration:stop' }); }
  }
});

(async () => {
  // ---- validação de entrada ----
  {
    const casos = [['', 'input.url_missing'], ['   ', 'input.url_missing'],
                   ['javascript:alert(1)', 'input.url_unsupported'], ['sem-esquema', 'input.url_unsupported'],
                   ['file:///etc/passwd', 'input.url_unsupported'], [null, 'input.url_missing']];
    for (const [entrada, code] of casos) {
      let got = '';
      try { uc.addDownload({ url: entrada }); } catch (e) { got = e.code; }
      assert.strictEqual(got, code, JSON.stringify(entrada) + ' -> ' + got);
    }
    assert.strictEqual(manager.list().length, 0, 'nada deveria ter entrado na fila');
    ok('addDownload recusa 6 entradas inválidas com o código certo, sem sujar a fila');
  }
  {
    const t = uc.addDownload({ url: 'https://exemplo.com/arq.zip' });
    assert.ok(t.id);
    assert.strictEqual(t.protocol, 'https');
    manager.remove(t.id);
    // arquivos locais .torrent/.metalink continuam aceitos
    const t2 = uc.addDownload({ url: '/tmp/algum.torrent' });
    assert.strictEqual(t2.protocol, 'torrent');
    manager.remove(t2.id);
    const winPath = 'C:\\Users\\dj\\Downloads\\filme.torrent';
    const t3 = uc.addDownload({ url: winPath });
    assert.strictEqual(t3.protocol, 'torrent');
    manager.remove(t3.id);
    const t4 = uc.addDownload({ url: 'file:///C:/temp/x.torrent' });
    assert.strictEqual(t4.protocol, 'torrent');
    assert.ok(!/^file:/i.test(t4.url), 'file:// deve virar caminho nativo');
    manager.remove(t4.id);
    ok('addDownload aceita URL remota e também .torrent/.metalink do disco (Unix, Windows, file://)');
  }
  {
    let code = '';
    try { uc.addUpload({ filePath: '/nao/existe.bin', protocol: 'ftp' }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'input.file_missing');
    try { uc.addUpload({ filePath: __filename }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'input.field_required');
    ok('addUpload exige arquivo existente e protocolo');
  }

  // ---- lote com sucesso parcial ----
  {
    const r = uc.addMany([
      'https://a.com/1.zip',
      { url: 'https://a.com/2.mp4', destDir: path.join(TMP, 'outro') },
      'javascript:void(0)',
      '',
      'magnet:?xt=urn:btih:AA&dn=X'
    ], { referer: 'https://a.com/pagina', cookie: 'sid=1' });

    assert.strictEqual(r.total, 5);
    assert.strictEqual(r.added.length, 3);
    assert.strictEqual(r.failed.length, 2);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.failed[0].error.code, 'input.url_unsupported');
    assert.strictEqual(r.failed[1].error.code, 'input.url_missing');
    assert.ok(r.failed.every(f => typeof f.error.message === 'string'), 'falha sem mensagem legível');
    // contexto do lote herdado por quem não trouxe o seu
    assert.strictEqual(r.added[0].referer, 'https://a.com/pagina');
    assert.strictEqual(r.added[0].cookie, 'sid=1');
    assert.strictEqual(r.added[1].destDir, path.join(TMP, 'outro'));
    r.added.forEach(t => manager.remove(t.id));
    ok('addMany devolve sucesso parcial: 3 na fila, 2 recusados com código, e herda referer/cookie do lote');
  }
  {
    const r = uc.addMany([]);
    assert.deepStrictEqual([r.total, r.added.length, r.failed.length], [0, 0, 0]);
    assert.strictEqual(r.ok, true);
    ok('lote vazio não quebra nem inventa erro');
  }

  // ---- área de transferência ----
  {
    eventos.length = 0;
    assert.strictEqual(uc.clipboard('nada de link aqui').type, 'none');
    assert.strictEqual(eventos.length, 0);

    const um = uc.clipboard('olha isso: https://site.com/arquivo.iso');
    assert.strictEqual(um.type, 'link');
    assert.strictEqual(eventos.pop().ev, 'clipboard:link');

    const varios = uc.clipboard('https://s/1.zip https://s/2.zip magnet:?xt=urn:btih:BB');
    assert.strictEqual(varios.type, 'links');
    assert.strictEqual(varios.result.links.length, 3);
    const ev = eventos.pop();
    assert.strictEqual(ev.ev, 'links:found');
    assert.strictEqual(ev.data.links.length, 3);
    ok('clipboard: nenhum link não faz nada, um link abre o download, vários abrem o coletor');
  }

  // ---- entrega vinda do navegador ----
  {
    avisos.length = 0; janelas = 0;
    const t = uc.handoff({ url: 'https://site.com/x.bin', referer: 'https://site.com', cookie: 'a=1' });
    assert.strictEqual(t.cookie, 'a=1');
    assert.strictEqual(janelas, 1, 'a janela deveria ter sido trazida à frente');
    assert.strictEqual(avisos.length, 1);
    manager.remove(t.id);

    const r = uc.handoffBatch(['https://s/a.zip', 'lixo']);
    assert.strictEqual(r.added.length, 1);
    assert.strictEqual(r.failed.length, 1);
    assert.match(avisos.pop().b, /1 na fila · 1 ignorado/);
    r.added.forEach(x => manager.remove(x.id));
    ok('handoff/handoffBatch mostram a janela e avisam quantos entraram e quantos foram ignorados');
  }

  // ---- varredura de links ----
  {
    let code = '';
    try { await uc.sniff({}); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'input.page_missing');
    try { await uc.sniff({ url: 'magnet:?xt=1' }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'input.page_invalid');

    const srv = http.createServer((req, res) => {
      if (req.url === '/erro') { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<a href="/a.zip">A</a><a href="/b.mp4">B</a>');
    });
    const port = await new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

    const out = await uc.sniff({ url: `http://127.0.0.1:${port}/p` });
    assert.strictEqual(out.links.length, 2);

    try { await uc.sniff({ url: `http://127.0.0.1:${port}/erro` }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 'http.not_found', 'o 404 da página deveria virar http.not_found');

    eventos.length = 0;
    await uc.grab({ url: `http://127.0.0.1:${port}/p` });
    assert.strictEqual(eventos[0].ev, 'links:found');
    srv.close();
    ok('sniff valida a página, converte o 404 em http.not_found, e grab dispara links:found');
  }

  // ---- mídias e integração ----
  {
    eventos.length = 0;
    const r = uc.recordMedia({ tabUrl: 'https://tv/1', items: [{ url: 'https://cdn/a.m3u8' }, { url: 'nada' }] });
    assert.strictEqual(r.count, 1);
    assert.strictEqual(eventos.pop().ev, 'media:found');
    assert.strictEqual(uc.listMedia().length, 1);
    uc.clearMedia();
    assert.strictEqual(uc.listMedia().length, 0);

    salvou = 0;
    const info = uc.setIntegrationToken('  chave  ');
    assert.strictEqual(settings.integrationToken, 'chave', 'o token deveria ser aparado');
    assert.strictEqual(integration.token, 'chave');
    assert.strictEqual(info.needsToken, true);
    assert.strictEqual(salvou, 1, 'a mudança precisa ser persistida');
    uc.setIntegrationToken('');
    assert.strictEqual(integration.token, null);
    ok('recordMedia/listMedia/clearMedia e setIntegrationToken (aparado, aplicado e persistido)');
  }

  // ---- configurações validadas ----
  {
    const casos = [{ maxActive: 0 }, { maxActive: 999 }, { segments: 0 }, { segments: 99 }, { proxyEnabled: true, proxyUrl: '' }];
    for (const patch of casos) {
      let code = '';
      try { uc.updateSettings(patch); } catch (e) { code = e.code; }
      assert.strictEqual(code, 'input.field_required', JSON.stringify(patch) + ' -> ' + code);
    }
    assert.strictEqual(settings.maxActive, 2, 'o valor inválido não pode ter sido aplicado');

    salvou = 0;
    uc.updateSettings({ maxActive: 6, segments: 16 });
    assert.strictEqual(settings.maxActive, 6);
    assert.strictEqual(salvou, 1);

    eventos.length = 0;
    uc.updateSettings({ browserIntegration: true });
    assert.strictEqual(eventos.pop().ev, 'integration:start');
    uc.updateSettings({ browserIntegration: false });
    assert.strictEqual(eventos.pop().ev, 'integration:stop');
    ok('updateSettings recusa 5 valores fora de faixa, persiste os válidos e liga/desliga a integração');
  }

  manager.shutdown();
  console.log(`\n${pass} verificações de erros e casos de uso passaram ✔`);
  process.exit(0);
})().catch(e => { console.error('\nFALHA:', e); process.exit(1); });
