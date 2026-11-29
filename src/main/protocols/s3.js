'use strict';

/**
 * S3 e compatíveis (AWS S3, MinIO, Backblaze B2, Cloudflare R2, Wasabi...)
 * Multipart upload paralelo via @aws-sdk/lib-storage — o mesmo esquema de
 * "dividir em partes e enviar simultaneamente" usado pela própria AWS.
 */

const fs = require('fs');
const fsp = fs.promises;

async function start(t, ctx) {
  const { S3Client } = require('@aws-sdk/client-s3');
  const { Upload } = require('@aws-sdk/lib-storage');

  const tg = t.target || {};
  if (!tg.bucket) throw new Error('Bucket S3 não informado');

  const client = new S3Client({
    region: tg.region || 'us-east-1',
    endpoint: tg.endpoint || undefined,
    forcePathStyle: Boolean(tg.endpoint),
    credentials: {
      accessKeyId: tg.accessKeyId || '',
      secretAccessKey: tg.secretAccessKey || ''
    }
  });

  const size = (await fsp.stat(t.filePath)).size;
  ctx.onProgress({ size });

  const upload = new Upload({
    client,
    params: {
      Bucket: tg.bucket,
      Key: tg.key || t.filename,
      Body: fs.createReadStream(t.filePath)
    },
    partSize: Math.max(8 * 1024 * 1024, Math.ceil(size / 9000)),
    queueSize: (ctx.settings && ctx.settings.segments) ? Math.min(ctx.settings.segments, 8) : 4,
    leavePartsOnError: true // permite retomar multipart manualmente
  });

  upload.on('httpUploadProgress', (p) => {
    ctx.onProgress({ transferred: p.loaded || 0, size: p.total || size });
  });

  const done = upload.done().then(() => {
    ctx.onProgress({ transferred: size, size });
  });

  const stop = () => upload.abort().catch(() => {});
  return { done, pause: stop, cancel: stop };
}

module.exports = { start };
