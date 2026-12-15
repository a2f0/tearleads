use tearleads_client::backup::header::{
    BACKUP_FLAG_ENCRYPTED, BACKUP_FORMAT_VERSION, encode_backup_chunk_header,
    encode_backup_file_header,
};
use tearleads_client::capabilities::{
    HostCapabilities, KeyMaterialStorage, StorageBackend, TargetPlatform,
};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    BulkCryptoBackend, BulkCryptoPort, ClockPort, HttpHeader, HttpMethod, HttpRequest, PortError,
    RngPort, SaveFileRequest, SqlQuery, SqlQueryResult, SqlValue, StoragePort, WebSocketFrame,
    WebSocketPort, WebSocketState,
};
use tearleads_proto::Message as _;
use tearleads_proto::client::v1::{
    EncodeBackupFileHeaderRequest, EncodeBackupFileHeaderResponse, GetEngineInfoRequest,
    GetEngineInfoResponse, HeldHeadEventKind, HeldHeadStatus, ParseHybridSearchQueryRequest,
    ParseHybridSearchQueryResponse, SyncLaneRunEventKind, SyncLaneRunStatus,
    TransitionHeldHeadRequest, TransitionHeldHeadResponse, TransitionSyncLaneRunRequest,
    TransitionSyncLaneRunResponse,
};
use tearleads_proto::v1::{PingRequest, PingResponse, RpcRequest, RpcResponse, rpc_response};
use tearleads_viewmodels::slice::{SliceId, SliceRevision};

use crate::native_crypto::NativeBulkCrypto;
use crate::native_drivers::{
    DeterministicRng, ManualClock, RecordingHostCapabilityPort, RecordingHttpPort,
    RecordingStoragePort, RecordingWebSocketPort,
};
use crate::native_host::{
    NativeEffectFailure, NativeEffectOutcome, NativeHostRuntime, SystemClock,
    cli_host_capabilities, native_host_capabilities,
};

fn build_test_runtime(
    capabilities: HostCapabilities,
) -> Result<
    NativeHostRuntime<
        RecordingStoragePort,
        RecordingHttpPort,
        RecordingWebSocketPort,
        ManualClock,
        DeterministicRng,
        RecordingHostCapabilityPort,
    >,
    PortError,
> {
    NativeHostRuntime::new(
        RecordingStoragePort::new(),
        RecordingHttpPort::new(),
        RecordingWebSocketPort::new(),
        ManualClock::new(1_700_000_000_000),
        DeterministicRng::from_seed(b"tearleads-native-test-seed"),
        RecordingHostCapabilityPort::new(capabilities),
    )
}

#[test]
fn native_bulk_crypto_seals_opens_and_authenticates_backup_chunks() {
    let crypto = NativeBulkCrypto::new();
    assert_eq!(crypto.backend(), BulkCryptoBackend::NativeRust);

    let mut rng = DeterministicRng::from_seed(b"backup-key-material");
    let mut key = [0_u8; 32];
    let mut salt = [0_u8; 16];
    let mut base_iv = [0_u8; 12];
    rng.fill_bytes(&mut key).unwrap();
    rng.fill_bytes(&mut salt).unwrap();
    rng.fill_bytes(&mut base_iv).unwrap();

    let file_header = encode_backup_file_header(true, Some(100_000.0), &salt, &base_iv).unwrap();
    assert_eq!(file_header.len(), 56);
    assert_eq!(
        u16::from_be_bytes([file_header[12], file_header[13]]),
        BACKUP_FORMAT_VERSION
    );
    assert_eq!(
        u16::from_be_bytes([file_header[14], file_header[15]]),
        BACKUP_FLAG_ENCRYPTED
    );

    let plaintext = b"native sqlite backup chunk payload";
    let ciphertext_len = f64::from(u32::try_from(plaintext.len() + 16).unwrap());
    let chunk_header = encode_backup_chunk_header(0.0, 1, true, ciphertext_len).unwrap();
    let sealed = crypto
        .seal_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, plaintext)
        .unwrap();
    let opened = crypto
        .open_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, &sealed)
        .unwrap();
    assert_eq!(opened.as_slice(), plaintext);

    // Tampering with ciphertext or chunk index must fail authentication.
    let mut tampered = sealed.clone();
    tampered[0] ^= 0xff;
    assert!(matches!(
        crypto.open_backup_chunk(&key, &base_iv, 0, &file_header, &chunk_header, &tampered),
        Err(PortError::CryptoFailed(_))
    ));
    assert!(matches!(
        crypto.open_backup_chunk(&key, &base_iv, 1, &file_header, &chunk_header, &sealed),
        Err(PortError::CryptoFailed(_))
    ));
    assert!(matches!(
        crypto.aes_256_gcm_seal(&[0_u8; 16], &base_iv, &[], plaintext),
        Err(PortError::InvalidInput(_))
    ));
    assert!(matches!(
        crypto.aes_256_gcm_open(&key, &[0_u8; 8], &[], &sealed),
        Err(PortError::InvalidInput(_))
    ));
    assert_eq!(crypto.sha256(b"").len(), 32);
}

