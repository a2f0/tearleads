//! Scenarios of files, and of a user who restores their identity on another
//! device.

use crate::app_scenario_fixture::{
    DEVICE_CHAIN, DOCUMENT_LISTING, DOCUMENT_PROJECTION, DOCUMENT_SYNC, FILE_LISTING,
    FOLDER_LISTING, FOLDER_PROJECTION, Fixture, LAPTOP, MEMBERSHIPS, PHONE, RECEIPT, WS_TICKET,
    refresh_that_finds_one_note,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

const DOCUMENT_PULLS: &str = "POST /documents/pulls/query";
const ORG_READ_MODEL: &str = "GET /organizations/:organizationId/read-model";
const ORG_POLICY: &str = "GET /principals/organization/:organizationId/policy";
const ORG_POLICY_HISTORY: &str = "GET /organizations/:organizationId/policy-history";
const PRINCIPAL_HISTORY: &str = "GET /principals/history";
const STAGE: &str = "POST /blobs/stages/multipart";
const STORE_PART: &str = "PUT /object-store/stage/:stageId/:partNumber";
const BIND: &str = "POST /blobs/:blobId/attachment-bindings";
const LOCATE: &str = "GET /blobs/:blobId/download";
const DOWNLOAD: &str = "GET /object-store/blob/:blobId";

#[test]
fn a_recovered_device_reads_notes_and_files() -> Result<(), SimError> {
    let mut app = Fixture::before_recovery(0xA991_0040)?;
    let restored = RequestBudget::none()
        .exactly("GET /auth/device-state/keys", 1)
        .exactly("PUT /auth/device-state", 1)
        // To enroll, and to check who signed what it reads.
        .exactly(DEVICE_CHAIN, 2)
        .exactly(WS_TICKET, 1)
        .exactly(MEMBERSHIPS, 1)
        .exactly(FOLDER_LISTING, 2)
        .exactly(FOLDER_PROJECTION, 2)
        .exactly(DOCUMENT_LISTING, 1)
        // Both folder names at once, then both notes at once.
        .exactly(DOCUMENT_PROJECTION, 1)
        .exactly(DOCUMENT_PULLS, 2)
        .exactly(FILE_LISTING, 1)
        .exactly(LOCATE, 1)
        .exactly(DOWNLOAD, 1)
        // Background active-organization read-model & policy warm (#3424).
        .exactly(ORG_READ_MODEL, 1)
        .exactly(ORG_POLICY, 1)
        .exactly(ORG_POLICY_HISTORY, 1)
        .exactly(PRINCIPAL_HISTORY, 2);
    app.expect_requests(
        "restore the identity on a phone",
        &[(LAPTOP, RequestBudget::none()), (PHONE, restored)],
        |app| {
            app.world.recover_device(PHONE)?;
            app.device(PHONE).start_sync()
        },
    )?;
    // It refuses the name before it touches the phone's database.
    let refusal = app.world.recover_device(PHONE).unwrap_err().to_string();
    assert!(refusal.contains("phone exists already"), "{refusal}");

    let (note, other_note) = (app.note.clone(), app.other_note.clone());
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

/// How the laptop hears of what the recovered phone writes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Hints {
    Delivered,
    Lost,
}

/// When the phone writes its next text.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pace {
    /// After the server has the last one, so each text is an update of its own.
    Acknowledged,
    /// At once, so those that wait for the first upload go out together.
    Typed,
}

/// The first of `texts` is on both devices when the phone, recovered, writes
/// the others. The laptop ends with the last one, read in one pull if it heard
/// no hint. The file stays, and the laptop's answer reaches the phone.
fn expect_recovered_edits(
    seed: u64,
    texts: &[String],
    pace: Pace,
    hints: Hints,
) -> Result<(), SimError> {
    let mut app = Fixture::before_recovery(seed)?;
    let note = app.note.clone();
    let (first, edits) = texts.split_first().expect("a first text");
    app.device(LAPTOP).write_text(&note, first)?;
    // The phone recovers what the server already has.
    app.world.settle()?;
    app.world.recover_device(PHONE)?;
    app.device(PHONE).start_sync()?;
    app.world.settle()?;
    assert_eq!(&app.text(PHONE, &note), first);

    let uploads = match pace {
        Pace::Acknowledged => edits.len(),
        Pace::Typed => 2,
    };
    let heard = match hints {
        Hints::Delivered => RequestBudget::none()
            .exactly(DOCUMENT_PROJECTION, uploads)
            .exactly(DOCUMENT_SYNC, uploads)
            // To check who signed the phone's first edit.
            .exactly(DEVICE_CHAIN, 1),
        Hints::Lost => RequestBudget::none(),
    };
    let deaf = (hints == Hints::Lost).then(|| LAPTOP.to_owned());
    app.world.server()?.faults.lost_hint_devices.extend(deaf);
    let sent = RequestBudget::none().exactly(DOCUMENT_SYNC, uploads);
    app.expect_requests(
        "write on the recovered phone",
        &[(PHONE, sent), (LAPTOP, heard)],
        |app| {
            for text in edits {
                app.device(PHONE).write_text(&note, text)?;
                if pace == Pace::Acknowledged {
                    app.world.settle()?;
                }
            }
            Ok(())
        },
    )?;

    if hints == Hints::Lost {
        assert_eq!(&app.text(LAPTOP, &note), first);
        app.world.server()?.faults.lost_hint_devices.clear();
        let refresh = refresh_that_finds_one_note().exactly(DEVICE_CHAIN, 1);
        app.expect_requests("refresh the laptop", &[(LAPTOP, refresh)], |app| {
            app.world.refresh(LAPTOP)
        })?;
    }
    let last = texts.last().expect("a last text");
    assert_eq!(&app.text(LAPTOP, &note), last);

    let answer = format!("{last}\nfrom the laptop");
    app.device(LAPTOP).write_text(&note, &answer)?;
    app.world.settle()?;
    for device in [LAPTOP, PHONE] {
        assert_eq!(app.text(device, &note), answer);
        let held = app.device(device).read_file(&note, RECEIPT.0)?;
        assert_eq!(held.as_deref(), Some(RECEIPT.1));
        app.expect_healthy(device);
    }
    Ok(())
}

/// A note of 55 letters, and the 51 backspaces that once broke a recovered
/// device.
fn backspaces() -> Vec<String> {
    let texts = (4..=55).rev();
    texts
        .map(|left| format!("Groceries\n{}", "a".repeat(left)))
        .collect()
}

/// A note that grows by 24 letters.
fn typing() -> Vec<String> {
    let letters = "abcdefghijklmnopqrstuvwx";
    let texts = 0..=letters.len();
    texts
        .map(|typed| format!("Groceries\n{}", &letters[..typed]))
        .collect()
}

#[test]
fn backspaces_of_a_recovered_device_arrive_live() -> Result<(), SimError> {
    let pace = Pace::Acknowledged;
    expect_recovered_edits(0xA991_0042, &backspaces(), pace, Hints::Delivered)
}

#[test]
fn a_refresh_brings_every_missed_backspace_at_once() -> Result<(), SimError> {
    let pace = Pace::Acknowledged;
    expect_recovered_edits(0xA991_0043, &backspaces(), pace, Hints::Lost)
}

#[test]
fn typing_on_a_recovered_device_arrives_live() -> Result<(), SimError> {
    expect_recovered_edits(0xA991_0044, &typing(), Pace::Typed, Hints::Delivered)
}

#[test]
fn a_refresh_brings_missed_typing() -> Result<(), SimError> {
    expect_recovered_edits(0xA991_0045, &typing(), Pace::Typed, Hints::Lost)
}
