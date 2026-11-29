//! Casca Tauri v2 do Downloads Heaven.
//!
//! Toda a lógica de dados vive no sidecar Node (`binaries/dh-core`), que fala
//! JSON-RPC por stdio. Aqui apenas:
//!   - iniciamos o sidecar e lemos suas linhas (respostas + eventos);
//!   - expomos o comando `core_call(method, params)` para o frontend;
//!   - repassamos os eventos do sidecar para o webview (`app.emit`);
//!   - registramos bandeja, instância única e deep-link (downloadsheaven://).
//!
//! As ações nativas (diálogos, abrir pasta, controles de janela) são feitas no
//! frontend pelos plugins oficiais (dialog/opener/window).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{Emitter, Manager, State};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use tokio::sync::oneshot;

/// Estado compartilhado: escrita no stdin do sidecar + chamadas pendentes.
struct Core {
    child: Mutex<Option<CommandChild>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_id: AtomicU64,
}

impl Core {
    fn new() -> Self {
        Core {
            child: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }
}

/// Mesmo formato de erro do núcleo JS (src/core/errors.js): a ponte do frontend
/// reconstrói código e categoria a partir deste texto, em vez de mostrar uma
/// mensagem crua ao usuário.
fn erro_estruturado(codigo: &str, mensagem: &str) -> String {
    format!(
        "DH_ERR:{}",
        json!({
            "code": codigo,
            "message": mensagem,
            "category": "app",
            "retryable": false,
            "data": {}
        })
    )
}

/// Ponte genérica frontend -> sidecar. Todos os métodos de dados passam aqui.
#[tauri::command]
async fn core_call(
    state: State<'_, Arc<Core>>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    let id = state.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = oneshot::channel();
    state.pending.lock().unwrap().insert(id, tx);

    let line = json!({ "id": id, "method": method, "params": params }).to_string() + "\n";
    {
        let mut guard = state.child.lock().unwrap();
        let child = guard
            .as_mut()
            .ok_or_else(|| erro_estruturado("app.capability_missing", "o núcleo não está em execução"))?;
        child
            .write(line.as_bytes())
            .map_err(|e| erro_estruturado("app.unknown", &format!("falha ao falar com o núcleo: {e}")))?;
    }

    let resp = rx
        .await
        .map_err(|_| erro_estruturado("app.unknown", "o núcleo encerrou antes de responder"))?;
    if let Some(err) = resp.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

/// Repassa uma URL de deep-link / arquivo ao sidecar como novo download.
fn handoff_url(app: &tauri::AppHandle, url: &str) {
    let core = app.state::<Arc<Core>>();
    let id = core.next_id.fetch_add(1, Ordering::SeqCst);
    // downloadsheaven://add?url=... -> extrai o url; senão usa a própria string
    let target = parse_deeplink(url).unwrap_or_else(|| url.to_string());
    let line = json!({ "id": id, "method": "app.handoff", "params": { "url": target } }).to_string() + "\n";
    if let Some(child) = core.child.lock().unwrap().as_mut() {
        let _ = child.write(line.as_bytes());
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn parse_deeplink(url: &str) -> Option<String> {
    let rest = url.strip_prefix("downloadsheaven://")?;
    let q = rest.split_once('?').map(|(_, q)| q).unwrap_or("");
    for kv in q.split('&') {
        if let Some(v) = kv.strip_prefix("url=") {
            return Some(urlencoding_decode(v));
        }
    }
    None
}

fn urlencoding_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
                out.push(bytes[i]);
                i += 1;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Pede ao núcleo que salve o estado e saia; se ele não obedecer a tempo,
/// encerra à força. Sem isso o processo `dh-core` sobrevive ao fechamento da
/// janela, continua ocupando a porta da integração e o usuário vê o aplicativo
/// "que não fecha".
fn encerrar_nucleo(core: &Arc<Core>) {
    let linha = json!({ "id": 0, "method": "app.shutdown", "params": {} }).to_string() + "\n";
    let mut guard = core.child.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        let _ = child.write(linha.as_bytes());
    }
    // um instante para o núcleo gravar o estado das transferências
    std::thread::sleep(std::time::Duration::from_millis(400));
    if let Some(child) = guard.take() {
        let _ = child.kill();
    }
}

pub fn run() {
    let core = Arc::new(Core::new());
    let core_saida = core.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // segundo lançamento: repassa argumentos (deep-link/arquivo) e foca
            for arg in argv.iter().skip(1) {
                if arg.starts_with("downloadsheaven://")
                    || arg.ends_with(".torrent")
                    || arg.ends_with(".metalink")
                    || arg.ends_with(".meta4")
                {
                    handoff_url(app, arg);
                }
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(core.clone())
        .setup(move |app| {
            // pasta de dados do app para o sidecar
            let userdata = app
                .path()
                .app_data_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();

            // inicia o sidecar Node
            let sidecar = app
                .shell()
                .sidecar("dh-core")
                .expect("sidecar dh-core não encontrado")
                .env("DH_USERDATA", userdata);
            let (mut rx, child) = sidecar.spawn().expect("falha ao iniciar o sidecar");
            *core.child.lock().unwrap() = Some(child);

            // deep-link em tempo de execução (macOS/registro)
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        handoff_url(&handle, url.as_str());
                    }
                });
            }

            // loop de leitura das linhas do sidecar (respostas + eventos)
            let app_handle = app.handle().clone();
            let core_reader = core.clone();
            tauri::async_runtime::spawn(async move {
                let mut buf = String::new();
                while let Some(event) = rx.recv().await {
                    if let CommandEvent::Terminated(status) = &event {
                        // o núcleo morreu: libera quem estava esperando resposta
                        // (senão a interface fica travada para sempre) e avisa a tela
                        let pendentes: Vec<_> =
                            core_reader.pending.lock().unwrap().drain().map(|(_, tx)| tx).collect();
                        for tx in pendentes {
                            let _ = tx.send(json!({
                                "error": erro_estruturado("app.unknown", "o núcleo do aplicativo parou")
                            }));
                        }
                        let _ = app_handle.emit("core:down", json!({ "code": status.code }));
                        break;
                    }
                    if let CommandEvent::Stdout(bytes) = event {
                        buf.push_str(&String::from_utf8_lossy(&bytes));
                        while let Some(nl) = buf.find('\n') {
                            let line: String = buf.drain(..=nl).collect();
                            let line = line.trim();
                            if line.is_empty() {
                                continue;
                            }
                            if let Ok(v) = serde_json::from_str::<Value>(line) {
                                if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                                    if let Some(tx) = core_reader.pending.lock().unwrap().remove(&id) {
                                        let _ = tx.send(v);
                                    }
                                } else if let Some(ev) = v.get("event").and_then(|x| x.as_str()) {
                                    let _ = app_handle.emit(ev, v.get("data").cloned());
                                }
                            }
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![core_call])
        .build(tauri::generate_context!())
        .expect("erro ao iniciar o Downloads Heaven");

    app.run(move |_handle, event| {
        // ao sair (última janela fechada, Alt+F4, menu, sinal do sistema),
        // o núcleo vai junto — nada de processo órfão segurando a porta
        if let tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit = event {
            encerrar_nucleo(&core_saida);
        }
    });
}
