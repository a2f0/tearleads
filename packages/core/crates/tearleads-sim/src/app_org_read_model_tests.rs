//! Always-on active-organization read-model sync & `readModelCursor` ack
//! scenarios (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::mutations::{
    ContainerMutationAuthor, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state,
};

use crate::AppWorld;
use crate::app_authz_parity_tests::sign_test_event;
use crate::app_mutation_tests::{BOB_LAPTOP, enrolled_mutation_author, send_post_json};
use crate::app_scenario_fixture::{Fixture, LAPTOP, PHONE, settled_reconnect, settled_restart};
use crate::error::SimError;
use crate::request_log::RequestBudget;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

const ORG_READ_MODEL: &str = "GET /organizations/:organizationId/read-model";

#[test]
fn reconnect_with_unchanged_org_cursor_sends_zero_org_http() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0342)?;
    app.expect_phone_reads("unchanged reconnect", settled_reconnect(), |app| {
        app.device(PHONE).lose_socket();
        Ok(())
    })?;
    let frames = app
        .world
        .server()?
        .ws_sessions
        .get(PHONE)
        .map(|s| s.observed_client_frames.clone())
        .unwrap_or_default();
    let declared_cursor = frames.iter().rev().find_map(|raw| {
        let val: Value = serde_json::from_str(raw).ok()?;
        (val.get("type").and_then(Value::as_str) == Some("known_organizations"))
            .then(|| {
                val.get("readModelCursor")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten()
    });
    assert!(
        declared_cursor.is_some(),
        "reconnect must send readModelCursor in known_organizations"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn reconnect_after_org_cursor_advance_syncs_read_model_delta() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0343)?;
    let org_id = app.device(PHONE).user.organization_id.clone();
    let advanced = app
        .world
        .server()?
        .advance_org_read_model_cursor(&org_id)
        .unwrap();
    let mark = app.world.mark_requests()?;
    app.expect_phone_reads(
        "reconnect after cursor advance",
        settled_reconnect().exactly(ORG_READ_MODEL, 1),
        |app| {
            app.device(PHONE).lose_socket();
            Ok(())
        },
    )?;
    let rm_req = app
        .world
        .server()?
        .requests
        .since(mark, PHONE)
        .into_iter()
        .find(|r| r.route == ORG_READ_MODEL)
        .unwrap();
    assert!(
        rm_req.path.contains("cursor="),
        "expected delta cursor query, got {}",
        rm_req.path
    );
    // Subsequent reconnect at the new cursor sends zero org read-model HTTP.
    app.expect_phone_reads("settled at new cursor", settled_reconnect(), |app| {
        app.device(PHONE).lose_socket();
        Ok(())
    })?;
    let frames = app
        .world
        .server()?
        .ws_sessions
        .get(PHONE)
        .map(|s| s.observed_client_frames.clone())
        .unwrap_or_default();
    assert!(
        frames.iter().any(|raw| raw.contains(&advanced)),
        "expected subsequent declaration to carry advanced cursor {advanced}"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn live_org_read_model_hint_syncs_without_opening_org_manager() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0344)?;
    let org_id = app.device(PHONE).user.organization_id.clone();
    app.expect_phone_reads(
        "live org_read_model_changed hint",
        RequestBudget::none().exactly(ORG_READ_MODEL, 1),
        |app| {
            let mut srv = app.world.server()?;
            let _ = srv.advance_org_read_model_cursor(&org_id);
            srv.hint_org_read_model_changed(&org_id);
            Ok(())
        },
    )?;
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn paused_active_org_suppresses_declaration_and_sync_until_resumed() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0345)?;
    let user_id = app.device(PHONE).user.user_id.clone();
    let org_id = app.device(PHONE).user.organization_id.clone();

    // Pause on server (as a non-personal org so server pause propagates) and
    // let PHONE observe the pause via memberships refresh.
    app.device(PHONE).close();
    app.world
        .server()?
        .set_membership_sync_paused(&user_id, &org_id, true, false);
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.settle()?;
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        None,
        "paused active org must clear its WebSocket declaration"
    );

    // Advance the cursor while paused: a restart must NOT declare or sync the org
    // (only root discovery runs, with 0 org read-model and 0 policy requests).
    app.expect_phone_restart(
        "restart while active org is already paused locally",
        settled_restart(),
        |app| {
            let _ = app.world.server()?.advance_org_read_model_cursor(&org_id);
            Ok(())
        },
    )?;
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        None,
        "paused active org must stay undeclared on subsequent restarts"
    );

    // Unpause and restart: PHONE re-declares the active org and catches up its cursor.
    let mark = app.world.mark_requests()?;
    app.device(PHONE).close();
    app.world
        .server()?
        .set_membership_sync_paused(&user_id, &org_id, false, false);
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.settle()?;
    let resumed_rm_calls = app
        .world
        .server()?
        .requests
        .since(mark, PHONE)
        .into_iter()
        .filter(|r| r.route == ORG_READ_MODEL)
        .count();
    assert_eq!(resumed_rm_calls, 1, "unpausing must sync read model once");
    assert_eq!(
        app.world
            .server()?
            .ws_sessions
            .get(PHONE)
            .and_then(|s| s.declared_organization.clone()),
        Some(org_id),
        "unpaused active org must be declared on WebSocket"
    );
    app.expect_healthy(PHONE);
    Ok(())
}

