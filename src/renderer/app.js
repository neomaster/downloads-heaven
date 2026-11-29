'use strict';

/* Downloads Heaven — interface Modern Blue (claro/noturno) */

let transfers = [];
let view = 'dashboard';
let search = '';
let selectedId = null;
let settings = null;
let peakSpeed = 1;
let batchFiles = [];
const sessionStartedAt = Date.now();
let sessionBytesDown = 0;
let sessionBytesUp = 0;
const _prevTransferred = new Map(); // id -> transferred (para acumular bytes da sessão)

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const listEl = $('#list');

/** Liga um id sem derrubar o resto do script se o nó sumir. Erro vira toast. */
function bind(id, type, fn) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener(type, (ev) => {
    try {
      const r = fn(ev);
      if (r && typeof r.then === 'function') r.catch((err) => toastError(null, err));
    } catch (err) {
      toastError(null, err);
    }
  });
}

// ------------------------------------------------------------ formatação

function fmtBytes(n) {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log2(n) / 10));
  return (n / 2 ** (10 * i)).toFixed(i ? 1 : 0) + ' ' + units[i];
}
const fmtSpeed = (n) => fmtBytes(n) + '/s';

function fmtEta(t) {
  if (!t.speed || !t.size || t.transferred >= t.size) return '';
  const s = Math.round((t.size - t.transferred) / t.speed);
  if (s > 86400) return '> 1 dia';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return (h ? h + 'h ' : '') + (m ? m + 'min' : (s % 60) + 's');
}

// ------------------------------------------------------------ erros e avisos

/**
 * Mensagem de um erro vindo do núcleo. Se ele trouxe um código estruturado
 * (`err.code`, ex.: 'disk.no_space'), usa a tradução do idioma atual; senão
 * cai na mensagem que veio pronta.
 */
function errText(err) {
  if (!err) return '';
  const code = err.code || (err.error && err.error.code);
  if (code && window.i18n) {
    const key = 'err.' + code;
    const t = window.i18n.t(key);
    if (t !== key) return t;
  }
  return err.message || (err.error && err.error.message) || String(err);
}

const T = (key, fallback) => {
  const v = window.i18n ? window.i18n.t(key) : key;
  return v === key ? fallback : v;
};

/**
 * Aviso não-bloqueante no canto da tela (substitui os alert()).
 * @param {string} title
 * @param {string} [body]
 * @param {{kind?:'error'|'warn'|'ok', list?:string[], timeout?:number}} [opts]
 */
function toast(title, body, opts = {}) {
  const box = $('#toasts');
  if (!box) return;
  const kind = opts.kind || 'error';
  const el = document.createElement('div');
  el.className = 'toast ' + kind;

  const close = document.createElement('button');
  close.className = 't-close';
  close.textContent = '×';
  close.title = T('toast.close', 'Fechar aviso');
  close.addEventListener('click', () => el.remove());

  const h = document.createElement('div');
  h.className = 't-title';
  h.textContent = title;

  el.append(close, h);
  if (body) {
    const b = document.createElement('div');
    b.className = 't-body';
    b.textContent = body;
    el.appendChild(b);
  }
  if (opts.list && opts.list.length) {
    const ul = document.createElement('ul');
    ul.className = 't-list';
    for (const line of opts.list.slice(0, 8)) {
      const li = document.createElement('li');
      li.textContent = line;
      ul.appendChild(li);
    }
    el.appendChild(ul);
  }
  box.appendChild(el);
  const ms = opts.timeout != null ? opts.timeout : (kind === 'ok' ? 3500 : 9000);
  if (ms > 0) setTimeout(() => el.remove(), ms);
  return el;
}

/** Aviso a partir de um erro (traduz pelo código). */
function toastError(title, err) {
  toast(title || T('err.title', 'Não foi possível concluir'), errText(err), { kind: 'error' });
}

/**
 * Resultado de um lote {added, failed}: diz quantos entraram e, quando algo
 * falhou, mostra o motivo item a item — antes isso sumia silenciosamente.
 */
