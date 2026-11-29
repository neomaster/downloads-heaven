'use strict';
/**
 * Apresentação de erros na interface: nada de alert() bloqueante — os avisos
 * saem em toasts, com a mensagem traduzida pelo CÓDIGO do erro e, nos lotes,
 * o detalhe de cada item que não entrou.
 */

const APP_ROOT = require('path').join(__dirname, '..');

const assert = require('assert');
const fs = require('fs');
const { build } = require('./dom-harness');

let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// erro como chega do preload/ponte: Error com code/category/retryable
function erroDoNucleo(code, message) {
  const e = new Error(message || 'mensagem crua do servidor');
  e.code = code;
  e.category = code.split('.')[0];
  e.retryable = false;
  return e;
}

const app = fs.readFileSync(APP_ROOT + '/src/renderer/app.js', 'utf8');
assert.ok(!/^\s*alert\(/m.test(app), 'ainda existe alert() bloqueante no app.js');
ok('nenhum alert() bloqueante sobrou no renderer');

// ---------------------------------------------------- toast de erro simples
{
  // keepTimers: o aviso some sozinho depois de alguns segundos; no teste
  // seguramos o cronômetro para poder inspecioná-lo
  const h = build({ sniffLinks: async () => { throw erroDoNucleo('http.not_found'); } }, { keepTimers: true });
  const toasts = h.$('toasts');

  h.$('btn-grab').click();
  h.$('grab-url').value = 'https://site.com/p';
  h.$('grab-scan').click();

  return Promise.resolve().then(() => new Promise(r => setTimeout(r, 30))).then(() => {
    const t = toasts.children.filter(c => c._classes && c._classes.has('toast'));
    assert.strictEqual(t.length, 1, 'deveria haver 1 aviso');
    assert.ok(t[0]._classes.has('error'));
    const txt = t[0].textContent;
    assert.ok(/Arquivo não encontrado no servidor/.test(txt), 'mensagem traduzida ausente: ' + txt);
    assert.ok(!/mensagem crua/.test(txt), 'a mensagem crua vazou para o usuário');
    ok('falha na varredura vira toast com a mensagem traduzida do código (http.not_found)');

    // fechar remove o aviso
    const fechar = t[0].children.find(c => c._classes && c._classes.has('t-close'));
    fechar.dispatchEvent({ type: 'click', target: fechar });
    assert.strictEqual(toasts.children.filter(c => c._classes && c._classes.has('toast')).length, 0);
    ok('o botão × fecha o aviso');
  }).then(seguinte);
}

// ------------------------------------------- lote com sucesso parcial
function seguinte() {
  const h = build({
    addMany: async () => ({
      ok: false, total: 3,
      added: [{ id: 'a' }],
      failed: [
        { url: 'javascript:x', error: { code: 'input.url_unsupported', message: 'Endereço não suportado: javascript:x' } },
        { url: 'https://s/b.zip', error: { code: 'disk.no_space', message: 'Espaço insuficiente' } }
      ]
    })
  }, { keepTimers: true });
  const toasts = h.$('toasts');

  h.$('btn-grab').click();
  return new Promise(r => setTimeout(r, 20)).then(() => {
    h.windowStub._onLinks({
      page: 'https://s/p', title: 'P',
      links: [{ url: 'https://s/a.zip', kind: 'archive', filename: 'a.zip', host: 's' }]
    });
    return new Promise(r => setTimeout(r, 20));
  }).then(() => {
    h.$('grab-add').click();
    return new Promise(r => setTimeout(r, 30));
  }).then(() => {
    const t = toasts.children.filter(c => c._classes && c._classes.has('toast'));
    assert.strictEqual(t.length, 1);
    assert.ok(t[0]._classes.has('warn'), 'lote parcial deveria ser aviso amarelo, não erro total');
    const txt = t[0].textContent;
    assert.ok(/1 na fila/.test(txt) && /2 com problema/.test(txt), 'resumo do lote ausente: ' + txt);
    assert.ok(/Endereço não suportado/.test(txt), 'motivo do 1º item ausente');
    assert.ok(/Espaço em disco insuficiente/.test(txt), 'motivo do 2º item não foi traduzido pelo código');
    const itens = t[0].children.find(c => c._classes && c._classes.has('t-list'));
    assert.strictEqual(itens.children.filter(c => !c.isText).length, 2);
    ok('lote parcial: aviso amarelo com "1 na fila · 2 com problema" e o motivo de cada item');
  }).then(sucessoTotal);
}

// ------------------------------------------------------ lote 100% ok
function sucessoTotal() {
  const h = build({
    addMany: async (items) => ({ ok: true, total: items.length, added: items.map((_, i) => ({ id: i })), failed: [] })
  }, { keepTimers: true });
  const toasts = h.$('toasts');

  h.$('btn-grab').click();
  return new Promise(r => setTimeout(r, 20)).then(() => {
    h.windowStub._onLinks({
      page: 'https://s/p', links: [
        { url: 'https://s/a.zip', kind: 'archive', filename: 'a.zip', host: 's' },
        { url: 'https://s/b.zip', kind: 'archive', filename: 'b.zip', host: 's' }
      ]
    });
    return new Promise(r => setTimeout(r, 20));
  }).then(() => {
    h.$('grab-add').click();
    return new Promise(r => setTimeout(r, 30));
  }).then(() => {
    const t = toasts.children.filter(c => c._classes && c._classes.has('toast'));
    assert.strictEqual(t.length, 1);
    assert.ok(t[0]._classes.has('ok'), 'lote sem falhas deveria ser aviso verde');
    assert.ok(/2 na fila/.test(t[0].textContent), t[0].textContent);
    ok('lote sem falhas: aviso verde com a contagem do que entrou');
  }).then(idiomas);
}

// ---------------------------------------------------- mensagens por idioma
function idiomas() {
  const h = build({ sniffLinks: async () => { throw erroDoNucleo('net.timeout'); } }, { keepTimers: true });
  const toasts = h.$('toasts');
  const esperado = { pt: /Tempo de conexão esgotado/, en: /Connection timed out/, es: /Tiempo de conexión agotado/ };

  const passo = (lang) => {
    h.ctx.window.i18n.setLang(lang);
    toasts.children = [];
    h.$('grab-url').value = 'https://s/p';
    h.$('grab-scan').click();
    return new Promise(r => setTimeout(r, 30)).then(() => {
      const t = toasts.children.filter(c => c._classes && c._classes.has('toast'));
      assert.strictEqual(t.length, 1, lang + ': sem aviso');
      assert.ok(esperado[lang].test(t[0].textContent), `${lang}: ${t[0].textContent}`);
    });
  };

  return passo('pt').then(() => passo('en')).then(() => passo('es')).then(() => {
    ok('a mesma falha (net.timeout) aparece traduzida em PT, EN e ES');
    fallback();
  });
}

// ------------------------------------------- erro sem código conhecido
function fallback() {
  const h = build({ sniffLinks: async () => { throw new Error('algo bem específico do servidor'); } }, { keepTimers: true });
  const toasts = h.$('toasts');
  h.$('grab-url').value = 'https://s/p';
  h.$('grab-scan').click();
  return new Promise(r => setTimeout(r, 30)).then(() => {
    const t = toasts.children.filter(c => c._classes && c._classes.has('toast'));
    assert.ok(/algo bem específico do servidor/.test(t[0].textContent), t[0].textContent);
    ok('erro sem código conhecido mostra a mensagem original (não some nem vira "erro desconhecido")');
    console.log(`\n${pass} verificações da apresentação de erros passaram ✔`);
  });
}
