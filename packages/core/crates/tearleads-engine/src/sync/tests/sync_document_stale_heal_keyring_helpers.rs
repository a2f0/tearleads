#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, RngPort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx,
};
use super::sync_document_stale_heal_tests::make_stale_doc_projection;
use super::sync_transport_tests::json_resp;
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::crypto_dek_wrap::{
    compute_document_dek_keyring_hash, sign_document_content_key_bundle,
};
use crate::sync::document_push::DocumentPushOutcome;
use crate::sync::document_stale_heal::{StaleHealPushSpec, push_queued_document_updates_with_heal};
use crate::sync::document_sync_wire::{DocumentPullFrontier, WriterKeyMap};
use crate::sync::ids::DocumentId;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerRotationPlan, MetadataDocumentCreatePlan,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::test_support::{FixedClock, seed_founder};

/// Healed `contentKeyBundle` observed on the outgoing `POST /documents/{id}/sync`
/// request emitted by the blocking push path [`push_queued_document_updates_with_heal`].
pub(crate) struct CapturedHealedBundle {
    pub(crate) content_key_epoch: u32,
    pub(crate) content_key_commitment: String,
    pub(crate) response_bundle: Value,
}

fn sample_note_update_and_vv() -> (String, String) {
    let loro = create_document_with_peer_id(202).unwrap();
    initialize_document_kind(&loro, "note").unwrap();
    set_document_text(&loro, "Queued note update").unwrap();
    let blob = export_updates_since(&loro, None).unwrap();
    (encode_base64(&blob), encode_version_vector(&loro))
}

pub(crate) fn queue_local_note_update(
    db: &mut NativeSqliteConnection,
    local_id: &str,
    update_id: &str,
    now_iso: &str,
) {
    let (update_data, end_version_vector) = sample_note_update_and_vv();
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: format!("hist-{update_id}"),
            app_kind: "note".to_owned(),
            local_id: local_id.to_owned(),
            update_data,
            created_at: now_iso.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_id.to_owned(),
                partial: Some(PartialVersionRange {
                    start_version_vector: String::new(),
                    end_version_vector,
                }),
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

pub(crate) fn sync_ok_resp(document_id: &str, update_id: &str, commit_lsn: &str) -> HttpResponse {
    json_resp(
        200,
        &json!({
            "documentId": document_id,
            "acceptedOutgoingUpdateIds": [update_id],
            "commitLsn": commit_lsn,
            "commitLsnMode": "tracked",
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false,
                "nextCursor": Value::Null,
                "throughUpdateCount": 0,
                "throughUpdateId": Value::Null,
            },
            "updates": [],
        }),
    )
}

