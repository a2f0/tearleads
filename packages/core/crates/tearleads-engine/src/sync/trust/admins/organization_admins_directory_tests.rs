//! A device that has verified nothing of the organization yet, and a server that
//! picks or makes up the organization's policy as well.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::json;
use tearleads_client::repos::checkpoints::advance_principal_policy_checkpoint;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::policy_mutations::{
    OrgDirectorySuccessorInput, build_organization_directory_successor_policy,
};
use crate::admin::policy_types::{
    OrganizationAuthorityDescriptor, PrincipalHeadRef, SignedPrincipalPolicyOutput,
    parse_organization_authority_descriptor,
};
use crate::admin::tests::admin_policy_tests::snapshot_from_output;
use crate::admin::tests::admin_roster_vouching_fixtures::{
    ADMIN_GRP, DAVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, RosterUser, add_member,
};
use crate::test_support::{TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::runner::executor_principals::{StagedGroupPolicyWarmup, StagedPolicyCheckpoint};
use crate::sync::steps::policy::step_projection::ProjectionTarget;
use crate::sync::steps::policy::step_projection_codec::verify_and_filter_staged_batch;
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::organization_admins_folder_fixtures::CHILD;
use crate::sync::trust::organization_admins_other_org_tests::two_organizations;
use crate::sync::trust::organization_admins_tests::{
    FOLDER, FOREIGN, Install, actor, founded_by, group_ref, signed_from_outside,
};

pub(in crate::sync) const OTHER_ORG: &str = "77777777-7777-4777-8777-777777777777";

impl Install {
    /// Takes the database of a device that was just installed or paired.
    pub(in crate::sync) fn on_a_new_device(&mut self) {
        self.db = open_chacha_db(&self.dir, "new.db", 0x22);
        self.restart();
        self.server.requests.clear();
    }

    pub(in crate::sync) fn serve_directory(&mut self, states: &[&SignedPrincipalPolicyOutput]) {
        self.server.register_policy("organization", ORG_ID, states);
    }

    /// The newest real state of Members.
    fn members_head(&self) -> PrincipalHeadRef {
        if self.group == MEMBER_GRP {
            return self.held.head.clone();
        }
        let members = group_ref(&self.server, MEMBER_GRP);
        PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: members.principal_id,
            version: members.version,
            key_epoch: members.key_epoch,
            state_hash: members.state_hash,
            key_fingerprint: members.key_fingerprint,
        }
    }

    /// The policy that follows `current`, whose admins `before` are. It names
    /// `admins` as the Admins group and has Alice and Eve as its own admins.
    pub(in crate::sync) fn next_directory(
        &self,
        signer: &RosterUser,
        current: &SignedPrincipalPolicyOutput,
        before: &[&RosterUser],
        admins: &PrincipalHeadRef,
    ) -> SignedPrincipalPolicyOutput {
        let projection = before.iter().map(|it| it.projection("admin")).collect();
        let after = [&self.founder, &self.eve];
        build_organization_directory_successor_policy(
            &mut TestRng(72),
            &signer.root_signer(),
            &OrgDirectorySuccessorInput {
                current: &snapshot_from_output(current, projection, Vec::new()),
                next_descriptor: &OrganizationAuthorityDescriptor {
                    organization_id: ORG_ID.to_owned(),
                    admin_group_id: admins.principal_id.clone(),
                    member_group_id: MEMBER_GRP.to_owned(),
                    group_heads: vec![admins.clone(), self.members_head()],
                },
                admin_projection: &after.map(|it| it.projection("admin")),
                admin_targets: &after.map(RosterUser::target),
                signer_encryption_secret_key: None,
                signed_at: NOW_ISO,
            },
        )
        .unwrap()
    }

    /// Reads the folder, which must fail with a refusal of `refused` that says
    /// `reason`.
    fn assert_refused(&mut self, refused: &str, reason: &str) {
        let read = self.read_folder_while(|_, _| ());
        let Err(SyncError::Keying(refusal)) = &read else {
            panic!("expected a refusal that says {reason:?}: {read:?}");
        };
        assert!(refusal.message.contains(reason), "{refusal:?}");
        assert_eq!(self.checkpoint(self.group), None);
        assert_eq!(self.checkpoint(FOREIGN), None);
        assert_eq!(self.reported(), [refused]);
    }
}

#[test]
fn a_new_device_follows_no_citation_of_a_foreign_group() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::new("group-authority-new", group);
        install.on_a_new_device();
        install.serve_the_forgery();
        install.assert_refused(group, "but the organization's Admins group is 22222222");
    }
}

/// Eve founds a policy for the organization that names her group as Admins.
#[test]
fn a_new_device_refuses_a_directory_with_another_founder() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::new("group-authority-founder", group);
        install.on_a_new_device();
        install.serve_the_forgery();
        let directory = founded_by(
            &install.eve,
            ORG_ID,
            [&install.foreign.head, &install.held.head],
        );
        install.serve_directory(&[&directory]);
        install.assert_refused(group, &format!("group {group} was not founded by"));
    }
}

