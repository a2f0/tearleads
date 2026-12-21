//! Blocking coordinator tests for contradicted-deletion checks with paused orgs.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, HttpResponse, RngPort, SqlQuery, StoragePort,
};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    record_document_purge_checkpoint,
};
use tearleads_client::repos::false_deletions::settle_contradicted_deletions;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, FULL_RESCAN_REVALIDATION_PREFIX, request_document_lane_revalidations,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::coordinator::{
    SyncEngine, SyncEngineConfig, SyncEngineDeps, SyncLaneExecutor, SyncLaneKind,
};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::false_deletions::DoubtfulCheckTarget;
use crate::sync::http::{LoginWsTicket, SessionContext, SyncHttpClient};
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::{SyncError, hex_lower};
use crate::sync_realtime_tests::MockWs;
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

const PAUSED_ORG: &str = "00000000-1111-4222-8333-444444444444";
const ACTIVE_ORG: &str = "11111111-2222-4333-8444-555555555555";
const FOREIGN_ORG: &str = "99999999-2222-4333-8444-555555555555";
const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";
const NOW: &str = "2026-04-01T00:00:00.000Z";

fn seed_contradicted_doc<S: StoragePort + ?Sized>(storage: &mut S, pk: &[u8]) {
    let fp = hex_lower(&sha256_bytes(pk));
    let _ = upsert_trusted_user_identity_pin(
        storage,
        &TrustedUserIdentityPin {
            identity_trust_domain: "https://api.tearleads.test".to_owned(),
            user_id: "user-test".to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(pk),
            signing_key_fingerprint: fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&[1; 32]),
            encapsulation_key_fingerprint: fp,
            first_seen_at: NOW.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )
    .unwrap();
    for (org_id, hash) in [
        (PAUSED_ORG, "a".repeat(64)),
        (ACTIVE_ORG, "b".repeat(64)),
        (FOREIGN_ORG, "c".repeat(64)),
    ] {
        let _ = advance_access_manifest_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: DOC_ID.to_owned(),
                epoch: 1,
                manifest_hash: hash,
                updated_at: NOW.to_owned(),
            },
        )
        .unwrap();
    }
    let _ = record_document_purge_checkpoint(
        storage,
        &DocumentPurgeCheckpoint {
            document_id: DOC_ID.to_owned(),
            organization_id: FOREIGN_ORG.to_owned(),
            document_manifest_hash: "c".repeat(64),
            purge_event_hash: "e".repeat(64),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();
}

fn new_test_engine(paused: &[&str]) -> SyncEngine {
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "notes".to_owned(),
        user_id: "user-test".to_owned(),
        device_id: "dev-test".to_owned(),
    });
    engine
        .set_session(SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: 1_000,
            login_ws_ticket: Some(LoginWsTicket {
                ticket: "ws-1".to_owned(),
                issued_at_ms: 1_000,
            }),
        })
        .unwrap();
    let paused_set = paused.iter().map(|s| (*s).to_owned()).collect();
    engine.load_organization_pauses(paused_set, tearleads_core::canonical::StringMap::new());
    engine
}

