//! Regression tests for blocking step-runner `202 -> 503`
//! `AmbiguousPreparationOutcome` / `PreparationExhausted` parity and
//! `HydrateAttachmentsStep` ranged `206` download + unranged size cap enforcement.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use std::collections::VecDeque;

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::test_support::{FixedClock, TestRng};

use crate::sync::SyncError;
use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, BlobDownloadSourceWire,
    DocumentAttachmentSlotIntent,
};
use crate::sync::hex_lower;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach_hydrate_download::{
    BlobDownloadStep, HydrateDownloadLimits, MAX_HYDRATE_BLOB_BYTES, advance_blob_download,
    start_blob_download,
};
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    run_step_machine_blocking,
};
use crate::sync::transport::http::{SessionContext, SyncHttpClient};

struct QueuedHttp(VecDeque<HttpResponse>);

impl HttpPort for QueuedHttp {
    fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.0
            .pop_front()
            .ok_or_else(|| PortError::Io("unexpected HTTP request".to_owned()))
    }
}

fn json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

fn make_author(seed: u8) -> ContainerMutationAuthor {
    let (pk, sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: "d-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    }
}

#[test]
fn blocking_step_runner_preserves_ambiguous_503_and_prep_exhausted_attempts() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(55), CallerUnwrapKeys::default(), "documents", 1);
    let mut rng = TestRng(3);
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(1_775_044_800_000);

    let prep_202 = || {
        json_resp(
            202,
            &json!({
                "code": "principal_history_preparation_pending",
                "committed": false,
                "progressToken": "tok-prep",
            }),
        )
    };

    // Case 1: 202 followed by ambiguous 503 -> AmbiguousPreparationOutcome
    let mut http1 = QueuedHttp(VecDeque::from([
        prep_202(),
        json_resp(
            503,
            &json!({ "code": "temporary_unavailable", "error": "down" }),
        ),
    ]));
    let mut client1 = SyncHttpClient::new("https://api.example", &mut http1, &clock).unwrap();
    client1
        .set_session(SessionContext {
            user_id: "u-1".to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 0,
            login_ws_ticket: None,
        })
        .unwrap();
    client1.set_preparation_wait_hook(|_| {});
    let mut issued = false;
    let err1 = run_step_machine_blocking(
        &mut exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut storage,
            &mut client1,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        "2026-04-07T00:00:00.000Z",
        |deps, incoming| {
            if !issued {
                issued = true;
                return Ok(SyncStepProgress::NeedHttp(deps.env.build_json_request(
                    HttpMethod::Post,
                    "/containers/c1/rekey",
                    Some(&json!({})),
                    true,
                )?));
            }
            let _ = decode_step_json_response(incoming.unwrap())?;
            Ok(SyncStepProgress::Done(()))
        },
    )
    .unwrap_err();
    assert!(
        matches!(err1, SyncError::AmbiguousPreparationOutcome(_)),
        "expected AmbiguousPreparationOutcome, got {err1:?}"
    );

    // Case 2: 3 consecutive 202 responses with max_preparation_attempts=3 -> PreparationExhausted { attempts: 3 }
    let mut http2 = QueuedHttp(VecDeque::from([prep_202(), prep_202(), prep_202()]));
    let mut client2 = SyncHttpClient::new("https://api.example", &mut http2, &clock).unwrap();
    client2
        .set_session(SessionContext {
            user_id: "u-1".to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 0,
            login_ws_ticket: None,
        })
        .unwrap();
    client2.set_max_preparation_attempts(3);
    client2.set_preparation_wait_hook(|_| {});
    let mut issued2 = false;
    let err2 = run_step_machine_blocking(
        &mut exec,
        &mut crate::sync::transport::lane_ports::SyncLanePorts::new(
            &mut storage,
            &mut client2,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        "2026-04-07T00:00:00.000Z",
        |deps, incoming| {
            if !issued2 {
                issued2 = true;
                return Ok(SyncStepProgress::NeedHttp(deps.env.build_json_request(
                    HttpMethod::Post,
                    "/containers/c1/rekey",
                    Some(&json!({})),
                    true,
                )?));
            }
            let _ = decode_step_json_response(incoming.unwrap())?;
            Ok(SyncStepProgress::Done(()))
        },
    )
    .unwrap_err();
    assert!(
        matches!(
            err2,
            SyncError::PreparationExhausted(ref ex)
                if ex.attempts == 3 && ex.progress_token.as_deref() == Some("tok-prep")
        ),
        "expected PreparationExhausted with attempts=3, got {err2:?}"
    );
}

