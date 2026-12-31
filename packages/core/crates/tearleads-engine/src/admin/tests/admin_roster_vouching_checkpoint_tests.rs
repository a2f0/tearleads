#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
    list_user_device_chain_heads, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;

use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, CAROL, DAVE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group, run_verify,
};
use super::admin_roster_vouching_tests::founded_by;
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::sync::SyncError;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

/// A Members group to which Eve added Dave and Carol, and a server that shows it.
fn eve_added_two(
    rng: &mut TestRng,
    dave: &RosterUser,
    carol: &RosterUser,
) -> (RosterUser, MockRosterHttp) {
    let eve = RosterUser::create(rng, EVE);
    let signer = eve.root_signer();
    let a1 = init_group(rng, &signer, ADMIN_GRP, &eve);
    let m1 = init_group(rng, &signer, MEMBER_GRP, &eve);
    let first = [(&eve, "admin")];
    let m2 = add_member(rng, &signer, &m1, &first, (dave, "member"), &eve.enc_sk);
    let both = [(&eve, "admin"), (dave, "member")];
    let m3 = add_member(rng, &signer, &m2, &both, (carol, "member"), &eve.enc_sk);
    let org = founded_by(rng, &eve, [&a1, &m3]);
    let mut http = MockRosterHttp::new();
    for user in [&eve, dave, carol] {
        http.register_user(user);
    }
    http.register_policy("organization", ORG_ID, &[&org]);
    http.register_policy("group", ADMIN_GRP, &[&a1]);
    http.register_policy("group", MEMBER_GRP, &[&m1, &m2, &m3]);
    (eve, http)
}

fn daves_checkpoint(
    dave: &RosterUser,
    version: i64,
    state_hash: &str,
) -> UserDeviceChainCheckpoint {
    let pin = dave.pin(IdentityPinProvenance::Observed);
    UserDeviceChainCheckpoint {
        identity_trust_domain: ORIGIN.to_owned(),
        user_id: DAVE.to_owned(),
        root_signing_key_fingerprint: pin.signing_key_fingerprint,
        root_recovery_key_fingerprint: pin.encapsulation_key_fingerprint,
        version,
        state_hash: state_hash.to_owned(),
        updated_at: NOW_ISO.to_owned(),
    }
}

/// The server shows another device list of Dave than it did before. Nothing of it
/// is kept, and a folder can still be shared with Carol.
#[test]
fn roster_vouching_refuses_a_device_list_that_contradicts_the_local_checkpoint() {
    let mut rng = TestRng(45);
    let dave = RosterUser::create(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let (eve, mut http) = eve_added_two(&mut rng, &dave, &carol);

    for (version, code) in [(1, "equivocation"), (9, "rollback")] {
        let dir = TempTestDir::new("roster-contradiction");
        let mut db = open_chacha_db(&dir, "roster.db", 0x11);
        upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
        let seen_before = daves_checkpoint(&dave, version, &"7".repeat(64));
        advance_user_device_chain_checkpoint(&mut db, &seen_before).unwrap();
        let heads = list_user_device_chain_heads(&mut db).unwrap();

        let err = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None).unwrap_err();
        assert!(matches!(err, SyncError::Keying(_)), "{code}: {err}");
        let incidents = list_security_incidents(&mut db, 20).unwrap();
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        assert_eq!(incidents[0].code, code);
        assert_eq!(incidents[0].object_id.as_deref(), Some(DAVE));
        let pin = get_effective_user_identity_pin(&mut db, ORIGIN, Some(ORG_ID), DAVE).unwrap();
        assert!(pin.is_none());
        assert_eq!(list_user_device_chain_heads(&mut db).unwrap(), heads);

        let carols = run_verify(&mut db, &mut http, CAROL, Some(MEMBER_GRP), None).unwrap();
        assert!(matches!(
            carols,
            RosterRecipientAdmission::RosterVouched { .. }
        ));
    }
}

/// An answer may cross a newer one on its way. The second answer is right.
#[test]
fn roster_vouching_asks_again_for_a_device_list_that_is_only_older() {
    let mut rng = TestRng(46);
    let (mut dave, mut phone) = RosterUser::create_with_device(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let (eve, mut http) = eve_added_two(&mut rng, &dave, &carol);
    let older = http.device_states[DAVE].clone();
    dave.renew_key(&mut rng, &mut phone);
    http.register_user(&dave);
    let _ = http.shown_first.insert(DAVE.to_owned(), older);

    let dir = TempTestDir::new("roster-older-once");
    let mut db = open_chacha_db(&dir, "roster.db", 0x11);
    upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();
    let head = &dave.device_head;
    let seen_before = daves_checkpoint(
        &dave,
        head["version"].as_i64().unwrap(),
        head["stateHash"].as_str().unwrap(),
    );
    advance_user_device_chain_checkpoint(&mut db, &seen_before).unwrap();

    let daves = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None).unwrap();
    assert!(matches!(
        daves,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    assert_eq!(list_security_incidents(&mut db, 20).unwrap().len(), 0);
}

/// Omitting `currentPayload` on a `Members` page must never bypass verification of
/// `currentMemberEnvelopes` against the signed head's `memberEnvelopesRoot`.
#[test]
fn roster_vouching_refuses_tampered_current_envelopes_when_current_payload_omitted() {
    let mut rng = TestRng(47);
    let dave = RosterUser::create(&mut rng, DAVE);
    let carol = RosterUser::create(&mut rng, CAROL);
    let (eve, mut http) = eve_added_two(&mut rng, &dave, &carol);

    let path = format!("/principals/group/{MEMBER_GRP}/policy");
    let page = http.policies.get_mut(&path).unwrap();
    let _ = page.as_object_mut().unwrap().remove("currentPayload");
    page["currentMemberEnvelopes"]["envelopes"]
        .as_array_mut()
        .unwrap()
        .retain(|env| env["userId"].as_str() != Some(CAROL));
    let tampered_page = page.clone();
    for ((p, _), stored) in &mut http.pinned_policies {
        if p == &path {
            *stored = tampered_page.clone();
        }
    }

    let dir = TempTestDir::new("roster-omitted-payload-tampered-envelopes");
    let mut db = open_chacha_db(&dir, "roster.db", 0x12);
    upsert_trusted_user_identity_pin(&mut db, &eve.pin(IdentityPinProvenance::Link)).unwrap();

    let err = run_verify(&mut db, &mut http, DAVE, Some(MEMBER_GRP), None).unwrap_err();
    assert!(
        matches!(err, SyncError::Crypto(_) | SyncError::Keying(_))
            && err
                .to_string()
                .contains("member-envelopes response root disagreed"),
        "expected member-envelopes root refusal: {err}"
    );
    assert!(
        get_effective_user_identity_pin(&mut db, ORIGIN, Some(ORG_ID), DAVE)
            .unwrap()
            .is_none()
    );
    let incidents = list_security_incidents(&mut db, 20).unwrap();
    assert_eq!(incidents.len(), 1, "{incidents:?}");
}