#[test]
fn blocking_coordinator_skips_paused_orgs_during_doubtful_deletion_check() {
    let dir = TempTestDir::new("coord-doubtful-paused");
    let mut storage = open_chacha_db(&dir, "coord-doubtful.db", 7);
    let (pk, sk) = ml_dsa87_keygen(&[9; 32]).unwrap();
    seed_contradicted_doc(&mut storage, &pk);

    let mut engine = new_test_engine(&[PAUSED_ORG]);
    let mut http = ScriptedHttp::new(vec![
        json_resp(404, &json!({ "error": "no policy" })),
        json_resp(404, &json!({ "error": "no policy" })),
        json_resp(404, &json!({ "error": "no policy" })),
    ]);
    let mut ws = MockWs::new();
    let mut blobs = MemoryBlobStore::default();
    let clock = FixedClock(1_000);
    let mut rng = TestRng(7);
    let mut exec = DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: ACTIVE_ORG.to_owned(),
            signer_user_id: "user-test".to_owned(),
            signer_device_id: "dev-test".to_owned(),
            signer_public_key: pk,
            signer_secret_key: Zeroizing::new(sk),
        },
        CallerUnwrapKeys::default(),
        "notes",
        7,
    );
    engine.request_document_sync(DOC_ID.to_owned(), DOC_ID.to_owned());

    let mut deps = SyncEngineDeps {
        storage: &mut storage,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &PureRustBulkCrypto,
        clock: &clock,
        rng: &mut rng,
    };
    let report = engine.step(&mut deps, &mut exec, NOW).unwrap();
    // Paused org remains pending, so the lane is parked for replay on unpause.
    assert_eq!(report.lane_succeeded, None);
    assert_eq!(deps.http.seen.len(), 1, "{:?}", deps.http.seen);
    assert!(
        deps.http.seen[0].url.contains(ACTIVE_ORG),
        "{:?}",
        deps.http.seen
    );
    assert!(
        !deps
            .http
            .seen
            .iter()
            .any(|req| req.url.contains(PAUSED_ORG)),
        "paused org must not be queried over HTTP: {:?}",
        deps.http.seen
    );

    // Unpausing PAUSED_ORG replays the parked lane and checks PAUSED_ORG.
    engine.load_organization_pauses(
        StringSet::new(),
        tearleads_core::canonical::StringMap::new(),
    );
    let report2 = engine.step(&mut deps, &mut exec, NOW).unwrap();
    assert_eq!(report2.lane_succeeded, Some(true));
    assert!(
        deps.http
            .seen
            .iter()
            .any(|req| req.url.contains(PAUSED_ORG)),
        "unpausing must replay the parked lane for PAUSED_ORG: {:?}",
        deps.http.seen
    );
}

struct ReversingExecutor;

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for ReversingExecutor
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
        _document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        Ok(())
    }

    fn check_doubtful_deletions(
        &mut self,
        storage: &mut S,
        _client: &mut SyncHttpClient<'_, H, K>,
        _crypto: &C,
        _rng: &mut R,
        _held_citations: &mut HeldProjectionCitations,
        target: DoubtfulCheckTarget<'_>,
    ) -> Result<(), SyncError> {
        let _ = settle_contradicted_deletions(storage, ACTIVE_ORG, true, target.now_iso)?;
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
        _document_id: &str,
        _now_iso: &str,
    ) -> Result<(), SyncError> {
        Ok(())
    }
}

const CTR_ID: &str = "22222222-3333-4444-8555-666666666666";

fn step_and_drain<S: StoragePort + ?Sized>(
    engine: &mut SyncEngine,
    storage: &mut S,
    responses: Vec<HttpResponse>,
) -> Vec<SyncLaneKind> {
    let mut http = ScriptedHttp::new(responses);
    let mut ws = MockWs::new();
    let mut blobs = MemoryBlobStore::default();
    let clock = FixedClock(1_000);
    let mut rng = TestRng(7);
    let mut deps = SyncEngineDeps {
        storage,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &PureRustBulkCrypto,
        clock: &clock,
        rng: &mut rng,
    };
    let report = engine.step(&mut deps, &mut ReversingExecutor, NOW).unwrap();
    assert_eq!(report.lane_succeeded, Some(true));
    let mut queued = Vec::new();
    while let Some(lane) = engine.scheduler_mut().admit_next(1_000) {
        engine.scheduler_mut().settle_success(&lane.key, lane.token);
        queued.push(lane.kind);
    }
    queued
}

fn run_reversal_case(tag: &str, seed: u8, is_meta: bool) -> Vec<SyncLaneKind> {
    let dir = TempTestDir::new(tag);
    let mut storage = open_chacha_db(&dir, &format!("{tag}.db"), seed);
    let (pk, _) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    seed_contradicted_doc(&mut storage, &pk);
    seed_container(&mut storage, CTR_ID, ACTIVE_ORG, None, true);

    let mut engine = new_test_engine(&[]);
    if is_meta {
        engine.request_metadata_document_sync(CTR_ID.to_owned(), DOC_ID.to_owned());
    } else {
        engine.request_document_sync(DOC_ID.to_owned(), DOC_ID.to_owned());
    }
    step_and_drain(&mut engine, &mut storage, Vec::new())
}

