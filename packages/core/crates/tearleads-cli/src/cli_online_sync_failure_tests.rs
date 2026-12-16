use std::fs;
use std::sync::atomic::Ordering;

use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_online_sync_tests::make_loopback_env;
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_mock_crypto::{CTR_ROOT, DOC_NOTE, NOW, ORG_TEAM};
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

fn run_backup_expect_err(
    tmp: &TempDirGuard,
    filename: &str,
    phrase: &str,
    origin: &str,
    env: &mut CliEnv<MemoryKeychain, NativeHttpFactory>,
) -> Option<CliError> {
    let tbu = tmp.path().join(filename);
    let tbu_s = tbu.to_string_lossy().into_owned();
    let mut io = MockIo::with_secret(phrase);
    let err = run_cli(
        &argv(&[
            "backup",
            &tbu_s,
            "--key-stdin",
            "--api-url",
            origin,
            "--no-password",
        ]),
        env,
        &mut io,
    )
    .err();
    assert!(
        !tbu.exists(),
        "partial backup archive {filename} must NOT be written on projection failure"
    );
    err
}

#[test]
fn online_sync_fails_closed_on_container_and_document_projection_failures() -> Result<(), CliError>
{
    let fill = 0x52_u8;
    let id = make_identity(fill)?;
    let server = OnlineSyncMockServer::start(fill, String::new())?;
    let tmp = TempDirGuard::new("sync-fail")?;
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: None,
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };

    // 1. Document projection Failure (HTTP 403) MUST fail `backup` and write NO
    // partial `.tbu` archive, while still revoking the CLI session via logout.
    server
        .counters
        .fail_doc_projection
        .store(true, Ordering::Relaxed);
    let doc_err = run_backup_expect_err(&tmp, "doc-fail.tbu", &id.phrase, &server.origin, &mut env);
    assert!(
        matches!(doc_err, Some(CliError::Runtime(ref m)) if m.contains("document projection") && m.contains("403")),
        "expected document projection failure error, got {doc_err:?}"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);

    // 2. Container projection Failure (HTTP 403) MUST fail both `ls` and `backup`
    // cleanly rather than silently continuing with unverified/missing KEKs.
    server.reset_counters();
    server
        .counters
        .fail_doc_projection
        .store(false, Ordering::Relaxed);
    server
        .counters
        .fail_container_projection
        .store(true, Ordering::Relaxed);
    let mut ls_io = MockIo::with_secret(&id.phrase);
    let ls_err = run_cli(
        &argv(&["ls", "--key-stdin", "--api-url", &server.origin]),
        &mut env,
        &mut ls_io,
    )
    .err();
    assert!(
        matches!(ls_err, Some(CliError::Runtime(ref m)) if m.contains("container projection") && m.contains("403")),
        "expected container projection failure error on ls, got {ls_err:?}"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 1);

    let bkp_err = run_backup_expect_err(&tmp, "ctr-fail.tbu", &id.phrase, &server.origin, &mut env);
    assert!(
        matches!(bkp_err, Some(CliError::Runtime(ref m)) if m.contains("container projection") && m.contains("403")),
        "expected container projection failure error on backup, got {bkp_err:?}"
    );
    assert_eq!(server.counters.logout_calls.load(Ordering::Relaxed), 2);
    Ok(())
}

#[test]
fn online_ls_persistent_store_prunes_out_of_scope_roots_and_resets_watermark()
-> Result<(), CliError> {
    let fill = 0x54_u8;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("ls-persist")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let (mut env, _) = make_loopback_env(Some(data_dir), &server, fill)?;

    // 1. Online `ls --org org-team` against a persistent store writes ONLY Team Space
    // and prunes out-of-scope `ctr-root` + resets the root parent-lane watermark.
    let mut team_io = MockIo::new();
    run_cli(
        &argv(&["ls", "--org", ORG_TEAM, "--env", "development"]),
        &mut env,
        &mut team_io,
    )?;
    assert!(team_io.stdout_str().contains("Team Space  (ctr-team)"));
    assert!(!team_io.stdout_str().contains("ctr-root"));

    // Confirm offline read of the persistent store does NOT contain pruned `ctr-root`.
    server.reset_counters();
    let mut off_team_io = MockIo::new();
    run_cli(
        &argv(&["ls", "--offline", "--env", "development"]),
        &mut env,
        &mut off_team_io,
    )?;
    assert_eq!(server.counters.total_requests.load(Ordering::Relaxed), 0);
    assert!(off_team_io.stdout_str().contains("Team Space  (ctr-team)"));
    assert!(!off_team_io.stdout_str().contains("ctr-root"));

    // 2. Subsequent unfiltered online `ls` on the SAME persistent store still discovers
    // `ctr-root` and `ctr-child` (proving watermark reset worked) and persists names!
    let mut full_io = MockIo::new();
    run_cli(
        &argv(&["ls", "--env", "development"]),
        &mut env,
        &mut full_io,
    )?;
    assert!(full_io.stdout_str().contains("My Vault  (ctr-root)"));
    assert!(full_io.stdout_str().contains("  Projects  (ctr-child)"));
    assert!(full_io.stdout_str().contains("Team Space  (ctr-team)"));

    server.reset_counters();
    let mut off_full_io = MockIo::new();
    run_cli(
        &argv(&["ls", "--offline", "--env", "development"]),
        &mut env,
        &mut off_full_io,
    )?;
    assert_eq!(server.counters.total_requests.load(Ordering::Relaxed), 0);
    assert!(off_full_io.stdout_str().contains("My Vault  (ctr-root)"));
    assert!(off_full_io.stdout_str().contains("  Projects  (ctr-child)"));
    assert!(off_full_io.stdout_str().contains("Team Space  (ctr-team)"));
    Ok(())
}

