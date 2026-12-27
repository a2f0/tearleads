use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use std::time::Duration;

use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, PortError, WebSocketFrame, WebSocketPort,
    WebSocketState,
};
use tungstenite::Message;

use crate::http_port::{NativeHttpConfig, NativeHttpPort};
use crate::ws_port::{NativeWebSocketPort, WebSocketPoll};

fn spawn_single_http_responder(
    response_bytes: Vec<u8>,
) -> Result<(String, thread::JoinHandle<String>), std::io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let addr = listener.local_addr()?;
    let handle = thread::spawn(move || {
        let mut received = String::new();
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0_u8; 4096];
            if let Ok(n) = stream.read(&mut buf)
                && let Some(slice) = buf.get(..n)
            {
                received = String::from_utf8_lossy(slice).into_owned();
            }
            let _ = stream.write_all(&response_bytes);
            let _ = stream.flush();
        }
        received
    });
    Ok((format!("http://127.0.0.1:{}", addr.port()), handle))
}

#[test]
fn http_port_sends_same_origin_auth_and_preserves_non_2xx_status()
-> Result<(), Box<dyn std::error::Error>> {
    let raw_resp = b"HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 19\r\nConnection: close\r\n\r\n{\"code\":\"conflict\"}".to_vec();
    let (origin, handle) = spawn_single_http_responder(raw_resp)?;
    let mut http = NativeHttpPort::new(NativeHttpConfig::new(&origin)?)?;

    let resp = http.send(&HttpRequest {
        method: HttpMethod::Post,
        url: "/v1/documents".to_owned(),
        headers: vec![
            HttpHeader {
                name: "Authorization".to_owned(),
                value: "Bearer top-secret-token".to_owned(),
            },
            HttpHeader {
                name: "Content-Type".to_owned(),
                value: "application/json".to_owned(),
            },
        ],
        body: b"{\"hello\":true}".to_vec(),
    })?;
    assert_eq!(resp.status, 409);
    assert_eq!(resp.body, b"{\"code\":\"conflict\"}");

    let raw_req = handle.join().unwrap_or_default();
    assert!(raw_req.starts_with("POST /v1/documents HTTP/1.1"));
    assert!(
        raw_req
            .to_ascii_lowercase()
            .contains("authorization: bearer top-secret-token")
    );
    Ok(())
}

#[test]
fn http_port_refuses_cross_origin_authorization_without_dialing()
-> Result<(), Box<dyn std::error::Error>> {
    // Bind a real cross-origin listener (e.g. simulating presigned R2 bucket)
    // and assert it receives ZERO TCP connections when Authorization is attached.
    let foreign_listener = TcpListener::bind("127.0.0.1:0")?;
    let foreign_port = foreign_listener.local_addr()?.port();
    foreign_listener.set_nonblocking(true)?;
    let foreign_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&foreign_hits);
    let monitor = thread::spawn(move || {
        for _ in 0..20 {
            if foreign_listener.accept().is_ok() {
                hits_clone.fetch_add(1, Ordering::SeqCst);
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
    });

    let api_origin = format!("http://127.0.0.1:{}", foreign_port.saturating_add(1));
    let mut http = NativeHttpPort::new(NativeHttpConfig::new(&api_origin)?)?;

    let err = http.send(&HttpRequest {
        method: HttpMethod::Put,
        url: format!("http://127.0.0.1:{foreign_port}/r2-object?sig=abc"),
        headers: vec![HttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer must-not-leak".to_owned(),
        }],
        body: b"ciphertext".to_vec(),
    });

    let _ = monitor.join();
    assert!(matches!(err, Err(PortError::InvalidInput(_))));
    assert_eq!(
        foreign_hits.load(Ordering::SeqCst),
        0,
        "cross-origin listener must never be dialed when Authorization header is present"
    );
    Ok(())
}