#[test]
fn ranged_blob_download_assembles_chunks_and_enforces_unranged_limit() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(66), CallerUnwrapKeys::default(), "documents", 1);
    let mut rng = TestRng(5);
    let mut held = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-07T00:00:00.000Z",
    };
    let deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };

    let blob_bytes: Vec<u8> = (0..2500_usize)
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect();
    let blob_sha = hex_lower(&sha256_bytes(&blob_bytes));
    let slot = DocumentAttachmentSlotIntent {
        slot_id: "slot-ranged".to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        content_sha256: "0".repeat(64),
        max_encrypted_bytes: None,
    };
    let binding = BlobAttachmentSummaryWire {
        binding_id: "bind-1".to_owned(),
        blob_id: "blob-ranged-1".to_owned(),
        slot_id: "slot-ranged".to_owned(),
        previous_binding_id: None,
        document_manifest_hash: "a".repeat(64),
        content_key_epoch: 1,
        bytes_missing: false,
        content_key_bundle: Value::Null,
        blob_kek_targets: Value::Array(Vec::new()),
        binding_event: Value::Null,
        write_header: json!({ "ciphertextHash": blob_sha }),
        write_authorization: Value::Null,
    };
    let signed_desc = BlobDownloadDescriptorWire {
        blob_id: "blob-ranged-1".to_owned(),
        byte_length: 2500,
        sha256: blob_sha.clone(),
        source: BlobDownloadSourceWire::SignedUrl {
            url: "https://r2.example/blob-ranged-1".to_owned(),
            expires_at: "2026-04-08T00:00:00.000Z".to_owned(),
        },
    };
    let limits = HydrateDownloadLimits {
        range_chunk_bytes: 1024,
        max_download_bytes: Some(MAX_HYDRATE_BLOB_BYTES),
        unranged_byte_cap: Some(1024),
    };

    // 1) SignedUrl > range_chunk_bytes fetches 3 exact 206 chunks and verifies total SHA-256.
    let (mut req, mut mode) =
        start_blob_download(&deps, limits, &slot, &binding, &signed_desc).unwrap();
    let mut ranges = Vec::new();
    let assembled = loop {
        let range_hdr = req
            .headers
            .iter()
            .find(|h| h.name.eq_ignore_ascii_case("range"))
            .map(|h| h.value.clone())
            .expect("expected Range header");
        ranges.push(range_hdr.clone());
        let (s, e) = range_hdr
            .strip_prefix("bytes=")
            .unwrap()
            .split_once('-')
            .unwrap();
        let start: usize = s.parse().unwrap();
        let end: usize = e.parse().unwrap();
        let resp = HttpResponse {
            status: 206,
            headers: vec![HttpHeader {
                name: "content-range".to_owned(),
                value: format!("bytes {start}-{end}/2500"),
            }],
            body: blob_bytes[start..=end].to_vec(),
        };
        match advance_blob_download(&deps, limits, &slot, &binding, &signed_desc, mode, resp)
            .unwrap()
        {
            BlobDownloadStep::NeedNextChunk {
                req: next_req,
                mode: next_mode,
            } => {
                req = next_req;
                mode = next_mode;
            }
            BlobDownloadStep::Done(full) => break full,
        }
    };
    assert_eq!(
        ranges,
        vec!["bytes=0-1023", "bytes=1024-2047", "bytes=2048-2499"]
    );
    assert_eq!(assembled, blob_bytes);

    // 2) Mismatched Content-Range is rejected.
    let (_req0, mode0) = start_blob_download(&deps, limits, &slot, &binding, &signed_desc).unwrap();
    let bad_cr = HttpResponse {
        status: 206,
        headers: vec![HttpHeader {
            name: "content-range".to_owned(),
            value: "bytes 0-1023/9999".to_owned(),
        }],
        body: blob_bytes[0..1024].to_vec(),
    };
    assert!(
        advance_blob_download(&deps, limits, &slot, &binding, &signed_desc, mode0, bad_cr).is_err()
    );

    // 3) Api source > max_unranged_download_bytes fails terminally BEFORE any HTTP request.
    let api_desc = BlobDownloadDescriptorWire {
        blob_id: "blob-api-big".to_owned(),
        byte_length: 2500,
        sha256: blob_sha,
        source: BlobDownloadSourceWire::Api,
    };
    let err = start_blob_download(&deps, limits, &slot, &binding, &api_desc)
        .err()
        .expect("oversized unranged Api blob must fail");
    assert!(matches!(
        err,
        SyncError::BlobExceedsHydrationLimit(lim)
            if lim.byte_length == 2500 && lim.limit_bytes == 1024
    ));

    // 4) SignedUrl > MAX_HYDRATE_BLOB_BYTES fails terminally BEFORE any HTTP request.
    let huge_desc = BlobDownloadDescriptorWire {
        blob_id: "blob-huge".to_owned(),
        byte_length: MAX_HYDRATE_BLOB_BYTES + 1,
        sha256: "b".repeat(64),
        source: BlobDownloadSourceWire::SignedUrl {
            url: "https://r2.example/blob-huge".to_owned(),
            expires_at: "2026-04-08T00:00:00.000Z".to_owned(),
        },
    };
    let huge_err = start_blob_download(&deps, limits, &slot, &binding, &huge_desc)
        .err()
        .expect("blob over MAX_HYDRATE_BLOB_BYTES must fail");
    assert!(matches!(
        huge_err,
        SyncError::BlobExceedsHydrationLimit(lim) if lim.limit_bytes == MAX_HYDRATE_BLOB_BYTES
    ));

    // 5) Default (native/CLI) limits leave max_download_bytes unbounded and start ranged GET.
    let (native_req, _) = start_blob_download(
        &deps,
        HydrateDownloadLimits::default(),
        &slot,
        &binding,
        &huge_desc,
    )
    .expect("default native limits must allow >256 MiB ranged downloads");
    assert!(
        native_req
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("range"))
    );
}
