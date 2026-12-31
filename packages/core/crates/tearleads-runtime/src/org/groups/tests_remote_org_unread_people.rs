//! Unread-people aggregation, lane-fallback, and carried-descendant signer tests.

use std::collections::BTreeMap;

use tearleads_client::ports::HttpResponse;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::{VerifiedWriterProjection, check_unread_people_of_folders};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;

use crate::host_bridge::{FixedClock, HostRng};
use crate::org::groups::commands_remote_org_remat_plan::{
    PlannedGroupBatch, RematBatchState, RematClientPorts, RematMutationInputs,
    append_carried_descendants,
};
use crate::sync::sync_effects::StepHttpPort;

use super::*;

#[path = "tests_remote_org_person_revoke.rs"]
mod person_revoke;
#[path = "tests_remote_org_shared_again.rs"]
mod shared_again;
#[path = "tests_remote_org_group_unanswered.rs"]
mod unanswered;

/// The page leaves out whoever only a folder below is shared with.
#[test]
fn people_whom_the_page_left_out_come_from_the_lane() {
    let mut shared = Shared::new();
    let projection = shared.shared_with_bob();
    let change = json!({
        "subjectId": BOB_ID,
        "userTargets": [],
    });
    let asked = shared.groups.ask_container("revoke", &projection, &change);
    assert!(first_http(&asked).2.ends_with("/revoke"));
}

/// The engine makes the folder's new key and keeps it to itself. A token would claim
/// it from the answer, and is not needed without one.
#[test]
fn a_revoke_does_not_hand_the_page_the_new_folder_key() {
    for token in [json!({ "claimToken": "0123456789abcdef" }), json!({})] {
        let mut shared = Shared::new();
        let projection = shared.shared_with_bob();
        let mut change = json!({ "subjectId": BOB_ID });
        for (field, value) in token.as_object().unwrap() {
            change[field] = value.clone();
        }
        let asked = shared.groups.ask_container("revoke", &projection, &change);
        let (id, _, _, body) = first_http(&asked);
        let ack = build_share_ack(&body, &projection["path"][0]["state"]);
        let Groups { host, state, .. } = &mut shared.groups;
        let revoked = deliver_json(host, state, id, 200, &ack);
        let result = &revoked["lastWorkflowResult"];
        assert_eq!(result["ok"], true, "{revoked}");
        assert_eq!(result["data"]["primaryAck"]["containerId"], CONTAINER_ID);
        assert!(result["sensitiveResultAvailable"].is_null(), "{result}");
        assert!(!result.to_string().contains("KekBase64"), "{result}");
    }
}

fn signers_for(actor: &LiveActor) -> tearleads_engine::sync::WriterKeyMap {
    let mut signers = tearleads_engine::sync::WriterKeyMap::new();
    let fp = hex_lower(&sha256_bytes(&actor.author.signer_public_key));
    let _ = signers.insert(
        tearleads_engine::sync::document_sync_wire::WriterKeyIdentity::new(
            USER_ID,
            &actor.author.signer_device_id,
            &fp,
        ),
        actor.author.signer_public_key.clone(),
    );
    let _ = signers.insert(
        tearleads_engine::sync::document_sync_wire::WriterKeyIdentity::new(USER_ID, "root", &fp),
        actor.author.signer_public_key.clone(),
    );
    signers
}

fn accept_test_proj(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    raw: Value,
    actor: &LiveActor,
    signers: &tearleads_engine::sync::WriterKeyMap,
    policies: &StringMap<GroupPrincipalPolicyRef>,
) -> VerifiedWriterProjection {
    VerifiedWriterProjection::accept_with_side_effects(
        storage,
        raw,
        &actor.author,
        signers,
        policies,
        NOW_ISO,
    )
    .unwrap()
    .0
}

