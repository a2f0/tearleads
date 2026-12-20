//! The page loads a group's history to show its name or its members, and the
//! engine hands what it read to the running sync. The server lists the groups, so
//! it can list one that it made up as Admins.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::hash::sha256_bytes;

use crate::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
use crate::admin::policy_history_directory::{GroupHistory, GroupHistoryReadStep, GroupRole};
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, RemoveGroupMemberInput, build_remove_group_member_policy,
};
use crate::admin::policy_snapshot::group_policy_ref;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::admin::roster_vouching::RosterRecipientAdmission;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, CAROL, DAVE, EVE, MEMBER_GRP, NOW_ISO, ORG_ID, RosterUser, add_member, init_group,
    run_verify,
};
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::organization_admins_tests::{
    FOREIGN, Install, group_ref, opens, read_on_the_page, read_on_the_page_as, signed_from_outside,
};
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::verified_read::{is_rollback_refusal, run_verified_read};
use crate::sync::{SyncError, hex_lower};
use crate::sync_container_test_helpers::authed_mock_client;
use crate::test_support::{FixedClock, TestRng, open_chacha_db};

impl Install {
    /// Loads a group as the page does, at the state that the server lists. The
    /// keys are those of the people in its directory.
    pub(in crate::sync) fn load(
        &mut self,
        group: &str,
        with_eve: bool,
    ) -> Result<GroupHistory, SyncError> {
        let people = [Some(&self.founder), with_eve.then_some(&self.eve)];
        let signers = people.into_iter().flatten().map(|user| {
            let key = &user.root.signing_public_key;
            PrincipalPolicySignerKey {
                user_id: user.user_id.to_owned(),
                signing_key_fingerprint: hex_lower(&sha256_bytes(key)),
                signing_public_key: key.clone(),
            }
        });
        let listed = group_ref(&self.server, group).state_hash;
        let mut step = GroupHistoryReadStep::new(PolicyHistoryRead {
            organization_id: ORG_ID.to_owned(),
            principal_type: "group".to_owned(),
            principal_id: group.to_owned(),
            source: PolicyHistorySource::Principal {
                pinned_state_hash: Some(listed),
                stage_id: None,
            },
            signers: signers.collect(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: 1_775_100_000_000,
        });
        let mut client = authed_mock_client(&mut self.server, &CLOCK);
        run_verified_read(&mut step, &mut self.db, &mut client, NOW_ISO)
    }

    /// Loads a group, and gives it to the sync as the app does.
    fn load_for_the_sync(&mut self, group: &str) -> Result<GroupHistory, SyncError> {
        let loaded = self.load(group, true)?;
        let policy = group_policy_ref(&loaded.summary);
        self.lane.merge_group_policy(policy);
        Ok(loaded)
    }

    /// A device whose earlier version let the server say which group is Admins.
    /// It has stored the forged state as the newest one that it verified.
    fn with_the_forgery_stored(name: &str, group: &'static str) -> Self {
        let mut install = Self::new(name, group);
        install.read_folder();
        install.serve_the_forgery();
        let (db, server) = (&mut install.db, &mut install.server);
        let signers = [&install.founder, &install.eve];
        let foreign = read_on_the_page_as(db, server, &signers, ("group", FOREIGN), None).unwrap();
        let authority = foreign.external_authority();
        let group = ("group", group);
        let _ = read_on_the_page_as(db, server, &signers, group, Some(&authority)).unwrap();
        install.restart();
        install
    }

    /// Alice adds `people` one by one, and the server has every state she signed.
    fn add(&mut self, people: &[&'static str]) -> Rc<SignedPrincipalPolicyOutput> {
        let mut rng = TestRng(75);
        let alice = &self.founder;
        let mut states = vec![self.held.clone()];
        let people: Vec<_> = people
            .iter()
            .map(|id| RosterUser::create(&mut rng, id))
            .collect();
        for (index, added) in people.iter().enumerate() {
            let members = people[..index].iter().map(|user| (user, "member"));
            let members: Vec<_> = [(alice, "admin")].into_iter().chain(members).collect();
            let (signer, held) = (alice.root_signer(), &states[index]);
            let added = (added, "member");
            let next = add_member(&mut rng, &signer, held, &members, added, &alice.enc_sk);
            states.push(Rc::new(next));
        }
        let all: Vec<_> = states.iter().map(Rc::as_ref).collect();
        self.server.register_policy("group", self.group, &all);
        states.pop().unwrap()
    }

    /// The organization's policy names `next` as the group's state.
    fn name_in_the_directory(&mut self, next: &Rc<SignedPrincipalPolicyOutput>) {
        self.held = next.clone();
        let admins = if self.group == ADMIN_GRP {
            next.head.clone()
        } else {
            self.admins.head.clone()
        };
        let (alice, directory) = (&self.founder, self.directory.clone());
        let newest = self.next_directory(alice, &directory, &[alice], &admins);
        self.serve_directory(&[&directory, &newest]);
    }

    /// The stored state is refused, and the server opens nothing with its key.
    fn assert_the_stored_forgery_is_refused(&mut self) {
        let group = self.group;
        assert_eq!(self.checkpoint(group), Some(2));
        let document = self.document_in(&self.folder.current, 1);
        self.assert_false(group, group);
        let rekeyed = self.rekey_folder();
        let keys = self.folder_keys_the_server_opens(&rekeyed.writes);
        assert_eq!((keys.len(), opens(&keys, &document)), (0, false));
        assert!(rekeyed.result.is_err());
    }

    /// Loading `group` is refused because the stored policy of `at_fault` is false.
    fn assert_false(&mut self, group: &str, at_fault: &str) {
        let read = self.load_for_the_sync(group);
        assert!(
            matches!(
                &read,
                Err(SyncError::Repo(RepoError::FalseGroupPolicy { organization_id, group_id }))
                    if organization_id == ORG_ID && group_id == at_fault
            ),
            "{read:?}"
        );
    }
}

fn takes_no_state_from_a_foreign_group(name: &str, group: &'static str) {
    let mut install = Install::new(name, group);
    install.read_folder();
    let document = install.document_in(&install.folder.current, 1);
    install.serve_the_forgery();

    // The organization's policy names no such group, as after a deletion.
    let listed = install.load_for_the_sync(FOREIGN);
    assert!(matches!(listed, Err(SyncError::Protocol(_))), "{listed:?}");
    let read = install.load_for_the_sync(group);
    assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");

    let rekeyed = install.rekey_folder();
    let keys = install.folder_keys_the_server_opens(&rekeyed.writes);
    assert_eq!(
        (
            install.checkpoint(group),
            keys.len(),
            opens(&keys, &document)
        ),
        (Some(1), 0, false),
        "(checkpoint, folder keys the server opens, opens the document); {:?}",
        rekeyed.result
    );
    assert_eq!(install.checkpoint(FOREIGN), None);
}

#[test]
fn admins_loaded_by_the_page_take_no_state_from_a_foreign_group() {
    takes_no_state_from_a_foreign_group("group-authority-page-admins", ADMIN_GRP);
}

#[test]
fn members_loaded_by_the_page_take_no_state_from_a_foreign_group() {
    takes_no_state_from_a_foreign_group("group-authority-page-members", MEMBER_GRP);
}

#[test]
fn a_forged_state_that_an_earlier_version_stored_is_refused() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::with_the_forgery_stored("group-authority-page-stored", group);
        install.assert_the_stored_forgery_is_refused();
    }
}

