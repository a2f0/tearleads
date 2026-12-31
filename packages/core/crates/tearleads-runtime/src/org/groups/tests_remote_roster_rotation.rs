#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::admin::personal_org_rotation::PersonalOrgRotationEffects;
use tearleads_engine::admin::shared_org_rotation::{KeyLookState, SharedOrgRotationOutcome};
use tearleads_engine::admin::shared_org_rotation_refusals::{KeyHolder, KeyRefusal};
use tearleads_engine::sync::SyncError;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow_proto, enroll_root,
};
use crate::host_bridge::HostStoragePort;
use crate::org::commands_remote_org_admission::encode_shared_rotation;
use crate::sync::tests_live_sync::{USER_ID, setup_authed_engine};
use crate::test_host::{
    enrolled_device_actor, last_remote_workflow_result, open_identity_proto,
    org_flush_rotation_req, parse_workflow_data_json, remote_org_proto, remote_org_res_proto,
    root_device_actor,
};

const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const DAVE: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

#[test]
fn flush_personal_org_rotation_validates_params_and_noop_at_epoch_one() {
    let (host, mut state) = setup_sync(true);
    let (sign_pub, sign_sec) = ml_dsa87_keygen(&[21_u8; 32]).unwrap();
    let (rec_pub, rec_sec) = ml_kem1024_keygen(&[22_u8; 64]).unwrap();

    let mut bad_req = org_flush_rotation_req(ORG_ID, "user-1", (&sign_pub, &rec_pub), None);
    bad_req.current_key_epoch = Some(0);
    let bad = remote_org_res_proto(&host, &mut state, &bad_req).unwrap_err();
    assert_eq!(bad.code, ErrorCode::InvalidArgument as i32);
    assert!(bad.message.contains("currentKeyEpoch"), "{}", bad.message);

    let fp = open_identity_proto(&host, &mut state, &sign_pub, &sign_sec, &rec_pub, &rec_sec)
        .signing_fingerprint;
    let mut noop_req = org_flush_rotation_req(
        ORG_ID,
        "user-1",
        (&sign_pub, &rec_pub),
        Some(root_device_actor(&fp)),
    );
    noop_req.current_key_epoch = Some(1);
    let noop = remote_org_proto(&host, &mut state, &noop_req);
    let wf = last_remote_workflow_result(&noop);
    assert!(wf.ok);
    let data = parse_workflow_data_json(wf);
    assert_eq!(data["status"], "none");
    assert_eq!(data["rotatedAdmins"], false);
    assert_eq!(data["rotatedMembers"], false);
}

/// Nobody waits for the answer of a rotation. So whoever shows the incidents has
/// to hear of the one that it recorded.
#[test]
fn a_rotation_that_is_refused_announces_its_incident() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = enroll_root(&mut server, &keys);
    // The server shows another history of this user's devices from now on.
    let mut fork = MockAuthServer::new(TEST_USER_ID);
    fork.installs = 1;
    let _ = enroll_root(&mut fork, &keys);
    server.links = fork.links;
    server.head = fork.head;
    let (v, e) = keys.pub_bytes();
    let mut req = org_flush_rotation_req(ORG_ID, TEST_USER_ID, (&v, &e), None);
    req.current_key_epoch = Some(2);
    let started = remote_org_proto(&host, &mut state, &req);
    let done = drive_workflow_proto(&host, &mut state, &mut server, started);
    assert!(!last_remote_workflow_result(&done).ok, "{done:?}");
    let incidents = list_security_incidents(&mut HostStoragePort::new(&host), 20).unwrap();
    assert_eq!(incidents.len(), 1, "{done:?}");
    // It is about the user whose devices were read, and is recorded once.
    assert_eq!(incidents[0].operation, "container.recipient.verify");
    assert_eq!(incidents[0].object_id.as_deref(), Some(TEST_USER_ID));
    assert_eq!(incidents[0].occurrence_count, 1);
    assert!(
        done.effects.iter().any(|effect| matches!(
            &effect.effect,
            Some(pb::host_effect::Effect::InvalidateSlices(s))
                if s.slice_keys.iter().any(|k| k == "system-monitor")
        )),
        "{done:?}"
    );
}

/// An install that never read the organization's directory cannot know that its
/// user is an administrator. Asking must cost no request then, and must not need
/// the keys of a device that is not enrolled.
#[test]
fn a_shared_rotation_that_is_not_due_sends_nothing() {
    let (host, mut state, _) = setup_authed_engine(true);
    let (sign_pub, _) = ml_dsa87_keygen(&[21_u8; 32]).unwrap();
    let (rec_pub, _) = ml_kem1024_keygen(&[22_u8; 64]).unwrap();
    let mut req = org_flush_rotation_req(
        ORG_ID,
        USER_ID,
        (&sign_pub, &rec_pub),
        Some(enrolled_device_actor()),
    );
    req.include_all_members = true;
    let asked = remote_org_proto(&host, &mut state, &req);
    let result = last_remote_workflow_result(&asked);
    assert!(result.ok, "{result:?}");
    assert_eq!(parse_workflow_data_json(result)["status"], "idle");
    assert_eq!(asked.pending_http_request_id, None);
}