function toastBatch(result, okTitle) {
  const added = (result && result.added) || [];
  const failed = (result && result.failed) || [];
  if (!failed.length) {
    toast(okTitle || T('ok.title', 'Pronto'), T('toast.added', '{n} na fila').replace('{n}', added.length), { kind: 'ok' });
    return;
  }
  toast(
    T('err.title', 'Não foi possível concluir'),
    T('toast.partial', '{ok} na fila · {bad} com problema')
      .replace('{ok}', added.length).replace('{bad}', failed.length),
    { kind: added.length ? 'warn' : 'error', list: failed.map(f => `${f.url || '?'} — ${errText(f.error)}`) }
  );
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function hostOf(t) {
  if (['magnet', 'torrent', 'seed'].includes(t.protocol)) return 'Rede BitTorrent / DHT';
  const src = t.url || (t.target && t.target.url) || (t.target && t.target.host) || t.filePath || '';
  try { return new URL(src).host; } catch (_) {
    const m = /^[a-z]+:\/\/([^/]+)/i.exec(src);
    return m ? m[1] : (src.split(/[\\/]/).slice(0, -1).join('/') || '—');
  }
}

function relTime(ts) {
  if (!ts) return '—';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'há ' + s + 's';
  if (s < 3600) return 'há ' + Math.floor(s / 60) + 'min';
  if (s < 86400) return 'há ' + Math.floor(s / 3600) + 'h';
  return 'há ' + Math.floor(s / 86400) + 'd';
}

function folderName(t) {
  const p = t.destPath ? t.destPath.replace(/[\\/][^\\/]*$/, '') : (t.destDir || '');
  return p.split(/[\\/]/).filter(Boolean).pop() || p || '—';
}

// Linha de informações detalhadas por transferência (origem, progresso, rede…)
function subMetaChips(t) {
  const c = [];
  c.push(['🌐', esc(hostOf(t))]);
  if (t.size) c.push(['⬇', `${fmtBytes(t.transferred)} de ${fmtBytes(t.size)}`]);
  if (['magnet', 'torrent', 'seed'].includes(t.protocol)) {
    if (t.seeds != null || t.peers != null) c.push(['🌱', `${t.seeds || 0} seeds · ${t.peers || 0} peers`]);
    if (t.uploaded) c.push(['⬆', `${fmtBytes(t.uploaded)} enviados`]);
    if (t.ratio != null) c.push(['⚖', 'ratio ' + Number(t.ratio).toFixed(2)]);
    if (t.numFiles) c.push(['🗂', t.numFiles + (t.numFiles === 1 ? ' arquivo' : ' arquivos')]);
    if (t.infoHash) c.push(['#', esc(String(t.infoHash).slice(0, 12)) + '…']);
  } else if (t.kind === 'download') {
    const conns = (t.segmentMap && t.segmentMap.length) || t.segments || 1;
    c.push(['🔗', conns + (conns === 1 ? ' conexão' : ' conexões')]);
  }
  if (t.kind === 'download') c.push(['📁', esc(folderName(t))]);
  c.push(['🕓', relTime(t.createdAt)]);
  if (t.status === 'completed' && t.completedAt) c.push(['✓', 'em ' + new Date(t.completedAt).toLocaleTimeString('pt-BR')]);
  return c;
}

// ------------------------------------------------------------ tipos e ícones

function fileType(t) {
  if (['magnet', 'torrent', 'seed'].includes(t.protocol)) return 'torrent';
  if (t.protocol === 'hls') return 'video';
  const name = (t.filename || t.url || t.filePath || '').toLowerCase();
  const ext = name.split('.').pop().split(/[?#]/)[0];
  if (ext === 'iso' || ext === 'img') return 'iso';
  if (['exe', 'msi', 'appx'].includes(ext)) return 'win';
  if (['mp4', 'mkv', 'avi', 'mov', 'webm', 'mp3', 'flac'].includes(ext)) return 'video';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'xz', 'bz2'].includes(ext)) return 'archive';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return 'img';
  return 'doc';
}

const TYPE_COLOR = {
  iso: '#0D6EFD', win: '#0078D4', video: '#DC3545', torrent: '#7C4DDB',
  archive: '#6C757D', img: '#20C997', doc: '#0D6EFD'
};

const TYPE_GLYPH = {
  iso: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.4"/></svg>',
  win: '<svg width="22" height="22" viewBox="0 0 24 24" fill="#fff"><path d="M3 5.5 11 4v7.5H3zM11 12.5V20l-8-1.5V12.5zM12.5 3.8 21 2.5v9H12.5zM21 12.5V21.5l-8.5-1.3V12.5z"/></svg>',
  video: '<svg width="22" height="22" viewBox="0 0 24 24" fill="#fff"><path d="M8 5v14l11-7z"/></svg>',
  torrent: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><circle cx="12" cy="5" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M12 7.5 6 16m6-8.5L18 16M7.2 18h9.6"/></svg>',
  archive: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4"/></svg>',
  img: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="m5 18 5-5 4 4 2-2 3 3"/></svg>',
  doc: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4M9 13h6M9 17h6"/></svg>'
};

const ICON_PAUSE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
const ICON_PLAY = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M7 5v14l11-7z"/></svg>';
const ICON_RETRY = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 4v4h4"/></svg>';
const ICON_X = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const ICON_FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const ICON_INFO = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
const ICON_UP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m0 0-6 6m6-6 6 6"/></svg>';
const ICON_DOWN = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14m0 0 6-6m-6 6-6-6"/></svg>';

const PRIO_LABEL = { 0: 'Baixa', 1: 'Normal', 2: 'Alta' };

const STATUS_PT = {
  queued: 'Na fila', active: null, paused: 'Pausado', seeding: 'Semeando',
  completed: 'Concluído', error: 'Erro', canceled: 'Cancelado',
  verifying: 'Verificando', scheduled: 'Agendado'
};

const PROTO_LABEL = {
  http: 'HTTP', https: 'HTTPS', ftp: 'FTP', ftps: 'FTPS', sftp: 'SFTP',
  magnet: 'Magnet', torrent: 'Torrent', metalink: 'Metalink',
  webdav: 'WebDAV', s3: 'S3', seed: 'Seed', gdrive: 'Google Drive',
  hls: 'HLS', mega: 'Mega', mediafire: 'MediaFire', onedrive: 'OneDrive', dropbox: 'Dropbox'
};

function chipClass(t) {
  if (t.status === 'active' || t.status === 'verifying') return t.kind === 'upload' ? 'active-up' : 'active-down';
  if (t.status === 'scheduled') return 'queued';
  return t.status;
}

function extMod(t) {
  if (t.status === 'active' || t.status === 'verifying' || t.status === 'seeding') return 'dh-ext--active';
  if (t.status === 'paused' || t.status === 'queued' || t.status === 'scheduled') return 'dh-ext--paused';
  if (t.status === 'error' || t.status === 'canceled') return 'dh-ext--failed';
  if (t.status === 'completed') return 'dh-ext--done';
  return '';
}

function chipLabel(t) {
  const tr = (window.i18n && window.i18n.t) ? window.i18n.t : (k => k);
  if (t.status === 'active') return t.kind === 'upload' ? tr('st.uploading') : tr('st.downloading');
  const key = 'st.' + t.status;
  const v = tr(key);
  return v !== key ? v : (STATUS_PT[t.status] || t.status);
}

// ------------------------------------------------------------ filtros

function matchesView(t) {
  switch (view) {
    case 'downloads': return t.kind === 'download';
    case 'uploads': return t.kind === 'upload';
    case 'torrents': return ['magnet', 'torrent', 'seed'].includes(t.protocol);
    case 'history': return ['completed', 'error', 'canceled'].includes(t.status);
    default: return true; // dashboard
  }
}

// ------------------------------------------------------------ render

function cardHtml(t) {
  const pct = t.size ? Math.min(100, (t.transferred / t.size) * 100) : (t.status === 'completed' ? 100 : 0);
  const type = fileType(t);
  const cls = chipClass(t);
  const animating = t.status === 'active' || t.status === 'seeding';

  let meta, metaCls = '';
  if (t.status === 'error') { meta = t.error ? 'Falhou: ' + t.error : 'Transferência falhou'; metaCls = 'error'; }
  else if (t.status === 'paused') { meta = `Pausado · ${fmtBytes(t.transferred)} de ${fmtBytes(t.size)}`; metaCls = 'paused'; }
  else if (t.status === 'completed') { meta = 'Concluído'; metaCls = 'completed'; }
  else if (t.status === 'queued') { meta = t.autoRetries ? `Re-tentando (${t.autoRetries})…` : 'Aguardando na fila'; }
  else if (t.status === 'scheduled') { meta = 'Agendado para ' + new Date(t.startAt).toLocaleString('pt-BR'); }
  else if (t.status === 'verifying') { meta = 'Verificando integridade…'; }
  else if (t.status === 'seeding') { meta = `Semeando · ${fmtSpeed(t.speed || 0)} · ${t.peers || 0} peers`; }
  else {
    const parts = [`${pct.toFixed(0)}%`, fmtSpeed(t.speed || 0)];
    const eta = fmtEta(t); if (eta) parts.push('resta ' + eta);
    if (t.peers) parts.push(t.peers + ' peers');
    meta = parts.join(' · ');
  }

  let toggleIcon = ICON_PAUSE;
  if (t.status === 'error' || t.status === 'canceled') toggleIcon = ICON_RETRY;
  else if (t.status === 'paused') toggleIcon = ICON_PLAY;

  const showToggle = t.status !== 'completed';
  const showFolder = t.kind === 'download' && (t.destPath || t.destDir);

  return `
  <div class="card dh-card ${t.id === selectedId ? 'selected' : ''}" data-id="${t.id}">
    <div class="card-row">
      <div class="type-icon dh-ext ${extMod(t)}" title="${esc(type)}">${TYPE_GLYPH[type]}</div>
      <div class="card-body">
        <div class="name-row">
          <span class="card-name" title="${esc(t.filename || t.url || t.filePath)}">${esc(t.filename || t.url || t.filePath || '…')}</span>
          <span class="chip dh-chip ${cls}">${chipLabel(t)}</span>
          <span class="chip dh-chip queued">${PROTO_LABEL[t.protocol] || t.protocol}</span>
          ${t.status !== 'completed' && (t.priority || 1) !== 1 ? `<span class="chip dh-chip prio-${t.priority}" data-act="priority" title="Clique para mudar a prioridade">${(t.priority === 2 ? '▲ ' : '▼ ') + PRIO_LABEL[t.priority]}</span>` : ''}
        </div>
        <div class="track dh-progress">
          <div class="fill dh-progress__fill ${cls}" style="width:${pct.toFixed(1)}%"></div>
          ${animating ? '<div class="sheen"></div>' : ''}
        </div>
        <div class="meta-row">
          <span class="meta ${metaCls}">${esc(meta)}</span>
          <span class="size">${t.size ? fmtBytes(t.size) : '—'}</span>
        </div>
        <div class="info-row">
          ${subMetaChips(t).map(x => `<span class="info-chip"><b>${x[0]}</b>${x[1]}</span>`).join('')}
        </div>
      </div>
      <div class="card-btns">
        ${['queued', 'paused', 'scheduled'].includes(t.status) ? `<button class="cb" data-act="moveup" title="Subir na fila">${ICON_UP}</button><button class="cb" data-act="movedown" title="Descer na fila">${ICON_DOWN}</button>` : ''}
        ${showToggle ? `<button class="cb" data-act="toggle" title="Pausar / retomar">${toggleIcon}</button>` : ''}
        <button class="cb" data-act="details" title="Detalhes">${ICON_INFO}</button>
        ${showFolder ? `<button class="cb" data-act="folder" title="Abrir pasta">${ICON_FOLDER}</button>` : ''}
        <button class="cb rm" data-act="remove" title="Remover">${ICON_X}</button>
      </div>
    </div>
    ${t.magnet && t.protocol === 'seed' ? `<div class="magnet-box">${esc(t.magnet)}</div>` : ''}
  </div>`;
}

const VIEW_TITLES = {
  dashboard: 'Transferências recentes', downloads: 'Downloads', uploads: 'Uploads',
  torrents: 'Torrents', history: 'Histórico'
};

function render() {
  const q = search.trim().toLowerCase();
  const visible = transfers
    .filter(matchesView)
    .filter(t => !q || (t.filename || t.url || t.filePath || '').toLowerCase().includes(q))
    .sort((a, b) => b.createdAt - a.createdAt);

  if (listEl) listEl.innerHTML = visible.map(cardHtml).join('');
  const empty = $('#empty');
  if (empty) empty.classList.toggle('show', visible.length === 0);
  $('#list-title').textContent = VIEW_TITLES[view] || 'Transferências';
  $('#list-count').textContent = visible.length + (visible.length === 1 ? ' item' : ' itens');
  const hasFinished = transfers.some(t => ['completed', 'error', 'canceled'].includes(t.status));
  const hasPaused = transfers.some(t => t.status === 'paused');
  $('#btn-clear').style.display = hasFinished ? '' : 'none';
  if ($('#btn-clear-paused')) $('#btn-clear-paused').style.display = hasPaused ? '' : 'none';

  // contadores da sidebar
  const downActive = transfers.filter(t => t.kind === 'download' && ['active', 'queued'].includes(t.status)).length;
  const upActive = transfers.filter(t => t.kind === 'upload' && ['active', 'queued', 'seeding'].includes(t.status)).length;
  const torrents = transfers.filter(t => ['magnet', 'torrent', 'seed'].includes(t.protocol)).length;
  const done = transfers.filter(t => ['completed', 'error', 'canceled'].includes(t.status)).length;
  setBadge('downloads', downActive); setBadge('uploads', upActive);
  setBadge('torrents', torrents); setBadge('history', done);

  // velocidades + bytes da sessão
  let downSpeed = 0, upSpeed = 0, active = 0;
  for (const t of transfers) {
    const prev = _prevTransferred.get(t.id) || 0;
    const cur = Number(t.transferred) || 0;
    if (cur > prev) {
      const delta = cur - prev;
      if (t.kind === 'upload') sessionBytesUp += delta;
      else sessionBytesDown += delta;
    }
    _prevTransferred.set(t.id, cur);
    if (t.status === 'active' || t.status === 'seeding') {
      active++;
      if (t.kind === 'download') downSpeed += t.speed || 0; else upSpeed += t.speed || 0;
    }
  }
  const total = downSpeed + upSpeed;
  peakSpeed = Math.max(peakSpeed, total);
  $('#st-active').textContent = active;
  $('#st-down').textContent = transfers.filter(t => t.kind === 'download' && t.status === 'active').length;
  $('#st-up').textContent = transfers.filter(t => t.kind === 'upload' && ['active', 'seeding'].includes(t.status)).length;
  $('#st-speed').textContent = fmtSpeed(total);
  $('#sb-speed').textContent = fmtSpeed(total);
  $('#sb-fill').style.width = Math.min(100, (total / peakSpeed) * 100).toFixed(0) + '%';

  // painel
  const isDash = view === 'dashboard';
  $('#stats').style.display = isDash ? 'grid' : 'none';
  if (isDash) {
    const queued = transfers.filter(t => ['paused', 'queued'].includes(t.status)).length;
    const completed = transfers.filter(t => t.status === 'completed').length;
    const mins = Math.max(1, Math.round((Date.now() - sessionStartedAt) / 60000));
    const sessLabel = mins < 60 ? mins + ' min' : (Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min');
    $('#stats').innerHTML = [
      { label: 'Transferências ativas', value: active, sub: `${downActive} down · ${upActive} up`, color: 'var(--primary)' },
      { label: 'Velocidade total', value: fmtSpeed(total), sub: 'Pico ' + fmtSpeed(peakSpeed), color: 'var(--download)' },
      { label: 'Concluídas', value: completed, sub: 'Nesta sessão', color: 'var(--success)' },
      { label: 'Na fila / pausadas', value: queued, sub: 'Aguardando', color: 'var(--warning)' },
      { label: 'Baixado na sessão', value: fmtBytes(sessionBytesDown), sub: 'Há ' + sessLabel, color: 'var(--download)' },
      { label: 'Enviado na sessão', value: fmtBytes(sessionBytesUp), sub: 'Há ' + sessLabel, color: 'var(--upload, #0d6efd)' }
    ].map(s => `
      <div class="stat-card">
        <div class="stat-label">${s.label}</div>
        <div class="stat-value" style="color:${s.color}">${s.value}</div>
        <div class="stat-sub">${s.sub}</div>
      </div>`).join('');
  }
}

function setBadge(key, n) {
  const el = document.querySelector(`[data-count="${key}"]`);
  if (el) el.textContent = n > 0 ? String(n) : '';
}

// ------------------------------------------------------------ interação: lista

if (listEl) listEl.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  const btn = e.target.closest('[data-act]');
  if (!btn) { selectedId = id; render(); return; }
  const t = transfers.find(x => x.id === id);
  const act = btn.dataset.act;
  if (act === 'toggle') {
    if (!t) return;
    if (['active', 'queued', 'seeding', 'verifying', 'scheduled'].includes(t.status)) window.dh.pause(id);
    else if (t.status === 'error' || t.status === 'canceled') window.dh.retry(id);
    else window.dh.resume(id);
  } else if (act === 'folder') window.dh.openFolder(id);
  else if (act === 'details') openDetails(id);
  else if (act === 'moveup') window.dh.move(id, 'up');
  else if (act === 'movedown') window.dh.move(id, 'down');
  else if (act === 'priority') { const cur = (t && t.priority) || 1; window.dh.setPriority(id, (cur + 1) % 3); }
  else if (act === 'remove') { if (selectedId === id) selectedId = null; window.dh.remove(id); }
});

