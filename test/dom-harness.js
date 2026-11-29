'use strict';
/**
 * DOM mínimo compartilhado pelos testes de interface: monta os elementos a
 * partir dos ids do index.html real e carrega i18n.js + app.js num contexto vm.
 */

const fs = require('fs');
const vm = require('vm');

const ROOT = require('path').join(__dirname, '..', 'src', 'renderer');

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

function build(dhOverrides = {}, opts = {}) {
  const html = fs.readFileSync(ROOT + '/index.html', 'utf8');
  const byId = new Map();
  for (const m of html.matchAll(/<(\w+)([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const [, tag, attrs, id] = m;
    const el = new El(tag);
    el.id = id;
    const t = /\btype="([^"]+)"/.exec(attrs);
    if (t) el.type = t[1];
    const c = /\bclass="([^"]*)"/.exec(attrs);
    if (c) el.className = c[1];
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

  const windowStub = {
    addEventListener() {},
    HTMLDialogElement: El,
    dh: Object.assign({
      platform: 'linux',
      list: async () => [],
      stats: async () => ({ totals: { down: 0, up: 0 }, daily: {} }),
      getSettings: async () => ({ downloadDir: '/tmp/dest', language: 'pt', theme: 'light', segments: 8 }),
      setSettings: async (p) => ({ downloadDir: '/tmp/dest', ...p }),
      getTurbo: async () => false,
      getDnd: async () => false,
      onUpdate() {}, onClipboardLink() {}, onMenuCommand() {},
      onLinksFound(cb) { windowStub._onLinks = cb; },
      onMediaFound(cb) { windowStub._onMedia = cb; },
      classifyLink: async (u) => ({ url: u, kind: 'other' }),
      parseLinks: async () => [],
      pickFolder: async () => '/tmp/x',
      integrationInfo: async () => ({ enabled: true, port: 47921 }),
      integrationSetToken: async () => ({ needsToken: false }),
      gdriveStatus: async () => ({ connected: false }),
      onedriveStatus: async () => ({ connected: false }),
      dropboxStatus: async () => ({ connected: false })
    }, dhOverrides)
  };

  const ctx = {
    document, window: windowStub, console, URL, Date, Math, Number, String, Array, Object, Set, Map,
    JSON, RegExp, Error, Boolean, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    Promise, alert: (m) => { ctx._alert = m; }, Event: function (t) { this.type = t; },
    setInterval: () => 0,
    setTimeout: (f, ms) => { if (typeof f === 'function' && !(opts.keepTimers && ms > 0)) f(); return 0; },
    clearInterval() {}, clearTimeout() {}
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(ROOT + '/i18n.js', 'utf8'), ctx, { filename: 'i18n.js' });
  vm.runInContext(fs.readFileSync(ROOT + '/app.js', 'utf8'), ctx, { filename: 'app.js' });

  return { byId, ctx, windowStub, missing, El, $: (id) => byId.get(id) };
}

module.exports = { build, El };
