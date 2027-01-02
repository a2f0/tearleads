//! What an install knows about an organization's member keys without a request.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, ApplyOrgReadModelOutcome, OrgDirectoryUserRow, OrgDirectoryUserStatus,
    OrgGroupMemberRole, OrgGroupMemberRow, OrgGroupRow, OrgReadModelMode, OrgReadModelStateRow,
    ReplacedGroupMembership, apply_org_read_model_response,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::admin_roster_vouching_fixtures::{DAVE, RosterUser};
use crate::admin::key_look_schedule::{
    KeyLookFacts, KeyLookScope, KeyLookStart, LOOK_AT_MEMBER_KEYS_EVERY_MS, begin_key_look,
    record_finished_key_look,
};
use crate::admin::shared_org_rotation::KeyLookState;
use crate::admin::shared_org_rotation_refusals::{KeyHolder, KeyRefusal};
use crate::auth::device_enrollment::encode_key_epoch_secrets;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::CallerUnwrapKeys;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TestRng, read_from_the_start};

const ORIGIN: &str = "https://api.tearleads.test";
const ORG: &str = "org-team";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";
pub(crate) const NOW_MS: i64 = 1_775_100_000_000;

/// Alice's install. She administers the organization, and Bob is a member.
pub(crate) struct Install {
    db: NativeSqliteConnection,
    pub(crate) session: DefaultSyncLaneExecutor,
}

impl Install {
    pub(crate) fn new(members: &[&str], admins: &[&str]) -> Self {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, NOW_MS).unwrap();
        let _ = apply_org_read_model_response(&mut db, &directory(members, admins)).unwrap();
        let (public_key, secret_key) = ml_dsa87_keygen(&[1; 32]).unwrap();
        let author = ContainerMutationAuthor {
            organization_id: ORG.to_owned(),
            signer_user_id: "alice".to_owned(),
            signer_device_id: "dev-alice".to_owned(),
            signer_public_key: public_key,
            signer_secret_key: Zeroizing::new(secret_key),
        };
        let mut install = Self {
            db,
            session: DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 1),
        };
        for (group_id, wrapped) in [("admins", admins), ("members", members)] {
            install.cache_group(group_id, wrapped, 1);
        }
        install.hold_own_keys(1);
        install
    }

    /// The key of a group is wrapped for this epoch of each user.
    fn cache_group(&mut self, group_id: &str, user_ids: &[&str], user_key_epoch: u64) {
        let envelopes: Vec<_> = user_ids
            .iter()
            .map(|user_id| json!({ "userId": user_id, "userKeyEpoch": user_key_epoch }))
            .collect();
        let version = i64::try_from(user_key_epoch).unwrap();
        let bundle = PrincipalPolicyBundle {
            principal_type: "group".to_owned(),
            principal_id: group_id.to_owned(),
            state_hash: hex_lower(&sha256_bytes(format!("{group_id}:{version}").as_bytes())),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: "{}".to_owned(),
            current_payload_json: "{}".to_owned(),
            current_projection_json: "[]".to_owned(),
            current_grants_json: "[]".to_owned(),
            current_member_envelopes_json: json!(envelopes).to_string(),
            previous_states_json: "[]".to_owned(),
            updated_at: NOW_ISO.to_owned(),
        };
        let stored_version = Some(version - 1);
        save_current_principal_policy_bundle(
            &mut self.db,
            &bundle,
            version,
            stored_version,
            None,
            &[],
        )
        .unwrap();
    }

    fn hold_own_keys(&mut self, count: u8) {
        let secrets: Vec<_> = (1..=count).map(|n| Zeroizing::new([n; 32])).collect();
        let enrollment = UserDeviceEnrollment {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: "alice".to_owned(),
            status: DeviceEnrollmentStatus::Enrolled,
            device_id: "dev-alice".to_owned(),
            signing_public_key: "sig-pub".to_owned(),
            signing_private_key: "sig-priv".to_owned(),
            encapsulation_public_key: "enc-pub".to_owned(),
            encapsulation_secret_key: "enc-sec".to_owned(),
            key_epoch_secrets: encode_key_epoch_secrets(&secrets).unwrap(),
            chain_version: i64::from(count),
            chain_state_hash: format!("hash-{count}"),
            updated_at: NOW_ISO.to_owned(),
        };
        let _ = save_user_device_enrollment(&mut self.db, &enrollment, false).unwrap();
    }

    /// The session verified Bob's chain for another reason, such as a document.
    fn verify_chain_of_bob(&mut self, key_epoch: u32) {
        let (root, _) = ml_dsa87_keygen(&[2; 32]).unwrap();
        let chain = UserDeviceChain {
            user_id: "bob".to_owned(),
            root_signing_key_fingerprint: hex_lower(&sha256_bytes(&root)),
            root_recovery_key_fingerprint: "a".repeat(64),
            head_version: f64::from(key_epoch),
            head_key_epoch: f64::from(key_epoch),
            head_user_encryption_key_fingerprint: "b".repeat(64),
            head_state_hash: Some(key_epoch.to_string().repeat(64)),
            devices: Vec::new(),
            key_epoch_fingerprints: Vec::new(),
        };
        let earlier: Vec<String> = (1..key_epoch).map(|n| n.to_string().repeat(64)).collect();
        self.session
            .register_synced_user_chain(&root, &read_from_the_start(chain, &earlier))
            .unwrap();
    }

    /// The server's list of members says that the user's newest key has this epoch.
    fn name_key_of(&mut self, user_id: &str, key_epoch: i64) {
        let mut update = directory(&["alice", "bob"], &["alice"]);
        for user in update.directory_users.as_mut().unwrap() {
            user.user_key_epoch = (user.user_id == user_id).then_some(key_epoch);
        }
        update.requested_cursor = Some(update.state.cursor.clone());
        let applied = apply_org_read_model_response(&mut self.db, &update).unwrap();
        assert_eq!(applied, ApplyOrgReadModelOutcome::Applied);
    }

    /// The user opens somebody's link. Everyone has a seed of their own.
    fn verify(&mut self, user_id: &str, seed: u8) {
        let user = RosterUser::create(&mut TestRng(seed), DAVE);
        let pin = TrustedUserIdentityPin {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: user_id.to_owned(),
            ..user.pin(IdentityPinProvenance::Link)
        };
        let _ = upsert_trusted_user_identity_pin(&mut self.db, &pin).unwrap();
    }

    fn start(&mut self, organization_id: &str, now_ms: i64) -> KeyLookStart {
        let session = &self.session;
        begin_key_look(
            &mut self.db,
            session,
            ORIGIN,
            organization_id,
            "alice",
            now_ms,
        )
        .unwrap()
    }

    pub(crate) fn begin(&mut self, now_ms: i64) -> Option<KeyLookFacts> {
        match self.start(ORG, now_ms) {
            KeyLookStart::Due(facts) => Some(facts),
            KeyLookStart::NotDue { .. } => None,
        }
    }

    pub(crate) fn record(&mut self, facts: KeyLookFacts, state: &KeyLookState, now_ms: i64) {
        let (db, session) = (&mut self.db, &self.session);
        record_finished_key_look(
            db,
            session,
            &KeyLookScope {
                api_origin: ORIGIN,
                organization_id: ORG,
                user_id: "alice",
            },
            facts,
            state,
            now_ms,
        )
        .unwrap();
    }

    /// Looks, finds nothing to do, and records it.
    pub(crate) fn look(&mut self, now_ms: i64) {
        let facts = self.begin(now_ms).unwrap();
        self.record(facts, &KeyLookState::Finished, now_ms);
    }
}