/// More than `MAX_ROUNDS_OF_UNREAD` (4) omitted direct-share recipients across separate
/// folders are aggregated in a single `PeopleUnread` batch.
#[test]
fn five_omitted_people_across_subfolders_are_collected_at_once() {
    let groups = Groups::new();
    let actor = live_actor(&groups.fx.alice, ORG_ID);
    let signers = signers_for(&actor);
    let policies = StringMap::new();
    let ids = ["u-o1", "u-o2", "u-o3", "u-o4", "u-o5"];
    let mut storage = HostStoragePort::new(&groups.host);
    let folders: Vec<VerifiedWriterProjection> = ids
        .iter()
        .enumerate()
        .map(|(i, uid)| {
            let target = LiveActor::new(0x40 + u8::try_from(i).unwrap(), ORG_ID, uid, "d").target;
            let recipient = ContainerShareRecipient::User {
                target: &target,
                access_level: "read",
            };
            let sub = container(
                &groups.host,
                &format!("ctr-sub-{i}"),
                Some((CONTAINER_ID, &groups.container)),
                None,
                &actor,
            );
            let base = create(&[&groups.container, &sub])["metadataProjection"].clone();
            let raw = groups.share(&base, &recipient, &policies, &actor);
            accept_test_proj(&mut storage, raw, &actor, &signers, &policies)
        })
        .collect();
    let checkpoints = RecipientCheckpoints::load(&mut storage).unwrap();
    let targets = StringMap::from([(USER_ID.to_owned(), actor.target)]);
    let err =
        check_unread_people_of_folders(&folders, USER_ID, &targets, &checkpoints).unwrap_err();
    let SyncError::PeopleUnread(people) = err else {
        panic!("expected PeopleUnread, got {err:?}");
    };
    assert_eq!(people.len(), 5, "{people:?}");
    for uid in ids {
        assert!(people.contains_key(uid), "missing {uid} in {people:?}");
    }
}

fn unwrap_keys_of(actor: &LiveActor) -> CallerUnwrapKeys {
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::from([(
            actor.target.key_fingerprint.clone(),
            actor.kem_sk.clone(),
        )]),
        group_secret_keys_by_epoch_id: StringMap::new(),
    }
}

fn run_append_carried(
    groups: &Groups,
    alice: &LiveActor,
    parent: &Value,
    cid: &str,
    served_proj: &Value,
) -> SyncError {
    let mut storage = HostStoragePort::new(&groups.host);
    let mut rng = HostRng::new(&groups.host);
    let mut held = HeldProjectionCitations::default();
    let mut signers = signers_for(alice);
    let mut warmed = Vec::new();
    let body = serde_json::to_vec(&served(served_proj)).unwrap();
    let mut step_http = StepHttpPort::replay(Ok(HttpResponse {
        status: 200,
        headers: Vec::new(),
        body,
    }));
    let clock = FixedClock(1_780_358_400_000);
    let mut client = AdminHttpClient::new(API, &mut step_http, &clock).unwrap();
    client
        .as_sync_client_mut()
        .set_session(tearleads_engine::sync::http::SessionContext {
            user_id: USER_ID.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 100_000,
            login_ws_ticket: None,
        })
        .unwrap();
    let targets = StringMap::from([(USER_ID.to_owned(), alice.target.clone())]);
    let alice_keys = unwrap_keys_of(alice);
    let policies = StringMap::new();
    let signed_access_sink = std::cell::RefCell::new(
        tearleads_engine::sync::executor::SignedAccessSideEffects::default(),
    );
    let inputs = RematMutationInputs {
        author: &alice.author,
        user_targets: &targets,
        user_chain_histories: None,
        caller_keys: &alice_keys,
        group_policies: &policies,
        signed_access_sink: &signed_access_sink,
        now_iso: NOW_ISO,
    };
    let verified_parent =
        accept_test_proj(&mut storage, parent.clone(), alice, &signers, &policies);
    let mut ports = RematClientPorts {
        storage: &mut storage,
        client: &mut client,
        rng: &mut rng,
        held: &mut held,
        signers: &mut signers,
        warmed_chains: &mut warmed,
    };
    let mut state = RematBatchState {
        projections_by_id: BTreeMap::new(),
        authored_paths: vec![verified_parent],
        rotated_container_ids: StringSet::new(),
        temp_keks: StringMap::new(),
    };
    let mut batch = PlannedGroupBatch::default();
    append_carried_descendants(
        &mut ports,
        &inputs,
        &mut state,
        &[cid.to_owned()],
        &mut batch,
    )
    .unwrap_err()
}

