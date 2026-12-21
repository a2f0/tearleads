#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_anchors::{OrganizationFounderPin, pin_organization_founder};
use tearleads_client::repos::org_read_model::load_org_directory_users;
use tearleads_core::canonical::device_signer_name;

use crate::admin_leave_request_check_fixtures::{World, session};
use crate::admin_roster_vouching_fixtures::{
    ALICE, CAROL, DAVE, MEMBER_GRP, NOW_ISO, ORG_ID, ORIGIN, RosterUser, add_member, init_group,
};
use crate::auth::device_enrollment::{DeviceEnrollmentOutcome, enroll_user_device};
use crate::auth::device_management::DeviceMutationActor;
use crate::auth::device_management::remove_user_device;
use crate::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

const NOBODY: [&str; 0] = [];

#[test]
fn a_request_is_shown_only_after_its_check_and_is_checked_once() {
    let mut world = World::new(1);
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);
    assert_eq!(world.shown(), NOBODY, "nothing checked it yet");

    let report = world.check().unwrap();
    assert_eq!((report.settled, report.refusal.is_none()), (1, true));
    assert_eq!(world.shown(), [DAVE]);
    assert_ne!(world.http.requests.len(), 0);
    assert!(
        get_trusted_user_identity_pin(&mut world.db, ORIGIN, DAVE)
            .unwrap()
            .is_none(),
        "a check pins nobody"
    );

    assert_eq!(world.check().unwrap().settled, 0);
    assert_eq!(
        world.http.requests.len(),
        0,
        "a settled request costs nothing"
    );
}

#[test]
fn a_request_signed_with_the_root_key_is_shown() {
    let mut world = World::new(2);
    let (pk, sk) = (
        world.dave.root.signing_public_key.clone(),
        world.dave.root.signing_secret_key.to_vec(),
    );
    let request = world.request("root", &pk, &sk);
    world.list_in_directory(DAVE, &request);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}

#[test]
fn a_request_that_somebody_else_signed_is_not_shown_and_hides_nobody() {
    let mut world = World::new(3);
    let name = world.carol.device_signer_id();
    let (pk, sk) = (
        world.carol.device_sig_pk.clone(),
        world.carol.device_sig_sk.clone(),
    );
    let by_carols_device = world.request(&name, &pk, &sk);
    world.list_in_directory(DAVE, &by_carols_device);
    let (pk, sk) = (
        world.carol.root.signing_public_key.clone(),
        world.carol.root.signing_secret_key.to_vec(),
    );
    let by_carols_root_key = world.request("root", &pk, &sk);
    world.list_in_directory(CAROL, &by_carols_root_key);

    let report = world.check().unwrap();
    assert_eq!((report.settled, report.refusal.is_none()), (2, true));
    assert_eq!(
        world.shown(),
        NOBODY,
        "both name Dave, and he signed neither"
    );
    assert_eq!(
        load_org_directory_users(&mut world.db, ORG_ID)
            .unwrap()
            .len(),
        2
    );

    // Dave's own name and key, but a signature over other content.
    let mut altered = world.device_signed();
    altered["requestedAt"] = json!("2026-04-02T13:00:00.000Z");
    world.list_in_directory(DAVE, &altered);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), NOBODY);
}

#[test]
fn a_request_from_before_a_rejoin_is_not_shown() {
    let mut world = World::new(4);
    let old = world.device_signed();
    world.remove(DAVE);
    world.add(DAVE, &[CAROL]);
    world.publish();
    world.list_in_directory(DAVE, &old);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), NOBODY);

    let new = world.device_signed();
    world.list_in_directory(DAVE, &new);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}

#[test]
fn a_request_survives_the_removal_of_another_member_after_a_new_check() {
    let mut world = World::new(5);
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);
    let _ = world.check().unwrap();
    assert_eq!(world.shown(), [DAVE]);

    world.remove(CAROL);
    world.publish();
    assert_eq!(
        world.shown(),
        NOBODY,
        "the check was for the older member list"
    );
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}

#[test]
fn a_request_that_cites_a_forked_member_list_is_not_shown() {
    let mut world = World::new(6);
    let mut forked = world.members.last().unwrap().head.clone();
    forked.state_hash = "c".repeat(64);
    let signed = std::mem::replace(&mut world.members.last_mut().unwrap().head, forked);
    let request = world.device_signed();
    world.members.last_mut().unwrap().head = signed;
    world.list_in_directory(DAVE, &request);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), NOBODY);
}

