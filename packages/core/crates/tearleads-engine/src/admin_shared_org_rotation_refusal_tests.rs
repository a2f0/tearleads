//! A group that keeps its key must not keep the others from getting a new one.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, list_user_device_chain_heads};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_client::repos::principal_policy::{
    get_current_principal_policy_bundle, save_current_principal_policy_bundle,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;

use crate::admin::shared_org_rotation::{KeyLookState, ROTATION_OPERATION};
use crate::admin::shared_org_rotation_refusals::encode_key_refusals;
use crate::admin_roster_vouching_fixtures::{NOW_ISO, ORG_ID, RosterUser};
use crate::admin_shared_org_rotation_carol_fixtures::{
    CarolWithTwoDevices, after_a_removal, after_a_removal_with_dave,
};
use crate::admin_shared_org_rotation_direct_fixtures::{FOLDER, OTHER_FOLDER};
use crate::admin_shared_org_rotation_fixtures::{
    ADMIN_GRP, ALICE, CAROL, CommitFate, DAVE, Failure, MEMBER_GRP, Member, ORIGIN, SharedOrg,
};
use crate::admin_shared_org_rotation_folder_fixtures::actor;
use crate::test_support::TestRng;

/// Alice, Bob, Carol and Dave, after Alice's key changed, which makes both
/// groups outdated. Bob rotates.
fn org(rng: &mut TestRng) -> SharedOrg {
    let carol = RosterUser::create(rng, CAROL);
    let dave = RosterUser::create(rng, DAVE);
    let mut org = SharedOrg::create(
        rng,
        &[
            Member {
                user: &carol,
                pin: Some(IdentityPinProvenance::Link),
            },
            Member {
                user: &dave,
                pin: None,
            },
        ],
    );
    org.renew_founders_key(rng);
    org
}

#[test]
fn a_refused_group_does_not_stop_the_next_one() {
    let mut rng = TestRng(121);
    let mut org = org(&mut rng);
    org.http.fates = vec![CommitFate::IsForbidden];

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, ALICE), 2);
    assert_eq!(org.http.wrapped_epoch(ADMIN_GRP, ALICE), 1);
    let encoded = encode_key_refusals(&refusals);
    assert_eq!(encoded.len(), 1, "{encoded:?}");
    assert_eq!(encoded[0]["groupId"], ADMIN_GRP);
    assert_eq!(encoded[0]["userId"], json!(null));
    assert!(encoded[0]["reason"].as_str().unwrap().contains("403"));

    // The next look tries it again.
    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP]);
    assert_eq!(org.http.wrapped_epoch(ADMIN_GRP, ALICE), 2);
}

/// The server shows somebody else's keys as Dave's, who is only in `Members`.
#[test]
fn a_refused_member_stops_only_their_own_groups() {
    let mut rng = TestRng(122);
    let mut org = org(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [ADMIN_GRP]);
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].group_id(), Some(MEMBER_GRP));
    assert_eq!(refusals[0].user_id.as_deref(), Some(DAVE));
}

