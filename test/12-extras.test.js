'use strict';
// Verifica: Dropbox (PKCE, remotePath, roteamento), i18n (3 idiomas completos,
// aplicação a data-i18n, fallback) e onboarding (flag firstRun).

const APP_ROOT = require('path').join(__dirname, '..');

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = APP_ROOT;
let pass = 0;
const ok = (m) => { pass++; console.log('OK  —', m); };

// ===== 1. Dropbox: PKCE + remotePath + roteamento =====
{
  const d = require(path.join(ROOT, 'src/main/protocols/dropbox.js'));
  const { verifier, challenge } = d.makePkce();
  const exp = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  if (challenge !== exp) throw new Error('PKCE Dropbox incorreto');
  if (d.remotePath({ folderPath: '/Backups/2026/' }, 'a b.zip') !== '/Backups/2026/a b.zip') throw new Error('remotePath: ' + d.remotePath({ folderPath: '/Backups/2026/' }, 'a b.zip'));
  if (d.remotePath({}, 'x.txt') !== '/x.txt') throw new Error('remotePath raiz');
  const TM = require(path.join(ROOT, 'src/main/transfer-manager.js'));
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-'));
  const real = path.join(TMP, 'f.bin'); fs.writeFileSync(real, 'x');
  const mgr = new TM({ settings: { downloadDir: TMP, maxActive: 0 }, stateFile: path.join(TMP, 's.json'), statsFile: path.join(TMP, 'st.json'), onUpdate: () => {}, onEvent: () => {} });
  const t = mgr.addUpload({ filePath: real, protocol: 'dropbox', target: {} });
  if (mgr._handlerFor(t) !== d) throw new Error('manager não roteou dropbox');
  mgr.shutdown();
  ok('Dropbox: PKCE S256, remotePath (pasta+nome) e roteamento no manager');
}

// ===== 2. i18n: 3 idiomas com o MESMO conjunto de chaves; setLang/t/apply =====
{
  // carrega i18n.js num contexto com DOM falso
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n.js'), 'utf8');
  const els = [];
  function El(key, kind) { this.k = key; this.kind = kind; this.textContent = ''; this._ph = ''; }
  El.prototype.getAttribute = function (a) { return a === 'data-i18n' ? (this.kind === 't' ? this.k : null) : (this.kind === 'ph' ? this.k : null); };
  El.prototype.setAttribute = function (a, v) { if (a === 'placeholder') this._ph = v; };
  const document = {
    querySelectorAll: (sel) => els.filter(e => (sel.includes('data-i18n-ph') ? e.kind === 'ph' : e.kind === 't'))
  };
  const window = {};
  const ctx = { document, window, Object }; ctx.globalThis = ctx;
  vm.createContext(ctx); vm.runInContext(src, ctx, { filename: 'i18n.js' });
  const i18n = ctx.window.i18n;

  // as 3 línguas têm exatamente as mesmas chaves?
  const dictSrc = src.match(/const I18N = ({[\s\S]*?\n};)/)[1];
  const keysOf = (lang) => {
    const block = src.split(lang + ': {')[1].split('\n  },')[0];
    return new Set([...block.matchAll(/'([^']+)':/g)].map(m => m[1]));
  };
  void dictSrc;
  const kp = keysOf('  pt'), ke = keysOf('  en'), ks = keysOf('  es');
  const diff = (a, b) => [...a].filter(x => !b.has(x));
  if (diff(kp, ke).length || diff(ke, kp).length) throw new Error('PT/EN divergem: ' + diff(kp, ke) + ' / ' + diff(ke, kp));
  if (diff(kp, ks).length || diff(ks, kp).length) throw new Error('PT/ES divergem: ' + diff(kp, ks) + ' / ' + diff(ks, kp));
  ok(`i18n: PT/EN/ES têm o mesmo conjunto de ${kp.size} chaves (nenhuma faltando)`);

  // t() traduz e faz fallback
  i18n.setLang('en'); if (i18n.t('btn.newDownload') !== 'New Download') throw new Error('EN t() falhou');
  i18n.setLang('es'); if (i18n.t('btn.newDownload') !== 'Nueva Descarga') throw new Error('ES t() falhou');
  if (i18n.t('chave.inexistente') !== 'chave.inexistente') throw new Error('fallback de chave ausente falhou');
  ok('i18n: t() traduz EN/ES e faz fallback para a chave quando ausente');

  // apply() atualiza textContent e placeholder dos elementos marcados
  const a = new El('nav.downloads', 't'); const b = new El('search.ph', 'ph');
  els.push(a, b);
  i18n.setLang('es'); i18n.apply();
  if (a.textContent !== 'Descargas') throw new Error('apply não traduziu texto: ' + a.textContent);
  if (b._ph !== 'Buscar archivos...') throw new Error('apply não traduziu placeholder: ' + b._ph);
  i18n.setLang('en'); i18n.apply();
  if (a.textContent !== 'Downloads') throw new Error('troca ao vivo falhou');
  ok('i18n: apply() traduz texto e placeholder, e a troca de idioma é ao vivo');
}

// ===== 3. Onboarding: passos definidos e fluxo (via app.js load) =====
{
  // valida que o app.js referencia os 4 passos e a flag firstRun
  const app = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
  if (!/ONB_STEPS = \['onb.s1', 'onb.s2', 'onb.s3', 'onb.s4'\]/.test(app)) throw new Error('passos do onboarding ausentes');
  if (!/if \(settings.firstRun\) showOnboarding\(\)/.test(app)) throw new Error('onboarding não é disparado no firstRun');
  if (!/setSettings\(\{ firstRun: false \}\)/.test(app)) throw new Error('onboarding não persiste firstRun=false');
  // as chaves dos passos existem nos 3 idiomas
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n.js'), 'utf8');
  for (const s of ['onb.s1.t', 'onb.s2.b', 'onb.s3.t', 'onb.s4.b', 'onb.title', 'onb.done']) {
    for (const lang of ['pt', 'en', 'es']) {
      const block = i18nSrc.split(lang + ': {')[1].split('\n  },')[0];
      if (!block.includes(`'${s}'`)) throw new Error(`chave ${s} ausente em ${lang}`);
    }
  }
  ok('onboarding: 4 passos, disparo no firstRun, persistência e textos nos 3 idiomas');
}

console.log(`\n${pass} verificações (Dropbox + i18n + onboarding) passaram ✔`);
process.exit(0);
