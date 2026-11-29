'use strict';

const { makePkce } = require('./oauth-loopback');

/**
 * OneDrive (Microsoft Graph) — upload resumível.
 *
 * - OAuth 2.0 com PKCE (cliente público de desktop — NÃO exige client secret)
 * - Upload via "upload session" (createUploadSession) em chunks com
 *   Content-Range, com retomada de sessão — igual ao padrão do Google Drive.
 *
 * Requer apenas um Client ID (registro de app no Azure / Entra ID, tipo
 * "Cliente público/nativo"), informado nas Configurações.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const { URL, URLSearchParams } = require('url');

const AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const SCOPE = 'Files.ReadWrite offline_access';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const CHUNK = 8 * 320 * 1024; // 2.5 MiB — múltiplo de 320 KiB (exigência do Graph)

let tokenPath = null;
function setTokenPath(p) { tokenPath = p; }

// ------------------------------------------------------------ HTTP helper

function req(method, urlStr, { headers = {}, body = null } = {}) {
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

// ------------------------------------------------------------ tokens

function loadToken() { try { return JSON.parse(fs.readFileSync(tokenPath, 'utf8')); } catch (_) { return null; } }
function saveToken(t) { fs.mkdirSync(path.dirname(tokenPath), { recursive: true }); fs.writeFileSync(tokenPath, JSON.stringify(t, null, 2)); }
function status() { const t = loadToken(); return { connected: Boolean(t && t.refresh_token) }; }
function disconnect() { try { fs.unlinkSync(tokenPath); } catch (_) {} return { connected: false }; }

async function exchange(params) {
  const res = await req('POST', TOKEN, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString()
  });
  const data = JSON.parse(res.body);
  if (res.status >= 400) throw new Error('OAuth: ' + (data.error_description || data.error || res.status));
  return data;
}

async function getAccessToken(settings) {
  const tok = loadToken();
  if (!tok || !tok.refresh_token) throw new Error('OneDrive não conectado. Conecte nas Configurações.');
  if (tok.access_token && tok.expiry && Date.now() < tok.expiry - 60000) return tok.access_token;
  const fresh = await exchange({
    client_id: settings.onedriveClientId,
    grant_type: 'refresh_token',
    refresh_token: tok.refresh_token,
    scope: SCOPE
  });
  tok.access_token = fresh.access_token;
  if (fresh.refresh_token) tok.refresh_token = fresh.refresh_token;
  tok.expiry = Date.now() + (fresh.expires_in || 3600) * 1000;
  saveToken(tok);
  return tok.access_token;
}

/** Fluxo OAuth com PKCE: janela de consentimento + captura no loopback. */
async function authenticate(settings, opener) {
  if (!settings.onedriveClientId) throw new Error('Informe o Client ID do OneDrive (registro de app no Azure) nas Configurações.');
  const { openConsent, makePkce, writeConsentOk } = require('./oauth-loopback');
  const { verifier, challenge } = makePkce();

  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;

  const authUrl = AUTH + '?' + new URLSearchParams({
    client_id: settings.onedriveClientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });

  const consent = openConsent(authUrl, { opener, title: 'Conectar ao OneDrive' });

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
    client_id: settings.onedriveClientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    scope: SCOPE
  });
  saveToken({ refresh_token: tok.refresh_token, access_token: tok.access_token, expiry: Date.now() + (tok.expires_in || 3600) * 1000 });
  return { connected: true };
}

// ------------------------------------------------------------ upload

function graphItemPath(tg, filename) {
  const folder = String(tg.folderPath || '').replace(/^\/+|\/+$/g, '');
  const name = tg.remoteName || filename;
  const p = (folder ? folder + '/' : '') + name;
  return p.split('/').map(encodeURIComponent).join('/');
}

async function start(t, ctx) {
  if (t.kind !== 'upload') throw new Error('OneDrive: apenas upload é suportado.');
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
    const itemPath = graphItemPath(tg, t.filename);
    // cria a sessão de upload
    const open = await req('POST', `${GRAPH}/me/drive/root:/${itemPath}:/createUploadSession`, {
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } })
    });
    if (open.status >= 400) throw new Error('OneDrive: HTTP ' + open.status + ' ao abrir sessão: ' + open.body.slice(0, 200));
    const uploadUrl = JSON.parse(open.body).uploadUrl;
    if (!uploadUrl) throw new Error('OneDrive: sessão de upload sem uploadUrl');
    tg.uploadUrl = uploadUrl;

    // envia os chunks (o uploadUrl é pré-autorizado — sem header Authorization)
    const fh = await fsp.open(t.filePath, 'r');
    try {
      const buf = Buffer.alloc(CHUNK);
      let offset = 0;
      while (offset < size) {
        if (aborted) throw new Error('interrompido');
        const len = Math.min(CHUNK, size - offset);
        await fh.read(buf, 0, len, offset);
        const status2 = await new Promise((resolve, reject) => {
          const u = new URL(uploadUrl);
          activeReq = https.request(u, {
            method: 'PUT',
            headers: { 'content-length': len, 'content-range': `bytes ${offset}-${offset + len - 1}/${size}` }
          }, (res) => { let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
          activeReq.on('error', reject);
          activeReq.end(buf.subarray(0, len));
        });
        if ([200, 201, 202].includes(status2.status)) {
          offset += len;
          ctx.onProgress({ transferred: offset });
        } else {
          throw new Error('OneDrive: HTTP ' + status2.status + ' no chunk: ' + status2.body.slice(0, 200));
        }
      }
    } finally {
      await fh.close().catch(() => {});
    }
    ctx.onProgress({ transferred: size });
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; if (activeReq) activeReq.destroy(); };
  return { done, pause: stop, cancel: stop };
}

module.exports = { start, authenticate, status, disconnect, setTokenPath, makePkce, graphItemPath };
