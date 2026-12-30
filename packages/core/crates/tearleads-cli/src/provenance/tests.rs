use std::fs;
use std::path::Path;

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
    record_blob_verified_attribution,
};
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
    record_container_verified_attribution,
};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, VerifiedPeerAuthor, replace_document_verified_attribution,
};
use tearleads_client::repos::documents::{DocumentSyncFailure, set_document_sync_failure};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, replace_own_device_labels};
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::crdt::{create_document_with_peer_id, encode_base64, export_all_updates};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::targets::TargetName;

use crate::args::{Command, HistoryCommand, parse_cli_args};
use crate::cli_backup_fs_tests::{make_saved_env, seed_rich_account_store};
use crate::cli_online_sync_tests::make_loopback_env;
use crate::error::CliError;
use crate::online_sync_mock_crypto::{BLOB_ATT_ID, DOC_NOTE};
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, TestIdentity, argv, make_identity};

#[test]
fn parses_and_validates_attribution_and_history_flags() -> Result<(), CliError> {
    let parsed = parse_cli_args(&argv(&[
        "attribution",
        "/Projects/Plan.md",
        "--offline",
        "--json",
    ]))?;
    assert_eq!(
        parsed.command,
        Command::Attribution {
            target: "/Projects/Plan.md".to_owned(),
            offline: true,
            json: true,
        }
    );

    let verify = parse_cli_args(&argv(&["history", "verify", "doc-1", "--json"]))?;
    assert_eq!(
        verify.command,
        Command::History(HistoryCommand::Verify {
            target: "doc-1".to_owned(),
            json: true,
        })
    );

    assert!(matches!(
        parse_cli_args(&argv(&["ls", "--json"])),
        Err(CliError::Usage(_))
    ));
    assert!(matches!(
        parse_cli_args(&argv(&["attribution", "doc-1", "--offline", "--ephemeral"])),
        Err(CliError::Usage(_))
    ));
    assert!(matches!(
        parse_cli_args(&argv(&["history", "verify", "doc-1", "--offline"])),
        Err(CliError::Usage(_))
    ));
    assert!(matches!(
        parse_cli_args(&argv(&["history", "bogus", "doc-1"])),
        Err(CliError::Usage(_))
    ));
    Ok(())
}

fn seed_offline_container_meta_and_skey(db: &mut impl StoragePort) -> Result<(), CliError> {
    let _ = replace_document_verified_attribution(
        db,
        "container-metadata",
        "c-projects",
        &[
            IncomingAttributionUpdate {
                update_id: "meta-upd-1".to_owned(),
                writer_user_id: "user-cli-test".to_owned(),
                writer_device_id: "dev-alice".to_owned(),
                writer_key_fingerprint: "fp-alice-123456".to_owned(),
                authority_kind: AttributionAuthorityKind::Direct,
                signed_at: "2026-04-01T10:01:00Z".to_owned(),
                server_created_at: "2026-04-01T10:01:01Z".to_owned(),
                transparency: TransparencyProofCoords::default(),
                spans: vec![IncomingAttributionSpan {
                    peer_id: "2".to_owned(),
                    start_counter: 0,
                    end_counter: 4,
                    peer_author: None,
                }],
            },
            IncomingAttributionUpdate {
                update_id: "meta-upd-unattributed".to_owned(),
                writer_user_id: String::new(),
                writer_device_id: String::new(),
                writer_key_fingerprint: String::new(),
                authority_kind: AttributionAuthorityKind::LocalUncommitted,
                signed_at: String::new(),
                server_created_at: String::new(),
                transparency: TransparencyProofCoords::default(),
                spans: vec![IncomingAttributionSpan {
                    peer_id: "3".to_owned(),
                    start_counter: 0,
                    end_counter: 2,
                    peer_author: None,
                }],
            },
        ],
    )?;
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "document_attachment_blob_projection"
                ("local_id", "slot_id", "blob_id", "storage_key", "mime_type", "byte_length", "content_sha256", "updated_at")
                VALUES ('doc-plan', 'slot-diagram', NULL, 'skey-no-blob', 'image/png', 64, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '2026-04-01T10:07:00Z')"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    Ok(())
}

