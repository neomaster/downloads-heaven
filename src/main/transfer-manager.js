'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const httpProto = require('./protocols/http');
const ftpProto = require('./protocols/ftp');
const sftpProto = require('./protocols/sftp');
const torrentProto = require('./protocols/torrent');
const metalinkProto = require('./protocols/metalink');
const webdavProto = require('./protocols/webdav');
const s3Proto = require('./protocols/s3');
const httpUpload = require('./protocols/http-upload');
const gdrive = require('./protocols/gdrive');
const { sealObject, openObject } = require('./crypt');
const hlsProto = require('./protocols/hls');
const megaProto = require('./protocols/mega');
const mediafireProto = require('./protocols/mediafire');
const onedriveProto = require('./protocols/onedrive');
const dropboxProto = require('./protocols/dropbox');
const { TokenBucket, combined } = require('./throttle');
const { appError, wrap } = require('../core/errors');

// Categorias -> subpasta automática (quando settings.organize está ligado)
const CATEGORIES = {
  video: { dir: 'Vídeos', ext: ['mp4', 'mkv', 'avi', 'mov', 'webm', 'flv', 'wmv', 'm4v'] },
  audio: { dir: 'Áudio', ext: ['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'opus'] },
  image: { dir: 'Imagens', ext: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'tiff'] },
  archive: { dir: 'Compactados', ext: ['zip', 'rar', '7z', 'tar', 'gz', 'xz', 'bz2', 'zst'] },
  disc: { dir: 'Imagens de Disco', ext: ['iso', 'img', 'dmg'] },
  program: { dir: 'Programas', ext: ['exe', 'msi', 'appx', 'deb', 'rpm', 'apk', 'appimage'] },
  document: { dir: 'Documentos', ext: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub'] }
};

function categoryFor(name) {
  const ext = String(name || '').toLowerCase().split('.').pop().split(/[?#]/)[0];
  for (const [, c] of Object.entries(CATEGORIES)) if (c.ext.includes(ext)) return c.dir;
  return 'Outros';
}

/**
 * Estados: queued | active | paused | seeding | completed | error | canceled
 *          | verifying | scheduled
 */
class TransferManager {
  constructor({ settings, stateFile, statsFile, onUpdate, onEvent }) {
    this.settings = settings;
    this.stateFile = stateFile;
    this.statsFile = statsFile;
    this.onUpdate = onUpdate || (() => {});
    this.onEvent = onEvent || (() => {});   // notificações: {type, transfer}
    this.transfers = new Map();
    this.controllers = new Map();
    this.turbo = false;                      // modo turbo: ignora limite temporariamente
    this._dirty = false;
    this.stats = this._loadStats();

    // Balde global de banda compartilhado por todas as conexões de download.
    this.downBucket = new TokenBucket(() => this._effectiveLimit('down'));
    this.upBucket = new TokenBucket(() => this._effectiveLimit('up'));

    this._load();
    this._tick = setInterval(() => this._flush(), 500);
    this._sched = setInterval(() => this._checkSchedule(), 5000);
  }

  // ---------- limite de banda ----------

  _effectiveLimit(dir) {
    if (this.turbo) return 0;
    // agenda por horário tem prioridade sobre o limite global fixo
    const sched = scheduledLimit(this.settings.speedSchedule, new Date(), dir);
    if (sched != null) return sched > 0 ? sched : 0;
    const v = dir === 'up' ? this.settings.uploadLimit : this.settings.downloadLimit;
    return (v && v > 0) ? v : 0; // bytes/s; 0 = ilimitado
  }

  setTurbo(on) { this.turbo = Boolean(on); this._changed(); }

  /** Modo "Não perturbe": pausa as ativas, bloqueia novas e (no main) silencia
   *  as notificações. Ao desligar, retoma só as que foram pausadas por ele. */
  setDnd(on) {
    on = Boolean(on);
    if (on === Boolean(this.settings.doNotDisturb)) return this.settings.doNotDisturb;
    this.settings.doNotDisturb = on;
    if (on) {
      this._dndPaused = [];
      for (const t of this.list()) {
        if (['active', 'queued', 'seeding'].includes(t.status)) { this._dndPaused.push(t.id); this.pause(t.id); }
      }
    } else {
      for (const id of (this._dndPaused || [])) this.resume(id);
      this._dndPaused = [];
    }
    this._changed();
    return this.settings.doNotDisturb;
  }

  applySettings(patch) {
    Object.assign(this.settings, patch);
    // mudou o número de simultâneas → pode liberar fila
    this._pump();
    this._changed();
  }

  // ---------- API pública ----------

  list() { return Array.from(this.transfers.values()); }
  get(id) { return this.transfers.get(id); }

  getStats() { return this.stats; }

  addDownload({ url, destDir, filename, segments, checksum, mirrors, startAt, category, headers, cookie, referer, userAgent, auth, realDebrid, rdPassword }) {
    url = String(url || '').trim();
    if (!url) throw appError('input.url_missing');
    let baseDir = destDir || this.settings.downloadDir;
    // organização automática por categoria (subpasta), quando habilitada
    if (this.settings.organize) {
      const guess = filename || url.split(/[?#]/)[0].split('/').pop() || '';
      const cat = category || categoryFor(guess);
      if (cat) baseDir = path.join(baseDir, cat);
    }
    const t = this._newTransfer({
      kind: 'download',
      url,
      destDir: baseDir,
      filename: filename || null,
      segments: segments || this.settings.segments,
      protocol: detectProtocol(url),
      checksum: checksum || null,      // { algo, value }
      mirrors: Array.isArray(mirrors) && mirrors.length ? mirrors : null,
      startAt: startAt || null,         // timestamp para agendamento
      category: category || null,
      headers: headers || null,         // cabeçalhos customizados
      cookie: cookie || null,
      referer: referer || null,
      userAgent: userAgent || null,
      auth: auth || null,               // { type:'basic'|'bearer', ... }
      realDebrid: realDebrid === true ? true : (realDebrid === false ? false : undefined),
      rdPassword: rdPassword || null,
      wantedFiles: null,                // torrents: índices dos arquivos desejados
      autoRetries: 0
    });
    this._enqueueOrSchedule(t);
    return t;
  }

  addUpload({ filePath, protocol, target, startAt }) {
    if (!filePath || !fs.existsSync(filePath)) throw appError('input.file_missing', { detail: filePath, data: { filePath } });
    const stat = fs.statSync(filePath);
    const t = this._newTransfer({
      kind: 'upload',
      protocol,
      filePath,
      target: target || {},
      filename: path.basename(filePath),
      size: stat.size,
      startAt: startAt || null,
      autoRetries: 0
    });
    this._enqueueOrSchedule(t);
    return t;
  }

  pause(id) {
    const t = this.transfers.get(id);
    const c = this.controllers.get(id);
    if (!t) return;
    if (t.status === 'queued' || t.status === 'scheduled') { t.status = 'paused'; this._changed(); return; }
    if (c && (t.status === 'active' || t.status === 'seeding' || t.status === 'verifying')) {
      t.status = 'paused';
      Promise.resolve(c.pause()).catch(() => {});
      this.controllers.delete(id);
      this._changed();
      this._pump();
    }
  }

  resume(id) {
    const t = this.transfers.get(id);
    if (t && (t.status === 'paused' || t.status === 'error' || t.status === 'canceled')) {
      t.autoRetries = 0;
      t.status = 'queued';
      t.error = null;
      this._changed();
      this._pump();
    }
  }

  retry(id) { this.resume(id); }

  cancel(id) {
    const t = this.transfers.get(id);
    const c = this.controllers.get(id);
    if (!t) return;
    if (c) { Promise.resolve(c.cancel()).catch(() => {}); this.controllers.delete(id); }
    t.status = 'canceled';
    this._changed();
    this._pump();
  }

  remove(id) {
    this.cancel(id);
    this.transfers.delete(id);
    this._changed();
  }

  clearCompleted() {
    for (const [id, t] of this.transfers) {
      if (['completed', 'canceled', 'error'].includes(t.status)) this.transfers.delete(id);
    }
    this._changed();
  }

  /** Remove da fila apenas itens pausados (não toca ativos/concluídos). */
  clearPaused() {
    for (const [id, t] of this.transfers) {
      if (t.status === 'paused') {
        const c = this.controllers.get(id);
        if (c) {
          Promise.resolve(c.cancel ? c.cancel() : Promise.resolve()).catch(() => {});
          this.controllers.delete(id);
        }
        this.transfers.delete(id);
      }
    }
    this._changed();
  }

  shutdown() {
    clearInterval(this._tick);
    clearInterval(this._sched);
    for (const [id, c] of this.controllers) {
      const t = this.transfers.get(id);
      if (t && t.status === 'active') t.status = 'paused';
      Promise.resolve(c.pause ? c.pause() : c.cancel()).catch(() => {});
    }
    this.controllers.clear();
    this._save();
    this._saveStats();
  }

  // ---------- interno ----------

  _newTransfer(fields) {
    const t = {
      id: crypto.randomUUID(),
      status: 'queued',
      size: 0,
      transferred: 0,
      speed: 0,
      peers: 0,
      error: null,
      magnet: null,
      destPath: null,
      segmentMap: null,       // array 0..1 do progresso por segmento (mapa de blocos)
      speedHistory: [],       // sparkline (últimos ~30 pontos)
      checksum: null,
      createdAt: Date.now(),
      completedAt: null,
      retryAt: 0,
      priority: 1,            // 0=baixa, 1=normal, 2=alta — afeta a ordem da fila
      speedLimit: 0,          // bytes/s individual (0 = usa só o limite global)
      order: this._nextOrder(),
      files: null,            // torrents: [{ index, name, length, selected }]
      ...fields
    };
    this.transfers.set(t.id, t);
    return t;
  }

  _nextOrder() { this._order = (this._order || 0) + 1; return this._order; }

  _enqueueOrSchedule(t) {
    if (t.startAt && t.startAt > Date.now()) {
      t.status = 'scheduled';
      this._changed();
      return;
    }
    t.status = 'queued';
    this._changed();
    this._pump();
  }

  /** Verifica agendamentos e "horário silencioso" (quiet hours). */
  _checkSchedule() {
    const now = Date.now();
    let touched = false;
    for (const t of this.transfers.values()) {
      if (t.status === 'scheduled' && t.startAt && t.startAt <= now) {
        t.status = 'queued';
        touched = true;
      }
    }
    if (touched) { this._changed(); this._pump(); }
  }

  _inQuietHours() {
    const q = this.settings.quietHours;
    if (!q || !q.enabled) return false;
    const now = new Date();
    const mins = now.getHours() * 60 + now.getMinutes();
    const [sh, sm] = String(q.start || '00:00').split(':').map(Number);
    const [eh, em] = String(q.end || '00:00').split(':').map(Number);
    const start = sh * 60 + sm, end = eh * 60 + em;
    return start <= end ? (mins >= start && mins < end) : (mins >= start || mins < end);
  }

  _activeCount() {
    let n = 0;
    for (const t of this.transfers.values()) if (t.status === 'active' || t.status === 'verifying') n++;
    return n;
  }

  _pump() {
    if (this.settings.doNotDisturb) return;   // modo não perturbe: não inicia novas
    if (this._inQuietHours()) return;          // fora de horário permitido: não inicia novas
    const now = Date.now();
    while (this._activeCount() < this.settings.maxActive) {
      // elege o próximo por PRIORIDADE (desc) e depois por ORDEM (asc)
      const eligible = this.list().filter(t => t.status === 'queued' && (!t.retryAt || t.retryAt <= now));
      if (!eligible.length) break;
      eligible.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
      const next = eligible[0];
      next.retryAt = 0;
      this._start(next);
    }
  }

  // ---------- prioridade e reordenação da fila ----------

  /** Limite de velocidade individual (bytes/s; 0 = sem limite próprio).
   *  Aplica-se instantaneamente: o balde da transferência lê t.speedLimit ao vivo. */
  setSpeedLimit(id, bytesPerSec) {
    const t = this.transfers.get(id);
    if (!t) return;
    t.speedLimit = Math.max(0, Number(bytesPerSec) || 0);
    this._changed();
  }

  setPriority(id, priority) {
    const t = this.transfers.get(id);
    if (!t) return;
    t.priority = Math.max(0, Math.min(2, Number(priority)));
    this._changed();
    this._pump();
  }

  /** Seleção de arquivos em torrents multi-arquivo (indices = array de índices desejados). */
  setFiles(id, indices) {
    const t = this.transfers.get(id);
    if (!t) return;
    t.wantedFiles = Array.isArray(indices) ? indices.map(Number) : null;
    const c = this.controllers.get(id);
    if (c && typeof c.selectFiles === 'function') c.selectFiles(t.wantedFiles);
    else if (t.files) {
      // torrent ainda não ativo: atualiza o snapshot para refletir na UI
      const set = t.wantedFiles ? new Set(t.wantedFiles) : null;
      t.files = t.files.map(f => ({ ...f, selected: set === null ? true : set.has(f.index) }));
    }
    this._changed();
  }

  /** Move na fila: 'top' | 'bottom' | 'up' | 'down'. */
  moveInQueue(id, where) {
    const t = this.transfers.get(id);
    if (!t) return;
    const orders = this.list().map(x => x.order);
    if (where === 'top') {
      t.order = Math.min(...orders) - 1;
    } else if (where === 'bottom') {
      t.order = Math.max(...orders) + 1;
    } else {
      // troca de ordem com o vizinho da mesma "camada" (queued/paused), respeitando prioridade
      const peers = this.list()
        .filter(x => ['queued', 'paused', 'scheduled'].includes(x.status))
        .sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
      const i = peers.findIndex(x => x.id === id);
      const j = where === 'up' ? i - 1 : i + 1;
      if (i >= 0 && j >= 0 && j < peers.length) {
        const other = peers[j];
        const tmp = t.order; t.order = other.order; other.order = tmp;
      }
    }
    this._changed();
    this._pump();
  }

  async _start(t) {
    t.status = 'active';
    t.error = null;
    this._changed();

    let lastBytes = t.transferred;
    let lastTime = Date.now();

    // balde de banda: global da direção + limite individual (lê t.speedLimit ao
    // vivo; 0 = sem efeito), aplicando mudanças de limite na hora.
    const dirBucket = t.kind === 'upload' ? this.upBucket : this.downBucket;
    const perBucket = new TokenBucket(() => (this.turbo ? 0 : (t.speedLimit || 0)));

    const ctx = {
      settings: this.settings,
      bucket: combined([dirBucket, perBucket]),
      onProgress: (p) => {
        if (p.size != null) t.size = p.size;
        if (p.transferred != null) t.transferred = p.transferred;
        if (p.peers != null) t.peers = p.peers;
        if (p.destPath) t.destPath = p.destPath;
        if (p.filename) t.filename = p.filename;
        if (p.magnet) t.magnet = p.magnet;
        if (p.segmentMap) t.segmentMap = p.segmentMap;
        // verificação de espaço em disco (uma vez, quando o tamanho é conhecido)
        if (p.size != null && t.kind === 'download' && !t._spaceChecked && this.settings.checkDiskSpace !== false) {
          t._spaceChecked = true;
          this._checkSpace(t);
        }
        // metadados extras (torrent e diagnósticos)
        if (p.seeds != null) t.seeds = p.seeds;
        if (p.uploaded != null) t.uploaded = p.uploaded;
        if (p.ratio != null) t.ratio = p.ratio;
        if (p.upSpeed != null) t.upSpeed = p.upSpeed;
        if (p.infoHash) t.infoHash = p.infoHash;
        if (p.numFiles != null) t.numFiles = p.numFiles;
        if (p.files) t.files = p.files;
        if (p.speed != null) {
          t.speed = p.speed;
        } else {
          const now = Date.now();
          if (now - lastTime >= 800) {
            const inst = Math.max(0, (t.transferred - lastBytes) / ((now - lastTime) / 1000));
            t.speed = inst;
            this._recordSpeed(t, inst);
            lastBytes = t.transferred;
            lastTime = now;
          }
        }
        if (p.status) t.status = p.status;
        this._changed();
      }
    };

    const prevTransferred = t.transferred;

    try {
      const handler = this._handlerFor(t);
      const controller = await handler.start(t, ctx);
      if (controller) this.controllers.set(t.id, controller);

      await controller.done;

      if (t.status === 'active' || t.status === 'seeding') {
        // verificação de integridade opcional (download com checksum informado)
        if (t.kind === 'download' && t.checksum && t.checksum.value && t.destPath) {
          t.status = 'verifying';
          this._changed();
          const ok = await this._verifyChecksum(t);
          if (!ok) throw appError('integrity.checksum', { message: `Checksum ${t.checksum.algo} não confere`, data: { algo: t.checksum.algo } });
        }
        if (t.status !== 'seeding') {
          t.status = 'completed';
          t.speed = 0;
          t.completedAt = Date.now();
          t.transferred = t.size || t.transferred;
          this._addStat(t.kind, t.transferred);
          this.onEvent({ type: 'complete', transfer: t });
        }
      }
      t.autoRetries = 0;
    } catch (err) {
      // 'error' já definido (ex.: espaço em disco) não é sobrescrito por "interrompido"
      if (t.status !== 'paused' && t.status !== 'canceled' && t.status !== 'error') {
        // erro estruturado: guarda código e categoria junto da mensagem, e é ele
        // quem decide se a falha merece nova tentativa (rede sim, 404 não)
        const e = wrap(err, 'app.unknown', { id: t.id, url: t.url });
        const msg = e.message;
        const max = this.settings.autoRetry != null ? this.settings.autoRetry : 3;
        t.errorCode = e.code;
        t.errorCategory = e.category;
        if (t.autoRetries < max && e.retryable) {
          t.autoRetries++;
          t.error = `Tentativa ${t.autoRetries}/${max} após falha: ${msg}`;
          t.status = 'queued';
          const delay = Math.min(30000, 2000 * 2 ** (t.autoRetries - 1));
          t.retryAt = Date.now() + delay; // segura na fila até o backoff expirar
          this._changed();
          setTimeout(() => { t.retryAt = 0; this._pump(); }, delay);
          // o finally roda a seguir, mas _pump ignora esta transferência até retryAt
        } else {
          t.status = 'error';
          t.error = msg;
          this.onEvent({ type: 'error', transfer: t });
        }
      }
      void prevTransferred;
    } finally {
      if (t.status !== 'seeding') this.controllers.delete(t.id);
      if (t.status !== 'active' && t.status !== 'seeding' && t.status !== 'verifying') t.speed = 0;
      this._changed();
      this._pump();
    }
  }

  // Verifica o espaço livre no destino; se insuficiente, aborta com erro claro.
  async _checkSpace(t) {
    try {
      if (!fsp.statfs) return; // Node antigo sem statfs
      const st = await fsp.statfs(t.destDir);
      const free = st.bavail * st.bsize;
      const need = (t.size || 0) - (t.transferred || 0);
      if (need > 0 && free < need) {
        const c = this.controllers.get(t.id);
        if (c) { Promise.resolve(c.cancel()).catch(() => {}); this.controllers.delete(t.id); }
        const e = appError('disk.no_space', {
          message: `Espaço insuficiente no destino: precisa de ${fmtBytesShort(need)}, livre ${fmtBytesShort(free)}`,
          data: { need, free, dir: t.destDir }
        });
        t.status = 'error';
        t.error = e.message;
        t.errorCode = e.code;
        t.errorCategory = e.category;
        this.onEvent({ type: 'error', transfer: t });
        this._changed();
        this._pump();
      }
    } catch (_) { /* destino sem statfs ou inexistente: não bloqueia */ }
  }

  /** Mantido por compatibilidade: hoje quem decide é o catálogo de erros. */
  _isRetriable(msg) {
    return wrap(new Error(String(msg))).retryable;
  }

  _recordSpeed(t, v) {
    t.speedHistory = (t.speedHistory || []).concat(Math.round(v));
    if (t.speedHistory.length > 30) t.speedHistory.shift();
  }

  _verifyChecksum(t) {
    return new Promise((resolve) => {
      const algo = String(t.checksum.algo || 'sha256').toLowerCase().replace('sha-', 'sha');
      let h;
      try { h = crypto.createHash(algo); } catch (_) { return resolve(true); } // algo inválido: não bloqueia
      fs.createReadStream(t.destPath)
        .on('data', d => h.update(d))
        .on('end', () => resolve(h.digest('hex').toLowerCase() === String(t.checksum.value).toLowerCase()))
        .on('error', () => resolve(false));
    });
  }

  _handlerFor(t) {
    if (t.kind === 'download') {
      switch (t.protocol) {
        case 'magnet':
        case 'torrent': return torrentProto;
        case 'metalink': return metalinkProto;
        case 'hls': return hlsProto;
        case 'mega': return megaProto;
        case 'ftp':
        case 'ftps': return ftpProto;
        case 'sftp': return sftpProto;
        case 'gdrive': return gdrive;
        case 'http':
        case 'https': return httpProto;
        default: throw appError('proto.unsupported', { detail: t.protocol, data: { protocol: t.protocol } });
      }
    }
    switch (t.protocol) {
      case 'http': return httpUpload;
      case 'gdrive': return gdrive;
      case 'mega': return megaProto;
      case 'mediafire': return mediafireProto;
      case 'onedrive': return onedriveProto;
      case 'dropbox': return dropboxProto;
      case 'ftp':
      case 'ftps': return ftpProto;
      case 'sftp': return sftpProto;
      case 'webdav': return webdavProto;
      case 's3': return s3Proto;
      case 'seed': return torrentProto;
      default: throw appError('proto.upload_unsupported', { detail: t.protocol, data: { protocol: t.protocol } });
    }
  }

  // ---------- estatísticas ----------

  _addStat(kind, bytes) {
    const day = new Date().toISOString().slice(0, 10);
    this.stats.days[day] = this.stats.days[day] || { down: 0, up: 0 };
    this.stats.days[day][kind === 'upload' ? 'up' : 'down'] += bytes || 0;
    this.stats.totals[kind === 'upload' ? 'up' : 'down'] += bytes || 0;
    this._saveStats();
  }

  _loadStats() {
    try { return JSON.parse(fs.readFileSync(this.statsFile, 'utf8')); }
    catch (_) { return { days: {}, totals: { down: 0, up: 0 } }; }
  }

  _saveStats() {
    try {
      fs.mkdirSync(path.dirname(this.statsFile), { recursive: true });
      fs.writeFileSync(this.statsFile, JSON.stringify(this.stats));
    } catch (_) { /* ignore */ }
  }

  // ---------- persistência ----------

  _changed() { this._dirty = true; }

  _flush() {
    if (!this._dirty) return;
    this._dirty = false;
    this.onUpdate(this.list());
    this._save();
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      // credenciais em target.* são cifradas em repouso (safeStorage)
      fs.writeFileSync(this.stateFile, JSON.stringify(sealObject(this.list()), null, 2));
    } catch (_) { /* ignore */ }
  }

  _load() {
    try {
      const arr = openObject(JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
      for (const t of arr) {
        if (['active', 'queued', 'seeding', 'verifying'].includes(t.status)) t.status = 'paused';
        t.speed = 0;
        this.transfers.set(t.id, t);
      }
    } catch (_) { /* primeiro uso */ }
  }
}

/**
 * Retorna o limite (bytes/s) da janela de agenda ativa para o horário atual,
 * ou null se nenhuma janela cobre o momento. Janelas: [{start:'HH:MM',
 * end:'HH:MM', down: KB, up: KB}] — valores em KB/s (0 = ilimitado naquela janela).
 */
function scheduledLimit(schedule, now, dir) {
  if (!Array.isArray(schedule) || !schedule.length) return null;
  const mins = now.getHours() * 60 + now.getMinutes();
  const inWindow = (w) => {
    const [sh, sm] = String(w.start || '00:00').split(':').map(Number);
    const [eh, em] = String(w.end || '00:00').split(':').map(Number);
    const s = sh * 60 + sm, e = eh * 60 + em;
    return s <= e ? (mins >= s && mins < e) : (mins >= s || mins < e); // cruza a meia-noite
  };
  for (const w of schedule) {
    if (inWindow(w)) {
      const kb = dir === 'up' ? w.up : w.down;
      return (Number(kb) || 0) * 1024; // KB/s -> bytes/s
    }
  }
  return null;
}

function fmtBytesShort(n) {
  if (!n || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
}

function detectProtocol(url) {
  const raw = String(url || '');
  const u = raw.toLowerCase().replace(/\\/g, '/');
  if (u.startsWith('magnet:')) return 'magnet';
  // caminho local Windows/Unix ou URL http(s)/file:// terminando em .torrent
  if (/\.torrent([?#]|$)/i.test(u) || u.endsWith('.torrent')) return 'torrent';
  if (/\.(metalink|meta4)([?#]|$)/i.test(u)) return 'metalink';
  if (/\.m3u8([?#]|$)/.test(u)) return 'hls';
  if (/mega\.(nz|co\.nz)\//.test(u)) return 'mega';
  if (/(drive|docs)\.google\.com/.test(u)) return 'gdrive';
  if (u.startsWith('sftp://')) return 'sftp';
  if (u.startsWith('ftps://')) return 'ftps';
  if (u.startsWith('ftp://')) return 'ftp';
  if (u.startsWith('https://')) return 'https';
  if (u.startsWith('http://')) return 'http';
  throw appError('proto.undetectable', { detail: url, data: { url } });
}

module.exports = TransferManager;
module.exports.categoryFor = categoryFor;
module.exports.CATEGORIES = CATEGORIES;
module.exports.scheduledLimit = scheduledLimit;
