'use strict';

/**
 * Erros estruturados do Downloads Heaven.
 *
 * Todo erro que atravessa uma fronteira (IPC, JSON-RPC, HTTP da integração,
 * interface) vira um `AppError` com:
 *
 *   code      identificador estável, ex.: 'net.timeout'  — a interface traduz
 *   category  input | network | http | auth | disk | protocol | integrity |
 *             state | security | app
 *   retryable se vale a pena tentar de novo sozinho (usado no auto-retry)
 *   message   texto em português, legível, usado como último recurso
 *   data      detalhes (url, status, bytes, caminho…) para compor a mensagem
 *
 * `wrap()` converte erros crus (Node, HTTP, bibliotecas) para esse formato —
 * é assim que ENOSPC vira 'disk.no_space' e HTTP 401 vira 'http.unauthorized'.
 */

// ------------------------------------------------------------------ catálogo

const CATALOG = {
  // entrada do usuário / chamador
  'input.url_missing':      { category: 'input', retryable: false, message: 'URL vazia' },
  'input.url_invalid':      { category: 'input', retryable: false, message: 'URL inválida' },
  'input.url_unsupported':  { category: 'input', retryable: false, message: 'Endereço não suportado' },
  'input.page_invalid':     { category: 'input', retryable: false, message: 'Só é possível varrer páginas HTTP/HTTPS' },
  'input.page_missing':     { category: 'input', retryable: false, message: 'URL da página ausente' },
  'input.file_missing':     { category: 'input', retryable: false, message: 'Arquivo não encontrado' },
  'input.no_files':         { category: 'input', retryable: false, message: 'Selecione ao menos um arquivo' },
  'input.batch_empty':      { category: 'input', retryable: false, message: 'Nenhum link válido na lista' },
  'input.field_required':   { category: 'input', retryable: false, message: 'Preencha os campos obrigatórios' },
  'input.regex_invalid':    { category: 'input', retryable: false, message: 'Expressão regular inválida' },

  // rede
  'net.dns':                { category: 'network', retryable: true,  message: 'Servidor não encontrado (falha de DNS)' },
  'net.refused':            { category: 'network', retryable: true,  message: 'Conexão recusada pelo servidor' },
  'net.reset':              { category: 'network', retryable: true,  message: 'Conexão interrompida pelo servidor' },
  'net.timeout':            { category: 'network', retryable: true,  message: 'Tempo de conexão esgotado' },
  'net.tls':                { category: 'network', retryable: false, message: 'Falha no certificado TLS do servidor' },
  'net.redirect_loop':      { category: 'network', retryable: false, message: 'Excesso de redirecionamentos' },
  'net.proxy_invalid':      { category: 'network', retryable: false, message: 'Proxy inválido' },
  'net.offline':            { category: 'network', retryable: true,  message: 'Sem conexão de rede' },

  // respostas HTTP
  'http.unauthorized':      { category: 'http', retryable: false, message: 'Acesso negado: é preciso autenticação (HTTP 401)' },
  'http.forbidden':         { category: 'http', retryable: false, message: 'Acesso proibido pelo servidor (HTTP 403)' },
  'http.not_found':         { category: 'http', retryable: false, message: 'Arquivo não encontrado no servidor (HTTP 404)' },
  'http.client_error':      { category: 'http', retryable: false, message: 'O servidor recusou o pedido' },
  'http.server_error':      { category: 'http', retryable: true,  message: 'Falha no servidor' },
  'http.range_unsupported': { category: 'http', retryable: false, message: 'Servidor sem suporte a download segmentado (Range)' },

  // credenciais / nuvens
  'auth.not_connected':     { category: 'auth', retryable: false, message: 'Serviço não conectado' },
  'auth.missing_config':    { category: 'auth', retryable: false, message: 'Credenciais do serviço não configuradas' },
  'auth.denied':            { category: 'auth', retryable: false, message: 'Autorização negada pelo usuário' },
  'auth.expired':           { category: 'auth', retryable: false, message: 'Sessão expirada: reconecte o serviço' },

  // disco
  'disk.no_space':          { category: 'disk', retryable: false, message: 'Espaço em disco insuficiente' },
  'disk.permission':        { category: 'disk', retryable: false, message: 'Sem permissão para gravar no destino' },
  'disk.not_found':         { category: 'disk', retryable: false, message: 'Pasta de destino inexistente' },
  'disk.write_failed':      { category: 'disk', retryable: false, message: 'Falha ao gravar o arquivo' },
  'disk.too_many_files':    { category: 'disk', retryable: true,  message: 'Muitos arquivos abertos: reduza as conexões simultâneas' },

  // protocolo
  'proto.unsupported':      { category: 'protocol', retryable: false, message: 'Protocolo não suportado' },
  'proto.upload_unsupported': { category: 'protocol', retryable: false, message: 'Protocolo de upload não suportado' },
  'proto.undetectable':     { category: 'protocol', retryable: false, message: 'Não foi possível detectar o protocolo do endereço' },

  // integridade
  'integrity.checksum':     { category: 'integrity', retryable: false, message: 'Checksum não confere' },

  // estado da fila
  'state.canceled':         { category: 'state', retryable: false, message: 'Transferência cancelada' },
  'state.interrupted':      { category: 'state', retryable: false, message: 'Transferência interrompida' },
  'state.not_found':        { category: 'state', retryable: false, message: 'Transferência não encontrada' },
  'state.duplicate':        { category: 'state', retryable: false, message: 'URL já está na fila' },

  // segurança da integração local
  'sec.origin_denied':      { category: 'security', retryable: false, message: 'Origem não autorizada (use a extensão ou configure o token)' },
  'sec.token_invalid':      { category: 'security', retryable: false, message: 'Token inválido' },
  'sec.body_too_large':     { category: 'security', retryable: false, message: 'Corpo da requisição grande demais' },

  // genéricos
  'app.method_unknown':     { category: 'app', retryable: false, message: 'Método desconhecido' },
  'app.route_unknown':      { category: 'app', retryable: false, message: 'Rota não encontrada' },
  'app.capability_missing': { category: 'app', retryable: false, message: 'Recurso indisponível nesta versão' },
  'app.unknown':            { category: 'app', retryable: false, message: 'Falha inesperada' }
};