fn stale_heal_frontier(doc_projection: &Value) -> (String, DocumentPullFrontier) {
    let document_id = doc_projection["documentId"]
        .as_str()
        .unwrap_or("doc-missing")
        .to_owned();
    let frontier = DocumentPullFrontier {
        document_id: document_id.clone(),
        expected_link_set_manifest_hash: doc_projection["documentManifest"]["manifestHash"]
            .as_str()
            .unwrap_or("")
            .to_owned(),
        content_key_epoch: doc_projection["contentKeyBundle"]["contentKeyEpoch"]
            .as_u64()
            .and_then(|e| u32::try_from(e).ok())
            .unwrap_or(1),
        expected_target_hash: doc_projection["documentKekTargets"]["documentKeyTargetHash"]
            .as_str()
            .unwrap_or("stale")
            .to_owned(),
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    (document_id, frontier)
}

/// Drives a stale-bundle heal through the blocking push path
/// [`push_queued_document_updates_with_heal`] against a fresh in-memory SQLite
/// store with one queued local edit, forwarding any non-`/sync` HTTP request
/// (such as `/dek-log`) to `on_extra_http`.
pub(crate) fn push_stale_heal_bundle_with_http<R, F>(
    rng: &mut R,
    clock: &FixedClock,
    doc_projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
    org_founder: Option<(&str, &str)>,
    mut on_extra_http: F,
) -> Result<CapturedHealedBundle, SyncError>
where
    R: RngPort + ?Sized,
    F: FnMut(&HttpRequest) -> HttpResponse + 'static,
{
    let update_id = "11111111-1111-4111-8111-111111111111";
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    queue_local_note_update(&mut db, "local-stale-heal", update_id, ctx.now_iso);
    if let Some((org_id, founder_user_id)) = org_founder {
        seed_founder(&mut db, org_id, founder_user_id);
    }
    let (document_id, frontier) = stale_heal_frontier(doc_projection);

    let captured = Rc::new(RefCell::new(None::<Value>));
    let captured_ref = Rc::clone(&captured);
    let sync_posts = Rc::new(Cell::new(0_usize));
    let sync_posts_ref = Rc::clone(&sync_posts);
    let sync_suffix = format!("/documents/{document_id}/sync");
    let did_resp = document_id.clone();
    let mut http = DynamicMockHttp::new(move |req| {
        if req.url.ends_with(&sync_suffix) {
            sync_posts_ref.set(sync_posts_ref.get() + 1);
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            if let Some(mut bundle) = body.get("contentKeyBundle").cloned() {
                if let Some(obj) = bundle.as_object_mut() {
                    obj.insert("documentId".to_owned(), Value::String(did_resp.clone()));
                }
                *captured_ref.borrow_mut() = Some(bundle);
            }
            return sync_ok_resp(&did_resp, update_id, "0/10");
        }
        on_extra_http(req)
    });
    let mut client = authed_mock_client(&mut http, clock);
    let mut held = HeldProjectionCitations::default();
    let mut keks = known_keks.clone();
    let mut ports = SyncLanePorts::new(&mut db, &mut client, &PureRustBulkCrypto, rng, &mut held);
    let outcome = match push_note_with_heal(
        &mut ports,
        "local-stale-heal",
        &frontier,
        doc_projection.clone(),
        ctx,
        &mut keks,
    ) {
        Ok(outcome) => outcome,
        Err(err) => {
            assert_eq!(
                sync_posts.get(),
                0,
                "stale-heal refusal must occur before any /sync POST leaves the device"
            );
            return Err(err);
        }
    };
    assert!(
        matches!(
            outcome,
            DocumentPushOutcome::Synced {
                settled_count: 1,
                ..
            }
        ),
        "expected synced push outcome, got {outcome:?}"
    );
    let response_bundle = captured
        .borrow_mut()
        .take()
        .expect("expected outgoing /sync push to carry healed contentKeyBundle");
    let content_key_epoch = u32::try_from(
        response_bundle["contentKeyEpoch"]
            .as_u64()
            .expect("healed contentKeyEpoch"),
    )
    .unwrap();
    let content_key_commitment = response_bundle["contentKeyCommitment"]
        .as_str()
        .expect("healed contentKeyCommitment")
        .to_owned();
    Ok(CapturedHealedBundle {
        content_key_epoch,
        content_key_commitment,
        response_bundle,
    })
}

/// Convenience wrapper around [`push_stale_heal_bundle_with_http`] that forbids
/// any HTTP request other than the final `POST /documents/{id}/sync`.
pub(crate) fn push_stale_heal_bundle<R: RngPort + ?Sized>(
    rng: &mut R,
    clock: &FixedClock,
    doc_projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
    org_founder: Option<(&str, &str)>,
) -> Result<CapturedHealedBundle, SyncError> {
    push_stale_heal_bundle_with_http(
        rng,
        clock,
        doc_projection,
        ctx,
        known_keks,
        org_founder,
        |req| panic!("unexpected HTTP {}", req.url),
    )
}

/// Builds a default single-actor [`ContainerMutationContext`] (no groups) and
/// runs [`push_stale_heal_bundle`].
pub(crate) fn push_stale_heal_for_actor<R: RngPort + ?Sized>(
    rng: &mut R,
    clock: &FixedClock,
    doc_projection: &Value,
    actor: &UserActor,
    signer_keys: &WriterKeyMap,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
    org_founder: Option<(&str, &str)>,
) -> Result<CapturedHealedBundle, SyncError> {
    let caller_keys = actor.caller_keys();
    let user_targets =
        StringMap::from([(actor.author.signer_user_id.clone(), actor.target.clone())]);
    let group_policies = StringMap::new();
    let ctx = make_ctx(
        actor,
        &caller_keys,
        &user_targets,
        &group_policies,
        signer_keys,
    );
    push_stale_heal_bundle(rng, clock, doc_projection, &ctx, known_keks, org_founder)
}

pub(crate) fn assert_corrupt_inline_keyring_fails_hard(
    rng: &mut SplitMixRng,
    clock: &FixedClock,
    alice: &UserActor,
    (doc_plan, root_v3, healed2): (
        &MetadataDocumentCreatePlan,
        &ContainerRotationPlan,
        &CapturedHealedBundle,
    ),
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) {
    // 1) Unsigned sealedKeyring tampering must fail hard at verification with zero /dek-log calls.
    let mut bad_kr_bundle = healed2.response_bundle.clone();
    let mut raw_sealed =
        decode_canonical_base64(bad_kr_bundle["sealedKeyring"]["sealed"].as_str().unwrap())
            .unwrap();
    raw_sealed[0] ^= 0xFF;
    bad_kr_bundle["sealedKeyring"]["sealed"] = json!(encode_canonical_base64(&raw_sealed));
    let (unsigned_bad_proj, _) = make_stale_doc_projection(doc_plan, root_v3, 3, &bad_kr_bundle);
    let err_unsigned =
        push_stale_heal_bundle(rng, clock, &unsigned_bad_proj, ctx, known_keks, None)
            .err()
            .expect("expected signed keyring hash refusal");
    assert!(
        matches!(&err_unsigned, SyncError::Keying(_) | SyncError::Crypto(_)),
        "expected signed keyring hash refusal without HTTP, got {err_unsigned:?}"
    );
    // 2) Re-signed poisoned sealedKeyring (#3588 Option C1): falls back to /dek-log, and fails
    // closed when /dek-log cannot recover prior epochs.
    let bad_kr_hash = compute_document_dek_keyring_hash(&bad_kr_bundle["sealedKeyring"]).unwrap();
    let mut unsigned_bad_kr = bad_kr_bundle["signedBundle"].clone();
    unsigned_bad_kr.as_object_mut().unwrap().remove("signature");
    unsigned_bad_kr["sealedKeyringHash"] = json!(bad_kr_hash);
    bad_kr_bundle["signedBundle"] =
        sign_document_content_key_bundle(rng, &unsigned_bad_kr, &alice.author.signer_secret_key)
            .unwrap()
            .signed_bundle;
    let (bad_kr_proj, _) = make_stale_doc_projection(doc_plan, root_v3, 3, &bad_kr_bundle);
    let did = doc_plan.document_id.clone();
    let ep1_comm = doc_plan.request["contentKeyBundle"]["contentKeyCommitment"].clone();
    let ep2_comm = healed2.content_key_commitment.clone();
    let dek_log_calls = Rc::new(Cell::new(0_usize));
    let dek_log_calls_ref = Rc::clone(&dek_log_calls);
    let err = push_stale_heal_bundle_with_http(
        rng,
        clock,
        &bad_kr_proj,
        ctx,
        known_keks,
        None,
        move |req| {
            dek_log_reply(
                &dek_log_calls_ref,
                req,
                &did,
                (&ep1_comm, &ep2_comm, &Value::Null),
            )
        },
    )
    .err()
    .expect("expected incomplete dek-log refusal");
    assert!(
        matches!(&err, SyncError::Crypto(m) if m.contains("missing epoch 1")),
        "got {err:?}"
    );
    assert_eq!(dek_log_calls.get(), 1);
}

/// Serves both epochs of a document's key log, and counts how often it is asked for.
pub(super) fn dek_log_reply(
    calls: &Cell<usize>,
    req: &HttpRequest,
    document_id: &str,
    (first_commitment, second_commitment, second_bridge): (&Value, &str, &Value),
) -> HttpResponse {
    assert!(req.url.contains("/dek-log"), "unexpected HTTP {}", req.url);
    calls.set(calls.get() + 1);
    let epoch = |number: u32, commitment: &Value, bridge: &Value| {
        json!({
            "contentKeyEpoch": number, "contentKeyCommitment": commitment,
            "predecessorBridge": bridge, "sealedKeyring": Value::Null, "targets": [],
        })
    };
    json_resp(
        200,
        &json!({
            "documentId": document_id, "hasMore": false,
            "epochs": [
                epoch(1, first_commitment, &Value::Null),
                epoch(2, &json!(second_commitment), second_bridge),
            ],
        }),
    )
}

pub(super) fn test_pull_frontier(
    document_id: &str,
    manifest_hash: &str,
    target_hash: &str,
) -> DocumentPullFrontier {
    DocumentPullFrontier {
        document_id: document_id.to_owned(),
        expected_link_set_manifest_hash: manifest_hash.to_owned(),
        content_key_epoch: 1,
        expected_target_hash: target_hash.to_owned(),
        local_version_vector: None,
        max_page_updates: Some(64),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    }
}

pub(super) fn push_note_with_heal<H, K, R>(
    ports: &mut SyncLanePorts<'_, '_, NativeSqliteConnection, H, PureRustBulkCrypto, K, R>,
    local_id: &str,
    frontier: &DocumentPullFrontier,
    doc_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<DocumentPushOutcome, SyncError>
where
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: tearleads_client::ports::ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let spec = StaleHealPushSpec::new(
        "note",
        local_id,
        DocumentId::new(&frontier.document_id),
        frontier,
    );
    push_queued_document_updates_with_heal(ports, &spec, doc_projection, ctx, known_keks)
}
