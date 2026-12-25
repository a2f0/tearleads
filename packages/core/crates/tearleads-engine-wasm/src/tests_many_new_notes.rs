//! Notes that cannot go out, or that failed, hold up no newer one, however many there are.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::SqlValue;

use super::*;
use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_foreign_doc_create::seed_local_doc;
use crate::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_query_ops::exec_sql;

const NEWEST: &str = "newest";
const UNPAID: &str = "20000000-0000-4000-8000-0000000000d1";
/// One more than are read at first.
const OLD_NOTES: usize = FIRST_NOTES + 1;

fn old_note(number: usize) -> String {
    format!("old-{number:04}")
}

/// A device with one new note in its root folder, and with older ones in `folder`.
fn device_with_old_notes_in(folder: &str) -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state, _) = setup_authed_engine(true);
    upsert_root(&host, &mut state);
    let unpaid = json!({
        "id": UNPAID, "organizationId": "org-unpaid", "parentId": null,
        "displayName": "Unpaid", "effectiveAccessLevel": "admin",
        "serverCreatedAt": "2026-04-07T00:00:00.000Z",
    });
    let _ = call_ok(&host, &mut state, "upsertContainer", &unpaid);
    for (organization, paused) in [(ORG_ID, false), ("org-unpaid", true)] {
        let pause = json!({ "organizationId": organization, "paused": paused });
        let _ = call_ok(&host, &mut state, "setOrgSyncPause", &pause);
    }
    seed_local_doc(&host, &mut state, NEWEST, "text");
    for number in 0..OLD_NOTES {
        for sql in [
            r#"INSERT INTO "documents" (app_kind, local_id, updated_at)
               VALUES ('documents', ?1, '2026-01-01T00:00:00.000Z')"#,
            r#"INSERT INTO "document_projection" (local_id, container_id, updated_at)
               VALUES (?1, ?2, '2026-01-01T00:00:00.000Z')"#,
        ] {
            let mut values = vec![SqlValue::Text(old_note(number))];
            if sql.contains("?2") {
                values.push(SqlValue::Text(folder.to_owned()));
            }
            exec_sql(&host, sql, values);
        }
    }
    (host, state)
}

/// The note that goes out next, or else the one that is tried again.
fn next_note(
    host: &NativeCallbackHost,
    state: &WasmEngineState,
    failed_tries: &FailedTries,
) -> (Option<String>, Option<String>) {
    let engine = &state.sync.as_ref().unwrap().engine;
    let mut storage = HostStoragePort::new(host);
    let mut later = RefusedBefore::at(0);
    let next = select_local_document_create(engine, &mut storage, failed_tries, &mut later);
    let id_of = |work| match work {
        ReplayWorkItem::CreateLocalDocument { local_id, .. } => local_id,
        other => panic!("{other:?}"),
    };
    let again = later.failed_first.map(|(_, work)| id_of(work));
    (next.unwrap().map(id_of), again)
}

fn fail(failed_tries: &mut FailedTries, local_id: String, at_ms: u64) {
    let work = ReplayWorkItem::CreateLocalDocument {
        local_id,
        container_id: ROOT_ID.to_owned(),
        frozen_seed: None,
    };
    let err = SyncError::HttpStatus {
        status: 503,
        code: None,
        message: "busy".to_owned(),
        retry_after_ms: None,
        body: None,
    };
    failed_tries.note(&work, at_ms, &err);
}

#[test]
fn notes_that_wait_for_a_payment_hold_up_no_note_of_another_organization() {
    let (host, state) = device_with_old_notes_in(UNPAID);
    let next = next_note(&host, &state, &FailedTries::default());
    assert_eq!(next, (Some(NEWEST.to_owned()), None));

    // And none goes into a folder that the server does not have.
    let sql = r#"UPDATE "containers" SET server_created_at = NULL WHERE id = ?1"#;
    exec_sql(&host, sql, vec![SqlValue::Text(ROOT_ID.to_owned())]);
    let next = next_note(&host, &state, &FailedTries::default());
    assert_eq!(next, (None, None));
}

#[test]
fn nor_do_notes_that_failed_and_the_first_of_them_is_tried_again_first() {
    let (host, state) = device_with_old_notes_in(ROOT_ID);
    let mut failed_tries = FailedTries::default();
    assert_eq!(
        next_note(&host, &state, &failed_tries),
        (Some(old_note(0)), None)
    );
    for number in 0..OLD_NOTES {
        // The last one failed first.
        let at_ms = u64::try_from(OLD_NOTES - number).unwrap();
        fail(&mut failed_tries, old_note(number), at_ms);
    }
    let first = Some(old_note(OLD_NOTES - 1));
    let newest = Some(NEWEST.to_owned());
    assert_eq!(next_note(&host, &state, &failed_tries), (newest, None));

    fail(&mut failed_tries, NEWEST.to_owned(), 9_999);
    assert_eq!(next_note(&host, &state, &failed_tries), (None, first));
}
