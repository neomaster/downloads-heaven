'use strict';
// Verifica: auto-downloader por RSS (parse, filtros, dedup, enfileiramento real
// via servidor local) e a agenda de limites de banda por horário.

const APP_ROOT = require('path').join(__dirname, '..');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = APP_ROOT;
const { RssManager, parseFeed, matchesFilters } = require(path.join(ROOT, 'src/main/rss.js'));
const { scheduledLimit } = require(path.join(ROOT, 'src/main/transfer-manager.js'));

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

(async () => {
  // ===== 1. parseFeed extrai título/guid/URL (magnet, enclosure torrent, link) =====
  {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Meu Feed</title>
      <item><title>Ubuntu 26.04 Desktop</title><guid>g1</guid>
        <enclosure url="http://x/ubuntu.torrent" type="application/x-bittorrent"/></item>
      <item><title>Fedora 42</title><guid>g2</guid><link>magnet:?xt=urn:btih:abc</link></item>
      <item><title>Notas de versão</title><guid>g3</guid><link>http://x/notas.html</link></item>
    </channel></rss>`;
    const feed = parseFeed(xml);
    if (feed.title !== 'Meu Feed' || feed.items.length !== 3) throw new Error('parse errado');
    if (feed.items[0].url !== 'http://x/ubuntu.torrent') throw new Error('enclosure torrent não priorizado');
    if (feed.items[1].url !== 'magnet:?xt=urn:btih:abc') throw new Error('magnet no link não extraído');
    ok('parseFeed: extrai título, guid e melhor URL (torrent/magnet/link)');
  }

  // ===== 2. filtros include/exclude =====
  {
    if (!matchesFilters('Ubuntu 26.04 amd64', 'ubuntu', 'i386')) throw new Error('include falhou');
    if (matchesFilters('Ubuntu i386', 'ubuntu', 'i386')) throw new Error('exclude não barrou');
    if (!matchesFilters('Qualquer', '', '')) throw new Error('sem filtros deveria passar');
    if (!matchesFilters('Teste [(', 'a(b', '')) throw new Error('regex inválida deveria ser ignorada, não barrar');
    ok('filtros: include/exclude por regex (regex inválida é ignorada com segurança)');
  }

  // ===== 3. RssManager: fetch real, enfileira só o que casa, e deduplica =====
  {
    let version = 1;
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      const items = [
        `<item><title>Show S01E01 1080p</title><guid>e1</guid><link>magnet:?xt=urn:btih:e1</link></item>`,
        `<item><title>Show S01E01 720p</title><guid>e2</guid><link>magnet:?xt=urn:btih:e2</link></item>`,
        `<item><title>Show S01E02 1080p SAMPLE</title><guid>e3</guid><link>magnet:?xt=urn:btih:e3</link></item>`
      ];
      // na 2ª versão surge um item novo (e4)
      if (version >= 2) items.push(`<item><title>Show S01E03 1080p</title><guid>e4</guid><link>magnet:?xt=urn:btih:e4</link></item>`);
      res.end(`<rss version="2.0"><channel><title>TV</title>${items.join('')}</channel></rss>`);
    });
    const port = await listen(srv);

    const enqueued = [];
    const feeds = [];
    const rss = new RssManager({
      getFeeds: () => feeds,
      persist: () => {},
      enqueue: (opts) => enqueued.push(opts),
      defaultDir: () => path.join(os.tmpdir(), 'rssdl')
    });

    // assina: só 1080p, sem SAMPLE
    rss.add({ url: `http://127.0.0.1:${port}/feed.xml`, name: 'TV', include: '1080p', exclude: 'SAMPLE', intervalMin: 5, destDir: '/tmp/tv' });
    await new Promise(r => setTimeout(r, 150)); // add dispara checkNow

    // deve ter pego e1 (1080p) mas NÃO e2 (720p) nem e3 (SAMPLE)
    const urls1 = enqueued.map(e => e.url);
    if (!urls1.includes('magnet:?xt=urn:btih:e1')) throw new Error('não enfileirou o 1080p');
    if (urls1.includes('magnet:?xt=urn:btih:e2')) throw new Error('enfileirou 720p (deveria filtrar)');
    if (urls1.includes('magnet:?xt=urn:btih:e3')) throw new Error('enfileirou SAMPLE (deveria excluir)');
    if (enqueued[0].destDir !== '/tmp/tv') throw new Error('destDir do feed não aplicado');
    const count1 = enqueued.length;
    ok(`RSS: enfileirou só o item que casa o filtro (1080p, sem SAMPLE) — ${count1} item(ns)`);

    // re-checar sem novidade: NÃO deve reenfileirar (dedup por guid)
    await rss.checkNow(feeds[0].id);
    if (enqueued.length !== count1) throw new Error('dedup falhou: reenfileirou itens já vistos');
    ok('RSS: deduplicação por GUID — re-checagem não reenfileira itens já vistos');

    // surge item novo (e4): deve enfileirar apenas o novo
    version = 2;
    await rss.checkNow(feeds[0].id);
    if (!enqueued.map(e => e.url).includes('magnet:?xt=urn:btih:e4')) throw new Error('não pegou o item novo e4');
    if (enqueued.length !== count1 + 1) throw new Error('enfileirou além do item novo');
    ok('RSS: item novo no feed é enfileirado automaticamente (só o novo)');

    rss.stop(); srv.close();
  }

  // ===== 4. Erro de feed é registrado sem quebrar =====
  {
    const feeds = [];
    const rss = new RssManager({ getFeeds: () => feeds, persist: () => {}, enqueue: () => {}, fetchText: async () => { throw new Error('offline'); }, defaultDir: () => '/tmp' });
    rss.add({ url: 'http://inexistente/feed', name: 'x', intervalMin: 5 });
    await new Promise(r => setTimeout(r, 100));
    if (!feeds[0].lastError || !/offline/.test(feeds[0].lastError)) throw new Error('erro do feed não registrado');
    ok('RSS: falha ao buscar feed é registrada (lastError) sem derrubar o gerenciador');
    rss.stop();
  }

  // ===== 5. Agenda de banda: janela ativa define o limite; senão null (usa global) =====
  {
    const sched = [
      { start: '08:00', end: '18:00', down: 500, up: 100 },   // dia: 500/100 KB/s
      { start: '23:00', end: '06:00', down: 0, up: 0 }         // madrugada: ilimitado (cruza meia-noite)
    ];
    const at = (h, m) => new Date(2026, 0, 1, h, m);
    // 10:00 dentro do dia -> 500 KB/s = 512000 B/s
    if (scheduledLimit(sched, at(10, 0), 'down') !== 500 * 1024) throw new Error('janela diurna down errada');
    if (scheduledLimit(sched, at(10, 0), 'up') !== 100 * 1024) throw new Error('janela diurna up errada');
    // 02:00 dentro da madrugada (cruza meia-noite) -> 0 (ilimitado naquela janela)
    if (scheduledLimit(sched, at(2, 0), 'down') !== 0) throw new Error('janela madrugada (cruza meia-noite) errada');
    // 20:00 fora de qualquer janela -> null (cai no limite global)
    if (scheduledLimit(sched, at(20, 0), 'down') !== null) throw new Error('fora de janela deveria ser null');
    // sem agenda -> null
    if (scheduledLimit([], at(10, 0), 'down') !== null) throw new Error('agenda vazia deveria ser null');
    ok('agenda de banda: janela ativa define limite (inclui cruzar meia-noite); fora dela cai no limite global');
  }

  // ===== 6. Integração: manager usa a agenda no _effectiveLimit =====
  {
    const TransferManager = require(path.join(ROOT, 'src/main/transfer-manager.js'));
    const hh = new Date().getHours();
    const mm = String(new Date().getMinutes()).padStart(2, '0');
    const start = `${String(hh).padStart(2, '0')}:00`;
    const end = `${String((hh + 1) % 24).padStart(2, '0')}:00`;
    const mgr = new TransferManager({
      settings: { downloadDir: '/tmp', maxActive: 1, segments: 1, downloadLimit: 9999 * 1024, speedSchedule: [{ start, end, down: 250, up: 0 }] },
      stateFile: path.join(os.tmpdir(), 'x' + Math.random() + '.json'), statsFile: path.join(os.tmpdir(), 'y' + Math.random() + '.json'),
      onUpdate: () => {}, onEvent: () => {}
    });
    void mm;
    const eff = mgr._effectiveLimit('down');
    if (eff !== 250 * 1024) throw new Error('manager não aplicou a agenda (got ' + eff + ', esperado ' + (250 * 1024) + ')');
    // turbo ignora a agenda
    mgr.setTurbo(true);
    if (mgr._effectiveLimit('down') !== 0) throw new Error('turbo não ignorou a agenda');
    ok('integração: _effectiveLimit usa a agenda (250 KB/s agora) e o turbo a ignora');
    mgr.shutdown();
  }

  console.log(`\n${pass} verificações de automação passaram ✔`);
  process.exit(0);
})().catch(err => { console.error('\nFALHA:', err); process.exit(1); });