// ------------------------------------------------------------ painel de detalhes

let detailsId = null;
const dlgDetails = $('#dlg-details');

function openDetails(id) {
  detailsId = id;
  renderDetails();
  dlgDetails.showModal();
}

function renderDetails() {
  const t = transfers.find(x => x.id === detailsId);
  if (!t) { dlgDetails.close(); return; }
  const pct = t.size ? Math.min(100, (t.transferred / t.size) * 100) : 0;
  const rows = [
    ['Arquivo', esc(t.filename || '—')],
    ['Protocolo', PROTO_LABEL[t.protocol] || t.protocol],
    ['Estado', chipLabel(t)],
    ['Origem/destino', esc(t.url || t.filePath || (t.target && t.target.url) || '—')],
    ['Progresso', `${pct.toFixed(1)}% · ${fmtBytes(t.transferred)} / ${t.size ? fmtBytes(t.size) : '?'}`],
    ['Velocidade', fmtSpeed(t.speed || 0)],
    ['Salvo em', esc(t.destPath || t.destDir || '—')]
  ];
  rows.push(['Origem', esc(hostOf(t))]);
  if (t.kind === 'download' && !['magnet', 'torrent', 'seed'].includes(t.protocol)) {
    rows.push(['Conexões', String((t.segmentMap && t.segmentMap.length) || t.segments || 1)]);
  }
  if (t.seeds != null || t.peers) rows.push(['Rede P2P', `${t.seeds || 0} seeds · ${t.peers || 0} peers`]);
  if (t.uploaded) rows.push(['Enviado (P2P)', fmtBytes(t.uploaded)]);
  if (t.ratio != null) rows.push(['Ratio', Number(t.ratio).toFixed(3)]);
  if (t.numFiles) rows.push(['Arquivos no torrent', String(t.numFiles)]);
  if (t.infoHash) rows.push(['Info hash', esc(t.infoHash)]);
  if (t.mirrors && t.mirrors.length > 1) rows.push(['Espelhos', t.mirrors.length + ' fontes']);
  rows.push(['Adicionado', new Date(t.createdAt).toLocaleString('pt-BR') + ' (' + relTime(t.createdAt) + ')']);
  if (t.completedAt) rows.push(['Concluído em', new Date(t.completedAt).toLocaleString('pt-BR')]);
  if (t.checksum && t.checksum.value) rows.push(['Checksum', `${t.checksum.algo}: ${esc(t.checksum.value.slice(0, 24))}…`]);
  if (t.autoRetries) rows.push(['Re-tentativas', String(t.autoRetries)]);

  let html = `<dl class="det-grid">${rows.map(r => `<dt>${r[0]}</dt><dd>${r[1]}</dd>`).join('')}</dl>`;

  if (Array.isArray(t.segmentMap) && t.segmentMap.length) {
    html += `<div><div class="hint" style="margin-top:6px">Mapa de segmentos (${t.segmentMap.length} conexões)</div>
      <div class="seg-map">${t.segmentMap.map(f => `<div class="seg-cell"><i style="height:${Math.round(f * 100)}%"></i></div>`).join('')}</div></div>`;
  }
  if (Array.isArray(t.speedHistory) && t.speedHistory.length > 1) {
    const max = Math.max(...t.speedHistory, 1);
    html += `<div><div class="hint" style="margin-top:6px">Velocidade (últimos ${t.speedHistory.length} pontos)</div>
      <div class="spark">${t.speedHistory.map(v => `<i style="height:${Math.max(4, Math.round(v / max * 100))}%"></i>`).join('')}</div></div>`;
  }
  if (t.magnet) html += `<div><div class="hint" style="margin-top:6px">Magnet link</div><div class="det-magnet">${esc(t.magnet)}</div></div>`;

  // seletor de prioridade (não concluídas)
  if (t.status !== 'completed') {
    const p = t.priority || 1;
    html += `<div><div class="hint" style="margin-top:6px">Prioridade na fila</div>
      <div class="prio-row">
        ${[[2, 'Alta'], [1, 'Normal'], [0, 'Baixa']].map(([v, lbl]) =>
          `<button type="button" class="prio-btn ${p === v ? 'on' : ''}" data-prio="${v}">${lbl}</button>`).join('')}
      </div></div>`;
    html += `<div><div class="hint" style="margin-top:6px">Limite de velocidade desta transferência</div>
      <div class="prio-row">
        <input id="det-speed" type="number" min="0" value="${Math.round((t.speedLimit || 0) / 1024)}" style="flex:1; padding:9px 12px; border:1px solid var(--border); border-radius:8px; background:var(--bg); color:var(--text)">
        <span class="lbl" style="align-self:center">KB/s (0 = sem limite próprio)</span>
      </div></div>`;
  }

  // seleção de arquivos (torrents multi-arquivo)
  if (Array.isArray(t.files) && t.files.length > 1) {
    const totalSel = t.files.filter(f => f.selected).length;
    html += `<div><div class="hint" style="margin-top:6px">Arquivos do torrent (${totalSel}/${t.files.length} selecionados) — desmarque o que não quer baixar</div>
      <div class="file-pick">${t.files.map(f => `
        <label class="file-item">
          <input type="checkbox" data-fidx="${f.index}" ${f.selected ? 'checked' : ''}>
          <span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="file-size">${fmtBytes(f.length)}</span>
        </label>`).join('')}</div></div>`;
  }

  $('#details-body').innerHTML = html;

  // ligações dos controles do painel
  $('#details-body').querySelectorAll('[data-prio]').forEach(b =>
    b.addEventListener('click', () => window.dh.setPriority(detailsId, Number(b.dataset.prio))));
  const spd = $('#details-body').querySelector('#det-speed');
  if (spd) spd.addEventListener('change', () => window.dh.setSpeedLimit(detailsId, (Number(spd.value) || 0) * 1024));
  const checks = $('#details-body').querySelectorAll('[data-fidx]');
  checks.forEach(c => c.addEventListener('change', () => {
    const indices = Array.from(checks).filter(x => x.checked).map(x => Number(x.dataset.fidx));
    window.dh.setFiles(detailsId, indices);
  }));
}

if ($('#btn-pause-all')) {
  $('#btn-pause-all').addEventListener('click', () => {
    transfers.filter((t) => ['active', 'queued', 'seeding', 'verifying'].includes(t.status))
      .forEach((t) => window.dh.pause(t.id));
    toast('Tudo pausado', '', { kind: 'ok', timeout: 2000 });
  });
}
if ($('#btn-resume-all')) {
  $('#btn-resume-all').addEventListener('click', () => {
    transfers.filter((t) => t.status === 'paused')
      .forEach((t) => window.dh.resume(t.id));
    toast('Retomando pausadas', '', { kind: 'ok', timeout: 2000 });
  });
}
if ($('#btn-copy-url')) {
  $('#btn-copy-url').addEventListener('click', async () => {
    const t = transfers.find((x) => x.id === selectedId);
    const url = t && (t.url || t.filePath || '');
    if (!url) { toast('Selecione um item com URL', '', { kind: 'warn' }); return; }
    try {
      await navigator.clipboard.writeText(url);
      toast('URL copiada', url.slice(0, 80), { kind: 'ok', timeout: 2500 });
    } catch (_) {
      toast('Não foi possível copiar', '', { kind: 'error' });
    }
  });
}

bind('btn-pause-sel', 'click', () => {
  const t = transfers.find(x => x.id === selectedId);
  if (!t) return;
  if (['active', 'queued', 'seeding'].includes(t.status)) window.dh.pause(t.id);
  else if (t.status === 'error' || t.status === 'canceled') window.dh.retry(t.id);
  else if (['paused'].includes(t.status)) window.dh.resume(t.id);
});

bind('btn-del-sel', 'click', () => {
  if (selectedId) { window.dh.remove(selectedId); selectedId = null; }
});

let turboOn = false;
bind('btn-turbo', 'click', async () => {
  turboOn = await window.dh.setTurbo(!turboOn);
  const b = $('#btn-turbo');
  if (b) b.classList.toggle('on', turboOn);
});

let dndOn = false;
bind('btn-dnd', 'click', async () => {
  dndOn = await window.dh.setDnd(!dndOn);
  const b = $('#btn-dnd');
  if (b) b.classList.toggle('on', dndOn);
  refresh();
});

// ---- Sobre ----
const dlgAbout = $('#dlg-about');
bind('btn-about', 'click', async () => {
  const info = await window.dh.about();
  if ($('#about-version')) $('#about-version').textContent = 'Versão ' + info.version;
  if ($('#about-env')) $('#about-env').textContent = `Electron ${info.electron} · Node ${info.node} · ${info.platform}`;
  if ($('#about-update')) $('#about-update').textContent = '';
  if (dlgAbout) dlgAbout.showModal();
});
bind('about-check', 'click', async () => {
  $('#about-update').textContent = 'Verificando…';
  const r = await window.dh.checkUpdate();
  if (r.error) $('#about-update').innerHTML = `<span style="color:var(--text-secondary)">Não foi possível verificar (${esc(r.error)}).</span>`;
  else if (r.updateAvailable) $('#about-update').innerHTML = `<span style="color:var(--chip-complete-text)">Nova versão ${esc(r.latest)} disponível!</span>`;
  else $('#about-update').innerHTML = `<span style="color:var(--text-secondary)">Você está na versão mais recente (${esc(r.current)}).</span>`;
});