#[test]
fn an_outage_leaves_a_request_unchecked_and_the_next_refresh_shows_it() {
    let mut world = World::new(7);
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);
    let chain = world.http.device_states.remove(DAVE).unwrap();
    let report = world.check().unwrap();
    assert_eq!((report.settled, report.refusal.is_none()), (0, true));
    assert_eq!((world.shown().len(), world.unchecked()), (0, 1));

    let members = format!("/principals/group/{MEMBER_GRP}/policy");
    let policy = world.http.policies.remove(&members).unwrap();
    assert!(world.check().is_err());
    assert_eq!(world.unchecked(), 1);

    let _ = world.http.device_states.insert(DAVE.to_owned(), chain);
    let _ = world.http.policies.insert(members, policy);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}

#[test]
fn another_identity_for_the_member_settles_nothing() {
    let mut world = World::new(8);
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);
    let impostor = RosterUser::create(&mut world.rng, DAVE);
    world.http.register_user(&impostor);
    let report = world.check().unwrap();
    assert!(matches!(report.refusal, Some(SyncError::Keying(_))));
    assert_eq!((report.settled, world.unchecked()), (0, 1));
}

/// Dave pairs a second device, which signs, and then removes it.
#[test]
fn a_request_from_a_paired_device_is_shown_until_that_device_is_removed() {
    let mut world = World::new(9);
    let mut chain = StatefulDeviceChainHttp::new();
    chain.links.clone_from(&world.dave.device_links);
    chain.head = Some(world.dave.device_head.clone());
    chain
        .key_envelopes
        .clone_from(&world.dave.device_key_envelopes);
    chain.sealed_keyring.clone_from(&world.dave.sealed_keyring);
    let clock = FixedClock(1_775_000_000_000);
    let dir = TempTestDir::new("leave-second-device");
    let mut second = open_chacha_db(&dir, "second.db", 0x12);
    let paired = {
        let mut client = SyncHttpClient::new(ORIGIN, &mut chain, &clock).unwrap();
        client.set_session(session(DAVE)).unwrap();
        let DeviceEnrollmentOutcome::Enrolled {
            enrollment,
            chain_state_hash,
            ..
        } = enroll_user_device(
            &mut second,
            &mut client,
            &PureRustBulkCrypto,
            &mut world.rng,
            DAVE,
            &world.dave.root,
            Some("phone"),
            None,
            NOW_ISO,
        )
        .unwrap()
        else {
            panic!("expected the second device to enroll");
        };
        let keys = crate::auth::device_enrollment::decode_enrollment_keys(&enrollment).unwrap();
        (keys, chain_state_hash)
    };
    let serve = |world: &mut World, chain: &StatefulDeviceChainHttp| {
        let _ = world.http.device_states.insert(
            DAVE.to_owned(),
            json!({ "head": chain.head, "links": chain.links }),
        );
    };
    serve(&mut world, &chain);
    let name = device_signer_name(&paired.0.device_id, &paired.1).unwrap();
    let request = world.request(
        &name,
        &paired.0.signing_public_key,
        &paired.0.signing_secret_key,
    );
    world.list_in_directory(DAVE, &request);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);

    let mut root_db = open_chacha_db(&dir, "root.db", 0x13);
    let _ = upsert_trusted_user_identity_pin(
        &mut root_db,
        &world.dave.pin(IdentityPinProvenance::SelfPin),
    )
    .unwrap();
    {
        let mut client = SyncHttpClient::new(ORIGIN, &mut chain, &clock).unwrap();
        client.set_session(session(DAVE)).unwrap();
        let _ = remove_user_device(
            &mut root_db,
            &mut client,
            &PureRustBulkCrypto,
            &mut world.rng,
            DAVE,
            &world.dave.root.signing_public_key,
            &world.dave.root.recovery_public_key,
            DeviceMutationActor::Root(&world.dave.root),
            &paired.0.device_id,
            NOW_ISO,
        )
        .unwrap();
    }
    serve(&mut world, &chain);
    // Alice's install verified the newer chain elsewhere, for example for a share.
    let head = chain.head.clone().unwrap();
    world.exec(
        r#"INSERT INTO "user_device_chain_checkpoints"
             (identity_trust_domain, user_id, root_signing_key_fingerprint,
              root_recovery_key_fingerprint, version, state_hash, updated_at)
           VALUES (?1, ?2, ?3, ?4, CAST(?5 AS INTEGER), ?6, ?7)"#,
        &[
            ORIGIN,
            DAVE,
            &crate::sync::hex_lower(&tearleads_core::hash::sha256_bytes(
                &world.dave.root.signing_public_key,
            )),
            &crate::sync::hex_lower(&tearleads_core::hash::sha256_bytes(
                &world.dave.root.recovery_public_key,
            )),
            &head["version"].to_string(),
            head["stateHash"].as_str().unwrap(),
            NOW_ISO,
        ],
    );
    assert_eq!(world.shown(), NOBODY, "the check was for the older chain");
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), NOBODY);
}

