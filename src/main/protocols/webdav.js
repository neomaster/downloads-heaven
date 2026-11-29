'use strict';

/**
 * WebDAV — upload para Nextcloud, ownCloud, NAS Synology/QNAP, SharePoint etc.
 * Usa a biblioteca `webdav` (ESM, importada dinamicamente) com stream
 * contabilizado para progresso.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Transform } = require('stream');

function counter(onBytes) {
  let total = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length;
      onBytes(total);
      cb(null, chunk);
    }
  });
}

async function start(t, ctx) {
  const { createClient } = await import('webdav');
  const tg = t.target || {};
  if (!tg.url) throw new Error('URL do servidor WebDAV não informada');

  const client = createClient(tg.url, {
    username: tg.username || undefined,
    password: tg.password || undefined
  });

  let aborted = false;
  let readStream = null;

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    const size = (await fsp.stat(t.filePath)).size;
    const remotePath = tg.remotePath || '/' + t.filename;
    ctx.onProgress({ size });

    const dir = path.posix.dirname(remotePath);
    if (dir && dir !== '/' && dir !== '.') {
      await client.createDirectory(dir, { recursive: true }).catch(() => {});
    }

    readStream = fs.createReadStream(t.filePath);
    const counted = counter(bytes => { if (!aborted) ctx.onProgress({ transferred: bytes }); });

    const ok = await client.putFileContents(remotePath, readStream.pipe(counted), {
      overwrite: true,
      contentLength: size
    });
    if (ok === false) throw new Error('Servidor WebDAV recusou o upload');
    ctx.onProgress({ transferred: size });
  })().then(resolveDone, rejectDone);

  const stop = () => {
    aborted = true;
    if (readStream) readStream.destroy(new Error('interrompido'));
  };

  return { done, pause: stop, cancel: stop };
}

module.exports = { start };
