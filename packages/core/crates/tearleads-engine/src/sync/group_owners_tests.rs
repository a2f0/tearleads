//! Changes to folders of a group whose policy this device has not read. The server
//! sends a folder without the policies of its groups.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest};
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin_roster_vouching_fixtures::{MEMBER_GRP, ORG_ID};
use crate::blobs::PureRustBulkCrypto;
use crate::sync_container_query_helpers::{share_container_to, share_container_with_writer};
use crate::sync_container_stale_projection_helpers::{
    NOW, Op, Sent, World, assert_refused, folder_in, run,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_group_policy,
};
use crate::test_support::TestRng;

use super::SyncError;
use super::mutations::{
    ChildContainerCreateInput, ContainerShareRecipient, GroupPrincipalPolicyRef,
    build_child_container_create_plan, share_container,
};
use super::organization_admins_folder_fixtures::urls;
use super::organization_admins_other_org_tests::{read_together, two_organizations};
use super::organization_admins_tests::{FOLDER, Install, group_ref};
use super::projections_wire::HeldProjectionCitations;
use super::recipient_checkpoints::RecipientCheckpoints;
use super::step_recipient_refresh::MutationPorts;
use super::step_recipient_refresh_fixtures::{CLOCK, Repaired, cites_an_older_group};

const TEAM: &str = "grp-team";
const ORG: &str = "org-1";
const OTHER_ORG: &str = "org-2";

/// Alice's device, which has no policy of the group and has verified no folder.
struct Shared {
    world: World,
    /// Alice shared it with the group. Bob is in the group.
    folder: Value,
    /// In `folder`. Alice shared it with Bob.
    inner: Value,
    /// In `folder`. Bob made it, and may do so only through the group.
    bobs: Value,
    /// In a folder that is shared with no group.
    outer: Value,
    team: GroupPrincipalPolicyRef,
}

impl Shared {
    fn new() -> Self {
        let world = World::new();
        let (alice, bob) = (&world.alice, &world.bob);
        let (team, secret_key, epoch_id) = make_group_policy(&mut TestRng(31), TEAM, &["bob"]);
        let recipient = ContainerShareRecipient::Group {
            policy: &team,
            access_level: "write",
        };
        let rng = &mut SplitMixRng(32);
        let parent = &world.other.writer_projection;
        let (folder, _) = share_container_to(rng, parent, alice, &recipient, NOW);
        let inner = folder_in(rng, &folder, "ctr-inner", alice);
        let (inner, _) = share_container_with_writer(rng, &inner, alice, bob, NOW);
        let outer = folder_in(rng, &world.root.writer_projection, "ctr-outer", alice);

        let mut caller_keys = bob.caller_keys();
        let _ = caller_keys
            .group_secret_keys_by_epoch_id
            .insert(epoch_id, secret_key);
        let bobs = build_child_container_create_plan(
            &PureRustBulkCrypto,
            rng,
            &ChildContainerCreateInput {
                container_id: Some("ctr-bobs"),
                metadata_document_id: Some("meta-bobs"),
                system_slot: None,
                parent_projection: &folder,
                initial_group_grants: &[],
                author: &bob.author,
                caller_keys: &caller_keys,
                group_policies: &StringMap::from([(TEAM.to_owned(), team.clone())]),
                known_keks: &StringMap::new(),
                signed_at: NOW,
                checkpoints: &RecipientCheckpoints::none(),
            },
        )
        .unwrap()
        .writer_projection;
        Self {
            world,
            folder,
            inner,
            bobs,
            outer,
            team,
        }
    }

    /// The operation holds the group's policy, as another read left it.
    fn hold_the_policy(&mut self) {
        let policy = self.team.clone();
        let _ = self.world.groups.insert(TEAM.to_owned(), policy);
    }

    fn verified_for(&mut self, organization_id: &str) {
        let db = &mut self.world.db;
        let _ = pin_principal_policy_owner(db, "group", TEAM, organization_id).unwrap();
    }

    /// Makes every change that the app offers in the folders. The server fails each
    /// request, so none changes what the next one starts from.
    fn change_everything(&mut self) -> Vec<(&'static str, Sent)> {
        let world = &mut self.world;
        let (folder, inner) = (&self.folder, &self.inner);
        let elsewhere = &world.root.writer_projection.clone();
        [
            ("share", Op::Share(folder)),
            ("share a folder in it", Op::Share(inner)),
            ("create a folder in it", Op::Create(folder)),
            ("move a folder out", Op::Move(inner, elsewhere)),
            ("move a folder in", Op::Move(&self.outer, folder)),
            ("revoke", Op::Revoke(inner)),
            ("rekey", Op::Rekey(inner)),
        ]
        .map(|(name, op)| (name, run(world, op, &[], None)))
        .into()
    }