#[test]
fn native_runtime_validates_host_capabilities_and_rejects_web_targets() {
    let native = build_test_runtime(native_host_capabilities()).unwrap();
    assert!(native.capability_evaluation().valid);
    assert!(native.capability_evaluation().supports_native_direct_io);
    assert!(!native.capability_evaluation().requires_web_crypto_bulk_aead);

    let cli = build_test_runtime(cli_host_capabilities()).unwrap();
    assert!(cli.capability_evaluation().valid);
    assert!(cli.capability_evaluation().supports_native_direct_io);

    let mut invalid_web = native_host_capabilities();
    invalid_web.target_platform = TargetPlatform::Web;
    assert!(matches!(
        build_test_runtime(invalid_web),
        Err(PortError::InvalidInput(_))
    ));

    let web_valid_for_browser = HostCapabilities {
        target_platform: TargetPlatform::Web,
        storage_backend: Some(StorageBackend::OpfsWorker),
        bulk_crypto_backend: Some(BulkCryptoBackend::WebCrypto),
        key_material_storage: Some(KeyMaterialStorage::NonExtractableCryptoKey),
        reuse_database_worker: false,
        persistent_storage: true,
        file_saver: true,
        file_viewer: false,
        password_keychain: false,
        scanner: false,
        #[cfg(feature = "billing")]
        purchases: false,
        #[cfg(feature = "billing")]
        direct_checkout: true,
        printing_enabled: true,
        native_cache_clear: false,
    };
    assert!(matches!(
        build_test_runtime(web_valid_for_browser),
        Err(PortError::InvalidInput(_))
    ));
}

fn sample_host_effects() -> Vec<HostEffect> {
    vec![
        HostEffect::ExecuteSql {
            request_id: 1,
            query: SqlQuery {
                sql: "INSERT INTO kv VALUES (?, ?)".to_owned(),
                bindings: vec![SqlValue::Text("k".to_owned()), SqlValue::Integer(42)],
            },
        },
        HostEffect::SendHttp {
            request_id: 2,
            request: HttpRequest {
                method: HttpMethod::Post,
                url: "https://api.example/sync".to_owned(),
                headers: vec![HttpHeader {
                    name: "content-type".to_owned(),
                    value: "application/json".to_owned(),
                }],
                body: b"{}".to_vec(),
            },
        },
        HostEffect::ConnectWebSocket {
            url: "wss://api.example/events".to_owned(),
        },
        HostEffect::SendWebSocket {
            frame: WebSocketFrame::Text("{\"type\":\"ping\"}".to_owned()),
        },
        HostEffect::ScheduleTimer {
            timer_id: 9,
            delay_ms: 500,
        },
        HostEffect::CancelTimer { timer_id: 9 },
        HostEffect::SaveFile {
            request_id: 3,
            request: SaveFileRequest {
                file_name: "backup.tbu".to_owned(),
                mime_type: "application/octet-stream".to_owned(),
                bytes: vec![1, 2, 3],
            },
        },
        HostEffect::ClearNativeCache { request_id: 4 },
        HostEffect::InvalidateSlices {
            slice_keys: vec![
                "explorer".to_owned(),
                "sync-queues".to_owned(),
                "explorer".to_owned(),
            ],
        },
        HostEffect::CloseWebSocket {
            code: Some(1000),
            reason: Some("done".to_owned()),
        },
    ]
}

