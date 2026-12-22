//! What must not be lost or replaced while a damaged name is read again.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::Value;

use super::{
    DEVICE_ID, Device, FOLDER, KIND, NAME, ORG_ID, Server, TestActor, USER_ID, name_sync,
    renamed_elsewhere,
};
use crate::sync::SyncError;
use crate::sync::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, ProjectionRefreshKind, PullFinishAction,
};
use crate::sync::step_doc_pull::{DrainPullPagesStep, PullPhase};
use crate::sync::step_projection::FetchVerifiedProjectionStep;

/// The folder is answered first, and then its name.
const NAME_ANSWER: usize = 2;
const OUTBOX: &str = "SELECT update_id FROM document_history_updates";
const ICON: Option<&str> = Some("lucide:star");

/// The first device has renamed the folder without a network, the other one has given it an
/// icon, and then the first one's copy was damaged.
fn renamed_on_both(seed: u8) -> (Server, Device, Device) {
    let (mut server, mut device, mut other) = renamed_elsewhere(seed);
    device.sync_name(&mut server).unwrap();
    device.rename("Costs").unwrap();
    other.set_icon(ICON);
    other.sync_name(&mut server).unwrap();
    device.damage_name();
    (server, device, other)
}

/// The icon that was set elsewhere shows that only the change itself was sent.
#[test]
fn a_waiting_change_is_sent_as_it_was_written() {
    let (mut server, mut device, mut other) = renamed_on_both(121);
    let waiting = device.sql(OUTBOX).rows;
    assert_eq!(waiting.len(), 1);

    assert_eq!(device.sync_name(&mut server), Ok(()));

    let sent = server.updates.last().unwrap()["id"].as_str().unwrap();
    assert!(format!("{waiting:?}").contains(sent), "{waiting:?}");
    assert_eq!(device.sql(OUTBOX).rows, []);
    other.sync_name(&mut server).unwrap();
    for shown in [&mut device, &mut other] {
        assert_eq!(shown.shown_name().as_deref(), Some("Costs"));
        assert_eq!(shown.shown_icon().as_deref(), ICON);
    }
}

#[test]
fn a_damaged_waiting_change_is_written_again() {
    for (seed, is_name_damaged) in [(122, true), (123, false)] {
        let (mut server, mut device, mut other) = renamed_elsewhere(seed);
        device.rename("Costs").unwrap();
        device.set_icon(ICON);
        if is_name_damaged {
            device.damage_name();
        }
        device.damage_waiting_changes();

        assert_eq!(device.sync_name(&mut server), Ok(()));

        assert_eq!(server.updates.len(), 3);
        other.sync_name(&mut server).unwrap();
        for shown in [&mut device, &mut other] {
            assert_eq!(shown.shown_name().as_deref(), Some("Costs"));
            assert_eq!(shown.shown_icon().as_deref(), ICON);
        }
    }
}

/// The other device gave the folder the same name, or the answer to the change was lost.
#[test]
fn a_damaged_waiting_change_that_the_server_has_is_not_sent() {
    let (mut server, mut device, _) = renamed_elsewhere(134);
    device.rename("Budget").unwrap();
    device.damage_waiting_changes();

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(server.updates.len(), 2);
    assert_eq!(device.sql(OUTBOX).rows, []);
}

/// The user agreed only with the place where they made the change.
#[test]
fn a_change_that_is_written_again_keeps_its_place() {
    let places = "UPDATE document_typed_places SET path = 'where it was typed/'";
    let (mut server, mut device, _) = renamed_elsewhere(124);
    device.rename("Costs").unwrap();
    assert_eq!(device.sql(places).rows_affected, 1);
    device.damage_name();
    device.damage_waiting_changes();

    let read_only = name_sync().with_pull_only(true);
    assert_eq!(device.sync_while(&mut server, read_only, |_| ()), Ok(()));

    assert_eq!(server.updates.len(), 2, "nothing is sent");
    assert_eq!(server.reads, 1);
    assert_eq!(device.sql(OUTBOX).rows.len(), 1);
    assert_eq!(device.shown_name().as_deref(), Some("Costs"));
    let kept = device.sql("SELECT path FROM document_typed_places").rows;
    assert!(
        format!("{kept:?}").contains("where it was typed/"),
        "{kept:?}"
    );
}

/// Damages the name and reads it again. Another process has done that too and has renamed the
/// folder in the meantime.
fn renamed_while_it_is_read(server: &mut Server, device: &mut Device) {
    let intact = "UPDATE document_history_checkpoints SET snapshot =
                  (SELECT snapshot FROM temp.intact)";
    let _ = device.sql("CREATE TEMP TABLE intact AS SELECT * FROM document_history_checkpoints");
    device.damage_name();
    server.reads = 0;
    let mut answers = 0;

    let synced = device.sync_while(server, name_sync(), |device| {
        answers += 1;
        if answers == NAME_ANSWER {
            let _ = device.sql(intact);
            device.rename("Costs").unwrap();
        }
    });

    assert_eq!(synced, Ok(()));
    assert_eq!(device.shown_name().as_deref(), Some("Costs"));
}

