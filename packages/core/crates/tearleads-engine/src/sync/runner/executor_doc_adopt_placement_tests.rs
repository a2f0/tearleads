//! Unit tests for document-lane watermark preservation and tombstone protection
//! while a `document.placement` intent is pending, and birth-folder return
//! semantics during discovery adoption.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::{
    ContactProjectionRecord, DocumentSyncFailure, get_contact_projection, get_document,
    get_document_projection, list_document_container_links, list_document_create_targets,
    record_document_create_target, set_document_sync_failure, upsert_contact_projection,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, get_document_lane_revalidation,
    list_owed_document_lane_containers,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::materializer::DocumentMaterializationInput;
use crate::sync::containers_wire::{ContainerDocumentTombstoneWire, SyncWatermarkWire};
use crate::sync::crawl::containers_docs::{DocumentLanePageApplyInput, apply_document_lane_page};
use crate::sync::crawl::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::document_pull::{
    ApplyPulledPageInput, WriterKeyMap, judge_and_apply_pulled_document_page,
};
use crate::sync::documents::document_sync_types::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire,
};
use crate::sync::ids::ContainerId;
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::runner::executor_doc_adopt_cleanup::free_note_from_document;
use crate::sync::runner::executor_doc_adopt_move::folder_shown_after_read;
use crate::sync::runner::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc, apply_single_listed_doc_into_outcome,
    apply_single_listed_doc_with_wm, park_move_as_denied, seed_projection, setup_adopted_move,
    setup_adopted_move_with_links, setup_unsent_moved_doc, sorted_intent_targets,
};
use crate::sync::steps::doc::step_doc_pull_dek::ensure_verified_document_placeholder_projection;
use crate::test_support::{TestRng, read_document_head, seed_container};

#[test]
fn a_freed_contact_does_not_name_somebody_elses_document() {
    let mut conn = setup_adopted_move("local-contact", "doc-theirs", "intent-contact");
    let contact = ContactProjectionRecord {
        local_id: "local-contact".to_owned(),
        document_id: Some("doc-theirs".to_owned()),
        container_id: Some("archive".to_owned()),
        first_name: "Ada".to_owned(),
        last_name: String::new(),
        nickname: String::new(),
        birthday: String::new(),
        user_id: None,
        encapsulation_public_key: None,
        is_self: false,
        updated_at: NOW.to_owned(),
    };
    upsert_contact_projection(&mut conn, &contact).unwrap();
    free_note_from_document(&mut conn, "documents", "local-contact", "doc-theirs", NOW).unwrap();
    let freed = ContactProjectionRecord {
        document_id: None,
        ..contact
    };
    let kept = get_contact_projection(&mut conn, "local-contact").unwrap();
    assert_eq!(kept, Some(freed), "the rest of the contact stays");
}

#[test]
fn pending_placement_preserves_lane_watermark_and_converges_after_denial() {
    let mut conn = setup_adopted_move("local-deny-wm", "doc-deny-wm", "intent-deny-wm");
    let wm = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
        id: "doc-deny-wm".to_owned(),
    };

    // Listing Other while the move to Archive is pending must preserve optimistic
    // Archive placement AND hold Other's watermark back so the listing is not lost.
    apply_single_listed_doc_with_wm(
        &mut conn,
        "other",
        "doc-deny-wm",
        &["other"],
        Some(&wm),
        None,
    );
    assert_eq!(
        list_document_container_links(&mut conn, "doc-deny-wm").unwrap(),
        vec!["archive".to_owned()]
    );
    assert_eq!(
        get_container_sync_watermark(&mut conn, &ContainerSyncLane::Documents("other".to_owned()))
            .unwrap(),
        None
    );
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        vec!["other".to_owned()]
    );
    let rev = get_document_lane_revalidation(&mut conn, "other")
        .unwrap()
        .unwrap()
        .revision;

    // Once the placement intent is denied, re-crawling Other from its preserved
    // watermark advances the watermark, settles the queued lane revalidation, and
    // owes a read of the head, which converges local placement to Other.
    park_move_as_denied(&mut conn, "doc-deny-wm");
    let outcome = apply_single_listed_doc_with_wm(
        &mut conn,
        "other",
        "doc-deny-wm",
        &["other"],
        Some(&wm),
        Some(&rev),
    );
    assert!(outcome.revalidation_settled);
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(outcome.discovered_document_ids, ["doc-deny-wm"]);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-deny-wm").unwrap(),
        ["archive"]
    );
    read_document_head(&mut conn, "documents", "doc-deny-wm", 1, &["other"]);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-deny-wm").unwrap(),
        vec!["other".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn, "local-deny-wm")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("other")
    );
    assert!(
        get_container_sync_watermark(&mut conn, &ContainerSyncLane::Documents("other".to_owned()))
            .unwrap()
            .is_some()
    );
}

