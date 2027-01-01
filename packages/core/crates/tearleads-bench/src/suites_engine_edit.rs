//! Interactive note editing benchmarks: `OpenDocumentSession`, then
//! `ApplyDocumentSessionEdit` keystrokes committed at once, staged, and
//! flushed, through the Loro commit and note projector (with deferred FTS5
//! reindexing flushed on demand by `SearchDocuments`); plus `SaveDocument`,
//! the write path that needs no session.
//!
//! Every case rebuilds its workspace per sample batch (see
//! [`MutatingCall`]), so a keystroke case measures the first keystrokes of a
//! fresh session unless its name says how much history came first.

use tearleads_proto::encode_rpc_request;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::engine::v1::apply_document_session_edit_request::Operation;
use tearleads_proto::engine::v1::document_session_edit::Edit;

use crate::bench_case::{BenchCase, BenchCaseMeta, meta};
use crate::engine_fixture::{
    MutatingCall, PEER_SEED, document_request, method, note_text, open_workspace, save_note,
    upsert_folder,
};
use crate::native_engine::NativeEngine;
use crate::rpc_envelope::expect_payload;

pub(crate) const FOLDER_ID: &str = "ctr-bench-edit";
const NOTE_ID: &str = "note-bench-edit";
/// Paragraphs in the edited note: about 2.4 KB of text.
const NOTE_PARAGRAPHS: usize = 16;
/// Keystrokes staged before one flush.
const STAGED_KEYSTROKES: u64 = 16;
/// Committed keystrokes a session already holds in the deep-history case.
const DEEP_HISTORY_EDITS: u64 = 200;

pub(crate) const EDIT_CASES: &[BenchCaseMeta] = &[
    meta("engine.edit.open-session", 50),
    meta("engine.edit.note-splice-immediate", 50),
    meta("engine.edit.note-splice-immediate-after-200-edits", 10),
    meta("engine.edit.note-splice-staged", 50),
    meta("engine.edit.note-flush-staged-16", 25),
    meta("engine.edit.note-search-flushes-deferred-fts5", 25),
    meta("engine.edit.save-document-note", 50),
];

/// Opens a writable editing session on `local_id`.
///
/// # Errors
/// Returns a diagnostic if the session cannot be opened for writing.
pub(crate) fn open_session(engine: &NativeEngine, local_id: &str) -> Result<(), String> {
    let response: pb::OpenDocumentSessionResponse =
        engine.call(method::OPEN_SESSION, &open_request(local_id))?;
    match response.snapshot {
        Some(snapshot) if snapshot.can_write => Ok(()),
        Some(_) => Err(format!("the session on {local_id} is read-only")),
        None => Err(format!("opening {local_id} returned no snapshot")),
    }
}

fn open_request(local_id: &str) -> pb::OpenDocumentSessionRequest {
    let mut request = pb::OpenDocumentSessionRequest::default();
    local_id.clone_into(&mut request.local_id);
    PEER_SEED.clone_into(&mut request.runtime_peer_seed);
    request
}

/// Encodes one `ApplyDocumentSessionEdit` request applying `edit` in `mode`.
pub(crate) fn edit_envelope(
    local_id: &str,
    edit: Edit,
    mode: pb::DocumentSessionCommitMode,
) -> Vec<u8> {
    encode_rpc_request(
        method::APPLY_SESSION_EDIT,
        &pb::ApplyDocumentSessionEditRequest {
            local_id: local_id.to_owned(),
            operation: Some(Operation::EditOperation(pb::ApplySessionEditOperation {
                edit: Some(pb::DocumentSessionEdit { edit: Some(edit) }),
                commit_mode: mode.into(),
                user_id: None,
                base_version: None,
            })),
            encryption: None,
        },
    )
}

/// Encodes the request that commits every edit staged on `local_id`.
pub(crate) fn flush_envelope(local_id: &str) -> Vec<u8> {
    encode_rpc_request(
        method::APPLY_SESSION_EDIT,
        &pb::ApplyDocumentSessionEditRequest {
            local_id: local_id.to_owned(),
            operation: Some(Operation::Action(pb::DocumentSessionAction::Flush.into())),
            encryption: None,
        },
    )
}

/// One typed character appended `offset` characters into the note.
fn keystroke(offset: u64, mode: pb::DocumentSessionCommitMode) -> Vec<u8> {
    edit_envelope(
        NOTE_ID,
        Edit::SpliceText(pb::SpliceTextSessionEdit {
            pos: offset,
            delete_len: 0,
            insert: "x".to_owned(),
            encoding: pb::TextSpliceEncoding::Unicode.into(),
        }),
        mode,
    )
}

