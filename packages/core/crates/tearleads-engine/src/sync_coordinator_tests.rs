#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketFrame,
};
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links,
};
use tearleads_client::repos::history::list_history_tail_updates;
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, request_document_lane_revalidations,
};
use tearleads_client::sync::attention::SyncRefusalCode;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::SyncError;
use crate::sync::auth::AuthenticateOptions;
use crate::sync::containers::crawl_container_document_lane;
use crate::sync::coordinator::{
    ContainerRestorationVerification, SyncEngine, SyncEngineConfig, SyncEngineDeps,
    SyncEngineLifecycle, SyncLaneExecutor,
};
use crate::sync::http::{LoginWsTicket, SessionContext, SyncHttpClient};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_realtime_tests::MockWs;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container, seed_document_stub,
};

struct RecordingExecutor {
    synced_docs: Vec<String>,
    synced_attachments: Vec<String>,
    fail_doc_id: Option<String>,
}

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for RecordingExecutor
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn sync_document(
        &mut self,
        _storage: &mut S,
        _client: &mut SyncHttpClient<'_, H, K>,
        _crypto: &C,
        _rng: &mut R,
        _held_citations: &mut HeldProjectionCitations,
        _app_kind: &str,
        _local_id: &str,
        document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        if self.fail_doc_id.as_deref() == Some(document_id) {
            return Err(SyncError::HttpStatus {
                status: 500,
                code: Some("transient_failure".to_owned()),
                message: "boom".to_owned(),
                body: None,
                retry_after_ms: None,
            });
        }
        self.synced_docs.push(document_id.to_owned());
        Ok(())
    }

    fn sync_attachments(
        &mut self,
        _storage: &mut S,
        _client: &mut SyncHttpClient<'_, H, K>,
        _blob_store: &mut B,
        _crypto: &C,
        _rng: &mut R,
        _held_citations: &mut HeldProjectionCitations,
        _local_id: &str,
        document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        self.synced_attachments.push(document_id.to_owned());
        Ok(())
    }
}

