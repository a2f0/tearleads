//! Warm read benchmarks over one populated workspace: container and document
//! listings, FTS5 search, and the `GetSliceSnapshot` slices the app renders
//! from. Nothing mutates the workspace after setup, so every case is a
//! pre-encoded request with a fixed-size response.

use std::rc::Rc;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::get_slice_snapshot_request::Params;
use tearleads_proto::engine::v1::get_slice_snapshot_response::State;

use crate::bench_case::{BenchCase, BenchCaseMeta, meta};
use crate::engine_fixture::{
    ORG_ID, SteadyCall, method, note_text, note_topic, open_workspace, save_calendar, save_note,
    upsert_folder,
};
use crate::native_engine::NativeEngine;

const ROOT_ID: &str = "ctr-bench-root";
const SMALL_FOLDER_ID: &str = "ctr-bench-small";
const LARGE_FOLDER_ID: &str = "ctr-bench-large";
const CALENDAR_ID: &str = "calendar-bench-read";
const LARGE_BLAME_NOTE_ID: &str = "note-bench-blame-100k";
const SMALL_FOLDER_NOTES: usize = 20;
const LARGE_FOLDER_NOTES: usize = 200;
/// Extra sibling folders, so the container listing is not trivially small.
const EXTRA_FOLDERS: usize = 8;
/// Root, the two note folders, and the extra folders.
const FOLDER_COUNT: usize = 3 + EXTRA_FOLDERS;
const CALENDAR_EVENTS: u64 = 30;
/// Paragraphs per listed note: about 600 bytes of indexed text.
const NOTE_PARAGRAPHS: usize = 4;
const SEARCH_LIMIT: u32 = 20;

pub(crate) const READ_CASES: &[BenchCaseMeta] = &[
    meta("engine.read.list-containers", 200),
    meta("engine.read.list-documents-20", 200),
    meta("engine.read.list-documents-200", 50),
    meta("engine.read.search-documents-fts5", 100),
    meta("engine.read.read-document", 200),
    meta("engine.read.inspect-document-blame-100k", 20),
    meta("engine.slice.explorer", 100),
    meta("engine.slice.document-session", 200),
    meta("engine.slice.calendar", 100),
    meta("engine.slice.org-manager", 200),
    meta("engine.slice.sync-queues", 200),
];

fn small_note_id(index: usize) -> String {
    format!("note-small-{index:03}")
}

fn expect_count(what: &str, actual: usize, expected: usize) -> Result<(), String> {
    if actual == expected {
        Ok(())
    } else {
        Err(format!("{what}: got {actual}, expected {expected}"))
    }
}

/// Seeds [`FOLDER_COUNT`] folders, 220 notes, and one 30-event calendar.
fn seed_workspace() -> Result<Rc<NativeEngine>, String> {
    let engine = Rc::new(open_workspace()?);
    upsert_folder(&engine, ROOT_ID, None, "Workspace")?;
    upsert_folder(&engine, SMALL_FOLDER_ID, Some(ROOT_ID), "Small folder")?;
    upsert_folder(&engine, LARGE_FOLDER_ID, Some(ROOT_ID), "Large folder")?;
    for index in 0..EXTRA_FOLDERS {
        upsert_folder(
            &engine,
            &format!("ctr-bench-extra-{index}"),
            Some(ROOT_ID),
            &format!("Project {index}"),
        )?;
    }
    for index in 0..SMALL_FOLDER_NOTES {
        save_note(
            &engine,
            &small_note_id(index),
            SMALL_FOLDER_ID,
            &note_text(index, NOTE_PARAGRAPHS),
        )?;
    }
    for index in 0..LARGE_FOLDER_NOTES {
        save_note(
            &engine,
            &format!("note-large-{index:03}"),
            LARGE_FOLDER_ID,
            &note_text(SMALL_FOLDER_NOTES + index, NOTE_PARAGRAPHS),
        )?;
    }

    save_calendar(&engine, CALENDAR_ID, ROOT_ID, CALENDAR_EVENTS)?;
    seed_large_blame_note(&engine)?;
    Ok(engine)
}

fn seed_large_blame_note(engine: &NativeEngine) -> Result<(), String> {
    let part_a = "Alice drafts section alpha with emoji 🚀 and accents é.\n".repeat(1_100);
    let part_b = "Bob appends section beta with CJK 日本語 prose.\n".repeat(1_100);
    let mut first = crate::engine_fixture::document_request(LARGE_BLAME_NOTE_ID, ROOT_ID, "note");
    "bench-blame-peer-a".clone_into(&mut first.runtime_peer_seed);
    first.text = Some(part_a.clone());
    let _: pb::SaveDocumentResponse = engine.call(method::SAVE_DOCUMENT, &first)?;

    let mut second = crate::engine_fixture::document_request(LARGE_BLAME_NOTE_ID, ROOT_ID, "note");
    "bench-blame-peer-b".clone_into(&mut second.runtime_peer_seed);
    second.text = Some(format!("{part_a}{part_b}"));
    let _: pb::SaveDocumentResponse = engine.call(method::SAVE_DOCUMENT, &second)?;
    Ok(())
}