fn seed_offline_blob_and_span_rows(db: &mut impl StoragePort) -> Result<(), CliError> {
    let _ = replace_document_verified_attribution(
        db,
        "documents",
        "doc-plan",
        &[IncomingAttributionUpdate {
            update_id: "upd-1".to_owned(),
            writer_user_id: "user-cli-test".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice-123456".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-01T10:06:00Z".to_owned(),
            server_created_at: "2026-04-01T10:06:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan {
                peer_id: "1".to_owned(),
                start_counter: 0,
                end_counter: 12,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "user-cli-test".to_owned(),
                    author_device_id: "dev-alice".to_owned(),
                    author_key_fingerprint: "fp-alice-123456".to_owned(),
                    authority_kind: AttributionAuthorityKind::Authored,
                }),
            }],
        }],
    )?;
    seed_offline_container_meta_and_skey(db)?;
    record_blob_verified_attribution(
        db,
        &[BlobVerifiedAttributionRecord {
            blob_id: "blob-diagram".to_owned(),
            event_hash: "ev-bind-1".to_owned(),
            document_id: "srv-doc-plan".to_owned(),
            local_id: Some("doc-plan".to_owned()),
            slot_id: "slot-diagram".to_owned(),
            binding_id: "bind-1".to_owned(),
            previous_binding_id: None,
            event_type: BlobAttributionEventType::Bind,
            binder_user_id: "user-cli-test".to_owned(),
            binder_device_id: "dev-alice".to_owned(),
            binder_key_fingerprint: "fp-alice-123456".to_owned(),
            binder_signed_at: "2026-04-01T10:07:00Z".to_owned(),
            uploader: Some(VerifiedBlobUploader {
                user_id: "user-bob".to_owned(),
                device_id: "dev-bob".to_owned(),
                key_fingerprint: "fp-bob-999999".to_owned(),
                signed_at: "2026-04-01T10:06:30Z".to_owned(),
                write_header_hash: Some("wh-diagram".to_owned()),
            }),
            document_manifest_hash: "dmh-1".to_owned(),
            transparency: TransparencyProofCoords::default(),
        }],
    )?;
    Ok(())
}