fn signed_metadata_root_create_body(
    world: &mut AppWorld,
    author: &ContainerMutationAuthor,
    cid: &str,
    meta_doc_id: &str,
    slot: &str,
    direct_grants: &Value,
    principal_heads: &Value,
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
        "directGrants": direct_grants,
        "eventType": "container.create",
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "referencedPrincipalHeads": principal_heads,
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
        "directGrants": direct_grants,
        "referencedPrincipalHeads": principal_heads, "referencedUserDeviceHeads": [],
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
                "id": kek_epoch_id, "containerId": cid, "keyEpoch": 1,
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
fn org_metadata_root_enforces_reserved_grants_discovery_slot_and_system_move_guard()
-> Result<(), SimError> {
    let mut world = AppWorld::new(0xA991_0346, &[LAPTOP])?;
    let root_id = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let alice_uid = world.device(LAPTOP)?.user.user_id.clone();
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    let author = enrolled_mutation_author(&mut world, LAPTOP, &org_id)?;
    let (admin_head, member_head) = {
        let srv = world.server()?;
        let rm = &srv.org_read_models[&org_id];
        (
            rm.current_admins().unwrap().head.clone(),
            rm.current_members().unwrap().head.clone(),
        )
    };
    let cid = "00000000-0000-4000-8000-000000000101";
    let meta_doc_id = "00000000-0000-4000-8000-000000000102";
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(600),
    );
    let reserved_grants = json!([
        { "subjectType": "group", "subjectId": admin_head.principal_id, "accessLevel": "admin" },
        { "subjectType": "group", "subjectId": member_head.principal_id, "accessLevel": "read" },
    ]);
    let head_json = |h: &tearleads_engine::admin::policy_mutations::PrincipalHeadRef| {
        json!({
            "principalType": "group", "principalId": h.principal_id,
            "version": h.version, "keyEpoch": h.key_epoch,
            "stateHash": h.state_hash, "keyFingerprint": h.key_fingerprint,
        })
    };
    let principal_heads = json!([head_json(&admin_head), head_json(&member_head)]);

    let create_path = "/containers/with-metadata-document";
    let wrong_slot =
        derive_organization_metadata_container_system_slot("00000000-0000-4000-8000-000000000999")
            .unwrap();
    let req_wrong = signed_metadata_root_create_body(
        &mut world,
        &author,
        cid,
        meta_doc_id,
        &wrong_slot,
        &reserved_grants,
        &principal_heads,
    );
    let (st_w, resp_w) = send_post_json(&mut http, create_path, &alice_tok, &req_wrong);
    assert_eq!(st_w, 400);
    assert_eq!(resp_w["error"], "container create requires a parent");

    // 2. Derived slot with empty directGrants or non-reserved grants -> 403 (`organizationMetadataRoot.ts`).
    let derived_slot = derive_organization_metadata_container_system_slot(&org_id).unwrap();
    let req_empty = signed_metadata_root_create_body(
        &mut world,
        &author,
        cid,
        meta_doc_id,
        &derived_slot,
        &json!([]),
        &json!([]),
    );
    let (st_e, resp_e) = send_post_json(&mut http, create_path, &alice_tok, &req_empty);
    assert_eq!(st_e, 403);
    assert_eq!(
        resp_e["error"],
        "Organization metadata requires only reserved Admins and Members grants on an independent root"
    );

    // 3. Derived slot with exact [Admins: admin, Members: read] -> 200.
    let req_ok = signed_metadata_root_create_body(
        &mut world,
        &author,
        cid,
        meta_doc_id,
        &derived_slot,
        &reserved_grants,
        &principal_heads,
    );
    let (st_ok, resp_ok) = send_post_json(&mut http, create_path, &alice_tok, &req_ok);
    assert_eq!(st_ok, 200, "metadata root create failed: {resp_ok}");
    crate::app_atomicity_tests::assert_metadata_root_discovery_and_rekey(
        &mut world,
        &mut http,
        &author,
        (&alice_uid, &alice_tok, &bob_uid, &bob_tok),
        (cid, &derived_slot),
    )?;
    assert_system_child_move_and_share_rejected(
        &mut world,
        &mut http,
        &author,
        (&alice_tok, &bob_uid),
        (cid, &root_id, &derived_slot),
        (&reserved_grants, &principal_heads),
    )
}

