//! A folder's name document is moved to another folder while its name is synced. Only a dishonest
//! server lets a writer do that. The copy that then arrives must not be used for anything.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use super::super::{DEVICE_ID, ORG_ID, TestActor, USER_ID};
use super::{
    KIND, NAME, NOT_THE_NAME, OTHER_FOLDER, asked_again, expect_untouched, give_to, read_pages,
    renamed_elsewhere,
};
use crate::sync::SyncError;
use crate::sync::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, ProjectionRefreshKind, PullFinishAction,
};
use crate::sync::step_doc_pull::DrainPullPagesStep;
use crate::sync::step_machine_repair_fixture::build_stale_ancestor_repair_sequence;
use crate::sync::step_repair::RepairPhase;
use crate::test_support::TestRng;

const FAILURE: &str = "SELECT sync_failure_code FROM documents";

/// The folders that the document is in by then.
#[derive(Clone, Copy, PartialEq)]
enum Folders {
    /// Nothing keeps a new name from being sent.
    AreCurrent,
    /// One above has a new key, which the document's folder does not know yet.
    NeedKeys,
}

/// Goes on with a sync from where `begin` puts it. The document is in another folder than the
/// one that is synced, which has a new name to send and an edit that was refused before.
fn expect_unused(seed: u8, folders: Folders, begin: impl FnOnce(&mut DocumentSyncStepMachine)) {
    let (mut server, mut device, _) = renamed_elsewhere(seed);
    if folders == Folders::NeedKeys {
        let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
        let mut rng = TestRng(seed);
        server.answer = build_stale_ancestor_repair_sequence(&mut rng, &actor, ORG_ID, NAME, false)
            .doc_batches
            .remove(0);
    }
    device.rename("Costs").unwrap();
    give_to(&mut device, KIND, OTHER_FOLDER);
    for change in [
        format!("UPDATE document_history_updates SET local_id = '{OTHER_FOLDER}'"),
        "UPDATE documents SET sync_failure_code = 'write_access_denied',
             sync_failure_message = '', sync_failure_attempted_at = ''"
            .to_owned(),
    ] {
        assert_eq!(device.sql(&change).rows_affected, 1);
    }
    let failure = device.sql(FAILURE);
    let mut sync = DocumentSyncStepMachine::new(KIND, OTHER_FOLDER, NAME);
    begin(&mut sync);

    expect_untouched(&mut server, &mut device, sync, NOT_THE_NAME, 0);

    assert_eq!(server.updates.len(), 2, "nothing is sent");
    assert_eq!(device.sql(FAILURE), failure);
}

#[test]
fn a_name_that_was_moved_is_not_read() {
    expect_unused(145, Folders::NeedKeys, |sync| {
        let [kind, folder, name] = [KIND, OTHER_FOLDER, NAME].map(str::to_owned);
        let pages = DrainPullPagesStep::pull_all(kind, folder, name, Value::Null);
        sync.phase = read_pages(pages, PullFinishAction::FinalizeSync);
    });
}

#[test]
fn a_name_that_was_moved_needs_no_repair() {
    expect_unused(146, Folders::NeedKeys, |sync| {
        sync.phase = DocSyncPhase::RefreshProjection {
            kind: ProjectionRefreshKind::After409DescendantRepair,
            sub: asked_again(),
        };
    });
}

#[test]
fn a_name_that_was_moved_during_a_repair_is_not_written() {
    let phase = RepairPhase::RefreshDocumentProjection(asked_again());
    expect_unused(147, Folders::AreCurrent, |sync| repair_from(sync, phase));
}

/// The repair reads the document again if a group has a newer key than one of its folders knows.
#[test]
fn a_name_that_was_moved_before_a_repair_gets_none() {
    let (known, sub) = (StringMap::new(), asked_again());
    let phase = RepairPhase::RefetchDocument { known, sub };
    expect_unused(149, Folders::NeedKeys, |sync| repair_from(sync, phase));
}

fn repair_from(sync: &mut DocumentSyncStepMachine, phase: RepairPhase) {
    let mut sub = sync.ancestor_repair(Value::Null);
    sub.phase = phase;
    sync.phase = DocSyncPhase::RepairAncestors {
        after_409_repair: true,
        sub,
    };
}

#[test]
fn a_name_that_was_moved_says_nothing_about_a_refused_edit() {
    expect_unused(148, Folders::NeedKeys, |sync| {
        let refused = sync.unless_refused::<()>(Err(SyncError::HttpStatus {
            status: 403,
            code: None,
            message: "refused".to_owned(),
            retry_after_ms: None,
            body: None,
        }));
        assert!(matches!(refused, Ok(None)));
    });
}
