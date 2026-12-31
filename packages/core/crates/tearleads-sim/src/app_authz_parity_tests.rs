//! Authorization parity tests covering parentless metadata-root creation,
//! cross-organization rejection, sync `contentKeyBundle` epoch consistency,
//! and per-user attachment/blob access enforcement.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, sign_access_event,
};

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, send_json_request, send_post_json};
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

pub(crate) fn sign_test_event(
    rng: &mut crate::rng::SimRng,
    author: &ContainerMutationAuthor,
    spec: (&str, &str, &str, Option<&str>, &[String], &str),
    body: &Value,
) -> (Value, String) {
    let (object_kind, object_id, event_type, previous_manifest_hash, deps, event_id) = spec;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind,
            object_id,
            organization_id: &author.organization_id,
            event_type,
            previous_manifest_hash,
            dependency_manifest_hashes: deps,
            body,
            event_id,
            signed_at: "2026-04-01T00:07:01.000Z",
        },
        author,
    )
    .unwrap();
    (signed.event, signed.event_hash)
}

pub(crate) struct AuthzParityTarget<'a> {
    pub(crate) bob_author: &'a ContainerMutationAuthor,
    pub(crate) bob_tok: &'a str,
    pub(crate) root_id: &'a str,
    pub(crate) root_hash: &'a str,
    pub(crate) doc_body: &'a Value,
}

pub(crate) fn assert_parentless_and_wrong_org_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    target: &AuthzParityTarget<'_>,
) -> Result<(), SimError> {
    let AuthzParityTarget {
        bob_author,
        bob_tok,
        root_id,
        root_hash,
        doc_body,
    } = *target;
    let bob_personal_org = world.device(BOB_LAPTOP)?.user.organization_id.clone();
    let alice_org = bob_author.organization_id.clone();
    let mut sign_and_post = |path: &str,
                             kind: &str,
                             obj_id: &str,
                             ev_type: &str,
                             prev: Option<&str>,
                             deps: &[String],
                             body: &Value,
                             ev_id: &str,
                             author: &ContainerMutationAuthor,
                             wrap: &dyn Fn(Value) -> Value| {
        let (event, _) = sign_test_event(
            &mut world.rng,
            author,
            (kind, obj_id, ev_type, prev, deps, ev_id),
            body,
        );
        send_post_json(http, path, bob_tok, &wrap(event))
    };

    // Parentless container.create (non-metadata root) -> 400 with parent-required error.
    let parentless_body = json!({
        "containerKeyEpochId": "ep-1",
        "containerKeyPublicKey": "pk",
        "directGrants": [],
        "eventType": "container.create",
        "metadataDocumentId": "00000000-0000-4000-8000-000000000097",
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [],
        "systemSlot": Value::Null,
    });
    let (st_parent, resp_parent) = sign_and_post(
        "/containers/with-metadata-document",
        "container",
        "00000000-0000-4000-8000-000000000096",
        "container.create",
        None,
        &[],
        &parentless_body,
        "00000000-0000-4000-8000-000000000095",
        bob_author,
        &|ev| {
            json!({
                "container": { "body": parentless_body, "event": ev },
                "metadataDocument": {},
            })
        },
    );
    assert_eq!(st_parent, 400);
    assert_eq!(resp_parent["error"], "container create requires a parent");

    // Derived org-metadata-root create by non-admin Bob -> 403 forbidden.
    let mut meta_root_body = parentless_body.clone();
    meta_root_body["systemSlot"] =
        json!(derive_organization_metadata_container_system_slot(&alice_org).unwrap());
    let (st_meta, resp_meta) = sign_and_post(
        "/containers/with-metadata-document",
        "container",
        "00000000-0000-4000-8000-000000000091",
        "container.create",
        None,
        &[],
        &meta_root_body,
        "00000000-0000-4000-8000-000000000090",
        bob_author,
        &|ev| {
            json!({
                "container": { "body": meta_root_body, "event": ev },
                "metadataDocument": {},
            })
        },
    );
    assert_eq!(st_meta, 403);
    assert_eq!(resp_meta["code"], "forbidden");

    let mut wrong_org_author = bob_author.clone();
    wrong_org_author.organization_id = bob_personal_org;
    assert_wrong_org_rejected(
        &mut sign_and_post,
        &wrong_org_author,
        root_id,
        root_hash,
        doc_body,
    );
    Ok(())
}

