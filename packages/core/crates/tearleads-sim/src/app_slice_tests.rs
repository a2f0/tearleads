//! Every slice of the app, read after a peer's writes synced.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::document_session_edit::Edit;

use crate::app_scenario_fixture::{Fixture, LAPTOP, PHONE};
use crate::error::SimError;

fn fields(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

#[test]
fn every_slice_shows_what_synced() -> Result<(), SimError> {
    let mut app = Fixture::settled(0xA991_0010)?;
    let folder = app.folder.clone();
    let contact = app.world.add_document(&folder, "contact", "")?;
    let calendar = app.world.add_document(&folder, "calendar", "")?;
    for device in [LAPTOP, PHONE] {
        app.device(device).refresh_tree()?;
    }
    app.world.settle()?;
    app.device(LAPTOP).edit_document(
        &contact,
        Edit::SetField(pb::SetFieldSessionEdit {
            key: "nickname".to_owned(),
            value: Some("Ada".to_owned()),
        }),
    )?;
    app.device(LAPTOP).edit_document(
        &calendar,
        Edit::UpsertRow(pb::UpsertRowSessionEdit {
            row_id: "review".to_owned(),
            fields: fields(&[
                ("title", "Review"),
                ("startDate", "2026-07-02"),
                ("endDate", "2026-07-02"),
                ("allDay", "true"),
            ]),
            replace_all_fields: false,
            user_id: None,
            at: None,
        }),
    )?;
    app.world.settle()?;

    let note = app.note.clone();
    let phone = app.device(PHONE);
    let contacts = phone.slice(pb::ContactsSliceParams::default())?.state;
    assert_eq!(contacts.contacts.len(), 1);
    assert_eq!(contacts.contacts[0].nickname, "Ada");

    let july = phone
        .slice(pb::CalendarSliceParams {
            start_date: Some("2026-07-01".to_owned()),
            end_date: Some("2026-07-31".to_owned()),
        })?
        .state;
    assert_eq!(july.items.len(), 1);
    assert_eq!(july.items[0].title, "Review");
    let august = phone
        .slice(pb::CalendarSliceParams {
            start_date: Some("2026-08-01".to_owned()),
            end_date: Some("2026-08-31".to_owned()),
        })?
        .state;
    assert_eq!(august.items, []);

    let favorites = phone
        .slice(pb::FavoritesSliceParams {
            container_ids: vec![folder.clone()],
            document_local_ids: vec![note.clone()],
        })?
        .state;
    assert_eq!(
        favorites.containers[0].display_name.as_deref(),
        Some("Plans")
    );
    assert_eq!(favorites.documents[0].title, "Groceries");

    let runtime = phone.slice(pb::RuntimeSliceParams {})?.state;
    assert!(runtime.sync_initialized && runtime.authenticated && runtime.tree_ready);
    let monitor = phone.slice(pb::SystemMonitorSliceParams::default())?.state;
    assert_eq!(monitor.schema_version, runtime.schema_version);
    assert_eq!(monitor.recent_incidents, []);
    let organizations = phone.slice(pb::OrgManagerSliceParams::default())?.state;
    assert_eq!(organizations.paused_organization_ids, [""; 0]);

    assert_eq!(app.titles(PHONE).len(), 4);
    assert_eq!(app.text(PHONE, &note), "Groceries\nmilk");
    assert_eq!(app.queued_updates(PHONE, &note), 0);
    app.expect_healthy(PHONE);
    Ok(())
}
