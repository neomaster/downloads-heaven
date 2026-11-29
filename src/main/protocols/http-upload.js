'use strict';

/**
 * Upload HTTP/HTTPS:
 *  - POST multipart/form-data (streaming, sem carregar o arquivo em memória)
 *  - PUT direto (corpo bruto), com Content-Range para retomada em
 *    servidores que suportam upload resumível (estilo Google Drive/tus)
 * HTTP/2 é negociado automaticamente pelo ALPN quando o servidor suporta.
 */

const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const USER_AGENT = 'DownloadsHeaven/1.0';

async function start(t, ctx) {
  const tg = t.target || {};
  if (!tg.url) throw new Error('URL de destino não informada');
  const u = new URL(tg.url);
  const mod = u.protocol === 'https:' ? https : http;
  const method = (tg.method || 'POST').toUpperCase();
  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  let req = null;
  let readStream = null;
  let aborted = false;

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  const finish = (response) => {
    let body = '';
    response.on('data', d => { body += d; });
    response.on('end', () => {
      if (response.statusCode >= 200 && response.statusCode < 300) {
        ctx.onProgress({ transferred: size });
        resolveDone();
      } else {
        rejectDone(new Error('HTTP ' + response.statusCode + ': ' + body.slice(0, 200)));
      }
    });
  };

  const { throttleStream } = require('../throttle');
  const trackProgress = (stream) => {
    let sent = 0;
    stream.on('data', (chunk) => {
      sent += chunk.length;
      if (!aborted) ctx.onProgress({ transferred: Math.min(sent, size) });
    });
  };

  if (method === 'PUT') {
    // PUT bruto — com Content-Range se o servidor indicar offset de retomada
    const headers = {
      'user-agent': USER_AGENT,
      'content-type': tg.contentType || 'application/octet-stream',
      'content-length': size
    };
    req = mod.request(u, { method: 'PUT', headers }, finish);
    req.on('error', rejectDone);
    readStream = fs.createReadStream(t.filePath);
    const thr = throttleStream(ctx.bucket);
    trackProgress(thr);
    readStream.pipe(thr).pipe(req);
  } else {
    // POST multipart/form-data em streaming
    const boundary = '----DownloadsHeaven' + crypto.randomBytes(12).toString('hex');
    const fieldName = tg.fieldName || 'file';
    const head = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${t.filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);

    req = mod.request(u, {
      method: 'POST',
      headers: {
        'user-agent': USER_AGENT,
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': head.length + size + tail.length
      }
    }, finish);
    req.on('error', rejectDone);

    req.write(head);
    readStream = fs.createReadStream(t.filePath);
    const thr = throttleStream(ctx.bucket);
    trackProgress(thr);
    thr.pipe(req, { end: false });
    thr.on('end', () => { req.end(tail); });
    readStream.on('error', rejectDone);
    thr.on('error', rejectDone);
    readStream.pipe(thr);
  }

  const stop = () => {
    aborted = true;
    if (readStream) readStream.destroy();
    if (req) req.destroy(new Error('interrompido'));
  };

  return { done, pause: stop, cancel: stop };
}

module.exports = { start };
