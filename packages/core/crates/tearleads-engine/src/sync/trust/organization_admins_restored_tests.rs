//! A backup says how far another device had read a group. This device compares that with
//! the history that it reads, and is not stopped by it.

use serde_json::json;
use tearleads_client::repos::restored_checkpoints::{
    RESTORED_CHECKPOINT_CONTRADICTED, RestoredCheckpoint, list_restored_checkpoints,
    replace_restored_checkpoints,
};
use tearleads_core::canonical::StringMap;

use super::*;
use crate::admin::policy_history::PolicyHistoryReadStep;
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::principal_sync::{
    PrincipalPolicySyncOutcome, PrincipalPolicySyncRequest, sync_principal_policy,
};
use crate::sync::runner::executor_principals::{
    StagedGroupPolicyWarmup, StagedPolicyCheckpoint, persist_warmed_group_policies,
};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::organization_admins::VerifiedPolicyBundleRef;
use crate::sync::vouched_users::VouchedUsers;

impl Install {
    /// The restored file had `group` at `version`, with this `hash`.
    fn restored_with(&mut self, version: i64, hash: &str) {
        let row = RestoredCheckpoint {
            object_kind: "group".to_owned(),
            object_id: self.group.to_owned(),
            organization_id: ORG_ID.to_owned(),
            position: version,
            hash: hash.to_owned(),
        };
        replace_restored_checkpoints(&mut self.db, &[row]).unwrap();
    }

    /// The incidents about what a file said of `group`.
    fn contradictions(&mut self, group: &str) -> Vec<String> {
        let incidents = list_security_incidents(&mut self.db, 10).unwrap();
        incidents
            .into_iter()
            .filter(|it| it.operation == RESTORED_CHECKPOINT_CONTRADICTED)
            .filter(|it| it.object_id.as_deref() == Some(group))
            .map(|it| it.code)
            .collect()
    }

    /// What a file still says that has not been compared.
    fn open_claims(&mut self) -> usize {
        list_restored_checkpoints(&mut self.db, "group", self.group)
            .unwrap()
            .len()
    }
}

impl Install {
    /// Reads the group up to the state with `hash`. Returns the version of that.
    fn read_named(&mut self, hash: &str) -> u64 {
        let read = self.history_up_to(hash.to_owned(), self.group, false);
        let mut named = PolicyHistoryReadStep::new(read);
        let mut client = authed_mock_client(&mut self.server, &CLOCK);
        let read = run_verified_read(&mut named, &mut self.db, &mut client, NOW_ISO);
        read.unwrap().head.version
    }
}

/// The backup leaves the state out. That it had read the group further than the server
/// has it refuses nothing, so the real group can be read again.
#[test]
fn a_backup_of_a_forged_state_gives_nobody_a_key() {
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
            &mut TestRng(14),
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
        assert_eq!(install.checkpoint(group), None);
        let read = install.load_for_the_sync(group);
        assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");
        install.assert_nobody_gets_a_key_by_the_forgery();
        assert_eq!(install.checkpoint(FOREIGN), None);

        install
            .server
            .register_policy("group", group, &[&install.held]);
        let read = install.load_for_the_sync(group);
        assert!(read.is_ok(), "{read:?}");
        assert_eq!(install.checkpoint(group), Some(1));
        assert_eq!(install.contradictions(group), ["rollback"]);
        assert_eq!(install.open_claims(), 0);
    }
}

/// The ways in which this device reads a group.
#[derive(Clone, Copy, Debug)]
enum Reader {
    Page,
    Sync,
    /// The command line.
    Alone,
}

impl Install {
    fn read_group_with(&mut self, reader: Reader) {
        match reader {
            Reader::Page => drop(self.load_for_the_sync(self.group).unwrap()),
            Reader::Sync => self.read_folder(),
            Reader::Alone => {
                let read = self.history_up_to(String::new(), self.group, false);
                let request = PrincipalPolicySyncRequest {
                    organization_id: ORG_ID,
                    principal_type: "group",
                    principal_id: self.group,
                    signers: &read.signers,
                    expected_reference: None,
                    now_iso: NOW_ISO,
                };
                let mut client = authed_mock_client(&mut self.server, &CLOCK);
                let _ = sync_principal_policy(&mut self.db, &mut client, &request).unwrap();
            }
        }
    }
}

/// Each of them verifies the whole history of the group, so it finds the state that the
/// file names even if the group has moved on.
#[test]
fn a_later_state_shows_whether_the_file_was_right() {
    for reader in [Reader::Page, Reader::Sync, Reader::Alone] {
        for (is_right, found) in [(true, vec![]), (false, vec!["equivocation".to_owned()])] {
            let mut install = Install::new("group-restored-history", MEMBER_GRP);
            let third = install.add(&[CAROL, DAVE]);
            let second = third.request_json["state"]["prevStateHash"].as_str();
            let hash = if is_right {
                second.unwrap().to_owned()
            } else {
                "ab".repeat(32)
            };
            install.name_in_the_directory(&third);
            install.on_a_new_device();
            install.restored_with(2, &hash);
            assert_eq!(install.open_claims(), 1);

            install.read_group_with(reader);
            assert_eq!(install.checkpoint(MEMBER_GRP), Some(3), "{reader:?}");
            let case = format!("{reader:?}, {is_right}");
            assert_eq!(install.contradictions(MEMBER_GRP), found, "{case}");
            assert_eq!(install.open_claims(), 0, "{case}");
        }
    }
}

