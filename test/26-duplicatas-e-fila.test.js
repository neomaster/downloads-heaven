'use strict';
const assert = require('assert');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { createUseCases } = require('../src/core/usecases');
const { isAppError } = require('../src/core/errors');
const TransferManager = require('../src/main/transfer-manager');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-dup-'));
const settings = {
  downloadDir: tmp,
  maxActive: 2,
  segments: 2,
  skipDuplicates: true,
  autoRetry: 0,
  organize: false,
  checkDiskSpace: false,
  realDebridEnabled: false
};
const manager = new TransferManager({
  settings,
  stateFile: path.join(tmp, 'transfers.json'),
  statsFile: path.join(tmp, 'stats.json'),
  onUpdate: () => {},
  onEvent: () => {}
});
const uc = createUseCases({ manager, settings, saveSettings: () => {} });

{
  const t1 = uc.addDownload({ url: 'https://example.com/a.bin', filename: 'a.bin' });
  assert.ok(t1 && t1.id);
  ok('primeira URL entra na fila');
  let threw = null;
  try { uc.addDownload({ url: 'https://example.com/a.bin', filename: 'a2.bin' }); }
  catch (e) { threw = e; }
  assert.ok(isAppError(threw), 'deveria lancar AppError');
  assert.strictEqual(threw.code, 'state.duplicate');
  ok('segunda URL identica vira state.duplicate');
}

{
  const r = uc.addMany(['https://example.com/a.bin', 'https://example.com/b.bin']);
  assert.strictEqual(r.added.length, 1);
  assert.strictEqual(r.failed.length, 1);
  assert.strictEqual(r.failed[0].error.code, 'state.duplicate');
  ok('lote reporta duplicata parcial');
}

{
  settings.skipDuplicates = false;
  const t = uc.addDownload({ url: 'https://example.com/a.bin', filename: 'a3.bin' });
  assert.ok(t && t.id);
  ok('skipDuplicates=false permite repetir URL');
  settings.skipDuplicates = true;
}

{
  const snap = uc.exportQueue();
  assert.ok(Array.isArray(snap) && snap.length >= 2);
  assert.ok(snap.every(x => !('cookie' in x) && !('headers' in x)));
  ok('exportQueue sem credenciais');
  for (const t of [...manager.list()]) manager.remove(t.id);
  const r = uc.importQueue([{ url: 'https://example.com/c.bin', filename: 'c.bin' }]);
  assert.strictEqual(r.added.length, 1);
  assert.ok(manager.list().length >= 1);
  ok('importQueue reenfileira');
}

console.log('\n' + pass + ' verificacoes de duplicatas/fila passaram');