fn bob_is_refused(group_id: &str) -> KeyLookState {
    KeyLookState::Refused(vec![KeyRefusal {
        holder: KeyHolder::Group(group_id.to_owned()),
        user_id: Some("bob".to_owned()),
        error: SyncError::protocol("nobody vouches").into(),
    }])
}

fn directory(members: &[&str], admins: &[&str]) -> ApplyOrgReadModelInput {
    let group = |group_id: &str, name: &str, sort_order| OrgGroupRow {
        organization_id: ORG.to_owned(),
        group_id: group_id.to_owned(),
        sort_order,
        name: name.to_owned(),
        created_at: NOW_ISO.to_owned(),
        is_builtin: true,
        verified_state: None,
        members_state_hash: None,
    };
    let membership = |group_id: &str, user_ids: &[&str]| ReplacedGroupMembership {
        group_id: group_id.to_owned(),
        state_hash: "1".repeat(64),
        members: (0..)
            .zip(user_ids)
            .map(|(sort_order, user_id)| OrgGroupMemberRow {
                organization_id: ORG.to_owned(),
                group_id: group_id.to_owned(),
                user_id: (*user_id).to_owned(),
                sort_order,
                state_hash: "1".repeat(64),
                role: OrgGroupMemberRole::Member,
            })
            .collect(),
    };
    ApplyOrgReadModelInput {
        organization_id: ORG.to_owned(),
        requester_user_id: "alice".to_owned(),
        is_org_admin: admins.contains(&"alice"),
        requested_cursor: None,
        mode: OrgReadModelMode::Snapshot,
        state: OrgReadModelStateRow {
            organization_id: ORG.to_owned(),
            cursor: "c1".to_owned(),
            profile_document_id: None,
            member_group_id: "members".to_owned(),
            member_group_state_hash: "1".repeat(64),
            organization_state_hash: "2".repeat(64),
            organization_state_version: 1,
            organization_key_epoch: 1,
            organization_key_fingerprint: "3".repeat(64),
            organization_member_count: 1,
            updated_at: NOW_ISO.to_owned(),
        },
        directory_users: Some(
            (0..)
                .zip(members)
                .map(|(sort_order, user_id)| OrgDirectoryUserRow {
                    organization_id: ORG.to_owned(),
                    user_id: (*user_id).to_owned(),
                    sort_order,
                    signing_key_fingerprint: format!("sig-{user_id}"),
                    encapsulation_key_fingerprint: format!("enc-{user_id}"),
                    is_personal_organization_owner: false,
                    created_at: NOW_ISO.to_owned(),
                    status: OrgDirectoryUserStatus::Active,
                    profile_document_id: None,
                    joined_at: NOW_ISO.to_owned(),
                    updated_at: NOW_ISO.to_owned(),
                    disabled_at: None,
                    disabled_by_user_id: None,
                    leave_request: None,
                    two_factor_required: false,
                    user_key_epoch: None,
                })
                .collect(),
        ),
        // The server names the Members group in the state alone.
        groups: Some(vec![group("admins", "Admins", 0)]),
        replaced_memberships: vec![membership("admins", admins), membership("members", members)],
        deleted_group_ids: Vec::new(),
        grants: Some(Vec::new()),
    }
}