/// Eve is an admin of the organization, and its next policy, which she signs,
/// names a group of hers as Admins.
#[test]
fn a_new_device_refuses_an_admins_group_with_another_founder() {
    let mut install = Install::new("group-authority-admins-founder", MEMBER_GRP);
    install.on_a_new_device();
    install.serve_the_forgery();
    let founder = &install.founder;
    let second = install.next_directory(
        founder,
        &install.directory,
        &[founder],
        &install.admins.head,
    );
    let third = install.next_directory(
        &install.eve,
        &second,
        &[founder, &install.eve],
        &install.foreign.head,
    );
    let first = install.directory.clone();
    install.serve_directory(&[&first, &second, &third]);
    install.assert_refused(FOREIGN, &format!("group {FOREIGN} was not founded by"));
}

/// Alice has a second organization, where Eve is an admin. The server passes its
/// policy off as that of the first.
#[test]
fn a_new_device_refuses_the_directory_of_another_organization() {
    let (mut install, _) = two_organizations("group-authority-other-org");
    let server = &mut install.server;
    let path = |id: &str| format!("/principals/organization/{id}/policy");
    let other = server.policies[&path(OTHER_ORG)].clone();
    let _ = server.policies.insert(path(ORG_ID), other);
    install.assert_refused(ORG_ID, "is of another principal");
}

/// The Admins group's policy is signed as it should be, but says nothing about the
/// organization.
#[test]
fn a_new_device_refuses_a_group_in_place_of_the_directory() {
    let mut install = Install::new("group-authority-no-directory", MEMBER_GRP);
    install.on_a_new_device();
    install.serve_the_forgery();
    let policies = &mut install.server.policies;
    let admins = policies[&format!("/principals/group/{ADMIN_GRP}/policy")].clone();
    let path = format!("/principals/organization/{ORG_ID}/policy");
    let _ = policies.insert(path, admins);
    install.assert_refused(ORG_ID, "is of another principal");
}

/// Eve is an admin of the organization, and has added Dave to Members as one.
pub(in crate::sync) struct SignedByAnAdmin {
    pub(in crate::sync) install: Install,
    pub(in crate::sync) admins: Rc<SignedPrincipalPolicyOutput>,
    pub(in crate::sync) directory: Rc<SignedPrincipalPolicyOutput>,
}

impl SignedByAnAdmin {
    /// A new device, and a server that has the newest state of everything.
    pub(in crate::sync) fn new(name: &str) -> Self {
        let mut install = Install::new(name, MEMBER_GRP);
        install.on_a_new_device();
        let (alice, eve) = (&install.founder, &install.eve);
        let mut rng = TestRng(74);
        let dave = RosterUser::create(&mut rng, DAVE);
        let admins = add_member(
            &mut rng,
            &alice.root_signer(),
            &install.admins,
            &[(alice, "admin")],
            (eve, "admin"),
            &alice.enc_sk,
        );
        let members = signed_from_outside(&install.held, alice, eve, &admins.head, &dave);
        let directory = install.next_directory(alice, &install.directory, &[alice], &admins.head);
        let held = install.held.clone();
        install.server.register_user(&install.eve);
        install.server.register_user(&dave);
        install
            .server
            .register_policy("group", MEMBER_GRP, &[&held, &members]);
        let mut world = Self {
            install,
            admins: Rc::new(admins),
            directory: Rc::new(directory),
        };
        let (organization, group) = (world.organization(true), world.admins_group(true));
        organization(&mut world.install.server);
        group(&mut world.install.server);
        world
    }

    /// Makes the server answer with the organization's newest policy, or the first.
    fn organization(&self, newest: bool) -> impl Fn(&mut MockRosterHttp) + use<> {
        let (first, second) = (self.install.directory.clone(), self.directory.clone());
        move |server| {
            let states: [&SignedPrincipalPolicyOutput; 2] = [&first, &second];
            let count = if newest { 2 } else { 1 };
            server.register_policy("organization", ORG_ID, &states[..count]);
        }
    }

    /// The same for the Admins group.
    fn admins_group(&self, newest: bool) -> impl Fn(&mut MockRosterHttp) + use<> {
        let (first, second) = (self.install.admins.clone(), self.admins.clone());
        move |server| {
            let states: [&SignedPrincipalPolicyOutput; 2] = [&first, &second];
            let count = if newest { 2 } else { 1 };
            server.register_policy("group", ADMIN_GRP, &states[..count]);
        }
    }

    /// How often the server was asked for a policy.
    fn asked_for(&self, path: &str) -> usize {
        let asked = self.install.server.requests.iter();
        asked.filter(|url| url.contains(path)).count()
    }
}

