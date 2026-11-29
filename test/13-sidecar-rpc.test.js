'use strict';
// Valida o sidecar (src/core/server.js) ponta-a-ponta: sobe o processo, fala
// JSON-RPC por stdio e exercita cada método e fluxo de E/S, incluindo eventos
// e a cifragem em repouso (fallback AES sem Electron).

const APP_ROOT = require('path').join(__dirname, '..');

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');

const ROOT = APP_ROOT;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-rpc-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// servidor HTTP de teste
const payload = crypto.randomBytes(1024 * 1024);
const HASH = crypto.createHash('sha256').update(payload).digest('hex');
const srv = http.createServer((req, res) => {
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (m) { const s = +m[1], e = m[2] ? +m[2] : payload.length - 1; res.writeHead(206, { 'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="rpc.bin"' }); res.end(payload.subarray(s, e + 1)); }
  else { res.writeHead(200, { 'content-length': payload.length, 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="rpc.bin"' }); res.end(payload); }
});

// cliente RPC
let child, rl, nextId = 1;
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
function waitReady() {
  return new Promise((resolve) => { const chk = () => events.some(e => e.event === 'ready') ? resolve() : setTimeout(chk, 30); chk(); });
}

(async () => {
  const port = await new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

  child = spawn(process.execPath, [path.join(ROOT, 'src/core/server.js')], { env: { ...process.env, DH_USERDATA: TMP }, stdio: ['pipe', 'pipe', 'inherit'] });
  rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    line = line.trim(); if (!line) return;
    let msg; try { msg = JSON.parse(line); } catch (_) { return; }
    if (msg.id != null && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.result); }
    else if (msg.event) events.push(msg);
  });

  await waitReady();
  ok('sidecar inicia e anuncia evento "ready" (handshake stdio)');

  // ---- ping / about ----
  const ping = await call('ping');
  if (!ping.ok) throw new Error('ping falhou');
  const about = await call('app.about');
  if (!about.version || !about.platform) throw new Error('about incompleto');
  ok(`ping + app.about (versão ${about.version}, ${about.platform})`);

  // ---- settings get/set + cifragem em repouso ----
  const s0 = await call('settings.get');
  if (!s0.downloadDir) throw new Error('settings sem downloadDir');
  await call('settings.set', { language: 'en', googleClientSecret: 'segredo-rpc-xyz' });
  const s1 = await call('settings.get');
  if (s1.language !== 'en') throw new Error('settings.set não aplicou');
  if (s1.googleClientSecret !== 'segredo-rpc-xyz') throw new Error('segredo não voltou em texto na memória');
  const disk = fs.readFileSync(path.join(TMP, 'settings.json'), 'utf8');
  if (disk.includes('segredo-rpc-xyz')) throw new Error('SEGREDO EM TEXTO PURO NO DISCO!');
  if (!disk.includes('enc:v2:')) throw new Error('segredo não foi cifrado (AES v2 ausente)');
  ok('settings get/set com cifragem em repouso (AES enc:v2: no disco, texto puro ausente)');

  // ---- download real via RPC + eventos ----
  await call('settings.set', { downloadLimit: 400 * 1024 }); // ~2.5s p/ garantir >=1 flush ativo
  const evBefore = events.length;
  const t = await call('transfers.addDownload', { url: `http://127.0.0.1:${port}/rpc.bin`, destDir: path.join(TMP, 'dl') });
  if (!t.id) throw new Error('addDownload não retornou id');
  const done = await new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(async () => {
      const list = await call('transfers.list');
      const cur = list.find(x => x.id === t.id);
      if (cur && cur.status === 'completed') { clearInterval(iv); resolve(cur); }
      else if (cur && cur.status === 'error') { clearInterval(iv); reject(new Error('erro: ' + cur.error)); }
      else if (Date.now() - t0 > 20000) { clearInterval(iv); reject(new Error('timeout download')); }
    }, 200);
  });
  const got = fs.readFileSync(done.destPath);
  if (crypto.createHash('sha256').update(got).digest('hex') !== HASH) throw new Error('checksum divergente');
  if (!events.slice(evBefore).some(e => e.event === 'transfers:update')) throw new Error('nenhum evento transfers:update recebido');
  await call('settings.set', { downloadLimit: 0 });
  ok('transfers.addDownload: download real íntegro via RPC + evento transfers:update emitido');

  // ---- stats refletem o download ----
  const st = await call('transfers.stats');
  if (st.totals.down < payload.length) throw new Error('stats não somou');
  ok('transfers.stats acumulou o download (' + (st.totals.down / 1048576).toFixed(2) + ' MB)');

  // ---- turbo / dnd ----
  if (await call('transfers.setTurbo', { on: true }) !== true) throw new Error('setTurbo');
  if (await call('transfers.getTurbo') !== true) throw new Error('getTurbo');
  await call('transfers.setTurbo', { on: false });
  if (await call('transfers.setDnd', { on: true }) !== true) throw new Error('setDnd');
  if (await call('transfers.getDnd') !== true) throw new Error('getDnd');
  await call('transfers.setDnd', { on: false });
  ok('transfers.setTurbo/getTurbo e setDnd/getDnd via RPC');

  // ---- fila: prioridade e limite por transferência (métodos não lançam) ----
  const t2 = await call('transfers.addDownload', { url: `http://127.0.0.1:${port}/rpc.bin`, destDir: path.join(TMP, 'dl2') });
  await call('transfers.setPriority', { id: t2.id, priority: 2 });
  await call('transfers.setSpeedLimit', { id: t2.id, bps: 500 * 1024 });
  await call('transfers.pause', { id: t2.id });
  await call('transfers.resume', { id: t2.id });
  await call('transfers.cancel', { id: t2.id });
  await call('transfers.remove', { id: t2.id });
  if (await call('transfers.get', { id: t2.id }) !== null) throw new Error('remove não apagou');
  ok('fila: setPriority/setSpeedLimit/pause/resume/cancel/remove executam via RPC');

  // ---- RSS ----
  const feed = await call('rss.add', { url: 'http://127.0.0.1:1/feed', name: 'Teste', intervalMin: 60 });
  const feeds = await call('rss.list');
  if (!feeds.find(f => f.id === feed.id)) throw new Error('rss.add não persistiu');
  await call('rss.toggle', { id: feed.id, enabled: false });
  await call('rss.remove', { id: feed.id });
  if ((await call('rss.list')).find(f => f.id === feed.id)) throw new Error('rss.remove falhou');
  ok('rss.add/list/toggle/remove via RPC');

  // ---- integração + nuvens (validação sem credenciais) ----
  const info = await call('integration.info');
  if (typeof info.port !== 'number') throw new Error('integration.info sem porta');
  if ((await call('gdrive.status')).connected !== false) throw new Error('gdrive deveria estar desconectado');
  let e1 = ''; try { await call('dropbox.connect'); } catch (e) { e1 = e.message; }
  if (!/App key/i.test(e1)) throw new Error('dropbox.connect devia exigir App key: ' + e1);
  ok('integration.info + status de nuvens + validação de credenciais (dropbox exige App key)');

  // ---- método desconhecido → erro estruturado ----
  let e2 = ''; try { await call('metodo.inexistente'); } catch (e) { e2 = e.message; }
  if (!/desconhecido/i.test(e2)) throw new Error('método desconhecido devia dar erro: ' + e2);
  ok('método desconhecido retorna erro estruturado (não derruba o sidecar)');

  child.kill('SIGTERM'); srv.close();
  console.log(`\n${pass} verificações do sidecar RPC passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); try { child.kill('SIGTERM'); } catch (_) {} srv.close(); process.exit(1); });