#[test]
fn an_administrator_looks_once_a_day() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    install.look(NOW_MS);
    assert_eq!(install.begin(NOW_MS + 1), None);
    assert!(
        install
            .begin(NOW_MS + LOOK_AT_MEMBER_KEYS_EVERY_MS)
            .is_some()
    );
}

#[test]
fn a_member_who_is_no_administrator_never_looks() {
    let mut install = Install::new(&["alice", "bob"], &["bob"]);
    install.verify_chain_of_bob(2);
    assert_eq!(install.begin(NOW_MS), None);
}

#[test]
fn an_organization_that_was_never_synced_is_not_looked_at() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    let nothing = KeyLookStart::NotDue {
        refusals: Vec::new(),
    };
    assert_eq!(install.start("org-other", NOW_MS), nothing);
}

fn assert_bob_epoch2_due_then_cleared(install: &mut Install, expected_reason: &str) {
    let facts = install.begin(NOW_MS + 1).unwrap();
    assert_eq!(Vec::from_iter(facts.reasons), [expected_reason]);

    // Nothing is newer than the wraps once the groups were rotated.
    install.cache_group("members", &["alice", "bob"], 2);
    assert_eq!(install.begin(NOW_MS + 1), None);
}

#[test]
fn a_chain_that_was_read_for_another_reason_makes_a_look_due() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    install.look(NOW_MS);
    install.verify_chain_of_bob(1);
    assert_eq!(install.begin(NOW_MS + 1), None);

    install.verify_chain_of_bob(2);
    assert_bob_epoch2_due_then_cleared(&mut install, "bob:2");
}

/// Bob removed a device, and the server says so. Nobody waits for the look of the day.
#[test]
fn a_newer_key_that_the_list_of_members_names_makes_a_look_due() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    install.look(NOW_MS);
    for no_news in [-1, 0, 1] {
        install.name_key_of("bob", no_news);
        assert_eq!(install.begin(NOW_MS + 1), None, "{no_news}");
    }

    install.name_key_of("bob", 2);
    assert_bob_epoch2_due_then_cleared(&mut install, "bob:named:2");
}

/// Otherwise a server that names keys which do not exist would keep the install looking.
#[test]
fn an_epoch_that_the_server_made_up_costs_one_look() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    install.look(NOW_MS);
    for made_up in [7, 8] {
        install.name_key_of("bob", made_up);
        install.look(NOW_MS + 1);
        assert_eq!(install.begin(NOW_MS + 2), None, "{made_up}");
    }
}

/// Else the server could put off the look that locks a removed device out.
#[test]
fn an_epoch_that_the_server_made_up_hides_no_key_that_is_known() {
    for made_up in [2, 99] {
        for (user_id, known) in [("bob", "bob:2"), ("alice", "alice:2")] {
            let mut install = Install::new(&["alice", "bob"], &["alice"]);
            install.name_key_of(user_id, made_up);
            install.look(NOW_MS);
            assert_eq!(install.begin(NOW_MS + 1), None);
            match user_id {
                "bob" => install.verify_chain_of_bob(2),
                _ => install.hold_own_keys(2),
            }
            let facts = install.begin(NOW_MS + 1).expect("the look is due");
            assert!(
                facts.reasons.contains(known),
                "{made_up} {:?}",
                facts.reasons
            );
        }
    }
}