fn seed_offline_provenance_rows(data_dir: &Path, id: &TestIdentity) -> Result<(), CliError> {
    let mut store = NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Production,
        &id.fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    let api_origin = TargetName::Production.api_origin();
    replace_own_device_labels(
        store.db_mut(),
        api_origin,
        "user-cli-test",
        &[OwnDeviceLabelRecord {
            identity_trust_domain: api_origin.to_owned(),
            user_id: "user-cli-test".to_owned(),
            device_id: "dev-alice".to_owned(),
            label: Some("Alice\x1b[31mMac".to_owned()),
            descriptor_json: Some(r#"{"platform":"macos"}"#.to_owned()),
            updated_at: "2026-04-01T10:00:00Z".to_owned(),
        }],
    )?;
    record_container_verified_attribution(
        store.db_mut(),
        &[
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Container,
                object_id: "c-projects".to_owned(),
                event_hash: "ev-ctr-create".to_owned(),
                organization_id: "org-1".to_owned(),
                epoch: 1,
                manifest_hash: Some("cmh-1".to_owned()),
                previous_manifest_hash: None,
                event_id: "ceid-1".to_owned(),
                event_type: "container.create".to_owned(),
                signer_user_id: "user-cli-test".to_owned(),
                signer_device_id: "dev-alice".to_owned(),
                signer_key_fingerprint: "fp-alice-123456".to_owned(),
                signed_at: "2026-04-01T10:00:00Z".to_owned(),
                detail_json: "{}".to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Container,
                object_id: "c-projects".to_owned(),
                event_hash: "ev-ctr-grant".to_owned(),
                organization_id: "org-1".to_owned(),
                epoch: 2,
                manifest_hash: Some("cmh-2".to_owned()),
                previous_manifest_hash: Some("cmh-1".to_owned()),
                event_id: "ceid-2".to_owned(),
                event_type: "container.grant".to_owned(),
                signer_user_id: "user-cli-test".to_owned(),
                signer_device_id: "dev-alice".to_owned(),
                signer_key_fingerprint: "fp-alice-123456".to_owned(),
                signed_at: "2026-04-01T10:02:00Z".to_owned(),
                detail_json:
                    r#"{"accessLevel":"write","subjectId":"user-bob","subjectType":"user"}"#
                        .to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Document,
                object_id: "srv-doc-plan".to_owned(),
                event_hash: "ev-doc-link".to_owned(),
                organization_id: "org-1".to_owned(),
                epoch: 1,
                manifest_hash: Some("dmh-1".to_owned()),
                previous_manifest_hash: None,
                event_id: "deid-1".to_owned(),
                event_type: "document.link".to_owned(),
                signer_user_id: "user-cli-test".to_owned(),
                signer_device_id: "dev-alice".to_owned(),
                signer_key_fingerprint: "fp-alice-123456".to_owned(),
                signed_at: "2026-04-01T10:05:00Z".to_owned(),
                detail_json: r#"{"containerId":"c-projects"}"#.to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Document,
                object_id: "srv-doc-plan".to_owned(),
                event_hash: "ev-doc-purge".to_owned(),
                organization_id: "org-1".to_owned(),
                epoch: 0,
                manifest_hash: None,
                previous_manifest_hash: Some("dmh-1".to_owned()),
                event_id: "deid-2".to_owned(),
                event_type: "document.purge".to_owned(),
                signer_user_id: "user-cli-test".to_owned(),
                signer_device_id: "dev-alice".to_owned(),
                signer_key_fingerprint: "fp-alice-123456".to_owned(),
                signed_at: "2026-04-01T10:09:00Z".to_owned(),
                detail_json: "{}".to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
        ],
    )?;
    seed_offline_blob_and_span_rows(store.db_mut())?;
    store.close_now();
    Ok(())
}

#[test]
fn offline_attribution_reports_container_document_blob_and_sanitizes_text() -> Result<(), CliError>
{
    let id = make_identity(0x61)?;
    let tmp = TempDirGuard::new("attr-offline")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    seed_rich_account_store(&data_dir, &id)?;
    seed_offline_provenance_rows(&data_dir, &id)?;

    let mut env = make_saved_env(data_dir, &id)?;

    // 1. Container target via VFS path (text mode verifies control-char stripping).
    let mut ctr_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "/Projects", "--offline"]),
        &mut env,
        &mut ctr_io,
    )?;
    let ctr_out = ctr_io.stdout_str();
    assert!(ctr_out.contains("container.create"), "stdout: {ctr_out}");
    assert!(
        ctr_out.contains("subject=user:user-bob level=write"),
        "grant detail must appear in text output: {ctr_out}"
    );
    assert!(
        !ctr_out.contains('\x1b'),
        "ANSI escape must be stripped from text output: {ctr_out}"
    );

    // 1b. Container target in JSON confirms metadata contributors load via
    // local_id = container_id (even without metadata_document_id) and skip empty writers.
    let mut ctr_json_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "c-projects", "--offline", "--json"]),
        &mut env,
        &mut ctr_json_io,
    )?;
    let ctr_json: Value = serde_json::from_str(&ctr_json_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(
        ctr_json["metadataContributors"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(ctr_json["metadataSpans"].as_array().map(Vec::len), Some(1));

    // 2. Document target via VFS path (--json mode).
    let mut doc_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "/Projects/Plan.md", "--offline", "--json"]),
        &mut env,
        &mut doc_io,
    )?;
    let doc_json: Value =
        serde_json::from_str(&doc_io.stdout_str()).map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(doc_json["kind"], "document");
    assert_eq!(doc_json["localId"], "doc-plan");
    assert_eq!(doc_json["spans"].as_array().map(Vec::len), Some(1));
    assert_eq!(doc_json["linkEvents"].as_array().map(Vec::len), Some(2));
    assert_eq!(
        doc_json["attachmentEvents"].as_array().map(Vec::len),
        Some(1)
    );
    let mut doc_txt_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "/Projects/Plan.md", "--offline"]),
        &mut env,
        &mut doc_txt_io,
    )?;
    let doc_txt = doc_txt_io.stdout_str();
    assert!(doc_txt.contains("document.purge"), "doc text: {doc_txt}");
    assert!(
        !doc_txt.contains("epoch 0"),
        "terminal events must omit sentinel epoch 0: {doc_txt}"
    );

    // 3. Blob target via raw blob_id (--json mode).
    assert_offline_blob_targets(&mut env)?;
    Ok(())
}

