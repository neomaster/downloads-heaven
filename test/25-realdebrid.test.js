'use strict';

const assert = require('assert');
const http = require('http');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function ok(msg) { console.log('OK  —', msg); }

async function withMock(handler, fn) {
  const srv = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const modPath = require.resolve(path.join(ROOT, 'src/main/protocols/realdebrid.js'));
  delete require.cache[modPath];
  const rd = require(path.join(ROOT, 'src/main/protocols/realdebrid.js'));
  const https = require('https');
  const realRequest = https.request;
  https.request = (opts, cb) => {
    if (opts && opts.hostname === 'api.real-debrid.com') {
      opts = { ...opts, hostname: '127.0.0.1', port, protocol: 'http:', path: opts.path };
      return require('http').request(opts, cb);
    }
    return realRequest(opts, cb);
  };
  try {
    await fn(rd);
  } finally {
    https.request = realRequest;
    srv.close();
    delete require.cache[modPath];
  }
}

(async () => {
  await withMock((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const auth = req.headers.authorization || '';
      if (req.url === '/rest/1.0/hosts/domains') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(['1fichier.com', 'mediafire.com', 'rapidgator.net']));
      }
      if (!auth.startsWith('Bearer good')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'bad_token', error_code: 8 }));
      }
      if (req.url === '/rest/1.0/user') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          username: 'neomaster',
          type: 'premium',
          expiration: '2030-01-01T00:00:00.000Z'
        }));
      }
      if (req.url === '/rest/1.0/traffic') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ left: 999 }));
      }
      if (req.url === '/rest/1.0/unrestrict/link' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          download: 'https://cdn.example/file.bin',
          filename: 'file.bin',
          filesize: 2048,
          host: '1fichier.com'
        }));
      }
      res.writeHead(404); res.end();
    });
  }, async (rd) => {
    assert.strictEqual(rd.shouldUse({ realDebridToken: '', realDebridEnabled: true }, {}), false);
    assert.strictEqual(rd.shouldUse({ realDebridToken: 'x', realDebridEnabled: true }, {}), true);
    assert.strictEqual(rd.shouldUse({ realDebridToken: 'x', realDebridEnabled: true }, { realDebrid: false }), false);
    assert.strictEqual(rd.shouldUse({ realDebridToken: 'x', realDebridEnabled: false }, { realDebrid: true }), true);
    ok('shouldUse: settings + override por transferência');

    const st = await rd.status('good');
    assert.strictEqual(st.connected, true);
    assert.strictEqual(st.username, 'neomaster');
    assert.strictEqual(st.premium, true);
    ok('status: premium + username');

    const domains = await rd.getHostDomains('good');
    assert.ok(domains.includes('1fichier.com'));
    ok('getHostDomains: cache de hosters');

    const u = await rd.maybeUnrestrict('good', 'https://1fichier.com/?abc', { smart: true });
    assert.ok(u && u.download === 'https://cdn.example/file.bin');
    ok('maybeUnrestrict: hoster conhecido');

    const skip = await rd.maybeUnrestrict('good', 'https://example.com/file.zip', { smart: true });
    assert.strictEqual(skip, null);
    ok('maybeUnrestrict smart: ignora domínio fora da lista RD');

    const skip2 = await rd.maybeUnrestrict('', 'https://1fichier.com/?x');
    assert.strictEqual(skip2, null);
    ok('maybeUnrestrict: sem token → null');
  });

  console.log('\nReal-Debrid 1.5: verificações passaram ✔');
  process.exit(0);
})().catch((e) => {
  console.error('FALHA:', e);
  process.exit(1);
});