#[test]
fn pending_placement_ignores_destination_unlink_tombstone() {
    let mut conn = setup_adopted_move("local-tomb", "doc-tomb", "intent-tomb");
    let tomb = ContainerDocumentTombstoneWire {
        document_id: "doc-tomb".to_owned(),
        container_id: "archive".to_owned(),
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
    };
    let wm = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:05.000Z".to_owned(),
        id: "doc-tomb".to_owned(),
    };
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let lane = ContainerSyncLane::Documents("archive".to_owned());
    let applied = apply_document_lane_page(
        &mut conn,
        &mut TestRng(7),
        &DocumentLanePageApplyInput {
            container_id: ContainerId::new("archive"),
            lane_key: &lane,
            app_kind: "documents",
            items: &[],
            tombstones: &[tomb],
            next_watermark: Some(&wm),
            settle_revision: None,
            now_iso: NOW,
        },
        &mut outcome,
    )
    .unwrap();
    assert!(applied);
    assert_eq!(
        list_document_container_links(&mut conn, "doc-tomb").unwrap(),
        vec!["archive".to_owned()]
    );
    assert_eq!(
        get_document_projection(&mut conn, "local-tomb")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("archive")
    );
    assert_eq!(
        get_container_sync_watermark(
            &mut conn,
            &ContainerSyncLane::Documents("archive".to_owned())
        )
        .unwrap(),
        None
    );
}

#[test]
fn multi_page_crawl_holds_watermark_across_later_pages_after_placement_skip() {
    let mut conn = setup_adopted_move("local-p1", "doc-p1", "intent-p1");
    let lane = ContainerSyncLane::Documents("other".to_owned());
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let wm1 = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:01.000Z".to_owned(),
        id: "doc-p1".to_owned(),
    };
    let wm2 = SyncWatermarkWire {
        updated_at: "2026-06-01T00:00:02.000Z".to_owned(),
        id: "doc-p2".to_owned(),
    };

    // Page 1 skips doc-p1 (pending placement intent) and sets outcome.skipped_for_placement.
    apply_single_listed_doc_into_outcome(
        &mut conn,
        "other",
        "doc-p1",
        &["other"],
        Some(&wm1),
        None,
        &mut outcome,
    );
    assert!(outcome.skipped_for_placement);

    // Page 2 has only an unrelated doc-p2 with no pending placement intent, yet
    // MUST keep the durable watermark held back so doc-p1 on page 1 is not lost.
    apply_single_listed_doc_into_outcome(
        &mut conn,
        "other",
        "doc-p2",
        &["other"],
        Some(&wm2),
        None,
        &mut outcome,
    );
    assert_eq!(
        list_document_container_links(&mut conn, "doc-p2").unwrap(),
        vec!["other".to_owned()]
    );
    assert_eq!(
        get_container_sync_watermark(&mut conn, &lane).unwrap(),
        None
    );
    assert_eq!(
        list_owed_document_lane_containers(&mut conn).unwrap(),
        vec!["other".to_owned()]
    );
}