/// Carol's new key must not be used, because nobody vouches for her or because it cannot be
/// read. Her folder keeps its key like her group does, and Bob is told about both, also if the
/// folder is only read because Alice has replaced a key too.
#[test]
fn a_folder_of_a_refused_member_is_not_passed_over() {
    for (is_unread, alice_reads_it) in [(false, false), (true, false), (true, true)] {
        let case = format!("unread {is_unread}, with Alice {alice_reads_it}");
        let mut rng = TestRng(171);
        let mut carol = CarolWithTwoDevices::create(&mut rng);
        let pin = Some(if is_unread {
            IdentityPinProvenance::Link
        } else {
            IdentityPinProvenance::Observed
        });
        let member = Member {
            user: &carol.carol,
            pin,
        };
        let mut org = SharedOrg::create(&mut rng, &[member]);
        org.renew_founders_key(&mut rng);
        assert_eq!(org.rotate_all(&mut rng).len(), 2, "{case}");

        let bob = actor(&org.bob);
        org.add_direct_folder_of(&mut rng, &bob, FOLDER, &[&carol.carol]);
        if alice_reads_it {
            org.list_folder(FOLDER, 0, &[ALICE]);
        }
        let devices = carol.remove_phone(&mut rng);
        org.http.show_devices(CAROL, &devices);
        if is_unread {
            let path = format!("/auth/device-states/{CAROL}");
            org.http.fail(&path, Failure::Status(404), 99);
        } else {
            org.forget_that_alice_is_verified();
        }

        let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
        assert_eq!(rotated, [""; 0], "{case}");
        assert_eq!(org.http.renewed_folders, [""; 0], "{case}");
        assert!(
            refusals.iter().any(|it| it.group_id() == Some(MEMBER_GRP)),
            "{case}"
        );
        let of_folders: Vec<_> = refusals
            .iter()
            .filter_map(|it| Some((it.folder_id()?, it.user_id.as_deref()?)))
            .collect();
        assert_eq!(of_folders, [(FOLDER, CAROL)], "{case}");
    }
}

/// Bob's install cannot use its copy of a folder below the renewed one. The look has to end
/// all the same, or Bob would never be told what it refused.
#[test]
fn a_damaged_copy_below_a_new_key_does_not_stop_the_look() {
    let mut rng = TestRng(173);
    let (_, mut org) = after_a_removal(&mut rng, &[FOLDER]);
    org.hold_folder_below(FOLDER, OTHER_FOLDER);
    let damage = SqlQuery {
        sql: r#"UPDATE "verified_access_manifest_bundles" SET bundle_json = '{' WHERE object_id = ?1"#
            .to_owned(),
        bindings: vec![SqlValue::Text(OTHER_FOLDER.to_owned())],
    };
    let _ = org.bob_device.db.exec(&damage).unwrap();

    assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);
    assert_eq!(org.http.renewed_folders, [FOLDER]);
}

/// Dave shares a folder with Carol, and one below it that does not name him. Nobody vouches
/// for him, so both keep their keys. His own key is current, and nothing is wrong with
/// `Members`.
#[test]
fn a_group_is_not_blamed_for_the_folders_of_a_refused_member() {
    let mut rng = TestRng(172);
    let (carol, dave, mut org) = after_a_removal_with_dave(&mut rng);
    org.forget_that_alice_is_verified();
    let dave = actor(&dave);
    org.add_direct_folder_of(&mut rng, &dave, FOLDER, &[&carol.carol]);
    org.add_direct_folder_below(&dave, FOLDER, OTHER_FOLDER, &[&carol.carol]);

    let (_, refusals) = org.rotate_what_is_possible(&mut rng);
    let of_groups: Vec<_> = refusals.iter().filter_map(|it| it.group_id()).collect();
    assert_eq!(of_groups, [""; 0], "{refusals:?}");
    let of_folders: Vec<_> = refusals.iter().filter_map(|it| it.folder_id()).collect();
    assert_eq!(of_folders, [FOLDER, OTHER_FOLDER]);
}

/// Dave's pin, the newest device list of his that was verified, and the key that
/// `Members` is wrapped for.
fn what_is_known_about_dave(org: &mut SharedOrg) -> (String, Vec<(String, String)>, u64) {
    let db = &mut org.bob_device.db;
    let pin = get_effective_user_identity_pin(db, ORIGIN, Some(ORG_ID), DAVE).unwrap();
    let mut heads = list_user_device_chain_heads(db).unwrap();
    heads.retain(|(user_id, _)| user_id == DAVE);
    let wrapped = org.http.wrapped_epoch(MEMBER_GRP, DAVE);
    (format!("{pin:?}"), heads, wrapped)
}

