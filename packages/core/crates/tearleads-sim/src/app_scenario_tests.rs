//! Scenarios of the app on two devices of one user, asserted on the slices its
//! views render and on the requests each device sends.
//!
//! Every budget names the exact requests the engine needs. The app's own views
//! can add to them: Explorer asks for a listing when it opens, though an open
//! one adds nothing when its data changes.

use tearleads_proto::engine::v1 as pb;

use crate::app_scenario_fixture::{
    DEVICE_CHAIN, DOCUMENT_LISTING, DOCUMENT_PROJECTION, DOCUMENT_SYNC, FOLDER_LISTING,
    FOLDER_PROJECTION, Fixture, LAPTOP, PHONE, WS_TICKET, and_finds_one, and_reads_one,
    settled_reconnect, settled_restart,
};
use crate::error::SimError;
use crate::request_log::RequestBudget;

/// What a device that keeps its socket sends for one edited note of a peer.
fn pulls_one_note() -> RequestBudget {
    and_reads_one(RequestBudget::none(), DOCUMENT_PROJECTION)
}

#[test]
fn edits_on_two_devices_converge() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0001)?;
    let note = app.note.clone();
    let shown = pb::DocumentSessionSliceParams {
        local_id: Some(note.clone()),
    };
    let before = app.device(PHONE).slice(shown.clone())?.revision;

    app.expect_requests(
        "an edit reaches the open peer",
        &[
            (LAPTOP, RequestBudget::none().exactly(DOCUMENT_SYNC, 1)),
            (PHONE, pulls_one_note()),
        ],
        |app| app.device(LAPTOP).write_text(&note, "Market\nmilk"),
    )?;
    assert_eq!(app.text(PHONE, &note), "Market\nmilk");
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    // A view reads its slice again only when the revision has moved.
    assert!(app.device(PHONE).slice(shown)?.revision > before);

    // Both write before either hears of the other, so each pulls once more.
    // The laptop has not read the phone's signing key yet.
    app.expect_requests(
        "concurrent edits",
        &[
            (
                LAPTOP,
                RequestBudget::none()
                    .exactly(DEVICE_CHAIN, 1)
                    .exactly(DOCUMENT_PROJECTION, 1)
                    .exactly(DOCUMENT_SYNC, 2),
            ),
            (
                PHONE,
                RequestBudget::none()
                    .exactly(DOCUMENT_PROJECTION, 1)
                    .exactly(DOCUMENT_SYNC, 2),
            ),
        ],
        |app| {
            app.device(LAPTOP).write_text(&note, "Market\nmilk\neggs")?;
            app.device(PHONE).write_text(&note, "Market\noat milk")
        },
    )?;
    let merged = app.text(LAPTOP, &note);
    assert_eq!(merged, app.text(PHONE, &note));
    assert!(
        merged.contains("eggs") && merged.contains("oat milk"),
        "{merged}"
    );
    app.expect_healthy(LAPTOP);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn an_offline_queue_drains_on_reconnect() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0002)?;
    let (note, other_note) = (app.note.clone(), app.other_note.clone());

    app.expect_requests(
        "work offline",
        &[
            (PHONE, RequestBudget::none()),
            (LAPTOP, RequestBudget::none()),
        ],
        |app| {
            app.device(PHONE).go_offline()?;
            app.device(PHONE)
                .write_text(&note, "Groceries\nmilk\neggs")?;
            app.device(PHONE)
                .write_text(&note, "Groceries\nmilk\neggs\nflour")?;
            app.device(PHONE).write_text(&other_note, "Films\nDune")
        },
    )?;
    assert_eq!(app.titles(PHONE), ["Films", "Groceries"]);
    assert_eq!(app.queued_updates(PHONE, &note), 2);
    assert_eq!(app.queued_updates(PHONE, &other_note), 1);
    assert_eq!(app.titles(LAPTOP), ["Books", "Groceries"]);

    app.expect_requests(
        "go online",
        &[(
            PHONE,
            settled_reconnect()
                .exactly(DOCUMENT_LISTING, 1)
                // One upload per note, however many edits it holds.
                .exactly(DOCUMENT_SYNC, 2),
        )],
        |app| app.device(PHONE).go_online(),
    )?;
    assert_eq!(app.queued_updates(PHONE, &note), 0);
    assert_eq!(app.queued_updates(PHONE, &other_note), 0);
    assert_eq!(app.titles(LAPTOP), ["Films", "Groceries"]);
    assert_eq!(app.text(LAPTOP, &note), "Groceries\nmilk\neggs\nflour");

    // The queue is in the database, so it outlives the app that filled it, and
    // an app opened offline sends it once the network is back.
    app.expect_silent_phone("open the app offline", |app| {
        app.device(PHONE).go_offline()?;
        app.device(PHONE).write_text(&note, "Shop\nmilk")?;
        app.device(PHONE).close();
        app.device(PHONE).open()?;
        app.device(PHONE).start_sync()
    })?;
    assert_eq!(app.queued_updates(PHONE, &note), 1);
    app.expect_requests(
        "go online after a restart",
        &[(
            PHONE,
            // What it verified was in memory, so it reads the note's writers
            // again before it uploads.
            and_finds_one(settled_restart(), DOCUMENT_PROJECTION).exactly(DEVICE_CHAIN, 1),
        )],
        |app| app.device(PHONE).go_online(),
    )?;
    assert_eq!(app.queued_updates(PHONE, &note), 0);
    assert_eq!(app.titles(LAPTOP), ["Films", "Shop"]);
    app.expect_healthy(PHONE);
    app.expect_healthy(LAPTOP);
    Ok(())
}