#[test]
#[allow(clippy::too_many_lines)]
fn coordinator_enforces_structural_barrier_local_backoff_fail_closed_pauses_and_eviction() {
    let dir = TempTestDir::new("sync-coordinator-e2e");
    let mut db = open_chacha_db(&dir, "coord.db", 0x61);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(0x33);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();

    seed_container(&mut db, "ctr-active", "org-active", None, true);
    seed_container(&mut db, "ctr-paused", "org-paused", None, true);
    request_document_lane_revalidations(
        &mut db,
        &[DocumentLaneRevalidation {
            container_id: "ctr-active".to_owned(),
            revision: "rev-0".to_owned(),
            requested_at: "2026-04-01T00:00:00Z".to_owned(),
        }],
    )
    .unwrap();
    replace_document_container_links(&mut db, "doc-a", &["ctr-active"], "2026-04-01T00:00:00Z")
        .unwrap();
    replace_document_container_links(&mut db, "doc-b", &["ctr-active"], "2026-04-01T00:00:00Z")
        .unwrap();
    replace_document_container_links(&mut db, "doc-p", &["ctr-paused"], "2026-04-01T00:00:00Z")
        .unwrap();
    seed_document_stub(&mut db, "notes", "loc-a", "doc-a");

    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "notes".to_owned(),
        user_id: "user-test".to_owned(),
        device_id: "dev-test".to_owned(),
    });
    // Reject mismatched initial session actor against config.user_id.
    let wrong_actor = engine
        .set_session(SessionContext {
            user_id: "user-other".to_owned(),
            token: "tok-wrong".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap_err();
    assert!(matches!(wrong_actor, SyncError::SessionActorChanged { .. }));

    engine
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-tkt-coord".to_owned(),
                issued_at_ms: clock.0,
            }),
        })
        .unwrap();

    // 1. Pause read failure is fail-closed across ALL organizations until a read succeeds.
    assert!(!engine.is_organization_sync_blocked("org-active"));
    engine.mark_organization_pauses_read_failed();
    assert!(engine.is_organization_sync_blocked("org-active"));

    let mut paused = BTreeSet::new();
    paused.insert("org-paused".to_owned());
    engine.load_organization_pauses(paused, BTreeMap::new());
    assert!(!engine.is_organization_sync_blocked("org-active"));
    assert!(engine.is_organization_sync_blocked("org-paused"));

    // 2. Local edit queues QueuedLocal history update and schedules doc-a.
    let _upd_id = engine
        .on_local_edit(
            &mut db,
            &mut rng,
            "loc-a",
            "doc-a",
            b"crdt-delta",
            "2026-04-01T00:00:01Z",
        )
        .unwrap();
    assert_eq!(
        list_history_tail_updates(&mut db, "notes", "loc-a")
            .unwrap()
            .len(),
        1
    );
    engine.request_document_sync("loc-b".to_owned(), "doc-b".to_owned());
    engine.request_document_sync("loc-p".to_owned(), "doc-p".to_owned());
    engine.request_attachment_sync("loc-b".to_owned(), "doc-b".to_owned());

    // 3. Hydrating local tree resumes owed structural document lane (ctr-active).
    let mut http = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "results": [{
                    "laneId": "docs:ctr-active",
                    "page": {
                        "items": [],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": Value::Null,
                    },
                }],
            }),
        ),
        // Restoration destination failure response (container refused/unavailable).
        json_resp(
            200,
            &json!({
                "bundles": {},
                "omittedBundles": [],
                "policyEvidenceByOrganization": {},
                "results": [{
                    "containerId": "ctr-revoked",
                    "failure": {
                        "status": 403,
                        "code": "access_denied",
                        "error": "revoked",
                    },
                }],
            }),
        ),
    ]);
    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: Some("doc-a".to_owned()),
    };

    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blob_store,
        crypto: &crypto,
        clock: &clock,
        rng: &mut rng,
    };
    engine.on_local_tree_hydrated(&mut deps).unwrap();

    // Tick 1: StructuralBarrier MUST run ContainerDocuments(ctr-active) before doc-a/doc-b.
    let r1 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:02Z")
        .unwrap();
    assert!(r1.realtime_connect_started);
    assert_eq!(
        r1.executed_lane_key.as_deref(),
        Some("struct:docs:ctr-active")
    );
    assert_eq!(r1.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs.len(), 0);

    // Tick 2: doc-a fails (HTTP 500) -> enters local backoff & sets primary_attention.
    let r2 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:03Z")
        .unwrap();
    assert_eq!(r2.executed_lane_key.as_deref(), Some("doc:doc-a"));
    assert_eq!(r2.lane_succeeded, Some(false));
    assert_eq!(r2.primary_attention, Some(SyncRefusalCode::ServerRejected));

    // Tick 3: BackoffIsLocal — sibling doc-b still runs immediately.
    let r3 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:04Z")
        .unwrap();
    assert_eq!(r3.executed_lane_key.as_deref(), Some("doc:doc-b"));
    assert_eq!(r3.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, vec!["doc-b"]);

    // Tick 4: doc-p belongs to org-paused -> parked (NOT dropped!).
    let r4 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:05Z")
        .unwrap();
    assert_eq!(r4.executed_lane_key.as_deref(), Some("doc:doc-p"));
    assert_eq!(r4.lane_succeeded, None);
    assert_eq!(exec.synced_docs, vec!["doc-b"]);

    // Tick 5: AttachmentSync(doc-b) runs after document phase drains.
    let r5 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:06Z")
        .unwrap();
    assert_eq!(r5.executed_lane_key.as_deref(), Some("blob:doc-b"));
    assert_eq!(r5.lane_succeeded, Some(true));
    assert_eq!(exec.synced_attachments, vec!["doc-b"]);

    // Unpausing org-paused replays parked doc-p automatically!
    engine.load_organization_pauses(BTreeSet::new(), BTreeMap::new());
    let r6 = engine
        .step(&mut deps, &mut exec, "2026-04-01T00:00:06Z")
        .unwrap();
    assert_eq!(r6.executed_lane_key.as_deref(), Some("doc:doc-p"));
    assert_eq!(r6.lane_succeeded, Some(true));
    assert_eq!(exec.synced_docs, vec!["doc-b", "doc-p"]);

    // ContainerPathChanged WS frame evicts held_citations.
    engine
        .held_citations_mut()
        .bundles
        .insert("a".repeat(64), json!({ "manifestHash": "a".repeat(64) }));
    let _ = engine
        .on_ws_frame(
            &mut deps,
            &WebSocketFrame::Text(
                json!({ "type": "container_path_changed", "containerIds": ["ctr-active"] })
                    .to_string(),
            ),
        )
        .unwrap();
    assert!(engine.held_citations().bundles.is_empty());

    // verify_container_restoration_destination refuses unavailable/403 destination projections.
    let rest_err = engine
        .verify_container_restoration_destination(
            &mut deps,
            "ctr-revoked",
            &ContainerRestorationVerification {
                signer_public_key: &[0_u8; 32],
                previous_manifest: None,
                previous_container_path: None,
                parent_container_path: None,
                destination_parent_container_path: None,
                principal_policies: None,
                persist_checkpoint: false,
                now_iso: "2026-04-01T00:00:07.000Z",
            },
        )
        .unwrap_err();
    assert!(matches!(rest_err, SyncError::Crypto(_)));
}

