//! A folder whose name became unreadable in one device's database. The server still has its
//! signed history, so the device reads the name again, at the cost of a usual read.

use crate::app_scenario_fixture::{
    DOCUMENT_SYNC, FOLDER_PROJECTION, Fixture, LAPTOP, PHONE, and_finds_one, and_reads_one,
    settled_reconnect,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

/// Renames the folder on the phone, and expects that the laptop shows it.
fn expect_phone_renames(app: &mut Fixture, name: &str) -> Result<(), SimError> {
    let folder = app.folder.clone();
    app.expect_requests(
        "the phone renames the folder",
        &[(PHONE, RequestBudget::none().exactly(DOCUMENT_SYNC, 1))],
        |app| app.device(PHONE).rename_folder(&folder, name),
    )?;
    for device in [PHONE, LAPTOP] {
        assert!(app.folder_names(device).contains(&name.to_owned()));
        app.expect_healthy(device);
    }
    Ok(())
}

#[test]
fn a_damaged_folder_name_is_read_again_for_the_usual_requests() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0061)?;
    let folder = app.folder.clone();
    app.device(PHONE).go_offline()?;
    app.device(PHONE).damage_folder_name(&folder)?;
    app.expect_silent_phone("a peer renames the folder", |app| {
        app.device(LAPTOP).rename_folder(&folder, "Projects")
    })?;

    let usual = and_finds_one(settled_reconnect(), FOLDER_PROJECTION);
    app.expect_phone_reads("go online", usual, |app| app.device(PHONE).go_online())?;

    assert_eq!(app.folder_names(PHONE), ["Home", "Projects"]);
    expect_phone_renames(&mut app, "Archive")
}

/// Nothing changed on the server, so only the rename shows that the name is damaged.
#[test]
fn a_folder_with_a_damaged_name_can_be_renamed_at_the_second_try() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0062)?;
    let folder = app.folder.clone();
    app.device(PHONE).damage_folder_name(&folder)?;

    app.expect_phone_reads(
        "the first try",
        and_reads_one(RequestBudget::none(), FOLDER_PROJECTION),
        |app| {
            assert!(app.device(PHONE).rename_folder(&folder, "Archive").is_err());
            app.device(PHONE).step()
        },
    )?;

    assert_eq!(app.folder_names(PHONE), ["Home", "Plans"]);
    expect_phone_renames(&mut app, "Archive")
}