    fn assert_all_sent(&mut self) {
        for (name, sent) in self.change_everything() {
            assert_eq!(sent.writes.len(), 1, "{name}: {:?}", sent.result);
        }
    }

    fn assert_all_refused(&mut self) {
        for (name, sent) in self.change_everything() {
            assert!(sent.writes.is_empty(), "{name}");
            let Err(SyncError::Keying(refusal)) = &sent.result else {
                panic!("{name}: {:?}", sent.result);
            };
            let reason = format!("group {TEAM} was not verified as one of organization {ORG}");
            assert!(refusal.message.contains(&reason), "{name}: {refusal:?}");
        }
    }
}

/// Alice signs in on a new device, opens a folder, and changes it at once.
#[test]
fn a_new_device_can_change_a_folder_of_a_group_that_it_has_not_read() {
    Shared::new().assert_all_sent();
}

/// Whoever holds the policy could wrap a key for the group, whose it may be.
#[test]
fn a_policy_is_not_used_before_its_organization_is_known() {
    let mut shared = Shared::new();
    shared.hold_the_policy();
    shared.assert_all_refused();
    shared.verified_for(ORG);
    shared.assert_all_sent();
}

#[test]
fn a_folder_names_no_group_of_another_organization() {
    for held in [false, true] {
        let mut shared = Shared::new();
        if held {
            shared.hold_the_policy();
        }
        shared.verified_for(OTHER_ORG);
        shared.assert_all_refused();
    }
}

/// Nothing shows that Bob may sign for the folder until the group's policy does.
#[test]
fn a_member_signs_for_nobody_who_has_not_read_the_group() {
    let mut shared = Shared::new();
    let bobs = shared.bobs.clone();
    for op in [Op::Share(&bobs), Op::Create(&bobs), Op::Rekey(&bobs)] {
        let sent = run(&mut shared.world, op, &[], None);
        assert!(sent.writes.is_empty(), "{op:?}");
        let code = KeyingVerificationCode::Unauthorized;
        assert_refused(&format!("{op:?}"), sent.result, code);
    }
    shared.hold_the_policy();
    shared.verified_for(ORG);
    let sent = run(&mut shared.world, Op::Create(&bobs), &[], None);
    assert_eq!(sent.writes.len(), 1, "{:?}", sent.result);
}

impl Install {
    /// Alice shares her folder with Carol. The server refuses that, as the group
    /// has a newer state, and answers every read.
    fn share_the_folder(&mut self) -> Repaired {
        let folder = self.folder.current.clone();
        let carol = UserActor::new(&mut TestRng(85), ORG_ID, "carol", "dev-c");
        let recipient = ContainerShareRecipient::User {
            target: &carol.target,
            access_level: "read",
        };
        let newer = group_ref(&self.server, MEMBER_GRP);
        let server = &mut self.server;
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.method == HttpMethod::Get {
                server.send(request).unwrap()
            } else {
                cites_an_older_group(&newer)
            }
        });
        let mut ports = MutationPorts {
            exec: &mut self.lane,
            storage: &mut self.db,
            client: &mut authed_mock_client(&mut http, &CLOCK),
            crypto: &PureRustBulkCrypto,
            rng: &mut SplitMixRng(9),
            held: &mut HeldProjectionCitations::default(),
        };
        let result = ports.retry_with_current(SIGNED_AT, |ports| {
            share_container(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
                FOLDER,
                folder.clone(),
                &recipient,
                None,
                &ports.exec.mutation_context(SIGNED_AT),
                &mut StringMap::new(),
            )
            .map(drop)
        });
        Repaired::new(http.requests, result)
    }
}

/// The server's refusal names a group that the device has not read, which does not
/// make it read the group. Once it holds Eve's policy of it, the folder is refused.
#[test]
fn every_attempt_to_share_checks_the_groups_again() {
    let (mut install, eves) = two_organizations("other-org-attempts");
    let first = install.share_the_folder();
    assert_eq!((first.writes.len(), first.reads.len()), (1, 0));
    assert!(install.lane.group_policies().is_empty());

    read_together(&mut install, &[&eves], 0).unwrap();
    assert!(install.lane.group_policies().contains_key(MEMBER_GRP));
    let second = install.share_the_folder();
    assert!(second.writes.is_empty(), "{:?}", urls(&second.writes));
    let code = KeyingVerificationCode::Unauthorized;
    assert_refused("share", second.result, code);
}