#[test]
fn a_forged_state_from_a_restored_backup_is_refused() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::with_the_forgery_stored("group-authority-page-backup", group);
        let mut blobs = MemoryBlobStore::new();
        let backup = export_local_backup(
            &mut install.db,
            &mut blobs,
            &PureRustBulkCrypto,
            &mut TestRng(13),
            &ExportLocalBackupOptions {
                password: None,
                kdf_iterations: None,
                include_blobs: false,
                created_at: NOW_ISO,
                source: BackupSourceMetadata {
                    database_id: None,
                    signing_fingerprint: None,
                    user_agent: None,
                },
            },
        )
        .unwrap();
        install.db = open_chacha_db(&install.dir, "restored.db", 0x23);
        let _ = restore_local_backup(
            &mut install.db,
            &mut blobs,
            &PureRustBulkCrypto,
            &FixedClock(1_775_100_000_000),
            &backup.bytes,
            &RestoreLocalBackupOptions {
                password: None,
                trust_domain: None,
                now_iso: NOW_ISO,
            },
        )
        .unwrap();
        install.restart();
        install.assert_the_stored_forgery_is_refused();
    }
}

/// The real group goes on, and the server answers honestly. What it says does not
/// fit the stored state, which is this device's fault.
#[test]
fn a_stored_forgery_is_named_after_the_real_group_has_moved_on() {
    let mut install = Install::with_the_forgery_stored("group-authority-page-moved", MEMBER_GRP);
    let next = install.add(&[DAVE]);
    install.name_in_the_directory(&next);
    install.assert_false(MEMBER_GRP, MEMBER_GRP);
}

