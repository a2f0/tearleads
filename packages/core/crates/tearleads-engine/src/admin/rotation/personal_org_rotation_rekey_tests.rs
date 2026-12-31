//! The folders that a rotation of a personal organization's group rekeys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringSet;

use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::tests::admin_roster_vouching_fixtures::{
    ALICE, EVE, MockRosterHttp, NOW_ISO, ORIGIN, RosterUser,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::hex_lower;
use crate::sync::http::SessionContext;
use crate::sync::mutations::unwrap_container_kek_path_for_mutation;
use crate::sync::projections::deletion::{GroupsNow, ProvenDeletions};
use crate::sync::tests::sync_container_stale_projection_helpers::{World, folder_in, opened_with};
use crate::sync::tests::sync_container_test_helpers::{
    RecordedRequest, SplitMixRng, make_ctx, signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

use super::http::AdminHttpClient;
use super::personal_org_rotation::RotationPorts;
use super::personal_org_rotation_acks::{
    CommittedAckContext, CommittedRotationResponse, VerifiedRotationProjection,
};
use super::personal_org_rotation_rekey::{AncestorRenewalState, plan_rekeys_for_ids};
use super::personal_org_rotation_remat::RekeyPlanState;
use super::personal_org_rotation_trust::{
    ResolvedRotationTrust, ensure_member_targets_resolved, read_device_chain,
};
use crate::sync::ids::OrganizationId;

/// The group may open the root and the folder at the bottom. The one between them
/// has no grant, so the server does not name it.
#[test]
fn a_folder_between_two_granted_ones_gets_a_new_key_too() {
    let mut world = World::new();
    let alice = &world.alice;
    let root = &world.other.writer_projection;
    let between = folder_in(&mut TestRng(61), root, "ctr-between", alice);
    let bottom = folder_in(&mut TestRng(62), &between, "ctr-bottom", alice);
    let keys = alice.caller_keys();
    let old = unwrap_container_kek_path_for_mutation(
        &PureRustBulkCrypto,
        crate::sync::mutations::ContainerProjectionWire::from_wire(&between),
        &keys,
        &StringMap::new(),
    )
    .unwrap();
    let targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    let ctx = make_ctx(alice, &keys, &targets, &groups, &signers);
    let mut state = RekeyPlanState {
        projections_by_id: BTreeMap::from([
            (
                "ctr-other".to_owned(),
                VerifiedRotationProjection::from_test_value(root.clone()),
            ),
            (
                "ctr-bottom".to_owned(),
                VerifiedRotationProjection::from_test_value(bottom),
            ),
        ]),
        ..Default::default()
    };
    let ids = ["ctr-bottom".to_owned(), "ctr-other".to_owned()];
    let rng = &mut SplitMixRng(0x4E);
    let db = &mut world.db;
    plan_rekeys_for_ids(db, &PureRustBulkCrypto, rng, &ctx, &ids, &mut state).unwrap();

    let order: Vec<&str> = state
        .mutations
        .iter()
        .map(|m| m.head.container_id.as_str())
        .collect();
    assert_eq!(order, ["ctr-other", "ctr-between", "ctr-bottom"]);
    let sent: Vec<RecordedRequest> = state
        .mutations
        .into_iter()
        .map(|m| RecordedRequest {
            url: String::new(),
            body: Some(m.request),
        })
        .collect();
    let level = between["containerKeks"].as_array().unwrap().last().unwrap();
    let old = old
        .get(level["containerKeyEpochId"].as_str().unwrap())
        .unwrap();
    let pair = derive_container_kek_wrapping_key_pair("ctr-between", old).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&pair.public_key));
    assert_eq!(opened_with(&sent, &[(&pair.secret_key, &fingerprint)]), 0);
}

const CLOCK: FixedClock = FixedClock(1_775_100_000_000);