#[test]
fn document_lane_tombstone_compares_iso8601_instants_not_lexicographic_strings() {
    let dir = TempTestDir::new("sync-iso-instant");
    let mut db = open_chacha_db(&dir, "iso.db", 0x62);
    let clock = FixedClock(1_765_000_000_000);
    // Same UTC instant formatted differently: "2026-04-01T02:00:01+02:00" == "2026-04-01T00:00:01.000Z".
    // Tombstone is NOT strictly newer, so it MUST NOT wipe the same-page relinked document!
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!({
            "results": [{
                "laneId": "docs:ctr-iso",
                "page": {
                    "items": [{
                        "id": "doc-iso-1",
                        "currentAccessEpoch": 1,
                        "currentAccessStateHash": "a".repeat(64),
                        "effectiveAccessLevel": "write",
                        "linkedContainerIds": ["ctr-iso"],
                        "updateCount": 1,
                        "createdAt": "2026-04-01T00:00:00Z",
                        "updatedAt": "2026-04-01T02:00:01+02:00",
                    }],
                    "tombstones": [{
                        "documentId": "doc-iso-1",
                        "containerId": "ctr-iso",
                        "reason": "unlinked",
                        "updatedAt": "2026-04-01T00:00:01.000Z",
                    }],
                    "hasMore": false,
                    "nextWatermark": { "updatedAt": "2026-04-01T00:00:01Z", "id": "doc-iso-1" },
                },
            }],
        }),
    )]);
    let mut client = authed_client(&mut http, &clock);
    let out = crawl_container_document_lane(
        &mut db,
        &mut client,
        "ctr-iso",
        "notes",
        None,
        "2026-04-01T00:00:05Z",
    )
    .unwrap();
    assert_eq!(out.discovered_document_ids, vec!["doc-iso-1"]);
    assert_eq!(
        list_document_container_links(&mut db, "doc-iso-1").unwrap(),
        vec!["ctr-iso"]
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn coordinator_authenticate_pins_actor_and_logout_enters_terminal_logged_out_state() {
    let dir = TempTestDir::new("sync-coord-auth-logout");
    let mut db = open_chacha_db(&dir, "coord.db", 0x63);
    let clock = FixedClock(100_000);
    let mut rng = TestRng(0x64);
    let fx = crate::test_support::AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let mut blob_store = MemoryBlobStore::new();
    let mut ws = MockWs::new();
    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: None,
    };
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "notes".to_owned(),
        user_id: "user-expected".to_owned(),
        device_id: "dev-1".to_owned(),
    });
    assert_eq!(engine.lifecycle(), SyncEngineLifecycle::Active);

    // 1. Mismatched options.user_id fails BEFORE any HTTP call.
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &json!({ "challenge": "a".repeat(64) })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-rogue", "userId": "user-rogue" }),
        ),
        json_resp(200, &json!({ "ok": true })),
        json_resp(200, &json!({ "challenge": "b".repeat(64) })),
        json_resp(
            200,
            &json!({ "authenticated": true, "token": "tok-good", "userId": "user-expected" }),
        ),
        json_resp(200, &json!({ "ok": true })),
    ]);
    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blob_store,
        crypto: &crypto,
        clock: &clock,
        rng: &mut rng,
    };
    let wrong_opt = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions {
                user_id: Some("user-other"),
                ..AuthenticateOptions::default()
            },
        )
        .unwrap_err();
    assert!(matches!(wrong_opt, SyncError::SessionActorChanged { .. }));
    assert_eq!(deps.http.seen.len(), 0);

    // 2. options.user_id == None still pins config.user_id against a mismatched /auth/verify!
    let wrong_srv = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions::default(),
        )
        .unwrap_err();
    assert!(matches!(wrong_srv, SyncError::SessionActorChanged { .. }));
    assert!(engine.session().is_none());

    // 3. Matching user_id succeeds, then logout transitions permanently to LoggedOut.
    let authed = engine
        .authenticate(
            &mut deps,
            &fx.dsa_pk,
            &fx.dsa_sk,
            &AuthenticateOptions::default(),
        )
        .unwrap();
    assert_eq!(authed.session.user_id, "user-expected");
    engine.logout(&mut deps).unwrap();
    assert_eq!(engine.lifecycle(), SyncEngineLifecycle::LoggedOut);
    assert!(engine.session().is_none());
    assert!(
        engine
            .step(&mut deps, &mut exec, "2026-04-01T00:00:09Z")
            .is_err()
    );
    assert!(
        engine
            .authenticate(
                &mut deps,
                &fx.dsa_pk,
                &fx.dsa_sk,
                &AuthenticateOptions::default()
            )
            .is_err()
    );
    assert!(
        engine
            .set_session(SessionContext {
                user_id: "user-expected".to_owned(),
                token: "tok-new".to_owned(),
                issued_at_ms: clock.0,
                login_ws_ticket: None,
            })
            .is_err()
    );
}