fn assert_wrong_org_rejected<F>(
    sign_and_post: &mut F,
    wrong_org_author: &ContainerMutationAuthor,
    root_id: &str,
    root_hash: &str,
    doc_body: &Value,
) where
    F: FnMut(
        &str,
        &str,
        &str,
        &str,
        Option<&str>,
        &[String],
        &Value,
        &str,
        &ContainerMutationAuthor,
        &dyn Fn(Value) -> Value,
    ) -> (u16, Value),
{
    assert_eq!(
        sign_and_post(
            "/documents",
            "document",
            "00000000-0000-4000-8000-000000000094",
            "document.link",
            None,
            &[root_hash.to_owned()],
            doc_body,
            "00000000-0000-4000-8000-000000000093",
            wrong_org_author,
            &|ev| json!({ "body": doc_body, "event": ev }),
        )
        .0,
        409
    );
    let rekey_body = json!({
        "eventType": "container.rekey",
        "containerKeyEpochId": "ep-bad",
        "containerKeyPublicKey": "pk",
    });
    assert_eq!(
        sign_and_post(
            &format!("/containers/{root_id}/rekey"),
            "container",
            root_id,
            "container.rekey",
            Some(root_hash),
            &[],
            &rekey_body,
            "00000000-0000-4000-8000-000000000092",
            wrong_org_author,
            &|ev| json!({ "body": rekey_body, "event": ev }),
        )
        .0,
        409
    );
}

#[test]
fn non_founder_device_removal_advances_org_cursor_and_hints_comembers() -> Result<(), SimError> {
    const BOB_PHONE: &str = "bob-phone";
    let mut world = AppWorld::new(0xA991_0347, &[LAPTOP])?;
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let bob_uid = world.add_member_user(&[BOB_LAPTOP, BOB_PHONE])?;
    world.start_all()?;

    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(610),
    );
    let rm_path = format!("/organizations/{org_id}/read-model");
    let (st0, snap0) = send_json_request(&mut http, HttpMethod::Get, &rm_path, &alice_tok, None);
    assert_eq!(st0, 200);
    let before_cursor = snap0["nextCursor"].as_str().unwrap().to_owned();
    let bob_epoch = |body: &Value| {
        body["lanes"]["directory"]["users"]
            .as_array()
            .unwrap()
            .iter()
            .find(|u| u["userId"] == bob_uid)
            .and_then(|u| u["userKeyEpoch"].as_u64())
    };
    assert_eq!(bob_epoch(&snap0), Some(1));
    let (st_delta, delta_before) = send_json_request(
        &mut http,
        HttpMethod::Get,
        &format!("{rm_path}?cursor={before_cursor}"),
        &alice_tok,
        None,
    );
    assert_eq!(st_delta, 200);
    assert_eq!(delta_before["mode"], "delta");

    // Non-founder Bob removes BOB_PHONE -> must advance Alice's org cursor and emit hint.
    let bob_phone_id = world.device(BOB_PHONE)?.enrollment()?.device_id;
    world.device(BOB_LAPTOP)?.remove_device(&bob_phone_id)?;
    let mut saw_key_epoch_hint = false;
    for _ in 0..64 {
        if let Some(ws) = world.server()?.ws_sessions.get(LAPTOP)
            && ws.outbound_frames.iter().any(|f| {
                f.contains("\"user_key_epoch_changed\"")
                    && f.contains(&bob_uid)
                    && f.contains("\"keyEpoch\":2")
            })
        {
            saw_key_epoch_hint = true;
            break;
        }
        if !world.deliver_one_step(BOB_LAPTOP)? {
            break;
        }
    }
    world.settle()?;
    assert!(
        saw_key_epoch_hint,
        "Alice's connected session must receive user_key_epoch_changed for Bob's epoch 2"
    );
    let (st_after, snap_after) = send_json_request(
        &mut http,
        HttpMethod::Get,
        &format!("{rm_path}?cursor={before_cursor}"),
        &alice_tok,
        None,
    );
    assert_eq!(st_after, 200);
    assert_eq!(snap_after["mode"], "snapshot");
    assert_ne!(snap_after["nextCursor"], before_cursor);
    assert!(bob_epoch(&snap_after).unwrap_or(0) >= 2);
    Ok(())
}