bind('search', 'input', (e) => { search = e.target.value; render(); });
bind('btn-clear', 'click', async () => { await window.dh.clearCompleted(); selectedId = null; refresh(); });
if ($('#btn-clear-paused')) {
  $('#btn-clear-paused').addEventListener('click', async () => {
    await window.dh.clearPaused();
    selectedId = null;
    refresh();
    toast('Pausadas removidas', '', { kind: 'ok', timeout: 2000 });
  });
}

// ------------------------------------------------------------ navegação e janela

$$('#nav .nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.dataset.view === 'settings') { openSettings(); return; }
    $$('#nav .nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    view = btn.dataset.view;
    render();
  });
});

// Controles de janela. Se a ponte não expuser o comando (versões antigas ou
// preload que não carregou), ainda assim tentamos fechar pelo navegador — um
// botão de fechar nunca pode ficar sem gatilho.
function comandoJanela(nome, alternativa) {
  return async () => {
    try {
      const fn = window.dh && window.dh[nome];
      if (typeof fn === 'function') { await fn(); return; }
      throw new Error('ponte sem ' + nome);
    } catch (err) {
      console.error('[janela] falha em ' + nome + ':', err && err.message);
      if (alternativa) alternativa();
    }
  };
}

function modalAberto() {
  const open = Array.from(document.querySelectorAll('dialog.modal[open]'));
  return open.length ? open[open.length - 1] : null;
}

/** X da barra: sempre oculta a janela (bandeja). Shift+X encerra. Diálogos têm o próprio X. */
async function pedirFechar(ev) {
  if (ev && ev.shiftKey && window.dh && typeof window.dh.winQuit === 'function') {
    try { await window.dh.winQuit(); return; } catch (_) { /* cai no fluxo normal */ }
  }
  await comandoJanela('winClose', () => {
    try { window.close(); } catch (_) { /* */ }
  })();
}

// Um mapa só — bind direto (harness) + capture em onUiClick (Chromium real).
const WINDOW_CLICK = {
  'btn-min': () => comandoJanela('winMinimize')(),
  'btn-max': () => comandoJanela('winMaximize')(),
  'btn-close': (e) => pedirFechar(e)
};
for (const id of Object.keys(WINDOW_CLICK)) {
  bind(id, 'click', (e) => {
    if (e && e.preventDefault) e.preventDefault();
    void WINDOW_CLICK[id](e);
  });
}
const _btnClose = $('#btn-close');
if (_btnClose) _btnClose.title = 'Ocultar (continua na bandeja). Shift+clique encerra.';
bind('btn-settings', 'click', () => openSettings());

// ------------------------------------------------------------ tema claro / noturno

function applyTheme(theme) {
  if (document.documentElement && document.documentElement.dataset) {
    document.documentElement.dataset.theme = theme;
  }
  if (document.body && document.body.dataset) document.body.dataset.theme = theme;
  const sun = $('#ic-sun');
  const moon = $('#ic-moon');
  if (sun) sun.style.display = theme === 'dark' ? '' : 'none';
  if (moon) moon.style.display = theme === 'dark' ? 'none' : '';
}

bind('btn-theme', 'click', async () => {
  const next = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  settings = await window.dh.setSettings({ theme: next });
});

// ------------------------------------------------------------ modais utilitários

// Fechamento robusto de qualquer modal: X (data-close), Cancelar (value=cancel)
// e clique no fundo (backdrop). Delegado no documento p/ nunca depender de
// submit de form ou de listeners perdidos. Usa capture para pegar o clique
// mesmo quando o alvo é um <path> SVG dentro do botão.
function fecharModalEl(d) {
  if (!d) return;
  try {
    if (typeof d.close === 'function') d.close('cancel');
    else if (d.open) d.open = false;
  } catch (_) {
    try { d.removeAttribute('open'); } catch (__) { /* */ }
  }
}


// ---- Novo Download / Upload / Torrents ----

const dlgDownload = $('#dlg-download');
const dlgUpload = $('#dlg-upload');
const TORRENT_FILE_RE = /\.(torrent|metalink|meta4)$/i;
const LINK_LIST_RE = /\.(txt|lst|csv)$/i;
const DROP_URL_RE = /^(https?:\/\/|magnet:|ftp:)/im;

const val = (id) => { const el = $('#' + id); return el ? el.value : ''; };
const setVal = (id, v) => { const el = $('#' + id); if (el) el.value = v; };
const filesLabel = (paths) => !paths.length ? '' : (paths.length === 1 ? paths[0] : `${paths.length} arquivos selecionados`);

function asPrefillText(prefill) {
  if (typeof prefill === 'string') return prefill;
  if (prefill == null) return '';
  if (typeof prefill === 'object' && (prefill instanceof Event || typeof prefill.preventDefault === 'function')) return '';
  return String(prefill);
}

function appendDlUrls(text) {
  const block = parseDownloadText(text).join('\n');
  if (!block) return;
  const cur = val('dl-url').trim();
  setVal('dl-url', cur ? cur + '\n' + block : block);
  updateDlHint();
}

const DL_URL_RE = /^(?:https?:\/\/|ftps?:\/\/|sftp:\/\/|magnet:\?|file:\/\/)/i;
const DL_LOCAL_RE = /^(?:[a-zA-Z]:\\|\\\\)/;

