//! Integration tests for custom provider request headers (`api-keys/provider-headers.toml`).
#![allow(clippy::disallowed_methods)]

use std::sync::{Arc, Mutex};

use anyhow::Result;
use river_pilot_core::{
    action::Actor,
    app::{Core, Events, Install, NoopPlatform, State, check_provider},
    config::{load, patch_file, provider_headers_path},
    providers::RoutedClient,
    session,
    store::Store,
};
use river_pilot_harness::{ResponsesClient, item::Item, responses::Request};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

type CapturedRequest = (String, Vec<(String, String)>);

struct NoopEvents;
impl Events for NoopEvents {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

fn write_headers(cfg_path: &std::path::Path, content: &str) -> Result<std::path::PathBuf> {
    let path = provider_headers_path(cfg_path);
    if let Some(parent) = path.parent() {
        fs_err::create_dir_all(parent)?;
    }
    fs_err::write(&path, content)?;
    Ok(path)
}

fn make_core(dir: &tempfile::TempDir, cfg: river_pilot_core::config::Config) -> Result<Core> {
    let root = dir.path().join("state");
    fs_err::create_dir_all(&root)?;
    let install = Install {
        root: root.clone(),
        resource_dir: root.clone(),
        system_config_dir: root.clone(),
        version: "test".to_owned(),
    };
    let state = Arc::new(State::new(install, Store::open(&root)?, cfg, None)?);
    Ok(Core::new(
        state,
        Arc::new(NoopEvents),
        Arc::new(NoopPlatform),
    ))
}

fn chat_request(model: &str) -> Request {
    Request {
        model: model.into(),
        instructions: String::new(),
        input: vec![Item::user_text("hi")],
        tools: Vec::new(),
        effort: None,
        thread: None,
        tools_read_only: false,
        force_tools_none: false,
        web_search: None,
    }
}

/// Multi-API mock server requiring `required_header: required_value` on every
/// request across all four wire APIs (`chat`, `responses`, `messages`,
/// `interactions`) plus custom `models.url`.
async fn start_multi_api_server(
    required_header: &'static str,
    required_value: &'static str,
) -> Result<(String, Arc<Mutex<Vec<CapturedRequest>>>)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let seen: Arc<Mutex<Vec<CapturedRequest>>> = Arc::default();
    let seen_clone = seen.clone();

    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let seen = seen_clone.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let header_end = loop {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => {
                            raw.extend_from_slice(&buf[..n]);
                            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                break pos;
                            }
                        }
                    }
                };
                let head = String::from_utf8_lossy(&raw[..header_end]).into_owned();
                let mut lines = head.lines();
                let req_line = lines.next().unwrap_or_default().to_owned();
                let headers: Vec<(String, String)> = lines
                    .filter_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        Some((k.trim().to_ascii_lowercase(), v.trim().to_owned()))
                    })
                    .collect();
                let content_len: usize = headers
                    .iter()
                    .find(|(k, _)| k == "content-length")
                    .and_then(|(_, v)| v.parse().ok())
                    .unwrap_or(0);
                while raw.len() < header_end + 4 + content_len {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => raw.extend_from_slice(&buf[..n]),
                    }
                }
                seen.lock()
                    .unwrap()
                    .push((req_line.clone(), headers.clone()));

                let has_required = headers
                    .iter()
                    .any(|(k, v)| k == required_header && v == required_value);
                let reply = if !has_required {
                    let body = format!(
                        r#"{{"error":{{"message":"Request is missing {required_header}"}}}}"#
                    );
                    format!(
                        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else if req_line.starts_with("GET ") && req_line.contains("/models") {
                    let body = if req_line.starts_with("GET /inter/") {
                        r#"{"models":[{"name":"models/inter-m1","supportedGenerationMethods":["generateContent"]}]}"#
                    } else {
                        r#"{"data":[{"id":"m1","owned_by":"custom"}]}"#
                    };
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else if req_line.starts_with("POST /chat/") {
                    let sse = concat!(
                        "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",",
                        "\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"},\"finish_reason\":null}]}\n\n",
                        "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",",
                        "\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                        "data: [DONE]\n\n"
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                        sse.len()
                    )
                } else if req_line.starts_with("POST /resp/") {
                    let sse = concat!(
                        "event: response.output_item.done\n",
                        "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"message\",\"id\":\"msg1\",\"role\":\"assistant\",",
                        "\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}}\n\n",
                        "event: response.completed\n",
                        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"status\":\"completed\",",
                        "\"usage\":{\"input_tokens\":5,\"output_tokens\":2}}}\n\n"
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                        sse.len()
                    )
                } else if req_line.starts_with("POST /msg/") {
                    let sse = concat!(
                        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m1\",\"usage\":{\"input_tokens\":5,\"output_tokens\":1}}}\n\n",
                        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\n",
                        "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
                        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                        sse.len()
                    )
                } else if req_line.starts_with("POST /inter/") {
                    let sse = concat!(
                        "data: {\"event_type\":\"interaction.created\",\"interaction\":{\"id\":\"i1\"}}\n\n",
                        "data: {\"event_type\":\"step.start\",\"index\":0,\"step\":{\"type\":\"model_output\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}\n\n",
                        "data: {\"event_type\":\"step.stop\",\"index\":0}\n\n",
                        "data: {\"event_type\":\"interaction.completed\",\"interaction\":{\"id\":\"i1\",\"status\":\"completed\",\"usage\":{\"total_input_tokens\":5,\"total_output_tokens\":2}}}\n\n"
                    );
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                        sse.len()
                    )
                } else {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_owned()
                };
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });

    Ok((format!("http://{addr}"), seen))
}