fn commit_with_lost_response(seed: u64) -> Result<(Fixture, String, usize), SimError> {
    let mut app = Fixture::settled(seed)?;
    let note = app.note.clone();
    let stored = |app: &Fixture| app.world.server().unwrap().documents[&note].updates.len();
    let before = stored(&app);
    app.device(PHONE).write_text(&note, "Market\nmilk")?;
    while stored(&app) == before {
        assert!(app.device(PHONE).deliver_next()?, "the edit was never sent");
    }
    // Losing the network loses the answer, so the phone still owes the edit.
    app.device(PHONE).go_offline()?;
    assert_eq!(app.queued_updates(PHONE, &note), 1);
    Ok((app, note, before))
}

fn queued_local_entries(
    app: &mut Fixture,
    local_id: &str,
) -> Result<Vec<(String, Option<String>)>, SimError> {
    let params = pb::DocumentHistorySliceParams {
        local_id: Some(local_id.to_owned()),
        include_payloads: true,
        limit: None,
    };
    let history = app.device(PHONE).slice(params)?.state;
    Ok(history
        .updates
        .iter()
        .filter(|update| update.status == "queued_local")
        .map(|update| {
            (
                update
                    .update_id
                    .clone()
                    .expect("queued_local entry has an update_id"),
                update.update_data.clone(),
            )
        })
        .collect())
}