/// `3.0` is the same number as `3` to the signature, so a server can write either. Sync
/// refuses such a history. The command line accepts it.
#[test]
fn a_server_hides_no_contradiction_by_how_it_writes_a_version() {
    let mut install = Install::new("group-restored-number", MEMBER_GRP);
    let fourth = install.add(&[CAROL, DAVE, EVE]);
    let path = format!("/principals/group/{MEMBER_GRP}/policy");
    let served = install.server.policies.get_mut(&path).unwrap();
    let third = &mut served["previousStates"][2]["state"]["version"];
    assert_eq!(*third, json!(3));
    *third = json!(3.0);
    install.name_in_the_directory(&fourth);
    install.on_a_new_device();
    install.restored_with(2, &"ab".repeat(32));

    install.read_group_with(Reader::Alone);
    assert_eq!(install.checkpoint(MEMBER_GRP), Some(4));
    assert_eq!(install.contradictions(MEMBER_GRP), ["equivocation"]);
    assert_eq!(install.open_claims(), 0);
}

/// The history of an organization names older states of its groups as well. That says
/// nothing about how far the server is. Its newest directory does.
#[test]
fn a_state_that_is_asked_for_by_name_is_not_behind_a_file() {
    let mut install = Install::new("group-restored-named", MEMBER_GRP);
    let second = install.add(&[CAROL]);
    install.restored_with(9, &"ab".repeat(32));

    assert_eq!(install.read_named(&second.head.state_hash), 2);
    assert_eq!(install.contradictions(MEMBER_GRP), Vec::<String>::new());
    assert_eq!(install.open_claims(), 1);

    install.name_in_the_directory(&second);
    let read = install.load_for_the_sync(MEMBER_GRP);
    assert!(read.is_ok(), "{read:?}");
    assert_eq!(install.contradictions(MEMBER_GRP), ["rollback"]);
    assert_eq!(install.open_claims(), 0);
}

/// Sync can take the state that a folder names out of the database. The server can have
/// later ones by then, so only a state that it has just sent counts as its newest.
#[test]
fn a_group_is_behind_a_file_only_if_the_server_has_just_sent_it() {
    let mut install = Install::new("group-restored-stored", MEMBER_GRP);
    let hash = install.held.head.state_hash.clone();
    for (is_served, found) in [(false, vec![]), (true, vec!["rollback".to_owned()])] {
        install.restored_with(9, &"ab".repeat(32));
        let mut staged = StagedGroupPolicyWarmup::default();
        let _ = staged.stage_checkpoint(StagedPolicyCheckpoint {
            principal_type: "group",
            principal_id: MEMBER_GRP.to_owned(),
            organization_id: ORG_ID.to_owned(),
            version: 1,
            state_hash: hash.clone(),
        });
        if is_served {
            let served = json!({ "currentState": { "stateHash": hash } });
            staged.note_newest(VerifiedPolicyBundleRef::from_verified_json(&served));
        }
        let nobody =
            VouchedUsers::compared(Some(ORG_ID), &[], &HeldPeople::default(), &StringMap::new());
        let (db, nobody) = (&mut install.db, nobody.unwrap());
        let _ = persist_warmed_group_policies(db, &mut staged, &nobody, NOW_ISO).unwrap();
        assert_eq!(install.contradictions(MEMBER_GRP), found, "{is_served}");
        assert_eq!(install.open_claims(), usize::from(!is_served));
    }

    install.on_a_new_device();
    install.restored_with(9, &"ab".repeat(32));
    install.read_folder();
    assert_eq!(install.contradictions(MEMBER_GRP), ["rollback"]);
    assert_eq!(install.open_claims(), 0);
}

/// Nothing is newer than the state that the server calls unchanged.
#[test]
fn a_state_that_is_unchanged_is_behind_a_file_that_names_a_later_one() {
    let mut install = Install::new("group-restored-unchanged", MEMBER_GRP);
    install.restored_with(9, &"ab".repeat(32));
    let head = json!({ "version": 1, "stateHash": install.held.head.state_hash });
    let answer = json_resp(200, &json!({ "unchanged": true, "head": head }));
    let mut http = ScriptedHttp::new(vec![answer]);
    let read = sync_principal_policy(
        &mut install.db,
        &mut authed_mock_client(&mut http, &CLOCK),
        &PrincipalPolicySyncRequest {
            organization_id: ORG_ID,
            principal_type: "group",
            principal_id: MEMBER_GRP,
            signers: &[],
            expected_reference: None,
            now_iso: NOW_ISO,
        },
    );
    let is_unchanged = matches!(read, Ok(PrincipalPolicySyncOutcome::Unchanged { .. }));
    assert!(is_unchanged, "{read:?}");
    assert_eq!(install.contradictions(MEMBER_GRP), ["rollback"]);
    assert_eq!(install.open_claims(), 0);
}