fn list_documents(
    engine: &Rc<NativeEngine>,
    container_id: &str,
    expected: usize,
) -> Result<SteadyCall, String> {
    SteadyCall::new(
        engine,
        method::LIST_DOCUMENTS,
        &pb::ListDocumentsRequest {
            container_id: container_id.to_owned(),
        },
        |listed: &pb::ListDocumentsResponse| {
            expect_count("documents listed", listed.documents.len(), expected)
        },
    )
}

fn push_query_cases(engine: &Rc<NativeEngine>, cases: &mut Vec<BenchCase>) -> Result<(), String> {
    cases.push(
        SteadyCall::new(
            engine,
            method::LIST_CONTAINERS,
            &pb::ListContainersRequest {
                organization_id: Some(ORG_ID.to_owned()),
            },
            |listed: &pb::ListContainersResponse| {
                expect_count("containers listed", listed.containers.len(), FOLDER_COUNT)
            },
        )?
        .into_case("engine.read.list-containers", 200),
    );
    cases.push(
        list_documents(engine, SMALL_FOLDER_ID, SMALL_FOLDER_NOTES)?
            .into_case("engine.read.list-documents-20", 200),
    );
    cases.push(
        list_documents(engine, LARGE_FOLDER_ID, LARGE_FOLDER_NOTES)?
            .into_case("engine.read.list-documents-200", 50),
    );

    // One note in eight carries each topic word, so 28 of the 220 notes match
    // and the search returns the first page of them.
    let mut search = pb::SearchDocumentsRequest::default();
    note_topic(3).clone_into(&mut search.query);
    search.limit = Some(SEARCH_LIMIT);
    cases.push(
        SteadyCall::new(
            engine,
            method::SEARCH_DOCUMENTS,
            &search,
            |found: &pb::SearchDocumentsResponse| {
                expect_count(
                    "search hits returned",
                    found.local_ids.len(),
                    SEARCH_LIMIT as usize,
                )?;
                let matching = (0..SMALL_FOLDER_NOTES + LARGE_FOLDER_NOTES)
                    .filter(|index| note_topic(*index) == note_topic(3))
                    .count();
                expect_count(
                    "search hits in total",
                    usize::try_from(found.total_count).unwrap_or(usize::MAX),
                    matching,
                )
            },
        )?
        .into_case("engine.read.search-documents-fts5", 100),
    );

    let expected_text = note_text(0, NOTE_PARAGRAPHS);
    cases.push(
        SteadyCall::new(
            engine,
            method::READ_DOCUMENT,
            &pb::ReadDocumentRequest {
                local_id: small_note_id(0),
            },
            |read: &pb::ReadDocumentResponse| {
                if read.text == expected_text {
                    Ok(())
                } else {
                    Err(format!("read {} bytes of unexpected text", read.text.len()))
                }
            },
        )?
        .into_case("engine.read.read-document", 200),
    );
    cases.push(
        SteadyCall::new(
            engine,
            method::INSPECT_DOCUMENT_BLAME,
            &pb::InspectDocumentBlameRequest {
                local_id: LARGE_BLAME_NOTE_ID.to_owned(),
                app_kind: None,
                max_characters: None,
                stop_index: None,
            },
            |resp: &pb::InspectDocumentBlameResponse| {
                let chars = resp
                    .blame
                    .as_ref()
                    .and_then(|b| b.text_blame.as_ref())
                    .map_or(0, |tb| tb.total_character_count);
                if chars > 100_000 {
                    Ok(())
                } else {
                    Err(format!("expected >100k blamed chars, got {chars}"))
                }
            },
        )?
        .into_case("engine.read.inspect-document-blame-100k", 20),
    );
    Ok(())
}

fn slice_call<C>(
    engine: &Rc<NativeEngine>,
    slice: &str,
    params: Params,
    check: C,
) -> Result<SteadyCall, String>
where
    C: FnOnce(&State) -> Result<(), String>,
{
    SteadyCall::new(
        engine,
        method::GET_SLICE_SNAPSHOT,
        &pb::GetSliceSnapshotRequest {
            params: Some(params),
        },
        |snapshot: &pb::GetSliceSnapshotResponse| {
            if snapshot.slice != slice {
                return Err(format!("asked for {slice}, got {}", snapshot.slice));
            }
            check(snapshot.state.as_ref().ok_or("slice has no state")?)
        },
    )
}

fn wrong_state(slice: &str) -> Result<(), String> {
    Err(format!("the {slice} slice returned another slice's state"))
}