fn signed_in(server: &mut MockRosterHttp) -> AdminHttpClient<'_, MockRosterHttp, FixedClock> {
    let mut client = AdminHttpClient::new(ORIGIN, server, &CLOCK).unwrap();
    client
        .set_session(SessionContext {
            user_id: ALICE.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: CLOCK.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

/// This device has seen other devices of Eve than the server shows, or the server shows none.
/// No key is made for her then, and the error names her.
#[test]
fn a_member_with_a_second_history_of_devices_gets_no_key() {
    let nothing = serde_json::json!({ "head": null, "links": [] });
    for (withheld, code) in [
        (None, KeyingVerificationCode::Equivocation),
        (Some(Some(nothing)), KeyingVerificationCode::Rollback),
        // The server says that it has never heard of them.
        (Some(None), KeyingVerificationCode::Rollback),
    ] {
        let eve = RosterUser::create(&mut TestRng(63), EVE);
        let mut server = MockRosterHttp::new();
        server.register_user(&eve);
        let dir = TempTestDir::new("rotation-forked-member");
        let mut db = open_chacha_db(&dir, "engine.db", 0x12);
        let pin = eve.pin(IdentityPinProvenance::Link);
        let _ = upsert_trusted_user_identity_pin(&mut db, &pin).unwrap();
        has_seen_other_devices(&mut db, EVE);
        if let Some(answer) = withheld {
            let _ = server.device_states.remove(EVE);
            server
                .device_states
                .extend(answer.map(|answer| (EVE.to_owned(), answer)));
        }
        let mut client = signed_in(&mut server);
        let mut trust = ResolvedRotationTrust::new();
        let members = [EVE.to_owned()];
        let refused = ensure_member_targets_resolved(
            &mut db,
            &mut client,
            "org-test",
            &mut trust,
            &members,
            NOW_ISO,
        );
        let Err(SyncError::Keying(KeyingRefusal { kind, message, .. })) = refused else {
            panic!("{refused:?}");
        };
        assert_eq!(kind, KeyingRefusalKind::Verification(code), "{message}");
        assert!(
            message.contains(&format!("devices served for user {EVE} are refused")),
            "{message}"
        );
        assert!(trust.member_targets.is_empty());
    }
}

/// The app gives the root keys of the user who rotates. If this device has pinned others, that
/// is a fault here, and nothing that the server said.
#[test]
fn other_root_keys_than_the_pinned_ones_are_no_refusal_of_the_server() {
    let eve = RosterUser::create(&mut TestRng(63), EVE);
    let other = RosterUser::create(&mut TestRng(64), EVE).root;
    let mut server = MockRosterHttp::new();
    server.register_user(&eve);
    let dir = TempTestDir::new("rotation-other-root");
    let mut db = open_chacha_db(&dir, "engine.db", 0x13);
    let pin = eve.pin(IdentityPinProvenance::Link);
    let _ = upsert_trusted_user_identity_pin(&mut db, &pin).unwrap();
    let mut client = signed_in(&mut server);
    let (signing, recovery) = (&other.signing_public_key, &other.recovery_public_key);
    let read = read_device_chain(&mut db, &mut client, None, EVE, signing, recovery, NOW_ISO);
    let Err(SyncError::Protocol(why)) = read else {
        panic!("the keys were taken, or the server was blamed");
    };
    assert!(why.contains("trusted_user_identity_pins"), "{why}");
}

fn sync_same_epoch_v2(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    dana: &crate::sync::tests::sync_device_chain_tests::DeviceChainFixture,
) -> (crate::sync::device_chain::SyncedUserDeviceChain, String) {
    use crate::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
    use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
    use crate::sync::tests::sync_device_chain_tests::pin_fixture_root_identity;
    use crate::sync::tests::sync_transport_tests::json_resp;
    use crate::sync::unread_people_tests::guards::same_epoch_v2_link;
    use crate::test_support::FixedClock;

    pin_fixture_root_identity(db, dana);
    let (l2, h2) = same_epoch_v2_link(dana);
    let body = serde_json::json!({
        "head": { "userId": dana.user_id, "version": 2, "stateHash": h2 },
        "links": [dana.link1, l2],
    });
    let mut http =
        DynamicMockHttp::new(move |_: &tearleads_client::ports::HttpRequest| json_resp(200, &body));
    let clock = FixedClock(1_780_358_400_000);
    let synced = sync_user_device_chain(
        db,
        &mut authed_mock_client(&mut http, &clock),
        SyncUserDeviceChainParams {
            user_id: dana.user_id,
            root_signing_public_key: &dana.root_sign_pk,
            root_recovery_public_key: &dana.root_rec_pk,
            starting_chain: None,
            now_iso: "2026-06-02T00:00:00.000Z",
        },
    )
    .unwrap();
    (synced, h2)
}

/// A personal-org rotation rekeys folders shared with another member whose device chain
/// advanced within the same `userKeyEpoch` (e.g. enrolling a second device).
#[test]
fn a_rotation_rekeys_a_folder_whose_member_advanced_within_the_same_key_epoch() {
    use crate::admin::personal_org_rotation_trust::ResolvedRotationTrust;
    use crate::sync::SyncError;
    use crate::sync::crypto::derive_user_encryption_key_pair;
    use crate::sync::mutations::{
        ContainerMutationContext, ContainerShareRecipient, UserEncryptionTarget,
    };
    use crate::sync::tests::sync_container_query_helpers::share_container_to;
    use crate::sync::tests::sync_device_chain_tests::build_device_chain_fixture;

    let mut world = World::new();
    let alice = &world.alice;
    let dana = build_device_chain_fixture();
    let (synced, h2) = sync_same_epoch_v2(&mut world.db, &dana);

    let mut trust = ResolvedRotationTrust::new();
    trust
        .register_verified_user_chain(dana.user_id, &dana.root_sign_pk, &synced)
        .unwrap();
    let _ = trust
        .user_targets
        .insert(alice.target.user_id.clone(), alice.target.clone());

    let v1_pub = derive_user_encryption_key_pair(&dana.ep1_secret)
        .unwrap()
        .public_key;
    let v1_target = UserEncryptionTarget {
        user_id: dana.user_id.to_owned(),
        user_device_state_hash: dana.hash1.clone(),
        user_key_epoch: 1,
        key_fingerprint: hex_lower(&sha256_bytes(&v1_pub)),
        public_key: v1_pub,
    };
    let recipient = ContainerShareRecipient::User {
        target: &v1_target,
        access_level: "write",
    };
    let (shared, _) = share_container_to(
        &mut SplitMixRng(71),
        &world.other.writer_projection,
        alice,
        &recipient,
        "2026-06-02T00:00:00.000Z",
    );
    let keys = alice.caller_keys();
    let groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    let ids = ["ctr-other".to_owned()];

    let ctx_without = ContainerMutationContext {
        author: &alice.author,
        caller_keys: &keys,
        user_targets: &trust.user_targets,
        user_chain_histories: None,
        group_policies: &groups,
        unread_groups: None,
        signer_public_keys: &signers,
        signed_access_sink: None,
        now_iso: "2026-06-02T00:00:00.000Z",
    };
    let make_state = |proj| RekeyPlanState {
        projections_by_id: BTreeMap::from([(
            "ctr-other".to_owned(),
            VerifiedRotationProjection::from_test_value(proj),
        )]),
        ..Default::default()
    };
    let mut state_without = make_state(shared.clone());
    let err = plan_rekeys_for_ids(
        &mut world.db,
        &PureRustBulkCrypto,
        &mut SplitMixRng(72),
        &ctx_without,
        &ids,
        &mut state_without,
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::PeopleUnread(_)), "{err:?}");

    let ctx = ContainerMutationContext {
        user_chain_histories: Some(&trust.user_chain_histories),
        ..ctx_without
    };
    let mut state = make_state(shared);
    plan_rekeys_for_ids(
        &mut world.db,
        &PureRustBulkCrypto,
        &mut SplitMixRng(73),
        &ctx,
        &ids,
        &mut state,
    )
    .unwrap();
    assert_eq!(state.mutations.len(), 1);
    assert!(state.mutations[0].request.to_string().contains(&h2));
}

/// A rotation renews an accessible returned ancestor behind another group's newer key
/// before planning a rekey for a granted folder below it, so the child wraps under the
/// ancestor's renewed KEK rather than its outdated one.
#[test]
fn a_returned_ancestor_gets_a_new_key_before_a_granted_folder_below_it() {
    use crate::admin::http::AdminHttpClient;
    use crate::admin::personal_org_rotation_rekey::renew_returned_ancestors;
    use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
    use crate::sync::projections_wire::HeldProjectionCitations;
    use crate::sync::step_left_out_folder_fixtures::{FOLDER, LeftOut, key_epoch_id};
    use crate::sync::tests::sync_container_test_helpers::authed_mock_client;
    use crate::test_support::FixedClock;

    let mut left_out = LeftOut::new();
    let alice = &left_out.team.alice;
    let below = folder_in(&mut SplitMixRng(3), &left_out.old, "ctr-below", alice);
    let old_parent_epoch = key_epoch_id(&left_out.old).to_owned();
    left_out.folders.borrow_mut().push(below.clone());

    let ids = ["ctr-below".to_owned()];
    let may_be_deleted = StringSet::from(["ctr-below".to_owned()]);
    let mut served = BTreeMap::from([(
        "ctr-below".to_owned(),
        VerifiedRotationProjection::from_test_value(below),
    )]);
    let mut known_keks = StringMap::new();
    let mut evicted = StringSet::new();
    let clock = FixedClock(1_780_358_400_000);

    left_out
        .run(|team, http| {
            let ctx = team.lane.mutation_context(SIGNED_AT);
            let before_policies = ctx.group_policies.clone();
            let mut admin_client =
                AdminHttpClient::from_sync_client(authed_mock_client(http, &clock));
            let mut rng = SplitMixRng(0xB10C);
            let mut held = HeldProjectionCitations::default();
            let mut ports = RotationPorts {
                storage: &mut team.here.storage,
                client: &mut admin_client,
                crypto: &PureRustBulkCrypto,
                rng: &mut rng,
                held: &mut held,
            };
            let mut proven = ProvenDeletions::default();
            renew_returned_ancestors(
                &mut ports,
                &ctx,
                &ids,
                &may_be_deleted,
                GroupsNow {
                    policies: &before_policies,
                    members_id: "members",
                },
                &mut AncestorRenewalState {
                    proven: &mut proven,
                    served: &mut served,
                    known_keks: &mut known_keks,
                    evicted: &mut evicted,
                },
            )
        })
        .unwrap();

    let writes = left_out.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].0, "rekey");
    assert_eq!(writes[0].1["event"]["objectId"], FOLDER);
    assert_eq!(left_out.team.opened_by_bob(&left_out.requests), 0);
    assert!(evicted.contains(FOLDER));
    assert!(evicted.contains("ctr-below"));

    let refreshed_below = served.get("ctr-below").unwrap().as_value();
    let new_parent_epoch = refreshed_below["containerKeks"][0]["containerKeyEpochId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(new_parent_epoch, old_parent_epoch);

    let ctx = left_out.team.lane.mutation_context(SIGNED_AT);
    let mut plan_state = RekeyPlanState {
        projections_by_id: served,
        temp_keks: known_keks,
        ..Default::default()
    };
    plan_rekeys_for_ids(
        &mut left_out.team.here.storage,
        &PureRustBulkCrypto,
        &mut SplitMixRng(0xB10D),
        &ctx,
        &ids,
        &mut plan_state,
    )
    .unwrap();
    assert_eq!(plan_state.mutations.len(), 1);
    assert_eq!(
        plan_state.mutations[0].request["keyEpoch"]["parentContainerKeyEpochId"],
        new_parent_epoch
    );
}

