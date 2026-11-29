'use strict';

/* Página de opções: lê e grava as preferências em chrome.storage.sync. */

const B = (typeof chrome !== 'undefined' && chrome.runtime) ? chrome : browser;

const DEFAULTS = {
  port: 47921,
  token: '',
  takeover: false,
  takeoverMinMB: 1,
  takeoverExts: '',
  sniffMedia: true,
  notify: true
};

const $ = (id) => document.getElementById(id);
const BOOLS = ['takeover', 'sniffMedia', 'notify'];

function load() {
  B.storage.sync.get(DEFAULTS, (cfg) => {
    const v = { ...DEFAULTS, ...(cfg || {}) };
    for (const k of Object.keys(DEFAULTS)) {
      const el = $(k);
      if (!el) continue;
      if (BOOLS.includes(k)) el.checked = Boolean(v[k]);
      else el.value = v[k];
    }
  });
}

function save() {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k);
    if (!el) continue;
    if (BOOLS.includes(k)) out[k] = el.checked;
    else if (typeof DEFAULTS[k] === 'number') out[k] = Number(el.value) || DEFAULTS[k];
    else out[k] = String(el.value || '').trim();
  }
  if (out.port < 1 || out.port > 65535) out.port = DEFAULTS.port;
  B.storage.sync.set(out, () => {
    $('msg').textContent = 'Salvo.';
    setTimeout(() => { $('msg').textContent = ''; }, 2000);
    try { B.runtime.sendMessage({ cmd: 'set-cfg', cfg: out }); } catch (_) {}
  });
}

document.addEventListener('DOMContentLoaded', () => {
  load();
  $('save').addEventListener('click', save);
});
