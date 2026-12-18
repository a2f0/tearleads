//! Structured-document editing benchmarks: a field patch on a contact, staged
//! and committed at once, and a row upsert on a calendar. A committed edit
//! goes through the Loro commit, the document's projector, and the contact
//! or calendar index beside FTS5.

use std::collections::HashMap;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::document_session_edit::Edit;

use crate::bench_case::{BenchCase, BenchCaseMeta, meta};
use crate::engine_fixture::{
    MutatingCall, document_request, event_fields, event_id, event_title, open_workspace,
    save_calendar, save_document, text_field, upsert_folder,
};
use crate::native_engine::NativeEngine;
use crate::rpc_envelope::expect_payload;
use crate::suites_engine_edit::{
    FOLDER_ID, edit_envelope, flush_envelope, open_session, snapshot_of,
};

const CONTACT_ID: &str = "contact-bench-edit";
const CALENDAR_ID: &str = "calendar-bench-edit";
const CALENDAR_ROWS: u64 = 30;

pub(crate) const STRUCTURED_CASES: &[BenchCaseMeta] = &[
    meta("engine.edit.contact-patch-fields-immediate", 50),
    meta("engine.edit.contact-patch-fields-staged", 50),
    meta("engine.edit.calendar-upsert-row-immediate", 50),
];

/// A workspace with a session open on one projected contact.
fn contact_session() -> Result<NativeEngine, String> {
    let engine = open_workspace()?;
    upsert_folder(&engine, FOLDER_ID, None, "Editing")?;
    let mut contact = document_request(CONTACT_ID, FOLDER_ID, "contact");
    for (key, value) in [
        ("firstName", "Ada"),
        ("lastName", "Lovelace"),
        ("nickname", "Countess"),
    ] {
        contact.fields.insert(key.to_owned(), text_field(value));
    }
    if !save_document(&engine, &contact)?.contact_projected {
        return Err("the contact was not projected".to_owned());
    }
    open_session(&engine, CONTACT_ID)?;
    Ok(engine)
}

fn nickname(step: u64) -> String {
    format!("Countess {step}")
}

/// One `nickname` patch per iteration in `mode`. A staged patch is flushed
/// in the untimed check, so every iteration stages onto a clean session.
fn contact_patch_case(id: &'static str, mode: pb::DocumentSessionCommitMode) -> BenchCase {
    let staged = mode == pb::DocumentSessionCommitMode::StageOnly;
    let flush = flush_envelope(CONTACT_ID);
    MutatingCall::case(
        id,
        50,
        contact_session,
        move |_, step| {
            let mut patch = HashMap::new();
            patch.insert("nickname".to_owned(), text_field(&nickname(step)));
            Ok(edit_envelope(
                CONTACT_ID,
                Edit::PatchFields(pb::PatchFieldsSessionEdit { patch }),
                mode,
            ))
        },
        move |engine, step, response| {
            let snapshot = snapshot_of(response)?;
            if snapshot.structured_fields.get("nickname") != Some(&nickname(step)) {
                return Err("the patched field did not reach the snapshot".to_owned());
            }
            if snapshot.unsaved_local_edits != staged {
                return Err(format!(
                    "unsaved_local_edits is {} after the patch",
                    snapshot.unsaved_local_edits
                ));
            }
            if staged {
                return expect_payload(&engine.call_raw(&flush)?);
            }
            if snapshot.contact_changed {
                Ok(())
            } else {
                Err("the contact projection did not change".to_owned())
            }
        },
    )
}

fn push_contact_edits(cases: &mut Vec<BenchCase>) {
    cases.push(contact_patch_case(
        "engine.edit.contact-patch-fields-immediate",
        pb::DocumentSessionCommitMode::Immediate,
    ));
    cases.push(contact_patch_case(
        "engine.edit.contact-patch-fields-staged",
        pb::DocumentSessionCommitMode::StageOnly,
    ));
}

/// A workspace with a session open on one calendar of [`CALENDAR_ROWS`] events.
fn calendar_session() -> Result<NativeEngine, String> {
    let engine = open_workspace()?;
    upsert_folder(&engine, FOLDER_ID, None, "Editing")?;
    save_calendar(&engine, CALENDAR_ID, FOLDER_ID, CALENDAR_ROWS)?;
    open_session(&engine, CALENDAR_ID)?;
    Ok(engine)
}

fn push_calendar_edit(cases: &mut Vec<BenchCase>) {
    cases.push(MutatingCall::case(
        "engine.edit.calendar-upsert-row-immediate",
        50,
        calendar_session,
        |_, step| {
            let row = step % CALENDAR_ROWS;
            Ok(edit_envelope(
                CALENDAR_ID,
                Edit::UpsertRow(pb::UpsertRowSessionEdit {
                    row_id: event_id(row),
                    fields: event_fields(row, step + 1),
                    replace_all_fields: false,
                    user_id: None,
                    at: None,
                }),
                pb::DocumentSessionCommitMode::Immediate,
            ))
        },
        |_, step, response| {
            let snapshot = snapshot_of(response)?;
            let row = step % CALENDAR_ROWS;
            let title = snapshot
                .rows
                .iter()
                .find(|candidate| candidate.id == event_id(row))
                .and_then(|found| found.fields.get("title"));
            let row_count = u64::try_from(snapshot.rows.len()).unwrap_or(u64::MAX);
            if title != Some(&event_title(row, step + 1)) || row_count != CALENDAR_ROWS {
                return Err(format!("event {row} was not updated in place"));
            }
            if snapshot.unsaved_local_edits || !snapshot.calendar_changed {
                return Err("the calendar projection did not change".to_owned());
            }
            Ok(())
        },
    ));
}

/// Builds the structured-document editing cases.
pub(crate) fn push_structured_cases(cases: &mut Vec<BenchCase>) {
    push_contact_edits(cases);
    push_calendar_edit(cases);
}