#[test]
fn persist_committed_acks_isolates_401_429_500_recite_failures() {
    use super::personal_org_rotation::PersonalOrgRotationEffects;
    use super::personal_org_rotation_acks::persist_committed_acks;
    use crate::sync::recite_test_fixtures::{leaf_bundle, seed_pinned_projection};
    use crate::sync::tests::sync_container_test_helpers::{
        DynamicMockHttp, ack_from_mutation_request, authed_mock_client, status_resp,
    };
    use serde_json::json;
    use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;

    for (status, code) in [
        (401, "unauthorized"),
        (429, "rate_limited"),
        (500, "internal"),
    ] {
        let mut world = World::up_to_date();
        let root = world.other.writer_projection.clone();
        let below = folder_in(&mut TestRng(91), &root, "ctr-below", &world.alice);
        seed_pinned_projection(&mut world.db, "org-1", &below);
        let keys = world.alice.caller_keys();
        let targets = StringMap::from([("alice".to_owned(), world.alice.target.clone())]);
        let groups = StringMap::new();
        let signers = signer_keys_for(&[&world.alice]);
        let ctx = make_ctx(&world.alice, &keys, &targets, &groups, &signers);
        let mut plan_state = RekeyPlanState {
            projections_by_id: BTreeMap::from([(
                "ctr-other".to_owned(),
                VerifiedRotationProjection::from_test_value(root.clone()),
            )]),
            ..Default::default()
        };
        let ids = ["ctr-other".to_owned()];
        plan_rekeys_for_ids(
            &mut world.db,
            &PureRustBulkCrypto,
            &mut SplitMixRng(0x55),
            &ctx,
            &ids,
            &mut plan_state,
        )
        .unwrap();
        let prev_state = &leaf_bundle(&root)["state"];
        let ack = ack_from_mutation_request(
            &plan_state.mutations[0].request,
            Some(prev_state),
            None,
            None,
            None,
        );
        let response = CommittedRotationResponse::from_test_value(
            json!({ "groupPolicy": { "containerMutations": [ack] } }),
        );
        let mut http = DynamicMockHttp::new(|req| {
            assert!(
                req.url.ends_with("/containers/ctr-below/recite"),
                "{}",
                req.url
            );
            status_resp(status, &json!({ "error": "refused", "code": code }))
        });
        let mut admin_client =
            AdminHttpClient::from_sync_client(authed_mock_client(&mut http, &CLOCK));
        let mut effects = PersonalOrgRotationEffects::default();
        let committed_heads = plan_state.heads();
        persist_committed_acks(
            &mut world.db,
            &mut admin_client,
            &mut SplitMixRng(0x56),
            &ctx,
            &CommittedAckContext {
                organization_id: OrganizationId::new("org-1"),
                heads: &committed_heads,
                response: &response,
                now_iso: NOW_ISO,
            },
            &mut effects,
        )
        .unwrap();
        assert_eq!(
            http.requests.len(),
            1,
            "expected recite attempt on {status}"
        );
        assert!(effects.evicted_container_ids.contains("ctr-other"));
        let root_cp =
            get_access_manifest_checkpoint(&mut world.db, "container", "org-1", "ctr-other")
                .unwrap()
                .unwrap();
        let below_cp =
            get_access_manifest_checkpoint(&mut world.db, "container", "org-1", "ctr-below")
                .unwrap()
                .unwrap();
        assert_eq!(
            root_cp.epoch, 2,
            "rotation ack must persist despite {status} recite"
        );
        assert_eq!(
            below_cp.epoch, 1,
            "failed recite must leave below pin unchanged"
        );
    }
}
