'use strict';

const { safeName } = require('../safe-path');

/**
 * Mega.nz — upload e download.
 * Usa a biblioteca oficial `megajs` (JS puro, criptografia ponta-a-ponta).
 *
 * Upload  : target { email, password, folderName? } — envia para a conta.
 * Download: links públicos https://mega.nz/file/...#key (sem necessidade de login).
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function loadMega() {
  // megajs expõe Storage/File tanto em CJS quanto default
  const m = require('megajs');
  return { Storage: m.Storage || (m.default && m.default.Storage), File: m.File || (m.default && m.default.File) };
}

async function startUpload(t, ctx) {
  const { Storage } = loadMega();
  const tg = t.target || {};
  if (!tg.email || !tg.password) throw new Error('Informe e-mail e senha do Mega.');

  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  let uploadStream = null;
  let aborted = false;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    const storage = await new Storage({ email: tg.email, password: tg.password }).ready;

    let folder = storage.root;
    if (tg.folderName) {
      folder = storage.root.children.find(c => c.directory && c.name === tg.folderName)
        || await storage.mkdir(tg.folderName);
    }

    uploadStream = folder.upload({ name: tg.remoteName || t.filename, size });
    let sent = 0;
    const rs = fs.createReadStream(t.filePath);
    rs.on('data', (chunk) => {
      if (aborted) return;
      sent += chunk.length;
      ctx.onProgress({ transferred: Math.min(sent, size) });
    });
    rs.pipe(uploadStream);

    await new Promise((res, rej) => {
      uploadStream.on('complete', res);
      uploadStream.on('error', rej);
      rs.on('error', rej);
    });
    ctx.onProgress({ transferred: size });
    try { storage.close(); } catch (_) {}
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; try { if (uploadStream) uploadStream.destroy(); } catch (_) {} };
  return { done, pause: stop, cancel: stop };
}

async function startDownload(t, ctx) {
  const { File } = loadMega();
  const file = File.fromURL(t.url);
  await file.loadAttributes();
  const filename = safeName(t.filename || file.name || 'download');
  const size = file.size || 0;
  const destPath = path.join(t.destDir, filename);
  await fsp.mkdir(t.destDir, { recursive: true });
  ctx.onProgress({ filename, destPath, size });

  let aborted = false;
  let stream = null;
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });

  (async () => {
    stream = file.download();
    const out = fs.createWriteStream(destPath);
    let got = 0;
    for await (const chunk of stream) {
      if (aborted) throw new Error('interrompido');
      if (ctx.bucket) await ctx.bucket.take(chunk.length);
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
      got += chunk.length;
      ctx.onProgress({ transferred: got });
    }
    await new Promise(r => out.end(r));
  })().then(resolveDone, rejectDone);

  const stop = () => { aborted = true; try { if (stream) stream.destroy(); } catch (_) {} };
  return { done, pause: stop, cancel: stop };
}

async function start(t, ctx) {
  return t.kind === 'download' ? startDownload(t, ctx) : startUpload(t, ctx);
}

module.exports = { start };