#[test]
fn sync_bundle_epoch_mismatch_and_revoked_blob_access_are_rejected() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xA991_0348, &[LAPTOP])?;
    let root_id = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;

    let shared = world.device(LAPTOP)?.create_folder(&root_id, "Files")?;
    world.settle()?;
    let note_local = world.device(LAPTOP)?.create_note(&shared, "Spec\nv1")?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .unwrap();
    world
        .device(LAPTOP)?
        .attach_file(&note_local, "secret.txt", b"top-secret")?;
    world.settle()?;
    let (blob_id, binding_id, slot_id) = {
        let srv = world.server()?;
        let b = srv.bindings_by_doc[&doc_id]
            .values()
            .next()
            .expect("bound attachment");
        (b.blob_id.clone(), b.binding_id.clone(), b.slot_id.clone())
    };

    world
        .device(LAPTOP)?
        .share_folder(&shared, &bob_uid, "write")?;
    world.settle()?;
    assert_eq!(
        world.device(BOB_LAPTOP)?.read_file(&doc_id, "secret.txt")?,
        Some(b"top-secret".to_vec())
    );

    world.device(LAPTOP)?.hold_http_matching("/sync");
    world.device(LAPTOP)?.write_text(&note_local, "Spec\nv2")?;
    for _ in 0..32 {
        if !world.device(LAPTOP)?.held_http_bodies().is_empty() {
            break;
        }
        if !world.deliver_one_step(LAPTOP)? {
            break;
        }
    }
    let held_sync = world
        .device(LAPTOP)?
        .held_http_bodies()
        .into_iter()
        .next()
        .expect("held /sync body");
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(620),
    );
    let sync_path = format!("/documents/{doc_id}/sync");
    assert_eq!(
        send_post_json(
            &mut http,
            &sync_path,
            &alice_tok,
            &json!({ "outgoingUpdates": [], "contentKeyBundle": { "contentKeyEpoch": 2 } }),
        )
        .0,
        400
    );
    let pre_epoch = world.server()?.documents[&doc_id].content_key_epoch;
    let req_ep = held_sync["contentKeyEpoch"]
        .as_u64()
        .unwrap_or(u64::from(pre_epoch));
    let mut mismatched = held_sync;
    mismatched["contentKeyBundle"] =
        json!({ "contentKeyEpoch": req_ep + 1, "targetHash": "b".repeat(64) });
    let (st_mis, resp_mis) = send_post_json(&mut http, &sync_path, &alice_tok, &mismatched);
    assert_eq!(st_mis, 400);
    assert_eq!(
        resp_mis["error"],
        "Content key bundle does not match sync request"
    );
    assert_eq!(
        world.server()?.documents[&doc_id].content_key_epoch,
        pre_epoch
    );

    let _ = world.device(LAPTOP)?.release_held_http();
    world.settle()?;
    world
        .device(LAPTOP)?
        .revoke_folder_access(&shared, &bob_uid)?;
    world.settle()?;
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    assert_revoked_and_detached_blob_routes(
        &mut http,
        (&alice_tok, &bob_tok),
        (&doc_id, &blob_id, &binding_id, &slot_id),
    );
    Ok(())
}

