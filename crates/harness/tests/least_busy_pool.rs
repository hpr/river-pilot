use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use river_pilot_harness::{
    AuthScheme, Credential, Endpoint, HttpClient, ResponsesClient, RetryPolicy,
    responses::{Request, SHARED_CLIENTS, shared_checkouts, shared_in_flight},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, watch},
};

const ZERO: [usize; SHARED_CLIENTS] = [0; SHARED_CLIENTS];

const SSE_FIRST_CHUNK: &str = concat!(
    "event: response.created\n",
    "data: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"status\":\"in_progress\"}}\n\n",
    "event: response.output_text.delta\n",
    "data: {\"type\":\"response.output_text.delta\",\"item_id\":\"m1\",\"output_index\":0,\"content_index\":0,\"delta\":\"hi\"}\n\n",
);

const SSE_FINAL_CHUNK: &str = concat!(
    "event: response.output_item.done\n",
    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"m1\",\"type\":\"message\",\"role\":\"assistant\",\"status\":\"completed\",\"content\":[{\"type\":\"output_text\",\"text\":\"hi\"}]}}\n\n",
    "event: response.completed\n",
    "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"status\":\"completed\",\"output\":[]}}\n\n",
);

fn sample_request() -> Request {
    Request {
        model: "test-model".to_owned(),
        instructions: String::new(),
        input: Vec::new(),
        tools: Vec::new(),
        effort: None,
        thread: None,
        tools_read_only: false,
        force_tools_none: false,
        web_search: None,
    }
}

fn no_retry_policy() -> RetryPolicy {
    RetryPolicy {
        attempts: 1,
        unreachable_window: Duration::ZERO,
        first_event_timeout: Duration::from_secs(5),
        idle_timeout: Duration::from_secs(5),
        ..RetryPolicy::default()
    }
}

fn make_client(addr: std::net::SocketAddr, retry: RetryPolicy) -> HttpClient {
    HttpClient::new(
        Endpoint {
            base_url: format!("http://{addr}/v1"),
            auth: AuthScheme::Bearer,
            credential: Credential::Token("test-key".to_owned()),
        },
        retry,
    )
    .expect("http client")
}

async fn read_http_request(socket: &mut TcpStream) -> Option<String> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        match socket.read(&mut tmp).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            }
        }
    };
    let headers = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let content_len = headers
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() - header_end < content_len {
        match socket.read(&mut tmp).await {
            Ok(0) | Err(_) => return None,
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
        }
    }
    Some(headers)
}

async fn write_chunk(socket: &mut TcpStream, data: &str) -> bool {
    let frame = format!("{:x}\r\n{data}\r\n", data.len());
    socket.write_all(frame.as_bytes()).await.is_ok()
}