#[test]
fn a_forged_policy_chain_from_an_unpinned_founder_shows_nobody() {
    let mut world = World::new(10);
    world.exec(r#"DELETE FROM "trusted_user_identity_pins""#, &[]);
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);

    // Without a Link/SelfPin pin or pinned organization founder, an unanchored
    // server-served policy chain must not settle any leave requests.
    let report = world.check().unwrap();
    assert_eq!((report.settled, report.refusal.is_none()), (0, true));
    assert_eq!(world.shown(), NOBODY);
    assert_eq!(world.unchecked(), 1);

    // A pinned founder that disagrees with the served org genesis is refused.
    let wrong_genesis = "f".repeat(64);
    let _ = pin_organization_founder(
        &mut world.db,
        &OrganizationFounderPin {
            organization_id: ORG_ID.to_owned(),
            user_id: ALICE.to_owned(),
            signing_key_fingerprint: world.alice.root_key_strings().1,
            genesis_state_hash: wrong_genesis,
        },
    )
    .unwrap();
    assert!(matches!(world.check(), Err(SyncError::Keying(_))));
    assert_eq!(world.shown(), NOBODY);

    // Replacing with the genuine founder anchor lets the check settle with no Link pin.
    world.exec(r#"DELETE FROM "organization_founders""#, &[]);
    let org_genesis = world.http.policies[&format!("/principals/organization/{ORG_ID}/policy")]
        ["currentState"]["stateHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = pin_organization_founder(
        &mut world.db,
        &OrganizationFounderPin {
            organization_id: ORG_ID.to_owned(),
            user_id: ALICE.to_owned(),
            signing_key_fingerprint: world.alice.root_key_strings().1,
            genesis_state_hash: org_genesis,
        },
    )
    .unwrap();
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}

#[test]
fn an_unpinned_co_admin_with_a_swapped_key_is_refused() {
    let mut world = World::new(11);
    let v1 = init_group(
        &mut world.rng,
        &world.alice.root_signer(),
        MEMBER_GRP,
        &world.alice,
    );
    let v2 = add_member(
        &mut world.rng,
        &world.alice.root_signer(),
        &v1,
        &[(&world.alice, "admin")],
        (&world.carol, "admin"),
        &world.alice.enc_sk,
    );
    let v3 = add_member(
        &mut world.rng,
        &world.carol.root_signer(),
        &v2,
        &[(&world.alice, "admin"), (&world.carol, "admin")],
        (&world.dave, "member"),
        &world.carol.enc_sk,
    );
    let impostor = RosterUser::create(&mut world.rng, CAROL);
    // Keep real Carol's committed projection entry unchanged in v3 while
    // signing v3 with the impostor key served at /auth/user-identity/CAROL.
    let forged_v3 = add_member(
        &mut world.rng,
        &impostor.root_signer(),
        &v2,
        &[(&world.alice, "admin"), (&world.carol, "admin")],
        (&world.dave, "member"),
        &world.carol.enc_sk,
    );
    world.members = vec![v1, v2, v3];
    world.publish();
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);

    // Server swaps unpinned co-admin Carol's /auth/user-identity key and
    // serves forged v3 signed by that impostor key.
    world.http.register_user(&impostor);
    let real_v3 = std::mem::replace(&mut world.members[2], forged_v3);
    world.publish();
    let forged_req = world.device_signed();
    world.list_in_directory(DAVE, &forged_req);
    assert!(matches!(world.check(), Err(SyncError::Keying(_))));
    assert_eq!(world.shown(), NOBODY);

    // With Carol's real committed identity restored, the anchored co-admin chain succeeds.
    world.http.register_user(&world.carol);
    world.members[2] = real_v3;
    world.publish();
    world.list_in_directory(DAVE, &request);
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);
}