/// The server also founded an Admins group of its own under the real one's ID, and
/// the device had never seen the real one. Nobody is cited there.
#[test]
fn a_stored_group_with_another_founding_is_refused() {
    let mut install = Install::new("group-authority-page-founded", MEMBER_GRP);
    install.on_a_new_device();
    let eve = &install.eve;
    let founded = init_group(&mut TestRng(77), &eve.root_signer(), ADMIN_GRP, eve);
    install
        .server
        .register_policy("group", ADMIN_GRP, &[&founded]);
    let (db, server) = (&mut install.db, &mut install.server);
    let _ = read_on_the_page_as(db, server, &[eve], ("group", ADMIN_GRP), None).unwrap();
    let admins = install.admins.clone();
    install
        .server
        .register_policy("group", ADMIN_GRP, &[&admins]);

    // Both reads come upon it, and it is the group that the incident is about.
    for group in [ADMIN_GRP, MEMBER_GRP] {
        install.assert_false(group, ADMIN_GRP);
    }
}

/// A device that was off for a week lacks the state that the organization names by
/// then, and several before it. Nothing is wrong with that.
#[test]
fn a_device_that_is_states_behind_reads_on() {
    for (group, before) in [
        (ADMIN_GRP, "nothing"),
        (ADMIN_GRP, "organization"),
        (ADMIN_GRP, "organization, restart"),
        (MEMBER_GRP, "nothing"),
        (MEMBER_GRP, "organization"),
        (MEMBER_GRP, "organization, restart"),
    ] {
        let mut install = Install::new("group-authority-page-behind", group);
        install.read_folder();
        let newest = install.add(&[CAROL, DAVE, EVE]);
        install.name_in_the_directory(&newest);
        if before != "nothing" {
            let (db, server) = (&mut install.db, &mut install.server);
            let organization = ("organization", ORG_ID);
            read_on_the_page(db, server, &install.founder, organization);
        }
        if before.ends_with("restart") {
            install.restart();
        }
        assert_eq!(install.checkpoint(group), Some(1));

        let loaded = install.load_for_the_sync(group).unwrap();
        assert_eq!(loaded.summary.head.state_hash, newest.head.state_hash);
        assert_eq!(install.checkpoint(group), Some(4));
        let incidents = list_security_incidents(&mut install.db, 10).unwrap();
        assert!(incidents.is_empty(), "{group} {before}: {incidents:?}");
        // The sync goes on: the folder's new key is for the newest state at once.
        // This server shows the old folder again after that, so only an incident
        // about a group would be wrong.
        let rekeyed = install.rekey_folder();
        assert_eq!(rekeyed.cited(), [4], "{group} {before}");
        assert_eq!(install.reported(), [""; 0], "{group} {before}");
    }
}

/// What the server makes up now is its own fault, and not the device's, which has
/// only the older state.
#[test]
fn a_false_answer_to_a_device_that_is_behind_is_the_servers_fault() {
    let mut install = Install::new("group-authority-page-answer", MEMBER_GRP);
    install.read_folder();
    let next = install.add(&[DAVE]);
    let first = install.held.clone();
    install.name_in_the_directory(&next);
    let server = &mut install.server;
    server.register_user(&install.eve);
    server.register_policy("group", MEMBER_GRP, &[&first, &install.forged]);
    // Asked for the state that the organization names, it sends the forged one too.
    let named = &next.head.state_hash;
    server.pinned_policies.retain(|(_, hash), _| hash != named);

    let read = install.load_for_the_sync(MEMBER_GRP);
    assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");
    assert_eq!(install.checkpoint(MEMBER_GRP), Some(1));
}

/// A server that hides the organization's newest policy from a device that knows
/// the group's newest state. The device is not at fault.
#[test]
fn a_withheld_directory_is_the_servers_rollback() {
    for group in [ADMIN_GRP, MEMBER_GRP] {
        let mut install = Install::new("group-authority-page-withheld", group);
        let _ = install.add(&[DAVE]);
        let (db, server) = (&mut install.db, &mut install.server);
        let signers = [&install.founder];
        let _ = read_on_the_page_as(db, server, &signers, ("group", group), None).unwrap();
        let refused = install.load_for_the_sync(group).unwrap_err();
        assert!(is_rollback_refusal(&refused), "{refused:?}");
    }
}