#[test]
fn discovery_defers_ambiguous_multi_target_creates_to_verified_409_path() {
    // Case 1: Drafts failed offline, Archive committed, user moved to Third, and
    // an earlier retry recorded write_access_denied while the doc was out of reach.
    // Listing Archive must clear write_access_denied, flag wake_local_intents,
    // and leave local-third pending in Third with targets intact (no shell row).
    let local_third = "local-multi-third";
    let (mut conn, srv_third) = setup_unsent_moved_doc(local_third, &["drafts", "archive"]);
    seed_container(&mut conn, "third", "org-1", Some("root"), false);
    seed_projection(&mut conn, local_third, None, "third");
    let _ = set_document_sync_failure(
        &mut conn,
        "documents",
        local_third,
        &DocumentSyncFailure::Failed {
            code: Some("write_access_denied".to_owned()),
            message: "Write access to this document was lost".to_owned(),
            attempted_at: NOW.to_owned(),
        },
        NOW,
    )
    .unwrap();
    let defer_out =
        apply_single_listed_doc_with_wm(&mut conn, "archive", &srv_third, &["archive"], None, None);
    assert!(defer_out.wake_local_intents);
    assert_eq!(
        get_document(&mut conn, "documents", &srv_third).unwrap(),
        None
    );
    let pending_doc = get_document(&mut conn, "documents", local_third)
        .unwrap()
        .unwrap();
    assert_eq!(pending_doc.document_id, None);
    assert_eq!(pending_doc.sync_failure, DocumentSyncFailure::None);
    assert_eq!(
        get_document_projection(&mut conn, local_third)
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("third")
    );
    assert_eq!(
        list_document_create_targets(&mut conn, "documents", local_third).unwrap(),
        vec!["drafts".to_owned(), "archive".to_owned()]
    );

    // Case 2: User moved back to Drafts while a peer linked the doc into Archive;
    // discovery must likewise defer rather than queueing a move out of Archive.
    let local_birth = "local-return-to-birth";
    let (mut conn2, srv_birth) = setup_unsent_moved_doc(local_birth, &["drafts", "archive"]);
    seed_projection(&mut conn2, local_birth, None, "drafts");
    apply_single_listed_doc(&mut conn2, "drafts", &srv_birth, &["drafts", "archive"]);
    assert_eq!(
        get_document(&mut conn2, "documents", &srv_birth).unwrap(),
        None
    );
    assert_eq!(
        get_local_intent(&mut conn2, LocalIntentLane::DocumentPlacement, &srv_birth).unwrap(),
        None
    );
    assert_eq!(
        get_document(&mut conn2, "documents", local_birth)
            .unwrap()
            .and_then(|d| d.document_id),
        None
    );
}

#[test]
fn document_create_target_cap_preserves_first_birth_target() {
    let local_id = "local-cap";
    let (mut conn, _) = setup_unsent_moved_doc(local_id, &[]);
    for i in 0..35 {
        record_document_create_target(&mut conn, "documents", local_id, &format!("c{i}")).unwrap();
    }
    let got = list_document_create_targets(&mut conn, "documents", local_id).unwrap();
    assert_eq!(got.len(), 32);
    assert_eq!(got.first().map(String::as_str), Some("c0"));
    assert_eq!(got.get(1).map(String::as_str), Some("c4"));
    assert_eq!(got.last().map(String::as_str), Some("c34"));
}

#[test]
fn a_read_shows_a_document_where_it_is_unless_its_own_move_waits() {
    let mut conn = setup_adopted_move("local-shown", "doc-shown", "intent-shown");
    let mut shown_after = |signed: &[&str], is_refused: bool| {
        if is_refused {
            park_move_as_denied(&mut conn, "doc-shown");
        }
        folder_shown_after_read(&mut conn, "local-shown", "doc-shown", signed).unwrap()
    };
    // Its user moved it to Archive, which the server does not know yet.
    assert_eq!(shown_after(&["drafts"], false).as_deref(), Some("archive"));
    // Nothing will carry out a refused move.
    assert_eq!(shown_after(&["drafts"], true).as_deref(), Some("drafts"));
    // Of several folders, the one that shows it goes on doing so.
    let both = ["drafts", "archive"];
    assert_eq!(shown_after(&both, true).as_deref(), Some("archive"));
    assert_eq!(shown_after(&[], true), None);
    // A document that this device has not shown yet.
    let first = folder_shown_after_read(&mut conn, "local-new", "doc-new", &both).unwrap();
    assert_eq!(first.as_deref(), Some("drafts"));
}

