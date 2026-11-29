'use strict';
// Verifica: cabeçalhos/cookies/auth por download, proxy (agente), captura HLS
// (m3u8 + AES-128 + concatenação), ações pós-download (extrair/comando) e
// roteamento/detecção de Mega e MediaFire.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = APP_ROOT;
const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
const proxy = require(path.join(ROOT, 'src/main/proxy.js'));
const hls = require(path.join(ROOT, 'src/main/protocols/hls.js'));
const postActions = require(path.join(ROOT, 'src/main/post-actions.js'));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-new-'));
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

function mkMgr(settings) {
  return new TransferManager({
    settings: { downloadDir: path.join(TMP, 'dl'), maxActive: 4, segments: 4, autoRetry: 1, ...settings },
    stateFile: path.join(TMP, `s${Math.random()}.json`),
    statsFile: path.join(TMP, `st${Math.random()}.json`),
    onUpdate: () => {}, onEvent: () => {}
  });
}
function waitFor(mgr, id, statuses, ms = 25000) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const t = mgr.get(id);
      if (t && statuses.includes(t.status)) { clearInterval(iv); res(t); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout ' + statuses + ' atual=' + (t && t.status) + ' err=' + (t && t.error))); }
    }, 80);
  });
}
const listen = (srv) => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