fn assert_offline_blob_targets<
    K: tearleads_host::keychain::KeychainBackend,
    F: crate::io_ctx::HttpPortFactory,
>(
    env: &mut crate::io_ctx::CliEnv<K, F>,
) -> Result<(), CliError> {
    let mut blob_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "blob-diagram", "--offline", "--json"]),
        env,
        &mut blob_io,
    )?;
    let blob_json: Value = serde_json::from_str(&blob_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(blob_json["kind"], "blob");
    assert_eq!(blob_json["events"][0]["uploaderUserId"], "user-bob");
    assert_eq!(blob_json["events"][0]["binderUserId"], "user-cli-test");

    // 4. Storage-key target with blob_id = NULL resolves via local_id/slot_id and notes local-only detaches.
    let mut skey_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "skey-no-blob", "--offline", "--json"]),
        env,
        &mut skey_io,
    )?;
    let skey_json: Value = serde_json::from_str(&skey_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(skey_json["kind"], "blob");
    assert!(skey_json["blobId"].is_null());
    assert_eq!(skey_json["events"].as_array().map(Vec::len), Some(1));

    let mut blob_txt_io = MockIo::new();
    run_cli(
        &argv(&["attribution", "blob-diagram", "--offline"]),
        env,
        &mut blob_txt_io,
    )?;
    assert!(
        blob_txt_io
            .stdout_str()
            .contains("detach events reflect detaches performed on this device")
    );
    Ok(())
}

fn corrupt_local_doc_history(data_dir: &Path, id: &TestIdentity) -> Result<(), CliError> {
    let mut store = NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Development,
        &id.fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    let _ = set_document_sync_failure(
        store.db_mut(),
        "documents",
        DOC_NOTE,
        &DocumentSyncFailure::None,
        "2026-04-01T10:00:00Z",
    );
    let tampered =
        create_document_with_peer_id(202).map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&tampered, "note").map_err(|e| CliError::Runtime(e.to_string()))?;
    set_document_text(&tampered, "FORGED UNSIGNED LOCAL EDIT")
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let forged_bytes =
        export_all_updates(&tampered).map_err(|e| CliError::Runtime(e.to_string()))?;
    for sql in [
        "DELETE FROM document_history_checkpoints WHERE app_kind = 'documents' AND local_id = ?1",
        "DELETE FROM document_history_updates WHERE app_kind = 'documents' AND local_id = ?1",
    ] {
        let _ = store
            .db_mut()
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: vec![SqlValue::Text(DOC_NOTE.to_owned())],
            })
            .map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    append_history_updates(
        store.db_mut(),
        &[DocumentHistoryUpdate {
            id: "forged-tail-update".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: DOC_NOTE.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
            update_data: encode_base64(&forged_bytes),
            created_at: "2026-04-01T10:30:00Z".to_owned(),
        }],
    )?;
    store.close_now();
    Ok(())
}

