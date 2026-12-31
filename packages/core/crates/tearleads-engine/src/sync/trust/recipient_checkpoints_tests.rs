//! Every function that wraps a key for a user or a group refuses one that this
//! device has verified a newer state of. No caller can leave the check out.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::policy_mutations::wrap_principal_secret_for_members;
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalProjectionEntry, build_projection_member,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_to;
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_group_policy, make_root_plan,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::hex_lower;
use crate::sync::mutations::{
    ChildContainerCreateInput, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, build_child_container_create_plan, build_container_rekey_plan,
    build_container_share_plan,
};
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};

const NOW: &str = "2026-04-01T00:00:00.000Z";
const API: &str = "https://api.tearleads.test";

struct World {
    alice: UserActor,
    bob: UserActor,
    team: GroupPrincipalPolicyRef,
    folder: Value,
}

impl World {
    fn new() -> Self {
        let mut rng = TestRng(3);
        let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
        let (team, ..) = make_group_policy(&mut rng, "team", &["alice"]);
        Self {
            bob: UserActor::new(&mut rng, "org-1", "bob", "dev-b"),
            folder: make_root_plan(&mut rng, "org-1", "ctr", &alice).writer_projection,
            alice,
            team,
        }
    }

    fn bob(&self) -> ContainerShareRecipient<'_> {
        ContainerShareRecipient::User {
            target: &self.bob.target,
            access_level: "read",
        }
    }

    fn team(&self) -> ContainerShareRecipient<'_> {
        ContainerShareRecipient::Group {
            policy: &self.team,
            access_level: "read",
        }
    }

    fn share(
        &self,
        recipient: &ContainerShareRecipient<'_>,
        checkpoints: &RecipientCheckpoints,
    ) -> Result<(), SyncError> {
        build_container_share_plan(
            &PureRustBulkCrypto,
            &mut SplitMixRng(4),
            &crate::sync::mutations::ContainerSharePlanInput {
                projection: crate::sync::mutations::ContainerProjectionWire::from_wire(
                    &self.folder,
                ),
                recipient,
                author: &self.alice.author,
                caller_keys: &self.alice.caller_keys(),
                group_policies: &StringMap::new(),
                checkpoints,
                known_keks: &StringMap::new(),
                signed_at: NOW,
            },
        )
        .map(drop)
    }

    /// Gives the folder a new key once it is shared with `recipient`.
    fn rekey(
        &self,
        recipient: &ContainerShareRecipient<'_>,
        checkpoints: &RecipientCheckpoints,
    ) -> Result<(), SyncError> {
        let rng = &mut SplitMixRng(5);
        let (shared, _) = share_container_to(rng, &self.folder, &self.alice, recipient, NOW);
        let users = [&self.alice, &self.bob].map(|user| user.target.clone());
        build_container_rekey_plan(
            &PureRustBulkCrypto,
            rng,
            &ContainerRotationPlanInput {
                projection: &shared,
                keyring_entries_override: None,
                author: &self.alice.author,
                caller_keys: &self.alice.caller_keys(),
                user_targets: &StringMap::from(users.map(|user| (user.user_id.clone(), user))),
                group_policies: &StringMap::from([("team".to_owned(), self.team.clone())]),
                checkpoints,
                known_keks: &StringMap::new(),
                signed_at: NOW,
            },
        )
        .map(drop)
    }

    /// Makes a folder that the team may read.
    fn create(&self, checkpoints: &RecipientCheckpoints) -> Result<(), SyncError> {
        build_child_container_create_plan(
            &PureRustBulkCrypto,
            &mut SplitMixRng(6),
            &ChildContainerCreateInput {
                container_id: None,
                metadata_document_id: None,
                system_slot: None,
                parent_projection: &self.folder,
                initial_group_grants: &[(&self.team, "read")],
                author: &self.alice.author,
                caller_keys: &self.alice.caller_keys(),
                group_policies: &StringMap::new(),
                checkpoints,
                known_keks: &StringMap::new(),
                signed_at: NOW,
            },
        )
        .map(drop)
    }

    /// Bob's signed entry in a group's policy.
    fn member(&self) -> PrincipalProjectionEntry {
        let root = &self.bob.author.signer_public_key;
        build_projection_member(API, "bob", "member", root, &self.bob.target.public_key).unwrap()
    }

    /// Wraps a group's key for Bob.
    fn enrol(&self, checkpoints: &RecipientCheckpoints) -> Result<(), SyncError> {
        self.enrol_as(&[self.member()], checkpoints)
    }

    fn enrol_as(
        &self,
        members: &[PrincipalProjectionEntry],
        checkpoints: &RecipientCheckpoints,
    ) -> Result<(), SyncError> {
        let target = &self.bob.target;
        let target = MemberEncryptionTarget {
            user_id: target.user_id.clone(),
            user_device_state_hash: target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(target.user_key_epoch),
            public_key: target.public_key.clone(),
        };
        let secret = &self.alice.kem_sk;
        let rng = &mut SplitMixRng(7);
        wrap_principal_secret_for_members(rng, secret, members, &[target], checkpoints).map(drop)
    }

    /// The checkpoints of a device that has read Bob's devices and the team. They
    /// have changed since, if `newer` says so.
    fn verified(&self, newer: bool) -> RecipientCheckpoints {
        let dir = TempTestDir::new("recipients");
        let mut storage = self.database(&dir, newer);
        RecipientCheckpoints::load_with_identities(&mut storage).unwrap()
    }

    fn database(&self, dir: &TempTestDir, newer: bool) -> NativeSqliteConnection {
        let mut storage = open_chacha_db(dir, "client.db", 7);
        let state = |held: &str| {
            let (version, hash) = if newer {
                (2, "e".repeat(64))
            } else {
                (1, held.to_owned())
            };
            (version, hash)
        };
        let (version, state_hash) = state(&self.bob.target.user_device_state_hash);
        let keys = [
            &self.bob.author.signer_public_key,
            &self.bob.target.public_key,
        ];
        let [signing_key, recovery_key] = keys.map(|key| encode_canonical_base64(key));
        let [signing_key_fingerprint, recovery_key_fingerprint] =
            keys.map(|key| hex_lower(&sha256_bytes(key)));
        let pin = TrustedUserIdentityPin {
            identity_trust_domain: API.to_owned(),
            user_id: "bob".to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: signing_key,
            signing_key_fingerprint: signing_key_fingerprint.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: recovery_key,
            encapsulation_key_fingerprint: recovery_key_fingerprint.clone(),
            first_seen_at: NOW.to_owned(),
            provenance: IdentityPinProvenance::Observed,
        };
        let _ = upsert_trusted_user_identity_pin(&mut storage, &pin).unwrap();
        let bob = UserDeviceChainCheckpoint {
            identity_trust_domain: API.to_owned(),
            user_id: "bob".to_owned(),
            root_signing_key_fingerprint: signing_key_fingerprint,
            root_recovery_key_fingerprint: recovery_key_fingerprint,
            version,
            state_hash,
            updated_at: NOW.to_owned(),
        };
        let _ = advance_user_device_chain_checkpoint(&mut storage, &bob).unwrap();
        let (version, hash) = state(&self.team.state_hash);
        let _ = advance_principal_policy_checkpoint(
            &mut storage,
            "group",
            "team",
            "org-1",
            version,
            &hash,
            NOW,
        )
        .unwrap();
        storage
    }
}