/// Since the founding, an admin of the group itself has signed every state. The
/// device has a later one than the policy that it holds of the organization names.
#[test]
fn a_group_that_never_cited_anybody_is_read() {
    for (group, role) in [
        (ADMIN_GRP, GroupRole::Admins),
        (MEMBER_GRP, GroupRole::Members),
    ] {
        let mut install = Install::new("group-authority-page-uncited", group);
        let next = install.add(&[DAVE]);
        let (db, server) = (&mut install.db, &mut install.server);
        let signers = [&install.founder];
        let _ = read_on_the_page_as(db, server, &signers, ("group", group), None).unwrap();
        assert_eq!(install.checkpoint(group), Some(2));
        install.name_in_the_directory(&next);

        let loaded = install.load_for_the_sync(group).unwrap();
        assert_eq!(loaded.summary.head.state_hash, next.head.state_hash);
        assert_eq!(loaded.role, role);
    }
}

/// Eve was an admin of the organization when she added Dave, and has left since.
#[test]
fn what_a_former_admin_signed_stays_valid() {
    let mut install = Install::new("group-authority-page-former", MEMBER_GRP);
    let mut rng = TestRng(76);
    let dave = RosterUser::create(&mut rng, DAVE);
    let (alice, eve) = (&install.founder, &install.eve);
    let (founding, first) = (install.admins.clone(), install.held.clone());
    let with_eve = add_member(
        &mut rng,
        &alice.root_signer(),
        &founding,
        &[(alice, "admin")],
        (eve, "admin"),
        &alice.enc_sk,
    );
    let members = Rc::new(signed_from_outside(
        &first,
        alice,
        eve,
        &with_eve.head,
        &dave,
    ));
    let projection = vec![alice.projection("admin"), eve.projection("admin")];
    let without_eve = build_remove_group_member_policy(
        &mut rng,
        &alice.root_signer(),
        &RemoveGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &snapshot_from_output(&with_eve, projection, Vec::new()),
                external_authority: None,
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            removed_user_id: EVE,
            remaining_member_targets: &[alice.target()],
        },
    )
    .unwrap();
    install.held = members.clone();
    let alice = &install.founder;
    let directory = install.directory.clone();
    let newest = install.next_directory(alice, &directory, &[alice], &without_eve.head);
    install.serve_directory(&[&directory, &newest]);
    let server = &mut install.server;
    server.register_user(&install.eve);
    server.register_user(&dave);
    server.register_policy("group", ADMIN_GRP, &[&founding, &with_eve, &without_eve]);
    server.register_policy("group", MEMBER_GRP, &[&first, &members]);
    install.on_a_new_device();

    // The directory keeps the people who have left, and so their keys. Without
    // hers nothing is stored, and nobody is accused.
    let unknown = install.load(MEMBER_GRP, false).unwrap_err().to_string();
    assert!(
        unknown.contains("signer public key is unavailable"),
        "{unknown}"
    );
    assert_eq!(install.checkpoint(MEMBER_GRP), None);

    let loaded = install.load(MEMBER_GRP, true).unwrap();
    assert_eq!(loaded.summary.head.state_hash, members.head.state_hash);
    assert_eq!(loaded.role, GroupRole::Members);
    assert_eq!(install.checkpoint(ADMIN_GRP), Some(3));
}

/// Dave joined after this device last read the organization's policy, which it holds.
/// The list that the app asks from already has him.
#[test]
fn a_device_that_is_behind_finds_who_has_joined_since() {
    let mut install = Install::new("page-roster-behind", MEMBER_GRP);
    let alice = install.founder.pin(IdentityPinProvenance::Link);
    upsert_trusted_user_identity_pin(&mut install.db, &alice).unwrap();
    let joined = install.add(&[DAVE]);
    let dave = RosterUser::create(&mut TestRng(75), DAVE);
    install.server.register_user(&dave);
    install.server.requests.clear();
    let listed = Some(joined.head.state_hash.as_str());
    let (db, server) = (&mut install.db, &mut install.server);
    let found = run_verify(db, server, DAVE, Some(MEMBER_GRP), listed).unwrap();
    assert!(matches!(
        found,
        RosterRecipientAdmission::RosterVouched { .. }
    ));
    // What it holds is enough.
    let asked = install.server.requests.iter();
    let about = |path: &&String| path.starts_with("/principals/organization/");
    assert_eq!(asked.filter(about).count(), 0);
    assert!(install.reported().is_empty());
}