#[test]
fn online_history_verify_passes_on_clean_sync_and_fails_nonzero_on_mismatch() -> Result<(), CliError>
{
    let fill = 0x4B;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("hist-verify")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let (mut env, id) = make_loopback_env(Some(data_dir.clone()), &server, fill)?;

    let archive = tmp.path().join("seed.tbu");
    let archive_s = archive.to_string_lossy().into_owned();
    let mut bk_io = MockIo::new();
    run_cli(
        &argv(&[
            "backup",
            &archive_s,
            "--no-password",
            "--env",
            "development",
        ]),
        &mut env,
        &mut bk_io,
    )?;

    let mut ok_io = MockIo::new();
    run_cli(
        &argv(&[
            "history",
            "verify",
            DOC_NOTE,
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut ok_io,
    )?;
    let verified: Value =
        serde_json::from_str(&ok_io.stdout_str()).map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(verified["status"], "verified", "report: {verified}");
    assert!(
        verified["servedUpdateCount"].as_u64().unwrap_or(0) >= 1,
        "report: {verified}"
    );

    let mut attr_io = MockIo::new();
    run_cli(
        &argv(&[
            "attribution",
            DOC_NOTE,
            "--offline",
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut attr_io,
    )?;
    let attr_json: Value = serde_json::from_str(&attr_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(attr_json["kind"], "document");
    assert!(
        !attr_json["linkEvents"].as_array().is_none_or(Vec::is_empty),
        "expected persisted document.link provenance after online sync: {attr_json}"
    );

    corrupt_local_doc_history(&data_dir, &id)?;
    let mut bad_io = MockIo::new();
    let bad_res = run_cli(
        &argv(&[
            "history",
            "verify",
            DOC_NOTE,
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut bad_io,
    );
    assert!(
        bad_res.is_err(),
        "expected non-zero error on mismatch, stdout: {}",
        bad_io.stdout_str()
    );
    let bad_json: Value =
        serde_json::from_str(&bad_io.stdout_str()).map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(bad_json["status"], "mismatch", "report: {bad_json}");
    Ok(())
}

#[test]
fn online_ephemeral_attribution_verifies_blob_metadata_and_history_verify_syncs_target()
-> Result<(), CliError> {
    let fill = 0x4C;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let (mut env, _id) = make_loopback_env(None, &server, fill)?;

    // 1. Online ephemeral `attribution <blob-id>` verifies remote attachment bindings
    // without downloading encrypted blob bytes.
    let mut blob_io = MockIo::new();
    run_cli(
        &argv(&[
            "attribution",
            BLOB_ATT_ID,
            "--ephemeral",
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut blob_io,
    )?;
    let blob_json: Value = serde_json::from_str(&blob_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(blob_json["kind"], "blob", "blob report: {blob_json}");
    assert_eq!(blob_json["blobId"], BLOB_ATT_ID, "blob report: {blob_json}");
    assert_eq!(
        blob_json["events"].as_array().map(Vec::len),
        Some(1),
        "expected verified remote attachment.bind event: {blob_json}"
    );
    assert_eq!(blob_json["events"][0]["eventType"], "attachment.bind");
    assert_eq!(
        server
            .counters
            .blob_download_requests
            .load(std::sync::atomic::Ordering::Relaxed),
        0,
        "online attribution must verify binding metadata without downloading blob bytes"
    );

    // 2. Online ephemeral `attribution <doc-id>` includes remote attachment provenance.
    let mut doc_io = MockIo::new();
    run_cli(
        &argv(&[
            "attribution",
            DOC_NOTE,
            "--ephemeral",
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut doc_io,
    )?;
    let doc_json: Value =
        serde_json::from_str(&doc_io.stdout_str()).map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(doc_json["kind"], "document");
    assert_eq!(
        doc_json["attachmentEvents"].as_array().map(Vec::len),
        Some(1),
        "expected verified remote attachment event on document report: {doc_json}"
    );
    assert_eq!(
        server
            .counters
            .blob_download_requests
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );

    // 3. Online ephemeral `history verify <doc-id>` syncs into the empty ephemeral store
    // first and passes verification.
    let mut hist_io = MockIo::new();
    run_cli(
        &argv(&[
            "history",
            "verify",
            DOC_NOTE,
            "--ephemeral",
            "--env",
            "development",
            "--json",
        ]),
        &mut env,
        &mut hist_io,
    )?;
    let hist_json: Value = serde_json::from_str(&hist_io.stdout_str())
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    assert_eq!(
        hist_json["status"], "verified",
        "history report: {hist_json}"
    );
    assert!(
        hist_json["servedUpdateCount"].as_u64().unwrap_or(0) >= 1,
        "history report: {hist_json}"
    );
    Ok(())
}