#[test]
fn a_rename_while_the_name_is_read_is_kept() {
    let (mut server, mut device, _) = renamed_elsewhere(125);
    device.sync_name(&mut server).unwrap();

    renamed_while_it_is_read(&mut server, &mut device);

    assert_eq!(server.updates.len(), 3);
    assert_eq!(server.reads, 2);
}

/// Lets a user work on `device` who is not the one that can read the folder.
fn work_as_another_user(device: &mut Device, seed: u8) {
    let mut actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
    actor.author.signer_user_id = "usr-other".to_owned();
    device.exec = Device::new(&actor, 9, device.seed).exec;
}

/// The folder is being moved, or somebody could read the name who could not where it was typed.
#[test]
fn a_change_that_has_to_wait_needs_no_second_read() {
    let moved = "INSERT INTO local_intents (id, lane, intent_type, subject_id, target_container_id,
                     sync_status, created_at, updated_at)
                 VALUES ('move-1', 'container.move', 'container.move', 'ctr-leaf-direct',
                     'ctr-mid', 'pending', '', '')";
    let typed = "UPDATE document_typed_places SET path = 'where it was typed/'";
    for (seed, held, is_renamed_before) in
        [(142, moved, true), (143, typed, true), (144, moved, false)]
    {
        let (mut server, mut device, _) = renamed_elsewhere(seed);
        device.sync_name(&mut server).unwrap();
        if is_renamed_before {
            device.rename("Costs").unwrap();
        }
        assert_eq!(device.sql(held).rows_affected, 1);
        if held == typed {
            work_as_another_user(&mut device, seed);
        }

        if is_renamed_before {
            device.damage_name();
            server.reads = 0;
            assert_eq!(device.sync_name(&mut server), Ok(()));
        } else {
            renamed_while_it_is_read(&mut server, &mut device);
        }

        assert_eq!(server.reads, 1, "{held}");
        assert_eq!(server.updates.len(), 2, "nothing is sent");
        assert_eq!(device.sql(OUTBOX).rows.len(), 1);
        assert_eq!(device.shown_name().as_deref(), Some("Costs"));
    }
}

/// Expects that `sync` fails for the damaged copy, and that nothing stored has changed.
fn expect_untouched(
    server: &mut Server,
    device: &mut Device,
    sync: DocumentSyncStepMachine,
    error: &str,
    reads: usize,
) {
    let before = device.stored();
    server.reads = 0;
    let failure = device.sync_while(server, sync, |_| ()).unwrap_err();
    assert!(failure.contains(error), "{failure}");
    assert_eq!(server.reads, reads, "{failure}");
    assert_eq!(device.stored(), before);
}

const DAMAGE: &str = "Decode error";
const OTHER_FOLDER: &str = "ctr-other";

/// Makes the stored history that of `local_id`.
fn give_to(device: &mut Device, app_kind: &str, local_id: &str) {
    for table in ["documents", "document_history_checkpoints"] {
        let ids = format!("app_kind = '{app_kind}', local_id = '{local_id}'");
        let given = device.sql(&format!("UPDATE {table} SET {ids}"));
        assert_eq!(given.rows_affected, 1);
    }
}

#[test]
fn a_name_that_the_server_does_not_serve_stays() {
    let (mut server, mut device, _) = renamed_on_both(126);
    server.updates.clear();
    let _ = device.sql("UPDATE documents SET committed_version = NULL");

    expect_untouched(&mut server, &mut device, name_sync(), DAMAGE, 1);
}

#[test]
fn a_name_that_cannot_be_read_stays() {
    let (mut server, mut device, _) = renamed_on_both(127);
    server.refuses = Some((1, 503));
    expect_untouched(&mut server, &mut device, name_sync(), "503", 1);

    assert_eq!(device.sync_name(&mut server), Ok(()));
    assert_eq!(device.shown_name().as_deref(), Some("Costs"));
}

/// The first device has already seen the last update, which the server no longer serves.
#[test]
fn a_name_is_not_replaced_by_an_older_one() {
    let (mut server, mut device, _) = renamed_elsewhere(128);
    device.sync_name(&mut server).unwrap();
    device.damage_name();
    let _ = server.updates.pop();

    expect_untouched(&mut server, &mut device, name_sync(), DAMAGE, 1);
    assert_eq!(device.shown_name().as_deref(), Some("Budget"));
}