#[test]
fn a_new_device_takes_a_state_that_an_admin_of_the_organization_signed() {
    let mut world = SignedByAnAdmin::new("group-authority-admin");
    world.install.read_folder();
    assert_eq!(world.install.checkpoint(MEMBER_GRP), Some(2));
    assert_eq!(world.install.checkpoint(ADMIN_GRP), Some(2));
    assert_eq!(world.asked_for("/principals/organization/"), 1);
}

/// Alice signed the policy for her organization, but it says that it is another's.
#[test]
fn a_new_device_refuses_a_directory_that_names_another_organization() {
    let mut world = SignedByAnAdmin::new("group-authority-misnamed");
    let install = &mut world.install;
    let [misnamed, named] = [OTHER_ORG, ORG_ID].map(|organization_id| {
        let descriptor = OrganizationAuthorityDescriptor {
            organization_id: organization_id.to_owned(),
            admin_group_id: ADMIN_GRP.to_owned(),
            member_group_id: MEMBER_GRP.to_owned(),
            group_heads: vec![world.admins.head.clone(), install.held.head.clone()],
        };
        install.sign_directory(&descriptor, None)
    });
    install.serve_directory(&[&misnamed]);
    install.assert_refused(ORG_ID, "is of another principal");
    install.serve_directory(&[&named]);
    install.read_folder();
}

/// Alice signed the policy for her organization, but its directory says that it is
/// another's. The states it names say nothing about the groups of this one.
#[test]
fn a_directory_of_another_organization_is_not_taken_for_an_outdated_one() {
    let mut install = Install::new("page-misnamed", MEMBER_GRP);
    let (db, hash) = (&mut install.db, "2".repeat(64));
    let newer = advance_principal_policy_checkpoint;
    let _ = newer(db, "group", MEMBER_GRP, ORG_ID, 2, &hash, NOW_ISO).unwrap();
    let directory = install.directory.clone();
    let payload = &directory.request_json["encryptedPayload"]["ciphertext"];
    let mut misnamed = parse_organization_authority_descriptor(payload.as_str().unwrap()).unwrap();
    FOREIGN.clone_into(&mut misnamed.organization_id);
    let next = install.sign_directory(&misnamed, Some(&directory.head.state_hash));
    install.serve_directory(&[&directory, &next]);
    let refused = install.load(MEMBER_GRP, false).map(|_| ()).unwrap_err();
    assert!(
        refused.to_string().contains("names another organization"),
        "{refused}"
    );
}

/// Someone who is in no group of the organization, as after a folder was shared
/// with them from it.
#[test]
fn someone_from_another_organization_takes_it_too() {
    let mut world = SignedByAnAdmin::new("group-authority-outsider");
    let mut outsider = actor(&RosterUser::create(&mut TestRng(75), DAVE));
    OTHER_ORG.clone_into(&mut outsider.author.organization_id);
    world.install.lane = lane_of(&outsider);
    world.install.read_folder();
    assert_eq!(world.install.checkpoint(MEMBER_GRP), Some(2));
}

/// The group changed between two answers, or one of them came from a replica
/// that is behind.
#[test]
fn an_outdated_answer_about_the_admins_is_read_again() {
    for organization_is_behind in [true, false] {
        let mut world = SignedByAnAdmin::new("group-authority-behind");
        if organization_is_behind {
            world.organization(false)(&mut world.install.server);
        } else {
            world.admins_group(false)(&mut world.install.server);
        }
        let catch_up = (world.organization(true), world.admins_group(true));
        let mut asked = 0;
        let read = world.install.read_folder_while(|server, url| {
            if url.contains("/principals/organization/") {
                asked += 1;
                if asked == 2 {
                    catch_up.0(server);
                    catch_up.1(server);
                }
            }
        });
        read.unwrap();
        assert_eq!(asked, 2, "organization is behind: {organization_is_behind}");
        assert_eq!(world.install.checkpoint(MEMBER_GRP), Some(2));
    }
}

#[test]
fn an_answer_that_stays_outdated_is_refused() {
    for (organization_is_behind, refused, reason) in [
        (
            true,
            MEMBER_GRP,
            "cites version 2 of Admins, but the organization records version 1",
        ),
        (false, ADMIN_GRP, "does not match referenced principal head"),
    ] {
        let mut world = SignedByAnAdmin::new("group-authority-stays-behind");
        if organization_is_behind {
            world.organization(false)(&mut world.install.server);
        } else {
            world.admins_group(false)(&mut world.install.server);
        }
        world.install.assert_refused(refused, reason);
        assert_eq!(world.asked_for("/principals/organization/"), 3);
    }
}

