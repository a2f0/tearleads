//! End-to-end WASM engine tests proving a foreign document-ID collision on
//! `POST /documents` parks terminally with `foreign_document_create`, clears
//! create targets, settles `LocalIntents` so sibling local documents keep
//! syncing, and survives container crawl recovery.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, list_document_create_targets, set_document_sync_failure,
};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::auth::derive_stable_document_id;

use crate::host_bridge::HostStoragePort;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::sync::intents::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
    know_founder,
};
use crate::test_host::NativeCallbackHost;

pub(crate) fn seed_local_doc(
    host: &NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    local_id: &str,
    text: &str,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id,
            "containerId": ROOT_ID,
            "organizationId": ORG_ID,
            "documentKind": "note",
            "title": text,
            "text": text,
            "userId": "u-test",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
}

pub(crate) fn install_credentials_with_extra_signer(
    host: &NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    actor: &LiveActor,
    extra: &LiveActor,
) {
    let mut creds = actor.credentials_json(RUNTIME_SEED);
    creds["signerPublicKeys"] = json!([{
        "userId": extra.author.signer_user_id,
        "deviceId": extra.author.signer_device_id,
        "keyFingerprint": extra.signer_fp,
        "publicKeyBase64": encode_canonical_base64(&extra.author.signer_public_key),
    }]);
    let _ = call_ok(host, state, "syncInstallCredentials", &creds);
}

fn setup_foreign_collision_engine() -> (
    NativeCallbackHost,
    crate::session_state::WasmEngineState,
    LiveActor,
    LiveActor,
) {
    let (host, mut state, actor) = setup_authed_engine(false);
    let foreign = LiveActor::new(77, ORG_ID, "foreign-doc-user", "foreign-doc-dev");
    install_credentials_with_extra_signer(&host, &mut state, &actor, &foreign);
    // So that only who made the note is wrong about it.
    know_founder(&host, ORG_ID, &foreign.author.signer_user_id);
    upsert_root(&host, &mut state);
    (host, state, actor, foreign)
}

fn mark_transient_denied(host: &NativeCallbackHost, local_id: &str) {
    let mut storage = HostStoragePort::new(host);
    assert!(
        set_document_sync_failure(
            &mut storage,
            "documents",
            local_id,
            &DocumentSyncFailure::Failed {
                code: Some("write_access_denied".to_owned()),
                message: "Write access to this document was lost".to_owned(),
                attempted_at: "2026-04-07T00:00:00.000Z".to_owned(),
            },
            "2026-04-07T00:00:00.000Z",
        )
        .unwrap()
    );
}

fn assert_parked_foreign_doc(host: &NativeCallbackHost, local_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let collided = get_document(&mut storage, "documents", local_id)
        .unwrap()
        .unwrap();
    assert_eq!(collided.document_id, None);
    assert!(matches!(
        collided.sync_failure,
        DocumentSyncFailure::Failed { code: Some(ref c), .. } if c == "foreign_document_create"
    ));
    assert_eq!(
        list_document_create_targets(&mut storage, "documents", local_id).unwrap(),
        Vec::<String>::new()
    );
}

fn drive_conflicted_create_from_step(
    host: &NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    initial_step: Option<&serde_json::Value>,
    container_id: &str,
    ctr_proj: &serde_json::Value,
    doc_proj: &serde_json::Value,
    expected_doc_id: Option<&str>,
) -> serde_json::Value {
    let (req1, method1, url1, _) = initial_step
        .and_then(find_http_effect)
        .or_else(|| {
            let step1 = call_ok(host, state, "syncStep", &json!({}));
            find_http_effect(&step1)
        })
        .expect("fetch container projection");
    assert_eq!(method1, "POST");
    assert!(url1.contains("/containers/writer-projections/query"));
    let step2 = deliver_http_json(
        host,
        state,
        req1,
        200,
        &wrap_container_projection_batch(ctr_proj, container_id),
    );
    let (req2, method2, url2, body2) = find_http_effect(&step2).expect("POST /documents");
    assert_eq!(method2, "POST");
    assert!(url2.ends_with("/documents"), "got {url2}");
    if let Some(doc_id) = expected_doc_id {
        assert_eq!(body2["event"]["objectId"].as_str(), Some(doc_id));
    }
    let step3 = deliver_http_json(
        host,
        state,
        req2,
        409,
        &json!({ "code": "document_manifest_already_exists", "error": "already exists" }),
    );
    let (req3, method3, url3, _) = find_http_effect(&step3).expect("fetch doc projection");
    assert_eq!(method3, "POST");
    assert!(url3.contains("/documents/writer-projections/query"));
    deliver_http_json(host, state, req3, 200, doc_proj)
}