function stripUrlJunk(s) {
  return String(s || '').replace(/^[<"'\s]+/, '').replace(/[>"'\s.,);]+$/, '');
}

function isDownloadToken(s) {
  return DL_URL_RE.test(s) || DL_LOCAL_RE.test(s) || /\.(torrent|metalink|meta4)$/i.test(s);
}

/** Uma linha vira um item, ou vários se o texto colado misturar frases e URLs. Espelhos (URLs separados por espaço) continuam na mesma linha. */
function parseDownloadText(text) {
  const out = [];
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let s = raw.trim();
    if (!s || s.startsWith('#')) continue;
    s = stripUrlJunk(s);
    if (!s) continue;
    if (/[;,]/.test(s) && /https?:|magnet:/i.test(s)) {
      const bits = s.split(/\s*[;,]\s*/).map(stripUrlJunk).filter(Boolean);
      if (bits.length > 1 && bits.every(isDownloadToken)) {
        out.push(...bits);
        continue;
      }
    }
    if (!isDownloadToken(s)) {
      const found = s.match(/https?:\/\/\S+|ftps?:\/\/\S+|sftp:\/\/\S+|magnet:\?\S+/gi);
      if (found && found.length) {
        out.push(...found.map(stripUrlJunk).filter(Boolean));
        continue;
      }
    }
    if (DL_LOCAL_RE.test(s) || /^file:\/\//i.test(s)) {
      out.push(s);
      continue;
    }
    const toks = s.split(/\s+/).filter(Boolean);
    if (toks.length > 1 && toks.every(isDownloadToken)) out.push(toks.join(' '));
    else out.push(s);
  }
  return out;
}

function updateDlHint() {
  const el = $('#dl-url-hint');
  if (!el) return;
  const lines = parseDownloadText(val('dl-url'));
  if (!lines.length) {
    el.textContent = 'Um link = um download. Várias linhas = lote. Espaços na mesma linha = espelhos. Ctrl+Enter inicia.';
    return;
  }
  let http = 0, magnet = 0, torrent = 0, other = 0;
  for (const line of lines) {
    const u = DL_LOCAL_RE.test(line) ? line : line.split(/\s+/)[0];
    if (/^magnet:/i.test(u)) magnet++;
    else if (DL_LOCAL_RE.test(u) || /\.(torrent|metalink|meta4)$/i.test(u)) torrent++;
    else if (DL_URL_RE.test(u)) http++;
    else other++;
  }
  const bits = [lines.length + (lines.length === 1 ? ' item' : ' itens')];
  if (http) bits.push(http + ' link');
  if (magnet) bits.push(magnet + ' magnet');
  if (torrent) bits.push(torrent + ' torrent');
  if (other) bits.push(other + ' a revisar');
  el.textContent = bits.join(' · ');
}

function syncAuthFields() {
  const t = val('dl-authtype');
  const show = (id, on) => { const el = $('#' + id); if (el) el.style.display = on ? '' : 'none'; };
  show('dl-auth-user-wrap', t === 'basic');
  show('dl-auth-pass-wrap', t === 'basic');
  show('dl-auth-token-wrap', t === 'bearer');
}

function showModal(dlg, failTitle) {
  if (dlg && typeof dlg.showModal === 'function') { dlg.showModal(); return true; }
  toast(failTitle, '', { kind: 'error' });
  return false;
}

function goTorrentsView() {
  const nav = document.querySelector('#nav .nav-item[data-view="torrents"]');
  if (nav) nav.click();
}

function pathFromDroppedFile(file) {
  if (!file) return '';
  try {
    if (window.dh && typeof window.dh.getPathForFile === 'function') {
      const p = window.dh.getPathForFile(file);
      if (p) return p;
    }
  } catch (_) { /* sandbox / File sem path */ }
  return file.path || '';
}

function isTorrentPath(nameOrPath) {
  return TORRENT_FILE_RE.test(nameOrPath || '');
}

async function openDownloadModal(prefill) {
  try {
    if (!window.dh || typeof window.dh.getSettings !== 'function') {
      toast('Ponte indisponível', 'Reinicie o app e tente de novo.', { kind: 'error' });
      return;
    }
    settings = await window.dh.getSettings();
    setVal('dl-dir', settings.downloadDir);
    setVal('dl-segments', settings.segments);
    setVal('dl-url', parseDownloadText(asPrefillText(prefill)).join('\n'));
    ['dl-algo', 'dl-hash', 'dl-schedule', 'dl-referer', 'dl-ua', 'dl-cookie',
      'dl-headers', 'dl-authtype', 'dl-auth-user', 'dl-auth-pass', 'dl-auth-token', 'dl-filename']
      .forEach((id) => setVal(id, ''));
    if ($('#dl-rd')) {
      $('#dl-rd').checked = Boolean(settings.realDebridEnabled && settings.realDebridToken);
      const wrap = $('#dl-rd-wrap');
      if (wrap) wrap.style.opacity = settings.realDebridToken ? '1' : '0.55';
    }
    syncAuthFields();
    updateDlHint();
    if (!showModal(dlgDownload, 'Modal de download ausente')) return;
    const box = $('#dl-url');
    if (box) box.focus();
  } catch (err) {
    toastError('Não abriu Novo Download', err);
  }
}

async function openUploadModal(prefillFiles) {
  try {
    batchFiles = Array.isArray(prefillFiles) ? prefillFiles.slice() : [];
    setVal('up-files-label', filesLabel(batchFiles));
    updateGdriveBadge('#gd-upload-status');
    updateOnedriveBadge('#od-upload-status');
    updateDropboxBadge('#db-upload-status');
    showModal(dlgUpload, 'Modal de upload ausente');
  } catch (err) {
    toastError('Não abriu Novo Upload', err);
  }
}

async function pickTorrentFiles() {
  try {
    if (!window.dh || typeof window.dh.pickTorrents !== 'function') {
      toast('Seletor indisponível', 'Reinicie o app.', { kind: 'error' });
      return;
    }
    const files = await window.dh.pickTorrents();
    if (!files || !files.length) return;
    appendDlUrls(files.join('\n'));
    toast('Torrent(s) adicionados à lista', files.length + ' arquivo(s)', { kind: 'ok', timeout: 2200 });
  } catch (err) {
    toastError('Falha ao abrir .torrent', err);
  }
}

async function pickUploadFiles() {
  try {
    if (!window.dh || typeof window.dh.pickFiles !== 'function') {
      toast('Seletor indisponível', 'Reinicie o app.', { kind: 'error' });
      return;
    }
    const files = await window.dh.pickFiles();
    if (!files || !files.length) return;
    batchFiles = files;
    setVal('up-files-label', filesLabel(files));
  } catch (err) {
    toastError('Seleção de arquivos falhou', err);
  }
}

async function enqueueTorrentPaths(paths) {
  const items = (paths || []).filter(Boolean).map((url) => ({ url }));
  if (!items.length) return;
  try {
    toastBatch(await window.dh.addMany(items));
    goTorrentsView();
    await refresh();
  } catch (err) {
    toastError('Falha ao enfileirar torrent', err);
  }
}

function collectDownloadBatch() {
  const lines = parseDownloadText(val('dl-url'));
  const algo = val('dl-algo');
  const hash = val('dl-hash').trim();
  const checksum = (algo && hash) ? { algo, value: hash } : null;
  const schedVal = val('dl-schedule');
  const startAt = schedVal ? new Date(schedVal).getTime() : null;
  const destDir = val('dl-dir').trim();
  const segments = Math.min(32, Math.max(1, Number(val('dl-segments')) || 8));
  const referer = val('dl-referer').trim() || null;
  const userAgent = val('dl-ua').trim() || null;
  const cookie = val('dl-cookie').trim() || null;
  const headers = val('dl-headers').trim() || null;
  const filename = lines.length === 1 ? (val('dl-filename').trim() || null) : null;
  const at = val('dl-authtype');
  let auth = null;
  if (at === 'basic') auth = { type: 'basic', user: val('dl-auth-user'), pass: val('dl-auth-pass') };
  else if (at === 'bearer') auth = { type: 'bearer', token: val('dl-auth-token') };
  const useRd = $('#dl-rd') ? $('#dl-rd').checked : false;
  return lines.map((line) => {
    const local = DL_LOCAL_RE.test(line) || /^file:\/\//i.test(line);
    const parts = local ? [line] : line.split(/\s+/).filter(Boolean);
    return {
      url: parts[0], mirrors: parts.length > 1 ? parts : null,
      destDir, segments, checksum, startAt, referer, userAgent, cookie, headers, auth, filename,
      realDebrid: useRd ? true : false
    };
  });
}

async function submitUploadBatch() {
  if (!batchFiles.length) {
    toast(T('err.title', 'Não foi possível concluir'), T('err.input.no_files', 'Selecione ao menos um arquivo'));
    return;
  }
  const proto = val('up-proto');
  const base = {};
  $$(`.proto-fields[data-proto="${proto}"] [data-f]`).forEach((el) => {
    if (el.value) base[el.dataset.f] = el.value;
  });
  const added = [];
  const failed = [];
  for (const filePath of batchFiles) {
    const name = filePath.split(/[\\/]/).pop();
    const target = { ...base };
    if (target.remoteDir) {
      target.remotePath = target.remoteDir.replace(/\/+$/, '') + '/' + name;
      delete target.remoteDir;
    }
    if (proto === 's3') {
      target.key = (target.keyPrefix || '') + name;
      delete target.keyPrefix;
    }
    try {
      added.push(await window.dh.addUpload({ filePath, protocol: proto, target }));
    } catch (err) {
      failed.push({ url: name, error: { code: err.code, message: err.message } });
    }
  }
  toastBatch({ added, failed });
  batchFiles = [];
  refresh();
}

/** Classifica arquivos soltos: torrent → download, lista → modal, resto → upload. */
async function handleDroppedFiles(rawFiles) {
  const dropped = rawFiles.map((f) => ({
    file: f,
    name: f.name || '',
    path: pathFromDroppedFile(f)
  }));
  const torrents = dropped.filter((d) => isTorrentPath(d.name) || isTorrentPath(d.path));
  const lists = dropped.filter((d) => LINK_LIST_RE.test(d.name));
  const others = dropped.filter((d) =>
    !isTorrentPath(d.name) && !isTorrentPath(d.path) && !LINK_LIST_RE.test(d.name)
  );

  if (torrents.length) {
    const paths = torrents.map((d) => d.path).filter(Boolean);
    if (!paths.length) {
      toast('Caminho do .torrent inacessível', 'Use "Abrir .torrent…" no Novo Download.', { kind: 'warn' });
    } else {
      await enqueueTorrentPaths(paths);
    }
  }
  if (lists.length) {
    try { await openDownloadModal((await lists[0].file.text()).trim()); }
    catch (err) { toastError('Lista de links ilegível', err); }
  }
  if (others.length) {
    const paths = others.map((d) => d.path).filter(Boolean);
    if (!paths.length) {
      toast('Arquivo sem caminho', 'Não foi possível ler o caminho do arquivo solto.', { kind: 'error' });
      return;
    }
    await openUploadModal(paths);
  }
}

// Um único wiring em capture — SVG interno não engole o clique.
const TRANSFER_CLICK = {
  'btn-download': () => openDownloadModal(),
  'btn-upload': () => openUploadModal(),
  'up-pick-files': () => pickUploadFiles(),
  'dl-pick-torrent': () => pickTorrentFiles(),
  'dl-pick-dir': async () => {
    try {
      const dir = await window.dh.pickFolder();
      if (dir) setVal('dl-dir', dir);
    } catch (err) { toastError('Pasta não selecionada', err); }
  },
  'dl-import': async () => {
    try {
      const text = await window.dh.importList();
      if (text) appendDlUrls(text);
    } catch (err) { toastError('Importação falhou', err); }
  }
};

bind('dl-authtype', 'change', syncAuthFields);
bind('dl-url', 'input', updateDlHint);
bind('dl-url', 'keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    const ok = dlgDownload && dlgDownload.querySelector('button[value="ok"]');
    if (ok) ok.click();
  }
});
bind('dl-form', 'submit', (e) => {
  if (!e.submitter || e.submitter.value !== 'ok') return;
  if (!collectDownloadBatch().length) {
    e.preventDefault();
    toast('Nada para baixar', 'Cole ao menos um link, magnet ou arquivo .torrent.', { kind: 'warn' });
  }
});

if ($('#up-proto')) {
  $('#up-proto').addEventListener('change', () => {
    const proto = val('up-proto');
    $$('.proto-fields').forEach((el) => el.classList.toggle('hidden', el.dataset.proto !== proto));
    if (proto === 'onedrive') updateOnedriveBadge('#od-upload-status');
    if (proto === 'dropbox') updateDropboxBadge('#db-upload-status');
  });
}

if (dlgDownload) {
  dlgDownload.addEventListener('close', async () => {
    if (dlgDownload.returnValue !== 'ok') return;
    try { toastBatch(await window.dh.addMany(collectDownloadBatch())); }
    catch (err) { toastError(null, err); }
    refresh();
  });
}

if (dlgUpload) {
  dlgUpload.addEventListener('close', async () => {
    if (dlgUpload.returnValue !== 'ok') return;
    await submitUploadBatch();
  });
}

// ---- Configurações + Google Drive ----

const dlgSettings = $('#dlg-settings');

function setCheck(id, on) {
  const el = document.getElementById(id);
  if (el) el.checked = Boolean(on);
}
function checked(id, fallback) {
  const el = document.getElementById(id);
  return el ? Boolean(el.checked) : fallback;
}
function field(id) {
  const el = document.getElementById(id);
  return el ? String(el.value || '') : '';
}

async function openSettings() {
  settings = await window.dh.getSettings();
  setVal('set-dir', settings.downloadDir || '');
  setVal('set-max', settings.maxActive);
  setVal('set-seg', settings.segments);
  setCheck('set-h3', settings.preferHttp3);
  setCheck('set-seed', settings.seedAfterDone);
  setVal('set-dlimit', Math.round((settings.downloadLimit || 0) / 1024));
  setVal('set-ulimit', Math.round((settings.uploadLimit || 0) / 1024));
  setVal('set-retry', settings.autoRetry != null ? settings.autoRetry : 3);
  setCheck('set-organize', settings.organize);
  setCheck('set-tray', settings.minimizeToTray);
  setVal('set-lang', settings.language || 'pt');
  setCheck('set-notify', settings.notifications);
  setCheck('set-diskcheck', settings.checkDiskSpace !== false);
  setCheck('set-clip', settings.clipboardWatch);
  setCheck('set-skip-dup', settings.skipDuplicates !== false);
  if ($('#set-rd-on')) $('#set-rd-on').checked = Boolean(settings.realDebridEnabled);
  if ($('#set-rd-smart')) $('#set-rd-smart').checked = settings.realDebridSmart !== false;
  if ($('#set-rd-magnets')) $('#set-rd-magnets').checked = settings.realDebridMagnets !== false;
  if ($('#set-rd-token')) $('#set-rd-token').value = settings.realDebridToken || '';
  if ($('#set-rd-pass')) $('#set-rd-pass').value = settings.realDebridPassword || '';
  updateRdBadge();
  const q = settings.quietHours || {};
  setCheck('set-quiet', q.enabled);
  setVal('set-quiet-start', q.start || '00:00');
  setVal('set-quiet-end', q.end || '07:00');
  setCheck('set-proxy-on', settings.proxyEnabled);
  setVal('set-proxy-url', settings.proxyUrl || '');
  renderSchedule(settings.speedSchedule || []);
  const pa = settings.postActions || {};
  setCheck('set-pa-extract', pa.autoExtract);
  setCheck('set-pa-open', pa.openOnDone);
  setVal('set-pa-cmd', pa.runCommand || '');
  setVal('set-gid', settings.googleClientId || '');
  setVal('set-gsecret', settings.googleClientSecret || '');
  setVal('set-odid', settings.onedriveClientId || '');
  setVal('set-dbkey', settings.dropboxAppKey || '');
  setVal('set-integration-token', settings.integrationToken || '');
  updateGdriveBadge('#gd-status');
  updateOnedriveBadge('#od-status');
  updateDropboxBadge('#db-status');
  updateIntegrationInfo();
  showStatsLine();
  dlgSettings.showModal();
}