/// The next session knows only what the server names, until it has read Bob's devices.
#[test]
fn a_refused_key_that_the_server_names_waits_after_a_restart_too() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    install.name_key_of("bob", 2);
    install.verify_chain_of_bob(2);
    let facts = install.begin(NOW_MS).expect("the look is due");
    install.record(facts, &bob_is_refused("members"), NOW_MS);
    install.session = Install::new(&[], &[]).session;
    assert_eq!(install.begin(NOW_MS + 1), None);
}

/// Alice removed a device. Nobody else is there to wait for.
#[test]
fn the_only_member_looks_after_getting_a_new_key() {
    let mut install = Install::new(&["alice"], &["alice"]);
    assert_eq!(install.begin(NOW_MS), None);
    install.hold_own_keys(2);
    let facts = install.begin(NOW_MS).unwrap();
    assert_eq!(Vec::from_iter(facts.reasons), ["alice:2"]);
}

/// Runs that stopped halfway are not the look of the day.
#[test]
fn an_unfinished_look_does_not_count() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    for (state, is_due) in [
        (KeyLookState::Unfinished, true),
        (KeyLookState::Finished, false),
    ] {
        let facts = install.begin(NOW_MS).expect("the look is due");
        install.record(facts, &state, NOW_MS);
        assert_eq!(install.begin(NOW_MS + 1).is_some(), is_due);
    }
}

/// Opening the link of the member ends such a refusal, and so does that of an
/// administrator who can vouch for them. Neither costs a request.
#[test]
fn a_refused_member_is_tried_again_once_somebody_is_verified_who_can_end_it() {
    let mut install = Install::new(&["alice", "bob", "carol"], &["alice", "carol"]);
    let refused = bob_is_refused("members");
    let look = |install: &mut Install| {
        let facts = install.begin(NOW_MS).expect("the look is due");
        install.record(facts, &refused, NOW_MS);
    };
    look(&mut install);
    assert_eq!(install.begin(NOW_MS), None);
    for (seed, verified) in [(9, "bob"), (10, "carol")] {
        install.verify(verified, seed);
        look(&mut install);
        // A refusal that this did not end waits again.
        assert_eq!(install.begin(NOW_MS), None);
    }
    install.verify("somebody else", 11);
    assert_eq!(install.begin(NOW_MS), None);
}

/// What was refused is known without a request until a look ends without it.
#[test]
fn a_refused_group_is_remembered_and_tried_again() {
    const MINUTE_MS: i64 = 60 * 1000;
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    let refused = bob_is_refused("members");
    let mut now_ms = NOW_MS;
    for wait in [10, 20, 40] {
        let facts = install.begin(now_ms).expect("the look is due");
        install.record(facts, &refused, now_ms);
        now_ms += wait * MINUTE_MS;
        let KeyLookStart::NotDue { refusals } = install.start(ORG, now_ms - 1) else {
            panic!("it waits for {wait} minutes");
        };
        assert_eq!(refusals[0]["groupId"], "members");
        assert_eq!(refusals[0]["userId"], "bob");
    }
    install.look(now_ms);
    let nothing = KeyLookStart::NotDue {
        refusals: Vec::new(),
    };
    assert_eq!(install.start(ORG, now_ms + 40 * MINUTE_MS), nothing);
}

/// If a first look caches a previously uncached group bundle while ending in
/// `Refused` with a newer own key epoch, recording the refusal must capture
/// that newer key so the next poll honors refusal backoff instead of bypassing
/// it once.
#[test]
fn a_refused_first_look_records_newly_cached_newer_keys_before_backing_off() {
    let mut install = Install::new(&["alice", "bob"], &["alice"]);
    // Simulate a fresh group read model entry whose bundle is not cached yet.
    let mut dir = directory(&["alice", "bob"], &["alice"]);
    dir.groups.as_mut().unwrap().push(OrgGroupRow {
        organization_id: ORG.to_owned(),
        group_id: "design".to_owned(),
        sort_order: 2,
        name: "Design".to_owned(),
        created_at: NOW_ISO.to_owned(),
        is_builtin: false,
        verified_state: None,
        members_state_hash: None,
    });
    let _ = apply_org_read_model_response(&mut install.db, &dir).unwrap();
    install.hold_own_keys(2);

    // Pre-look facts see `alice:2` only from already-cached groups; suppose the
    // look also caches `design` (wrapped at epoch 1) and Bob's chain at epoch 2
    // before ending in `Refused`.
    let facts = install.begin(NOW_MS).expect("first look is due");
    install.cache_group("design", &["alice", "bob"], 1);
    install.verify_chain_of_bob(2);
    let refused = bob_is_refused("design");
    install.record(facts, &refused, NOW_MS);

    // Immediately afterwards, neither `alice:2` nor `bob:2` should bypass backoff.
    assert_eq!(install.begin(NOW_MS + 1), None);
}