fn drive_conflicted_doc_create(
    host: &NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    container_id: &str,
    ctr_proj: &serde_json::Value,
    doc_proj: &serde_json::Value,
    expected_doc_id: Option<&str>,
) -> serde_json::Value {
    drive_conflicted_create_from_step(
        host,
        state,
        None,
        container_id,
        ctr_proj,
        doc_proj,
        expected_doc_id,
    )
}

fn setup_misplaced_own_create(
    birth_id: &str,
    local_id: &str,
    root_doc_seed: &str,
) -> (
    NativeCallbackHost,
    crate::session_state::WasmEngineState,
    String,
    serde_json::Value,
    serde_json::Value,
) {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": birth_id,
            "organizationId": ORG_ID,
            "parentId": ROOT_ID,
            "displayName": "Birth",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z"
        }),
    );
    let doc_id = derive_stable_document_id(local_id);
    seed_local_doc(&host, &mut state, local_id, "Own copy in wrong folder");
    let root_proj = build_doc_projection_fixture(&host, ORG_ID, ROOT_ID, root_doc_seed, &actor);
    let own_birth_proj = build_doc_projection_fixture(&host, ORG_ID, birth_id, &doc_id, &actor);
    (
        host,
        state,
        doc_id,
        root_proj.projection,
        own_birth_proj.projection,
    )
}

fn assert_adopted(host: &NativeCallbackHost, local_id: &str, expected_doc_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let adopted = get_document(&mut storage, "documents", local_id)
        .unwrap()
        .unwrap();
    assert_eq!(adopted.document_id.as_deref(), Some(expected_doc_id));
    assert_eq!(adopted.sync_failure, DocumentSyncFailure::None);
}

#[test]
fn foreign_document_create_parks_terminally_unblocks_sibling_and_survives_crawl_recovery() {
    let (host, mut state, actor, foreign) = setup_foreign_collision_engine();

    let root_proj = build_doc_projection_fixture(
        &host,
        ORG_ID,
        ROOT_ID,
        "30000000-0000-4000-8000-000000000091",
        &actor,
    );
    let collided_local_id = "00000000-0000-4000-8000-0000000000a1";
    let sibling_local_id = "00000000-0000-4000-8000-0000000000b2";
    let transient_local_id = "00000000-0000-4000-8000-0000000000c3";
    let collided_doc_id = derive_stable_document_id(collided_local_id);
    let sibling_doc_id = derive_stable_document_id(sibling_local_id);

    seed_local_doc(&host, &mut state, collided_local_id, "Colliding local copy");
    seed_local_doc(&host, &mut state, sibling_local_id, "Sibling local copy");
    seed_local_doc(
        &host,
        &mut state,
        transient_local_id,
        "Transient denied copy",
    );
    mark_transient_denied(&host, transient_local_id);

    let foreign_doc_proj = build_doc_projection_fixture(
        &host,
        ORG_ID,
        "20000000-0000-4000-8000-0000000000ff",
        &collided_doc_id,
        &foreign,
    );
    let step4 = drive_conflicted_doc_create(
        &host,
        &mut state,
        ROOT_ID,
        &root_proj.projection,
        &foreign_doc_proj.projection,
        Some(&collided_doc_id),
    );
    let (req4, method4, url4, body4) = find_http_effect(&step4)
        .or_else(|| {
            let step4b = call_ok(&host, &mut state, "syncStep", &json!({}));
            find_http_effect(&step4b)
        })
        .expect("sibling create starts immediately");
    assert_eq!(method4, "POST");
    let (req5, method5, url5, body5) = if url4.contains("/containers/writer-projections/query") {
        let step5 = deliver_http_json(
            &host,
            &mut state,
            req4,
            200,
            &wrap_container_projection_batch(&root_proj.projection, ROOT_ID),
        );
        find_http_effect(&step5).expect("POST /documents for doc B")
    } else {
        (req4, method4, url4, body4)
    };
    assert_eq!(method5, "POST");
    assert!(url5.ends_with("/documents"), "got {url5} body={body5}");
    assert_eq!(
        body5["event"]["objectId"].as_str(),
        Some(sibling_doc_id.as_str())
    );

    assert_parked_foreign_doc(&host, collided_local_id);

    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(status["lastLaneErrors"], json!({}));
    assert!(status["primaryAttention"].is_null());

    // Fail sibling with 503 just to end the tape cleanly, then verify container
    // crawl recovery preserves foreign_document_create while clearing write_access_denied.
    let _ = deliver_http_json(&host, &mut state, req5, 503, &json!({ "error": "offline" }));
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "containerId": ROOT_ID }),
    );
    assert_parked_foreign_doc(&host, collided_local_id);
    let mut storage = HostStoragePort::new(&host);
    let transient_after = get_document(&mut storage, "documents", transient_local_id)
        .unwrap()
        .unwrap();
    assert_eq!(transient_after.sync_failure, DocumentSyncFailure::None);
}