#[test]
fn a_name_is_replaced_only_when_every_page_was_read() {
    let (mut server, mut device, _) = renamed_on_both(129);
    server.page_size = 1;
    let pages = server.updates.len();
    let damaged = device.stored();
    let mut answers = 0;

    let synced = device.sync_while(&mut server, name_sync(), |device| {
        answers += 1;
        assert_eq!(device.stored() == damaged, answers <= pages);
    });

    assert_eq!(synced, Ok(()));
    assert!(answers > pages, "the waiting change is sent afterwards");
    assert_eq!(server.updates.len(), pages + 1);
}

/// An earlier read had stopped after its first page.
#[test]
fn a_name_that_was_read_again_is_complete() {
    let continued = "SELECT 1 FROM documents WHERE pull_continuation IS NOT NULL";
    let (mut server, mut device, _) = renamed_elsewhere(135);
    let _ = device.sql("UPDATE documents SET pull_continuation = 'page-2'");
    assert_eq!(device.sql(continued).rows.len(), 1);
    device.damage_name();

    assert_eq!(device.sync_name(&mut server), Ok(()));

    assert_eq!(device.sql(continued).rows, []);
}

#[test]
fn an_error_of_the_storage_is_no_damage() {
    let (mut server, mut device, _) = renamed_elsewhere(130);
    let table = "document_history_checkpoints";
    let _ = device.sql(&format!("ALTER TABLE {table} RENAME TO unreadable"));

    let failure = device.sync_name(&mut server).unwrap_err();

    assert!(failure.contains(table), "{failure}");
    assert_eq!(server.reads, 0);
}

/// The database is busy when the sync looks whether the copy is damaged.
#[test]
fn a_busy_database_is_no_damage() {
    let (mut server, mut device, _) = renamed_elsewhere(141);
    device.damage_name();
    device.busy_after = Some(1);

    expect_untouched(&mut server, &mut device, name_sync(), DAMAGE, 0);

    assert_eq!(device.busy_after, None);
    assert_eq!(device.sync_name(&mut server), Ok(()));
    assert_eq!(device.shown_name().as_deref(), Some("Budget"));
}

/// What does not decode here is how far the server was read, and not the name.
#[test]
fn an_intact_name_is_not_read_again() {
    let (mut server, mut device, _) = renamed_elsewhere(131);
    device.sync_name(&mut server).unwrap();
    let progress = "UPDATE document_sync_progress SET through_version = 'no base64!'";
    assert_eq!(device.sql(progress).rows_affected, 1);
    let error = "invalid base64";

    expect_untouched(&mut server, &mut device, name_sync(), error, 0);
}

/// The copy is damaged while the request is on its way. The user has to see why it was refused.
#[test]
fn a_refused_request_is_not_hidden_by_the_damage() {
    for (seed, status) in [(136, 402), (137, 403)] {
        let (mut server, mut device, _) = renamed_elsewhere(seed);
        server.refuses = Some((1, status));
        let mut answers = 0;

        let refused = device.sync_while(&mut server, name_sync(), |device| {
            answers += 1;
            if answers == NAME_ANSWER {
                device.damage_name();
            }
        });

        assert!(refused.unwrap_err().ends_with("refused"), "{status}");
        assert_eq!(server.reads, 1, "{status}");
        assert_eq!(device.shown_name().as_deref(), Some("Plans"));
    }
}

fn asked_again() -> Box<FetchVerifiedProjectionStep> {
    Box::new(FetchVerifiedProjectionStep::document(NAME))
}

/// Lets `pages` ask for the document again before the first one.
fn with_new_document(mut pages: DrainPullPagesStep) -> Box<DrainPullPagesStep> {
    pages.phase = PullPhase::RefreshStaleProjection {
        next_stale_attempt: 1,
        sub: asked_again(),
    };
    Box::new(pages)
}

fn read_pages(pages: DrainPullPagesStep, after: PullFinishAction) -> DocSyncPhase {
    let sub = with_new_document(pages);
    DocSyncPhase::DrainPull { sub, after }
}

