//! A model request's body as it goes out: its JSON, compressed with zstd
//! where the provider's server takes that, and how much of it has gone out.

use std::{
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

use bytes::Bytes;
use parking_lot::Mutex;
use reqwest::{
    RequestBuilder, StatusCode,
    header::{CONTENT_ENCODING, CONTENT_LENGTH},
};
use serde_json::Value;
use tracing::warn;

use crate::{
    dialect::Dialect,
    responses::{RequestError, SentResponse},
};

/// The zstd level request bodies are compressed at. On 0.4 to 7 MB
/// conversations, level 1 left bodies 8 to 15% larger, and level 6 made them
/// 4 to 6% smaller for about 2.6 times the time (1.8 MB took 6 ms at level 3).
const LEVEL: i32 = 3;

/// The window, as a power of two: 2 MiB, what level 3 uses for a large body.
/// A service reads a body back with a window of this size, so it is held here
/// rather than left to the zstd version.
const WINDOW_LOG: u32 = 21;

/// A smaller body is sent as it is: compressing it saves a few packets.
const MIN_BYTES: usize = 16 * 1024;

/// Whether one provider's server takes request bodies compressed with zstd,
/// shared by whoever reads its model list and the clients that send to it: a
/// new list turns it on or off (`REQUEST_ENCODING_HEADER`), and a refused
/// body turns it off until the next one.
#[derive(Clone, Debug, Default)]
pub struct ZstdRequests(Arc<AtomicBool>);

impl ZstdRequests {
    pub fn set(&self, accepted: bool) {
        self.0.store(accepted, Ordering::Relaxed);
    }

    pub fn accepted(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

/// Two are equal when they are the same switch, whichever way it is set.
impl PartialEq for ZstdRequests {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for ZstdRequests {}

impl std::hash::Hash for ZstdRequests {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        Arc::as_ptr(&self.0).hash(state);
    }
}

/// One attempt's body. With images, it is sent in pieces, so that a failure
/// can tell an upload that had not finished from an endpoint that was slow to
/// answer; every size is then of the bytes on the wire.
pub(crate) struct RequestBody<'a> {
    json: &'a Value,
    images: usize,
    zstd: Option<&'a ZstdRequests>,
    wire: Mutex<Wire>,
    /// How much of the body the connection has taken so far.
    handed_over: Arc<AtomicUsize>,
}

struct Wire {
    bytes: Bytes,
    /// The JSON's size, when `bytes` is that JSON compressed.
    compressed_from: Option<usize>,
}

fn compress(json: &[u8]) -> std::io::Result<Vec<u8>> {
    let mut compressor = zstd::bulk::Compressor::new(LEVEL)?;
    compressor.window_log(WINDOW_LOG)?;
    compressor.compress(json)
}

impl Wire {
    fn plain(json: &Value) -> Result<Self, RequestError> {
        let bytes = serde_json::to_vec(json)
            .map_err(|error| RequestError::Terminal(format!("encoding the request: {error}")))?;
        Ok(Self {
            bytes: bytes.into(),
            compressed_from: None,
        })
    }

    /// Compressed off the async runtime. A body that cannot be compressed,
    /// or would not shrink, stays as it is.
    async fn compressed(self) -> Self {
        let json = self.bytes.clone();
        let packed = tokio::task::spawn_blocking(move || compress(&json)).await;
        match packed {
            Ok(Ok(packed)) if packed.len() < self.bytes.len() => Self {
                compressed_from: Some(self.bytes.len()),
                bytes: packed.into(),
            },
            _ => self,
        }
    }
}

impl<'a> RequestBody<'a> {
    const PIECE: usize = 1 << 16;

    /// `json`, which holds `images` images, for a server that reads `dialect`.
    pub(crate) async fn new(
        json: &'a Value,
        images: usize,
        dialect: &'a Dialect,
    ) -> Result<Self, RequestError> {
        let zstd = dialect.zstd_requests.as_ref();
        let mut wire = Wire::plain(json)?;
        if zstd.is_some_and(ZstdRequests::accepted) && wire.bytes.len() >= MIN_BYTES {
            wire = wire.compressed().await;
        }
        Ok(Self {
            json,
            images,
            zstd,
            wire: Mutex::new(wire),
            handed_over: Arc::default(),
        })
    }

    /// Puts the body on `request`. One made again, as after a refreshed
    /// sign-in, reuses the bytes and counts what goes out from nothing.
    pub(crate) fn attach(&self, mut request: RequestBuilder) -> RequestBuilder {
        let wire = self.wire.lock();
        if wire.compressed_from.is_some() {
            request = request.header(CONTENT_ENCODING, "zstd");
        }
        let bytes = wire.bytes.clone();
        if self.images == 0 {
            return request.body(bytes);
        }
        self.handed_over.store(0, Ordering::Relaxed);
        let handed_over = self.handed_over.clone();
        let size = bytes.len();
        let pieces = (0..size).step_by(Self::PIECE).map(move |start| {
            let end = (start + Self::PIECE).min(size);
            handed_over.store(end, Ordering::Relaxed);
            Ok::<_, std::convert::Infallible>(bytes.slice(start..end))
        });
        request
            .header(CONTENT_LENGTH, size)
            .body(reqwest::Body::wrap_stream(futures_util::stream::iter(
                pieces,
            )))
    }

    /// Runs `send`, which sends this body, and runs it once more with the
    /// body uncompressed if the server refused it compressed (HTTP 415): it
    /// was announced by a server since rolled back, or to an account that has
    /// changed. A 415 says the request was not read, so none is repeated.
    pub(crate) async fn deliver<F>(
        &self,
        send: impl Fn() -> F,
    ) -> Result<SentResponse, RequestError>
    where
        F: Future<Output = Result<SentResponse, RequestError>>,
    {
        let sent = send().await?;
        if sent.response.status() != StatusCode::UNSUPPORTED_MEDIA_TYPE
            || self.wire.lock().compressed_from.is_none()
        {
            return Ok(sent);
        }
        warn!(
            url = %sent.response.url(),
            "the service refused a zstd request; sending it uncompressed"
        );
        drop(sent);
        if let Some(zstd) = self.zstd {
            zstd.set(false);
        }
        *self.wire.lock() = Wire::plain(self.json)?;
        send().await
    }

    /// This body, if it has images: only then is it known how much went out.
    pub(crate) fn upload(&self) -> Option<&Self> {
        (self.images > 0).then_some(self)
    }

    pub(crate) fn unfinished(&self) -> bool {
        self.handed_over.load(Ordering::Relaxed) < self.wire.lock().bytes.len()
    }
}

impl std::fmt::Display for RequestBody<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let megabytes = |bytes: usize| bytes as f64 / 1e6;
        let (size, compressed_from) = {
            let wire = self.wire.lock();
            (wire.bytes.len(), wire.compressed_from)
        };
        write!(f, "a {:.1} MB request with ", megabytes(size))?;
        match self.images {
            1 => write!(f, "1 image")?,
            count => write!(f, "{count} images")?,
        }
        if let Some(json) = compressed_from {
            write!(f, " ({:.1} MB before compression)", megabytes(json))?;
        }
        match self.handed_over.load(Ordering::Relaxed) {
            sent if sent < size => write!(f, ", {:.1} MB of it sent", megabytes(sent)),
            _ => write!(f, ", all of it sent"),
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[tokio::test]
    async fn a_body_made_again_counts_what_it_sends_from_nothing() {
        let json = json!("x".repeat(3 * RequestBody::PIECE));
        let dialect = Dialect::default();
        let body = RequestBody::new(&json, 1, &dialect).await.unwrap();
        // The first attempt went out whole before its sign-in was refused.
        let size = body.wire.lock().bytes.len();
        body.handed_over.store(size, Ordering::Relaxed);
        assert!(!body.unfinished());
        let _again = body.attach(reqwest::Client::new().post("http://localhost"));
        assert!(body.unfinished(), "{body}");
    }

    /// What went out is measured against the compressed size, so a body the
    /// connection took whole is never read as a stalled one.
    #[tokio::test]
    async fn a_compressed_upload_is_measured_as_it_goes_out() {
        let json = json!("line after line\n".repeat(200_000));
        let zstd = ZstdRequests::default();
        zstd.set(true);
        let dialect = Dialect {
            zstd_requests: Some(zstd),
            ..Dialect::default()
        };
        let body = RequestBody::new(&json, 2, &dialect).await.unwrap();
        let size = body.wire.lock().bytes.len();
        assert!(size < 100_000, "{size}");
        assert!(body.unfinished());
        body.handed_over.store(size, Ordering::Relaxed);
        assert!(!body.unfinished());
        assert_eq!(
            body.to_string(),
            "a 0.0 MB request with 2 images (3.4 MB before compression), all of it sent"
        );
    }

    #[test]
    fn a_large_body_is_read_back_with_a_2_mib_window() {
        let json: String = (0..500_000_u64)
            .map(|n| format!("{:x} ", n.wrapping_mul(0x9E37_79B9_7F4A_7C15)))
            .collect();
        assert!(json.len() > 4 << WINDOW_LOG);
        for body in [&json[..], &json[..3 << 20], &json[..MIN_BYTES]] {
            let packed = compress(body.as_bytes()).unwrap();
            let mut decoder = zstd::stream::Decoder::new(&packed[..]).unwrap();
            decoder.window_log_max(21).unwrap();
            let mut back = String::new();
            std::io::Read::read_to_string(&mut decoder, &mut back).unwrap();
            assert!(back == body);
        }
    }
}
