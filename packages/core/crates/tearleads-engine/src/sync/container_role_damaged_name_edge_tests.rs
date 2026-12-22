//! What must not be lost or replaced while a damaged name is read again.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::SqlValue;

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

/// Another process has read the name again and renamed the folder in the meantime.
#[test]
fn a_rename_while_the_name_is_read_is_kept() {
    let (mut server, mut device, _) = renamed_elsewhere(125);
    device.sync_name(&mut server).unwrap();
    let intact = "UPDATE document_history_checkpoints SET snapshot =
                  (SELECT snapshot FROM temp.intact)";
    let _ = device.sql("CREATE TEMP TABLE intact AS SELECT * FROM document_history_checkpoints");
    device.damage_name();
    let mut answers = 0;

    let synced = device.sync_while(&mut server, name_sync(), |device| {
        answers += 1;
        if answers == NAME_ANSWER {
            let _ = device.sql(intact);
            device.rename("Costs").unwrap();
        }
    });

    assert_eq!(synced, Ok(()));
    assert_eq!(device.shown_name().as_deref(), Some("Costs"));
    assert_eq!(server.updates.len(), 3);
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
    server.refuses_once = Some(503);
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
        server.refuses_once = Some(status);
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

/// Reads `pages` after the document was asked for again.
fn read_pages(mut pages: DrainPullPagesStep, after: PullFinishAction) -> DocSyncPhase {
    pages.phase = PullPhase::RefreshStaleProjection {
        next_stale_attempt: 1,
        sub: asked_again(),
    };
    let sub = Box::new(pages);
    DocSyncPhase::DrainPull { sub, after }
}

/// Puts a change behind the first one of `other` that has the same number. Nobody can import it.
fn reuse_a_number(seed: u8, server: &mut Server, other: &mut Device) {
    let later = server.updates.split_off(1);
    let actor = TestActor::new(seed, ORG_ID, USER_ID, DEVICE_ID);
    let mut twin = Device::new(&actor, 9, other.seed);
    twin.sync_name(server).unwrap();
    let salts = other.sql("SELECT peer_salt FROM documents").rows;
    let Some(SqlValue::Text(salt)) = salts[0].columns.get("peer_salt") else {
        panic!("no number: {salts:?}");
    };
    let _ = twin.sql(&format!("UPDATE documents SET peer_salt = '{salt}'"));
    assert_eq!(twin.writer().peer_id, other.writer().peer_id);
    twin.rename("Rent").unwrap();
    twin.sync_name(server).unwrap();

    let reused = server.updates.split_off(1);
    server.updates.extend(later);
    server.updates.splice(2..2, reused);
}

/// After a change that cannot be imported, the checks build the history anew. That may take only
/// so many bytes on one page, and what comes after them is put off.
#[test]
fn a_name_of_which_a_change_was_put_off_is_not_replaced() {
    let seed = 140;
    let (mut server, mut device, mut other) = renamed_elsewhere(seed);
    for name in ["Costs", "Taxes"] {
        other.rename(name).unwrap();
        other.sync_name(&mut server).unwrap();
    }
    reuse_a_number(seed, &mut server, &mut other);
    assert_eq!(server.updates.len(), 5);
    device.damage_name();

    for (page_size, pages) in [(5, 1), (4, 2)] {
        server.page_size = page_size;
        let [kind, folder, name] = [KIND, FOLDER, NAME].map(str::to_owned);
        let mut read = DrainPullPagesStep::verify_raw(kind, folder, name, Value::Null);
        read.verify.as_mut().unwrap().rebuild_budget_bytes = Some(0);
        let damage = Box::new(SyncError::protocol(DAMAGE));
        let mut sync = name_sync();
        sync.phase = read_pages(read, PullFinishAction::ReplaceDamagedName(damage));
        expect_untouched(&mut server, &mut device, sync, DAMAGE, pages);
    }

    assert_eq!(device.sync_name(&mut server), Ok(()));
    assert_eq!(device.shown_name().as_deref(), Some("Taxes"));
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
        (read_pages(usual, PullFinishAction::FinalizeSync), DAMAGE, 0),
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
