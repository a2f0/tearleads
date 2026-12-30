//! End-to-end member-readable `Roster Profiles` independent-root & display-name
//! resolution simulation tests (`#4643` Phase 4a).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity, find_container_role_claim,
};
use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;
use tearleads_proto::engine::v1::{
    GetOrgReadModelRequest, GetOrgReadModelResponse, RemoteOrgWorkflowOperation,
    RemoteOrgWorkflowRequest, ResolveDisplayIdentitiesRequest, ResolveDisplayIdentitiesResponse,
};

use crate::AppWorld;
use crate::app_authz_parity_tests::sign_test_event;
use crate::app_mutation_tests::{BOB_LAPTOP, enrolled_mutation_author, send_post_json};
use crate::app_org_read_model_tests::signed_metadata_root_create_body;
use crate::app_scenario_fixture::LAPTOP;
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

#[test]
fn roster_profiles_independent_root_enforces_reserved_grants_and_member_read_access()
-> Result<(), SimError> {
    let mut world = AppWorld::new(0xA991_4643, &[LAPTOP])?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    world.settle()?;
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
    let cid = "00000000-0000-4000-8000-000000000401";
    let meta_doc_id = "00000000-0000-4000-8000-000000000402";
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
    let roster_slot = derive_organization_roster_profile_container_system_slot(&org_id).unwrap();
    let create_path = "/containers/with-metadata-document";

    // 1. Missing Members:read / empty directGrants on Roster Profiles root -> 403.
    let req_empty = signed_metadata_root_create_body(
        &mut world,
        &author,
        cid,
        meta_doc_id,
        &roster_slot,
        &json!([]),
        &json!([]),
    );
    let (st_empty, resp_empty) = send_post_json(&mut http, create_path, &alice_tok, &req_empty);
    assert_eq!(st_empty, 403, "expected 403, got {resp_empty}");

    // 2. Exact [Admins: admin, Members: read] on independent root -> 200.
    let req_ok = signed_metadata_root_create_body(
        &mut world,
        &author,
        cid,
        meta_doc_id,
        &roster_slot,
        &reserved_grants,
        &principal_heads,
    );
    let (st_ok, resp_ok) = send_post_json(&mut http, create_path, &alice_tok, &req_ok);
    assert_eq!(st_ok, 200, "roster profiles root create failed: {resp_ok}");

    // 3. Both admin Alice and non-admin member Bob discover Roster Profiles in the root lane.
    {
        let srv = world.server()?;
        assert_eq!(
            srv.effective_container_access(cid, &alice_uid),
            Some("admin")
        );
        assert_eq!(srv.effective_container_access(cid, &bob_uid), Some("read"));
    }
    let (st_bob_q, bob_q) = send_post_json(
        &mut http,
        "/containers/parent-lanes/query",
        &bob_tok,
        &json!({ "lanes": [{ "parentId": Value::Null, "idsOnly": false }] }),
    );
    assert_eq!(st_bob_q, 200);
    let bob_root_items = bob_q["results"][0]["page"]["items"].as_array().unwrap();
    let bob_roster_node = bob_root_items
        .iter()
        .find(|item| item["id"] == cid)
        .expect("non-admin member must discover Roster Profiles independent root");
    assert_eq!(bob_roster_node["systemSlot"], roster_slot);
    assert_eq!(bob_roster_node["effectiveAccessLevel"], "read");

    assert_stray_share_rejected(
        &mut world, &mut http, &author, &alice_tok, cid, &org_id, &bob_uid,
    )?;
    assert_member_resolves_display_identities(&mut world, cid, &org_id, &alice_uid, &bob_uid)
}

fn assert_stray_share_rejected(
    world: &mut AppWorld,
    http: &mut SimHttpPort,
    author: &tearleads_engine::sync::mutations::ContainerMutationAuthor,
    alice_tok: &str,
    cid: &str,
    org_id: &str,
    bob_uid: &str,
) -> Result<(), SimError> {
    let (roster_mh, bob_head) = {
        let srv = world.server()?;
        let bob_dir = srv.org_read_models[org_id]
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
            Some(&roster_mh),
            &[],
            "00000000-0000-4000-8000-000000000417",
        ),
        &share_body,
    );
    let (st_sh, _) = send_post_json(
        http,
        &format!("/containers/{cid}/share"),
        alice_tok,
        &json!({ "body": share_body, "event": sh_ev }),
    );
    assert_eq!(st_sh, 403);
    Ok(())
}

