//! Multi-user Alice + Bob sharing/revocation and device-removal tests on [`AppWorld`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_proto::engine::v1 as pb;

use crate::AppWorld;
use crate::app_mutation_tests::{BOB_LAPTOP, folder_names, note_text, send_post_json};
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::SimHttpPort;

#[test]
fn multi_user_share_edit_readonly_and_revoke_across_alice_and_bob() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0002, &[LAPTOP, PHONE])?;
    let alice_root = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;

    let shared_folder = world
        .device(LAPTOP)?
        .create_folder(&alice_root, "SharedWork")?;
    let ro_folder = world
        .device(LAPTOP)?
        .create_folder(&alice_root, "ReadOnly")?;
    world.settle()?;
    let shared_note_local = world
        .device(LAPTOP)?
        .create_note(&shared_folder, "Shared Spec\nfrom alice")?;
    let ro_note_local = world
        .device(LAPTOP)?
        .create_note(&ro_folder, "Policy\nread only")?;
    world.settle()?;
    let shared_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&shared_note_local)?
        .expect("shared doc created");
    let ro_doc_id = world
        .device(LAPTOP)?
        .server_document_id(&ro_note_local)?
        .expect("ro doc created");

    // Before sharing, Bob cannot see Alice's folders or documents.
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), Vec::<String>::new());

    // 1. Alice shares `SharedWork` with Bob at `"write"` (real roster-vouching + KEK wrap).
    world
        .device(LAPTOP)?
        .share_folder(&shared_folder, &bob_uid, "write")?;
    world.settle()?;
    let share_res = world.device(LAPTOP)?.take_remote_workflow_results();
    assert!(
        share_res.iter().any(|r| r.ok && r.operation == "share"),
        "expected share workflow to succeed: {share_res:?}"
    );
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), ["SharedWork"]);
    assert_eq!(
        note_text(&mut world, BOB_LAPTOP, &shared_doc_id),
        "Shared Spec\nfrom alice"
    );

    // 2. Bob edits Alice's shared note AND creates a new note in `SharedWork`; Alice converges.
    assert_collaborative_bob_edit_and_create(
        &mut world,
        &shared_folder,
        &shared_note_local,
        &shared_doc_id,
    )?;

    // 3. Alice shares `ReadOnly` with Bob at `"read"`; Bob reads, server refuses write with 403.
    world
        .device(LAPTOP)?
        .share_folder(&ro_folder, &bob_uid, "read")?;
    world.settle()?;
    assert_eq!(
        folder_names(&mut world, BOB_LAPTOP),
        ["ReadOnly", "SharedWork"]
    );
    assert_eq!(
        note_text(&mut world, BOB_LAPTOP, &ro_doc_id),
        "Policy\nread only"
    );
    assert_readonly_write_rejected(&mut world, &ro_doc_id)?;

    // 4. Alice revokes Bob's access to `SharedWork` -> KEK rotates, Bob loses folder & access.
    world
        .device(LAPTOP)?
        .revoke_folder_access(&shared_folder, &bob_uid)?;
    world.settle()?;
    let revoke_res = world.device(LAPTOP)?.take_remote_workflow_results();
    assert!(
        revoke_res.iter().any(|r| r.ok && r.operation == "revoke"),
        "expected revoke workflow to succeed: {revoke_res:?}"
    );
    world
        .device(LAPTOP)?
        .write_text(&shared_note_local, "Shared Spec\npost-revoke secret")?;
    world.device(BOB_LAPTOP)?.lose_socket();
    world.settle()?;
    assert_eq!(folder_names(&mut world, BOB_LAPTOP), ["ReadOnly"]);
    assert_eq!(
        note_text(&mut world, PHONE, &shared_doc_id),
        "Shared Spec\npost-revoke secret"
    );

    for dev in [LAPTOP, PHONE, BOB_LAPTOP] {
        assert_eq!(world.device(dev)?.security_incident_count()?, 0);
    }
    assert_eq!(world.server()?.audit.access_event_rejections, 0);
    Ok(())
}