/// Takes the snapshot out of an edit response.
///
/// # Errors
/// Returns a diagnostic if the engine answered without one.
pub(crate) fn snapshot_of(
    response: pb::ApplyDocumentSessionEditResponse,
) -> Result<pb::DocumentSessionSnapshot, String> {
    response
        .snapshot
        .ok_or_else(|| "the edit returned no snapshot".to_owned())
}

/// Fails unless the note holds `expected_len` bytes ending in a typed
/// character, and is persisted and queued for upload exactly when `committed`.
fn expect_note(
    response: pb::ApplyDocumentSessionEditResponse,
    expected_len: u64,
    committed: bool,
) -> Result<(), String> {
    let snapshot = snapshot_of(response)?;
    let actual_len = u64::try_from(snapshot.text.len()).unwrap_or(u64::MAX);
    if actual_len != expected_len || !snapshot.text.ends_with('x') {
        return Err(format!(
            "the note holds {actual_len} bytes, expected {expected_len} ending in a keystroke"
        ));
    }
    if snapshot.unsaved_local_edits == committed {
        return Err(format!(
            "unsaved_local_edits is {} after a {} edit",
            snapshot.unsaved_local_edits,
            if committed { "committed" } else { "staged" }
        ));
    }
    if committed && !snapshot.has_pending_local_writes {
        return Err("a committed edit queued nothing for upload".to_owned());
    }
    Ok(())
}

fn note_len() -> u64 {
    u64::try_from(note_text(0, NOTE_PARAGRAPHS).len()).unwrap_or(u64::MAX)
}

/// A workspace holding one saved note.
fn note_workspace() -> Result<NativeEngine, String> {
    let engine = open_workspace()?;
    upsert_folder(&engine, FOLDER_ID, None, "Editing")?;
    save_note(&engine, NOTE_ID, FOLDER_ID, &note_text(0, NOTE_PARAGRAPHS))?;
    Ok(engine)
}

/// A workspace with a writable session open on its note.
fn note_session() -> Result<NativeEngine, String> {
    let engine = note_workspace()?;
    open_session(&engine, NOTE_ID)?;
    Ok(engine)
}

/// A note session that has already committed [`DEEP_HISTORY_EDITS`] keystrokes.
fn deep_note_session() -> Result<NativeEngine, String> {
    let engine = note_session()?;
    let base_len = note_len();
    for typed in 0..DEEP_HISTORY_EDITS {
        let committed = engine.call_raw(&keystroke(
            base_len + typed,
            pb::DocumentSessionCommitMode::Immediate,
        ))?;
        expect_payload(&committed)?;
    }
    Ok(engine)
}

fn push_open_session(cases: &mut Vec<BenchCase>) {
    let open = encode_rpc_request(method::OPEN_SESSION, &open_request(NOTE_ID));
    let base_len = note_len();
    cases.push(MutatingCall::case(
        "engine.edit.open-session",
        50,
        note_workspace,
        move |_, _| Ok(open.clone()),
        move |engine, _, opened: pb::OpenDocumentSessionResponse| {
            let snapshot = opened.snapshot.ok_or("the open returned no snapshot")?;
            if u64::try_from(snapshot.text.len()).ok() != Some(base_len) {
                return Err(format!("opened {} bytes of text", snapshot.text.len()));
            }
            let closed: pb::CloseDocumentSessionResponse = engine.call(
                method::CLOSE_SESSION,
                &pb::CloseDocumentSessionRequest {
                    local_id: NOTE_ID.to_owned(),
                    discard_unsaved: false,
                },
            )?;
            if closed.closed {
                Ok(())
            } else {
                Err("the session did not close".to_owned())
            }
        },
    ));
}

