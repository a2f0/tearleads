//! A server cannot make this device delete its copy with a proof about another
//! document that only has the same id.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint, get_access_manifest_checkpoint,
    get_document_purge_checkpoint,
};
use tearleads_client::repos::documents::get_document;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, derive_document_link_set_manifest_from_state, sign_access_event,
};

use crate::containers::tests_remote_purge::{CHILD, ONLY, PurgeMock, TRASH};
use crate::containers::tests_remote_purge_placement::{
    SIGNED_TRASH, engine_with_trash_tree, not_found, run_purge, serving, shown_folder, signed_with,
};
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{
    CTR_ID, DEV_ID, DOC_ID, ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

const FOREIGN_ORG: &str = "99999999-2222-4333-8444-555555555555";
/// A folder that this device has never heard of and `ONLY` was never in.
const OTHER_FOLDER: &str = "20000000-0000-4000-8000-0000000000f1";
/// The head that this device has verified for `ONLY`, if it has one.
const PINNED_HEAD: &str = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";

/// A state of `ONLY` that nobody has signed, and the organization it is said to
/// be in.
#[derive(Clone, Copy)]
struct Invented<'a> {
    organization_id: &'a str,
    epoch: u64,
    previous: Option<&'a str>,
}

/// The server's answers for `invented`: its proof, and `OTHER_FOLDER`, which has
/// the document in it. `signer` administers that folder, so every signature and
/// every access level is valid.
fn serve(
    host: &NativeCallbackHost,
    document_id: &str,
    invented: Invented<'_>,
    signer: &LiveActor,
) -> (Value, Value) {
    let Invented {
        organization_id,
        epoch,
        previous,
    } = invented;
    let mut rng = HostRng::new(host);
    let folder = build_container_fixture(&mut rng, organization_id, OTHER_FOLDER, signer);
    let head = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": document_id, "organizationId": organization_id, "epoch": epoch,
        "previousManifestHash": previous, "eventHash": "ab".repeat(32),
        "linkedContainerIds": [OTHER_FOLDER],
    }))
    .unwrap();
    let path = folder.path_hashes();
    let body = json!({
        "eventType": "document.purge", "containerId": OTHER_FOLDER,
        "containerManifestHash": folder.manifest_hash, "documentManifestHash": head.manifest_hash,
        "authorizingContainerManifestHashes": path,
    });
    let event = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id,
            event_type: "document.purge",
            previous_manifest_hash: Some(&head.manifest_hash),
            dependency_manifest_hashes: &path,
            body: &body,
            event_id: "00000000-0000-4000-8000-0000000000f2",
            signed_at: "2026-04-07T00:05:00.000Z",
        },
        &signer.author,
    )
    .unwrap();
    let proof = json!({
        "documentId": document_id, "purgedAt": "2026-04-07T00:05:00.000Z",
        "purgeEvent": { "event": event.event, "body": body },
        "authorizingContainerPath": [folder.bundle],
        "documentManifest": {
            "manifest": head.manifest, "manifestHash": head.manifest_hash, "state": head.state,
        },
    });
    (proof, projection_batch(organization_id, &[&folder]))
}

/// The server calls `ONLY` gone and proves that with `invented`. Expects that this
/// device keeps its copy, reports it as kept and pins nothing.
fn keeps_its_copy(has_pin: bool, invented: Invented<'_>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    if has_pin {
        let pin = AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: ORG_ID.to_owned(),
            object_id: ONLY.to_owned(),
            epoch: 1,
            manifest_hash: PINNED_HEAD.to_owned(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        };
        let _ = advance_access_manifest_checkpoint(&mut HostStoragePort::new(&host), &pin).unwrap();
    }
    let projs = signed_with(&host, &actor, SIGNED_TRASH, &[]);
    // The user's own key, under whatever organization: this device knows it.
    let signer = LiveActor::new(7, invented.organization_id, USER_ID, DEV_ID);
    let (proof, folder) = serve(&host, ONLY, invented, &signer);
    let proof = RefCell::new(Some(proof));
    let gone = not_found(ONLY);
    let mock = PurgeMock {
        only_proj: &gone,
        folder_instead: Some((OTHER_FOLDER, &folder)),
        ..serving(&projs, &proof)
    };
    let (result, _) = run_purge(
        &host,
        &mut state,
        &crate::test_host::PurgeRpc::empty_trash(TRASH),
        &mock,
    );
    assert!(result.ok, "emptyTrash failed: {result:?}");
    let pinned = get_document_purge_checkpoint(&mut HostStoragePort::new(&host), ONLY).unwrap();
    assert_eq!(
        (shown_folder(&host, "l-only").as_deref(), pinned),
        (Some(CHILD), None),
        "the document has to stay and to be able to sync again: {result:?}"
    );
    assert_eq!(
        crate::test_host::parse_workflow_data_json(&result)["purgedDocumentCount"],
        0
    );
}

#[test]
fn a_proof_from_another_organization_keeps_a_document_with_a_verified_head() {
    let invented = Invented {
        organization_id: FOREIGN_ORG,
        epoch: 1,
        previous: None,
    };
    keeps_its_copy(true, invented);
}

#[test]
fn a_proof_from_another_organization_keeps_a_document_that_has_only_a_row() {
    let invented = Invented {
        organization_id: FOREIGN_ORG,
        epoch: 1,
        previous: None,
    };
    keeps_its_copy(false, invented);
}