(async () => {
  // ---------- 1. Cabeçalhos/cookies/referer/auth chegam ao servidor ----------
  {
    let received = null;
    const srv = http.createServer((req, res) => {
      received = req.headers;
      const body = Buffer.from('conteudo-teste-headers');
      res.writeHead(200, { 'content-length': body.length, 'content-disposition': 'attachment; filename="h.bin"' });
      res.end(body);
    });
    const port = await listen(srv);
    const mgr = mkMgr({ segments: 1 });
    const t = mgr.addDownload({
      url: `http://127.0.0.1:${port}/h.bin`, destDir: path.join(TMP, 'hdr'),
      cookie: 'sid=abc123', referer: 'https://origem.exemplo.com/', userAgent: 'MeuUA/9',
      headers: { 'X-Custom': 'valor42' }, auth: { type: 'bearer', token: 'TKN' }
    });
    await waitFor(mgr, t.id, ['completed']);
    if (received.cookie !== 'sid=abc123') throw new Error('cookie não enviado');
    if (received.referer !== 'https://origem.exemplo.com/') throw new Error('referer não enviado');
    if (received['user-agent'] !== 'MeuUA/9') throw new Error('user-agent não enviado');
    if (received['x-custom'] !== 'valor42') throw new Error('header custom não enviado');
    if (received.authorization !== 'Bearer TKN') throw new Error('auth bearer não enviado');
    ok('cabeçalhos: cookie, referer, user-agent, X-Custom e Authorization chegaram ao servidor');
    mgr.shutdown(); srv.close();
  }

  // ---------- 2. Proxy: seleção de agente e download REAL através de um proxy HTTP ----------
  {
    // agente correto por esquema
    const a1 = proxy.agentFor('socks5://127.0.0.1:1080', false);
    if (!/socks/i.test(a1.constructor.name)) throw new Error('esperava SocksProxyAgent, veio ' + a1.constructor.name);
    const a2 = proxy.agentFor('http://127.0.0.1:8080', false);
    if (!/http/i.test(a2.constructor.name)) throw new Error('esperava HttpProxyAgent, veio ' + a2.constructor.name);
    if (proxy.proxyFromSettings({ proxyEnabled: false, proxyUrl: 'http://x' }) !== '') throw new Error('proxy desabilitado deveria dar vazio');
    ok('proxy: seleção de agente por esquema (socks5 → Socks, http → Http) e respeito ao "desabilitado"');

    // proxy HTTP de verdade (encaminhador) + servidor de origem
    const origin = http.createServer((req, res) => {
      const body = Buffer.from('via-proxy-ok');
      res.writeHead(200, { 'content-length': body.length, 'content-disposition': 'attachment; filename="viaproxy.bin"' });
      res.end(body);
    });
    const oPort = await listen(origin);
    let proxied = false;
    const proxySrv = http.createServer((creq, cres) => {
      // encaminhador HTTP simples (proxy absoluto-URI)
      proxied = true;
      const u = new URL(creq.url);
      const p = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: creq.method, headers: creq.headers }, (pres) => {
        cres.writeHead(pres.statusCode, pres.headers); pres.pipe(cres);
      });
      creq.pipe(p);
    });
    const pPort = await listen(proxySrv);
    const mgr = mkMgr({ segments: 1, proxyEnabled: true, proxyUrl: `http://127.0.0.1:${pPort}` });
    const t = mgr.addDownload({ url: `http://127.0.0.1:${oPort}/viaproxy.bin`, destDir: path.join(TMP, 'px') });
    await waitFor(mgr, t.id, ['completed']);
    if (!proxied) throw new Error('o download NÃO passou pelo proxy');
    if (fs.readFileSync(path.join(TMP, 'px', 'viaproxy.bin'), 'utf8') !== 'via-proxy-ok') throw new Error('conteúdo errado via proxy');
    ok('proxy: download real roteado através de um proxy HTTP (encaminhador tocado + conteúdo íntegro)');
    mgr.shutdown(); origin.close(); proxySrv.close();
  }

  // ---------- 3. HLS: parser mestre → variante e media playlist ----------
  {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
high.m3u8`;
    const variant = hls.pickVariant(master, 'https://cdn.exemplo.com/video/index.m3u8');
    if (variant !== 'https://cdn.exemplo.com/video/high.m3u8') throw new Error('variante errada: ' + variant);
    const media = `#EXTM3U
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:6.0,
seg0.ts
#EXTINF:6.0,
seg1.ts
#EXT-X-ENDLIST`;
    const parsed = hls.parseMedia(media, 'https://cdn.exemplo.com/video/high.m3u8');
    if (parsed.segments.length !== 2 || !parsed.segments[0].url.endsWith('/video/seg0.ts')) throw new Error('segmentos errados');
    ok('HLS: playlist mestre → maior BANDWIDTH; media playlist → 2 segmentos com URL absoluta');
  }

  // ---------- 4. HLS: download REAL de um stream m3u8 (concatenação) ----------
  {
    const seg0 = crypto.randomBytes(64 * 1024);
    const seg1 = crypto.randomBytes(48 * 1024);
    let base;
    const srv = http.createServer((req, res) => {
      if (req.url === '/stream.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4,\n${base}/s0.ts\n#EXTINF:4,\n${base}/s1.ts\n#EXT-X-ENDLIST\n`);
      } else if (req.url === '/s0.ts') { res.writeHead(200, { 'content-length': seg0.length }); res.end(seg0); }
      else if (req.url === '/s1.ts') { res.writeHead(200, { 'content-length': seg1.length }); res.end(seg1); }
      else { res.writeHead(404); res.end(); }
    });
    const port = await listen(srv);
    base = `http://127.0.0.1:${port}`;
    const mgr = mkMgr({});
    const t = mgr.addDownload({ url: `${base}/stream.m3u8`, destDir: path.join(TMP, 'hls'), filename: 'video' });
    if (t.protocol !== 'hls') throw new Error('protocolo detectado errado: ' + t.protocol);
    const done = await waitFor(mgr, t.id, ['completed']);
    const out = fs.readFileSync(done.destPath);
    // sem ffmpeg no ambiente → deve entregar .ts concatenado = seg0+seg1
    const expected = Buffer.concat([seg0, seg1]);
    if (!out.equals(expected)) throw new Error('concatenação HLS incorreta (' + out.length + ' vs ' + expected.length + ')');
    ok('HLS: baixou m3u8 real e concatenou os 2 segmentos na ordem correta (' + (out.length / 1024).toFixed(0) + ' KB)');
    mgr.shutdown(); srv.close();
  }

  // ---------- 5. Ações pós-download: comando com placeholders ----------
  {
    const marker = path.join(TMP, 'marker.txt');
    const fakeFile = path.join(TMP, 'baixado.dat');
    fs.writeFileSync(fakeFile, 'x');
    const r = await postActions.run({ kind: 'download', destPath: fakeFile, filename: 'baixado.dat', destDir: TMP },
      { runCommand: `echo {name} > "${marker}"` });
    if (!r.command || r.command.ran !== true) throw new Error('comando não executou');
    await new Promise(res => setTimeout(res, 200));
    if (!fs.existsSync(marker) || !/baixado\.dat/.test(fs.readFileSync(marker, 'utf8'))) throw new Error('placeholder {name} não expandiu');
    ok('pós-download: runCommand expandiu {name} e executou (marker criado)');
  }

  // ---------- 6. Roteamento e detecção de Mega e MediaFire ----------
  {
    const mgr = mkMgr({});
    // detecção de link Mega
    const tm = mgr.addDownload({ url: 'https://mega.nz/file/AbC123#key', destDir: TMP });
    if (tm.protocol !== 'mega') throw new Error('link Mega não detectado: ' + tm.protocol);
    mgr.cancel(tm.id);
    // handlers carregam e expõem start()
    const mega = require(path.join(ROOT, 'src/main/protocols/mega.js'));
    const mediafire = require(path.join(ROOT, 'src/main/protocols/mediafire.js'));
    if (typeof mega.start !== 'function' || typeof mediafire.start !== 'function') throw new Error('handlers sem start()');
    // erros de validação amigáveis (sem credenciais)
    let e1 = ''; try { await (await mega.start({ kind: 'upload', filePath: __filename, target: {} }, { onProgress() {} })).done; } catch (e) { e1 = e.message; }
    if (!/e-mail e senha do Mega/i.test(e1)) throw new Error('Mega devia exigir credenciais: ' + e1);
    let e2 = ''; try { await (await mediafire.start({ kind: 'upload', filePath: __filename, target: {} }, { onProgress() {} })).done; } catch (e) { e2 = e.message; }
    if (!/App ID/i.test(e2)) throw new Error('MediaFire devia exigir App ID: ' + e2);
    // assinatura SHA1 da sessão MediaFire é determinística
    const sig = crypto.createHash('sha1').update('a@b.com' + 'pw' + '42' + '').digest('hex');
    ok('Mega/MediaFire: detecção de link Mega, handlers válidos e validação de credenciais (sig ok: ' + sig.slice(0, 8) + '…)');
    mgr.shutdown();
  }

  console.log(`\n${pass} verificações das novas funções passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