class AppError extends Error {
  /**
   * @param {string} code  chave do catálogo (ou livre, cai em 'app.unknown')
   * @param {{message?:string, data?:object, cause?:Error, retryable?:boolean}} [opts]
   */
  constructor(code, opts = {}) {
    const spec = CATALOG[code] || CATALOG['app.unknown'];
    super(opts.message || spec.message);
    this.name = 'AppError';
    this.code = CATALOG[code] ? code : 'app.unknown';
    this.category = spec.category;
    this.retryable = opts.retryable != null ? Boolean(opts.retryable) : spec.retryable;
    this.data = opts.data || {};
    if (opts.cause) this.cause = opts.cause;
  }

  /** Formato que atravessa IPC/RPC/HTTP. */
  toJSON() {
    return { code: this.code, message: this.message, category: this.category, retryable: this.retryable, data: this.data };
  }

  /** Texto pronto para log/legado (a interface prefere o código). */
  toString() { return this.message; }
}

const isAppError = (e) => Boolean(e) && e.name === 'AppError' && typeof e.code === 'string';

/** Cria um AppError, opcionalmente completando a mensagem com um detalhe. */
function appError(code, opts = {}) {
  const e = new AppError(code, opts);
  if (!opts.message && opts.detail) e.message = `${e.message}: ${opts.detail}`;
  return e;
}

/** Atalho para lançar. */
function fail(code, opts) { throw appError(code, opts); }

// ------------------------------------------------------- mapeamento de erros

const SYSCALL = {
  ENOTFOUND: 'net.dns', EAI_AGAIN: 'net.dns',
  ECONNREFUSED: 'net.refused',
  ECONNRESET: 'net.reset', EPIPE: 'net.reset', ECONNABORTED: 'net.reset',
  ETIMEDOUT: 'net.timeout', ESOCKETTIMEDOUT: 'net.timeout',
  ENETUNREACH: 'net.offline', EHOSTUNREACH: 'net.offline', ENETDOWN: 'net.offline',
  ENOSPC: 'disk.no_space', EDQUOT: 'disk.no_space',
  EACCES: 'disk.permission', EPERM: 'disk.permission', EROFS: 'disk.permission',
  ENOENT: 'disk.not_found', EISDIR: 'disk.write_failed', ENOTDIR: 'disk.write_failed',
  EMFILE: 'disk.too_many_files', ENFILE: 'disk.too_many_files'
};

