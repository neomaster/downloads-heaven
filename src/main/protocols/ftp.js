'use strict';

const { safeName } = require('../safe-path');

/**
 * FTP e FTPS (download e upload) via basic-ftp.
 * Download com retomada (REST/startAt); FTPS = TLS explícito.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Client } = require('basic-ftp');

function connOptsFromUrl(t) {
  if (t.kind === 'download') {
    const u = new URL(t.url);
    return {
      host: u.hostname,
      port: Number(u.port) || 21,
      user: decodeURIComponent(u.username) || 'anonymous',
      password: decodeURIComponent(u.password) || 'anonymous@',
      secure: t.protocol === 'ftps',
      remotePath: decodeURIComponent(u.pathname)
    };
  }
  const tg = t.target || {};
  return {
    host: tg.host,
    port: Number(tg.port) || 21,
    user: tg.user || 'anonymous',
    password: tg.password || 'anonymous@',
    secure: t.protocol === 'ftps',
    remotePath: tg.remotePath || '/' + t.filename
  };
}

async function start(t, ctx) {
  const opts = connOptsFromUrl(t);
  const client = new Client(30000);
  client.ftp.verbose = false;

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    await client.access({
      host: opts.host,
      port: opts.port,
      user: opts.user,
      password: opts.password,
      secure: opts.secure,
      secureOptions: { rejectUnauthorized: false }
    });

    if (t.kind === 'download') {
      const filename = safeName(t.filename || path.basename(opts.remotePath) || 'download');
      const destPath = path.join(t.destDir, filename);
      await fsp.mkdir(t.destDir, { recursive: true });

      const size = await client.size(opts.remotePath).catch(() => 0);
      let startAt = 0;
      try {
        const st = await fsp.stat(destPath);
        if (size && st.size < size) startAt = st.size;
      } catch (_) { /* arquivo novo */ }

      ctx.onProgress({ filename, destPath, size, transferred: startAt });
      client.trackProgress(info => ctx.onProgress({ transferred: startAt + info.bytes }));
      await client.downloadTo(fs.createWriteStream(destPath, { flags: startAt ? 'a' : 'w' }), opts.remotePath, startAt);
    } else {
      const size = (await fsp.stat(t.filePath)).size;
      ctx.onProgress({ size });
      client.trackProgress(info => ctx.onProgress({ transferred: info.bytes }));
      const dir = path.posix.dirname(opts.remotePath);
      if (dir && dir !== '/' && dir !== '.') await client.ensureDir(dir).catch(() => {});
      await client.uploadFrom(t.filePath, opts.remotePath);
    }
  })().then(resolveDone, rejectDone).finally(() => { client.trackProgress(); client.close(); });

  const stop = () => client.close();
  return { done, pause: stop, cancel: stop };
}

module.exports = { start };
