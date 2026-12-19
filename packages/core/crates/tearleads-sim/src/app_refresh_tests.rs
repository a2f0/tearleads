//! Scenarios of Explorer's Refresh.

use crate::app_scenario_fixture::{
    DOCUMENT_LISTING, DOCUMENT_PROJECTION, DOCUMENT_SYNC, FOLDER_LISTING, FOLDER_PROJECTION,
    Fixture, LAPTOP, PHONE,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

/// What a refresh costs when nothing changed.
fn settled_refresh() -> RequestBudget {
    RequestBudget::none()
        .exactly(FOLDER_LISTING, 1)
        .exactly(DOCUMENT_LISTING, 2)
}

#[test]
fn a_refresh_lists_folders_once_and_reads_no_note() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0050)?;
    let note = app.note.clone();
    for label in ["first refresh", "next refresh"] {
        app.expect_requests(
            label,
            &[(PHONE, settled_refresh()), (LAPTOP, RequestBudget::none())],
            |app| app.world.refresh(PHONE),
        )?;
    }

    // Its own edit moves a folder, but the device knows what it wrote.
    app.device(PHONE).write_text(&note, "Market\nmilk")?;
    app.world.settle()?;
    app.expect_requests(
        "refresh after a local edit",
        &[(PHONE, settled_refresh())],
        |app| app.world.refresh(PHONE),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    app.expect_healthy(PHONE);
    Ok(())
}

/// What a refresh costs when it finds one new or changed note, and reads only
/// that one.
fn refresh_that_finds_one_note() -> RequestBudget {
    settled_refresh()
        .exactly(DOCUMENT_PROJECTION, 1)
        .exactly(DOCUMENT_SYNC, 1)
}

#[test]
fn a_refresh_finds_what_no_hint_announced() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0051)?;
    let (folder, note) = (app.folder.clone(), app.note.clone());

    // The simulated server announces no new note.
    app.expect_silent_phone("a note is added", |app| {
        app.world.add_note(&folder, "Trips\nLisbon").map(|_| ())
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries"]);
    app.expect_requests(
        "refresh after a new note",
        &[(PHONE, refresh_that_finds_one_note())],
        |app| app.world.refresh(PHONE),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries", "Trips"]);

    // It does announce an edit, but this hint is lost on the open socket.
    app.world
        .server()?
        .faults
        .lost_hint_devices
        .insert(PHONE.to_owned());
    app.expect_silent_phone("a peer edits a note", |app| {
        app.device(LAPTOP).write_text(&note, "Market\nmilk")
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries", "Trips"]);
    app.expect_requests(
        "refresh after a lost hint",
        &[(PHONE, refresh_that_finds_one_note())],
        |app| app.world.refresh(PHONE),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Market", "Trips"]);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn a_refresh_names_a_new_folder_before_it_lists_documents() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0052)?;
    app.expect_silent_phone("a folder is added", |app| {
        app.world.add_folder("Archive").map(|_| ())
    })?;
    app.expect_requests(
        "refresh",
        &[(
            PHONE,
            // The new folder's documents, while the others wait for its name.
            settled_refresh()
                .exactly(DOCUMENT_LISTING, 3)
                .exactly(FOLDER_PROJECTION, 1)
                .exactly(DOCUMENT_SYNC, 1),
        )],
        |app| app.world.refresh(PHONE),
    )?;
    assert_eq!(app.folder_names(PHONE), ["Archive", "Home", "Plans"]);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn a_refresh_whose_listing_fails_lists_again() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0053)?;
    let (folder, note) = (app.folder.clone(), "Trips\nLisbon");
    app.world.add_note(&folder, note)?;
    app.world
        .server()?
        .faults
        .transient_500_remaining
        .insert(PHONE.to_owned(), 1);
    app.expect_requests(
        "refresh",
        &[(
            PHONE,
            // The refused listing, then the root folder, then its subfolders.
            settled_refresh()
                .exactly(FOLDER_LISTING, 3)
                .exactly(DOCUMENT_PROJECTION, 1)
                .exactly(DOCUMENT_SYNC, 1),
        )],
        |app| app.world.refresh(PHONE),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries", "Trips"]);
    app.expect_healthy(PHONE);
    Ok(())
}
