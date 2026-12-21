#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, DormantContainerMetadata, TombstoneHoldInput, TombstoneHoldMode,
    claim_dormant_metadata_sweep_attempt, clear_dormant_container_metadata,
    complete_dormant_metadata_sweep_request, delete_tombstone_holds_by_pairs,
    held_tombstone_retry_delay_ms, hold_container_document_tombstones,
    list_container_metadata_revalidations, list_dormant_container_metadata_by_org,
    list_dormant_metadata_sweep_requests, list_hidden_tombstone_holds_for_documents,
    list_tombstone_holds_for_containers, prune_orphaned_holds_and_list_live,
    refute_container_document_tombstone_holds, request_container_metadata_revalidation,
    request_dormant_metadata_sweeps_for_user, retain_dormant_container_metadata,
    settle_container_metadata_revalidation,
};
use tearleads_client::repos::document_discovery::{
    DocumentDiscoveryHead, DocumentListingRevalidation, StagePendingDiscoveryInput,
    acknowledge_pending_discoveries, begin_discovery_generation,
    clear_discovery_evidence_on_remote_reset, defer_pending_discovery,
    find_document_listing_revalidation, forget_unheld_document_listing_revalidations,
    get_document_discovery_head, is_discovery_generation_current, list_due_pending_discoveries,
    list_owed_document_listing_revalidations, next_pending_discovery_retry_at,
    request_document_listing_revalidations, save_document_discovery_head,
    settle_document_listing_revalidation, stage_pending_document_discoveries,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

#[test]
fn container_tombstone_holds_protection_refutation_and_orphan_pruning() {
    let mut db = open_db();
    assert_eq!(held_tombstone_retry_delay_ms(1), 15 * 60 * 1000);
    assert_eq!(held_tombstone_retry_delay_ms(99), 15 * 60 * 1000 * 128);

    // ProtectPendingTombstones skips doc-protected because it has a placement intent.
    upsert_local_intent(
        &mut db,
        &LocalIntentRecord {
            id: "int-1".to_owned(),
            lane: LocalIntentLane::DocumentPlacement,
            intent_type: "document.link".to_owned(),
            subject_id: "doc-protected".to_owned(),
            local_id: Some("loc-protected".to_owned()),
            target_container_id: "ctr-1".to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    let written = hold_container_document_tombstones(
        &mut db,
        &[
            TombstoneHoldInput {
                document_id: "doc-protected".to_owned(),
                container_id: "ctr-1".to_owned(),
                tombstoned_at: "t1".to_owned(),
                mode: TombstoneHoldMode::Attempted { refuted: false },
            },
            TombstoneHoldInput {
                document_id: "doc-live".to_owned(),
                container_id: "ctr-1".to_owned(),
                tombstoned_at: "t1".to_owned(),
                mode: TombstoneHoldMode::Deferred { refuted: false },
            },
            TombstoneHoldInput {
                document_id: "doc-orphan".to_owned(),
                container_id: "ctr-1".to_owned(),
                tombstoned_at: "t1".to_owned(),
                mode: TombstoneHoldMode::Attempted { refuted: false },
            },
        ],
        "2026-04-01T00:00:01Z",
    )
    .unwrap();
    assert_eq!(written, 2);
    assert_eq!(
        list_hidden_tombstone_holds_for_documents(&mut db, &["doc-live".to_owned()])
            .unwrap()
            .len(),
        1
    );

    assert_eq!(
        refute_container_document_tombstone_holds(
            &mut db,
            &[("doc-live".to_owned(), "ctr-1".to_owned())],
        )
        .unwrap(),
        1
    );
    let _ = hold_container_document_tombstones(
        &mut db,
        &[TombstoneHoldInput {
            document_id: "doc-live".to_owned(),
            container_id: "ctr-1".to_owned(),
            tombstoned_at: "t2".to_owned(),
            mode: TombstoneHoldMode::Attempted { refuted: false },
        }],
        "2026-04-01T00:00:02Z",
    )
    .unwrap();
    let holds = list_tombstone_holds_for_containers(&mut db, &["ctr-1".to_owned()]).unwrap();
    let live_hold = holds.iter().find(|h| h.document_id == "doc-live").unwrap();
    assert!(!live_hold.hidden);
    assert_eq!(live_hold.attempts, 1);

    replace_document_container_links(&mut db, "doc-live", &["ctr-1"], "t3").unwrap();
    let surviving = prune_orphaned_holds_and_list_live(&mut db, &["ctr-1".to_owned()]).unwrap();
    assert_eq!(surviving.len(), 1);
    assert_eq!(surviving[0].document_id, "doc-live");
    assert_eq!(
        delete_tombstone_holds_by_pairs(&mut db, &[("doc-live".to_owned(), "ctr-1".to_owned())])
            .unwrap(),
        1
    );
}

#[test]
fn deferred_refuted_tombstone_hold_stays_visible() {
    let mut db = open_db();
    assert_eq!(
        hold_container_document_tombstones(
            &mut db,
            &[TombstoneHoldInput {
                document_id: "doc-deferred-refuted".to_owned(),
                container_id: "ctr-1".to_owned(),
                tombstoned_at: "t1".to_owned(),
                mode: TombstoneHoldMode::Deferred { refuted: true },
            }],
            "2026-04-01T00:00:01Z",
        )
        .unwrap(),
        1
    );
    assert_eq!(
        list_hidden_tombstone_holds_for_documents(&mut db, &["doc-deferred-refuted".to_owned()])
            .unwrap(),
        Vec::new()
    );
    let holds = list_tombstone_holds_for_containers(&mut db, &["ctr-1".to_owned()]).unwrap();
    assert_eq!(holds.len(), 1);
    assert!(!holds[0].hidden);
    assert_eq!(holds[0].attempts, 0);
}

#[test]
fn container_metadata_revalidations_and_dormant_sweeps() {
    let mut db = open_db();
    request_container_metadata_revalidation(
        &mut db,
        &ContainerMetadataRevalidation {
            document_id: "meta-1".to_owned(),
            advertised_update_count: 10,
            revision: "rev-1".to_owned(),
            requested_at: "t1".to_owned(),
        },
    )
    .unwrap();
    request_container_metadata_revalidation(
        &mut db,
        &ContainerMetadataRevalidation {
            document_id: "meta-1".to_owned(),
            advertised_update_count: 5,
            revision: "rev-2".to_owned(),
            requested_at: "t2".to_owned(),
        },
    )
    .unwrap();
    let revals = list_container_metadata_revalidations(&mut db).unwrap();
    assert_eq!(revals[0].advertised_update_count, 10);
    assert!(!settle_container_metadata_revalidation(&mut db, "meta-1", "rev-1").unwrap());
    assert!(settle_container_metadata_revalidation(&mut db, "meta-1", "rev-2").unwrap());

    retain_dormant_container_metadata(
        &mut db,
        &[DormantContainerMetadata {
            container_id: "ctr-d1".to_owned(),
            organization_id: "org-1".to_owned(),
            retained_at: "t1".to_owned(),
        }],
    )
    .unwrap();
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1")
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        request_dormant_metadata_sweeps_for_user(&mut db, "u1", "t1").unwrap(),
        1
    );
    assert_eq!(
        request_dormant_metadata_sweeps_for_user(&mut db, "u1", "t2").unwrap(),
        1
    );
    let sweeps = list_dormant_metadata_sweep_requests(&mut db, "u1").unwrap();
    assert_eq!(sweeps[0].generation, 2);
    assert!(claim_dormant_metadata_sweep_attempt(&mut db, "org-1", "u1", 2, 0, "t3").unwrap());
    assert!(!claim_dormant_metadata_sweep_attempt(&mut db, "org-1", "u1", 2, 0, "t4").unwrap());
    assert!(complete_dormant_metadata_sweep_request(&mut db, "org-1", "u1", 2).unwrap());
    assert_eq!(
        clear_dormant_container_metadata(&mut db, &["ctr-d1".to_owned()]).unwrap(),
        1
    );
}

#[test]
fn document_discovery_fencing_heads_and_listing_revalidations() {
    let mut db = open_db();
    let gen1 = begin_discovery_generation(&mut db).unwrap();
    assert!(is_discovery_generation_current(&mut db, gen1).unwrap());

    let entry = StagePendingDiscoveryInput {
        container_id: "ctr-1".to_owned(),
        document_id: "doc-1".to_owned(),
        access_epoch: 1,
        input_json: r#"{"doc":"doc-1","requiresCurrentHead":false}"#.to_owned(),
    };
    assert!(
        stage_pending_document_discoveries(&mut db, std::slice::from_ref(&entry), gen1, &[], &[])
            .unwrap()
    );
    assert!(
        defer_pending_discovery(&mut db, "ctr-1", "doc-1", &entry.input_json, gen1, 1000).unwrap()
    );
    let retry_after_defer = next_pending_discovery_retry_at(&mut db, &["ctr-1".to_owned()])
        .unwrap()
        .unwrap();
    assert!(retry_after_defer > 1000);

    // Invalid JSON input is rejected without corrupting stored sticky flags.
    let bad_entry = StagePendingDiscoveryInput {
        input_json: "{not-json".to_owned(),
        ..entry.clone()
    };
    assert!(matches!(
        stage_pending_document_discoveries(&mut db, &[bad_entry], gen1, &[], &[]),
        Err(RepoError::InvalidInput(_))
    ));

    // Conflicting doc_id sets sticky requiresCurrentHead=true while PRESERVING retry_at/attempts!
    assert!(
        stage_pending_document_discoveries(&mut db, &[], gen1, &[], &["doc-1".to_owned()]).unwrap()
    );
    assert_eq!(
        next_pending_discovery_retry_at(&mut db, &["ctr-1".to_owned()]).unwrap(),
        Some(retry_after_defer)
    );
    let gen2 = begin_discovery_generation(&mut db).unwrap();
    assert!(
        stage_pending_document_discoveries(&mut db, std::slice::from_ref(&entry), gen2, &[], &[])
            .unwrap()
    );
    // Older generation (gen1 < gen2) is skipped and does not overwrite gen2.
    assert!(
        stage_pending_document_discoveries(&mut db, std::slice::from_ref(&entry), gen1, &[], &[])
            .unwrap()
    );
    let due = list_due_pending_discoveries(
        &mut db,
        &["ctr-1".to_owned()],
        retry_after_defer.saturating_add(1),
        10,
    )
    .unwrap();
    assert_eq!(due.len(), 1);
    assert!(due[0].input_json.contains("true"));
    assert_eq!(due[0].generation, gen2);
    assert_eq!(due[0].attempts, 1);
    assert_eq!(
        acknowledge_pending_discoveries(
            &mut db,
            &[(
                "ctr-1".to_owned(),
                "doc-1".to_owned(),
                due[0].input_json.clone(),
            )],
            gen2,
        )
        .unwrap(),
        1
    );

    // removed_pairs deletion + remote-reset deletion by document_ids.
    assert!(
        stage_pending_document_discoveries(&mut db, std::slice::from_ref(&entry), gen2, &[], &[])
            .unwrap()
    );
    assert!(
        stage_pending_document_discoveries(
            &mut db,
            &[],
            gen2,
            &[("ctr-1".to_owned(), "doc-1".to_owned())],
            &[],
        )
        .unwrap()
    );
    assert_eq!(
        next_pending_discovery_retry_at(&mut db, &["ctr-1".to_owned()]).unwrap(),
        None
    );
    assert!(stage_pending_document_discoveries(&mut db, &[entry], gen2, &[], &[]).unwrap());
    clear_discovery_evidence_on_remote_reset(&mut db, &[], &["doc-1".to_owned()]).unwrap();
    assert_eq!(
        next_pending_discovery_retry_at(&mut db, &["ctr-1".to_owned()]).unwrap(),
        None
    );
}

#[test]
fn document_discovery_heads_monotonic_equivocation_and_reset() {
    let mut db = open_db();
    let gen3 = begin_discovery_generation(&mut db).unwrap();

    let head = DocumentDiscoveryHead {
        document_id: "doc-1".to_owned(),
        organization_id: "org-1".to_owned(),
        manifest_hash: "mh-1".to_owned(),
        access_epoch: 2,
        links_json: "[]".to_owned(),
    };
    assert!(save_document_discovery_head(&mut db, &head, Some(gen3)).unwrap());
    let mut fork_head = head.clone();
    fork_head.manifest_hash = "mh-fork".to_owned();
    assert!(matches!(
        save_document_discovery_head(&mut db, &fork_head, Some(gen3)),
        Err(RepoError::EquivocationDetected { .. })
    ));
    assert!(
        get_document_discovery_head(&mut db, "doc-1", "mh-1")
            .unwrap()
            .is_some()
    );
    let _ = advance_access_manifest_checkpoint(
        &mut db,
        &AccessManifestCheckpoint {
            object_kind: "document".to_owned(),
            organization_id: "org-1".to_owned(),
            object_id: "doc-1".to_owned(),
            epoch: 3,
            manifest_hash: "mh-3".to_owned(),
            updated_at: "t1".to_owned(),
        },
    )
    .unwrap();
    assert!(
        get_document_discovery_head(&mut db, "doc-1", "mh-1")
            .unwrap()
            .is_none()
    );

    clear_discovery_evidence_on_remote_reset(&mut db, &["ctr-1".to_owned()], &[]).unwrap();
    assert!(!is_discovery_generation_current(&mut db, gen3).unwrap());
    assert!(!save_document_discovery_head(&mut db, &head, Some(gen3)).unwrap());
}

#[test]
fn document_listing_revalidations_preserve_revision_and_prune_unheld() {
    let mut db = open_db();
    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "loc-1".to_owned(),
            document_id: Some("doc-1".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "t1".to_owned(),
        },
    )
    .unwrap();
    request_document_listing_revalidations(
        &mut db,
        &[
            DocumentListingRevalidation {
                local_id: "loc-1".to_owned(),
                document_id: "doc-1".to_owned(),
                advertised_update_count: 5,
                advertised_access_epoch: 2,
                revision: "rev-1".to_owned(),
                requested_at: "t1".to_owned(),
            },
            DocumentListingRevalidation {
                local_id: "loc-unheld".to_owned(),
                document_id: "doc-unheld".to_owned(),
                advertised_update_count: 1,
                advertised_access_epoch: 1,
                revision: "rev-u".to_owned(),
                requested_at: "t1".to_owned(),
            },
        ],
    )
    .unwrap();
    request_document_listing_revalidations(
        &mut db,
        &[DocumentListingRevalidation {
            local_id: "loc-1".to_owned(),
            document_id: "doc-1".to_owned(),
            advertised_update_count: 4,
            advertised_access_epoch: 2,
            revision: "rev-2".to_owned(),
            requested_at: "t2".to_owned(),
        }],
    )
    .unwrap();
    assert_eq!(
        find_document_listing_revalidation(&mut db, "loc-1", "doc-1")
            .unwrap()
            .unwrap()
            .revision,
        "rev-1"
    );
    replace_document_container_links(&mut db, "doc-1", &["ctr-1"], "t1").unwrap();
    assert_eq!(
        forget_unheld_document_listing_revalidations(&mut db).unwrap(),
        1
    );
    assert_eq!(
        list_owed_document_listing_revalidations(&mut db)
            .unwrap()
            .len(),
        1
    );
    assert!(settle_document_listing_revalidation(&mut db, "loc-1", "rev-1").unwrap());
}