#[test]
fn crawl_target_container_tree_prunes_out_of_scope_roots_when_fallback_fails()
-> Result<(), CliError> {
    use std::collections::{BTreeSet, VecDeque};

    use tearleads_client::ports::{
        HttpPort, HttpRequest, HttpResponse, PortError, SqlQuery, SqlValue, StoragePort,
    };
    use tearleads_client::repos::containers::get_container;
    use tearleads_client::repos::watermarks::{
        ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
        save_container_sync_watermark,
    };
    use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
    use tearleads_host::account_store::NativeAccountStore;

    struct ScriptedHttp(VecDeque<HttpResponse>);
    impl HttpPort for ScriptedHttp {
        fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
            self.0
                .pop_front()
                .ok_or_else(|| PortError::Io("unexpected HTTP request".to_owned()))
        }
    }

    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        "a".repeat(64),
        1_765_000_000_000,
    )?;
    let db = store.db_mut();
    let t0 = "2026-04-01T00:00:00.000Z";
    let t1 = "2026-04-01T00:01:00.000Z";
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "containers" (
                  id, organization_id, metadata_document_id, display_name,
                  effective_access_level, root_lane_member, server_created_at,
                  server_updated_at, local_created_at, local_updated_at
                ) VALUES ('ctr-org-a', 'org-a', 'meta-a', 'Org A', 'write', 1, ?1, ?1, ?1, ?1)"#
                .to_owned(),
            bindings: vec![SqlValue::Text(t0.to_owned())],
        })
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let _ = save_container_sync_watermark(
        db,
        &ContainerSyncLane::Parent(None),
        &ContainerSyncWatermark {
            watermark_updated_at: t0.to_owned(),
            watermark_id: "ctr-org-a".to_owned(),
            updated_at: t0.to_owned(),
        },
        Some(t0),
    )?;

    let round1_body = format!(
        r#"{{"results":[{{"laneId":"root","page":{{"items":[{{"id":"ctr-org-b","organizationId":"org-b","parentId":null,"systemSlot":null,"metadataDocumentId":"meta-b","effectiveAccessLevel":"write","restorationId":null,"hasChildContainers":false,"createdAt":"{t1}","updatedAt":"{t1}"}}],"tombstones":[],"hasMore":false,"nextWatermark":{{"id":"ctr-org-b","updatedAt":"{t1}"}}}}}},{{"laneId":"root:membership","idsPage":{{"items":[{{"id":"ctr-org-a","organizationId":"org-a","parentId":null,"effectiveAccessLevel":"write","systemSlot":null}},{{"id":"ctr-missing-a","organizationId":"org-a","parentId":null,"effectiveAccessLevel":"read","systemSlot":null}}],"hasMore":false,"nextWatermark":null}}}}]}}"#
    );
    let mut http = ScriptedHttp(VecDeque::from([
        HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: round1_body.into_bytes(),
        },
        HttpResponse {
            status: 500,
            headers: Vec::new(),
            body: br#"{"error":"fallback_outage"}"#.to_vec(),
        },
    ]));
    let clock = NativeClock;
    let mut rng = NativeRng;
    let mut client = SyncHttpClient::new("https://api.example.test", &mut http, &clock)?;
    client.set_session(SessionContext {
        user_id: "user-1".to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: 1_765_000_000_000,
        login_ws_ticket: None,
    })?;
    let target_orgs = BTreeSet::from(["org-a".to_owned()]);
    let res = crate::online_sync_containers::crawl_target_container_tree(
        db,
        &mut client,
        &mut rng,
        &target_orgs,
        &[],
        t1,
    );
    assert!(res.is_err(), "expected fallback 500 error to propagate");
    assert!(
        get_container(db, "ctr-org-b")?.is_none(),
        "out-of-scope org-b root must be pruned even when fallback fails"
    );
    assert!(get_container(db, "ctr-org-a")?.is_some());
    assert!(
        get_container_sync_watermark(db, &ContainerSyncLane::Parent(None))?.is_none(),
        "root watermark must be reset when out-of-scope roots were pruned"
    );
    Ok(())
}