async function updateOnedriveBadge(sel) {
  const el = $(sel);
  if (!el) return;
  try {
    const st = await window.dh.onedriveStatus();
    el.textContent = st.connected ? '● OneDrive conectado' : 'OneDrive desconectado';
    el.classList.toggle('on', st.connected);
    el.classList.toggle('off', !st.connected);
  } catch (_) { el.textContent = 'OneDrive desconectado'; }
}

async function updateDropboxBadge(sel) {
  const el = $(sel);
  if (!el) return;
  try {
    const st = await window.dh.dropboxStatus();
    el.textContent = st.connected ? '● Dropbox conectado' : 'Dropbox desconectado';
    el.classList.toggle('on', st.connected);
    el.classList.toggle('off', !st.connected);
  } catch (_) { el.textContent = 'Dropbox desconectado'; }
}

async function updateIntegrationInfo() {
  try {
    const info = await window.dh.integrationInfo();
    setCheck('set-integration', info.enabled);
    const infoEl = $('#integration-info');
    if (infoEl) infoEl.textContent = info.enabled
      ? `Ativa — servidor local em http://127.0.0.1:${info.port} · protocolo downloadsheaven://`
      : 'Desativada.';
  } catch (_) { /* ignore */ }
}

async function showStatsLine() {
  try {
    const st = await window.dh.stats();
    const day = new Date().toISOString().slice(0, 10);
    const today = (st.days && st.days[day]) || { down: 0, up: 0 };
    $('#stats-line').textContent =
      `Histórico: ${fmtBytes(st.totals.down)} baixados · ${fmtBytes(st.totals.up)} enviados no total · ` +
      `hoje ${fmtBytes(today.down)} ↓ / ${fmtBytes(today.up)} ↑`;
  } catch (_) { /* ignore */ }
}

async function updateGdriveBadge(sel) {
  const el = $(sel);
  if (!el) return;
  try {
    const st = await window.dh.gdriveStatus();
    el.textContent = st.connected ? '● Google Drive conectado' : 'Google Drive desconectado';
    el.classList.toggle('on', st.connected);
    el.classList.toggle('off', !st.connected);
  } catch (_) {
    el.textContent = 'Google Drive desconectado';
  }
}

bind('set-pick-dir', 'click', async () => {
  const dir = await window.dh.pickFolder();
  if (dir) setVal('set-dir', dir);
});

bind('gd-connect', 'click', async () => {
  // salva as credenciais antes de iniciar o OAuth
  settings = await window.dh.setSettings({
    googleClientId: field('set-gid').trim(),
    googleClientSecret: field('set-gsecret').trim()
  });
  try {
    await window.dh.gdriveConnect();
  } catch (err) {
    toastError('Google Drive', err);
  }
  updateGdriveBadge('#gd-status');
});

bind('gd-disconnect', 'click', async () => {
  await window.dh.gdriveDisconnect();
  updateGdriveBadge('#gd-status');
});

bind('od-connect', 'click', async () => {
  settings = await window.dh.setSettings({ onedriveClientId: field('set-odid').trim() });
  try {
    await window.dh.onedriveConnect();
  } catch (err) {
    toastError('OneDrive', err);
  }
  updateOnedriveBadge('#od-status');
});

bind('od-disconnect', 'click', async () => {
  await window.dh.onedriveDisconnect();
  updateOnedriveBadge('#od-status');
});

bind('db-connect', 'click', async () => {
  settings = await window.dh.setSettings({ dropboxAppKey: field('set-dbkey').trim() });
  try {
    await window.dh.dropboxConnect();
  } catch (err) {
    toastError('Dropbox', err);
  }
  updateDropboxBadge('#db-status');
});

bind('db-disconnect', 'click', async () => {
  await window.dh.dropboxDisconnect();
  updateDropboxBadge('#db-status');
});

bind('set-integration', 'change', async () => {
  await window.dh.integrationSet(checked('set-integration', false));
  updateIntegrationInfo();
});

async function updateRdBadge() {
  const el = $('#rd-status');
  if (!el || !window.dh.realdebridStatus) return;
  try {
    const st = await window.dh.realdebridStatus();
    if (st.connected) {
      const prem = st.premium ? ' · premium' : ' · free';
      const exp = st.expiration ? ' · exp. ' + String(st.expiration).slice(0, 10) : '';
      el.textContent = '● RD: ' + (st.username || 'ok') + prem + exp;
      el.classList.add('on'); el.classList.remove('off');
    } else {
      el.textContent = 'Real-Debrid desconectado';
      el.classList.add('off'); el.classList.remove('on');
    }
  } catch (_) {
    el.textContent = 'Real-Debrid —';
    el.classList.add('off');
  }
}

if ($('#rd-test')) {
  $('#rd-test').addEventListener('click', async () => {
    const token = ($('#set-rd-token') && $('#set-rd-token').value.trim()) || '';
    const r = await window.dh.realdebridTest(token);
    if (typeof toastError === 'function' && !r.ok) toastError('Real-Debrid', { message: r.error || 'falhou' });
    else if (window.toast) window.toast(r.ok ? ('RD OK: ' + (r.username || 'conectado')) : (r.error || 'falhou'), r.ok ? 'ok' : 'err');
    else if (r.ok) alert('Real-Debrid OK: ' + (r.username || 'conectado'));
    else alert('Real-Debrid: ' + (r.error || 'falhou'));
    updateRdBadge();
  });
}
if ($('#rd-hosts')) {
  $('#rd-hosts').addEventListener('click', async () => {
    const info = $('#rd-hosts-info');
    if (!info) return;
    info.style.display = '';
    info.textContent = 'Carregando hosters…';
    try {
      const r = await window.dh.realdebridHosts();
      const n = (r && r.count) || 0;
      const sample = ((r && r.domains) || []).slice(0, 12).join(', ');
      info.textContent = n
        ? n + ' hosters RD' + (sample ? ' (ex.: ' + sample + '…)' : '')
        : 'Nenhum hoster (ative o token e teste a conexão).';
    } catch (e) {
      info.textContent = 'Falha ao listar hosters.';
    }
  });
}

// troca de idioma ao vivo
bind('set-lang', 'change', async () => {
  const lang = field('set-lang') || 'pt';
  if (window.i18n) window.i18n.setLang(lang);
  settings = await window.dh.setSettings({ language: lang });
  render();
});

if (dlgSettings) dlgSettings.addEventListener('close', async () => {
  if (dlgSettings.returnValue !== 'ok') return;
  settings = await window.dh.setSettings({
    downloadDir: field('set-dir').trim(),
    maxActive: Number(field('set-max')) || 4,
    segments: Number(field('set-seg')) || 8,
    preferHttp3: checked('set-h3', false),
    seedAfterDone: checked('set-seed', false),
    downloadLimit: (Number(field('set-dlimit')) || 0) * 1024,
    uploadLimit: (Number(field('set-ulimit')) || 0) * 1024,
    autoRetry: Number(field('set-retry')) || 0,
    organize: checked('set-organize', false),
    minimizeToTray: checked('set-tray', true),
    notifications: checked('set-notify', false),
    checkDiskSpace: checked('set-diskcheck', true),
    clipboardWatch: checked('set-clip', false),
    skipDuplicates: checked('set-skip-dup', true),
    quietHours: { enabled: checked('set-quiet', false), start: field('set-quiet-start') || '00:00', end: field('set-quiet-end') || '07:00' },
    speedSchedule: collectSchedule(),
    proxyEnabled: checked('set-proxy-on', false),
    proxyUrl: field('set-proxy-url').trim(),
    postActions: {
      autoExtract: checked('set-pa-extract', false),
      openOnDone: checked('set-pa-open', false),
      runCommand: field('set-pa-cmd').trim()
    },
    googleClientId: field('set-gid').trim(),
    googleClientSecret: field('set-gsecret').trim(),
    onedriveClientId: field('set-odid').trim(),
    dropboxAppKey: field('set-dbkey').trim(),
    realDebridEnabled: checked('set-rd-on', false),
    realDebridSmart: checked('set-rd-smart', true),
    realDebridMagnets: checked('set-rd-magnets', true),
    realDebridToken: field('set-rd-token').trim(),
    realDebridPassword: field('set-rd-pass')
  });
  try { await window.dh.integrationSetToken(field('set-integration-token').trim()); } catch (_) {}
  const stDir = $('#st-dir');
  if (stDir) stDir.textContent = '📂 ' + settings.downloadDir;
});

// ------------------------------------------------------------ Coletor de links

const dlgGrab = $('#dlg-grab');
let grabLinks = [];              // tudo o que foi encontrado
let grabSel = new Set();         // URLs marcadas
let grabKinds = new Set();       // categorias ativas (vazio = todas)
let grabContext = {};            // referer/cookie/UA herdados da coleta

const KIND_LABELS = {
  video: 'Vídeos', audio: 'Áudios', image: 'Imagens', archive: 'Compactados',
  document: 'Documentos', program: 'Programas', subtitle: 'Legendas',
  stream: 'Streams', torrent: 'Torrents', magnet: 'Magnets', metalink: 'Metalinks',
  page: 'Páginas', other: 'Outros'
};
const KIND_ORDER = ['video', 'audio', 'image', 'archive', 'document', 'program', 'stream', 'torrent', 'magnet', 'metalink', 'subtitle', 'page', 'other'];

function kindLabel(k) {
  const key = 'kind.' + k;
  const t = window.i18n ? window.i18n.t(key) : key;
  return t === key ? (KIND_LABELS[k] || k) : t;
}

// "Mesmo domínio" aceita subdomínios: a página costuma estar em www.site.com
// enquanto os arquivos ficam num cdn.site.com.
function baseDomain(host) {
  const p = String(host || '').toLowerCase().split('.').filter(Boolean);
  return p.length <= 2 ? p.join('.') : p.slice(-2).join('.');
}
const sameSite = (a, b) => !a || !b || a === b || baseDomain(a) === baseDomain(b);