#[test]
fn blocking_coordinator_enqueues_owed_document_lanes_after_reversal() {
    let queued = run_reversal_case("coord-doubtful-reverse", 10, false);
    assert_eq!(
        queued,
        vec![SyncLaneKind::ContainerDocuments {
            container_id: CTR_ID.to_owned(),
        }]
    );
}

#[test]
fn blocking_coordinator_requeues_metadata_sync_after_reversal() {
    let queued = run_reversal_case("coord-doubtful-meta-reverse", 11, true);
    assert!(
        queued.contains(&SyncLaneKind::MetadataDocumentSync {
            container_id: CTR_ID.to_owned(),
            document_id: DOC_ID.to_owned(),
        }),
        "{queued:?}"
    );
}

#[test]
fn synthetic_requeue_or_park_never_clobbers_real_local_id() {
    let mut engine = new_test_engine(&[]);
    engine.request_document_sync("note-real".to_owned(), DOC_ID.to_owned());
    // Re-queuing a synthetic check (empty local_id) on the same document key
    // must keep the real local_id intact.
    engine.request_document_sync(String::new(), DOC_ID.to_owned());
    let admitted = engine.scheduler_mut().admit_next(1_000).unwrap();
    assert_eq!(
        admitted.kind,
        SyncLaneKind::DocumentSync {
            local_id: "note-real".to_owned(),
            document_id: DOC_ID.to_owned(),
        }
    );
    engine
        .scheduler_mut()
        .settle_success(&admitted.key, admitted.token);

    // Parking a synthetic lane must also preserve an already-parked real lane.
    let key = format!("doc:{DOC_ID}");
    engine.park_lane(
        key.clone(),
        SyncLaneKind::DocumentSync {
            local_id: "note-real".to_owned(),
            document_id: DOC_ID.to_owned(),
        },
    );
    engine.park_lane(
        key,
        SyncLaneKind::DocumentSync {
            local_id: String::new(),
            document_id: DOC_ID.to_owned(),
        },
    );
    engine
        .scheduler_mut()
        .cancel_document_lanes("note-real", Some(DOC_ID));
    engine.replay_parked_lanes();
    let replayed = engine.scheduler_mut().admit_next(2_000).unwrap();
    assert_eq!(
        replayed.kind,
        SyncLaneKind::DocumentSync {
            local_id: "note-real".to_owned(),
            document_id: DOC_ID.to_owned(),
        }
    );
}

#[test]
fn blocking_coordinator_full_rescan_enqueues_dirty_outbound_syncs() {
    let dir = TempTestDir::new("coord-full-rescan-outbound");
    let mut storage = open_chacha_db(&dir, "coord-full-rescan.db", 12);
    seed_container(&mut storage, CTR_ID, ACTIVE_ORG, None, true);
    storage
        .exec(&SqlQuery {
            sql: format!(
                r#"INSERT INTO "documents" (app_kind, local_id, document_id, access_epoch, effective_access_level, snapshot_end_version, updated_at)
                   VALUES ('notes', 'note-dirty', '{DOC_ID}', 1, 'admin', '', '{NOW}')"#
            ),
            bindings: Vec::new(),
        })
        .unwrap();
    append_history_updates(
        &mut storage,
        &[DocumentHistoryUpdate {
            id: "local:u-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "note-dirty".to_owned(),
            update_data: "AQ==".to_owned(),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "u-1".to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
    .unwrap();
    let full_rev = format!("{FULL_RESCAN_REVALIDATION_PREFIX}false-deletion:test");
    request_document_lane_revalidations(
        &mut storage,
        &[DocumentLaneRevalidation {
            container_id: CTR_ID.to_owned(),
            revision: full_rev,
            requested_at: NOW.to_owned(),
        }],
    )
    .unwrap();

    let mut engine = new_test_engine(&[]);
    engine.request_document_lane_crawl(CTR_ID.to_owned());
    let queued = step_and_drain(
        &mut engine,
        &mut storage,
        vec![json_resp(
            200,
            &json!({
                "results": [{
                    "laneId": format!("docs:{CTR_ID}"),
                    "page": {
                        "items": [],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": null,
                    },
                }]
            }),
        )],
    );
    assert_eq!(
        queued,
        vec![SyncLaneKind::DocumentSync {
            local_id: "note-dirty".to_owned(),
            document_id: DOC_ID.to_owned(),
        }]
    );
}
