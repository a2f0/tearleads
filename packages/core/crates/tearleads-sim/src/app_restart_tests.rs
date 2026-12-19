//! Scenarios of an app that closes and opens its database again.

use tearleads_proto::engine::v1 as pb;

use crate::app_rpc::rpc;
use crate::app_scenario_fixture::{
    DEVICE_CHAIN, DOCUMENT_LISTING, DOCUMENT_PROJECTION, FOLDER_LISTING, FOLDER_PROJECTION,
    Fixture, LAPTOP, MEMBERSHIPS, PHONE, WS_TICKET, and_finds_one, and_reads_one, settled_restart,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

/// A settled restart of a phone that holds `notes` more notes and `folders`
/// more folders, whose folder listing may take `bytes`.
fn expect_settled_restart(
    seed: u64,
    (notes, folders): (usize, usize),
    bytes: usize,
) -> Result<(), SimError> {
    let mut app = Fixture::settled(seed)?;
    let folder = app.folder.clone();
    for note in 0..notes {
        app.world.add_note(&folder, &format!("Note {note}"))?;
    }
    for name in 0..folders {
        app.world.add_folder(&format!("Folder {name}"))?;
    }
    app.world.refresh(PHONE)?;
    assert_eq!(app.titles(PHONE).len(), 2 + notes);
    assert_eq!(app.folder_names(PHONE).len(), 2 + folders);
    app.expect_phone_restart(
        &format!("restart with {notes} more notes and {folders} more folders"),
        settled_restart().body_bytes_at_most(FOLDER_LISTING, bytes),
        |_| Ok(()),
    )?;
    app.expect_healthy(PHONE);
    Ok(())
}

/// Restarts the phone, which sends its socket ticket and `owed` before the
/// server acknowledges its folders, and then only lists the folders.
fn expect_restart_around_acknowledgement(
    app: &mut Fixture,
    owed: RequestBudget,
) -> Result<(), SimError> {
    app.world
        .server()?
        .faults
        .withheld_ack_devices
        .insert(PHONE.to_owned());
    app.expect_phone_restart(
        "restart without an acknowledgement",
        owed.exactly(WS_TICKET, 1),
        |_| Ok(()),
    )?;
    let then = RequestBudget::none()
        .exactly(MEMBERSHIPS, 1)
        .exactly(FOLDER_LISTING, 1);
    app.expect_phone_reads("the acknowledgement", then, |app| {
        app.world.server()?.release_acknowledgements(PHONE);
        Ok(())
    })?;
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn a_settled_restart_costs_the_same_at_any_size() -> Result<(), SimError> {
    expect_settled_restart(0xA991_0060, (0, 0), 654)?;
    expect_settled_restart(0xA991_0061, (6, 0), 654)?;
    // Each folder adds its own place to the one request.
    expect_settled_restart(0xA991_0062, (0, 6), 1_460)
}

#[test]
fn a_settled_restart_lists_nothing_before_it_is_acknowledged() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0063)?;
    expect_restart_around_acknowledgement(&mut app, RequestBudget::none())
}

#[test]
fn an_owed_listing_is_sent_once_and_before_the_acknowledgement() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0065)?;
    let note = app.note.clone();
    app.device(PHONE).close();
    app.device(LAPTOP).write_text(&note, "Market\nmilk")?;
    app.world.settle()?;
    // This launch learns that the folder changed, and ends before its listing
    // is answered.
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.deliver_until_sent(PHONE, DOCUMENT_LISTING)?;
    let owed = and_finds_one(RequestBudget::none(), DOCUMENT_PROJECTION).exactly(DEVICE_CHAIN, 1);
    expect_restart_around_acknowledgement(&mut app, owed)?;
    assert_eq!(app.text(PHONE, &note), "Market\nmilk");
    Ok(())
}

#[test]
fn a_root_refresh_during_the_first_crawl_lists_no_documents() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0064)?;
    app.device(PHONE).close();
    app.expect_phone_reads(
        "restart, refreshed before the folders are listed",
        settled_restart().exactly(FOLDER_LISTING, 2),
        |app| {
            app.device(PHONE).open()?;
            app.device(PHONE).start_sync()?;
            app.world.deliver_until_sent(PHONE, FOLDER_LISTING)?;
            app.device(PHONE)
                .sync_call(
                    rpc!(Sync, SyncRefreshRootLane),
                    &pb::SyncRefreshRootLaneRequest::default(),
                )
                .map(|_| ())
        },
    )?;
    app.expect_healthy(PHONE);
    Ok(())
}

/// Runs `change` while the phone is closed, and ends the phone's next launch
/// after it applied the listing and before the read that the listing calls for
/// was answered. The launch after that is not told of the change again and has
/// to read it all the same, once.
fn read_after_restart(
    seed: u64,
    projection: &str,
    change: impl FnOnce(&mut Fixture) -> Result<(), SimError>,
) -> Result<Fixture, SimError> {
    let mut app = Fixture::settled(seed)?;
    app.device(PHONE).close();
    change(&mut app)?;
    app.world.settle()?;
    app.device(PHONE).open()?;
    app.device(PHONE).start_sync()?;
    app.world.deliver_until_sent(PHONE, projection)?;
    let owed_read = and_reads_one(settled_restart(), projection).exactly(DEVICE_CHAIN, 1);
    app.expect_phone_restart("restart with an owed read", owed_read, |_| Ok(()))?;
    app.expect_phone_restart("restart after the read", settled_restart(), |_| Ok(()))?;
    app.expect_healthy(PHONE);
    Ok(app)
}

#[test]
fn an_edit_listed_before_a_restart_is_read_after_it() -> Result<(), SimError> {
    let mut app = read_after_restart(0xA991_0066, DOCUMENT_PROJECTION, |app| {
        let note = app.note.clone();
        app.device(LAPTOP).write_text(&note, "Market\nmilk")
    })?;
    let note = app.note.clone();
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    assert_eq!(app.text(PHONE, &note), "Market\nmilk");
    Ok(())
}

#[test]
fn a_folder_name_listed_before_a_restart_is_read_after_it() -> Result<(), SimError> {
    let mut app = read_after_restart(0xA991_0067, FOLDER_PROJECTION, |app| {
        let folder = app.folder.clone();
        app.device(LAPTOP).rename_folder(&folder, "Projects")
    })?;
    assert_eq!(app.folder_names(PHONE), ["Home", "Projects"]);
    Ok(())
}