async fn wait_for_counts<F: Fn([usize; SHARED_CLIENTS]) -> bool>(
    pred: F,
) -> [usize; SHARED_CLIENTS] {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let counts = shared_in_flight();
        if pred(counts) {
            return counts;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for expected shared_in_flight counts; last={counts:?}"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

async fn wait_ready(rx: &mut watch::Receiver<usize>, target: usize) {
    tokio::time::timeout(Duration::from_secs(5), rx.wait_for(|&n| n >= target))
        .await
        .expect("timed out waiting for server readiness")
        .expect("readiness channel open");
}

async fn wait_gate(rx: &mut watch::Receiver<usize>, target: usize) {
    let _ = rx.wait_for(|&wave| wave >= target).await;
}

/// Runs all shared-pool lifecycle, drop-guard, recovery, phase-lock, and
/// `http1Only` invariants sequentially inside one dedicated test binary so no
/// concurrent test can disturb `shared_in_flight()`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn least_busy_pool_invariants_and_drop_guards() {
    rustls_provider::install_default();
    rustls_provider::set_http1_only(false);
    assert_eq!(shared_in_flight(), ZERO);

    single_agent_reuses_one_warm_connection().await;
    in_flight_decrements_on_success().await;
    in_flight_decrements_on_error_before_headers().await;
    in_flight_decrements_on_http_error_body().await;
    in_flight_decrements_on_error_mid_stream().await;
    in_flight_decrements_on_dropped_future_cancel().await;
    in_flight_decrements_on_timeout().await;
    in_flight_decrements_on_consumer_panic().await;
    dropped_connection_among_eight_recovers_and_keeps_all_eight_balanced().await;
    alternating_providers_avoid_phase_lock_and_busy_slot_zero_does_not_block_second_agent().await;
    http1_only_toggle_mid_flight_decrements_original_mode_and_balances_both().await;

    assert_eq!(shared_in_flight(), ZERO);
}

async fn single_agent_reuses_one_warm_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                while let Some(headers) = read_http_request(&mut socket).await {
                    let resp = if headers.starts_with("GET ") {
                        let body = r#"{"data":[{"id":"test-model"}]}"#;
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                    } else {
                        let body = format!("{SSE_FIRST_CHUNK}{SSE_FINAL_CHUNK}");
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                    };
                    if socket.write_all(resp.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });

    // Sequential requests from one client and across many fresh clients must
    // deterministically pin to slot 0 (`shared_checkouts`). Over HTTP/1.1,
    // `hyper-util` returns a drained keep-alive socket to slot 0's idle pool
    // asynchronously on a detached `on_idle` task with no completion signal, so
    // TCP accept counts are scheduler-dependent on a multi-threaded runtime and
    // are not asserted here (HTTP keep-alive reuse is covered separately by
    // `responses::tests::wire_clients_share_pooled_connections`).
    let checkouts_before = shared_checkouts();
    let single = make_client(addr, no_retry_policy());
    for _ in 0..6 {
        assert_eq!(single.models().await.unwrap().len(), 1);
        assert_eq!(shared_in_flight(), ZERO);
    }
    for _ in 0..6 {
        let fresh = make_client(addr, no_retry_policy());
        assert_eq!(fresh.models().await.unwrap().len(), 1);
        assert_eq!(shared_in_flight(), ZERO);
    }

    let (tx, _rx) = mpsc::channel(16);
    assert_eq!(
        single
            .stream(&sample_request(), tx)
            .await
            .unwrap()
            .items
            .len(),
        1
    );
    assert_eq!(shared_in_flight(), ZERO);
    let checkouts_after = shared_checkouts();
    let checkouts_delta: [usize; SHARED_CLIENTS] =
        std::array::from_fn(|idx| checkouts_after[idx] - checkouts_before[idx]);
    assert_eq!(checkouts_delta, [13, 0, 0, 0, 0, 0, 0, 0]);
    server.abort();
}

async fn in_flight_decrements_on_success() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let (release_tx, mut release_rx) = watch::channel(0usize);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert!(write_chunk(&mut socket, SSE_FIRST_CHUNK).await);
        ready_tx.send_modify(|n| *n += 1);
        wait_gate(&mut release_rx, 1).await;
        assert!(write_chunk(&mut socket, SSE_FINAL_CHUNK).await);
        let _ = socket.write_all(b"0\r\n\r\n").await;
    });

    let client = make_client(addr, no_retry_policy());
    let (tx, mut rx) = mpsc::channel(16);
    let task = tokio::spawn(async move { client.stream(&sample_request(), tx).await });

    wait_ready(&mut ready_rx, 1).await;
    let _ = rx.recv().await;
    assert_eq!(
        wait_for_counts(|c| c[0] == 1).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );

    let _ = release_tx.send(1);
    let done = task.await.unwrap().expect("stream succeeds");
    assert_eq!(done.items.len(), 1);
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn in_flight_decrements_on_error_before_headers() {
    // 1. Connection refused (dead port).
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let client = make_client(dead_addr, no_retry_policy());
    let (tx, _rx) = mpsc::channel(16);
    assert!(client.stream(&sample_request(), tx).await.is_err());
    assert_eq!(shared_in_flight(), ZERO);

    // 2. Server accepts TCP and closes immediately before writing headers.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = read_http_request(&mut socket).await;
        drop(socket);
    });
    let client = make_client(addr, no_retry_policy());
    let (tx, _rx) = mpsc::channel(16);
    assert!(client.stream(&sample_request(), tx).await.is_err());
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn in_flight_decrements_on_http_error_body() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let (release_tx, mut release_rx) = watch::channel(0usize);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert!(write_chunk(&mut socket, "{\"error\":{\"message\":\"boom").await);
        ready_tx.send_modify(|n| *n += 1);
        wait_gate(&mut release_rx, 1).await;
        assert!(write_chunk(&mut socket, "\"}}").await);
        let _ = socket.write_all(b"0\r\n\r\n").await;
    });

    let client = make_client(addr, no_retry_policy());
    let (tx, _rx) = mpsc::channel(16);
    let task = tokio::spawn(async move { client.stream(&sample_request(), tx).await });

    // Lease must remain held while read_http_error drains the non-2xx body.
    wait_ready(&mut ready_rx, 1).await;
    assert_eq!(
        wait_for_counts(|c| c[0] == 1).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );
    let _ = release_tx.send(1);
    assert!(task.await.unwrap().is_err());
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn in_flight_decrements_on_error_mid_stream() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (release_tx, mut release_rx) = watch::channel(0usize);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert!(write_chunk(&mut socket, SSE_FIRST_CHUNK).await);
        wait_gate(&mut release_rx, 1).await;
        // Drop TCP mid-stream without sending terminating chunk or response.completed.
        drop(socket);
    });

    let client = make_client(addr, no_retry_policy());
    let (tx, mut rx) = mpsc::channel(16);
    let task = tokio::spawn(async move { client.stream(&sample_request(), tx).await });

    let _ = rx.recv().await;
    assert_eq!(
        wait_for_counts(|c| c[0] == 1).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );
    let _ = release_tx.send(1);
    assert!(task.await.unwrap().is_err());
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn in_flight_decrements_on_dropped_future_cancel() {
    // 1. Caller drops future before response headers arrive (Stop while waiting).
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        ready_tx.send_modify(|n| *n += 1);
        let mut buf = [0u8; 16];
        let _ = socket.read(&mut buf).await;
    });
    let client = make_client(addr, no_retry_policy());
    let (tx, _rx) = mpsc::channel(16);
    let task = tokio::spawn(async move { client.stream(&sample_request(), tx).await });
    wait_ready(&mut ready_rx, 1).await;
    assert_eq!(
        wait_for_counts(|c| c[0] == 1).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );
    task.abort();
    let _ = task.await;
    assert_eq!(wait_for_counts(|c| c == ZERO).await, ZERO);
    server.abort();

    // 2. Caller drops future mid-stream (Stop after first SSE delta).
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        assert!(write_chunk(&mut socket, SSE_FIRST_CHUNK).await);
        let mut buf = [0u8; 16];
        let _ = socket.read(&mut buf).await;
    });
    let client = make_client(addr, no_retry_policy());
    let (tx, mut rx) = mpsc::channel(16);
    let task = tokio::spawn(async move { client.stream(&sample_request(), tx).await });
    let _ = rx.recv().await;
    assert_eq!(
        wait_for_counts(|c| c[0] == 1).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );
    task.abort();
    let _ = task.await;
    assert_eq!(wait_for_counts(|c| c == ZERO).await, ZERO);
    server.abort();
}