/** Links visíveis depois dos filtros de categoria/regex/domínio. */
function grabVisible() {
  const inc = $('#grab-include').value.trim();
  const exc = $('#grab-exclude').value.trim();
  let re = null, reX = null;
  try { if (inc) re = new RegExp(inc, 'i'); } catch (_) {}
  try { if (exc) reX = new RegExp(exc, 'i'); } catch (_) {}
  const sameHost = $('#grab-same-host').checked;
  let host = '';
  try { host = grabContext.page ? new URL(grabContext.page).hostname : ''; } catch (_) {}

  return grabLinks.filter(l => {
    if (grabKinds.size && !grabKinds.has(l.kind)) return false;
    if (sameHost && host && l.host && !sameSite(l.host, host)) return false;
    const hay = l.url + ' ' + (l.text || '') + ' ' + (l.filename || '');
    if (re && !re.test(hay)) return false;
    if (reX && reX.test(hay)) return false;
    return true;
  });
}

function renderGrabFilters() {
  const box = $('#grab-filters');
  box.textContent = '';
  const counts = new Map();
  for (const l of grabLinks) counts.set(l.kind, (counts.get(l.kind) || 0) + 1);
  const kinds = KIND_ORDER.filter(k => counts.has(k));
  if (!kinds.length) return;

  const mk = (label, n, active, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'grab-chip' + (active ? ' on' : '');
    b.textContent = label;
    const c = document.createElement('span');
    c.className = 'n'; c.textContent = ' ' + n;
    b.appendChild(c);
    b.addEventListener('click', onClick);
    return b;
  };

  box.appendChild(mk(window.i18n ? window.i18n.t('grab.allKinds') : 'Todos', grabLinks.length, grabKinds.size === 0,
    () => { grabKinds.clear(); renderGrabFilters(); renderGrabList(); }));

  for (const k of kinds) {
    box.appendChild(mk(kindLabel(k), counts.get(k), grabKinds.has(k), () => {
      grabKinds.has(k) ? grabKinds.delete(k) : grabKinds.add(k);
      renderGrabFilters();
      renderGrabList();
    }));
  }
}

function renderGrabList() {
  const list = $('#grab-list');
  const items = grabVisible();
  list.textContent = '';

  if (!items.length) {
    const d = document.createElement('div');
    d.className = 'grab-empty';
    d.textContent = grabLinks.length
      ? (window.i18n ? window.i18n.t('grab.noneMatch') : 'Nenhum link corresponde aos filtros.')
      : (window.i18n ? window.i18n.t('grab.empty') : 'Nenhum link ainda. Informe um endereço e clique em Varrer.');
    list.appendChild(d);
  }

  for (const l of items) {
    const row = document.createElement('div');
    row.className = 'grab-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = grabSel.has(l.url);
    cb.addEventListener('change', () => {
      cb.checked ? grabSel.add(l.url) : grabSel.delete(l.url);
      updateGrabCount();
    });

    const kind = document.createElement('span');
    kind.className = 'gi-kind';
    kind.dataset.k = l.kind;
    kind.textContent = kindLabel(l.kind);

    const main = document.createElement('div');
    main.className = 'gi-main';
    const name = document.createElement('div');
    name.className = 'gi-name';
    name.textContent = l.text || l.filename || l.url;
    const url = document.createElement('div');
    url.className = 'gi-url';
    url.textContent = l.url;
    url.title = l.url;
    main.append(name, url);

    const size = document.createElement('span');
    size.className = 'gi-size';
    size.textContent = l.size ? fmtBytes(l.size) : '';

    row.append(cb, kind, main, size);
    row.addEventListener('click', (e) => {
      if (e.target === cb) return;
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change'));
    });
    list.appendChild(row);
  }

  // "selecionar todos" reflete apenas o que está visível
  const all = $('#grab-all');
  all.checked = items.length > 0 && items.every(l => grabSel.has(l.url));
  updateGrabCount();
}

function updateGrabCount() {
  const vis = grabVisible();
  const sel = vis.filter(l => grabSel.has(l.url));
  const bytes = sel.reduce((a, l) => a + (l.size || 0), 0);
  const tpl = window.i18n ? window.i18n.t('grab.count') : '{sel} de {vis} selecionados ({total} no total)';
  $('#grab-count').textContent = tpl
    .replace('{sel}', sel.length).replace('{vis}', vis.length).replace('{total}', grabLinks.length)
    + (bytes ? ' · ' + fmtBytes(bytes) : '');
}

function setGrabLinks(result) {
  grabContext = { page: result.page || '', cookie: result.cookie || null, userAgent: result.userAgent || null };
  grabLinks = (result.links || []).filter(l => l && l.url);
  // por padrão vêm marcados os arquivos de verdade — páginas e imagens soltas não
  grabSel = new Set(grabLinks.filter(l => !['page', 'other'].includes(l.kind)).map(l => l.url));
  grabKinds = new Set();
  if (result.page) $('#grab-url').value = result.page;
  renderGrabFilters();
  renderGrabList();
}

async function openGrabModal(prefill) {
  const s = settings || await window.dh.getSettings();
  $('#grab-dir').value = s.downloadDir;
  if (prefill && typeof prefill === 'object') setGrabLinks(prefill);
  else {
    $('#grab-url').value = prefill || '';
    grabLinks = []; grabSel = new Set(); grabKinds = new Set(); grabContext = {};
    renderGrabFilters(); renderGrabList();
  }
  if (!dlgGrab.open) dlgGrab.showModal();
}

