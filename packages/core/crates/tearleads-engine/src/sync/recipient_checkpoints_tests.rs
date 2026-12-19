//! Every function that wraps a key for a user or a group refuses one that this
//! device has verified a newer state of. No caller can leave the check out.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_client::repos::identity_pins::{
    UserDeviceChainCheckpoint, advance_user_device_chain_checkpoint,
};
use tearleads_core::canonical::StringMap;

use crate::admin::policy_mutations::wrap_principal_secret_for_members;
use crate::admin::policy_types::MemberEncryptionTarget;
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::share_container_to;
use crate::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_group_policy, make_root_plan,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use super::SyncError;
use super::hex_lower;
use super::mutations::{
    ChildContainerCreateInput, ContainerRotationPlanInput, ContainerShareRecipient,
    GroupPrincipalPolicyRef, build_child_container_create_plan, build_container_rekey_plan,
    build_container_share_plan,
};
use super::recipient_checkpoints::{Recipient, RecipientCheckpoints};

const NOW: &str = "2026-04-01T00:00:00.000Z";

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
            &self.folder,
            recipient,
            &self.alice.author,
            &self.alice.caller_keys(),
            &StringMap::new(),
            checkpoints,
            &StringMap::new(),
            NOW,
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

    /// Wraps a group's key for Bob.
    fn enrol(&self, checkpoints: &RecipientCheckpoints) -> Result<(), SyncError> {
        let target = &self.bob.target;
        let target = MemberEncryptionTarget {
            user_id: target.user_id.clone(),
            user_device_state_hash: target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(target.user_key_epoch),
            public_key: target.public_key.clone(),
        };
        let secret = &self.alice.kem_sk;
        wrap_principal_secret_for_members(&mut SplitMixRng(7), secret, &[target], checkpoints)
            .map(drop)
    }

    /// The checkpoints of a device that has read Bob's devices and the team. They
    /// have changed since, if `newer` says so.
    fn verified(&self, newer: bool) -> RecipientCheckpoints {
        let dir = TempTestDir::new("recipients");
        let mut storage = open_chacha_db(&dir, "client.db", 7);
        let state = |held: &str| {
            let (version, hash) = if newer {
                (2, "e".repeat(64))
            } else {
                (1, held.to_owned())
            };
            (version, hash)
        };
        let (version, state_hash) = state(&self.bob.target.user_device_state_hash);
        let bob = UserDeviceChainCheckpoint {
            identity_trust_domain: "https://api.tearleads.test".to_owned(),
            user_id: "bob".to_owned(),
            root_signing_key_fingerprint: hex_lower(&[1; 32]),
            root_recovery_key_fingerprint: hex_lower(&[2; 32]),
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
        RecipientCheckpoints::load(&mut storage).unwrap()
    }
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
