//! What must not be lost or replaced while a damaged name is read again.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use super::{Device, Server, name_sync, renamed_elsewhere};
use crate::sync::step_doc::DocumentSyncStepMachine;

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
    server.is_down = true;
    expect_untouched(&mut server, &mut device, name_sync(), "503", 1);

    server.is_down = false;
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

#[test]
fn a_failed_read_of_an_intact_name_is_not_repeated() {
    let (mut server, mut device, _) = renamed_elsewhere(131);
    server.is_down = true;

    expect_untouched(&mut server, &mut device, name_sync(), "503", 1);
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

/// It may hold text that only this device has.
#[test]
fn a_damaged_note_stays_as_it_is() {
    let (mut server, mut device, _) = renamed_elsewhere(133);
    device.damage_name();
    for table in ["documents", "document_history_checkpoints"] {
        let sql = format!("UPDATE {table} SET app_kind = 'documents', local_id = 'note-1'");
        let _ = device.sql(&sql);
    }
    let note = DocumentSyncStepMachine::new("documents", "note-1", super::NAME);

    expect_untouched(&mut server, &mut device, note, DAMAGE, 0);
}
