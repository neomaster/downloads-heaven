'use strict';
// Verifica a correção do fechamento de modais no Windows: captura o handler
// de clique delegado do app.js e simula cliques em X, Cancelar e backdrop,
// exigindo que o <dialog> correspondente feche.

const APP_ROOT = require('path').join(__dirname, '..');

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const src = fs.readFileSync(APP_ROOT + '/src/renderer/app.js', 'utf8');

// --- DOM falso mínimo ---
function El(opts = {}) {
  this.dataset = opts.dataset || {};
  this._classes = new Set(opts.classes || []);
  this.classList = { contains: (c) => this._classes.has(c), toggle() {}, add() {}, remove() {} };
  this.attrs = opts.attrs || {};
  this.parentNode = opts.parent || null;
  this.tag = opts.tag || 'button';
  this.open = opts.open != null ? opts.open : undefined;
  this._closeCalls = [];
}
El.prototype.matches = function (sel) {
  if (sel === '[data-close]') return this.dataset && this.dataset.close != null;
  if (sel === '.m-btn[value="cancel"]') return this._classes.has('m-btn') && this.attrs.value === 'cancel';
  if (sel === 'dialog') return this.tag === 'dialog';
  return false;
};
El.prototype.closest = function (sel) { let e = this; while (e) { if (e.matches && e.matches(sel)) return e; e = e.parentNode; } return null; };
El.prototype.close = function (v) { this.open = false; this._closeCalls.push(v); };

const HTMLDialogElement = function () {};

// captura os handlers registrados no documento
const docHandlers = {};
const dialogs = {}; // id -> El(dialog)
const document = {
  addEventListener: (type, fn) => { docHandlers[type] = fn; },
  getElementById: (id) => dialogs[id] || null,
  querySelector: () => new Proxy(function () {}, { get: () => () => {}, apply: () => ({}) }),
  querySelectorAll: () => [],
  body: { dataset: {} },
  activeElement: { tagName: 'BODY' }
};
const anyProxy = new Proxy(function () {}, {
  get: (_, p) => { if (p === 'classList') return { toggle() {}, add() {}, remove() {} }; if (p === 'style') return {}; return () => {}; },
  apply: () => ({})
});
document.querySelector = () => anyProxy;

const window = {
  addEventListener() {}, HTMLDialogElement,
  dh: { onUpdate() {}, onClipboardLink() {}, onMenuCommand() {}, getSettings: async () => ({}), getTurbo: async () => false, list: async () => [], platform: 'win32' }
};
const ctx = { document, window, console, URL, Date, Math, Number, Array, Buffer, HTMLDialogElement, setInterval: () => 0, setTimeout: () => 0, clearInterval() {} };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx, { filename: 'app.js' });

const clickHandler = docHandlers.click;
if (typeof clickHandler !== 'function') { console.error('FALHA: handler de clique não registrado'); process.exit(1); }

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };
const fire = (target) => clickHandler({ target, preventDefault() {} });

// ===== 1. Botão X (data-close) fecha o diálogo =====
dialogs['dlg-download'] = new El({ tag: 'dialog', open: true });
const xBtn = new El({ dataset: { close: 'dlg-download' } });
// clique cai no <svg> dentro do X → closest('[data-close]') sobe até o botão
const svgInX = new El({ tag: 'svg', parent: xBtn });
fire(svgInX);
if (dialogs['dlg-download'].open !== false || dialogs['dlg-download']._closeCalls[0] !== 'cancel')
  throw new Error('X não fechou o diálogo (close calls: ' + JSON.stringify(dialogs['dlg-download']._closeCalls) + ')');
ok('botão X (mesmo clicando no ícone SVG) fecha o modal com returnValue=cancel');

// ===== 2. Botão Cancelar fecha o diálogo (sem depender de submit) =====
const dlgUp = new El({ tag: 'dialog', open: true });
const cancelBtn = new El({ classes: ['m-btn'], attrs: { value: 'cancel' }, parent: dlgUp });
fire(cancelBtn);
if (dlgUp.open !== false || dlgUp._closeCalls[0] !== 'cancel') throw new Error('Cancelar não fechou o diálogo');
ok('botão Cancelar fecha o modal (delegação, independe do submit do form)');

// ===== 3. Clique no backdrop (o próprio <dialog>) fecha =====
const backdrop = Object.create(HTMLDialogElement.prototype);
backdrop.classList = { contains: (c) => c === 'modal' };
backdrop.open = true;
backdrop._closeCalls = [];
backdrop.close = function (v) { this.open = false; this._closeCalls.push(v); };
backdrop.closest = () => null; // não é [data-close] nem cancel
backdrop.matches = () => false;
fire(backdrop);
if (backdrop.open !== false) throw new Error('clique no backdrop não fechou');
ok('clique no backdrop (fora do conteúdo) fecha o modal');

// ===== 4. Clique DENTRO do conteúdo NÃO fecha (não é backdrop nem X/cancel) =====
const dlgOpen = new El({ tag: 'dialog', open: true });
const innerInput = new El({ tag: 'input', parent: dlgOpen });
fire(innerInput);
if (dlgOpen.open !== true) throw new Error('clique no conteúdo fechou o modal indevidamente');
ok('clique dentro do conteúdo do modal NÃO fecha (só X/Cancelar/backdrop fecham)');

console.log(`\n${pass} verificações de fechamento passaram ✔`);
process.exit(0);