fn assert_revoked_and_detached_blob_routes(
    http: &mut SimHttpPort,
    tokens: (&str, &str),
    ids: (&str, &str, &str, &str),
) {
    let (alice_tok, bob_tok) = tokens;
    let (doc_id, blob_id, binding_id, slot_id) = ids;
    for (method, path, body) in [
        (
            HttpMethod::Get,
            format!("/documents/{doc_id}/attachments"),
            None,
        ),
        (HttpMethod::Get, format!("/blobs/{blob_id}/download"), None),
        (HttpMethod::Get, format!("/blobs/{blob_id}/bytes"), None),
        (
            HttpMethod::Post,
            format!("/blobs/{blob_id}/attachment-bindings"),
            Some(json!({ "body": { "documentId": doc_id } })),
        ),
        (
            HttpMethod::Post,
            format!("/blobs/{blob_id}/attachment-bindings/b1/detach"),
            Some(json!({ "body": { "documentId": doc_id, "slotId": "s1" } })),
        ),
    ] {
        assert_eq!(
            send_json_request(http, method, &path, bob_tok, body.as_ref()).0,
            403,
            "revoked Bob must get 403 on {path}"
        );
    }
    // Detaching the sole binding makes the blob unreadable (404) for ALL users (`keyingReadAccess.ts`).
    assert_eq!(
        send_post_json(
            http,
            &format!("/blobs/{blob_id}/attachment-bindings/{binding_id}/detach"),
            alice_tok,
            &json!({ "body": { "documentId": doc_id, "slotId": slot_id } }),
        )
        .0,
        200
    );
    for tok in [alice_tok, bob_tok] {
        for path in [
            format!("/blobs/{blob_id}/download"),
            format!("/blobs/{blob_id}/bytes"),
        ] {
            assert_eq!(
                send_json_request(http, HttpMethod::Get, &path, tok, None).0,
                404,
                "detached blob must return 404 on {path}"
            );
        }
    }
}

pub(crate) fn assert_system_child_move_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    author: &ContainerMutationAuthor,
    alice_tok: &str,
    root_id: &str,
) -> Result<(), SimError> {
    let sys_child = world.device(LAPTOP)?.create_folder(root_id, "Trash")?;
    let dest = world.device(LAPTOP)?.create_folder(root_id, "Dest")?;
    world.settle()?;
    let (sys_mh, dest_mh) = {
        let mut srv = world.server()?;
        srv.containers.get_mut(&sys_child).unwrap().system_slot = Some("sys_v1_trash".to_owned());
        (
            srv.containers[&sys_child].manifest_hash.clone(),
            srv.containers[&dest].manifest_hash.clone(),
        )
    };
    let kek_pk = tearleads_core::keying::base64::encode_canonical_base64(
        &tearleads_engine::sync::crypto::derive_user_encryption_key_pair(&[9_u8; 32])
            .unwrap()
            .public_key,
    );
    let mv_body = json!({
        "eventType": "container.move",
        "parentContainerId": dest,
        "parentManifestHash": dest_mh,
        "containerKeyEpochId": "00000000-0000-4000-8000-000000000111",
        "containerKeyPublicKey": kek_pk,
    });
    let (mv_ev, _) = sign_test_event(
        &mut world.rng,
        author,
        (
            "container",
            &sys_child,
            "container.move",
            Some(&sys_mh),
            &[dest_mh],
            "00000000-0000-4000-8000-000000000112",
        ),
        &mv_body,
    );
    let (st_mv, resp_mv) = send_post_json(
        http,
        &format!("/containers/{sys_child}/move"),
        alice_tok,
        &json!({ "body": mv_body, "event": mv_ev }),
    );
    assert_eq!(st_mv, 400);
    assert_eq!(resp_mv["error"], "System container cannot be moved");
    Ok(())
}
