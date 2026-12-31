#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_anchors::{OrganizationFounderPin, pin_organization_founder};
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;
use tearleads_client::repos::org_read_model::load_org_directory_users;
use tearleads_core::canonical::device_signer_name;

use super::admin_leave_request_check_fixtures::{World, session};
use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, MEMBER_GRP, NOW_ISO, ORG_ID, ORIGIN, RosterUser, add_member,
    init_group,
};
use crate::admin::policy_mutations_ops::{
    InitialOrgPolicyInput, build_initial_organization_policy,
};
use crate::admin::policy_types::PrincipalSigner;
use crate::auth::device_enrollment::{
    DeviceEnrollmentOutcome, EnrollUserDeviceInput, enroll_user_device,
};
use crate::auth::device_management::{
    DeviceMutationActor, RemoveUserDeviceInput, remove_user_device,
};
use crate::auth::tests::auth_device_enrollment_tests::StatefulDeviceChainHttp;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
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
        get_effective_user_identity_pin(&mut world.db, ORIGIN, Some(ORG_ID), DAVE)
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

fn dave_chain(world: &World) -> StatefulDeviceChainHttp {
    let mut chain = StatefulDeviceChainHttp::new();
    chain.links.clone_from(&world.dave.device_links);
    chain.head = Some(world.dave.device_head.clone());
    chain
        .key_envelopes
        .clone_from(&world.dave.device_key_envelopes);
    chain.sealed_keyring.clone_from(&world.dave.sealed_keyring);
    chain
}

/// Dave pairs a second device, which signs, and then removes it.
#[test]
fn a_request_from_a_paired_device_is_shown_until_that_device_is_removed() {
    let mut world = World::new(9);
    let mut chain = dave_chain(&world);
    let clock = FixedClock(1_775_000_000_000);
    let dir = TempTestDir::new("leave-second-device");
    let mut second = open_chacha_db(&dir, "second.db", 0x12);
    let enroll_in = EnrollUserDeviceInput {
        user_id: DAVE,
        root_keys: &world.dave.root,
        label: Some("phone"),
        descriptor: None,
        now_iso: NOW_ISO,
    };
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
            &enroll_in,
        )
        .unwrap()
        else {
            panic!("expected the second device to enroll");
        };
        (
            crate::auth::device_enrollment::decode_enrollment_keys(&enrollment).unwrap(),
            chain_state_hash,
        )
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
    let remove_in = RemoveUserDeviceInput {
        user_id: DAVE,
        root_signing_public_key: &world.dave.root.signing_public_key,
        root_recovery_public_key: &world.dave.root.recovery_public_key,
        actor: DeviceMutationActor::Root(&world.dave.root),
        target_device_id: &paired.0.device_id,
        now_iso: NOW_ISO,
    };
    let mut client = SyncHttpClient::new(ORIGIN, &mut chain, &clock).unwrap();
    client.set_session(session(DAVE)).unwrap();
    let _ = remove_user_device(
        &mut root_db,
        &mut client,
        &PureRustBulkCrypto,
        &mut world.rng,
        &remove_in,
    )
    .unwrap();
    drop(client);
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