#[tokio::test(flavor = "multi_thread")]
async fn custom_headers_sent_on_all_four_wire_apis_and_models_url() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg_dir = dir.path().join("config");
    fs_err::create_dir_all(&cfg_dir)?;
    let cfg_path = cfg_dir.join("config.toml");
    let (origin, seen) = start_multi_api_server("x-opencode-session", "river-pilot").await?;

    fs_err::write(
        &cfg_path,
        format!(
            r#"
[[providers]]
id = "p-chat"
preset = "custom"
api = "chat"
baseUrl = "{origin}/chat/v1"
credential = "none"

[[providers]]
id = "p-resp"
preset = "custom"
api = "responses"
baseUrl = "{origin}/resp/v1"
credential = "none"

[[providers]]
id = "p-msg"
preset = "custom"
api = "messages"
baseUrl = "{origin}/msg/v1"
credential = "none"

[[providers]]
id = "p-inter"
preset = "custom"
api = "interactions"
baseUrl = "{origin}/inter/v1beta"
credential = "none"

[[providers]]
id = "p-models-url"
preset = "custom"
api = "chat"
baseUrl = "{origin}/chat/v1"
credential = "none"
[providers.models]
url = "{origin}/custom-models/models"
"#
        ),
    )?;
    write_headers(
        &cfg_path,
        &format!(
            r#"
[providers.p-chat]
origin = "{origin}"
[providers.p-chat.headers]
x-opencode-session = "river-pilot"

[providers.p-resp]
origin = "{origin}"
[providers.p-resp.headers]
x-opencode-session = "river-pilot"

[providers.p-msg]
origin = "{origin}"
[providers.p-msg.headers]
x-opencode-session = "river-pilot"

[providers.p-inter]
origin = "{origin}"
[providers.p-inter.headers]
x-opencode-session = "river-pilot"

[providers.p-models-url]
origin = "{origin}"
[providers.p-models-url.headers]
x-opencode-session = "river-pilot"
"#
        ),
    )?;

    let cfg = load(&cfg_path)?;
    let core = make_core(&dir, cfg.clone())?;
    let routed = RoutedClient::new(core.clone());

    for (idx, model_ref) in [
        (0, "p-chat/m1"),
        (1, "p-resp/m1"),
        (2, "p-msg/m1"),
        (3, "p-inter/inter-m1"),
    ] {
        let models = core.state.catalog.models(&cfg.providers[idx], true).await?;
        assert!(!models.is_empty(), "empty model list for {model_ref}");
        let (tx, _rx) = tokio::sync::mpsc::channel(16);
        let done = routed.stream(&chat_request(model_ref), tx).await?;
        assert!(!done.items.is_empty(), "empty reply for {model_ref}");
    }

    // Custom models.url also receives headers.
    let models = core.state.catalog.models(&cfg.providers[4], true).await?;
    assert_eq!(models.len(), 1);

    let recorded = seen.lock().unwrap().clone();
    assert!(
        recorded.len() >= 9,
        "expected listings + completions across all 4 wire APIs + models.url, got {}",
        recorded.len()
    );
    for (req_line, headers) in &recorded {
        assert!(
            headers
                .iter()
                .any(|(k, v)| k == "x-opencode-session" && v == "river-pilot"),
            "missing header on {req_line}: {headers:?}"
        );
    }

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn protected_headers_unknown_providers_and_presets_are_refused() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg_path = dir.path().join("config.toml");
    fs_err::write(
        &cfg_path,
        r#"
[[providers]]
id = "custom-gw"
preset = "custom"
api = "chat"
baseUrl = "http://127.0.0.1:9/v1"
credential = "none"

[[providers]]
id = "openai"
preset = "openai"
api = "responses"
baseUrl = "https://api.openai.com/v1"
credential = "none"
"#,
    )?;

    let secret = "super-secret-value-42";
    for bad_toml in [
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nAuthorization = \"Bearer {secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-api-key = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-goog-api-key = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nanthropic-version = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-river-pilot-trace = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nHost = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\n\"x-bad\\n\" = \"{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-custom = \"sëcret-{secret}\"\n"
        ),
        format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nX-Dup = \"{secret}\"\nx-dup = \"{secret}\"\n"
        ),
        format!(
            "[providers.does-not-exist]\norigin = \"http://127.0.0.1:9\"\n[providers.does-not-exist.headers]\nAuthorization = \"Bearer {secret}\"\n"
        ),
        format!(
            "[providers.openai]\norigin = \"https://api.openai.com\"\n[providers.openai.headers]\nx-tenant = \"{secret}\"\n"
        ),
        format!("[providers.custom-gw\nx-tenant = \"{secret}\""),
    ] {
        write_headers(&cfg_path, &bad_toml)?;
        let err = load(&cfg_path).unwrap_err();
        let text = format!("{err:#}");
        assert!(
            !text.contains(secret),
            "load error leaked secret value for {bad_toml:?}: {text}"
        );
    }

    // Valid headers for an unknown provider ID warn-and-skip so removing a custom
    // provider through Settings (patch_file) succeeds cleanly even before editing
    // api-keys/provider-headers.toml.
    write_headers(
        &cfg_path,
        "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-tenant = \"active\"\n\
         [providers.stale-id]\norigin = \"http://127.0.0.1:9\"\n[providers.stale-id.headers]\nx-tenant = \"stale\"\n",
    )?;
    let loaded = load(&cfg_path)?;
    assert!(!loaded.providers[0].headers.is_empty());
    let after_remove = patch_file(
        &cfg_path,
        json!({
            "providers": [{
                "id": "openai",
                "preset": "openai",
                "api": "responses",
                "baseUrl": "https://api.openai.com/v1",
                "credential": "none",
            }]
        }),
    )?;
    assert_eq!(after_remove.providers.len(), 1);
    assert_eq!(after_remove.providers[0].id, "openai");

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn check_provider_does_not_forward_headers_to_changed_origin_or_models_url() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg_path = dir.path().join("config.toml");
    let (origin_a, seen_a) = start_multi_api_server("x-tenant", "secret-tenant").await?;
    let (origin_b, seen_b) = start_multi_api_server("x-tenant", "secret-tenant").await?;

    fs_err::write(
        &cfg_path,
        format!(
            r#"
[[providers]]
id = "custom-gw"
preset = "custom"
api = "chat"
baseUrl = "{origin_a}/chat/v1"
credential = "none"
"#
        ),
    )?;
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"{origin_a}\"\n[providers.custom-gw.headers]\nx-tenant = \"secret-tenant\"\n"
        ),
    )?;

    let cfg = load(&cfg_path)?;
    let core = make_core(&dir, cfg.clone())?;

    // Same origin -> saved headers ARE forwarded and listing succeeds.
    let same = check_provider(
        &cfg,
        &core.state.catalog,
        json!({
            "id": "custom-gw",
            "preset": "custom",
            "api": "chat",
            "baseUrl": format!("{origin_a}/chat/v1"),
            "credential": "none",
        }),
    )
    .await?;
    assert_eq!(same["models"], json!(["m1"]), "{same}");
    assert!(!seen_a.lock().unwrap().is_empty());

    // Different baseUrl origin -> saved headers MUST NOT be forwarded.
    let diff_base = check_provider(
        &cfg,
        &core.state.catalog,
        json!({
            "id": "custom-gw",
            "preset": "custom",
            "api": "chat",
            "baseUrl": format!("{origin_b}/chat/v1"),
            "credential": "none",
        }),
    )
    .await?;
    assert!(diff_base.get("error").is_some(), "{diff_base}");
    for (_, headers) in seen_b.lock().unwrap().iter() {
        assert!(
            !headers.iter().any(|(k, _)| k == "x-tenant"),
            "saved header leaked to different baseUrl origin: {headers:?}"
        );
    }

    // Same baseUrl origin but different models.url origin -> saved headers MUST NOT be forwarded.
    seen_b.lock().unwrap().clear();
    let diff_models_url = check_provider(
        &cfg,
        &core.state.catalog,
        json!({
            "id": "custom-gw",
            "preset": "custom",
            "api": "chat",
            "baseUrl": format!("{origin_a}/chat/v1"),
            "credential": "none",
            "models": { "url": format!("{origin_b}/custom/models") },
        }),
    )
    .await?;
    assert!(diff_models_url.get("error").is_some(), "{diff_models_url}");
    for (_, headers) in seen_b.lock().unwrap().iter() {
        assert!(
            !headers.iter().any(|(k, _)| k == "x-tenant"),
            "saved header leaked to different models.url origin: {headers:?}"
        );
    }

    // check_provider scrubs echoed header secrets without corrupting HTTP 401 or
    // recursively mangling `[header]` when short headers (`1`, `e`) are configured.
    let echo_secret = "echo-secret-99";
    let echo_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let echo_addr = echo_listener.local_addr()?;
    tokio::spawn(async move {
        if let Ok((mut stream, _)) = echo_listener.accept().await {
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) | Err(_) => return,
                    Ok(n) => {
                        raw.extend_from_slice(&buf[..n]);
                        if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            let body = format!(r#"{{"error":{{"message":"denied {echo_secret} e 1"}}}}"#);
            let reply = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    fs_err::write(
        &cfg_path,
        format!(
            r#"
[[providers]]
id = "echo-gw"
preset = "custom"
api = "chat"
baseUrl = "http://{echo_addr}/v1"
credential = "none"
"#
        ),
    )?;
    write_headers(
        &cfg_path,
        &format!(
            "[providers.echo-gw]\norigin = \"http://{echo_addr}\"\n[providers.echo-gw.headers]\nx-secret = \"{echo_secret}\"\nx-ver = \"1\"\nx-e = \"e\"\n"
        ),
    )?;
    let echo_cfg = load(&cfg_path)?;
    let echo_core = make_core(&dir, echo_cfg.clone())?;
    let checked = check_provider(
        &echo_cfg,
        &echo_core.state.catalog,
        json!({
            "id": "echo-gw",
            "preset": "custom",
            "api": "chat",
            "baseUrl": format!("http://{echo_addr}/v1"),
            "credential": "none",
        }),
    )
    .await?;
    let err_msg = checked["error"].as_str().expect("401 check error");
    assert!(
        err_msg.starts_with("models: HTTP 401 Unauthorized: "),
        "HTTP 401 prefix must stay intact: {err_msg}"
    );
    assert!(!err_msg.contains(echo_secret), "secret leaked: {err_msg}");
    assert!(
        err_msg.contains("[header]") && !err_msg.contains("[h[header]"),
        "placeholders must not be recursively mangled: {err_msg}"
    );

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn cache_refreshes_on_header_change_and_secrets_stay_hidden() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg_path = dir.path().join("config.toml");
    let secret_v1 = "secret-v1-alpha";
    let secret_v2 = "secret-v2-beta";

    fs_err::write(
        &cfg_path,
        r#"
[[providers]]
id = "custom-gw"
preset = "custom"
api = "chat"
baseUrl = "http://127.0.0.1:9/v1"
credential = "none"
"#,
    )?;
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-tenant = \"{secret_v1}\"\n"
        ),
    )?;

    let cfg1 = load(&cfg_path)?;
    assert!(
        cfg1.for_clients()?["providers"][0]["headersId"]
            .as_str()
            .is_some(),
        "for_clients must emit opaque headersId"
    );
    let core = make_core(&dir, cfg1.clone())?;
    let shown1 =
        session::handle(&core, Actor::User, session::Request::Snapshot).await?["config"].clone();
    assert!(!shown1.to_string().contains(secret_v1));
    assert!(!format!("{:?}", cfg1.providers[0]).contains(secret_v1));
    let id1 = shown1["providers"][0]["headersId"]
        .as_str()
        .expect("snapshot config must emit opaque headersId")
        .to_owned();

    // Rotate header -> headersId changes so clients refresh cached model listings.
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"http://127.0.0.1:9\"\n[providers.custom-gw.headers]\nx-tenant = \"{secret_v2}\"\n"
        ),
    )?;
    let cfg2 = load(&cfg_path)?;
    *core.state.config.lock() = cfg2;
    let shown2 =
        session::handle(&core, Actor::User, session::Request::Snapshot).await?["config"].clone();
    assert!(!shown2.to_string().contains(secret_v2));
    let id2 = shown2["providers"][0]["headersId"]
        .as_str()
        .expect("rotated headersId")
        .to_owned();
    assert_ne!(id1, id2, "rotating headers must change headersId");

    // Settings UI save echoing headersId strips it and preserves api-keys/provider-headers.toml.
    let patched = patch_file(
        &cfg_path,
        json!({
            "providers": [{
                "id": "custom-gw",
                "preset": "custom",
                "api": "chat",
                "baseUrl": "http://127.0.0.1:9/v1",
                "credential": "none",
                "headersId": id2,
            }]
        }),
    )?;
    let saved_toml = fs_err::read_to_string(&cfg_path)?;
    assert!(!saved_toml.contains("headersId") && !saved_toml.contains(secret_v2));
    *core.state.config.lock() = patched;
    let shown3 =
        session::handle(&core, Actor::User, session::Request::Snapshot).await?["config"].clone();
    assert_eq!(
        shown3["providers"][0]["headersId"].as_str(),
        Some(id2.as_str())
    );

    // Live Catalog listing cache refreshes when api-keys/provider-headers.toml changes.
    let (origin, seen) = start_multi_api_server("x-tenant", "live-v2").await?;
    fs_err::write(
        &cfg_path,
        format!(
            r#"
[[providers]]
id = "custom-gw"
preset = "custom"
api = "chat"
baseUrl = "{origin}/chat/v1"
credential = "none"
"#
        ),
    )?;
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"{origin}\"\n[providers.custom-gw.headers]\nx-tenant = \"live-v1\"\n"
        ),
    )?;
    let cfg_v1 = load(&cfg_path)?;
    let core_live = make_core(&dir, cfg_v1.clone())?;
    assert!(
        core_live
            .state
            .catalog
            .models(&cfg_v1.providers[0], false)
            .await
            .is_err()
    );
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"{origin}\"\n[providers.custom-gw.headers]\nx-tenant = \"live-v2\"\n"
        ),
    )?;
    let cfg_v2 = load(&cfg_path)?;
    let models = core_live
        .state
        .catalog
        .models(&cfg_v2.providers[0], false)
        .await?;
    assert_eq!(models.len(), 1);
    assert_eq!(seen.lock().unwrap().len(), 2);

    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn extra_headers_never_override_builtin_window_or_policy_headers() -> Result<()> {
    use river_pilot_harness::{
        AuthScheme, ChatClient, Credential, Endpoint, RetryPolicy, responses::HeaderPolicy,
    };

    let (origin, seen) = start_multi_api_server("x-tenant", "custom-val").await?;
    let client = ChatClient::new(
        Endpoint {
            base_url: format!("{origin}/chat/v1"),
            auth: AuthScheme::Bearer,
            credential: Credential::None,
        },
        RetryPolicy::default(),
    )?
    .with_extra_headers([
        ("x-tenant", "custom-val"),
        ("x-window-hdr", "from-custom-headers"),
        ("x-policy-hdr", "from-custom-headers"),
    ])?
    .with_header(Some("x-window-hdr: from-window-override"))?
    .with_header_policy(HeaderPolicy {
        request_headers: vec![("x-policy-hdr".into(), "from-header-policy".into())],
        ..Default::default()
    })?;

    let (tx, _rx) = tokio::sync::mpsc::channel(16);
    let done = client.stream(&chat_request("m1"), tx).await?;
    assert!(!done.items.is_empty());

    let recorded = seen.lock().unwrap().clone();
    let (_, headers) = recorded.last().expect("captured request");
    let vals = |name: &str| -> Vec<&str> {
        headers
            .iter()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .collect()
    };
    assert_eq!(vals("x-tenant"), vec!["custom-val"]);
    assert_eq!(vals("x-window-hdr"), vec!["from-window-override"]);
    assert_eq!(vals("x-policy-hdr"), vec!["from-header-policy"]);

    Ok(())
}