async function grabScan() {
  const url = $('#grab-url').value.trim();
  if (!url) return;
  const btn = $('#grab-scan');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = window.i18n ? window.i18n.t('grab.scanning') : 'Varrendo…';
  try {
    const r = await window.dh.sniffLinks({ url, probe: $('#grab-probe').checked });
    setGrabLinks(r);
  } catch (err) {
    toastError(T('grab.failed', 'Não foi possível varrer a página'), err);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

$('#btn-grab').addEventListener('click', () => openGrabModal());
$('#grab-scan').addEventListener('click', grabScan);
$('#grab-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); grabScan(); } });
$('#grab-include').addEventListener('input', renderGrabList);
$('#grab-exclude').addEventListener('input', renderGrabList);
$('#grab-same-host').addEventListener('change', renderGrabList);

$('#grab-all').addEventListener('change', () => {
  const vis = grabVisible();
  if ($('#grab-all').checked) vis.forEach(l => grabSel.add(l.url));
  else vis.forEach(l => grabSel.delete(l.url));
  renderGrabList();
});

$('#grab-use-paste').addEventListener('click', async () => {
  const text = $('#grab-paste').value;
  if (!text.trim()) return;
  const urls = await window.dh.parseLinks(text);
  const links = [];
  for (const u of urls) links.push(await window.dh.classifyLink(u));
  setGrabLinks({ page: '', links });
});

$('#grab-pick-dir').addEventListener('click', async () => {
  const dir = await window.dh.pickFolder();
  if (dir) $('#grab-dir').value = dir;
});

$('#grab-add').addEventListener('click', async () => {
  const chosen = grabVisible().filter(l => grabSel.has(l.url));
  if (!chosen.length) return;
  const destDir = $('#grab-dir').value.trim();
  const items = chosen.map(l => ({
    url: l.url,
    filename: l.filename || undefined,
    destDir,
    referer: grabContext.page || undefined,
    cookie: grabContext.cookie || undefined,
    userAgent: grabContext.userAgent || undefined
  }));
  try {
    toastBatch(await window.dh.addMany(items));
  } catch (err) {
    toastError(null, err);
  }
  dlgGrab.close('cancel');
  refresh();
});

// coleta pedida pelo navegador (extensão/bookmarklet) ou vários links copiados
window.dh.onLinksFound && window.dh.onLinksFound((result) => {
  if (!result) return;
  openGrabModal(result);
});

// mídias detectadas pela extensão na aba ativa
window.dh.onMediaFound && window.dh.onMediaFound((items) => {
  if (!items || !items.length) return;
  const links = items.map(m => ({
    url: m.url,
    filename: '',
    kind: /\.m3u8/i.test(m.url) || /\.mpd/i.test(m.url) ? 'stream' : (/^audio\//.test(m.type || '') ? 'audio' : 'video'),
    host: (() => { try { return new URL(m.url).hostname; } catch (_) { return ''; } })(),
    size: m.size || 0,
    text: m.tabTitle || ''
  }));
  openGrabModal({ page: items[0].tabUrl || '', links });
});

// ------------------------------------------------------------ Feeds RSS

const dlgRss = $('#dlg-rss');
$('#nav-rss').addEventListener('click', openRss);

async function openRss() {
  const s = await window.dh.getSettings();
  $('#rss-dir').value = s.downloadDir;
  $('#rss-url').value = ''; $('#rss-name').value = '';
  $('#rss-include').value = ''; $('#rss-exclude').value = ''; $('#rss-interval').value = 30;
  await renderRssList();
  dlgRss.showModal();
}

async function renderRssList() {
  const feeds = await window.dh.rssList();
  const el = $('#rss-list');
  if (!feeds.length) { el.innerHTML = '<div class="rss-empty">Nenhum feed assinado ainda.</div>'; return; }
  el.innerHTML = feeds.map(f => {
    const filt = [f.include && ('inclui /' + f.include + '/'), f.exclude && ('exclui /' + f.exclude + '/')].filter(Boolean).join(' · ');
    const status = f.lastError ? `<span class="rss-err">erro: ${esc(f.lastError)}</span>`
      : (f.lastCheck ? 'verificado ' + relTime(f.lastCheck) : 'aguardando 1ª verificação');
    return `<div class="rss-item" data-id="${f.id}">
      <div class="rss-info">
        <div class="rss-name">${esc(f.name || f.url)}</div>
        <div class="rss-sub" title="${esc(f.url)}">${esc(f.url)}</div>
        <div class="rss-sub">${esc(filt || 'sem filtros')} · a cada ${f.intervalMin}min · ${status}</div>
      </div>
      <button type="button" class="cb" data-ract="check" title="Verificar agora">↻</button>
      <button type="button" class="cb" data-ract="toggle" title="${f.enabled ? 'Pausar' : 'Ativar'}">${f.enabled ? '❚❚' : '▶'}</button>
      <button type="button" class="cb rm" data-ract="remove" title="Remover">✕</button>
    </div>`;
  }).join('');
  el.querySelectorAll('.rss-item').forEach(item => {
    const id = item.dataset.id;
    item.querySelectorAll('[data-ract]').forEach(b => b.addEventListener('click', async () => {
      const a = b.dataset.ract;
      if (a === 'check') await window.dh.rssCheckNow(id);
      else if (a === 'toggle') await window.dh.rssToggle(id, null);
      else if (a === 'remove') await window.dh.rssRemove(id);
      await renderRssList();
      refresh();
    }));
  });
}

$('#rss-pick-dir').addEventListener('click', async () => {
  const dir = await window.dh.pickFolder();
  if (dir) $('#rss-dir').value = dir;
});

$('#rss-add-btn').addEventListener('click', async () => {
  const url = $('#rss-url').value.trim();
  if (!url) { toast(T('err.title', 'Não foi possível concluir'), T('err.input.field_required', 'Informe a URL do feed')); return; }
  try {
    await window.dh.rssAdd({
      url, name: $('#rss-name').value.trim(),
      include: $('#rss-include').value.trim(), exclude: $('#rss-exclude').value.trim(),
      intervalMin: Number($('#rss-interval').value) || 30, destDir: $('#rss-dir').value.trim()
    });
    $('#rss-url').value = ''; $('#rss-name').value = '';
    $('#rss-include').value = ''; $('#rss-exclude').value = '';
    await renderRssList();
    refresh();
  } catch (err) { toastError('RSS', err); }
});

// ------------------------------------------------------------ agenda de banda

function schedRowHtml(w) {
  return `<div class="sched-row">
    <span class="lbl">das</span><input type="time" data-s="start" value="${w.start || '00:00'}">
    <span class="lbl">até</span><input type="time" data-s="end" value="${w.end || '06:00'}">
    <span class="lbl">↓</span><input type="number" min="0" data-s="down" value="${w.down || 0}"><span class="lbl">KB/s</span>
    <span class="lbl">↑</span><input type="number" min="0" data-s="up" value="${w.up || 0}">
    <button type="button" class="cb rm rm-row" data-s="remove" title="Remover">✕</button>
  </div>`;
}

function renderSchedule(list) {
  const el = $('#sched-list');
  el.innerHTML = (list || []).map(schedRowHtml).join('');
  el.querySelectorAll('[data-s="remove"]').forEach(b =>
    b.addEventListener('click', () => { b.closest('.sched-row').remove(); }));
}

function collectSchedule() {
  return $$('#sched-list .sched-row').map(row => ({
    start: row.querySelector('[data-s="start"]').value || '00:00',
    end: row.querySelector('[data-s="end"]').value || '00:00',
    down: Number(row.querySelector('[data-s="down"]').value) || 0,
    up: Number(row.querySelector('[data-s="up"]').value) || 0
  }));
}

$('#sched-add').addEventListener('click', () => {
  $('#sched-list').insertAdjacentHTML('beforeend', schedRowHtml({ start: '23:00', end: '06:00', down: 0, up: 0 }));
  const row = $('#sched-list').lastElementChild;
  row.querySelector('[data-s="remove"]').addEventListener('click', () => row.remove());
});

// ------------------------------------------------------------ onboarding / tour

const ONB_STEPS = ['onb.s1', 'onb.s2', 'onb.s3', 'onb.s4'];
let onbIndex = 0;

function renderOnb() {
  const tr = window.i18n ? window.i18n.t : (k => k);
  const key = ONB_STEPS[onbIndex];
  $('#onb-step-title').textContent = tr(key + '.t');
  $('#onb-step-body').textContent = tr(key + '.b');
  $('#onb-dots').innerHTML = ONB_STEPS.map((_, i) => `<i class="${i === onbIndex ? 'on' : ''}"></i>`).join('');
  $('#onb-next').textContent = onbIndex === ONB_STEPS.length - 1 ? tr('onb.done') : tr('onb.next');
  if (window.i18n) window.i18n.apply($('#onboarding'));
}

function showOnboarding() {
  onbIndex = 0;
  renderOnb();
  $('#onboarding').classList.add('show');
}

async function finishOnboarding() {
  $('#onboarding').classList.remove('show');
  settings = await window.dh.setSettings({ firstRun: false });
}

$('#onb-next').addEventListener('click', () => {
  if (onbIndex < ONB_STEPS.length - 1) { onbIndex++; renderOnb(); }
  else finishOnboarding();
});
$('#onb-skip').addEventListener('click', finishOnboarding);

// ------------------------------------------------------------ init

async function refresh() {
  transfers = await window.dh.list();
  render();
}

window.dh.onUpdate((list) => {
  transfers = list;
  render();
  if (dlgDetails.open) renderDetails();
});

// ------------------------------------------------------------ captura da área de transferência

window.dh.onClipboardLink((link) => {
  if (dlgDownload.open || dlgUpload.open || dlgSettings.open) return;
  openDownloadModal(link);
});

// ------------------------------------------------------------ atalhos de teclado

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement && document.activeElement.tagName) || '');
  const mod = e.ctrlKey || e.metaKey; // Ctrl no Windows/Linux, Cmd no macOS
  // Esc fecha o modal aberto mais à frente
  if (e.key === 'Escape') {
    const open = Array.from(document.querySelectorAll('dialog.modal[open]'));
    if (open.length) { e.preventDefault(); fecharModalEl(open[open.length - 1]); return; }
  }
  if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); void openDownloadModal(); }
  else if (mod && e.key.toLowerCase() === 'u') { e.preventDefault(); void openUploadModal(); }
  else if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#search').focus(); }
  else if (mod && e.key.toLowerCase() === 'g') { e.preventDefault(); openGrabModal(); }
  else if (mod && e.key.toLowerCase() === 'w') { e.preventDefault(); void pedirFechar(e); }
  else if (mod && e.shiftKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    if ($('#btn-copy-url')) $('#btn-copy-url').click();
  }
  else if (!typing && e.key === ' ' && selectedId) { e.preventDefault(); $('#btn-pause-sel').click(); }
  else if (!typing && (e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); $('#btn-del-sel').click(); }
});

// ------------------------------------------------------------ macOS: plataforma + comandos de menu

document.body.dataset.platform = window.dh.platform || '';

// Só escondemos os botões próprios quando o sistema desenha os dele. Enquanto
// a resposta não chega, o palpite pela plataforma evita um "pisca" na barra.
document.body.dataset.chrome = window.dh.platform === 'darwin' ? 'mac' : 'custom';
(async () => {
  try {
    const info = await window.dh.windowChrome();
    if (info && info.mode) document.body.dataset.chrome = info.mode;
  } catch (_) { /* mantém 'custom': com botões visíveis dá para fechar */ }
})();

window.dh.onMenuCommand((cmd) => {
  if (cmd === 'settings') openSettings();
  else if (cmd === 'new-download') void openDownloadModal();
  else if (cmd === 'new-upload') void openUploadModal();
});

// ------------------------------------------------------------ arrastar e soltar

const dropHint = $('#drop-hint');
let dragDepth = 0;

window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  if (dropHint) dropHint.classList.add('show');
});
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (e) => {
  e.preventDefault();
  if (--dragDepth <= 0) {
    dragDepth = 0;
    if (dropHint) dropHint.classList.remove('show');
  }
});
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  if (dropHint) dropHint.classList.remove('show');

  const dt = e.dataTransfer;
  const rawFiles = Array.from((dt && dt.files) || []);
  if (!rawFiles.length && dt) {
    const blob = [dt.getData('text/uri-list'), dt.getData('text/plain')]
      .filter(Boolean).join('\n').trim();
    if (blob && DROP_URL_RE.test(blob)) {
      await openDownloadModal(blob);
      return;
    }
  }
  if (rawFiles.length) await handleDroppedFiles(rawFiles);
});

// Um único clique em capture: modal (X / Cancelar / fundo), X da janela e ações
// de transferência. Registrado por último para conviver com o harness de teste
// que guarda só o último listener de document.click.
function stopClick(e) {
  if (e && e.preventDefault) e.preventDefault();
  if (e && e.stopPropagation) e.stopPropagation();
}

function onUiClick(e) {
  const t = e.target;
  if (!t || !t.closest) return;

  const x = t.closest('[data-close]');
  if (x) {
    stopClick(e);
    const closeId = (x.dataset && x.dataset.close) || (x.getAttribute && x.getAttribute('data-close'));
    fecharModalEl(document.getElementById(closeId));
    return;
  }
  const cancel = t.closest('.m-btn[value="cancel"]');
  if (cancel) {
    const d = cancel.closest('dialog');
    if (d && d.open) { stopClick(e); fecharModalEl(d); }
    return;
  }
  if (e.target instanceof HTMLDialogElement && e.target.classList.contains('modal') && e.target.open) {
    fecharModalEl(e.target);
    return;
  }
  for (const id of Object.keys(WINDOW_CLICK)) {
    if (t.closest('#' + id)) {
      stopClick(e);
      void WINDOW_CLICK[id](e);
      return;
    }
  }
  for (const id of Object.keys(TRANSFER_CLICK)) {
    if (t.closest('#' + id)) {
      stopClick(e);
      void TRANSFER_CLICK[id]();
      return;
    }
  }
}
document.addEventListener('click', onUiClick, true);

(async () => {
  try {
    settings = await window.dh.getSettings();
  } catch (err) {
    settings = { downloadDir: '', language: 'pt', theme: 'light', firstRun: false };
    toastError('Configurações indisponíveis', err);
  }
  if (window.i18n) window.i18n.setLang(settings.language || 'pt');
  applyTheme(settings.theme === 'dark' ? 'dark' : 'light');
  const stDir = $('#st-dir');
  if (stDir) stDir.textContent = '📂 ' + (settings.downloadDir || '');
  if (settings.bootNotice) toast('Pasta de download', settings.bootNotice, { kind: 'warn', timeout: 9000 });
  try { turboOn = await window.dh.getTurbo(); } catch (_) { turboOn = false; }
  const turboBtn = $('#btn-turbo');
  if (turboBtn) turboBtn.classList.toggle('on', turboOn);
  try { dndOn = await window.dh.getDnd(); } catch (_) { dndOn = false; }
  const dndBtn = $('#btn-dnd');
  if (dndBtn) dndBtn.classList.toggle('on', dndOn);
  try { await refresh(); } catch (err) { toastError('Fila indisponível', err); }
  if (settings.firstRun) showOnboarding();
})();