/// `append_carried_descendants` rejects a server-injected non-descendant signed by an unread
/// collaborator before warming signers, and surfaces `SignersUnread` for a placed descendant.
#[test]
fn append_carried_descendants_checks_placement_before_signers_unread() {
    let groups = Groups::new();
    let alice = live_actor(&groups.fx.alice, ORG_ID);
    let carol = LiveActor::new(0x61, ORG_ID, "u-carol-unread", "dev-c");
    let dave = LiveActor::new(0x62, ORG_ID, "u-dave-peer", "dev-d");
    let checkpoints = RecipientCheckpoints::load(&mut HostStoragePort::new(&groups.host)).unwrap();
    let parent = create(&[&groups.container])["metadataProjection"].clone();
    let child_fx = container(
        &groups.host,
        "ctr-carol-child",
        Some((CONTAINER_ID, &groups.container)),
        None,
        &alice,
    );
    let child_base = create(&[&groups.container, &child_fx])["metadataProjection"].clone();
    let to_carol = build_container_share_plan(
        &PureRustBulkCrypto,
        &mut HostRng::new(&groups.host),
        &child_base,
        &ContainerShareRecipient::User {
            target: &carol.target,
            access_level: "admin",
        },
        &alice.author,
        &unwrap_keys_of(&alice),
        &StringMap::new(),
        &checkpoints,
        &StringMap::new(),
        NOW_ISO,
    )
    .unwrap();
    let child_with_carol = speculative_share_projection(&child_base, &to_carol.head).unwrap();
    let by_carol = build_container_share_plan(
        &PureRustBulkCrypto,
        &mut HostRng::new(&groups.host),
        &child_with_carol,
        &ContainerShareRecipient::User {
            target: &dave.target,
            access_level: "read",
        },
        &carol.author,
        &unwrap_keys_of(&carol),
        &StringMap::new(),
        &checkpoints,
        &StringMap::new(),
        NOW_ISO,
    )
    .unwrap();
    let carol_child = speculative_share_projection(&child_with_carol, &by_carol.head).unwrap();

    // Unrelated folder (not sitting below `parent`) signed by unread Carol.
    let mut unrelated = carol_child.clone();
    let _ = unrelated["path"].as_array_mut().unwrap().remove(0);
    let _ = unrelated["containerKeks"].as_array_mut().unwrap().remove(0);

    let err_unrelated = run_append_carried(&groups, &alice, &parent, "ctr-carol-child", &unrelated);
    assert!(
        matches!(&err_unrelated, SyncError::Protocol(msg) if msg.contains("does not sit below")),
        "expected placement refusal, got {err_unrelated:?}"
    );
    let mut wrong_id = carol_child.clone();
    wrong_id["containerId"] = json!("ctr-other-id");
    let err_wrong_id = run_append_carried(&groups, &alice, &parent, "ctr-other-id", &wrong_id);
    assert!(
        matches!(&err_wrong_id, SyncError::Protocol(msg) if msg.contains("disagreed with requested")),
        "expected leaf containerId refusal, got {err_wrong_id:?}"
    );
    let mut wrong_org = carol_child.clone();
    wrong_org["path"][1]["manifest"]["organizationId"] = json!("org-foreign");
    wrong_org["path"][1]["state"]["organizationId"] = json!("org-foreign");
    wrong_org["path"][1]["manifestHash"] = json!("e".repeat(64));
    let err_wrong_org = run_append_carried(&groups, &alice, &parent, "ctr-carol-child", &wrong_org);
    assert!(
        matches!(&err_wrong_org, SyncError::Protocol(msg) if msg.contains("belongs to organization")),
        "expected foreign organizationId refusal, got {err_wrong_org:?}"
    );
    let err_placed = run_append_carried(&groups, &alice, &parent, "ctr-carol-child", &carol_child);
    assert!(
        matches!(&err_placed, SyncError::SignersUnread(ids) if ids == &["ctr-carol-child"]),
        "expected SignersUnread, got {err_placed:?}"
    );
}