/// Sync is the only reader of the policy on a device whose user never opens the
/// organization page.
#[test]
fn a_device_remembers_the_directory_that_it_read() {
    let mut world = SignedByAnAdmin::new("group-authority-remembers");
    world.install.read_folder();
    let install = &mut world.install;
    let eve = &install.eve;
    let admins = &install.foreign.head;
    let made_up = founded_by(eve, ORG_ID, [admins, &install.held.head]);
    let second = install.next_directory(eve, &made_up, &[eve], admins);
    let first = install.directory.clone();
    for (served, code) in [
        (vec![&*first], KeyingVerificationCode::Rollback),
        (
            vec![&made_up, &second],
            KeyingVerificationCode::Equivocation,
        ),
    ] {
        install.serve_directory(&served);
        install.restart();
        let read = install.read_folder_while(|_, _| ());
        install.assert_refused_as(&read, code, ORG_ID);
    }
}

/// Replicas can answer in any order, so the second answer may be the older one.
#[test]
fn an_older_answer_does_not_replace_the_directory_that_was_read_before() {
    let mut world = SignedByAnAdmin::new("group-authority-order");
    world.admins_group(false)(&mut world.install.server);
    let older = world.organization(false);
    let newer = (world.organization(true), world.admins_group(true));
    let mut asked = 0;
    let read = world.install.read_folder_while(|server, url| {
        if url.contains("/principals/organization/") {
            asked += 1;
            if asked == 2 {
                older(server);
            } else if asked == 3 {
                newer.0(server);
                newer.1(server);
            }
        }
    });
    read.unwrap();
    assert_eq!(asked, 3);
    assert_eq!(world.install.checkpoint(MEMBER_GRP), Some(2));
}

/// The server adds a folder that nobody signed to an answer. That must not make
/// the device forget the directory, nor remember one that only this folder needs.
#[test]
fn a_rejected_second_folder_does_not_undo_the_directory() {
    let mut world = SignedByAnAdmin::new("group-authority-batch");
    world.install.read_folder();
    let folder = world.install.folder.current.clone();
    let target = ProjectionTarget::ContainerBatch {
        primary_id: FOLDER.to_owned(),
        extra_ids: vec![CHILD.to_owned()],
    };
    let install = &mut world.install;
    let (_, signers, _, groups, _) = install.lane.split_trust_mut();
    // Whether the group of the accepted folder needed the organization's policy.
    for (needed, expected) in [(true, vec![ORG_ID, MEMBER_GRP]), (false, vec![MEMBER_GRP])] {
        let mut staged = StagedGroupPolicyWarmup::default();
        for (principal_type, id) in [
            ("organization", ORG_ID),
            ("organization", OTHER_ORG),
            ("group", MEMBER_GRP),
            ("group", FOREIGN),
        ] {
            let _ = staged.stage_checkpoint(checkpoint_of(principal_type, id, 1, 'a'));
        }
        let of = if needed { MEMBER_GRP } else { FOREIGN };
        let parent = (of.to_owned(), ADMIN_GRP.to_owned());
        staged.authority_parents = tearleads_core::canonical::StringMap::from([parent]);
        let unsigned = vec![(CHILD.to_owned(), json!({}))];
        let accepted = verify_and_filter_staged_batch(
            &mut install.db,
            &target,
            crate::sync::ServedProjectionRef::from_wire(&folder),
            unsigned,
            &mut staged,
            signers,
            groups,
        );
        let accepted = accepted.unwrap().into_iter().map(|(id, _)| id);
        assert_eq!(Vec::from_iter(accepted), [""; 0]);
        let kept = staged.checkpoints.iter().map(|it| &*it.principal_id);
        assert_eq!(Vec::from_iter(kept), expected, "needed: {needed}");
    }
}

fn checkpoint_of(
    principal_type: &'static str,
    id: &str,
    version: i64,
    hash: char,
) -> StagedPolicyCheckpoint {
    StagedPolicyCheckpoint {
        principal_type,
        principal_id: id.to_owned(),
        organization_id: ORG_ID.to_owned(),
        version,
        state_hash: hash.to_string().repeat(64),
    }
}

/// Another operation may store the newest state first. An older one must not be
/// left then, but two states of one version must reach the commit, which refuses.
#[test]
fn only_the_newest_state_of_a_policy_is_staged() {
    let mut staged = StagedGroupPolicyWarmup::default();
    for (version, hash, is_newest) in [
        (1, 'a', true),
        (3, 'b', true),
        (3, 'b', true),
        (2, 'c', false),
        (3, 'd', true),
    ] {
        let state = checkpoint_of("group", MEMBER_GRP, version, hash);
        assert_eq!(staged.stage_checkpoint(state), is_newest, "{hash}");
    }
    let kept = staged
        .checkpoints
        .iter()
        .map(|it| (it.version, &it.state_hash[..1]));
    assert_eq!(Vec::from_iter(kept), [(3, "b"), (3, "d")]);
}