/// An answer may cross a newer one on its way. The second answer is right.
#[test]
fn a_device_list_that_is_only_older_is_asked_for_again() {
    let mut rng = TestRng(128);
    let (mut dave, mut device) = RosterUser::create_with_device(&mut rng, DAVE);
    let member = Member {
        user: &dave,
        pin: Some(IdentityPinProvenance::Link),
    };
    let mut org = SharedOrg::create(&mut rng, &[member]);
    let links = dave.device_links.clone();
    let head = dave.device_head.clone();
    // `TestRng` repeats itself, so a new key needs one that starts elsewhere.
    dave.renew_key(&mut TestRng(157), &mut device);
    org.http.show_user(&dave);
    assert_eq!(org.rotate_all(&mut rng), [MEMBER_GRP]);

    org.renew_founders_key(&mut TestRng(158));
    dave.device_links = links;
    dave.device_head = head;
    org.http.show_list_first(&dave);
    assert_eq!(org.rotate_all(&mut rng), [ADMIN_GRP, MEMBER_GRP]);
    assert_eq!(org.http.wrapped_epoch(MEMBER_GRP, DAVE), 2);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 0, "{incidents:?}");
}

/// Dave signed both lists that the server shows. An older one may have crossed
/// a newer one on its way, so it is asked for again.
#[test]
fn a_member_with_a_contradicting_device_list_stops_only_their_own_groups() {
    for (is_older, code, reads) in [(false, "equivocation", 1), (true, "rollback", 2)] {
        let mut rng = TestRng(127);
        let (mut dave, mut device) = RosterUser::create_with_device(&mut rng, DAVE);
        let member = Member {
            user: &dave,
            pin: Some(IdentityPinProvenance::Link),
        };
        let mut org = SharedOrg::create(&mut rng, &[member]);
        let mut contradicting = dave.with_another_list(&mut rng);
        if is_older {
            contradicting.device_links.clone_from(&dave.device_links);
            contradicting.device_head = dave.device_head.clone();
            dave.renew_key(&mut rng, &mut device);
            org.http.show_user(&dave);
        }
        let _ = org.rotate_all(&mut rng);
        org.renew_founders_key(&mut rng);
        org.http.show_user(&contradicting);
        let before = org.http.chain_reads(DAVE);
        let known = what_is_known_about_dave(&mut org);

        let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
        assert_eq!(rotated, [ADMIN_GRP], "{code}");
        assert_eq!(refusals.len(), 1, "{code}");
        assert_eq!(refusals[0].group_id(), Some(MEMBER_GRP));
        assert_eq!(refusals[0].user_id.as_deref(), Some(DAVE));
        assert_eq!(org.http.chain_reads(DAVE) - before, reads, "{code}");
        // Nothing of the list is kept, and Dave stays in the group.
        assert_eq!(what_is_known_about_dave(&mut org), known, "{code}");
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        assert_eq!(incidents[0].code, code);
        assert_eq!(incidents[0].object_id.as_deref(), Some(DAVE));
    }
}

/// The caller announces an incident only after a run that may have recorded one.
#[test]
fn a_run_says_whether_it_refused_something() {
    for is_forged in [false, true] {
        let mut rng = TestRng(126);
        let mut org = org(&mut rng);
        if is_forged {
            org.http.show_user(&RosterUser::create(&mut rng, DAVE));
        }
        assert_eq!(org.rotate(&mut rng).unwrap().refused_now, is_forged);
    }
}

/// The next look can follow at once, so it must not read everybody again.
#[test]
fn a_look_right_after_a_refusal_reads_only_the_refused_member_again() {
    let mut rng = TestRng(124);
    let mut org = org(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));
    let _ = org.rotate_what_is_possible(&mut rng);
    let reads_of = |org: &SharedOrg, user_id: &str| {
        let is_about = |sent: &&String| sent.contains(user_id);
        org.http.requests.iter().filter(is_about).count()
    };
    // The rotation of `Admins` changed no list of members.
    let before = [CAROL, DAVE].map(|user_id| reads_of(&org, user_id));
    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [""; 0]);
    assert_eq!(refusals.len(), 1);
    let after = [CAROL, DAVE].map(|user_id| reads_of(&org, user_id));
    assert_eq!(after[0], before[0]);
    assert!(after[1] > before[1]);
}