fn seed_unsent_local_edits_and_attachment(store: &mut NativeAccountStore) -> Result<(), CliError> {
    let empty_doc = tearleads_engine::crdt::create_document_with_peer_id(77)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let valid_loro_b64 = tearleads_engine::crdt::encode_base64(
        &tearleads_engine::crdt::export_updates_since(&empty_doc, None)
            .map_err(|e| CliError::Runtime(e.to_string()))?,
    );
    append_history_updates(
        store.db_mut(),
        &[
            DocumentHistoryUpdate {
                id: "local:queued-doc-edit".to_owned(),
                app_kind: DOCUMENTS_APP_KIND.to_owned(),
                local_id: DOC_NOTE.to_owned(),
                update_data: valid_loro_b64.clone(),
                created_at: NOW.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "99999999-9999-4999-8999-999999999901".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            },
            DocumentHistoryUpdate {
                id: "local:queued-meta-edit".to_owned(),
                app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
                local_id: CTR_ROOT.to_owned(),
                update_data: valid_loro_b64,
                created_at: NOW.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "99999999-9999-4999-8999-999999999902".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            },
        ],
    )?;
    upsert_pending_attachment(
        store.db_mut(),
        &PendingAttachmentRecord {
            local_id: DOC_NOTE.to_owned(),
            slot_id: "att-pending-local".to_owned(),
            name: "unsent.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            storage_key: "local/pending-key".to_owned(),
            byte_length: 16,
            content_sha256: "a".repeat(64),
            created_at: NOW.to_owned(),
            requeued: false,
            upload: None,
        },
    )?;
    Ok(())
}

#[test]
fn backup_and_ls_are_pull_and_hydrate_only_with_queued_edits_and_pending_attachments()
-> Result<(), CliError> {
    let fill = 0x58_u8;
    let id = make_identity(fill)?;
    let server =
        OnlineSyncMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("pull-only")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let (mut env, _) = make_loopback_env(Some(data_dir.clone()), &server, fill)?;

    let tbu1 = tmp.path().join("first.tbu");
    let tbu1_s = tbu1.to_string_lossy().into_owned();
    let mut io1 = MockIo::new();
    run_cli(
        &argv(&["backup", &tbu1_s, "--env", "development", "--no-password"]),
        &mut env,
        &mut io1,
    )?;

    let mut store = NativeAccountStore::open_persistent(
        &data_dir,
        TargetName::Development,
        &id.fingerprint,
        &id.secret_key,
        1_775_044_800_000,
    )?;
    seed_unsent_local_edits_and_attachment(&mut store)?;
    store.close_now();

    let mut ls_io = MockIo::new();
    run_cli(&argv(&["ls", "--env", "development"]), &mut env, &mut ls_io)?;
    assert!(ls_io.stdout_str().contains("My Vault  (ctr-root)"));

    let tbu2 = tmp.path().join("second.tbu");
    let tbu2_s = tbu2.to_string_lossy().into_owned();
    let mut bkp_io = MockIo::new();
    run_cli(
        &argv(&["backup", &tbu2_s, "--env", "development", "--no-password"]),
        &mut env,
        &mut bkp_io,
    )?;
    assert!(tbu2.exists());

    let mut verify_store = NativeAccountStore::open_persistent(
        &data_dir,
        TargetName::Development,
        &id.fingerprint,
        &id.secret_key,
        1_775_044_800_000,
    )?;
    assert_eq!(
        list_queued_history_updates(verify_store.db_mut(), DOCUMENTS_APP_KIND, DOC_NOTE)?.len(),
        1,
        "backup must leave queued document edits untouched"
    );
    assert_eq!(
        list_queued_history_updates(verify_store.db_mut(), CONTAINER_METADATA_APP_KIND, CTR_ROOT)?
            .len(),
        1,
        "ls/backup must leave queued metadata edits untouched"
    );
    assert_eq!(
        list_pending_attachments(verify_store.db_mut(), DOC_NOTE)?.len(),
        1,
        "backup must leave pending attachment uploads untouched"
    );
    verify_store.close_now();
    Ok(())
}