async fn in_flight_decrements_on_timeout() {
    // 1. first_event_timeout expires before response headers arrive.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = read_http_request(&mut socket).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let mut retry = no_retry_policy();
    retry.first_event_timeout = Duration::from_millis(80);
    let client = make_client(addr, retry);
    let (tx, _rx) = mpsc::channel(16);
    assert!(client.stream(&sample_request(), tx).await.is_err());
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();

    // 2. idle_timeout expires mid-stream after first SSE delta.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let _ = write_chunk(&mut socket, SSE_FIRST_CHUNK).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let mut retry = no_retry_policy();
    retry.idle_timeout = Duration::from_millis(80);
    let client = make_client(addr, retry);
    let (tx, _rx) = mpsc::channel(16);
    assert!(client.stream(&sample_request(), tx).await.is_err());
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn in_flight_decrements_on_consumer_panic() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        assert!(read_http_request(&mut socket).await.is_some());
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        let _ = write_chunk(&mut socket, SSE_FIRST_CHUNK).await;
        let mut buf = [0u8; 16];
        let _ = socket.read(&mut buf).await;
    });

    let client = make_client(addr, no_retry_policy());
    let join = tokio::spawn(async move {
        let (tx, mut rx) = mpsc::channel(16);
        let req = sample_request();
        let stream_fut = client.stream(&req, tx);
        tokio::pin!(stream_fut);
        tokio::select! {
            _ = &mut stream_fut => panic!("stream ended unexpectedly"),
            Some(_) = rx.recv() => {
                // `stream_fut` (and its in-flight ClientLease) is still live on
                // the stack here; panicking unwinds and drops it mid-stream.
                assert_eq!(shared_in_flight(), [1, 0, 0, 0, 0, 0, 0, 0]);
                panic!("simulated consumer panic mid-stream");
            }
        }
    });
    let err = join.await.unwrap_err();
    assert!(err.is_panic());
    let payload = err.into_panic();
    assert_eq!(
        payload.downcast_ref::<&str>().copied(),
        Some("simulated consumer panic mid-stream")
    );
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn dropped_connection_among_eight_recovers_and_keeps_all_eight_balanced() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (release_tx, release_rx) = watch::channel(0usize);
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let req_seq = Arc::new(AtomicUsize::new(0));
    let (rtx, seq) = (ready_tx.clone(), req_seq.clone());
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (mut gate, rtx, seq) = (release_rx.clone(), rtx.clone(), seq.clone());
            tokio::spawn(async move {
                while read_http_request(&mut socket).await.is_some() {
                    let id = seq.fetch_add(1, Ordering::SeqCst);
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                        .await
                        .unwrap();
                    if !write_chunk(&mut socket, SSE_FIRST_CHUNK).await {
                        return;
                    }
                    rtx.send_modify(|n| *n += 1);
                    if id < SHARED_CLIENTS {
                        wait_gate(&mut gate, 1).await;
                        if id == 3 {
                            // Abruptly kill 1 of the 8 connections mid-stream.
                            return;
                        }
                    } else {
                        wait_gate(&mut gate, 2).await;
                    }
                    if !write_chunk(&mut socket, SSE_FINAL_CHUNK).await
                        || socket.write_all(b"0\r\n\r\n").await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });

    // Wave 1: 8 concurrent streams across all 8 slots; slot #3 drops mid-stream.
    let mut wave1 = Vec::new();
    for _ in 0..SHARED_CLIENTS {
        let client = make_client(addr, no_retry_policy());
        wave1.push(tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel(16);
            client.stream(&sample_request(), tx).await
        }));
    }
    assert_eq!(
        wait_for_counts(|c| c == [1; SHARED_CLIENTS]).await,
        [1; SHARED_CLIENTS]
    );
    wait_ready(&mut ready_rx, SHARED_CLIENTS).await;
    let _ = release_tx.send(1);
    let mut ok_count = 0;
    let mut err_count = 0;
    for h in wave1 {
        if h.await.unwrap().is_ok() {
            ok_count += 1;
        } else {
            err_count += 1;
        }
    }
    assert_eq!(ok_count, SHARED_CLIENTS - 1);
    assert_eq!(err_count, 1);
    assert_eq!(shared_in_flight(), ZERO);

    // Wave 2: 16 concurrent streams must still balance evenly [2; 8] across all 8 slots.
    let mut wave2 = Vec::new();
    for _ in 0..(2 * SHARED_CLIENTS) {
        let client = make_client(addr, no_retry_policy());
        wave2.push(tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel(16);
            client.stream(&sample_request(), tx).await
        }));
    }
    assert_eq!(
        wait_for_counts(|c| c.iter().sum::<usize>() == 2 * SHARED_CLIENTS).await,
        [2; SHARED_CLIENTS]
    );
    wait_ready(&mut ready_rx, 3 * SHARED_CLIENTS).await;
    let _ = release_tx.send(2);
    for h in wave2 {
        assert!(h.await.unwrap().is_ok());
    }
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}