// padrões que aparecem em mensagens de bibliotecas de terceiros
const PATTERNS = [
  [/certificate|self.signed|CERT_|TLS|SSL/i, 'net.tls'],
  [/excesso de redirecionamentos|too many redirects/i, 'net.redirect_loop'],
  [/proxy inválido|invalid proxy/i, 'net.proxy_invalid'],
  [/socket hang up|aborted/i, 'net.reset'],
  [/timed? ?out|tempo esgotado/i, 'net.timeout'],
  [/sem suporte a range/i, 'http.range_unsupported'],
  [/espaço.*insuficiente|insufficient space/i, 'disk.no_space'],
  [/checksum/i, 'integrity.checksum'],
  [/interrompid/i, 'state.interrupted'],
  [/cancelad/i, 'state.canceled'],
  [/não suportado|not supported/i, 'proto.unsupported'],
  [/não conectado|not connected|conecte o/i, 'auth.not_connected'],
  [/client ?id|client ?secret|app key|credenci/i, 'auth.missing_config'],
  [/token (inválido|expirado)|invalid_grant|unauthorized/i, 'auth.expired']
];

/** Código HTTP -> código do catálogo. */
function fromHttpStatus(status) {
  const s = Number(status) || 0;
  if (s === 401) return 'http.unauthorized';
  if (s === 403) return 'http.forbidden';
  if (s === 404 || s === 410) return 'http.not_found';
  if (s === 408 || s === 429) return 'net.timeout';
  if (s >= 500) return 'http.server_error';
  if (s >= 400) return 'http.client_error';
  return null;
}

/**
 * Converte qualquer erro em AppError, deduzindo o código a partir de
 * `err.code` (syscall), do status HTTP embutido na mensagem, ou de padrões
 * conhecidos. Um AppError entra e sai inalterado.
 *
 * @param {any} err
 * @param {string} [fallback='app.unknown']
 * @param {object} [data] detalhes extras (url, id, path…)
 */
function wrap(err, fallback = 'app.unknown', data = {}) {
  if (isAppError(err)) {
    if (data && Object.keys(data).length) err.data = { ...err.data, ...data };
    return err;
  }
  const message = String((err && err.message) || err || '').trim();
  const sys = err && err.code && SYSCALL[err.code];
  if (sys) return new AppError(sys, { message: message || undefined, data: { ...data, syscall: err.code }, cause: err });

  const httpM = /\bHTTP (\d{3})\b/.exec(message);
  if (httpM) {
    const code = fromHttpStatus(httpM[1]);
    if (code) return new AppError(code, { data: { ...data, status: Number(httpM[1]) }, cause: err });
  }
  for (const [re, code] of PATTERNS) {
    if (re.test(message)) return new AppError(code, { message: message || undefined, data, cause: err });
  }
  return new AppError(CATALOG[fallback] ? fallback : 'app.unknown', {
    message: message || undefined, data, cause: err
  });
}

/** Objeto simples pronto para serializar (aceita erro cru). */
function serialize(err, fallback) { return wrap(err, fallback).toJSON(); }

/** Reconstrói um AppError a partir do objeto que veio pela ponte. */
function deserialize(obj) {
  if (!obj) return new AppError('app.unknown');
  if (typeof obj === 'string') {
    // compatibilidade: mensagem crua (versões antigas / erros de transporte)
    try { return deserialize(JSON.parse(obj)); } catch (_) { return wrap(new Error(obj)); }
  }
  const e = new AppError(obj.code || 'app.unknown', { message: obj.message, data: obj.data, retryable: obj.retryable });
  return e;
}

/** A falha merece nova tentativa automática? */
function isRetryable(err) { return wrap(err).retryable; }

// ------------------------------------------------------- transporte na ponte
//
// IPC do Electron e o comando do Tauri só carregam **texto** de erro. Para não
// perder o código, o texto transportado é o JSON do erro com um prefixo que o
// identifica; quem recebe usa fromWire() e volta a ter o objeto estruturado.
// Mensagens antigas/estranhas passam intactas como 'app.unknown'.

const WIRE_PREFIX = 'DH_ERR:';

/** Erro -> texto transportável. */
function toWire(err, fallback) { return WIRE_PREFIX + JSON.stringify(serialize(err, fallback)); }

/** Texto recebido -> objeto {code, message, category, retryable, data}. */
function fromWire(text) {
  const raw = typeof text === 'string' ? text : String((text && text.message) || text || '');
  const i = raw.indexOf(WIRE_PREFIX);
  if (i >= 0) {
    const json = raw.slice(i + WIRE_PREFIX.length).trim();
    try { return deserialize(JSON.parse(json)).toJSON(); } catch (_) { /* cai no genérico */ }
  }
  return wrap(new Error(raw.replace(/^Error:\s*/, '')), 'app.unknown').toJSON();
}

module.exports = {
  AppError, CATALOG, appError, fail, wrap, serialize, deserialize,
  isAppError, isRetryable, fromHttpStatus, toWire, fromWire, WIRE_PREFIX,
  codes: Object.keys(CATALOG)
};