#[test]
fn http_port_blocks_plaintext_remote_redirects_and_oversized_bodies()
-> Result<(), Box<dyn std::error::Error>> {
    // Non-loopback plaintext HTTP is rejected before dialing.
    let mut http = NativeHttpPort::new(NativeHttpConfig::new("https://api.tearleads.com")?)?;
    assert!(matches!(
        http.send(&HttpRequest {
            method: HttpMethod::Get,
            url: "http://api.tearleads.com/v1/health".to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
        }),
        Err(PortError::InvalidInput(_))
    ));

    // A non-loopback HTTPS API must never dial loopback targets (plaintext or HTTPS).
    let loopback_listener = TcpListener::bind("127.0.0.1:0")?;
    let loopback_port = loopback_listener.local_addr()?.port();
    loopback_listener.set_nonblocking(true)?;
    let loopback_hits = Arc::new(AtomicUsize::new(0));
    let loopback_hits_clone = Arc::clone(&loopback_hits);
    let loopback_monitor = thread::spawn(move || {
        let deadline = std::time::Instant::now() + Duration::from_millis(200);
        while std::time::Instant::now() < deadline {
            if let Ok((_stream, _)) = loopback_listener.accept() {
                loopback_hits_clone.fetch_add(1, Ordering::SeqCst);
            }
            thread::sleep(Duration::from_millis(5));
        }
    });
    for forbidden_url in [
        format!("http://127.0.0.1:{loopback_port}/blob"),
        format!("http://localhost:{loopback_port}/blob"),
        format!("http://[::1]:{loopback_port}/blob"),
        format!("https://127.0.0.1:{loopback_port}/blob"),
        format!("https://127.0.0.2:{loopback_port}/blob"),
        format!("https://localhost:{loopback_port}/blob"),
        format!("https://localhost.:{loopback_port}/blob"),
        format!("https://sub.localhost:{loopback_port}/blob"),
        format!("https://[::1]:{loopback_port}/blob"),
        format!("https://[::ffff:127.0.0.1]:{loopback_port}/blob"),
    ] {
        assert!(
            matches!(
                http.send(&HttpRequest {
                    method: HttpMethod::Get,
                    url: forbidden_url.clone(),
                    headers: Vec::new(),
                    body: Vec::new(),
                }),
                Err(PortError::InvalidInput(_))
            ),
            "expected non-loopback HTTPS API to refuse loopback URL {forbidden_url}"
        );
    }
    let _ = loopback_monitor.join();
    assert_eq!(
        loopback_hits.load(Ordering::SeqCst),
        0,
        "non-loopback HTTPS API must refuse loopback URLs before dialing"
    );

    // Redirects are NEVER followed automatically (`max_redirects = 0`).
    let redirect_resp = b"HTTP/1.1 302 Found\r\nLocation: http://evil.example/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
    let (origin, handle) = spawn_single_http_responder(redirect_resp)?;
    let mut local_http = NativeHttpPort::new(NativeHttpConfig::new(&origin)?)?;
    let resp = local_http.send(&HttpRequest {
        method: HttpMethod::Get,
        url: "/v1/redirect".to_owned(),
        headers: Vec::new(),
        body: Vec::new(),
    })?;
    assert_eq!(resp.status, 302);
    let _ = handle.join();

    // Oversized response body fails closed instead of exhausting memory.
    let big_resp = b"HTTP/1.1 200 OK\r\nContent-Length: 32\r\nConnection: close\r\n\r\n0123456789abcdef0123456789abcdef".to_vec();
    let (origin2, handle2) = spawn_single_http_responder(big_resp)?;
    let mut cfg = NativeHttpConfig::new(&origin2)?;
    cfg.max_response_bytes = 16;
    let mut capped_http = NativeHttpPort::new(cfg)?;
    let cap_err = capped_http.send(&HttpRequest {
        method: HttpMethod::Get,
        url: "/v1/big".to_owned(),
        headers: Vec::new(),
        body: Vec::new(),
    });
    assert!(matches!(cap_err, Err(PortError::Io(_))));
    let _ = handle2.join();
    Ok(())
}

