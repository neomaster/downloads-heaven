'use strict';

const { safeName } = require('../safe-path');

/**
 * Google Drive — integração completa:
 *  - OAuth 2.0 (fluxo loopback para apps desktop, janela do próprio Electron)
 *  - Upload resumível oficial (uploadType=resumable, chunks com Content-Range)
 *  - Download via API (files/{id}?alt=media) com nome/tamanho reais
 *  - Fallback sem login: links públicos via uc?export=download
 *
 * Requer credenciais OAuth do usuário (Client ID/Secret de "Desktop app"
 * criadas no Google Cloud Console), informadas nas Configurações.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const { URL, URLSearchParams } = require('url');

const SCOPE = 'https://www.googleapis.com/auth/drive';
const CHUNK = 8 * 256 * 1024 * 4; // 8 MiB (múltiplo de 256 KiB, exigência da API)

let tokenPath = null;
function setTokenPath(p) { tokenPath = p; }

// ------------------------------------------------------------ HTTP helpers

function req(method, urlStr, { headers = {}, body = null, stream = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const r = https.request(u, { method, headers }, (res) => {
      if (stream) return resolve(res);
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

// ------------------------------------------------------------ tokens

function loadToken() {
  try { return JSON.parse(fs.readFileSync(tokenPath, 'utf8')); } catch (_) { return null; }
}

function saveToken(tok) {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify(tok, null, 2));
}

function status() {
  const tok = loadToken();
  return { connected: Boolean(tok && tok.refresh_token) };
}

function disconnect() {
  try { fs.unlinkSync(tokenPath); } catch (_) {}
  return { connected: false };
}

async function exchangeToken(params) {
  const res = await req('POST', 'https://oauth2.googleapis.com/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  const data = JSON.parse(res.body);
  if (res.status >= 400) throw new Error('OAuth: ' + (data.error_description || data.error || res.status));
  return data;
}

async function getAccessToken(settings) {
  const tok = loadToken();
  if (!tok || !tok.refresh_token) throw new Error('Google Drive não conectado. Conecte nas Configurações.');
  if (tok.access_token && tok.expiry && Date.now() < tok.expiry - 60000) return tok.access_token;
  const fresh = await exchangeToken({
    client_id: settings.googleClientId,
    client_secret: settings.googleClientSecret,
    refresh_token: tok.refresh_token,
    grant_type: 'refresh_token'
  });
  tok.access_token = fresh.access_token;
  tok.expiry = Date.now() + (fresh.expires_in || 3600) * 1000;
  saveToken(tok);
  return tok.access_token;
}

/**
 * Fluxo OAuth completo: abre janela de consentimento do Google e captura o
 * código no servidor de loopback (padrão para apps desktop).
 */
async function authenticate(settings, opener) {
  if (!settings.googleClientId || !settings.googleClientSecret) {
    throw new Error('Informe o Client ID e o Client Secret do Google nas Configurações.');
  }
  const { openConsent } = require('./oauth-loopback');

  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;

  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: settings.googleClientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent'
  });

  const consent = openConsent(authUrl, { opener, title: 'Conectar ao Google Drive' });

  const code = await new Promise((resolve, reject) => {
    server.on('request', (rq, rs) => {
      const q = new URL(rq.url, redirectUri).searchParams;
      rs.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      rs.end('<h2>Downloads Heaven</h2><p>Autenticação concluída. Pode fechar esta janela.</p>');
      if (q.get('code')) resolve(q.get('code'));
      else reject(new Error('OAuth negado: ' + (q.get('error') || 'sem código')));
    });
    consent.onClosed(() => reject(new Error('Janela de login fechada antes de concluir.')));
  }).finally(() => {
    server.close();
    consent.close();
  });

  const tok = await exchangeToken({
    client_id: settings.googleClientId,
    client_secret: settings.googleClientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri
  });
  saveToken({
    refresh_token: tok.refresh_token,
    access_token: tok.access_token,
    expiry: Date.now() + (tok.expires_in || 3600) * 1000
  });
  return { connected: true };
}

// ------------------------------------------------------------ download

function extractFileId(url) {
  const m = /\/file\/d\/([\w-]+)/.exec(url) || /[?&]id=([\w-]+)/.exec(url) || /\/d\/([\w-]+)/.exec(url);
  return m ? m[1] : null;
}