/// The slices that carry document content: explorer, document session, calendar.
fn push_content_slice_cases(
    engine: &Rc<NativeEngine>,
    cases: &mut Vec<BenchCase>,
) -> Result<(), String> {
    cases.push(
        slice_call(
            engine,
            "explorer",
            Params::Explorer(pb::ExplorerSliceParams {
                organization_id: Some(ORG_ID.to_owned()),
                container_id: Some(SMALL_FOLDER_ID.to_owned()),
                search_query: None,
                limit: Some(50),
            }),
            |state| match state {
                State::Explorer(explorer) => {
                    expect_count(
                        "explorer containers",
                        explorer.containers.len(),
                        FOLDER_COUNT,
                    )?;
                    expect_count(
                        "explorer documents",
                        explorer.documents.len(),
                        SMALL_FOLDER_NOTES,
                    )
                }
                _ => wrong_state("explorer"),
            },
        )?
        .into_case("engine.slice.explorer", 100),
    );

    let expected_text = note_text(0, NOTE_PARAGRAPHS);
    cases.push(
        slice_call(
            engine,
            "document-session",
            Params::DocumentSession(pb::DocumentSessionSliceParams {
                local_id: Some(small_note_id(0)),
            }),
            |state| match state {
                State::DocumentSession(session) => {
                    let text = session.document.as_ref().map(|doc| doc.text.as_str());
                    if text != Some(expected_text.as_str()) {
                        return Err("the session slice holds another text".to_owned());
                    }
                    expect_count("linked containers", session.container_ids.len(), 1)
                }
                _ => wrong_state("document-session"),
            },
        )?
        .into_case("engine.slice.document-session", 200),
    );

    cases.push(
        slice_call(
            engine,
            "calendar",
            Params::Calendar(pb::CalendarSliceParams {
                start_date: Some("2026-07-01".to_owned()),
                end_date: Some("2026-07-31".to_owned()),
            }),
            |state| match state {
                State::Calendar(calendar) => expect_count(
                    "calendar items",
                    calendar.items.len(),
                    usize::try_from(CALENDAR_EVENTS).unwrap_or(usize::MAX),
                ),
                _ => wrong_state("calendar"),
            },
        )?
        .into_case("engine.slice.calendar", 100),
    );
    cases.push(
        SteadyCall::new(
            engine,
            method::INSPECT_DOCUMENT_BLAME,
            &pb::InspectDocumentBlameRequest {
                local_id: LARGE_BLAME_NOTE_ID.to_owned(),
                app_kind: None,
                max_characters: None,
                stop_index: None,
            },
            |resp: &pb::InspectDocumentBlameResponse| {
                let chars = resp
                    .blame
                    .as_ref()
                    .and_then(|b| b.text_blame.as_ref())
                    .map_or(0, |tb| tb.total_character_count);
                if chars > 100_000 {
                    Ok(())
                } else {
                    Err(format!("expected >100k blamed chars, got {chars}"))
                }
            },
        )?
        .into_case("engine.read.inspect-document-blame-100k", 20),
    );
    Ok(())
}

/// The slices that carry organization and sync status.
fn push_status_slice_cases(
    engine: &Rc<NativeEngine>,
    cases: &mut Vec<BenchCase>,
) -> Result<(), String> {
    cases.push(
        slice_call(
            engine,
            "org-manager",
            Params::OrgManager(pb::OrgManagerSliceParams {
                organization_id: Some(ORG_ID.to_owned()),
                requester_user_id: None,
            }),
            |state| match state {
                State::OrgManager(manager) if manager.read_model.is_some() => Ok(()),
                State::OrgManager(_) => Err("no organization read model".to_owned()),
                _ => wrong_state("org-manager"),
            },
        )?
        .into_case("engine.slice.org-manager", 200),
    );

    cases.push(
        slice_call(
            engine,
            "sync-queues",
            Params::SyncQueues(pb::SyncQueuesSliceParams {
                lane: None,
                status: None,
                limit: Some(50),
            }),
            |state| match state {
                State::SyncQueues(queues) => expect_count(
                    "orphaned documents",
                    usize::try_from(queues.orphaned_document_count).unwrap_or(usize::MAX),
                    0,
                ),
                _ => wrong_state("sync-queues"),
            },
        )?
        .into_case("engine.slice.sync-queues", 200),
    );
    cases.push(
        SteadyCall::new(
            engine,
            method::INSPECT_DOCUMENT_BLAME,
            &pb::InspectDocumentBlameRequest {
                local_id: LARGE_BLAME_NOTE_ID.to_owned(),
                app_kind: None,
                max_characters: None,
                stop_index: None,
            },
            |resp: &pb::InspectDocumentBlameResponse| {
                let chars = resp
                    .blame
                    .as_ref()
                    .and_then(|b| b.text_blame.as_ref())
                    .map_or(0, |tb| tb.total_character_count);
                if chars > 100_000 {
                    Ok(())
                } else {
                    Err(format!("expected >100k blamed chars, got {chars}"))
                }
            },
        )?
        .into_case("engine.read.inspect-document-blame-100k", 20),
    );
    Ok(())
}

/// Builds the warm read and slice cases over one seeded workspace.
///
/// # Errors
/// Returns a diagnostic if the workspace cannot be seeded or a read is wrong.
pub(crate) fn push_read_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let engine = seed_workspace()?;
    push_query_cases(&engine, cases)?;
    push_content_slice_cases(&engine, cases)?;
    push_status_slice_cases(&engine, cases)
}