#[test]
fn websocket_port_roundtrips_frames_handles_ping_and_redacts_ticket()
-> Result<(), Box<dyn std::error::Error>> {
    // Non-loopback plaintext ws:// is refused.
    let mut ws = NativeWebSocketPort::new();
    assert_eq!(ws.state(), WebSocketState::Closed);
    assert!(matches!(
        ws.connect("ws://api.tearleads.com/events?ticket=secret"),
        Err(PortError::InvalidInput(_))
    ));

    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let server = thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept()
            && let Ok(mut sock) = tungstenite::accept(stream)
            && let Ok(Message::Text(txt)) = sock.read()
        {
            let _ = sock.send(Message::Ping(vec![1, 2, 3].into()));
            let _ = sock.send(Message::Text(format!("echo:{txt}").into()));
            let _ = sock.read(); // consume Pong or Close
        }
    });

    ws.connect(&format!(
        "ws://127.0.0.1:{port}/events?ticket=super-secret-ticket"
    ))?;
    assert_eq!(ws.state(), WebSocketState::Open);

    // Debug output must redact the ticket query string.
    let dbg = format!("{ws:?}");
    assert!(!dbg.contains("super-secret-ticket"));
    assert!(dbg.contains(&format!("ws://127.0.0.1:{port}")));

    ws.send(WebSocketFrame::Text("hello-realtime".to_owned()))?;

    let mut received = None;
    for _ in 0..100 {
        if let WebSocketPoll::Frame(frame) = ws.try_recv_frame()? {
            received = Some(frame);
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(
        received,
        Some(WebSocketFrame::Text("echo:hello-realtime".to_owned()))
    );

    ws.close(Some(1000), Some("done"));
    assert_eq!(ws.state(), WebSocketState::Closed);
    let _ = server.join();
    Ok(())
}

#[test]
fn http_port_initiates_rustls_handshake_for_https_urls() -> Result<(), Box<dyn std::error::Error>> {
    // Bind a plain local TCP listener and send an `https://` request to it.
    // When rustls is properly configured on ureq, the listener receives a
    // genuine TLS ClientHello record (`0x16 0x03 ...`) before handshake fails.
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let observed = thread::spawn(move || {
        let mut header = [0_u8; 2];
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.read_exact(&mut header);
            let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        }
        header
    });

    let origin = format!("https://127.0.0.1:{port}");
    let mut cfg = NativeHttpConfig::new(&origin)?;
    cfg.timeout = Duration::from_secs(2);
    let mut http = NativeHttpPort::new(cfg)?;
    let res = http.send(&HttpRequest {
        method: HttpMethod::Get,
        url: "/v1/health".to_owned(),
        headers: Vec::new(),
        body: Vec::new(),
    });
    assert!(matches!(res, Err(PortError::Network(_))));
    let client_hello_prefix = observed.join().unwrap_or([0, 0]);
    assert_eq!(
        client_hello_prefix,
        [0x16, 0x03],
        "expected TLS handshake record header (rustls must be configured on ureq)"
    );
    Ok(())
}

#[test]
fn websocket_port_initiates_rustls_handshake_for_wss_urls() -> Result<(), Box<dyn std::error::Error>>
{
    // Bind a plain local TCP listener and connect with `wss://`. When rustls is
    // configured on tungstenite, the listener receives a TLS ClientHello
    // (`0x16 0x03 ...`) before the handshake fails.
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let observed = thread::spawn(move || {
        let mut header = [0_u8; 2];
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.read_exact(&mut header);
            let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        }
        header
    });

    let mut ws = NativeWebSocketPort::with_timeout(Duration::from_secs(2));
    let res = ws.connect(&format!("wss://127.0.0.1:{port}/events"));
    assert!(res.is_err());
    assert_eq!(ws.state(), WebSocketState::Closed);
    let client_hello_prefix = observed.join().unwrap_or([0, 0]);
    assert_eq!(
        client_hello_prefix,
        [0x16, 0x03],
        "expected TLS handshake record header (rustls must be configured on tungstenite)"
    );
    Ok(())
}

#[test]
fn websocket_port_honors_handshake_timeout_on_stalled_server()
-> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let _stalled = thread::spawn(move || {
        if let Ok((_stream, _)) = listener.accept() {
            thread::sleep(Duration::from_millis(500));
        }
    });
    let mut ws = NativeWebSocketPort::with_timeout(Duration::from_millis(80));
    let res = ws.connect(&format!("ws://127.0.0.1:{port}/events"));
    assert!(matches!(res, Err(PortError::Network(_))));
    assert_eq!(ws.state(), WebSocketState::Closed);
    Ok(())
}