/// A policy's key goes to the devices of the identity that the signed entry names.
#[test]
fn a_member_gets_a_key_only_as_the_identity_that_the_policy_names() {
    let world = World::new();
    let (member, seen) = (world.member(), world.verified(false));
    let another = PrincipalProjectionEntry {
        identity_bundle_fingerprint: "a".repeat(64),
        ..member.clone()
    };
    let somebody = PrincipalProjectionEntry {
        user_id: "carol".to_owned(),
        ..member.clone()
    };
    assert!(
        world
            .enrol_as(&[somebody.clone(), member.clone()], &seen)
            .is_ok()
    );

    let refused = world.enrol_as(&[another], &seen).unwrap_err();
    assert!(
        matches!(&refused, SyncError::Keying(refusal) if matches!(
            refusal.kind,
            KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
        )),
        "{refused}"
    );
    assert!(refused.to_string().contains("user bob"), "{refused}");
    let refused = world.enrol_as(&[somebody], &seen).unwrap_err();
    assert!(
        refused.to_string().contains("a member of the policy"),
        "{refused}"
    );

    // Whoever loads no identities, or knows none for Bob's devices, wraps nothing.
    let dir = TempTestDir::new("recipients-unread");
    let unread = RecipientCheckpoints::load(&mut world.database(&dir, false)).unwrap();
    let refused = world
        .enrol_as(std::slice::from_ref(&member), &unread)
        .unwrap_err();
    assert!(refused.to_string().contains("not loaded"), "{refused}");
    let dir = TempTestDir::new("recipients-empty");
    let mut empty = open_chacha_db(&dir, "client.db", 7);
    let nobody = RecipientCheckpoints::load_with_identities(&mut empty).unwrap();
    let refused = world.enrol_as(&[member], &nobody).unwrap_err();
    assert!(matches!(refused, SyncError::Protocol(_)), "{refused}");
    assert!(refused.to_string().contains("user bob"), "{refused}");
}