#[test]
fn moving_parked_foreign_create_into_real_birth_folder_unparks_and_adopts() {
    let birth_id = "20000000-0000-4000-8000-0000000000aa";
    let local_id = "00000000-0000-4000-8000-0000000000d4";
    let (host, mut state, doc_id, root_proj, own_birth_proj) =
        setup_misplaced_own_create(birth_id, local_id, "30000000-0000-4000-8000-000000000092");

    let _ = drive_conflicted_doc_create(
        &host,
        &mut state,
        ROOT_ID,
        &root_proj,
        &own_birth_proj,
        Some(&doc_id),
    );
    assert_parked_foreign_doc(&host, local_id);

    // No-op relink to the same folder keeps the refusal parked.
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": local_id, "targetContainerId": ROOT_ID, "replaceLinkedContainers": false }),
    );
    assert_parked_foreign_doc(&host, local_id);

    // Moving the local copy into its real birth folder clears the refusal and adopts on retry.
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": local_id, "targetContainerId": birth_id, "replaceLinkedContainers": true }),
    );
    let before = state.sync.as_ref().unwrap().trust_epoch();
    let _ = drive_conflicted_doc_create(
        &host,
        &mut state,
        birth_id,
        &own_birth_proj,
        &own_birth_proj,
        Some(&doc_id),
    );
    // The replay verified two projections, and adopting moved a checkpoint too.
    assert_eq!(state.sync.as_ref().unwrap().trust_epoch(), before + 3);
    assert_adopted(&host, local_id, &doc_id);
}

#[path = "tests_foreign_doc_bound.rs"]
mod bound;
#[path = "tests_foreign_doc_listing.rs"]
mod listing;
#[path = "tests_restored_note.rs"]
mod restored_note;
#[path = "tests_text_places.rs"]
mod text_places;
#[path = "tests_foreign_doc_trash.rs"]
mod trash;
#[path = "tests_foreign_doc_waiting.rs"]
mod waiting;

#[test]
fn inflight_relink_during_foreign_409_projection_check_skips_parking_and_retries_live_folder() {
    let birth_id = "20000000-0000-4000-8000-0000000000ab";
    let local_id = "00000000-0000-4000-8000-0000000000e5";
    let (host, mut state, doc_id, root_proj, own_birth_proj) =
        setup_misplaced_own_create(birth_id, local_id, "30000000-0000-4000-8000-000000000093");

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, _, _, _) = find_http_effect(&step1).expect("fetch root projection");
    let step2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &wrap_container_projection_batch(&root_proj, ROOT_ID),
    );
    let (req2, _, _, _) = find_http_effect(&step2).expect("POST /documents in root");
    let step3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        409,
        &json!({ "code": "document_manifest_already_exists", "error": "already exists" }),
    );
    let (req3, _, _, _) = find_http_effect(&step3).expect("fetch doc projection in flight");

    // User moves the unsent document to its real birth folder while the 409
    // projection check for ROOT_ID is still in flight.
    let _ = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": local_id, "targetContainerId": birth_id, "replaceLinkedContainers": true }),
    );
    let step4 = deliver_http_json(&host, &mut state, req3, 200, &own_birth_proj);
    {
        let mut storage = HostStoragePort::new(&host);
        let live = get_document(&mut storage, "documents", local_id)
            .unwrap()
            .unwrap();
        assert_eq!(live.document_id, None);
        assert_eq!(live.sync_failure, DocumentSyncFailure::None);
    }

    // LocalIntents immediately retries against birth_id and adopts cleanly.
    let _ = drive_conflicted_create_from_step(
        &host,
        &mut state,
        Some(&step4),
        birth_id,
        &own_birth_proj,
        &own_birth_proj,
        Some(&doc_id),
    );
    assert_adopted(&host, local_id, &doc_id);
}