/// The server can hand out the name of another folder when it is asked for the document again,
/// as it is after a request that it calls outdated.
#[test]
fn the_name_of_another_folder_is_not_stored() {
    let (mut server, mut device, _) = renamed_elsewhere(138);
    device.damage_name();
    give_to(&mut device, KIND, OTHER_FOLDER);
    let ids = || [KIND, OTHER_FOLDER, NAME].map(str::to_owned);
    let [kind, folder, name] = ids();
    let usual = DrainPullPagesStep::pull_all(kind, folder, name, Value::Null);
    let [kind, folder, name] = ids();
    let whole = DrainPullPagesStep::verify_raw(kind, folder, name, Value::Null);
    let damage = Box::new(SyncError::protocol(DAMAGE));

    for (phase, error, reads) in [
        (
            DocSyncPhase::RefreshProjection {
                kind: ProjectionRefreshKind::StateStale,
                sub: asked_again(),
            },
            "names another metadata document",
            0,
        ),
        (
            read_pages(usual, PullFinishAction::FinalizeSync),
            "names another metadata document",
            0,
        ),
        (
            read_pages(whole, PullFinishAction::ReplaceDamagedName(damage)),
            DAMAGE,
            1,
        ),
    ] {
        let mut sync = DocumentSyncStepMachine::new(KIND, OTHER_FOLDER, NAME);
        sync.phase = phase;
        expect_untouched(&mut server, &mut device, sync, error, reads);
    }
}

/// The same for a copy that is not damaged, and a new name that waits to be sent.
#[test]
fn the_name_of_another_folder_is_neither_read_nor_changed() {
    let ids = || [KIND, OTHER_FOLDER, NAME].map(str::to_owned);
    let [kind, folder, name] = ids();
    let pages = DrainPullPagesStep::pull_all(kind, folder, name, Value::Null);
    let asked_after = |kind| DocSyncPhase::RefreshProjection {
        kind,
        sub: asked_again(),
    };
    for (seed, phase) in [
        (145, read_pages(pages, PullFinishAction::FinalizeSync)),
        (146, asked_after(ProjectionRefreshKind::ConflictThenPull)),
        (
            147,
            asked_after(ProjectionRefreshKind::After409DescendantRepair),
        ),
    ] {
        let (mut server, mut device, _) = renamed_elsewhere(seed);
        device.rename("Costs").unwrap();
        give_to(&mut device, KIND, OTHER_FOLDER);
        let waiting = format!("UPDATE document_history_updates SET local_id = '{OTHER_FOLDER}'");
        assert_eq!(device.sql(&waiting).rows_affected, 1);
        let mut sync = DocumentSyncStepMachine::new(KIND, OTHER_FOLDER, NAME);
        sync.phase = phase;

        let error = "names another metadata document";
        expect_untouched(&mut server, &mut device, sync, error, 0);

        assert_eq!(server.updates.len(), 2, "nothing is sent");
    }
}

/// Whatever a damaged row holds, the sync has to see that it does not open.
#[test]
fn every_kind_of_damage_is_repaired() {
    let (mut server, mut device, mut other) = renamed_elsewhere(139);
    for (turn, rest) in [
        "''",
        "'no base64!'",
        "substr({}, 1, 40)",
        "substr({}, 1, 60) || 'zzzz' || substr({}, 65)",
        "replace({}, substr({}, 1, 8), 'AAAAAAAA')",
    ]
    .iter()
    .enumerate()
    {
        for (table, column) in [
            ("document_history_checkpoints", "snapshot"),
            ("document_history_updates", "update_data"),
        ] {
            let name = format!("{column} {turn}");
            if column == "update_data" {
                device.rename(&name).unwrap();
            }
            let rest = rest.replace("{}", column);
            let damaged = device.sql(&format!("UPDATE {table} SET {column} = {rest}"));
            assert_eq!(damaged.rows_affected, 1, "{name}");

            assert_eq!(device.sync_name(&mut server), Ok(()), "{name}");

            assert_eq!(device.sql(OUTBOX).rows, []);
            other.sync_name(&mut server).unwrap();
            assert_eq!(other.shown_name(), device.shown_name(), "{name}");
        }
    }
    assert_eq!(server.updates.len(), 2 + 5);
}

/// The folder got another name document while this one was read.
#[test]
fn a_name_is_not_stored_for_another_document() {
    let (mut server, mut device, _) = renamed_elsewhere(132);
    device.damage_name();
    let damaged = device.stored();
    let mut answers = 0;

    let failure = device.sync_while(&mut server, name_sync(), |device| {
        answers += 1;
        if answers == NAME_ANSWER {
            let _ = device.sql("UPDATE documents SET document_id = 'another-name'");
        }
    });

    assert!(failure.unwrap_err().contains(DAMAGE));
    assert_eq!(device.stored(), damaged);
}

/// It may hold text that only this device has. Here it has the ids of the folder and its name.
#[test]
fn a_damaged_note_stays_as_it_is() {
    let (mut server, mut device, _) = renamed_elsewhere(133);
    device.damage_name();
    give_to(&mut device, "documents", FOLDER);
    let note = DocumentSyncStepMachine::new("documents", FOLDER, NAME);

    expect_untouched(&mut server, &mut device, note, DAMAGE, 0);
}

#[path = "container_role_put_off_tests.rs"]
mod container_role_put_off_tests;
