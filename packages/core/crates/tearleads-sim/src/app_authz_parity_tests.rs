//! Authorization parity tests covering parentless metadata-root creation,
//! cross-organization rejection, sync `contentKeyBundle` epoch consistency,
//! and per-user attachment/blob access enforcement.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpMethod;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state, sign_access_event,
};

use crate::AppWorld;
use crate::app_mutation_tests::{
    BOB_LAPTOP, enrolled_mutation_author, send_json_request, send_post_json,
};
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

fn sign_test_event(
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

#[allow(clippy::too_many_arguments)]
pub(crate) fn assert_parentless_and_wrong_org_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    bob_author: &ContainerMutationAuthor,
    bob_tok: &str,
    root_id: &str,
    root_hash: &str,
    doc_body: &Value,
) -> Result<(), SimError> {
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

fn signed_metadata_root_create_body(
    world: &mut AppWorld,
    author: &ContainerMutationAuthor,
    cid: &str,
    meta_doc_id: &str,
    slot: &str,
) -> Value {
    let org_id = &author.organization_id;
    let kek_pk = encode_canonical_base64(
        &derive_user_encryption_key_pair(&[7_u8; 32])
            .unwrap()
            .public_key,
    );
    let kek_epoch_id = "00000000-0000-4000-8000-000000000106";
    let ctr_body = json!({
        "containerKeyEpochId": kek_epoch_id,
        "containerKeyPublicKey": kek_pk,
        "directGrants": [],
        "eventType": "container.create",
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [],
        "systemSlot": slot,
    });
    let (ctr_event, ctr_event_hash) = sign_test_event(
        &mut world.rng,
        author,
        (
            "container",
            cid,
            "container.create",
            None,
            &[],
            "00000000-0000-4000-8000-000000000104",
        ),
        &ctr_body,
    );
    let derived_ctr = derive_container_manifest_from_state(&json!({
        "version": 1, "containerId": cid, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": ctr_event_hash,
        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
        "metadataDocumentId": meta_doc_id, "systemSlot": slot,
        "containerKeyEpochId": kek_epoch_id, "containerKeyPublicKey": kek_pk,
        "directGrants": [], "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [],
    }))
    .unwrap();
    let meta_body = json!({
        "blobRewraps": [],
        "containerId": cid,
        "containerManifestHash": derived_ctr.manifest_hash,
        "eventType": "document.link",
    });
    let (meta_event, meta_event_hash) = sign_test_event(
        &mut world.rng,
        author,
        (
            "document",
            meta_doc_id,
            "document.link",
            None,
            std::slice::from_ref(&derived_ctr.manifest_hash),
            "00000000-0000-4000-8000-000000000105",
        ),
        &meta_body,
    );
    let derived_meta = derive_document_link_set_manifest_from_state(&json!({
        "version": 1, "documentId": meta_doc_id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": meta_event_hash,
        "linkedContainerIds": [cid],
    }))
    .unwrap();
    json!({
        "container": {
            "body": ctr_body, "event": ctr_event,
            "expectedManifestHash": derived_ctr.manifest_hash,
            "keyEpoch": {
                "id": kek_epoch_id,
                "containerId": cid,
                "keyEpoch": 1,
                "accessManifestHash": derived_ctr.manifest_hash,
                "parentContainerKeyEpochId": Value::Null,
                "createdByEventHash": ctr_event_hash,
                "createdByManifestHash": derived_ctr.manifest_hash,
            },
            "wraps": [],
        },
        "metadataDocument": {
            "body": meta_body, "event": meta_event,
            "expectedManifestHash": derived_meta.manifest_hash,
            "contentKeyBundle": { "contentKeyEpoch": 1, "targetHash": "a".repeat(64), "targets": [] },
        },
    })
}

#[test]
fn admin_can_create_derived_org_metadata_root_container() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xA991_0346, &[LAPTOP])?;
    world.start_all()?;
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let author = enrolled_mutation_author(&mut world, LAPTOP, &org_id)?;
    let cid = "00000000-0000-4000-8000-000000000101";
    let meta_doc_id = "00000000-0000-4000-8000-000000000102";
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(600),
    );
    // A derived metadata slot belonging to a DIFFERENT organization is rejected with 400
    // even when every manifest hash and signature is valid.
    let wrong_org_slot =
        derive_organization_metadata_container_system_slot("00000000-0000-4000-8000-000000000999")
            .unwrap();
    let bad_req =
        signed_metadata_root_create_body(&mut world, &author, cid, meta_doc_id, &wrong_org_slot);
    let (st_lit, resp_lit) = send_post_json(
        &mut http,
        "/containers/with-metadata-document",
        &alice_tok,
        &bad_req,
    );
    assert_eq!(st_lit, 400);
    assert_eq!(resp_lit["error"], "container create requires a parent");

    // Properly derived org metadata slot succeeds for org admin Alice.
    let derived_slot = derive_organization_metadata_container_system_slot(&org_id).unwrap();
    let ok_req =
        signed_metadata_root_create_body(&mut world, &author, cid, meta_doc_id, &derived_slot);
    let (st_ok, resp_ok) = send_post_json(
        &mut http,
        "/containers/with-metadata-document",
        &alice_tok,
        &ok_req,
    );
    assert_eq!(st_ok, 200, "admin metadata-root create failed: {resp_ok}");
    assert!(world.server()?.containers.contains_key(cid));
    assert!(world.server()?.documents.contains_key(meta_doc_id));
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
    let blob_id = world.server()?.bindings_by_doc[&doc_id]
        .values()
        .next()
        .expect("bound attachment")
        .blob_id
        .clone();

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
    assert_revoked_blob_routes_forbidden(&mut http, &bob_tok, &doc_id, &blob_id);
    Ok(())
}

fn assert_revoked_blob_routes_forbidden(
    http: &mut SimHttpPort,
    bob_tok: &str,
    doc_id: &str,
    blob_id: &str,
) {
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
}