#[test]
fn native_runtime_executes_all_host_effects_and_isolates_viewmodel_slices() {
    let mut runtime = build_test_runtime(native_host_capabilities()).unwrap();
    let scope_a = "native-db:identity-a";
    let scope_b = "native-db:identity-b";
    let session_id = runtime
        .sessions_mut()
        .create(scope_a.to_owned())
        .unwrap()
        .id;
    let effects = sample_host_effects();

    let batch = runtime.execute_effects(Some(session_id), Some(scope_a), &effects);
    assert!(batch.is_ok());
    let outcomes = batch.completed;
    assert_eq!(outcomes.len(), effects.len());
    assert_eq!(
        outcomes[4],
        NativeEffectOutcome::TimerScheduled {
            timer_id: 9,
            fire_at_ms: 1_700_000_000_500,
        }
    );
    assert_eq!(
        outcomes[8],
        NativeEffectOutcome::SlicesInvalidated {
            dirty_revisions: vec![
                (SliceId::Explorer, SliceRevision(1)),
                (SliceId::SyncQueues, SliceRevision(1)),
            ],
        }
    );
    assert_eq!(runtime.storage().executed_queries().len(), 1);
    assert_eq!(runtime.http().recorded_requests().len(), 1);
    assert_eq!(runtime.websocket().state(), WebSocketState::Closed);
    assert_eq!(runtime.websocket().sent_frames().len(), 1);
    assert_eq!(runtime.host_capabilities().saved_files().len(), 1);
    assert_eq!(runtime.host_capabilities().cache_clears(), 1);

    let session = runtime.sessions().get(session_id, scope_a).unwrap();
    assert_eq!(session.revision(SliceId::Explorer), SliceRevision(1));
    assert_eq!(session.revision(SliceId::SyncQueues), SliceRevision(1));
    assert_eq!(session.revision(SliceId::Runtime), SliceRevision(0));

    // Cross-scope invalidation must be rejected cleanly.
    let foreign_err = runtime.execute_effect(
        Some(session_id),
        Some(scope_b),
        &HostEffect::InvalidateSlices {
            slice_keys: vec!["explorer".to_owned()],
        },
    );
    assert!(matches!(foreign_err, Err(PortError::Unavailable(_))));

    // Unknown slice key and missing session/scope must be rejected cleanly.
    let bad_slice = runtime.execute_effect(
        Some(session_id),
        Some(scope_a),
        &HostEffect::InvalidateSlices {
            slice_keys: vec!["nonexistent".to_owned()],
        },
    );
    assert!(matches!(bad_slice, Err(PortError::InvalidInput(_))));
    let missing_scope = runtime.execute_effect(
        Some(session_id),
        None,
        &HostEffect::InvalidateSlices {
            slice_keys: vec!["explorer".to_owned()],
        },
    );
    assert!(matches!(missing_scope, Err(PortError::InvalidInput(_))));
    let missing_session = runtime.execute_effect(
        None,
        Some(scope_a),
        &HostEffect::InvalidateSlices {
            slice_keys: vec!["explorer".to_owned()],
        },
    );
    assert!(matches!(missing_session, Err(PortError::InvalidInput(_))));
}

#[test]
fn execute_effects_preserves_completed_outcomes_before_middle_failure_and_enforces_capabilities() {
    let mut cli_runtime = build_test_runtime(cli_host_capabilities()).unwrap();
    let batch = cli_runtime.execute_effects(
        None,
        None,
        &[
            HostEffect::ExecuteSql {
                request_id: 10,
                query: SqlQuery {
                    sql: "INSERT INTO audit VALUES (1)".to_owned(),
                    bindings: Vec::new(),
                },
            },
            HostEffect::ClearNativeCache { request_id: 11 },
            HostEffect::SaveFile {
                request_id: 12,
                request: SaveFileRequest {
                    file_name: "never-written.tbu".to_owned(),
                    mime_type: "application/octet-stream".to_owned(),
                    bytes: vec![9],
                },
            },
        ],
    );
    assert!(!batch.is_ok());
    assert_eq!(batch.completed.len(), 1);
    assert!(matches!(
        batch.completed[0],
        NativeEffectOutcome::Sql { request_id: 10, .. }
    ));
    assert_eq!(
        batch.failure,
        Some(NativeEffectFailure {
            index: 1,
            error: PortError::Unavailable(
                "host capability profile does not enable native_cache_clear".to_owned(),
            ),
        })
    );
    // Subsequent effects did not run after the failure at index 1.
    assert_eq!(cli_runtime.storage().executed_queries().len(), 1);
    assert_eq!(cli_runtime.host_capabilities().saved_files().len(), 0);
}