#[test]
fn no_key_is_wrapped_for_an_older_state_than_the_one_verified() {
    type Wrap = fn(&World, &RecipientCheckpoints) -> Result<(), SyncError>;
    let bob = || Recipient::User("bob".to_owned());
    let team = || Recipient::Group("team".to_owned());
    let wraps: [(&str, Recipient, Wrap); 6] = [
        ("share with a user", bob(), |w, seen| {
            w.share(&w.bob(), seen)
        }),
        ("share with a group", team(), |w, seen| {
            w.share(&w.team(), seen)
        }),
        ("rekey for a user", bob(), |w, seen| w.rekey(&w.bob(), seen)),
        ("rekey for a group", team(), |w, seen| {
            w.rekey(&w.team(), seen)
        }),
        ("create for a group", team(), |w, seen| w.create(seen)),
        ("enrol a user", bob(), |w, seen| w.enrol(seen)),
    ];
    let world = World::new();
    let [nothing, same, newer] = [
        RecipientCheckpoints::none(),
        world.verified(false),
        world.verified(true),
    ];
    for (name, recipient, wrap) in wraps {
        for seen in [&nothing, &same] {
            let wrapped = wrap(&world, seen);
            assert!(wrapped.is_ok(), "{name}: {wrapped:?}");
        }
        let refused = wrap(&world, &newer);
        assert!(
            matches!(&refused, Err(SyncError::RecipientBehind(who)) if *who == recipient),
            "{name}: {refused:?}"
        );
        // The page tries again when an error says "stale".
        assert!(refused.unwrap_err().to_string().contains("stale"), "{name}");
    }
}

/// The server could sign nothing, but it could choose between two states that an
/// administrator signed as the same version.
#[test]
fn another_state_of_the_verified_version_counts_as_older() {
    let world = World::new();
    let verified = world.verified(false);
    let other = GroupPrincipalPolicyRef {
        state_hash: "e".repeat(64),
        ..world.team.clone()
    };
    assert!(verified.check_group(&world.team).is_ok());
    assert!(verified.check_group(&other).is_err());
    let newer = GroupPrincipalPolicyRef {
        version: 2,
        ..other
    };
    assert!(verified.check_group(&newer).is_ok());
}

/// Whom the server names is not proved to be anybody. An identity link proves the
/// identity that it names, and no other.
#[test]
fn only_an_identity_link_proves_who_somebody_is() {
    let world = World::new();
    let dir = TempTestDir::new("proved");
    let mut storage = world.database(&dir, false);
    let [bob, alice] = [&world.bob, &world.alice].map(|person| {
        let (signing, recovery) = (&person.author.signer_public_key, &person.target.public_key);
        user_identity_bundle_fingerprint(API, "bob", signing, recovery)
    });
    let observed = RecipientCheckpoints::load_with_identities(&mut storage).unwrap();
    assert!(!observed.has_proved("bob", &bob));

    let pin = get_trusted_user_identity_pin(&mut storage, API, "bob").unwrap();
    let pin = TrustedUserIdentityPin {
        provenance: IdentityPinProvenance::Link,
        ..pin.unwrap()
    };
    let _ = upsert_trusted_user_identity_pin(&mut storage, &pin).unwrap();
    let linked = RecipientCheckpoints::load_with_identities(&mut storage).unwrap();
    assert!(linked.has_proved("bob", &bob));
    assert!(!linked.has_proved("bob", &alice));
    assert!(!linked.has_proved("alice", &bob));
    let without_identities = RecipientCheckpoints::load(&mut storage).unwrap();
    assert!(!without_identities.has_proved("bob", &bob));
}

/// Two reads of one group can finish in either order.
#[test]
fn the_newer_of_two_states_of_a_group_wins() {
    let (older, ..) = make_group_policy(&mut TestRng(3), "team", &["alice", "bob"]);
    let newer = GroupPrincipalPolicyRef {
        version: 2,
        state_hash: "e".repeat(64),
        member_user_ids: vec!["alice".to_owned()],
        ..older.clone()
    };
    for merged in [
        older.clone().merged_with(newer.clone()),
        newer.clone().merged_with(older.clone()),
    ] {
        assert_eq!((merged.version, &merged.state_hash), (2, &newer.state_hash));
        assert_eq!(merged.member_user_ids, ["alice"]);
        // What was signed under the older state can still be read.
        let [known] = merged.historical_heads.as_slice() else {
            panic!("{:?}", merged.historical_heads);
        };
        assert_eq!((known.version, &known.state_hash), (1, &older.state_hash));
        assert_eq!(known.member_user_ids, older.member_user_ids);
        assert_eq!(merged.clone().merged_with(older.clone()), merged);
    }
}
