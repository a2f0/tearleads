//! Unit tests verifying `sync_document_access_metadata` (`finalize_sync`)
//! respects pending/blocked `document.placement` intents, reconciles parked
//! intents, and `placement-skip:` preserves `FULL_RESCAN_REVALIDATION_PREFIX`.
//! Also what an adoption may drop.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::attachments::{
    delete_pending_attachment, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::repos::documents::{
    get_document, get_document_projection, list_document_container_links,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, PLACEMENT_RECONCILED_HOLD_KIND,
};
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, FULL_RESCAN_REVALIDATION_PREFIX, get_document_lane_revalidation,
    is_full_rescan_revalidation, request_document_lane_revalidations,
};

use crate::editing::{RelinkDocumentInput, relink_document};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor_doc_adopt_cleanup::discard_unedited_discovery_shell;
use crate::sync::runner::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc, apply_single_listed_doc_with_wm, park_move_as_denied,
    setup_adopted_move, setup_unsent_moved_doc,
};
use crate::sync::runner::executor_doc_purge::sync_document_access_metadata;
use crate::test_support::{TestRng, staged_pending_attachment};

#[test]
fn finalize_sync_preserves_pending_or_blocked_placement_and_reconciles_parked() {
    let head_json = json!({
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-finalized",
            "state": { "epoch": 1, "linkedContainerIds": ["drafts"] }
        }
    });

    let head_ref = VerifiedDocumentHeadRef::from_verified(&head_json);

    // 1. Pending move drafts -> archive: finalize_sync must NOT revert links to drafts,
    //    and moving back archive -> drafts must cancel cleanly with no Unlink(drafts).
    let mut conn = setup_adopted_move("local-fin-p", "doc-fin-p", "intent-fin-p");
    sync_document_access_metadata(
        &mut conn,
        "documents",
        "local-fin-p",
        "doc-fin-p",
        head_ref,
        NOW,
    )
    .unwrap();
    assert_eq!(
        list_document_container_links(&mut conn, "doc-fin-p").unwrap(),
        vec!["archive".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn, "local-fin-p")
            .unwrap()
            .unwrap()
            .container_id
            .as_deref(),
        Some("archive")
    );
    let mut rng = TestRng(21);
    let back = relink_document(
        &mut conn,
        &mut rng,
        &RelinkDocumentInput {
            local_id: Some("local-fin-p"),
            document_id: Some("doc-fin-p"),
            target_container_id: Some("drafts"),
            source_container_id: Some("archive"),
            add_container_ids: &[],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: "2026-06-01T00:01:00.000Z",
        },
    )
    .unwrap();
    // The server may have made the move before, so the way back is queued too.
    assert!(back.intent_enqueued);

    // 2. Blocked move onto unsynced local target: finalize_sync must likewise keep local target.
    let mut conn2 = setup_adopted_move("local-fin-b", "doc-fin-b", "intent-fin-b");
    let _ = conn2
        .exec(&SqlQuery {
            sql: r#"UPDATE "local_intents" SET sync_status = 'blocked', failure_code = NULL WHERE subject_id = 'doc-fin-b'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    sync_document_access_metadata(
        &mut conn2,
        "documents",
        "local-fin-b",
        "doc-fin-b",
        head_ref,
        NOW,
    )
    .unwrap();
    assert_eq!(
        list_document_container_links(&mut conn2, "doc-fin-b").unwrap(),
        vec!["archive".to_owned()]
    );

    // 3. Denied parked move: finalize_sync reconciles links & projection to drafts and marks reconciled.
    let mut conn3 = setup_adopted_move("local-fin-d", "doc-fin-d", "intent-fin-d");
    park_move_as_denied(&mut conn3, "doc-fin-d");
    sync_document_access_metadata(
        &mut conn3,
        "documents",
        "local-fin-d",
        "doc-fin-d",
        head_ref,
        NOW,
    )
    .unwrap();
    assert_eq!(
        list_document_container_links(&mut conn3, "doc-fin-d").unwrap(),
        vec!["drafts".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn3, "local-fin-d")
            .unwrap()
            .unwrap()
            .container_id
            .as_deref(),
        Some("drafts")
    );
    let parked = get_local_intent(&mut conn3, LocalIntentLane::DocumentPlacement, "doc-fin-d")
        .unwrap()
        .unwrap();
    assert!(
        matches!(parked.hold, LocalIntentHold::Held { ref kind, .. } if kind == PLACEMENT_RECONCILED_HOLD_KIND)
    );
}

#[test]
fn placement_skip_preserves_full_rescan_prefix_across_settle() {
    let mut conn = setup_adopted_move("local-rescan", "doc-rescan", "intent-rescan");
    let rev = format!("{FULL_RESCAN_REVALIDATION_PREFIX}other-intent:{NOW}");
    request_document_lane_revalidations(
        &mut conn,
        &[DocumentLaneRevalidation {
            container_id: "drafts".to_owned(),
            revision: rev.clone(),
            requested_at: NOW.to_owned(),
        }],
    )
    .unwrap();
    let _ = apply_single_listed_doc_with_wm(
        &mut conn,
        "drafts",
        "doc-rescan",
        &["drafts"],
        None,
        Some(&rev),
    );
    let owed = get_document_lane_revalidation(&mut conn, "drafts")
        .unwrap()
        .unwrap();
    assert!(
        is_full_rescan_revalidation(Some(&owed.revision)),
        "expected full-rescan prefix preserved across placement-skip settle, got {}",
        owed.revision
    );
}

#[test]
fn a_listed_copy_is_kept_until_its_files_are_sent() {
    const COPY: &str = "doc-listed";
    let (mut conn, _) = setup_unsent_moved_doc("local-own", &[]);
    apply_single_listed_doc(&mut conn, "archive", COPY, &["archive"]);
    let file = staged_pending_attachment(COPY, "slot", "blob-local-1", b"bytes", "blob", "stage");
    upsert_pending_attachment(&mut conn, &file).unwrap();

    let discard =
        |conn: &mut _| discard_unedited_discovery_shell(conn, "documents", "local-own", COPY);
    assert!(!discard(&mut conn).unwrap());
    assert_eq!(list_pending_attachments(&mut conn, COPY).unwrap(), [file]);

    let _ = delete_pending_attachment(&mut conn, COPY, "slot").unwrap();
    assert!(discard(&mut conn).unwrap());
    assert_eq!(get_document(&mut conn, "documents", COPY).unwrap(), None);
}
