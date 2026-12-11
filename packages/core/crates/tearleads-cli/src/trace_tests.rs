use std::cell::Cell;
use std::collections::VecDeque;
use std::rc::Rc;

use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;

use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{MockAuthServer, MockIo, argv, make_identity};
use crate::trace::{Tracer, TracingHttpPort, format_duration_ms, format_endpoint_label};

struct ScriptedMockHttp {
    clock: Rc<Cell<u64>>,
    responses: VecDeque<(u64, Result<HttpResponse, PortError>)>,
}

impl HttpPort for ScriptedMockHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let Some((delay_ms, res)) = self.responses.pop_front() else {
            return Err(PortError::Io("unexpected request".to_owned()));
        };
        self.clock.set(self.clock.get().saturating_add(delay_ms));
        res
    }
}

fn make_req(method: HttpMethod, url: &str) -> HttpRequest {
    HttpRequest {
        method,
        url: url.to_owned(),
        headers: Vec::new(),
        body: Vec::new(),
    }
}

#[test]
fn disabled_tracer_emits_zero_lines_and_forwards_http_without_overhead() -> Result<(), CliError> {
    let tracer = Tracer::disabled();
    assert!(!tracer.is_enabled());
    tracer.event("ignored event");
    let val = tracer.span("ignored span", || Ok::<u32, CliError>(42))?;
    assert_eq!(val, 42);
    tracer.record_request("GET /organizations", 10);
    tracer.summary();

    let clock = Rc::new(Cell::new(1_700_000_000_000_u64));
    let mut responses = VecDeque::new();
    responses.push_back((
        5,
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: b"{}".to_vec(),
        }),
    ));
    let mut port = TracingHttpPort::new(
        ScriptedMockHttp { clock, responses },
        "https://api.tearleads.test",
        tracer.clone(),
    );
    let resp = port
        .send(&make_req(
            HttpMethod::Get,
            "https://api.tearleads.test/organization-memberships",
        ))
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(resp.status, 200);

    let mut io = MockIo::new();
    tracer.flush(&mut io);
    assert_eq!(io.stderr, Vec::<String>::new());
    Ok(())
}

#[test]
fn enabled_tracer_formats_durations_spans_failures_multiline_and_sanitization() {
    assert_eq!(format_duration_ms(0), "0ms");
    assert_eq!(format_duration_ms(42), "42ms");
    assert_eq!(format_duration_ms(999), "999ms");
    assert_eq!(format_duration_ms(1_000), "1.00s");
    assert_eq!(format_duration_ms(12_340), "12.34s");

    let clock = Rc::new(Cell::new(1_700_000_000_000_u64));
    let clock_for_tracer = Rc::clone(&clock);
    let tracer = Tracer::with_synthetic_clock(true, move || clock_for_tracer.get(), None);
    assert!(tracer.is_enabled());

    tracer.event("line one\nline\x1b[31mtwo\r\nthird");
    let ok_res = tracer.span("phase ok", || {
        clock.set(clock.get() + 25);
        Ok::<&str, &str>("done")
    });
    assert_eq!(ok_res, Ok("done"));

    let err_res = tracer.span("phase bad", || {
        clock.set(clock.get() + 1_250);
        Err::<(), &str>("boom")
    });
    assert_eq!(err_res, Err("boom"));

    tracer.record_request("GET /fast", 10);
    tracer.record_request("POST /slow", 80);
    tracer.record_request("POST /slow", 120);
    tracer.summary();

    let mut io = MockIo::new();
    tracer.flush(&mut io);
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("2023-11-14T22:13:20.000Z +   0.000s  line one"))
    );
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("line\\u{001b}[31mtwo") && !l.contains('\x1b'))
    );
    assert!(io.stderr.iter().any(|l| l.contains("phase ok ...")));
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("phase ok done in 25ms"))
    );
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("phase bad failed after 1.25s"))
    );
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("summary: total 1.27s") || l.contains("summary: total 1.28s"))
    );
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("3 API request(s) across 2 endpoint(s)"))
    );
    let slow_idx = io
        .stderr
        .iter()
        .position(|l| l.contains("POST /slow: 2x, 200ms total, 100ms avg"));
    let fast_idx = io
        .stderr
        .iter()
        .position(|l| l.contains("GET /fast: 1x, 10ms total, 10ms avg"));
    assert!(slow_idx.is_some() && fast_idx.is_some() && slow_idx < fast_idx);
}

