//! Scenarios of Explorer's Refresh.

use crate::app_scenario_fixture::{
    DOCUMENT_LISTING, DOCUMENT_SYNC, FOLDER_LISTING, FOLDER_PROJECTION, Fixture, LAPTOP, PHONE,
    refresh_that_finds_one_note, settled_refresh,
};
use crate::error::SimError;

#[test]
fn a_refresh_lists_folders_once_and_reads_no_note() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0050)?;
    let note = app.note.clone();
    for label in ["first refresh", "next refresh"] {
        app.expect_phone_refresh(label, settled_refresh())?;
    }

    // Its own edit moves a folder, but the device knows what it wrote.
    app.device(PHONE).write_text(&note, "Market\nmilk")?;
    app.world.settle()?;
    app.expect_phone_refresh("refresh after a local edit", settled_refresh())?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    app.expect_healthy(PHONE);
    Ok(())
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
    app.expect_phone_refresh("refresh after a new note", refresh_that_finds_one_note())?;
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
    app.expect_phone_refresh("refresh after a lost hint", refresh_that_finds_one_note())?;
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
    app.expect_phone_refresh(
        "refresh",
        // The new folder's documents, while the others wait for its name.
        settled_refresh()
            .exactly(DOCUMENT_LISTING, 3)
            .exactly(FOLDER_PROJECTION, 1)
            .exactly(DOCUMENT_SYNC, 1),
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
    app.expect_phone_refresh(
        "refresh",
        // The refused listing, then the root folder, then its subfolders.
        refresh_that_finds_one_note().exactly(FOLDER_LISTING, 3),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries", "Trips"]);
    app.expect_healthy(PHONE);
    Ok(())
}
