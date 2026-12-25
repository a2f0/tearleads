//! A backup says how far another device had read a group. This device compares that with
//! the history that it reads, and is not stopped by it.

use tearleads_client::repos::restored_checkpoints::{
    RESTORED_CHECKPOINT_CONTRADICTED, RestoredCheckpoint, list_restored_checkpoints,
    replace_restored_checkpoints,
};

use super::*;
use crate::admin::policy_history::PolicyHistoryReadStep;
use crate::backup::pipeline::{export_local_backup, restore_local_backup};
use crate::backup::{BackupSourceMetadata, ExportLocalBackupOptions, RestoreLocalBackupOptions};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};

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

/// The device reads the whole history of a group, so it finds the state that the file
/// names even if the group has moved on.
#[test]
fn a_later_state_shows_whether_the_file_was_right() {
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
        install.restored_with(2, &hash);
        assert_eq!(install.open_claims(), 1);

        let read = install.load_for_the_sync(MEMBER_GRP);
        assert!(read.is_ok(), "{read:?}");
        assert_eq!(install.checkpoint(MEMBER_GRP), Some(3));
        assert_eq!(install.contradictions(MEMBER_GRP), found, "{is_right}");
        assert_eq!(install.open_claims(), 0, "{is_right}");
    }
}

/// The history of an organization names older states of its groups as well. That says
/// nothing about how far the server is. Its newest directory does.
#[test]
fn a_state_that_is_asked_for_by_name_is_not_behind_a_file() {
    let mut install = Install::new("group-restored-named", MEMBER_GRP);
    let second = install.add(&[CAROL]);
    install.restored_with(9, &"ab".repeat(32));

    let hash = second.head.state_hash.clone();
    let mut named = PolicyHistoryReadStep::new(install.history_up_to(hash, MEMBER_GRP, false));
    let mut client = authed_mock_client(&mut install.server, &CLOCK);
    let read = run_verified_read(&mut named, &mut install.db, &mut client, NOW_ISO);
    assert_eq!(read.unwrap().head.version, 2);
    assert_eq!(install.contradictions(MEMBER_GRP), Vec::<String>::new());
    assert_eq!(install.open_claims(), 1);

    install.name_in_the_directory(&second);
    let read = install.load_for_the_sync(MEMBER_GRP);
    assert!(read.is_ok(), "{read:?}");
    assert_eq!(install.contradictions(MEMBER_GRP), ["rollback"]);
    assert_eq!(install.open_claims(), 0);
}
