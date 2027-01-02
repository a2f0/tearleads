//! End-to-end simulation tests proving that `VerifyDocumentHistory` rebuilds
//! `document_verified_attribution`, preserves queued local uncommitted edits,
//! and invalidates `document-session` and `document-history` slices.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, delete_document_verified_attribution,
};
use tearleads_proto::engine::v1 as pb;

use crate::app_device::{APP_KIND, AppDevice};
use crate::app_mutation_tests::BOB_LAPTOP;
use crate::app_rpc::rpc;
use crate::app_scenario_fixture::LAPTOP;
use crate::attribution::ledger_test_support::{ledger_of, text_blame};
use crate::attribution_lost_ack_parity_tests::{SharedNoteWorld, setup_shared_note_world};
use crate::attribution_parity_tests::{
    request_verify_history, run_verify_history, take_verify_report,
};
use crate::error::SimError;

fn list_slice_revs(dev: &mut AppDevice) -> Result<BTreeMap<String, u64>, SimError> {
    let resp: pb::ListSliceRevisionsResponse = dev.call(
        rpc!(Slice, ListSliceRevisions),
        &pb::ListSliceRevisionsRequest {},
    )?;
    Ok(resp
        .revisions
        .into_iter()
        .map(|entry| (entry.slice, entry.revision))
        .collect())
}

fn session_of(
    dev: &mut AppDevice,
    local_id: &str,
) -> Result<pb::DocumentSessionSliceState, SimError> {
    let slice = dev.slice(pb::DocumentSessionSliceParams {
        local_id: Some(local_id.to_owned()),
    })?;
    Ok(slice.state)
}

fn listed_attribution(
    dev: &mut AppDevice,
    local_id: &str,
) -> Result<pb::ListDocumentAttributionResponse, SimError> {
    dev.call(
        rpc!(Document, ListDocumentAttribution),
        &pb::ListDocumentAttributionRequest {
            local_id: local_id.to_owned(),
            app_kind: None,
        },
    )
}

fn clear_verified_attribution(dev: &mut AppDevice, local_id: &str) -> Result<(), SimError> {
    let db = dev.database()?;
    let _ = delete_document_verified_attribution(db, APP_KIND, local_id)?;
    Ok(())
}

fn drive_verify_history_without_background_sync(
    dev: &mut AppDevice,
    local_id: &str,
    document_id: &str,
) -> Result<Value, SimError> {
    request_verify_history(dev, local_id, document_id)?;
    for _ in 0..32 {
        if let Some(report) = take_verify_report(dev)? {
            return Ok(report);
        }
        if dev.deliver_pending_http()?.0 == 0 {
            break;
        }
    }
    Err(SimError::Internal(
        "verifyDocumentHistory did not settle".to_owned(),
    ))
}

#[test]
fn verify_history_rebuilds_attribution_ledger_and_invalidates_document_slices()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_0003, "VerifyRebuild", "Line from Alice")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();

    // Bob adds a second synced line so two distinct peers live in the history.
    world
        .device(BOB_LAPTOP)?
        .write_text(&doc_id, "Line from Alice\nLine from Bob")?;
    world.settle()?;

    clear_verified_attribution(world.device(BOB_LAPTOP)?, &doc_id)?;

    let before_slice = session_of(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(before_slice.peer_writers.len(), 0);
    assert_eq!(before_slice.attribution_spans.len(), 0);

    let before_listed = listed_attribution(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(before_listed.peer_writers.len(), 0);
    assert_eq!(before_listed.spans.len(), 0);

    let before_revs = list_slice_revs(world.device(BOB_LAPTOP)?)?;
    let report = run_verify_history(&mut world, BOB_LAPTOP, &doc_id, &doc_id)?;
    assert_eq!(report["status"], "verified");

    // Both document slices must invalidate after verified backfill.
    let after_revs = list_slice_revs(world.device(BOB_LAPTOP)?)?;
    assert!(after_revs["document-session"] > before_revs["document-session"]);
    assert!(after_revs["document-history"] > before_revs["document-history"]);

    let after_slice = session_of(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(after_slice.peer_writers.len(), 2);
    assert!(
        after_slice
            .peer_writers
            .values()
            .any(|w| w.writer_user_id == alice_uid)
    );
    assert!(
        after_slice
            .peer_writers
            .values()
            .any(|w| w.writer_user_id == bob_uid)
    );

    let after_listed = listed_attribution(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(after_listed.peer_writers.len(), 2);
    assert_eq!(after_listed.contributors.len(), 2);

    let text_blame = text_blame(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(text_blame.unattributed_character_count, 0);
    assert_eq!(text_blame.writers.len(), 2);
    Ok(())
}

#[test]
fn verify_history_backfill_preserves_queued_local_uncommitted_spans() -> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        bob_uid,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_0004, "VerifyQueued", "Synced Alice line")?;
    let alice_uid = world.device(LAPTOP)?.user_id().to_owned();

    // Pause org sync on BOB_LAPTOP so background push stays paused while
    // `VerifyDocumentHistory` runs over HTTP with a queued local edit present.
    let org_id = {
        let rows = world
            .device(BOB_LAPTOP)?
            .database()?
            .exec(&SqlQuery {
                sql: r#"SELECT organization_id FROM "containers" WHERE organization_id != '' LIMIT 1"#
                    .to_owned(),
                bindings: Vec::new(),
            })?
            .rows;
        match rows.first().and_then(|r| r.columns.get("organization_id")) {
            Some(SqlValue::Text(id)) => id.clone(),
            other => {
                return Err(SimError::Internal(format!(
                    "expected container organization_id, got {other:?}"
                )));
            }
        }
    };
    let _: pb::SetOrgSyncPauseResponse = world.device(BOB_LAPTOP)?.call(
        rpc!(Org, SetOrgSyncPause),
        &pb::SetOrgSyncPauseRequest {
            organization_id: org_id,
            paused: true,
        },
    )?;

    clear_verified_attribution(world.device(BOB_LAPTOP)?, &doc_id)?;
    world
        .device(BOB_LAPTOP)?
        .write_text_without_step(&doc_id, "Synced Alice line\nQueued Bob line")?;

    let server_updates_before = world.server()?.documents[&doc_id].updates.len();
    let report =
        drive_verify_history_without_background_sync(world.device(BOB_LAPTOP)?, &doc_id, &doc_id)?;
    assert_eq!(report["status"], "verified");
    assert_eq!(
        world.server()?.documents[&doc_id].updates.len(),
        server_updates_before,
        "queued edit must stay local while verifyHistory backfills"
    );

    let persisted = ledger_of(&mut world, BOB_LAPTOP, &doc_id)?;
    assert!(persisted.iter().any(|s| {
        s.writer_user_id == alice_uid
            && s.author_user_id == alice_uid
            && s.authority_kind == AttributionAuthorityKind::Authored
    }));
    assert!(persisted.iter().any(|s| {
        s.writer_user_id == bob_uid
            && s.authority_kind == AttributionAuthorityKind::LocalUncommitted
    }));

    let after_slice = session_of(world.device(BOB_LAPTOP)?, &doc_id)?;
    assert_eq!(after_slice.peer_writers.len(), 2);
    Ok(())
}
