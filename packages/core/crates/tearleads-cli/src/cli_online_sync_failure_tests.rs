use std::fs;
use std::sync::atomic::Ordering;

use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_online_sync_tests::make_loopback_env;
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::online_sync_mock_crypto::ORG_TEAM;
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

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
    let doc_fail_tbu = tmp.path().join("doc-fail.tbu");
    let doc_fail_s = doc_fail_tbu.to_string_lossy().into_owned();
    let mut doc_io = MockIo::with_secret(&id.phrase);
    let doc_err = run_cli(
        &argv(&[
            "backup",
            &doc_fail_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-password",
        ]),
        &mut env,
        &mut doc_io,
    )
    .err();
    assert!(
        matches!(doc_err, Some(CliError::Runtime(ref m)) if m.contains("document projection") && m.contains("403")),
        "expected document projection failure error, got {doc_err:?}"
    );
    assert!(
        !doc_fail_tbu.exists(),
        "partial backup archive must NOT be written when document projection fails"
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

    let ctr_fail_tbu = tmp.path().join("ctr-fail.tbu");
    let ctr_fail_s = ctr_fail_tbu.to_string_lossy().into_owned();
    let mut bkp_io = MockIo::with_secret(&id.phrase);
    let bkp_err = run_cli(
        &argv(&[
            "backup",
            &ctr_fail_s,
            "--key-stdin",
            "--api-url",
            &server.origin,
            "--no-password",
        ]),
        &mut env,
        &mut bkp_io,
    )
    .err();
    assert!(
        matches!(bkp_err, Some(CliError::Runtime(ref m)) if m.contains("container projection") && m.contains("403")),
        "expected container projection failure error on backup, got {bkp_err:?}"
    );
    assert!(
        !ctr_fail_tbu.exists(),
        "partial backup archive must NOT be written when container projection fails"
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

fn out_of_scope_delta_with_missing_fallback_payload(t1: &str) -> serde_json::Value {
    use serde_json::json;
    use tearleads_engine::sync::containers::ROOT_MEMBERSHIP_LANE_ID;
    json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [{
                        "id": "ctr-org-b", "organizationId": "org-b", "parentId": null,
                        "systemSlot": null, "metadataDocumentId": "meta-b",
                        "effectiveAccessLevel": "write", "restorationId": null,
                        "hasChildContainers": false, "createdAt": t1, "updatedAt": t1
                    }],
                    "tombstones": [], "hasMore": false,
                    "nextWatermark": { "id": "ctr-org-b", "updatedAt": t1 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_LANE_ID,
                "idsPage": {
                    "items": [
                        { "id": "ctr-org-a", "organizationId": "org-a", "parentId": null, "effectiveAccessLevel": "write", "systemSlot": null },
                        { "id": "ctr-missing-a", "organizationId": "org-a", "parentId": null, "effectiveAccessLevel": "read", "systemSlot": null }
                    ],
                    "hasMore": false, "nextWatermark": null
                }
            }
        ]
    })
}

#[test]
fn crawl_target_container_tree_prunes_out_of_scope_roots_when_fallback_fails()
-> Result<(), CliError> {
    use std::collections::{BTreeSet, VecDeque};

    use serde_json::json;
    use tearleads_client::ports::{HttpHeader, HttpPort, HttpRequest, HttpResponse, PortError};
    use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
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
    upsert_container(
        db,
        &ContainerRecord {
            id: "ctr-org-a".to_owned(),
            organization_id: "org-a".to_owned(),
            parent_id: None,
            metadata_document_id: Some("meta-a".to_owned()),
            system_slot: None,
            display_name: Some("Org A".to_owned()),
            icon: None,
            effective_access_level: "write".to_owned(),
            root_lane_member: true,
            server_created_at: Some(t0.to_owned()),
            server_updated_at: Some(t0.to_owned()),
            local_created_at: t0.to_owned(),
            local_updated_at: t0.to_owned(),
        },
    )?;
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

    let json_http = |status: u16, body: &serde_json::Value| HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap_or_default(),
    };
    let mut http = ScriptedHttp(VecDeque::from([
        json_http(200, &out_of_scope_delta_with_missing_fallback_payload(t1)),
        json_http(500, &json!({ "error": "fallback_outage" })),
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