#[test]
fn format_endpoint_label_normalizes_templates_and_redacts_signed_urls() {
    let origin = "https://api.tearleads.test";
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/auth/device-states/user-99?afterVersion=2",
            origin
        ),
        "GET /auth/device-states/:userId"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/principals/organization/org-1/policy?ifVersion=1",
            origin
        ),
        "GET /principals/:type/:id/policy"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Post,
            "https://api.tearleads.test/documents/doc-42/sync",
            origin
        ),
        "POST /documents/:id/sync"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/blobs/blob-7/bytes",
            origin
        ),
        "GET /blobs/:id/bytes"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://r2.storage.example/bucket/secret-object?X-Amz-Signature=supersecret",
            origin
        ),
        "GET /blobs/signed-url"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/custom/550e8400-e29b-41d4-a716-446655440000/items/0123456789abcdef0123/status",
            origin
        ),
        "GET /custom/:id/items/:id/status"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/organizations/org-1/members",
            origin
        ),
        "GET /organizations/:id/members"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "https://api.tearleads.test/widgets/user-99/status",
            origin
        ),
        "GET /widgets/:id/status"
    );
    assert_eq!(
        format_endpoint_label(
            HttpMethod::Get,
            "http://127.0.0.1:41234/secret/path",
            "http://127.0.0.1:4123"
        ),
        "GET /blobs/signed-url"
    );
}

#[test]
fn tracing_http_port_records_statuses_server_timing_and_errors() {
    let origin = "https://api.tearleads.test";
    let clock = Rc::new(Cell::new(1_700_000_000_000_u64));
    let clock_for_tracer = Rc::clone(&clock);
    let tracer = Tracer::with_synthetic_clock(true, move || clock_for_tracer.get(), None);
    let mut responses = VecDeque::new();
    responses.push_back((
        35,
        Ok(HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "Server-Timing".to_owned(),
                value: "total;dur=12.6, db;dur=3.2".to_owned(),
            }],
            body: b"{}".to_vec(),
        }),
    ));
    responses.push_back((
        12,
        Ok(HttpResponse {
            status: 404,
            headers: Vec::new(),
            body: b"{}".to_vec(),
        }),
    ));
    responses.push_back((15, Err(PortError::Io("connection reset".to_owned()))));

    let mut port = TracingHttpPort::new(
        ScriptedMockHttp { clock, responses },
        origin,
        tracer.clone(),
    );
    assert!(
        port.send(&make_req(
            HttpMethod::Get,
            "https://api.tearleads.test/documents/doc-1/attachments"
        ))
        .is_ok()
    );
    assert!(
        port.send(&make_req(
            HttpMethod::Get,
            "https://r2.storage.example/bucket/obj?sig=secret"
        ))
        .is_ok()
    );
    assert!(
        port.send(&make_req(
            HttpMethod::Post,
            "https://api.tearleads.test/documents/doc-1/sync"
        ))
        .is_err()
    );
    tracer.summary();

    let mut io = MockIo::new();
    tracer.flush(&mut io);
    assert!(io.stderr.iter().any(|l| {
        l.contains(
            "api #1 <- GET /documents/:id/attachments succeeded in 35ms (server 13ms, db 3ms)",
        )
    }));
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("api #2 <- GET /blobs/signed-url http 404 in 12ms"))
    );
    assert!(
        io.stderr
            .iter()
            .any(|l| l.contains("api #3 <- POST /documents/:id/sync error in 15ms"))
    );
    assert!(
        !io.stderr
            .iter()
            .any(|l| l.contains("supersecret") || l.contains("sig=secret"))
    );
}

#[test]
fn cli_trace_flag_and_env_default_emit_spans_and_http_summary_only_when_enabled()
-> Result<(), CliError> {
    let alice = make_identity(0x52)?;
    let server = MockAuthServer::start(
        String::new(),
        vec![(
            alice.fingerprint.clone(),
            "user-trace".to_owned(),
            alice.public_key.clone(),
        )],
    )?;

    // 1. Default (no --trace, trace_by_default = false): zero trace lines on stderr.
    let mut env_off = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    let mut io_off = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["whoami", "--key-stdin", "--api-url", &server.origin]),
        &mut env_off,
        &mut io_off,
    )?;
    assert!(
        io_off.stderr.is_empty(),
        "unexpected stderr: {:?}",
        io_off.stderr
    );

    // 2. Explicit --trace flag emits sign in/sign out spans, HTTP lines, and summary.
    let mut io_flag = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&[
            "whoami",
            "--trace",
            "--key-stdin",
            "--api-url",
            &server.origin,
        ]),
        &mut env_off,
        &mut io_flag,
    )?;
    assert!(io_flag.stderr.iter().any(|l| l.contains("sign in done in")));
    assert!(
        io_flag
            .stderr
            .iter()
            .any(|l| l.contains("POST /auth/challenge"))
    );
    assert!(
        io_flag
            .stderr
            .iter()
            .any(|l| l.contains("POST /auth/verify"))
    );
    assert!(
        io_flag
            .stderr
            .iter()
            .any(|l| l.contains("POST /auth/logout"))
    );
    assert!(io_flag.stderr.iter().any(|l| l.contains("summary: total")));

    // 3. TEARLEADS_TRACE=1 (trace_by_default = true) activates tracing without --trace.
    let mut env_default = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: true,
    };
    let mut io_env = MockIo::with_secret(&alice.phrase);
    run_cli(
        &argv(&["whoami", "--key-stdin", "--api-url", &server.origin]),
        &mut env_default,
        &mut io_env,
    )?;
    assert!(io_env.stderr.iter().any(|l| l.contains("sign in done in")));
    assert!(io_env.stderr.iter().any(|l| l.contains("summary: total")));
    Ok(())
}