async function startDownload(t, ctx) {
  const settings = ctx.settings || {};
  const fileId = extractFileId(t.url);

  if (!status().connected || !fileId) {
    // sem login (ou link não reconhecido): tenta o link público direto
    const httpProto = require('./http');
    const pub = fileId ? `https://drive.google.com/uc?export=download&id=${fileId}` : t.url;
    return httpProto.start({ ...t, url: pub }, ctx);
  }

  const token = await getAccessToken(settings);
  const auth = { authorization: 'Bearer ' + token };

  const metaRes = await req('GET', `https://www.googleapis.com/drive/v3/files/${fileId}?fields=name,size&supportsAllDrives=true`, { headers: auth });
  if (metaRes.status >= 400) throw new Error('Drive: HTTP ' + metaRes.status + ' ao ler metadados');
  const meta = JSON.parse(metaRes.body);
  const filename = safeName(t.filename || meta.name || 'download');
  const size = Number(meta.size || 0);
  const destPath = path.join(t.destDir, filename);
  await fsp.mkdir(t.destDir, { recursive: true });
  ctx.onProgress({ filename, destPath, size });

  let aborted = false;
  let response = null;

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    // retomada: continua de onde o arquivo local parou
    let start = 0;
    try { start = (await fsp.stat(destPath)).size; } catch (_) {}
    if (size && start >= size) { ctx.onProgress({ transferred: size }); return; }

    const headers = { ...auth };
    if (start > 0) headers.range = `bytes=${start}-`;

    response = await req('GET', `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { headers, stream: true });
    if (response.statusCode >= 400) throw new Error('Drive: HTTP ' + response.statusCode + ' no download');

    const out = fs.createWriteStream(destPath, { flags: start > 0 && response.statusCode === 206 ? 'a' : 'w' });
    let got = (response.statusCode === 206) ? start : 0;
    for await (const chunk of response) {
      if (aborted) throw new Error('interrompido');
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      got += chunk.length;
      ctx.onProgress({ transferred: got });
    }
    await new Promise(r => out.end(r));
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; if (response) response.destroy(); };
  return { done, pause: stop, cancel: stop };
}

// ------------------------------------------------------------ upload

async function startUpload(t, ctx) {
  const settings = ctx.settings || {};
  const tg = t.target || {};
  const token = await getAccessToken(settings);
  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  let aborted = false;
  let activeReq = null;

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    // 1. abre (ou retoma) a sessão de upload resumível
    let sessionUri = tg.sessionUri || null;
    let offset = 0;

    if (sessionUri) {
      // consulta o offset já recebido pelo Google
      const st = await req('PUT', sessionUri, { headers: { 'content-range': `bytes */${size}` } });
      if (st.status === 308) {
        const m = /bytes=0-(\d+)/.exec(st.headers.range || '');
        offset = m ? Number(m[1]) + 1 : 0;
      } else if (st.status === 200 || st.status === 201) {
        ctx.onProgress({ transferred: size });
        return;
      } else {
        sessionUri = null; // sessão expirou — recomeça
      }
    }

    if (!sessionUri) {
      const metadata = JSON.stringify({
        name: tg.remoteName || t.filename,
        parents: tg.folderId ? [tg.folderId] : undefined
      });
      const open = await req('POST',
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
          headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json; charset=UTF-8',
            'x-upload-content-type': 'application/octet-stream',
            'x-upload-content-length': size
          },
          body: metadata
        });
      if (open.status >= 400) throw new Error('Drive: HTTP ' + open.status + ' ao abrir sessão: ' + open.body.slice(0, 200));
      sessionUri = open.headers.location;
      tg.sessionUri = sessionUri; // persiste no transfer para retomada
    }

    // 2. envia os chunks
    const fh = await fsp.open(t.filePath, 'r');
    try {
      const buf = Buffer.alloc(CHUNK);
      while (offset < size) {
        if (aborted) throw new Error('interrompido');
        const len = Math.min(CHUNK, size - offset);
        await fh.read(buf, 0, len, offset);

        const resStatus = await new Promise((resolve, reject) => {
          const u = new URL(sessionUri);
          activeReq = https.request(u, {
            method: 'PUT',
            headers: {
              'content-length': len,
              'content-range': `bytes ${offset}-${offset + len - 1}/${size}`
            }
          }, (res) => {
            let body = '';
            res.on('data', d => { body += d; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
          });
          activeReq.on('error', reject);
          activeReq.end(buf.subarray(0, len));
        });

        if (resStatus.status === 308 || resStatus.status === 200 || resStatus.status === 201) {
          offset += len;
          ctx.onProgress({ transferred: offset });
        } else {
          throw new Error('Drive: HTTP ' + resStatus.status + ' no chunk: ' + resStatus.body.slice(0, 200));
        }
      }
    } finally {
      await fh.close().catch(() => {});
    }
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; if (activeReq) activeReq.destroy(); };
  return { done, pause: stop, cancel: stop };
}

async function start(t, ctx) {
  return t.kind === 'download' ? startDownload(t, ctx) : startUpload(t, ctx);
}

module.exports = { start, authenticate, status, disconnect, setTokenPath, extractFileId };