fn assert_collaborative_bob_edit_and_create(
    world: &mut AppWorld,
    shared_folder: &str,
    shared_note_local: &str,
    shared_doc_id: &str,
) -> Result<(), SimError> {
    world
        .device(BOB_LAPTOP)?
        .write_text(shared_doc_id, "Shared Spec\nfrom alice\nand bob")?;
    let bob_note_local = world
        .device(BOB_LAPTOP)?
        .create_note(shared_folder, "Bob Note\ncollaborative")?;
    world.settle()?;
    let bob_doc_id = world
        .device(BOB_LAPTOP)?
        .server_document_id(&bob_note_local)?
        .expect("bob doc synced");
    for dev in [LAPTOP, PHONE, BOB_LAPTOP] {
        let local = if dev == LAPTOP {
            shared_note_local
        } else {
            shared_doc_id
        };
        assert_eq!(
            note_text(world, dev, local),
            "Shared Spec\nfrom alice\nand bob"
        );
    }
    assert_eq!(
        note_text(world, PHONE, &bob_doc_id),
        "Bob Note\ncollaborative"
    );
    Ok(())
}

fn assert_readonly_write_rejected(world: &mut AppWorld, ro_doc_id: &str) -> Result<(), SimError> {
    let bob_token = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    let sample_upd = world.server()?.documents[ro_doc_id].updates[0]
        .wire_json
        .clone();
    let mut bob_http = SimHttpPort::new(
        BOB_LAPTOP.to_owned(),
        std::sync::Arc::clone(&world.server),
        SimClock::new_root(100),
    );
    assert_eq!(
        send_post_json(
            &mut bob_http,
            &format!("/documents/{ro_doc_id}/sync"),
            &bob_token,
            &json!({ "outgoingUpdates": [sample_upd] }),
        )
        .0,
        403
    );
    Ok(())
}

#[test]
fn device_removal_revokes_keys_sessions_and_rotates_personal_org() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0003, &[LAPTOP, PHONE])?;
    let root_id = world.root_folder_id()?;
    world.start_all()?;

    let phone_device_id = world.device(PHONE)?.device_id()?;
    let phone_token = world.device(PHONE)?.initial_session_token().to_owned();
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();

    let mark = world.mark_requests()?;
    world.device(LAPTOP)?.remove_device(&phone_device_id)?;
    world.settle()?;

    let rw_results = world.device(LAPTOP)?.take_remote_workflow_results();
    assert!(
        rw_results
            .iter()
            .any(|r| r.ok && r.operation == "removeDevice"),
        "expected RemoveDevice workflow to complete cleanly: {rw_results:?}"
    );
    let laptop_reqs = world.server()?.requests.since(mark, LAPTOP);
    assert!(laptop_reqs.iter().any(|r| {
        r.route == "PUT /auth/device-state"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(200))
    }));
    assert!(laptop_reqs.iter().any(|r| {
        r.route.contains("/policy-commit")
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(200))
    }));
    {
        let srv = world.server()?;
        assert!(
            srv.expired_sessions.contains(&phone_token),
            "PUT /auth/device-state removing PHONE must immediately expire PHONE's active session"
        );
        let rm = &srv.org_read_models[&org_id];
        assert!(
            rm.admin_versions.len() >= 2,
            "Admins policy must have rotated"
        );
        assert!(
            rm.member_versions.len() >= 2,
            "Members policy must have rotated"
        );
    }

    // PHONE reconnects with its now-expired token -> 401 -> /auth/verify 404 -> SignInRequired.
    let phone_mark = world.mark_requests()?;
    world.device(PHONE)?.lose_socket();
    world.settle()?;
    let phone_reqs = world.server()?.requests.since(phone_mark, PHONE);
    assert!(phone_reqs.iter().any(|r| {
        r.route == "POST /auth/ws-ticket"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(401))
    }));
    assert!(phone_reqs.iter().any(|r| {
        r.route == "POST /auth/verify"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(404))
    }));
    let queues = world
        .device(PHONE)?
        .slice(pb::SyncQueuesSliceParams::default())?
        .state;
    assert_eq!(
        queues.sync_status.expect("sync status").session_standing(),
        pb::SessionStanding::SignInRequired
    );

    let after_note = world
        .device(LAPTOP)?
        .create_note(&root_id, "After Removal\nstill healthy")?;
    world.settle()?;
    assert!(
        world
            .device(LAPTOP)?
            .server_document_id(&after_note)?
            .is_some()
    );
    assert_eq!(world.device(LAPTOP)?.security_incident_count()?, 0);
    Ok(())
}