fn push_keystroke_cases(cases: &mut Vec<BenchCase>) {
    let base_len = note_len();
    cases.push(MutatingCall::case(
        "engine.edit.note-splice-immediate",
        50,
        note_session,
        move |_, step| {
            Ok(keystroke(
                base_len + step,
                pb::DocumentSessionCommitMode::Immediate,
            ))
        },
        move |_, step, response| expect_note(response, base_len + step + 1, true),
    ));

    let deep_len = base_len + DEEP_HISTORY_EDITS;
    cases.push(MutatingCall::case(
        "engine.edit.note-splice-immediate-after-200-edits",
        10,
        deep_note_session,
        move |_, step| {
            Ok(keystroke(
                deep_len + step,
                pb::DocumentSessionCommitMode::Immediate,
            ))
        },
        move |_, step, response| expect_note(response, deep_len + step + 1, true),
    ));

    // The untimed check flushes each staged keystroke, so every iteration
    // stages onto a session with nothing else pending.
    let flush = flush_envelope(NOTE_ID);
    cases.push(MutatingCall::case(
        "engine.edit.note-splice-staged",
        50,
        note_session,
        move |_, step| {
            Ok(keystroke(
                base_len + step,
                pb::DocumentSessionCommitMode::StageOnly,
            ))
        },
        move |engine, step, response| {
            expect_note(response, base_len + step + 1, false)?;
            expect_payload(&engine.call_raw(&flush)?)
        },
    ));

    let flush = flush_envelope(NOTE_ID);
    cases.push(MutatingCall::case(
        "engine.edit.note-flush-staged-16",
        25,
        note_session,
        move |engine, step| {
            let typed = base_len + step * STAGED_KEYSTROKES;
            for stroke in 0..STAGED_KEYSTROKES {
                let staged = engine.call_raw(&keystroke(
                    typed + stroke,
                    pb::DocumentSessionCommitMode::StageOnly,
                ))?;
                expect_payload(&staged)?;
            }
            Ok(flush.clone())
        },
        move |_, step, response| {
            expect_note(response, base_len + (step + 1) * STAGED_KEYSTROKES, true)
        },
    ));
}

/// `SaveDocument` of a whole note whose text differs from the stored one by
/// its last line: the write path of imports, the VFS, and other saves that
/// hold no session.
fn push_save_document(cases: &mut Vec<BenchCase>) {
    let revised = |step: u64| format!("{}\nRevision {step}\n", note_text(0, NOTE_PARAGRAPHS));
    cases.push(MutatingCall::case(
        "engine.edit.save-document-note",
        50,
        note_workspace,
        move |_, step| {
            let mut request = document_request(NOTE_ID, FOLDER_ID, "note");
            request.text = Some(revised(step));
            Ok(encode_rpc_request(method::SAVE_DOCUMENT, &request))
        },
        move |engine, step, saved: pb::SaveDocumentResponse| {
            if !saved.search_indexed || saved.queued_update_id.is_empty() {
                return Err("the save was not indexed and queued".to_owned());
            }
            let read: pb::ReadDocumentResponse = engine.call(
                method::READ_DOCUMENT,
                &pb::ReadDocumentRequest {
                    local_id: NOTE_ID.to_owned(),
                },
            )?;
            if read.text == revised(step) {
                Ok(())
            } else {
                Err(format!("revision {step} was not stored"))
            }
        },
    ));
}

/// `SearchDocuments` after a committed session edit whose FTS5 word + trigram
/// reindexing was deferred (`#4571`, deferral itself enforced by
/// `tearleads-runtime/src/sync/tests_deferred_search.rs`), measuring the on-demand
/// FTS5 flush cost.
fn push_deferred_search_flush(cases: &mut Vec<BenchCase>) {
    let base_len = note_len();
    let token = |step: u64| format!("ftsbench{step:03}");
    cases.push(MutatingCall::case(
        "engine.edit.note-search-flushes-deferred-fts5",
        25,
        note_session,
        move |engine, step| {
            let insert = format!(" {}", token(step));
            let offset = base_len + step * u64::try_from(insert.len()).unwrap_or(0);
            let edited = engine.call_raw(&edit_envelope(
                NOTE_ID,
                Edit::SpliceText(pb::SpliceTextSessionEdit {
                    pos: offset,
                    delete_len: 0,
                    insert,
                    encoding: pb::TextSpliceEncoding::Unicode.into(),
                }),
                pb::DocumentSessionCommitMode::Immediate,
            ))?;
            expect_payload(&edited)?;
            let mut query = pb::SearchDocumentsRequest::default();
            query.query = token(step);
            query.limit = Some(10);
            Ok(encode_rpc_request(method::SEARCH_DOCUMENTS, &query))
        },
        move |_, step, found: pb::SearchDocumentsResponse| {
            let matched = found.items.iter().any(|item| {
                matches!(
                    &item.item,
                    Some(pb::search_result_item::Item::Document(doc)) if doc.local_id == NOTE_ID
                )
            });
            if matched {
                Ok(())
            } else {
                Err(format!(
                    "deferred FTS5 search for {} did not return {NOTE_ID}",
                    token(step)
                ))
            }
        },
    ));
}

/// Builds the note editing cases.
pub(crate) fn push_edit_cases(cases: &mut Vec<BenchCase>) {
    push_open_session(cases);
    push_keystroke_cases(cases);
    push_deferred_search_flush(cases);
    push_save_document(cases);
}