fn pin_founder(world: &mut World, fp: String, genesis: String) {
    world.exec(r#"DELETE FROM "organization_founders""#, &[]);
    let _ = pin_organization_founder(
        &mut world.db,
        &OrganizationFounderPin {
            organization_id: ORG_ID.to_owned(),
            user_id: ALICE.to_owned(),
            signing_key_fingerprint: fp,
            genesis_state_hash: genesis,
        },
    )
    .unwrap();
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
    let alice_root_fp = world.alice.root_key_strings().1;
    pin_founder(&mut world, alice_root_fp.clone(), "f".repeat(64));
    assert!(matches!(world.check(), Err(SyncError::Keying(_))));
    assert_eq!(world.shown(), NOBODY);

    // Replacing with the genuine founder anchor lets the check settle with no Link pin.
    let org_genesis = world.http.policies[&format!("/principals/organization/{ORG_ID}/policy")]
        ["currentState"]["stateHash"]
        .as_str()
        .unwrap()
        .to_owned();
    pin_founder(&mut world, alice_root_fp, org_genesis);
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

#[test]
fn a_device_signed_founder_org_and_members_chain_anchors_leave_checks() {
    let mut world = World::new(12);
    world.exec(r#"DELETE FROM "trusted_user_identity_pins""#, &[]);
    let device_signer_id = world.alice.device_signer_id();
    let device_signer = PrincipalSigner {
        user_id: ALICE,
        device_id: &device_signer_id,
        signing_public_key: &world.alice.device_sig_pk,
        signing_secret_key: &world.alice.device_sig_sk,
        checkpoints: RecipientCheckpoints::none(),
    };
    let m1 = init_group(&mut world.rng, &device_signer, MEMBER_GRP, &world.alice);
    let m2 = add_member(
        &mut world.rng,
        &device_signer,
        &m1,
        &[(&world.alice, "admin")],
        (&world.dave, "member"),
        &world.alice.enc_sk,
    );
    let admins = init_group(&mut world.rng, &device_signer, ADMIN_GRP, &world.alice);
    let org = build_initial_organization_policy(
        &mut world.rng,
        &device_signer,
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: ADMIN_GRP,
            member_group_id: MEMBER_GRP,
            group_heads: &[admins.head.clone(), m2.head.clone()],
            founder_projection: &world.alice.projection("admin"),
            founder_target: &world.alice.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap();
    let org_genesis = org.head.state_hash.clone();
    world.members = vec![m1, m2];
    let head_hash = world.members.last().unwrap().head.state_hash.clone();
    world.http.register_policy("organization", ORG_ID, &[&org]);
    world.http.register_policy("group", ADMIN_GRP, &[&admins]);
    let states: Vec<_> = world.members.iter().collect();
    world.http.register_policy("group", MEMBER_GRP, &states);
    let fp = "a".repeat(64);
    world.exec(
        r#"INSERT OR REPLACE INTO "organization_read_model_state"
             (organization_id, cursor, profile_document_id, member_group_id,
              member_group_state_hash, organization_state_hash, organization_state_version,
              organization_key_epoch, organization_key_fingerprint,
              organization_member_count, updated_at)
           VALUES (?1, 'c', NULL, ?2, ?3, ?4, 1, 1, ?4, 2, ?5)"#,
        &[ORG_ID, MEMBER_GRP, &head_hash, &fp, NOW_ISO],
    );
    let request = world.device_signed();
    world.list_in_directory(DAVE, &request);

    // 1. Founder pinned by root signing key fingerprint (organizations.rs contract).
    let root_fp = world.alice.root_key_strings().1;
    pin_founder(&mut world, root_fp, org_genesis.clone());
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);

    // 2. Founder pinned by device signing key fingerprint (org_replacement.rs).
    world.exec(r#"DELETE FROM "organization_leave_request_checks""#, &[]);
    let device_fp = crate::sync::hex_lower(&tearleads_core::hash::sha256_bytes(
        &world.alice.device_sig_pk,
    ));
    pin_founder(&mut world, device_fp.clone(), org_genesis.clone());
    assert_eq!(world.check().unwrap().settled, 1);
    assert_eq!(world.shown(), [DAVE]);

    // 3. Transient 503 fetching the founder's device chain propagates as 503, not Equivocation.
    let err = world.verify_dave_with_alice_device_503(&device_fp);
    assert!(matches!(err, SyncError::HttpStatus(http) if http.status == 503));

    // 4. Mismatched fingerprint is still refused as equivocation.
    world.exec(r#"DELETE FROM "organization_leave_request_checks""#, &[]);
    pin_founder(&mut world, "0".repeat(64), org_genesis);
    assert!(matches!(world.check(), Err(SyncError::Keying(_))));
    assert_eq!(world.shown(), NOBODY);
}