#[test]
fn native_runtime_dispatches_all_core_and_client_services_in_process() {
    let runtime = build_test_runtime(native_host_capabilities()).unwrap();
    let call = |method: &str, payload: Vec<u8>| -> Vec<u8> {
        let req = RpcRequest {
            method: method.to_owned(),
            payload,
        };
        let raw = runtime.dispatch_rpc_bytes(req.encode_to_vec());
        let resp = RpcResponse::decode(raw.as_slice()).unwrap();
        match &resp.result {
            Some(rpc_response::Result::Payload(bytes)) => bytes.clone(),
            other => panic!("unexpected rpc result for {method}: {other:?}"),
        }
    };

    let ping = PingResponse::decode(
        call(
            "tearleads.core.v1.CoreService/Ping",
            PingRequest {
                message: "native-direct".to_owned(),
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(ping.message, "native-direct");

    let info = GetEngineInfoResponse::decode(
        call(
            "tearleads.client.v1.ClientEngineService/GetEngineInfo",
            GetEngineInfoRequest {}.encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(info.supported_ports.len(), 9);

    let lane = TransitionSyncLaneRunResponse::decode(
        call(
            "tearleads.client.v1.ClientSyncService/TransitionSyncLaneRun",
            TransitionSyncLaneRunRequest {
                state: Some(tearleads_proto::client::v1::SyncLaneRunState {
                    status: SyncLaneRunStatus::Idle.into(),
                    token_id: 0,
                }),
                event_kind: SyncLaneRunEventKind::Start.into(),
                event_token_id: 7,
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(
        lane.state.unwrap().status,
        i32::from(SyncLaneRunStatus::Running)
    );

    let header = EncodeBackupFileHeaderResponse::decode(
        call(
            "tearleads.client.v1.ClientBackupService/EncodeBackupFileHeader",
            EncodeBackupFileHeaderRequest {
                encrypted: false,
                has_kdf_iterations: false,
                kdf_iterations: 0.0,
                salt: Vec::new(),
                base_iv: Vec::new(),
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(header.header_bytes.len(), 56);

    let fts = ParseHybridSearchQueryResponse::decode(
        call(
            "tearleads.client.v1.ClientPersistenceService/ParseHybridSearchQuery",
            ParseHybridSearchQueryRequest {
                raw_query: "café backup".to_owned(),
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert!(!fts.is_empty);

    let head = TransitionHeldHeadResponse::decode(
        call(
            "tearleads.client.v1.ClientSubsystemsService/TransitionHeldHead",
            TransitionHeldHeadRequest {
                status: HeldHeadStatus::Eligible.into(),
                event_kind: HeldHeadEventKind::HeldLoaded.into(),
            }
            .encode_to_vec(),
        )
        .as_slice(),
    )
    .unwrap();
    assert_eq!(head.status, i32::from(HeldHeadStatus::HeldSent));
}

#[test]
fn recording_storage_batch_rolls_back_on_error_and_clock_advances() {
    let mut storage = RecordingStoragePort::new();
    storage.push_result(Ok(SqlQueryResult::default())); // BEGIN
    storage.push_result(Ok(SqlQueryResult::default())); // stmt 1
    storage.push_result(Err(PortError::Busy("locked".to_owned()))); // stmt 2
    let queries = vec![
        SqlQuery {
            sql: "INSERT INTO a VALUES (1)".to_owned(),
            bindings: Vec::new(),
        },
        SqlQuery {
            sql: "INSERT INTO b VALUES (2)".to_owned(),
            bindings: Vec::new(),
        },
    ];
    let err = storage.exec_batch(&queries).unwrap_err();
    assert!(matches!(err, PortError::Busy(_)));
    let sqls: Vec<&str> = storage
        .executed_queries()
        .iter()
        .map(|q| q.sql.as_str())
        .collect();
    assert_eq!(
        sqls,
        vec![
            "BEGIN",
            "INSERT INTO a VALUES (1)",
            "INSERT INTO b VALUES (2)",
            "ROLLBACK",
        ]
    );

    let mut clock = ManualClock::new(100);
    clock.advance_ms(250);
    assert_eq!(clock.now_ms(), 350);
    assert!(SystemClock.now_ms() > 0);
}