#[test]
fn superseded_discovery_shell_is_not_resurrected_by_pull_or_placeholder() {
    let mut conn = setup_adopted_move("local-real", "doc-real", "intent-real");
    let proj_json = json!({
        "documentManifest": {
            "state": { "organizationId": "org-1", "linkedContainerIds": ["archive"] }
        }
    });
    assert!(
        !ensure_verified_document_placeholder_projection(
            &mut conn,
            "documents",
            "doc-real",
            "doc-real",
            crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&proj_json),
            NOW,
        )
        .unwrap()
    );
    assert!(
        get_document_projection(&mut conn, "doc-real")
            .unwrap()
            .is_none()
    );

    let deks = RecoveredDocumentDeks::default();
    let writers = WriterKeyMap::new();
    let auths = StringMap::new();
    let mat = DocumentMaterializationInput {
        local_id: "doc-real",
        document_id: Some("doc-real"),
        container_id: Some("archive"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: NOW,
    };
    let response = DocumentSyncResponseWire {
        document_id: "doc-real".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: None,
        commit_lsn_tracked: false,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            has_more: false,
            next_cursor: None,
            processed_cursor_missing: false,
            committed_version_vector: None,
            through_update_count: 0,
            through_update_id: None,
        },
        updates: Vec::new(),
    };
    let out = judge_and_apply_pulled_document_page(
        &mut conn,
        &PureRustBulkCrypto,
        &response,
        &ApplyPulledPageInput {
            app_kind: "documents",
            local_id: "doc-real",
            organization_id: "org-1",
            own_peer_id: 1,
            deks: &deks,
            writer_public_keys: &writers,
            document_authorizations: &auths,
            is_first_page: true,
            sent_processed_cursor: None,
            rebuild_budget_bytes: None,
            new_row_salt: None,
            projection_metadata: Some(&mat),
            now_iso: NOW,
        },
    )
    .unwrap();
    assert!(!out.has_more);
    assert_eq!(
        get_document(&mut conn, "documents", "doc-real").unwrap(),
        None
    );
    assert!(
        get_document_projection(&mut conn, "doc-real")
            .unwrap()
            .is_none()
    );
}

#[test]
fn adoption_move_preserves_peer_added_links_and_keeps_already_linked_target() {
    let run_case = |server_linked: &[&str]| {
        let mut conn = setup_adopted_move_with_links("local-p", "doc-p", "intent-p", server_linked);
        let links = list_document_container_links(&mut conn, "doc-p").unwrap();
        let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-p")
            .unwrap()
            .unwrap();
        let targets = sorted_intent_targets(&mut conn, &intent.id);
        (links, intent, targets)
    };

    // Case 1: Peer linked Shared while doc stayed in Drafts -> Link Archive, Unlink Drafts, keep Shared.
    let (links1, intent1, targets1) = run_case(&["drafts", "shared"]);
    assert_eq!(links1, vec!["archive".to_owned(), "shared".to_owned()]);
    assert!(!intent1.replace_linked_containers);
    assert_eq!(intent1.intent_type, "document.move");
    assert_eq!(intent1.source_container_id.as_deref(), Some("drafts"));
    assert_eq!(
        targets1,
        vec![
            (IntentLinkOperation::Link, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );

    // Case 2: Peer already moved Drafts -> Shared -> Link Archive only, keep Shared.
    let (links2, intent2, targets2) = run_case(&["shared"]);
    assert_eq!(links2, vec!["archive".to_owned(), "shared".to_owned()]);
    assert_eq!(intent2.intent_type, "document.link");
    assert_eq!(intent2.source_container_id, None);
    assert_eq!(
        targets2,
        vec![(IntentLinkOperation::Link, "archive".to_owned())]
    );

    // Case 3: Peer linked Archive while keeping Drafts -> Keep Archive + Unlink Drafts.
    let (links3, intent3, targets3) = run_case(&["drafts", "archive"]);
    assert_eq!(links3, vec!["archive".to_owned()]);
    assert_eq!(intent3.intent_type, "document.move");
    assert_eq!(
        targets3,
        vec![
            (IntentLinkOperation::Keep, "archive".to_owned()),
            (IntentLinkOperation::Unlink, "drafts".to_owned()),
        ]
    );
}