fn seed_bob_roster_profile_row(
    world: &mut AppWorld,
    cid: &str,
    org_id: &str,
    alice_uid: &str,
    roster_slot: &str,
) -> Result<(), SimError> {
    let profile_doc_id = "00000000-0000-4000-8000-000000000499";
    let bob = world.device(BOB_LAPTOP)?;
    let conn = bob.database()?;
    assert_eq!(
        find_container_role_claim(conn, cid).unwrap().as_deref(),
        Some(roster_slot),
        "unverified listing must stay in container_role_claims until signed head is verified"
    );
    let _ = conn
        .exec_json(
            r#"UPDATE "organization_read_model_directory_users"
               SET profile_document_id = ?1
               WHERE organization_id = ?2 AND user_id = ?3"#,
            Some(&json!([profile_doc_id, org_id, alice_uid])),
            tearleads_sqlite::RowMode::Array,
        )
        .unwrap();
    let _ = conn
        .exec_json(
            r#"INSERT INTO "document_projection" (
                 local_id, document_id, container_id, organization_id, document_kind,
                 title, updated_at
               ) VALUES (?1, ?2, ?3, ?4, 'contact', 'Alice Admin', '2026-04-05T00:00:00.000Z')"#,
            Some(&json!([
                format!("org-profile:{org_id}:{alice_uid}"),
                profile_doc_id,
                cid,
                org_id,
            ])),
            tearleads_sqlite::RowMode::Array,
        )
        .unwrap();
    Ok(())
}

fn assert_member_resolves_display_identities(
    world: &mut AppWorld,
    cid: &str,
    org_id: &str,
    alice_uid: &str,
    bob_uid: &str,
) -> Result<(), SimError> {
    let mut rm_req = RemoteOrgWorkflowRequest::default();
    rm_req.operation = RemoteOrgWorkflowOperation::SyncReadModel.into();
    rm_req.organization_id = Some(org_id.to_owned());
    rm_req.requester_user_id = Some(bob_uid.to_owned());
    let _ = world.device(BOB_LAPTOP)?.sync_call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &rm_req,
    )?;
    world.device(BOB_LAPTOP)?.sync_now()?;
    world.settle()?;

    let roster_slot = derive_organization_roster_profile_container_system_slot(org_id).unwrap();
    let meta_doc_id = world.server()?.containers[cid].metadata_document_id.clone();
    seed_bob_roster_profile_row(world, cid, org_id, alice_uid, &roster_slot)?;

    // Before Roster Profiles' signed head is confirmed, the unproven role claim
    // must NOT be trusted for display-name resolution.
    let unconfirmed_rm: GetOrgReadModelResponse = world.device(BOB_LAPTOP)?.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: org_id.to_owned(),
            requester_user_id: Some(bob_uid.to_owned()),
        },
    )?;
    let unconfirmed_alice = unconfirmed_rm
        .read_model
        .expect("bob org read model before confirmation")
        .directory_users
        .into_iter()
        .find(|u| u.user_id == alice_uid)
        .expect("alice in bob directory");
    assert_eq!(unconfirmed_alice.display_name, None);

    // Confirming the signed container head promotes the verified system_slot.
    {
        let bob = world.device(BOB_LAPTOP)?;
        let conn = bob.database()?;
        let _ = confirm_container_identity(
            conn,
            &SignedContainerIdentity {
                container_id: cid,
                organization_id: org_id,
                parent_id: None,
                metadata_document_id: &meta_doc_id,
                system_slot: Some(roster_slot.as_str()),
            },
        )
        .unwrap();
        assert_eq!(find_container_role_claim(conn, cid).unwrap(), None);
    }

    let bob_rm: GetOrgReadModelResponse = world.device(BOB_LAPTOP)?.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: org_id.to_owned(),
            requester_user_id: Some(bob_uid.to_owned()),
        },
    )?;
    let model = bob_rm.read_model.expect("bob org read model");
    assert!(!model.requester_is_admin, "bob must be a non-admin member");
    let alice_summary = model
        .directory_users
        .iter()
        .find(|u| u.user_id == alice_uid)
        .expect("alice in bob directory");
    assert_eq!(alice_summary.display_name.as_deref(), Some("Alice Admin"));

    let bob_resolved: ResolveDisplayIdentitiesResponse = world.device(BOB_LAPTOP)?.call(
        "tearleads.engine.v1.EngineOrgService/ResolveDisplayIdentities",
        &ResolveDisplayIdentitiesRequest {
            organization_id: Some(org_id.to_owned()),
            identity_trust_domain: None,
            requester_user_id: Some(bob_uid.to_owned()),
            user_ids: vec![alice_uid.to_owned(), bob_uid.to_owned()],
            device_ids: vec!["root".to_owned()],
        },
    )?;
    assert_eq!(
        bob_resolved.users[0].display_name.as_deref(),
        Some("Alice Admin")
    );
    assert_eq!(bob_resolved.users[0].fallback_label, "Alice Admin");
    assert_eq!(bob_resolved.users[1].fallback_label, "You");
    assert!(bob_resolved.users[1].is_self);
    assert_eq!(bob_resolved.devices[0].fallback_label, "Root key");
    Ok(())
}
