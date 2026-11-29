'use strict';
// Verifica: OneDrive (roteamento, validação, PKCE, caminho do item) e a
// integração com navegadores (servidor local /ping e /add com CORS + token,
// protocolo downloadsheaven://, roteamento no manager).

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = APP_ROOT;
const onedrive = require(path.join(ROOT, 'src/main/protocols/onedrive.js'));
const { IntegrationServer, DEFAULT_PORT, parseProtocolUrl } = require(path.join(ROOT, 'src/main/integration-server.js'));
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-int-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

function postJson(port, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/add', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on('error', reject); req.end(data);
  });
}
function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); }).on('error', reject);
  });
}

(async () => {
  // ===== 1. OneDrive: PKCE (challenge = base64url(sha256(verifier))) =====
  {
    const { verifier, challenge } = onedrive.makePkce();
    const expect = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (challenge !== expect) throw new Error('PKCE challenge incorreto');
    if (!/^[A-Za-z0-9\-_]{43,}$/.test(verifier)) throw new Error('verifier fora do padrão');
    ok('OneDrive: PKCE gera verifier + challenge S256 corretos');
  }

  // ===== 2. OneDrive: caminho do item no Graph (pasta + nome, URL-encoded) =====
  {
    if (onedrive.graphItemPath({ folderPath: '/Backups/2026/' }, 'arquivo com espaço.zip') !== 'Backups/2026/arquivo%20com%20espa%C3%A7o.zip')
      throw new Error('graphItemPath errado: ' + onedrive.graphItemPath({ folderPath: '/Backups/2026/' }, 'arquivo com espaço.zip'));
    if (onedrive.graphItemPath({}, 'raiz.txt') !== 'raiz.txt') throw new Error('graphItemPath raiz errado');
    ok('OneDrive: monta o caminho do item no Graph (pasta opcional + nome URL-encoded)');
  }

  // ===== 3. OneDrive: validação de conexão e apenas-upload =====
  {
    onedrive.setTokenPath(path.join(TMP, 'od-token.json'));
    if (onedrive.status().connected) throw new Error('não deveria estar conectado');
    let e1 = ''; try { await (await onedrive.start({ kind: 'upload', filePath: __filename, target: {} }, { settings: {}, onProgress() {} })).done; } catch (e) { e1 = e.message; }
    if (!/não conectado/i.test(e1)) throw new Error('devia exigir conexão: ' + e1);
    let e2 = ''; try { await onedrive.start({ kind: 'download', url: 'x' }, { settings: {}, onProgress() {} }); } catch (e) { e2 = e.message; }
    if (!/apenas upload/i.test(e2)) throw new Error('download devia ser recusado: ' + e2);
    ok('OneDrive: exige conexão para upload e recusa download (só upload)');
  }

  // ===== 4. OneDrive: roteamento no manager (upload protocol=onedrive) =====
  {
    const mgr = new TransferManager({ settings: { downloadDir: TMP, maxActive: 0 }, stateFile: path.join(TMP, 's.json'), statsFile: path.join(TMP, 'st.json'), onUpdate: () => {}, onEvent: () => {} });
    const t = mgr.addUpload({ filePath: __filename, protocol: 'onedrive', target: { folderPath: 'X' } });
    const h = mgr._handlerFor(t);
    if (h !== onedrive) throw new Error('manager não roteou upload para o handler do OneDrive');
    ok('OneDrive: manager roteia upload protocol=onedrive para o handler certo');
    mgr.shutdown();
  }

  // ===== 5. Servidor de integração: /ping + CORS =====
  {
    const srv = new IntegrationServer({ onAdd: () => ({ id: 'x' }), version: '9.9.9' });
    const port = await srv.start(0);
    const ping = await get(port, '/ping');
    const j = JSON.parse(ping.body);
    if (j.app !== 'Downloads Heaven' || j.version !== '9.9.9') throw new Error('ping errado');
    if (ping.headers['access-control-allow-origin'] !== '*') throw new Error('sem CORS no ping');
    ok('integração: GET /ping responde com app/versão e CORS liberado');
    srv.stop();
  }

  // ===== 6. Servidor: POST /add enfileira; rejeita URL inválida =====
  {
    const added = [];
    const srv = new IntegrationServer({ onAdd: (o) => { added.push(o); return { id: 'id-' + added.length }; } });
    const port = await srv.start(0);
    const good = await postJson(port, { url: 'https://exemplo.com/a.iso', referer: 'https://site.com', userAgent: 'X/1' });
    const gj = JSON.parse(good.body);
    if (good.status !== 200 || !gj.ok || gj.id !== 'id-1') throw new Error('add válido falhou: ' + good.body);
    if (added[0].url !== 'https://exemplo.com/a.iso' || added[0].referer !== 'https://site.com') throw new Error('opts não repassadas');
    const bad = await postJson(port, { url: 'javascript:alert(1)' });
    if (bad.status !== 400) throw new Error('URL inválida deveria dar 400');
    const magnet = await postJson(port, { url: 'magnet:?xt=urn:btih:abc' });
    if (JSON.parse(magnet.body).ok !== true) throw new Error('magnet deveria ser aceito');
    ok('integração: POST /add enfileira (com referer/UA), aceita magnet e rejeita URL não permitida (400)');
    srv.stop();
  }

  // ===== 7. Servidor: token opcional (X-DH-Token) =====
  {
    const srv = new IntegrationServer({ onAdd: () => ({ id: 'x' }), token: 'segredo' });
    const port = await srv.start(0);
    const noTok = await postJson(port, { url: 'https://x/y' });
    if (noTok.status !== 403) throw new Error('sem token deveria dar 403');
    const withTok = await postJson(port, { url: 'https://x/y' }, { 'X-DH-Token': 'segredo' });
    if (withTok.status !== 200) throw new Error('com token deveria passar');
    ok('integração: token opcional (X-DH-Token) barra requisições sem credencial (403)');
    srv.stop();
  }

  // ===== 8. Protocolo downloadsheaven:// (bookmarklet/IE) =====
  {
    const p = parseProtocolUrl('downloadsheaven://add?url=' + encodeURIComponent('https://ex.com/f.zip') + '&referer=' + encodeURIComponent('https://ex.com') + '&ua=Mozilla%2F5');
    if (!p || p.action !== 'add' || p.url !== 'https://ex.com/f.zip' || p.referer !== 'https://ex.com' || p.userAgent !== 'Mozilla/5') throw new Error('parse do protocolo errado: ' + JSON.stringify(p));
    if (parseProtocolUrl('downloadsheaven://add?url=javascript:evil') !== null) throw new Error('protocolo deveria rejeitar URL não permitida');
    if (parseProtocolUrl('http://normal.com') !== null) throw new Error('só downloadsheaven:// deve ser aceito');
    ok('protocolo downloadsheaven:// interpreta add?url=…&referer=…&ua=… e rejeita URLs inválidas');
  }

  // ===== 9. Porta padrão conhecida pela extensão =====
  {
    if (DEFAULT_PORT !== 47921) throw new Error('porta padrão divergente do que as extensões usam');
    const ext = fs.readFileSync(path.join(ROOT, 'integrations/chrome/background.js'), 'utf8');
    if (!ext.includes('47921')) throw new Error('extensão Chrome não usa a porta padrão');
    ok('integração: porta padrão (47921) coerente entre app e extensões');
  }

  console.log(`\n${pass} verificações de OneDrive + integração passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
