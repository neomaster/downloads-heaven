'use strict';

const { safeName } = require('../safe-path');

/**
 * Metalink (.metalink / .meta4) — download multi-fonte com failover
 * automático e verificação de integridade por checksum.
 *
 * Baixa o XML, extrai os espelhos HTTP(S) ordenados por prioridade e
 * delega ao motor HTTP segmentado (que distribui segmentos entre os
 * espelhos). Ao final, valida o hash (sha-256/sha-1/md5) declarado.
 */

const fs = require('fs');
const crypto = require('crypto');
const { XMLParser } = require('fast-xml-parser');
const httpProto = require('./http');

function toArray(x) { return x == null ? [] : (Array.isArray(x) ? x : [x]); }

async function fetchText(url) {
  // arquivo local (aberto pelo Explorer / associação de arquivo)
  if (!/^https?:\/\//i.test(url)) {
    return fs.promises.readFile(url.replace(/^file:\/\//i, ''), 'utf8');
  }
  const res = await httpProto.request(url, {}, null);
  if (res.status >= 400) throw new Error('HTTP ' + res.status + ' ao baixar metalink');
  let data = '';
  for await (const chunk of res.stream) data += chunk;
  return data;
}

function parseMetalink(xml) {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const doc = parser.parse(xml);
  const root = doc.metalink || doc.Metalink;
  if (!root) throw new Error('Arquivo metalink inválido');

  // Metalink 4 (RFC 5854): metalink > file[]; Metalink 3: metalink > files > file[]
  const files = toArray(root.file || (root.files && root.files.file));
  if (!files.length) throw new Error('Metalink sem arquivos');
  const f = files[0];

  const urls = toArray(f.url)
    .map(u => (typeof u === 'string' ? { href: u, prio: 999999 } : {
      href: u['#text'] || u['@_url'] || '',
      prio: Number(u['@_priority'] || u['@_preference'] || 999999)
    }))
    .filter(u => /^https?:\/\//i.test(u.href))
    .sort((a, b) => a.prio - b.prio)
    .map(u => u.href);

  const hashes = {};
  const hashSrc = f.hash || (f.verification && f.verification.hash);
  for (const h of toArray(hashSrc)) {
    const type = String(h['@_type'] || '').toLowerCase().replace('sha-', 'sha');
    const val = String(h['#text'] || '').toLowerCase();
    if (type && val) hashes[type] = val;
  }

  return {
    name: f['@_name'] || 'download',
    size: Number(f.size || 0),
    urls,
    hashes
  };
}

function hashFile(filePath, algo) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    fs.createReadStream(filePath)
      .on('data', d => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

async function start(t, ctx) {
  const xml = await fetchText(t.url);
  const info = parseMetalink(xml);
  if (!info.urls.length) throw new Error('Metalink sem espelhos HTTP(S) utilizáveis');

  ctx.onProgress({ filename: t.filename || info.name, size: info.size });

  // delega ao motor HTTP com a lista de espelhos
  const sub = {
    ...t,
    url: info.urls[0],
    mirrors: info.urls,
    filename: t.filename || info.name
  };
  const controller = await httpProto.start(sub, ctx);

  const done = controller.done.then(async () => {
    // verificação de integridade
    const destPath = require('path').join(t.destDir, safeName(sub.filename));
    const algo = ['sha256', 'sha1', 'md5'].find(a => info.hashes[a]);
    if (algo) {
      const actual = await hashFile(destPath, algo);
      if (actual !== info.hashes[algo]) {
        throw new Error(`Falha na verificação ${algo}: esperado ${info.hashes[algo]}, obtido ${actual}`);
      }
    }
  });

  return { done, pause: controller.pause, cancel: controller.cancel };
}

module.exports = { start, parseMetalink };