#[test]
fn provider_headers_file_is_in_own_credentials_and_restricted_edit() -> Result<()> {
    use river_pilot_harness::{
        own_credentials::ENTRIES,
        policy::{Class, ProtectedDirs, classify_write_path, is_sensitive_read_path},
    };

    // Lives under `api-keys/`, which is already in pre-feature `own_credentials::ENTRIES`.
    assert!(ENTRIES.contains(&"api-keys"));
    let dir = tempfile::tempdir()?;
    let config_dir = dir.path().join("config");
    let cfg_path = config_dir.join("config.toml");
    let headers_file = write_headers(&cfg_path, "[providers.custom]\nx-token = \"secret\"\n")?;

    let protected = ProtectedDirs::from_lookup(|key| {
        (key == "RIVER_PILOT_CONFIG_DIR").then(|| config_dir.clone().into_os_string())
    });
    assert_eq!(
        classify_write_path(
            dir.path(),
            None,
            &headers_file.to_string_lossy(),
            Class::Edit,
            &protected,
        ),
        Class::RestrictedEdit
    );
    assert!(is_sensitive_read_path(
        dir.path(),
        dir.path(),
        None,
        &headers_file.to_string_lossy(),
        &protected,
    ));
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn origin_binding_blocks_reused_id_hand_edit_rollback_and_origin_mismatches() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg_path = dir.path().join("config.toml");
    let (origin_a, _) = start_multi_api_server("x-tenant", "secret-tenant").await?;
    let (origin_b, seen_b) = start_multi_api_server("x-tenant", "other-tenant").await?;

    let write_cfg = |base: &str, models_url: Option<&str>| -> Result<()> {
        let models = match models_url {
            Some(url) => format!("\n[providers.models]\nurl = \"{url}\"\n"),
            None => String::new(),
        };
        fs_err::write(
            &cfg_path,
            format!(
                "[[providers]]\nid = \"custom-gw\"\npreset = \"custom\"\napi = \"chat\"\nbaseUrl = \"{base}\"\ncredential = \"none\"\n{models}"
            ),
        )?;
        Ok(())
    };

    write_cfg(&format!("{origin_a}/chat/v1"), None)?;
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"{origin_a}\"\n[providers.custom-gw.headers]\nx-tenant = \"secret-tenant\"\n"
        ),
    )?;

    // Original provider at origin_a receives its bound header.
    let cfg_a = load(&cfg_path)?;
    let core_a = make_core(&dir, cfg_a.clone())?;
    assert_eq!(
        core_a
            .state
            .catalog
            .models(&cfg_a.providers[0], true)
            .await?
            .len(),
        1
    );

    // 1. Settings delete + re-add same ID at origin_b sends NO old headers.
    let _ = patch_file(&cfg_path, json!({"providers": []}))?;
    let reused = patch_file(
        &cfg_path,
        json!({
            "providers": [{
                "id": "custom-gw",
                "preset": "custom",
                "api": "chat",
                "baseUrl": format!("{origin_b}/chat/v1"),
                "credential": "none",
            }]
        }),
    )?;
    assert!(reused.providers[0].headers.is_empty());
    let core_b = make_core(&dir, reused.clone())?;
    let _ = core_b
        .state
        .catalog
        .models(&reused.providers[0], true)
        .await;
    let routed = RoutedClient::new(core_b.clone());
    let (tx, _rx) = tokio::sync::mpsc::channel(8);
    let _ = routed.stream(&chat_request("custom-gw/m1"), tx).await;
    let recorded = seen_b.lock().unwrap().clone();
    assert!(!recorded.is_empty(), "expected requests to reach origin_b");
    for (req_line, headers) in &recorded {
        assert!(
            !headers.iter().any(|(k, _)| k == "x-tenant"),
            "old secret header leaked on Settings reuse ({req_line}): {headers:?}"
        );
    }

    // 2. Simulated rollback (`new -> old build overwrites config.toml with origin_b -> new`)
    //    AND direct hand edit of config.toml send NO old headers.
    seen_b.lock().unwrap().clear();
    write_cfg(&format!("{origin_b}/chat/v1"), None)?;
    let after_rollback = load(&cfg_path)?;
    assert!(after_rollback.providers[0].headers.is_empty());
    let core_rb = make_core(&dir, after_rollback.clone())?;
    let _ = core_rb
        .state
        .catalog
        .models(&after_rollback.providers[0], true)
        .await;
    let routed_rb = RoutedClient::new(core_rb.clone());
    let (tx, _rx) = tokio::sync::mpsc::channel(8);
    let _ = routed_rb.stream(&chat_request("custom-gw/m1"), tx).await;
    for (req_line, headers) in seen_b.lock().unwrap().iter() {
        assert!(
            !headers.iter().any(|(k, _)| k == "x-tenant"),
            "old secret header leaked after rollback/hand edit ({req_line}): {headers:?}"
        );
    }

    // 3. models.url on a different origin without matching modelsOrigin fails closed;
    //    explicit matching modelsOrigin succeeds.
    write_cfg(
        &format!("{origin_a}/chat/v1"),
        Some(&format!("{origin_b}/custom/models")),
    )?;
    assert!(load(&cfg_path)?.providers[0].headers.is_empty());
    write_headers(
        &cfg_path,
        &format!(
            "[providers.custom-gw]\norigin = \"{origin_a}\"\nmodelsOrigin = \"{origin_b}\"\n[providers.custom-gw.headers]\nx-tenant = \"other-tenant\"\n"
        ),
    )?;
    let with_models_origin = load(&cfg_path)?;
    assert!(!with_models_origin.providers[0].headers.is_empty());
    let core_mo = make_core(&dir, with_models_origin.clone())?;
    assert_eq!(
        core_mo
            .state
            .catalog
            .models(&with_models_origin.providers[0], true)
            .await?
            .len(),
        1
    );

    // 4. Origin comparison is exact (scheme, host, port), never prefix — and missing/malformed
    //    origins also fail closed (no headers attached).
    let origin_cases = [
        // http vs https
        ("https://opencode.ai/v1", "origin = \"http://opencode.ai\""),
        ("http://opencode.ai/v1", "origin = \"https://opencode.ai\""),
        // different port
        (
            "https://opencode.ai:8443/v1",
            "origin = \"https://opencode.ai\"",
        ),
        (
            "https://opencode.ai/v1",
            "origin = \"https://opencode.ai:8443\"",
        ),
        // lookalike host (prefix trap)
        (
            "https://opencode.ai.evil.example/v1",
            "origin = \"https://opencode.ai\"",
        ),
        // missing origin
        ("https://opencode.ai/v1", ""),
        // malformed origin / non-origin with path
        ("https://opencode.ai/v1", "origin = \"not-a-url\""),
        (
            "https://opencode.ai/v1",
            "origin = \"https://opencode.ai/v1\"",
        ),
        // malformed modelsOrigin
        (
            "https://opencode.ai/v1",
            "origin = \"https://opencode.ai\"\nmodelsOrigin = \"bad\"",
        ),
    ];
    for (base_url, origin_line) in origin_cases {
        write_cfg(base_url, None)?;
        write_headers(
            &cfg_path,
            &format!(
                "[providers.custom-gw]\n{origin_line}\n[providers.custom-gw.headers]\nx-tenant = \"secret-tenant\"\n"
            ),
        )?;
        let loaded = load(&cfg_path)?;
        assert!(
            loaded.providers[0].headers.is_empty(),
            "expected no headers for base_url={base_url:?} with {origin_line:?}"
        );
    }

    // 5. Symlinked api-keys/provider-headers.toml is refused on load so secrets
    //    cannot point outside the api-keys/ tree guarded by own_credentials.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir()?;
        let target = outside.path().join("outside-headers.toml");
        let sym_secret = "symlink-secret-77";
        fs_err::write(
            &target,
            format!(
                "[providers.custom-gw]\norigin = \"https://opencode.ai\"\n[providers.custom-gw.headers]\nx-tenant = \"{sym_secret}\"\n"
            ),
        )?;
        let headers_file = provider_headers_path(&cfg_path);
        fs_err::remove_file(&headers_file)?;
        symlink(&target, &headers_file)?;
        let err = load(&cfg_path).unwrap_err();
        let text = format!("{err:#}");
        assert!(text.contains("symlink"), "{text}");
        assert!(!text.contains(sym_secret), "{text}");
    }

    Ok(())
}
