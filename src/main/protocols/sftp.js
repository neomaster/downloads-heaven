'use strict';

const { safeName } = require('../safe-path');

/**
 * SFTP (FTP sobre SSH) — download e upload via ssh2-sftp-client.
 * Suporta senha ou chave privada; progresso via callback step.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const SftpClient = require('ssh2-sftp-client');

function connOpts(t) {
  if (t.kind === 'download') {
    const u = new URL(t.url);
    return {
      host: u.hostname,
      port: Number(u.port) || 22,
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password) || undefined,
      remotePath: decodeURIComponent(u.pathname)
    };
  }
  const tg = t.target || {};
  return {
    host: tg.host,
    port: Number(tg.port) || 22,
    username: tg.username,
    password: tg.password || undefined,
    privateKey: tg.privateKeyPath ? fs.readFileSync(tg.privateKeyPath) : undefined,
    remotePath: tg.remotePath || '/' + t.filename
  };
}

async function start(t, ctx) {
  const opts = connOpts(t);
  const sftp = new SftpClient();

  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    await sftp.connect({
      host: opts.host,
      port: opts.port,
      username: opts.username,
      password: opts.password,
      privateKey: opts.privateKey,
      readyTimeout: 20000
    });

    if (t.kind === 'download') {
      const filename = safeName(t.filename || path.basename(opts.remotePath) || 'download');
      const destPath = path.join(t.destDir, filename);
      await fsp.mkdir(t.destDir, { recursive: true });
      const st = await sftp.stat(opts.remotePath);
      ctx.onProgress({ filename, destPath, size: st.size });
      await sftp.fastGet(opts.remotePath, destPath, {
        concurrency: 16,
        chunkSize: 32768,
        step: (transferred, _chunk, total) => ctx.onProgress({ transferred, size: total })
      });
    } else {
      const size = (await fsp.stat(t.filePath)).size;
      ctx.onProgress({ size });
      const dir = path.posix.dirname(opts.remotePath);
      if (dir && dir !== '/' && dir !== '.') await sftp.mkdir(dir, true).catch(() => {});
      await sftp.fastPut(t.filePath, opts.remotePath, {
        concurrency: 16,
        chunkSize: 32768,
        step: (transferred, _chunk, total) => ctx.onProgress({ transferred, size: total })
      });
    }
  })().then(resolveDone, rejectDone).finally(() => sftp.end().catch(() => {}));

  const stop = () => sftp.end().catch(() => {});
  return { done, pause: stop, cancel: stop };
}

module.exports = { start };