#[test]
fn websocket_port_reports_dropped_connections_as_network_failures()
-> Result<(), Box<dyn std::error::Error>> {
    // The peer hangs up without answering the upgrade request.
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let hangs_up = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = stream.read(&mut [0_u8; 4096]);
        }
    });
    let mut ws = NativeWebSocketPort::with_timeout(Duration::from_secs(2));
    let res = ws.connect(&format!("ws://127.0.0.1:{port}/events"));
    assert!(matches!(res, Err(PortError::Network(_))), "{res:?}");
    assert!(hangs_up.join().is_ok());

    // The peer drops an open connection; a later send finds the socket gone.
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let drops = thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            drop(tungstenite::accept(stream));
        }
    });
    ws.connect(&format!("ws://127.0.0.1:{port}/events"))?;
    assert!(drops.join().is_ok());
    let mut sent = Ok(());
    for _ in 0..200 {
        sent = ws.send(WebSocketFrame::Text("ping".to_owned()));
        if sent.is_err() {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    assert!(matches!(sent, Err(PortError::Network(_))), "{sent:?}");
    assert_eq!(ws.state(), WebSocketState::Closed);
    Ok(())
}

#[test]
fn websocket_port_reports_a_refused_upgrade_as_a_refusal() -> Result<(), Box<dyn std::error::Error>>
{
    let (origin, server) = spawn_single_http_responder(
        b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n".to_vec(),
    )?;
    let mut ws = NativeWebSocketPort::with_timeout(Duration::from_secs(2));
    let res = ws.connect(&format!("{}/events", origin.replace("http://", "ws://")));
    assert!(matches!(res, Err(PortError::Io(_))), "{res:?}");
    assert!(server.join().is_ok());
    Ok(())
}

#[test]
fn native_http_send_with_max_bytes_supports_delete_body_and_content_length_cap()
-> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let addr = listener.local_addr()?;
    let server = thread::spawn(move || -> std::io::Result<String> {
        let (mut stream, _) = listener.accept()?;
        let mut raw = Vec::new();
        let mut chunk = [0_u8; 4096];
        let mut expected_len: Option<usize> = None;
        loop {
            let n = stream.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            raw.extend_from_slice(chunk.get(..n).unwrap_or_default());
            if expected_len.is_none()
                && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
            {
                let head = String::from_utf8_lossy(raw.get(..pos).unwrap_or_default());
                let cl = head
                    .lines()
                    .find_map(|line| {
                        let (k, v) = line.split_once(':')?;
                        k.eq_ignore_ascii_case("content-length")
                            .then(|| v.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                expected_len = Some(pos + 4 + cl);
            }
            if expected_len.is_some_and(|need| raw.len() >= need) {
                break;
            }
        }
        let req = String::from_utf8_lossy(&raw).into_owned();
        let body = "{\"ok\":true}";
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(resp.as_bytes())?;
        stream.flush()?;

        let (mut stream2, _) = listener.accept()?;
        let mut buf2 = [0_u8; 1024];
        let _ = stream2.read(&mut buf2)?;
        let resp2 = "HTTP/1.1 200 OK\r\nContent-Length: 99999\r\nConnection: close\r\n\r\nshort";
        stream2.write_all(resp2.as_bytes())?;
        stream2.flush()?;
        Ok(req)
    });

    let origin = format!("http://{addr}");
    let port = NativeHttpPort::new(NativeHttpConfig::new(&origin)?)?;
    let del_resp = port.send_with_max_bytes(
        &HttpRequest {
            method: HttpMethod::Delete,
            url: "/items/1".to_owned(),
            headers: vec![HttpHeader {
                name: "Content-Type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: br#"{"reason":"cleanup"}"#.to_vec(),
        },
        1024,
    )?;
    assert_eq!(del_resp.status, 200);

    let capped = port.send_with_max_bytes(
        &HttpRequest {
            method: HttpMethod::Get,
            url: "/big".to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
        },
        64,
    );
    assert!(matches!(capped, Err(PortError::Io(_))), "{capped:?}");

    let raw_req = server.join().map_err(|_| "server thread panicked")??;
    assert!(raw_req.starts_with("DELETE /items/1 HTTP/1.1"));
    assert!(raw_req.contains(r#"{"reason":"cleanup"}"#));
    Ok(())
}