/// The newest state of `Members` no longer has the hash that the organization
/// names.
#[test]
fn a_group_whose_policy_is_refused_does_not_stop_the_others() {
    let mut rng = TestRng(123);
    let mut org = org(&mut rng);
    let states = org.http.policies.get_mut(MEMBER_GRP).unwrap();
    states.last_mut().unwrap().0["keyFingerprint"] = json!("0".repeat(64));

    let (rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(rotated, [ADMIN_GRP]);
    assert_eq!(refusals.len(), 1);
    assert_eq!(refusals[0].group_id(), Some(MEMBER_GRP));
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].operation, ROTATION_OPERATION);
    assert_eq!(incidents[0].object_id.as_deref(), Some(MEMBER_GRP));
}

/// If a member gets a newer key within ten minutes of a refused look, the cached
/// chain must be dropped so the triggered look reads the new key instead of
/// skipping it and swallowing the trigger.
#[test]
fn a_newer_known_key_drops_the_kept_chain_after_a_refusal() {
    let mut rng = TestRng(129);
    let (mut carol, mut carol_phone) = RosterUser::create_with_device(&mut rng, CAROL);
    let dave = RosterUser::create(&mut rng, DAVE);
    let mut org = SharedOrg::create(
        &mut rng,
        &[
            Member {
                user: &carol,
                pin: Some(IdentityPinProvenance::Link),
            },
            Member {
                user: &dave,
                pin: None,
            },
        ],
    );
    org.renew_founders_key(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));
    let _ = org.rotate_what_is_possible(&mut rng);
    let reads_before = org.http.chain_reads(CAROL);

    carol.renew_key(&mut rng, &mut carol_phone);
    org.http.show_user(&carol);
    let reasons = StringSet::from([format!("{CAROL}:2")]);
    org.look.drop_older_chains(&reasons, &StringMap::new());
    let (_rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(refusals.len(), 1);
    assert!(org.http.chain_reads(CAROL) > reads_before);

    // The server names keys that do not exist. Each is looked for once, also a lower one.
    for made_up in [99, 3] {
        let reasons = StringSet::from([format!("{CAROL}:named:{made_up}")]);
        let reads_before = org.http.chain_reads(CAROL);
        let reads = [(); 3].map(|()| {
            org.look.drop_older_chains(&reasons, &StringMap::new());
            let _ = org.rotate_what_is_possible(&mut rng);
            org.http.chain_reads(CAROL)
        });
        assert!(reads[0] > reads_before, "{made_up} {reads:?}");
        assert_eq!(reads[1..], [reads[0]; 2], "{made_up}");
    }
}

/// If the system clock jumps backwards after a refused look, kept chains whose
/// `read_at_ms` is now in the future must be dropped rather than treated as
/// fresh via `saturating_sub`.
#[test]
fn a_clock_jump_backwards_drops_kept_chains_after_a_refusal() {
    let mut rng = TestRng(131);
    let carol = RosterUser::create(&mut rng, CAROL);
    let dave = RosterUser::create(&mut rng, DAVE);
    let mut org = SharedOrg::create(
        &mut rng,
        &[
            Member {
                user: &carol,
                pin: Some(IdentityPinProvenance::Link),
            },
            Member {
                user: &dave,
                pin: None,
            },
        ],
    );
    org.renew_founders_key(&mut rng);
    org.http.show_user(&RosterUser::create(&mut rng, DAVE));
    let _ = org.rotate_what_is_possible(&mut rng);
    let reads_before = org.http.chain_reads(CAROL);

    org.now_ms = org.now_ms.saturating_sub(60_000);
    let (_rotated, refusals) = org.rotate_what_is_possible(&mut rng);
    assert_eq!(refusals.len(), 1);
    assert!(org.http.chain_reads(CAROL) > reads_before);
}

