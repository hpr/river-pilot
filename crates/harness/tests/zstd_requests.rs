//! A provider whose model list says it takes zstd is sent its large requests
//! compressed: the same bytes once decompressed, and uncompressed again from
//! the first one its server refuses.
#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]

use std::sync::Arc;

use axum::{
    Router,
    body::Bytes,
    http::{HeaderMap, StatusCode, header},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use river_pilot_harness::{
    AuthScheme, ChatClient, Credential, Dialect, Endpoint, HttpClient, InteractionsClient, Item,
    MessagesClient, ResponsesClient, RetryPolicy,
    item::Content,
    request_body::ZstdRequests,
    responses::{Request, RequestError},
};
use tokio::sync::mpsc;

const COMPRESSING: [&str; 3] = ["responses", "messages", "interactions"];

/// One request as a server got it.
#[derive(Clone, Debug, PartialEq)]
struct Got {
    encoding: Option<String>,
    length: Option<usize>,
    body: Bytes,
}

impl Got {
    /// The JSON it holds.
    fn json(&self) -> Vec<u8> {
        assert_eq!(self.length, Some(self.body.len()));
        match self.encoding.as_deref() {
            None => self.body.to_vec(),
            Some("zstd") => zstd::stream::decode_all(&self.body[..]).unwrap(),
            Some(other) => panic!("sent {other}"),
        }
    }

    fn compressed(&self) -> bool {
        self.encoding.is_some()
    }
}

/// A server that answers a compressed request with `compressed` and any other
/// with `plain`, which every client gives up on at once.
async fn serve(compressed: StatusCode, plain: StatusCode) -> (String, Arc<Mutex<Vec<Got>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = seen.clone();
    let app = Router::new()
        .fallback(move |headers: HeaderMap, body: Bytes| {
            let header = |name| {
                let value: &header::HeaderValue = headers.get(name)?;
                Some(value.to_str().unwrap().to_owned())
            };
            assert_eq!(
                headers.get_all(header::CONTENT_TYPE).iter().count(),
                1,
                "{headers:?}"
            );
            assert_eq!(headers[header::CONTENT_TYPE], "application/json");
            let got = Got {
                encoding: header(header::CONTENT_ENCODING),
                length: header(header::CONTENT_LENGTH).map(|length| length.parse().unwrap()),
                body,
            };
            let status = if got.compressed() { compressed } else { plain };
            record.lock().push(got);
            async move { status }
        })
        .layer(axum::extract::DefaultBodyLimit::disable());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://127.0.0.1:{port}/v1"), seen)
}

fn client(
    api: &str,
    base_url: &str,
    zstd: Option<&ZstdRequests>,
    max_request_bytes: Option<u64>,
) -> Box<dyn ResponsesClient> {
    let endpoint = Endpoint {
        base_url: base_url.to_owned(),
        auth: AuthScheme::Bearer,
        credential: Credential::Token("key".into()),
    };
    let retry = RetryPolicy {
        attempts: 1,
        unreachable_window: std::time::Duration::ZERO,
        ..RetryPolicy::default()
    };
    let dialect = Dialect {
        zstd_requests: zstd.cloned(),
        max_request_bytes,
        ..Dialect::default()
    };
    match api {
        "responses" => Box::new(
            HttpClient::new(endpoint, retry)
                .unwrap()
                .with_dialect(dialect),
        ),
        "messages" => Box::new(
            MessagesClient::new(endpoint, retry)
                .unwrap()
                .with_dialect(dialect)
                .unwrap(),
        ),
        "chat" => Box::new(
            ChatClient::new(endpoint, retry)
                .unwrap()
                .with_dialect(dialect),
        ),
        "interactions" => Box::new(
            InteractionsClient::new(endpoint, retry)
                .unwrap()
                .with_dialect(dialect),
        ),
        other => unreachable!("{other}"),
    }
}

fn accepting() -> ZstdRequests {
    let zstd = ZstdRequests::default();
    zstd.set(true);
    zstd
}

fn say(text: String, image: bool) -> Request {
    let mut content = vec![Content::input_text(&text)];
    if image {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(20, 10)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        content.push(Content::InputImage {
            image_url: format!(
                "data:image/png;base64,{}",
                STANDARD.encode(png.into_inner())
            ),
        });
    }
    Request {
        model: "m".into(),
        instructions: "sys".into(),
        input: vec![Item::user(content)],
        tools: vec![],
        effort: None,
        thread: None,
        tools_read_only: false,
        force_tools_none: false,
        web_search: None,
    }
}

/// A conversation of a few hundred kilobytes, in more than one script.
fn long() -> String {
    (0..6_000)
        .map(|line| format!("{line}: \"quoted\"\tлиния 行 {}\n", line * 7919))
        .collect()
}

async fn send(client: &dyn ResponsesClient, request: &Request) -> RequestError {
    let (sink, _events) = mpsc::channel(256);
    let error = client.stream(request, sink).await.expect_err("it fails");
    error.downcast().unwrap()
}

#[tokio::test]
async fn a_compressed_request_holds_the_bytes_sent_without_compression() {
    for image in [false, true] {
        let request = say(long(), image);
        for api in COMPRESSING {
            let (url, seen) = serve(StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST).await;
            send(&*client(api, &url, None, None), &request).await;
            let off = ZstdRequests::default();
            send(&*client(api, &url, Some(&off), None), &request).await;
            send(&*client(api, &url, Some(&accepting()), None), &request).await;
            let seen = seen.lock();
            let [plain, off, compressed] = &seen[..] else {
                panic!("{api}: {} requests", seen.len())
            };
            assert!(!plain.compressed() && !off.compressed(), "{api}");
            assert!(compressed.compressed(), "{api}");
            assert!(compressed.body.len() * 2 < plain.body.len(), "{api}");
            assert_eq!(plain.json(), off.json(), "{api}");
            assert!(plain.json() == compressed.json(), "{api}, image: {image}");
        }
    }
}

#[tokio::test]
async fn small_and_chat_completions_requests_are_not_compressed() {
    let zstd = accepting();
    let (url, seen) = serve(StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST).await;
    for api in COMPRESSING {
        send(
            &*client(api, &url, Some(&zstd), None),
            &say("hi".into(), true),
        )
        .await;
    }
    send(
        &*client("chat", &url, Some(&zstd), None),
        &say(long(), false),
    )
    .await;
    assert_eq!(seen.lock().len(), 4);
    assert!(!seen.lock().iter().any(Got::compressed));
}

/// The limit a service states is on what it decompresses to.
#[tokio::test]
async fn the_size_limit_is_on_the_uncompressed_request() {
    let request = say(long(), true);
    for api in COMPRESSING {
        let (url, seen) = serve(StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST).await;
        let zstd = accepting();
        send(&*client(api, &url, Some(&zstd), None), &request).await;
        let size = seen.lock()[0].json().len() as u64;
        send(&*client(api, &url, Some(&zstd), Some(size)), &request).await;
        assert_eq!(seen.lock().len(), 2, "{api}");
        let error = send(&*client(api, &url, Some(&zstd), Some(size - 1)), &request).await;
        assert!(
            matches!(error, RequestError::OverSizeLimit { size: s, .. } if s == size),
            "{api}: {error:?}"
        );
        assert_eq!(seen.lock().len(), 2, "{api}: it was sent");
    }
}

/// A server that no longer takes zstd gets the refused request again as it
/// is, and every later one, until a model list says otherwise.
#[tokio::test]
async fn a_refused_encoding_is_sent_again_uncompressed_and_not_tried_again() {
    for image in [false, true] {
        let request = say(long(), image);
        for api in COMPRESSING {
            let (url, seen) =
                serve(StatusCode::UNSUPPORTED_MEDIA_TYPE, StatusCode::BAD_REQUEST).await;
            let zstd = accepting();
            let first = client(api, &url, Some(&zstd), None);
            let error = send(&*first, &request).await;
            assert!(
                error.to_string().contains("400"),
                "{api}: the second answer counts: {error}"
            );
            assert!(!zstd.accepted(), "{api}");
            // Neither this client nor another of the same provider.
            send(&*first, &request).await;
            send(&*client(api, &url, Some(&zstd), None), &request).await;
            {
                let seen = seen.lock();
                let sent: Vec<_> = seen.iter().map(Got::compressed).collect();
                assert_eq!(sent, [true, false, false, false], "{api}");
                assert!(seen[1..].iter().all(|got| got.json() == seen[0].json()));
            }
            // The next list turns it on again.
            zstd.set(true);
            send(&*first, &request).await;
            assert!(seen.lock()[4].compressed(), "{api}");
        }
    }
}

/// Only a refused encoding is sent again: any other answer to a compressed
/// request, and a 415 to one that was not compressed, stands.
#[tokio::test]
async fn no_other_answer_sends_a_request_again() {
    let request = say(long(), false);
    for api in COMPRESSING {
        for status in [
            StatusCode::BAD_REQUEST,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::BAD_GATEWAY,
        ] {
            let (url, seen) = serve(status, StatusCode::BAD_REQUEST).await;
            let zstd = accepting();
            send(&*client(api, &url, Some(&zstd), None), &request).await;
            assert_eq!(seen.lock().len(), 1, "{api}: {status}");
            assert!(zstd.accepted(), "{api}: {status}");
        }
        let unsupported = StatusCode::UNSUPPORTED_MEDIA_TYPE;
        let (url, seen) = serve(unsupported, unsupported).await;
        send(&*client(api, &url, None, None), &request).await;
        assert_eq!(seen.lock().len(), 1, "{api}");
        send(&*client(api, &url, Some(&accepting()), None), &request).await;
        assert_eq!(seen.lock().len(), 3, "{api}: sent again once");
    }
}
