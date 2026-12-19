//! Scenarios of files, and of a user who restores their identity on another
//! device.

use crate::app_scenario_fixture::{
    DEVICE_CHAIN, DOCUMENT_LISTING, DOCUMENT_PROJECTION, DOCUMENT_SYNC, FILE_LISTING,
    FOLDER_LISTING, FOLDER_PROJECTION, Fixture, LAPTOP, MEMBERSHIPS, PHONE, RECEIPT, WS_TICKET,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

const DOCUMENT_PULLS: &str = "POST /documents/pulls/query";
const STAGE: &str = "POST /blobs/stages/multipart";
const STORE_PART: &str = "PUT /object-store/stage/:stageId/:partNumber";
const BIND: &str = "POST /blobs/:blobId/attachment-bindings";
const LOCATE: &str = "GET /blobs/:blobId/download";
const DOWNLOAD: &str = "GET /object-store/blob/:blobId";

#[test]
fn a_recovered_device_reads_notes_and_files() -> Result<(), SimError> {
    let mut app = Fixture::before_recovery(0xA991_0040)?;
    let (note, other_note) = (app.note.clone(), app.other_note.clone());

    app.expect_requests(
        "restore the identity on a phone",
        &[
            (LAPTOP, RequestBudget::none()),
            (
                PHONE,
                RequestBudget::none()
                    .exactly("GET /auth/device-state/keys", 1)
                    .exactly("PUT /auth/device-state", 1)
                    // To enroll, and to check who signed what it reads.
                    .exactly(DEVICE_CHAIN, 2)
                    .exactly(WS_TICKET, 1)
                    .exactly(MEMBERSHIPS, 1)
                    .exactly(FOLDER_LISTING, 2)
                    .exactly(FOLDER_PROJECTION, 2)
                    .exactly(DOCUMENT_LISTING, 1)
                    // The names of both folders, then both notes at once.
                    .exactly(DOCUMENT_SYNC, 2)
                    .exactly(DOCUMENT_PROJECTION, 1)
                    .exactly(DOCUMENT_PULLS, 1)
                    .exactly(FILE_LISTING, 1)
                    .exactly(LOCATE, 1)
                    .exactly(DOWNLOAD, 1),
            ),
        ],
        |app| {
            app.world.recover_device(PHONE)?;
            app.device(PHONE).start_sync()
        },
    )?;
    // A second install of that name would open the same database.
    assert!(app.world.recover_device(PHONE).is_err());
    assert_eq!(app.titles(PHONE), ["Books", "Groceries"]);
    assert_eq!(app.text(PHONE, &note), "Groceries\nmilk");
    let held = app.device(PHONE).read_file(&note, RECEIPT.0)?;
    assert_eq!(held.as_deref(), Some(RECEIPT.1));
    assert_eq!(app.device(PHONE).read_file(&other_note, RECEIPT.0)?, None);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn an_attached_file_reaches_a_connected_peer() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0041)?;
    let note = app.note.clone();
    app.expect_requests(
        "attach a file",
        &[
            (
                LAPTOP,
                RequestBudget::none()
                    .exactly(DOCUMENT_SYNC, 1)
                    .exactly(FILE_LISTING, 1)
                    .exactly(STAGE, 1)
                    .exactly(STORE_PART, 1)
                    .exactly(BIND, 1),
            ),
            (
                PHONE,
                // Once for the edit that names the file, and once for the bind,
                // which is when the file can be downloaded.
                RequestBudget::none()
                    .exactly(DOCUMENT_PROJECTION, 2)
                    .exactly(DOCUMENT_SYNC, 2)
                    .exactly(FILE_LISTING, 2)
                    .exactly(LOCATE, 1)
                    .exactly(DOWNLOAD, 1),
            ),
        ],
        |app| app.device(LAPTOP).attach_file(&note, RECEIPT.0, RECEIPT.1),
    )?;
    for device in [LAPTOP, PHONE] {
        assert_eq!(app.text(device, &note), "Groceries\nmilk");
        let held = app.device(device).read_file(&note, RECEIPT.0)?;
        assert_eq!(held.as_deref(), Some(RECEIPT.1));
        app.expect_healthy(device);
    }
    Ok(())
}