/// A stored group policy that contradicts the organization's signed directory
/// (`RepoError::FalseGroupPolicy`) must refuse the look and record its
/// `group.accepted` security incident rather than retrying as a transient error.
#[test]
fn a_false_group_policy_is_refused_with_its_incident() {
    let mut rng = TestRng(130);
    let mut org = org(&mut rng);
    let mut other_rng = TestRng(230);
    let mut other = SharedOrg::create(&mut other_rng, &[]);
    other.renew_founders_key(&mut other_rng);
    let _ = other.rotate_all(&mut other_rng);

    // Seed Bob's database with `other`'s version-2 Admins policy and checkpoint
    // so `org`'s version-1 directory is outdated -> `FalseGroupPolicy`.
    let held = get_current_principal_policy_bundle(&mut other.bob_device.db, "group", ADMIN_GRP)
        .unwrap()
        .unwrap();
    let _ = advance_principal_policy_checkpoint(
        &mut org.bob_device.db,
        "group",
        ADMIN_GRP,
        ORG_ID,
        2,
        &held.state_hash,
        NOW_ISO,
    )
    .unwrap();
    assert!(
        save_current_principal_policy_bundle(&mut org.bob_device.db, &held, 2, None, None, &[])
            .unwrap()
    );

    let outcome = org.rotate(&mut rng).unwrap();
    let KeyLookState::Refused(refusals) = outcome.state else {
        panic!("expected refusal, got {:?}", outcome.state);
    };
    assert_eq!(refusals.len(), 1);
    assert!(outcome.refused_now);
    assert_eq!(org.http.rotated, [""; 0]);
    let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
    assert_eq!(incidents[0].operation, "group.accepted");
    assert_eq!(incidents[0].code, "unauthorized");
    assert_eq!(incidents[0].object_id.as_deref(), Some(ADMIN_GRP));
}

/// An unpinned signer ID on a policy history page must never suppress a
/// checkpoint contradiction (`equivocation`) or `rollback` (and its retry)
/// for an already-checkpointed principal in a shared organization.
#[test]
fn an_unpinned_signer_cannot_hide_a_checkpoint_contradiction() {
    for (cp_version, expected_code, expected_reads) in [
        (2_i64, "equivocation", 1_usize),
        (3_i64, "rollback", 2_usize),
    ] {
        let mut rng = TestRng(if cp_version == 3 { 133 } else { 132 });
        let mut org = SharedOrg::create_trusting(
            &mut rng,
            &[],
            &crate::admin_shared_org_rotation_fixtures::FounderPin::Nobody,
        );
        // Bob already holds a checkpoint for `ORG_ID` while the server serves a
        // canonically valid 2-version history signed by an unpinned user (`ALICE`).
        let _ = advance_principal_policy_checkpoint(
            &mut org.bob_device.db,
            "organization",
            ORG_ID,
            ORG_ID,
            cp_version,
            &"d".repeat(64),
            NOW_ISO,
        )
        .unwrap();

        org.http.requests.clear();
        let outcome = org.rotate(&mut rng).unwrap();
        assert!(
            matches!(outcome.state, KeyLookState::Refused(_)),
            "{expected_code}: {:?}",
            outcome.state
        );
        let reads = org
            .http
            .requests
            .iter()
            .filter(|req| req.contains(&format!("/principals/organization/{ORG_ID}/policy")))
            .count();
        assert_eq!(reads, expected_reads, "{expected_code}");
        let incidents = list_security_incidents(&mut org.bob_device.db, 20).unwrap();
        assert_eq!(incidents.len(), 1, "{expected_code}: {incidents:?}");
        assert_eq!(incidents[0].code, expected_code, "{incidents:?}");
        assert_eq!(incidents[0].object_id.as_deref(), Some(ORG_ID));
    }
}