fn assert_system_child_move_and_share_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    author: &ContainerMutationAuthor,
    users: (&str, &str),
    ids: (&str, &str, &str),
    grants_and_heads: (&Value, &Value),
) -> Result<(), SimError> {
    let (alice_tok, bob_uid) = users;
    let (cid, root_id, derived_slot) = ids;
    let (reserved_grants, principal_heads) = grants_and_heads;
    // Duplicate (organizationId, systemSlot) with a new container UUID -> 409 conflict.
    let req_dup = signed_metadata_root_create_body(
        world,
        author,
        "00000000-0000-4000-8000-000000000119",
        "00000000-0000-4000-8000-000000000118",
        derived_slot,
        reserved_grants,
        principal_heads,
    );
    let (st_dup, resp_dup) = send_post_json(
        http,
        "/containers/with-metadata-document",
        alice_tok,
        &req_dup,
    );
    assert_eq!(st_dup, 409);
    assert_eq!(resp_dup["code"], "container_system_slot_conflict");

    // Adding an extra user grant via /share on the metadata root -> 403 (`builtinGrants.ts`).
    let (meta_mh, bob_head) = {
        let srv = world.server()?;
        let bob_dir = srv.org_read_models[&author.organization_id]
            .directory_users
            .iter()
            .find(|u| u.user_id == bob_uid)
            .expect("bob in org directory");
        let bob_key_fp = tearleads_engine::sync::hex_lower(&tearleads_core::hash::sha256_bytes(
            &bob_dir.encryption_public_key,
        ));
        (
            srv.containers[cid].manifest_hash.clone(),
            json!({
                "userId": bob_uid,
                "userDeviceStateHash": bob_dir.user_device_state_hash,
                "userKeyEpoch": bob_dir.user_key_epoch,
                "keyFingerprint": bob_key_fp,
            }),
        )
    };
    let share_body = json!({
        "eventType": "container.grant",
        "grant": { "subjectType": "user", "subjectId": bob_uid, "accessLevel": "write" },
        "referencedUserDeviceHead": bob_head,
    });
    let (sh_ev, _) = sign_test_event(
        &mut world.rng,
        author,
        (
            "container",
            cid,
            "container.grant",
            Some(&meta_mh),
            &[],
            "00000000-0000-4000-8000-000000000117",
        ),
        &share_body,
    );
    let (st_sh, resp_sh) = send_post_json(
        http,
        &format!("/containers/{cid}/share"),
        alice_tok,
        &json!({ "body": share_body, "event": sh_ev }),
    );
    assert_eq!(st_sh, 403);
    assert_eq!(
        resp_sh["error"],
        "Organization metadata requires only reserved Admins and Members grants on an independent root"
    );
    crate::app_authz_parity_tests::assert_system_child_move_rejected(
        world, http, author, alice_tok, root_id,
    )
}