async fn alternating_providers_avoid_phase_lock_and_busy_slot_zero_does_not_block_second_agent() {
    let listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_a = listener_a.local_addr().unwrap();
    let listener_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr_b = listener_b.local_addr().unwrap();

    let (release_tx, release_rx) = watch::channel(0usize);
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let req_seq = Arc::new(AtomicUsize::new(0));
    let (rtx, seq) = (ready_tx.clone(), req_seq.clone());
    let server_a = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener_a.accept().await {
            let (mut gate, rtx, seq) = (release_rx.clone(), rtx.clone(), seq.clone());
            tokio::spawn(async move {
                while read_http_request(&mut socket).await.is_some() {
                    let id = seq.fetch_add(1, Ordering::SeqCst);
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                        .await
                        .unwrap();
                    if !write_chunk(&mut socket, SSE_FIRST_CHUNK).await {
                        return;
                    }
                    rtx.send_modify(|n| *n += 1);
                    let wave = if id < 2 * SHARED_CLIENTS { 1 } else { 2 };
                    wait_gate(&mut gate, wave).await;
                    if !write_chunk(&mut socket, SSE_FINAL_CHUNK).await
                        || socket.write_all(b"0\r\n\r\n").await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });

    // Strictly alternate creation of provider A and provider B clients (step-2
    // interleaving). Under pinned round-robin `NEXT % 8` on main, all provider A
    // clients landed on even slots (0, 2, 4, 6), leaving half the pool unused.
    let mut clients_a = Vec::with_capacity(2 * SHARED_CLIENTS);
    let mut clients_b = Vec::with_capacity(2 * SHARED_CLIENTS);
    for _ in 0..(2 * SHARED_CLIENTS) {
        clients_a.push(make_client(addr_a, no_retry_policy()));
        clients_b.push(make_client(addr_b, no_retry_policy()));
    }

    // Fire all 16 interleaved provider-A clients concurrently: must spread
    // strictly [2; 8] across all 8 shared slots (zero phase-lock).
    let mut tasks = Vec::new();
    for client in clients_a {
        tasks.push(tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel(16);
            client.stream(&sample_request(), tx).await
        }));
    }
    let spread = wait_for_counts(|c| c.iter().sum::<usize>() == 2 * SHARED_CLIENTS).await;
    assert_eq!(spread, [2; SHARED_CLIENTS]);
    wait_ready(&mut ready_rx, 2 * SHARED_CLIENTS).await;
    let _ = release_tx.send(1);
    for h in tasks {
        assert!(h.await.unwrap().is_ok());
    }
    assert_eq!(shared_in_flight(), ZERO);

    // Busy slot-0 isolation: while Agent 1 holds slot 0 mid-stream, Agent 2
    // takes slot 1 (separate client) rather than sharing busy slot 0.
    let agent1 = make_client(addr_a, no_retry_policy());
    let h1 = tokio::spawn(async move {
        let (tx, _rx) = mpsc::channel(16);
        agent1.stream(&sample_request(), tx).await
    });
    assert_eq!(
        wait_for_counts(|c| c == [1, 0, 0, 0, 0, 0, 0, 0]).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );
    let agent2 = make_client(addr_a, no_retry_policy());
    let h2 = tokio::spawn(async move {
        let (tx, _rx) = mpsc::channel(16);
        agent2.stream(&sample_request(), tx).await
    });
    assert_eq!(
        wait_for_counts(|c| c == [1, 1, 0, 0, 0, 0, 0, 0]).await,
        [1, 1, 0, 0, 0, 0, 0, 0]
    );
    wait_ready(&mut ready_rx, 2 * SHARED_CLIENTS + 2).await;
    let _ = release_tx.send(2);
    assert!(h1.await.unwrap().is_ok());
    assert!(h2.await.unwrap().is_ok());
    assert_eq!(shared_in_flight(), ZERO);

    server_a.abort();
    drop(clients_b);
    drop(listener_b);
}