#[test]
fn a_proof_with_an_invented_next_head_keeps_the_document() {
    let invented = Invented {
        organization_id: ORG_ID,
        epoch: 2,
        previous: Some(PINNED_HEAD),
    };
    keeps_its_copy(true, invented);
}

#[test]
fn a_proof_with_an_invented_first_head_keeps_a_document_that_has_only_a_row() {
    let invented = Invented {
        organization_id: ORG_ID,
        epoch: 1,
        previous: None,
    };
    keeps_its_copy(false, invented);
}

/// A person that the server has made up, and whose keys only its directory names.
const STRANGER: &str = "77777777-5555-4666-8777-888888888888";
const NOTE: &str = "l-note";

/// Runs the ordinary sync until it asks for nothing more, and returns the paths
/// that it asked for. `answer` is the server.
fn sync_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    answer: &dyn Fn(&str, &Value) -> (u16, Value),
) -> Vec<String> {
    let _ = call_ok(
        host,
        state,
        "syncRequestDocumentSync",
        &json!({ "localId": NOTE, "documentId": DOC_ID }),
    );
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    let mut asked = Vec::new();
    while let Some((id, _, url, body)) = find_http_effect(&step) {
        assert!(asked.len() < 20, "the sync does not end: {asked:?}");
        let path = url.trim_start_matches("https://api.example").to_owned();
        let (status, response) = answer(&path, &body);
        asked.push(path);
        step = deliver_http_json(host, state, id, status, &response);
    }
    asked
}

/// A note in an ordinary folder that this device has synced and not changed since.
fn engine_with_synced_note() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state, actor) = setup_authed_engine(true);
    let served = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let note = json!({
        "appKind": "documents", "localId": NOTE, "documentId": DOC_ID, "containerId": CTR_ID,
        "organizationId": ORG_ID, "documentKind": "note", "title": "Note", "text": "Mine",
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &note);
    let _ = sync_note(&host, &mut state, &|path, body| {
        if path.ends_with("/writer-projections/query") {
            return (200, served.projection.clone());
        }
        let sent = body["outgoingUpdates"].as_array().into_iter().flatten();
        let accepted: Vec<&Value> = sent.map(|update| &update["id"]).collect();
        let synced = json!({
            "documentId": DOC_ID, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": accepted, "contentKeyBundles": [], "updates": [],
            "pullPage": {
                "hasMore": false, "nextCursor": null, "throughUpdateCount": 0,
                "throughUpdateId": null,
            },
        });
        if path.ends_with("/pulls/query") {
            return (
                200,
                json!({ "results": [{ "documentId": DOC_ID, "sync": synced }] }),
            );
        }
        assert!(path.ends_with("/sync"), "{path}");
        (200, synced)
    });
    let mut storage = HostStoragePort::new(&host);
    let pin = get_access_manifest_checkpoint(&mut storage, "document", ORG_ID, DOC_ID).unwrap();
    assert_eq!(pin.unwrap().manifest_hash, served.doc_manifest_hash);
    (host, state)
}

/// Nobody deletes anything. The server alone calls the note gone, and proves it
/// with a person, an organization and a folder of its own making.
#[test]
fn an_ordinary_sync_keeps_a_note_that_only_the_server_calls_deleted() {
    let (host, mut state) = engine_with_synced_note();
    let stranger = LiveActor::new(41, FOREIGN_ORG, STRANGER, "root");
    let invented = Invented {
        organization_id: FOREIGN_ORG,
        epoch: 1,
        previous: None,
    };
    let (proof, folder) = serve(&host, DOC_ID, invented, &stranger);
    let pop = crate::sync::tests_http_slot_races::test_root_identity_pop(
        "https://api.example",
        STRANGER,
        &stranger.author.signer_public_key,
        &stranger.author.signer_secret_key,
        &stranger.target.public_key,
    );
    let identity = json!({
        "userId": STRANGER,
        "signingPublicKey": encode_canonical_base64(&stranger.author.signer_public_key),
        "signingKeyFingerprint": stranger.signer_fp,
        "encapsulationPublicKey": encode_canonical_base64(&stranger.target.public_key),
        "encapsulationKeyFingerprint": stranger.target.key_fingerprint,
        "rootIdentityPop": pop,
    });
    let asked = sync_note(&host, &mut state, &|path, _| {
        if path.starts_with("/auth/user-identity/") {
            (200, identity.clone())
        } else if path.starts_with("/auth/device-states/") {
            (404, json!({ "error": "no devices" }))
        } else if path.contains("/purge") {
            (200, proof.clone())
        } else if path.starts_with("/containers/") {
            (200, folder.clone())
        } else {
            assert!(path.ends_with("/query"), "{path}");
            (200, not_found(DOC_ID))
        }
    });
    assert!(
        asked.iter().any(|path| path.contains("/purge")),
        "{asked:?}"
    );
    let mut storage = HostStoragePort::new(&host);
    let row = get_document(&mut storage, "documents", NOTE).unwrap();
    let pinned = get_document_purge_checkpoint(&mut storage, DOC_ID).unwrap();
    assert_eq!(
        (row.is_some(), pinned),
        (true, None),
        "the note has to stay and to be able to sync again; asked {asked:?}"
    );
}
