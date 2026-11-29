# Auditoria de segurança — Downloads Heaven

Revisão white-box + testes de estresse/fuzzing do código do aplicativo.
Todas as verificações automatizadas ficam em `security-test.js` (56 checagens
somando todas as suítes; 9 específicas de segurança/estresse).

## Vulnerabilidades encontradas e corrigidas

| # | Severidade | Vulnerabilidade | Correção |
|---|---|---|---|
| 1 | **Alta** | **Path traversal** — o nome do arquivo vinha de fontes não confiáveis (`Content-Disposition`, `@name` do Metalink, API do Google Drive/Mega, caminhos remotos SFTP/FTP) e ia direto para `path.join(destDir, nome)`. Um servidor malicioso podia gravar fora da pasta de download (ex.: `filename="../../../../etc/cron.d/x"`) → escrita arbitrária de arquivos / potencial RCE. | Novo módulo `safe-path.js` (`safeName`/`safeJoin`) aplicado em **todos** os handlers: remove componentes de diretório, `..`, bytes de controle/NUL, caracteres inválidos, nomes reservados do Windows; `safeJoin` valida (defesa em profundidade) que o caminho final permanece dentro de `destDir`. |
| 2 | **Média** | **Injeção de comando** — a ação pós-download "executar comando" substituía `{name}`/`{path}` (nome vindo do servidor) direto na string do shell. Um nome como `` `; rm -rf ~` `` executava comandos arbitrários. | Os valores substituídos são **shell-quoted** (`'…'` no POSIX com escape da aspa; `"…"` no Windows com neutralização de `%`) antes de ir ao shell. |
| 3 | **Baixa** | **DoS por decode malformado** — `decodeURIComponent` no nome do arquivo lançava `URIError` em sequências `%` inválidas, derrubando o download. | `safeDecode` captura a exceção e usa o valor bruto. |
| 4 | **Baixa** | **HLS com esquema arbitrário** — segmentos de playlist com `file://`/outros esquemas. | `absUrl` só aceita `http`/`https`; demais esquemas são rejeitados. |
| 5 | **Bug próprio (fuzzing)** | O sanitizador retornava `"."` para entradas como `" . "` (a remoção de pontos ocorria antes do `trim`). | Reordenado (`trim` antes) + guarda final para `""`/`"."`/`".."`. |

## Reforços de configuração (hardening)

- **CSP** endurecida: `script-src 'self'` (sem `unsafe-inline` → **XSS por script bloqueado**), `object-src 'none'`, `base-uri 'none'`, `connect-src 'self'`. `'unsafe-inline'` permitido **apenas** para estilos (não é vetor de execução).
- **Electron**: `contextIsolation: true`, `nodeIntegration: false`, **`sandbox: true`**, `webSecurity: true`. O preload expõe somente uma lista fixa de canais IPC via `contextBridge`.
- **Credenciais cifradas em repouso** (`safeStorage`/DPAPI) tanto nas configurações quanto no estado das transferências.
- **XSS no renderer**: todo dado dinâmico (nome, URL, host, magnet, infohash) passa por `esc()` antes de ir ao `innerHTML`.
- **XXE**: `fast-xml-parser` não resolve entidades externas por padrão (Metalink e MediaFire).

## Cobertura de testes de segurança/estresse

1. Path traversal via `Content-Disposition` bloqueado ponta-a-ponta (download real).
2. Path traversal via nome do Metalink bloqueado no join.
3. Injeção de comando via nome (aspas, `$()`, backticks) bloqueada.
4. **Fuzzing**: 20.000 nomes hostis → 0 exceções, 0 escapes, 0 vazios.
5. **Fuzzing**: 5.000 playlists HLS + 3.000 XML Metalink aleatórios → sem crash não tratado.
6. Percent-encoding malformado não derruba o download.
7. HLS rejeita `file://`.
8. **Estresse**: 300 transferências sob caos de pause/resume/cancel → sem crash, sem corrupção de contador.
9. Erros de rede/protocolo viram estado `error` (sem crash do processo).

## Dependência transitiva `ip` (GHSA-2p57-rm9w-gvfp) — corrigida via patch

`npm audit` reporta a vulnerabilidade de SSRF (`ip.isPublic` classifica
incorretamente endereços) no pacote `ip@2.0.1`, puxado transitivamente por
`webtorrent → torrent-discovery → bittorrent-tracker`.

**Análise (white-box):**
- A função vulnerável **`isPublic`/`isPrivate` não é chamada por ninguém** na
  árvore de dependências instalada (`grep` por `.isPublic(`/`.isPrivate(` em
  todo o `node_modules` → vazio). O único uso de `ip` é `ipLib.toString()` em
  `bittorrent-tracker/lib/server/parse-udp.js` — código do **servidor** de
  tracker, que um **cliente** de download nunca executa. Ou seja, a falha é
  **inalcançável** no fluxo do Downloads Heaven.

**Correção aplicada (defesa em profundidade):**
- Mesmo sendo inalcançável, o código de `ip.isPrivate` foi **corrigido** via
  `patch-package` (`patches/ip+2.0.1.patch`, reaplicado automaticamente no
  `postinstall`). A classificação passou a usar **faixas numéricas** (cobrindo
  loopback `127/8`, CGNAT `100.64/10`, `10/8`, `172.16/12`, `192.168/16`,
  link-local, IPv4-mapeado, etc.) em vez de regex frágil — fechando os casos
  que vazavam (`127.1`, `100.64.0.1`…). Validado por teste (22 casos).
- A função `ipLib.toString()` (a única realmente usada) **não foi tocada** →
  o fluxo de download de torrent permanece idêntico.

**Sobre o relatório do `npm audit`:** ele compara por **número de versão**
(o advisory é `<=2.0.1`), então continua listando o `ip@2.0.1` mesmo com o
código já corrigido — é um falso-positivo baseado em versão. Para um exit
verde em CI, use um allowlist (`audit-ci`/`better-npm-audit`) ou um override
vendorizado com versão `2.0.2`. Não forçamos `npm audit fix --force` porque
ele rebaixa o `webtorrent` para `0.7.3` (quebra funcionalidades de BitTorrent).
