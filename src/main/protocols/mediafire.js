'use strict';

/**
 * MediaFire — upload via API oficial.
 *
 * Fluxo: user/get_session_token -> upload/simple (POST binário com
 * x-filename) -> upload/poll_upload (aguarda o processamento).
 * target: { email, password, appId, apiKey?, folderKey? }
 *
 * appId (e apiKey opcional) vêm do painel de desenvolvedor da MediaFire.
 * A assinatura da sessão é SHA1(email+password+appId+apiKey).
 */

const fs = require('fs');
const fsp = fs.promises;
const https = require('https');
const crypto = require('crypto');
const { URL, URLSearchParams } = require('url');
const { XMLParser } = require('fast-xml-parser');

const BASE = 'https://www.mediafire.com/api/1.5/';
const parser = new XMLParser({ ignoreAttributes: false });

function httpsRequest(method, urlStr, { headers = {}, body = null, stream = null, onUp = null, size = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(u, { method, headers }, (res) => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (stream) {
      let sent = 0;
      stream.on('data', c => { sent += c.length; if (onUp) onUp(Math.min(sent, size)); });
      stream.on('error', reject);
      stream.pipe(req);
    } else {
      if (body) req.write(body);
      req.end();
    }
  });
}

function parseResp(xml) {
  const doc = parser.parse(xml);
  const r = doc.response || {};
  if (r.result && r.result !== 'Success') throw new Error('MediaFire: ' + (r.message || r.result));
  return r;
}

async function getSessionToken(tg) {
  const apiKey = tg.apiKey || '';
  const signature = crypto.createHash('sha1')
    .update(String(tg.email) + String(tg.password) + String(tg.appId) + apiKey)
    .digest('hex');
  const params = new URLSearchParams({
    email: tg.email, password: tg.password, application_id: String(tg.appId),
    signature, token_version: '2', response_format: 'xml'
  });
  const res = await httpsRequest('POST', BASE + 'user/get_session_token.php', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString()
  });
  const r = parseResp(res.body);
  if (!r.session_token) throw new Error('MediaFire: sessão não obtida (verifique e-mail/senha/App ID)');
  return r.session_token;
}

async function start(t, ctx) {
  if (t.kind !== 'upload') throw new Error('MediaFire: apenas upload é suportado.');
  const tg = t.target || {};
  if (!tg.email || !tg.password || !tg.appId) throw new Error('Informe e-mail, senha e App ID da MediaFire.');

  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  let aborted = false;
  let rs = null;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    const token = await getSessionToken(tg);

    const q = new URLSearchParams({ session_token: token, response_format: 'xml' });
    if (tg.folderKey) q.set('folder_key', tg.folderKey);

    rs = fs.createReadStream(t.filePath);
    const res = await httpsRequest('POST', BASE + 'upload/simple.php?' + q.toString(), {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': size,
        'x-filename': encodeURIComponent(tg.remoteName || t.filename)
      },
      stream: rs, size,
      onUp: (n) => { if (!aborted) ctx.onProgress({ transferred: n }); }
    });
    const r = parseResp(res.body);

    // aguarda o processamento assíncrono (poll)
    const key = r.doupload && r.doupload.key;
    if (key) {
      for (let i = 0; i < 60 && !aborted; i++) {
        const pr = await httpsRequest('GET', BASE + 'upload/poll_upload.php?' +
          new URLSearchParams({ session_token: token, key, response_format: 'xml' }).toString());
        const pd = parseResp(pr.body).doupload || {};
        if (Number(pd.status) === 99 || pd.quickkey) break; // concluído
        if (Number(pd.result) < 0) throw new Error('MediaFire: falha no processamento (' + pd.description + ')');
        await new Promise(r2 => setTimeout(r2, 1000));
      }
    }
    ctx.onProgress({ transferred: size });
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; try { if (rs) rs.destroy(); } catch (_) {} };
  return { done, pause: stop, cancel: stop };
}

module.exports = { start, getSessionToken };