#[test]
fn an_edit_whose_answer_was_lost_is_stored_once() -> Result<(), SimError> {
    let (mut app, note, before) = commit_with_lost_response(0xA991_0025)?;

    // The phone encrypts the edit again, so the server refuses it. The phone
    // then pulls, and finds the edit among the stored updates.
    let budget = settled_reconnect()
        .exactly(DOCUMENT_LISTING, 1)
        .exactly(DOCUMENT_SYNC, 2);
    app.expect_requests("send it again", &[(PHONE, budget)], |app| {
        app.device(PHONE).go_online()
    })?;
    assert_eq!(app.queued_updates(PHONE, &note), 0);
    assert_eq!(
        app.world.server().unwrap().documents[&note].updates.len(),
        before + 1
    );
    assert_eq!(app.text(LAPTOP, &note), "Market\nmilk");
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn an_edit_whose_answer_was_lost_is_stored_once_after_restart() -> Result<(), SimError> {
    let (mut app, note, before) = commit_with_lost_response(0xA991_0026)?;
    let queued_before_restart = queued_local_entries(&mut app, &note)?;
    assert_eq!(queued_before_restart.len(), 1);
    let expected_update_id = queued_before_restart[0].0.clone();

    // Restart on the same DB while offline; the queued update id survives.
    app.expect_silent_phone("restart offline with lost commit response", |app| {
        app.device(PHONE).close();
        app.device(PHONE).open()?;
        app.device(PHONE).start_sync()
    })?;
    assert_eq!(
        queued_local_entries(&mut app, &note)?,
        queued_before_restart
    );

    // Replaying after restart re-encrypts the edit with the same update id, so
    // the server refuses the duplicate id with 409 and the phone pulls to settle.
    app.device(PHONE).go_online()?;
    app.world.settle()?;
    assert_eq!(app.queued_updates(PHONE, &note), 0);
    {
        let server = app.world.server().unwrap();
        let stored_updates = &server.documents[&note].updates;
        assert_eq!(stored_updates.len(), before + 1);
        assert_eq!(stored_updates.last().unwrap().update_id, expected_update_id);
    }
    assert_eq!(app.text(LAPTOP, &note), "Market\nmilk");
    assert_eq!(app.text(PHONE, &note), "Market\nmilk");
    app.expect_healthy(PHONE);
    app.expect_healthy(LAPTOP);
    Ok(())
}

#[test]
fn two_quick_edits_and_restart_queue_each_edit_once() -> Result<(), SimError> {
    for sync_between in [false, true] {
        let mut app = Fixture::settled(if sync_between {
            0xA991_0027
        } else {
            0xA991_0028
        })?;
        let note = app.note.clone();
        let before = app.world.server().unwrap().documents[&note].updates.len();
        if sync_between {
            // Partition the phone while keeping it online so edit 1 launches a
            // live sync pass whose HTTP failure arrives after edit 2 commits.
            app.world
                .server()
                .unwrap()
                .faults
                .partitioned_devices
                .insert(PHONE.to_owned());
        } else {
            app.device(PHONE).go_offline()?;
        }
        app.device(PHONE)
            .write_text(&note, "Groceries\nmilk\nfirst")?;
        app.device(PHONE)
            .write_text(&note, "Groceries\nmilk\nfirst\nsecond")?;
        if sync_between {
            assert!(
                app.device(PHONE).deliver_next()?,
                "edit 1 should have an in-flight sync request"
            );
            app.device(PHONE).go_offline()?;
        }
        app.device(PHONE).close();
        app.device(PHONE).open()?;
        app.device(PHONE).start_sync()?;

        let queued = queued_local_entries(&mut app, &note)?;
        assert_eq!(queued.len(), 2, "sync_between={sync_between}");
        assert_ne!(queued[0].0, queued[1].0, "sync_between={sync_between}");
        assert!(queued[0].1.is_some() && queued[1].1.is_some());
        assert_ne!(queued[0].1, queued[1].1, "sync_between={sync_between}");

        app.device(PHONE).go_online()?;
        app.world.settle()?;
        assert_eq!(app.queued_updates(PHONE, &note), 0);
        // Offline edits coalesce into one uploaded update; an edit already
        // transmitted before a network partition preserves its update_id so
        // lost-ack 409 recovery never overwrites earliest-accepted attribution.
        assert_eq!(
            app.world.server().unwrap().documents[&note].updates.len(),
            before + if sync_between { 2 } else { 1 },
            "sync_between={sync_between}"
        );
        assert_eq!(app.text(LAPTOP, &note), "Groceries\nmilk\nfirst\nsecond");
        assert_eq!(app.text(PHONE, &note), "Groceries\nmilk\nfirst\nsecond");
        app.expect_healthy(PHONE);
        app.expect_healthy(LAPTOP);
    }
    Ok(())
}

/// What finding one changed note by listing costs, on top of the listing.
fn lists_and_pulls_one_note() -> RequestBudget {
    pulls_one_note()
        .exactly(FOLDER_LISTING, 1)
        .exactly(DOCUMENT_LISTING, 1)
}

#[test]
fn a_lost_document_hint_is_recovered() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0003)?;
    let note = app.note.clone();
    let shown = app.explorer_revision(PHONE);

    // Lost with the socket: the note is found when the phone reconnects, and
    // the note that did not change is not read.
    app.expect_silent_phone("a peer edits while the phone is away", |app| {
        app.device(PHONE).go_offline()?;
        app.device(LAPTOP).write_text(&note, "Market\nmilk")
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Groceries"]);
    app.expect_requests(
        "reconnect",
        &[(PHONE, lists_and_pulls_one_note().exactly(WS_TICKET, 1))],
        |app| app.device(PHONE).go_online(),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    // An open Explorer reads its slice again only when the revision has moved.
    let recovered = app.explorer_revision(PHONE);
    assert!(recovered > shown);

    // Lost on an open socket: nothing tells the phone until the user refreshes.
    app.world
        .server()?
        .faults
        .lost_hint_devices
        .insert(PHONE.to_owned());
    app.expect_silent_phone("a hint is lost", |app| {
        app.device(LAPTOP).write_text(&note, "Shop\nmilk")
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    app.expect_requests("refresh", &[(PHONE, lists_and_pulls_one_note())], |app| {
        app.device(PHONE).refresh_tree()
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Shop"]);
    assert!(app.explorer_revision(PHONE) > recovered);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn folder_changes_missed_while_offline_are_recovered() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0004)?;
    let folder = app.folder.clone();

    app.device(PHONE).go_offline()?;
    app.expect_requests(
        "a peer renames a folder",
        &[
            (PHONE, RequestBudget::none()),
            (LAPTOP, RequestBudget::none().exactly(DOCUMENT_SYNC, 1)),
        ],
        |app| app.device(LAPTOP).rename_folder(&folder, "Projects"),
    )?;
    assert_eq!(app.folder_names(PHONE), ["Home", "Plans"]);
    let shown = app.explorer_revision(PHONE);
    app.expect_phone_reads(
        "reconnect after the rename",
        and_finds_one(settled_reconnect(), FOLDER_PROJECTION),
        |app| app.device(PHONE).go_online(),
    )?;
    assert_eq!(app.folder_names(PHONE), ["Home", "Projects"]);
    let renamed = app.explorer_revision(PHONE);
    assert!(renamed > shown);

    app.device(PHONE).go_offline()?;
    app.world.add_folder("Archive")?;
    assert_eq!(app.folder_names(PHONE), ["Home", "Projects"]);
    app.expect_phone_reads(
        "reconnect after a peer added a folder",
        and_finds_one(settled_reconnect(), FOLDER_PROJECTION),
        |app| app.device(PHONE).go_online(),
    )?;
    assert_eq!(app.folder_names(PHONE), ["Archive", "Home", "Projects"]);
    assert!(app.explorer_revision(PHONE) > renamed);
    app.expect_healthy(PHONE);
    Ok(())
}

/// What a restart costs after a peer changed one note or folder. The peer's
/// signing key was verified in memory, so it is read again too.
fn restart_after_a_peers_write(projection: &str) -> RequestBudget {
    and_finds_one(settled_restart(), projection).exactly(DEVICE_CHAIN, 1)
}

#[test]
fn a_restart_reads_only_what_changed() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0005)?;
    let note = app.note.clone();

    // The database alone shows everything, before sync runs.
    app.expect_silent_phone("open without sync", |app| {
        app.device(PHONE).close();
        app.device(PHONE).open()
    })?;
    let runtime = app.device(PHONE).slice(pb::RuntimeSliceParams {})?.state;
    assert!(!runtime.sync_initialized);
    assert_eq!(app.titles(PHONE), ["Books", "Groceries"]);
    assert_eq!(app.text(PHONE, &note), "Groceries\nmilk");

    app.expect_requests("settled restart", &[(PHONE, settled_restart())], |app| {
        app.device(PHONE).start_sync()
    })?;
    app.expect_healthy(PHONE);

    // An edit moves its folder in the listing, so the folder is listed again,
    // but the device knows its own update and reads no note.
    app.device(PHONE)
        .write_text(&note, "Groceries\nmilk\neggs")?;
    app.world.settle()?;
    app.expect_phone_restart(
        "restart after a local edit",
        settled_restart().exactly(DOCUMENT_LISTING, 1),
        |_| Ok(()),
    )?;

    // A note edited while the app was closed is the only one it reads.
    app.expect_phone_restart(
        "restart after a peer's edit",
        restart_after_a_peers_write(DOCUMENT_PROJECTION),
        |app| app.device(LAPTOP).write_text(&note, "Market\nmilk"),
    )?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);

    // So is a folder renamed while the app was closed.
    let folder = app.folder.clone();
    app.expect_phone_restart(
        "restart after a peer's rename",
        restart_after_a_peers_write(FOLDER_PROJECTION),
        |app| app.device(LAPTOP).rename_folder(&folder, "Projects"),
    )?;
    assert_eq!(app.folder_names(PHONE), ["Home", "Projects"]);
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn an_idle_device_lists_folders_once() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0006)?;
    app.expect_requests("offline and back", &[(PHONE, settled_reconnect())], |app| {
        app.device(PHONE).go_offline()?;
        app.device(PHONE).go_online()
    })?;
    app.expect_requests("gateway restart", &[(PHONE, settled_reconnect())], |app| {
        app.device(PHONE).lose_socket();
        Ok(())
    })?;
    app.expect_requests(
        "sync now",
        &[(PHONE, RequestBudget::none().exactly(FOLDER_LISTING, 1))],
        |app| app.device(PHONE).sync_now(),
    )?;
    app.expect_healthy(PHONE);
    Ok(())
}

#[test]
fn a_reconnect_lists_the_folder_of_an_own_edit_once() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0007)?;
    let note = app.note.clone();
    app.device(PHONE).write_text(&note, "Market\nmilk")?;
    app.world.settle()?;
    assert_eq!(app.queued_updates(PHONE, &note), 0);

    app.expect_silent_phone("disconnect", |app| app.device(PHONE).go_offline())?;
    // The edit moved its folder, and the listing names an update the phone
    // wrote itself, so no note is read.
    app.expect_phone_reads(
        "reconnect after an edit",
        settled_reconnect().exactly(DOCUMENT_LISTING, 1),
        |app| app.device(PHONE).go_online(),
    )?;
    app.expect_phone_reads("reconnect again", settled_reconnect(), |app| {
        app.device(PHONE).go_offline()?;
        app.device(PHONE).go_online()
    })?;
    assert_eq!(app.titles(PHONE), ["Books", "Market"]);
    app.expect_healthy(PHONE);
    Ok(())
}