#[test]
fn the_answer_to_a_shared_rotation_says_whether_to_run_it_again() {
    const ROTATED: &[&str] = &["org-manager", "explorer", "system-monitor"];
    const REFUSED: &[&str] = &["system-monitor"];
    let answer_for = |rotated: &[&str], renewed: &[&str], state, refused_now| {
        let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
        encode_shared_rotation(&SharedOrgRotationOutcome {
            rotated_group_ids: owned(rotated),
            renewed_folder_ids: owned(renewed),
            state,
            refused_now,
            effects: PersonalOrgRotationEffects::default(),
        })
    };
    let answer =
        |rotated: &[&str], state, refused_now| answer_for(rotated, &[], state, refused_now);
    let refused = || {
        KeyLookState::Refused(vec![KeyRefusal {
            holder: KeyHolder::Group("team".to_owned()),
            user_id: Some(DAVE.to_owned()),
            error: SyncError::protocol("nobody vouches").into(),
        }])
    };
    let members = &["members"][..];
    for (rotated, state, refused_now, status, announced) in [
        (&[][..], KeyLookState::Finished, false, "none", &[][..]),
        (members, KeyLookState::Finished, false, "rotated", ROTATED),
        (
            &[][..],
            KeyLookState::Unfinished,
            false,
            "continue",
            &[][..],
        ),
        (&[][..], KeyLookState::Unfinished, true, "continue", REFUSED),
        (
            members,
            KeyLookState::Unfinished,
            false,
            "continue",
            ROTATED,
        ),
        (&[][..], refused(), true, "refused", REFUSED),
        (members, refused(), true, "refused", ROTATED),
    ] {
        let (data, slices) = answer(rotated, state, refused_now);
        assert_eq!(data["status"], status);
        assert_eq!(data["rotatedGroupIds"], json!(rotated));
        // Whoever shows a group or an incident hears of it, also between two runs.
        assert_eq!(slices, announced, "{status}");
    }
    let (data, _) = answer(&[], refused(), true);
    let refusal = &data["refusals"][0];
    assert_eq!(refusal["groupId"], "team");
    assert_eq!(refusal["userId"], DAVE);
    assert!(
        refusal["reason"]
            .as_str()
            .unwrap()
            .contains("nobody vouches")
    );

    // A folder that got a new key by itself has changed for whoever shows it.
    let (data, slices) = answer_for(&[], &["folder"], KeyLookState::Finished, false);
    assert_eq!(data["status"], "rotated");
    assert_eq!(data["rotatedGroupIds"], json!([]));
    assert_eq!(slices, ROTATED);
}

/// The groups may look different, and the user may have been told something.
#[test]
fn a_settled_change_is_announced_although_nothing_was_rotated() {
    let (data, slices) = encode_shared_rotation(&SharedOrgRotationOutcome {
        rotated_group_ids: Vec::new(),
        renewed_folder_ids: Vec::new(),
        state: KeyLookState::Finished,
        refused_now: false,
        effects: PersonalOrgRotationEffects {
            settled_change: true,
            ..PersonalOrgRotationEffects::default()
        },
    });
    assert_eq!(data["status"], "none");
    assert_eq!(slices, ["org-manager", "explorer"]);
}

/// Whoever tells the user about groups must not take a folder for one.
#[test]
fn the_refusal_of_a_folder_names_no_group() {
    let refusal = KeyRefusal {
        holder: KeyHolder::Folder("folder".to_owned()),
        user_id: None,
        error: SyncError::protocol("not allowed").into(),
    };
    let (data, _) = encode_shared_rotation(&SharedOrgRotationOutcome {
        rotated_group_ids: Vec::new(),
        renewed_folder_ids: Vec::new(),
        state: KeyLookState::Refused(vec![refusal]),
        refused_now: true,
        effects: PersonalOrgRotationEffects::default(),
    });
    let refusal = &data["refusals"][0];
    assert_eq!(refusal["containerId"], "folder");
    assert_eq!(refusal["groupId"], json!(null));
}

#[test]
fn apply_rotation_effects_records_signed_access_and_wakes_refused_move() {
    use tearleads_engine::sync::executor::SignedAccessSideEffects;

    let (host, mut state, actor) = setup_authed_engine(false);
    let _ = actor.install_creds(
        &host,
        &mut state,
        crate::sync::tests_live_sync::RUNTIME_SEED,
    );
    let effects = PersonalOrgRotationEffects {
        signed_access: SignedAccessSideEffects {
            access_changed: true,
            woken_folder_moves: true,
        },
        ..PersonalOrgRotationEffects::default()
    };
    let rt = state.sync.as_mut().unwrap();
    {
        let mut storage = HostStoragePort::new(&host);
        crate::org::commands_remote_org_admission::apply_rotation_effects(
            &mut storage,
            rt.executor.as_mut(),
            ORG_ID,
            &tearleads_core::canonical::StringMap::new(),
            &effects,
            "2026-04-08T00:00:00.000Z",
        );
    }
    let mut host_effects = Vec::new();
    rt.settle_refuted_role_followups(&host, 1_780_000_000_000, &mut host_effects);
    let has_slice = |key: &str| {
        host_effects.iter().any(|effect| match effect {
            tearleads_client::execution::HostEffect::InvalidateSlices { slice_keys } => {
                slice_keys.iter().any(|k| k == key)
            }
            _ => false,
        })
    };
    assert!(has_slice("containers"), "missing containers invalidation");
    assert!(has_slice("sync-queues"), "missing sync-queues invalidation");
    assert!(
        rt.executor
            .as_mut()
            .unwrap()
            .take_signed_access_side_effects()
            .is_empty()
    );
}
