'use strict';
/**
 * Exercita o Coletor de Links do renderer com um DOM mínimo construído a partir
 * do próprio index.html: se o app.js referenciar um id que não existe no HTML,
 * o teste quebra. Depois simula o usuário — varrer, filtrar por categoria,
 * regex, selecionar tudo e enfileirar — usando o identificador de links real.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const sniffer = require(APP_ROOT + '/src/main/link-sniffer');

const ROOT = APP_ROOT + '/src/renderer';
const html = fs.readFileSync(ROOT + '/index.html', 'utf8');
const appSrc = fs.readFileSync(ROOT + '/app.js', 'utf8');
const i18nSrc = fs.readFileSync(ROOT + '/i18n.js', 'utf8');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// ------------------------------------------------------------------ DOM falso

class El {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attrs = {};
    this._text = '';
    this._listeners = {};
    this._classes = new Set();
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.open = false;
    this.title = '';
    this.classList = {
      add: (c) => this._classes.add(c),
      remove: (c) => this._classes.delete(c),
      contains: (c) => this._classes.has(c),
      toggle: (c, on) => { const v = on == null ? !this._classes.has(c) : on; v ? this._classes.add(c) : this._classes.delete(c); return v; }
    };
  }
  get className() { return Array.from(this._classes).join(' '); }
  set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  // o texto vira um nó-filho, como no DOM real: definir textContent e depois
  // acrescentar um elemento preserva o texto já escrito.
  get textContent() { return this.children.map(c => c.textContent).join(''); }
  set textContent(v) {
    this.children = [];
    if (String(v) !== '') this.children.push({ isText: true, textContent: String(v), parentNode: this });
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach(c => this.appendChild(c)); }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  dispatchEvent(ev) {
    const type = ev && ev.type;
    ev.target = ev.target || this;
    ev.preventDefault = ev.preventDefault || (() => {});
    for (const fn of this._listeners[type] || []) fn(ev);
    return true;
  }
  click() { this.dispatchEvent({ type: 'click', target: this }); }
  matches(sel) {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this._classes.has(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel) { let e = this; while (e) { if (e.matches && e.matches(sel)) return e; e = e.parentNode; } return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  showModal() { this.open = true; }
  close(v) { this.open = false; this.returnValue = v; this.dispatchEvent({ type: 'close', target: this }); }
  focus() {}
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this);
    this.parentNode = null;
  }
}

// registra um elemento por id, com o tipo deduzido do HTML
const byId = new Map();
for (const m of html.matchAll(/<(\w+)([^>]*\bid="([^"]+)"[^>]*)>/g)) {
  const [, tag, attrs, id] = m;
  const el = new El(tag);
  el.id = id;
  const t = /\btype="([^"]+)"/.exec(attrs);
  if (t) el.type = t[1];
  if (/\bclass="([^"]*)"/.test(attrs)) el.className = /\bclass="([^"]*)"/.exec(attrs)[1];
  byId.set(id, el);
}

const missing = new Set();
const document = {
  createElement: (t) => new El(t),
  getElementById: (id) => byId.get(id) || null,
  querySelector: (sel) => {
    if (sel.startsWith('#') && !sel.includes(' ')) {
      const el = byId.get(sel.slice(1));
      if (!el) { missing.add(sel); return new El('div'); }
      return el;
    }
    return new El('div');
  },
  querySelectorAll: () => [],
  addEventListener: (t, fn) => { (document._h[t] = document._h[t] || []).push(fn); },
  _h: {},
  body: { dataset: {} },
  activeElement: { tagName: 'BODY' }
};

// ------------------------------------------------------- ponte window.dh falsa

const addedBatches = [];
const windowStub = {
  addEventListener() {},
  HTMLDialogElement: El,
  dh: {
    platform: 'win32',
    list: async () => [],
    stats: async () => ({ totals: { down: 0, up: 0 }, daily: {} }),
    getSettings: async () => ({ downloadDir: '/tmp/dest', language: 'pt', theme: 'light', segments: 8 }),
    setSettings: async (p) => ({ downloadDir: '/tmp/dest', ...p }),
    getTurbo: async () => false,
    getDnd: async () => false,
    onUpdate() {}, onClipboardLink() {}, onMenuCommand() {}, onLinksFound(cb) { windowStub._onLinks = cb; }, onMediaFound(cb) { windowStub._onMedia = cb; },
    sniffLinks: async (opts) => sniffer.sniff(opts.url, { html: PAGE_HTML, probe: false }),
    classifyLink: async (u) => sniffer.classify(u),
    parseLinks: async (t) => sniffer.parseLinks(t),
    addMany: async (items) => { addedBatches.push(items); return { ok: true, total: items.length, added: items.map((_, i) => ({ id: 'x' + i })), failed: [] }; },
    pickFolder: async () => '/tmp/escolhido',
    integrationInfo: async () => ({ enabled: true, port: 47921 }),
    gdriveStatus: async () => ({ connected: false }),
    onedriveStatus: async () => ({ connected: false }),
    dropboxStatus: async () => ({ connected: false })
  }
};

const PAGE_HTML = `<html><head><title>Curso</title></head><body>
  <a href="https://cdn.site.com/aula1-1080p.mp4">Aula 1 (1080p)</a>
  <a href="https://cdn.site.com/aula2-1080p.mp4">Aula 2 (1080p)</a>
  <a href="https://cdn.site.com/trailer-720p.mp4">Trailer</a>
  <a href="https://cdn.site.com/apostila.pdf">Apostila</a>
  <a href="https://cdn.site.com/audio.mp3">Podcast</a>
  <a href="https://outro.host/material.zip">Material extra</a>
  <a href="https://cdn.site.com/index.html">Índice</a>
</body></html>`;

// ------------------------------------------------------------------ carga

const ctx = {
  document, window: windowStub, console, URL, Date, Math, Number, String, Array, Object, Set, Map,
  JSON, RegExp, Error, Boolean, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  Promise, alert: (m) => { ctx._alert = m; }, Event: function (t) { this.type = t; },
  setInterval: () => 0, setTimeout: (f) => { if (typeof f === 'function') f(); return 0; }, clearInterval() {}, clearTimeout() {}
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(i18nSrc, ctx, { filename: 'i18n.js' });
vm.runInContext(appSrc, ctx, { filename: 'app.js' });

if (missing.size) {
  console.error('FALHA: app.js referencia ids ausentes no index.html:', Array.from(missing).join(', '));
  process.exit(1);
}
ok(`app.js e i18n.js carregam e todos os ${byId.size} ids usados existem no index.html`);

// ------------------------------------------------------------------ cenário

const $ = (id) => byId.get(id);
const dlg = $('dlg-grab');
const list = $('grab-list');
const els = (el) => el.children.filter(c => !c.isText);
const items = () => list.children.filter(c => c._classes && c._classes.has('grab-item'));
const chips = () => els($('grab-filters'));

(async () => {
  // 1. abre pelo botão da barra
  $('btn-grab').click();
  await new Promise(r => setImmediate(r));
  assert.strictEqual(dlg.open, true);
  assert.strictEqual($('grab-dir').value, '/tmp/dest');
  ok('botão "Coletar links" abre o modal já com a pasta padrão preenchida');

  // 2. varre a página
  $('grab-url').value = 'https://site.com/curso';
  $('grab-scan').click();
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(items().length, 7, 'itens: ' + items().length);
  ok('varredura listou os 7 links da página, cada um com sua categoria');

  // 3. seleção padrão: páginas ficam de fora
  const selectedUrls = () => items().filter(r => r.children[0].checked).map(r => r.children[2].children[1].textContent);
  assert.strictEqual(selectedUrls().length, 6);
  assert.ok(!selectedUrls().some(u => u.endsWith('index.html')), 'a página HTML não deveria vir marcada');
  ok('seleção inicial marca só arquivos de verdade (6 de 7 — a página HTML fica de fora)');

  // 4. contador
  assert.match($('grab-count').textContent, /6 de 7 selecionados \(7 no total\)/);
  ok('contador mostra selecionados/visíveis/total: "' + $('grab-count').textContent + '"');

  // 5. filtro por categoria (chips)
  const labels = chips().map(c => c.textContent);
  assert.ok(labels[0].startsWith('Todos'), labels.join(' | '));
  assert.ok(labels.some(l => l.startsWith('Vídeos 3')), labels.join(' | '));
  assert.ok(labels.some(l => l.startsWith('Compactados 1')), labels.join(' | '));
  const videoChip = chips().find(c => c.textContent.startsWith('Vídeos'));
  videoChip.click();
  assert.strictEqual(items().length, 3);
  ok('chip "Vídeos" filtra a lista para os 3 vídeos (contagem por categoria correta)');

  // 6. regex de exclusão sobre o filtro ativo
  $('grab-exclude').value = 'trailer';
  $('grab-exclude').dispatchEvent({ type: 'input' });
  assert.strictEqual(items().length, 2);
  $('grab-include').value = 'aula 2';
  $('grab-include').dispatchEvent({ type: 'input' });
  assert.strictEqual(items().length, 1);
  ok('regex incluir/excluir combina com o filtro de categoria (3 → 2 → 1)');

  // 7. regex inválida não derruba a interface
  $('grab-include').value = '([';                 // regex quebrada: deve ser ignorada
  $('grab-include').dispatchEvent({ type: 'input' });
  assert.strictEqual(items().length, 2, 'só o "excluir trailer" deveria continuar valendo');
  $('grab-include').value = '';
  $('grab-exclude').value = '';
  $('grab-include').dispatchEvent({ type: 'input' });
  $('grab-exclude').dispatchEvent({ type: 'input' });
  assert.strictEqual(items().length, 3);
  ok('regex inválida é ignorada em vez de quebrar a lista');

  // 8. "somente deste domínio"
  chips()[0].click();                       // volta para "Todos"
  assert.strictEqual(items().length, 7);
  $('grab-same-host').checked = true;
  $('grab-same-host').dispatchEvent({ type: 'change' });
  assert.strictEqual(items().length, 6, 'o link de outro.host deveria sumir');
  $('grab-same-host').checked = false;
  $('grab-same-host').dispatchEvent({ type: 'change' });
  ok('"somente deste domínio" remove o link hospedado em outro servidor');

  // 9. selecionar/limpar tudo respeita o que está visível
  const zipChip = chips().find(c => c.textContent.startsWith('Compactados'));
  zipChip.click();
  $('grab-all').checked = false;
  $('grab-all').dispatchEvent({ type: 'change' });
  assert.strictEqual(items().filter(r => r.children[0].checked).length, 0);
  $('grab-all').checked = true;
  $('grab-all').dispatchEvent({ type: 'change' });
  assert.strictEqual(items().filter(r => r.children[0].checked).length, 1);
  ok('"selecionar todos" atua apenas sobre os itens visíveis do filtro');

  // 10. clicar na linha alterna a caixa
  const row = items()[0];
  row.dispatchEvent({ type: 'click', target: row });
  assert.strictEqual(row.children[0].checked, false);
  row.dispatchEvent({ type: 'click', target: row });
  assert.strictEqual(row.children[0].checked, true);
  ok('clicar na linha inteira alterna a seleção do item');

  // 11. enfileira o que está marcado e visível
  chips()[0].click();
  $('grab-dir').value = '/tmp/destino-final';
  $('grab-add').click();
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(addedBatches.length, 1);
  const sent = addedBatches[0];
  assert.strictEqual(sent.length, 6);
  assert.ok(sent.every(i => i.destDir === '/tmp/destino-final'));
  assert.ok(sent.every(i => i.referer === 'https://site.com/curso'), 'referer da página não foi herdado');
  assert.ok(sent.find(i => i.filename === 'apostila.pdf'));
  assert.strictEqual(dlg.open, false);
  ok('“Baixar selecionados” envia os 6 itens com destino e referer da página, e fecha o modal');

  // 12. colagem de lista solta
  $('btn-grab').click();
  await new Promise(r => setImmediate(r));
  $('grab-paste').value = 'https://a.com/f1.iso , https://a.com/f2.mkv\nmagnet:?xt=urn:btih:AB&dn=Z';
  $('grab-use-paste').click();
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(items().length, 3);
  assert.ok(chips().some(c => c.textContent.startsWith('Magnets')));
  ok('colar uma lista solta popula o coletor (3 links, magnet reconhecido)');

  // 13. coleta vinda da extensão do navegador
  windowStub._onLinks({
    page: 'https://tv.com/serie', title: 'Série',
    links: [sniffer.classify('https://cdn/ep1.mkv'), sniffer.classify('https://cdn/legenda.srt')]
  });
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(items().length, 2);
  assert.strictEqual($('grab-url').value, 'https://tv.com/serie');
  ok('evento links:found (extensão/bookmarklet) abre o coletor já preenchido');

  // 14. mídias farejadas na aba
  windowStub._onMedia([{ url: 'https://cdn/live.m3u8', type: 'application/x-mpegurl', tabUrl: 'https://tv.com/ao-vivo', tabTitle: 'Ao vivo' }]);
  await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(items().length, 1);
  assert.ok(chips().some(c => c.textContent.startsWith('Streams')));
  ok('evento media:found lista o HLS detectado pela extensão como "Stream"');

  // 15. idioma
  ctx.window.i18n.setLang('en');
  windowStub._onMedia([{ url: 'https://cdn/x.mp4', type: 'video/mp4', tabUrl: 'https://t/', tabTitle: 'T' }]);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(chips().some(c => c.textContent.startsWith('Video')), chips().map(c => c.textContent).join('|'));
  assert.match($('grab-count').textContent, /selected/);
  ctx.window.i18n.setLang('pt');
  ok('as categorias e o contador do coletor acompanham a troca de idioma (EN)');

  console.log(`\n${pass} verificações da interface do coletor passaram ✔`);
})().catch(e => { console.error('\nFALHA:', e); process.exit(1); });