async fn http1_only_toggle_mid_flight_decrements_original_mode_and_balances_both() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (release_tx, release_rx) = watch::channel(0usize);
    let (ready_tx, mut ready_rx) = watch::channel(0usize);
    let rtx = ready_tx.clone();
    let server = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let (mut gate, rtx) = (release_rx.clone(), rtx.clone());
            tokio::spawn(async move {
                while read_http_request(&mut socket).await.is_some() {
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                        .await
                        .unwrap();
                    if !write_chunk(&mut socket, SSE_FIRST_CHUNK).await {
                        return;
                    }
                    rtx.send_modify(|n| *n += 1);
                    wait_gate(&mut gate, 1).await;
                    if !write_chunk(&mut socket, SSE_FINAL_CHUNK).await
                        || socket.write_all(b"0\r\n\r\n").await.is_err()
                    {
                        return;
                    }
                }
            });
        }
    });

    // Start 1 request in mode 0 (HTTP/2 default).
    rustls_provider::set_http1_only(false);
    let h2_client = make_client(addr, no_retry_policy());
    let h2_task = tokio::spawn(async move {
        let (tx, _rx) = mpsc::channel(16);
        h2_client.stream(&sample_request(), tx).await
    });
    assert_eq!(
        wait_for_counts(|c| c == [1, 0, 0, 0, 0, 0, 0, 0]).await,
        [1, 0, 0, 0, 0, 0, 0, 0]
    );

    // Flip http1Only = true mid-flight and launch 8 concurrent mode-1 requests.
    rustls_provider::set_http1_only(true);
    assert_eq!(shared_in_flight(), ZERO);
    let mut h1_tasks = Vec::new();
    for _ in 0..SHARED_CLIENTS {
        let client = make_client(addr, no_retry_policy());
        h1_tasks.push(tokio::spawn(async move {
            let (tx, _rx) = mpsc::channel(16);
            client.stream(&sample_request(), tx).await
        }));
    }
    assert_eq!(
        wait_for_counts(|c| c == [1; SHARED_CLIENTS]).await,
        [1; SHARED_CLIENTS]
    );

    wait_ready(&mut ready_rx, 1 + SHARED_CLIENTS).await;
    let _ = release_tx.send(1);
    for h in h1_tasks {
        assert!(h.await.unwrap().is_ok());
    }
    assert!(h2_task.await.unwrap().is_ok());
    assert_eq!(shared_in_flight(), ZERO);

    // Flip back to mode 0: the original mode-0 request decremented its own
    // mode-0 counter cleanly despite the mid-flight mode switch.
    rustls_provider::set_http1_only(false);
    assert_eq!(shared_in_flight(), ZERO);
    server.abort();
}
