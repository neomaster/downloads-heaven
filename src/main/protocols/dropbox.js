'use strict';

const { makePkce } = require('./oauth-loopback');

/**
 * Dropbox — upload.
 *
 * - OAuth 2.0 com PKCE (app "scoped", cliente público — só App key, sem secret)
 *   e refresh token (token_access_type=offline).
 * - Upload em sessão (upload_session/start|append_v2|finish) em chunks de 8 MB,
 *   funcionando para qualquer tamanho e com retomada por offset.
 *
 * Requer apenas a App key de um app criado em dropbox.com/developers, com a
 * permissão files.content.write e o redirect http://localhost.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const { URL, URLSearchParams } = require('url');

const AUTH = 'https://www.dropbox.com/oauth2/authorize';
const TOKEN = 'https://api.dropboxapi.com/oauth2/token';
const CONTENT = 'https://content.dropboxapi.com/2';
const CHUNK = 8 * 1024 * 1024;

let tokenPath = null;
function setTokenPath(p) { tokenPath = p; }

// ------------------------------------------------------------ helpers

function reqJson(method, urlStr, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const r = https.request(u, { method, headers }, (res) => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

function loadToken() { try { return JSON.parse(fs.readFileSync(tokenPath, 'utf8')); } catch (_) { return null; } }
function saveToken(t) { fs.mkdirSync(path.dirname(tokenPath), { recursive: true }); fs.writeFileSync(tokenPath, JSON.stringify(t, null, 2)); }
function status() { const t = loadToken(); return { connected: Boolean(t && t.refresh_token) }; }
function disconnect() { try { fs.unlinkSync(tokenPath); } catch (_) {} return { connected: false }; }

async function exchange(params) {
  const res = await reqJson('POST', TOKEN, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  const data = JSON.parse(res.body);
  if (res.status >= 400) throw new Error('OAuth: ' + (data.error_description || data.error || res.status));
  return data;
}

async function getAccessToken(settings) {
  const tok = loadToken();
  if (!tok || !tok.refresh_token) throw new Error('Dropbox não conectado. Conecte nas Configurações.');
  if (tok.access_token && tok.expiry && Date.now() < tok.expiry - 60000) return tok.access_token;
  const fresh = await exchange({
    grant_type: 'refresh_token',
    refresh_token: tok.refresh_token,
    client_id: settings.dropboxAppKey
  });
  tok.access_token = fresh.access_token;
  tok.expiry = Date.now() + (fresh.expires_in || 14400) * 1000;
  saveToken(tok);
  return tok.access_token;
}

async function authenticate(settings, opener) {
  if (!settings.dropboxAppKey) throw new Error('Informe a App key do Dropbox (dropbox.com/developers) nas Configurações.');
  const { openConsent, makePkce, writeConsentOk } = require('./oauth-loopback');
  const { verifier, challenge } = makePkce();

  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const redirectUri = `http://localhost:${server.address().port}`;

  const authUrl = AUTH + '?' + new URLSearchParams({
    client_id: settings.dropboxAppKey,
    response_type: 'code',
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    token_access_type: 'offline'
  });

  const consent = openConsent(authUrl, { opener, title: 'Conectar ao Dropbox' });

  const code = await new Promise((resolve, reject) => {
    server.on('request', (rq, rs) => {
      const q = new URL(rq.url, redirectUri).searchParams;
      writeConsentOk(rs);
      if (q.get('code')) resolve(q.get('code'));
      else reject(new Error('OAuth negado: ' + (q.get('error_description') || q.get('error') || 'sem código')));
    });
    consent.onClosed(() => reject(new Error('Janela de login fechada antes de concluir.')));
  }).finally(() => { server.close(); consent.close(); });

  const tok = await exchange({
    grant_type: 'authorization_code',
    code,
    client_id: settings.dropboxAppKey,
    redirect_uri: redirectUri,
    code_verifier: verifier
  });
  saveToken({ refresh_token: tok.refresh_token, access_token: tok.access_token, expiry: Date.now() + (tok.expires_in || 14400) * 1000 });
  return { connected: true };
}

// ------------------------------------------------------------ upload

function remotePath(tg, filename) {
  const folder = String(tg.folderPath || '').replace(/^\/+|\/+$/g, '');
  const name = tg.remoteName || filename;
  return '/' + (folder ? folder + '/' : '') + name;
}

// PUT de um chunk num endpoint de conteúdo do Dropbox (arg vai no header).
function contentUpload(urlStr, token, apiArg, chunk) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const r = https.request(u, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'Dropbox-API-Arg': JSON.stringify(apiArg),
        'content-type': 'application/octet-stream',
        'content-length': chunk.length
      }
    }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    r.on('error', reject);
    r.end(chunk);
  });
}

async function start(t, ctx) {
  if (t.kind !== 'upload') throw new Error('Dropbox: apenas upload é suportado.');
  const settings = ctx.settings || {};
  const tg = t.target || {};
  const token = await getAccessToken(settings);
  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  let aborted = false;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    const dest = remotePath(tg, t.filename);
    const fh = await fsp.open(t.filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, Math.max(1, size)));
      let offset = 0;
      let sessionId = null;

      if (size === 0) {
        // arquivo vazio: upload direto
        const r = await contentUpload(`${CONTENT}/files/upload`, token, { path: dest, mode: 'overwrite', mute: true }, Buffer.alloc(0));
        if (r.status >= 400) throw new Error('Dropbox: HTTP ' + r.status + ': ' + r.body.slice(0, 200));
        ctx.onProgress({ transferred: 0 });
        return;
      }

      while (offset < size) {
        if (aborted) throw new Error('interrompido');
        const len = Math.min(CHUNK, size - offset);
        await fh.read(buf, 0, len, offset);
        const data = buf.subarray(0, len);
        const isLast = offset + len >= size;

        if (sessionId === null) {
          const r = await contentUpload(`${CONTENT}/files/upload_session/start`, token, { close: false }, data);
          if (r.status >= 400) throw new Error('Dropbox: HTTP ' + r.status + ' no start: ' + r.body.slice(0, 200));
          sessionId = JSON.parse(r.body).session_id;
        } else if (!isLast) {
          const r = await contentUpload(`${CONTENT}/files/upload_session/append_v2`, token,
            { cursor: { session_id: sessionId, offset }, close: false }, data);
          if (r.status >= 400) throw new Error('Dropbox: HTTP ' + r.status + ' no append: ' + r.body.slice(0, 200));
        } else {
          const r = await contentUpload(`${CONTENT}/files/upload_session/finish`, token,
            { cursor: { session_id: sessionId, offset }, commit: { path: dest, mode: 'overwrite', mute: true } }, data);
          if (r.status >= 400) throw new Error('Dropbox: HTTP ' + r.status + ' no finish: ' + r.body.slice(0, 200));
        }
        offset += len;
        ctx.onProgress({ transferred: offset });
      }
    } finally {
      await fh.close().catch(() => {});
    }
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; };
  return { done, pause: stop, cancel: stop };
}

module.exports = { start, authenticate, status, disconnect, setTokenPath, makePkce, remotePath };
