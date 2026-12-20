//! Unit tests for refusal classification, unverified-stub pruning, and
//! child parent-lane resilience in [`crate::online_sync_refusals`] and
//! [`crate::online_sync_containers`].

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_organization::get_listed_container_organization;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::{get_document, replace_document_container_links};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    save_container_sync_watermark,
};
use tearleads_engine::blobs::{BlobError, PureRustBulkCrypto, SliceBlobSource};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::{decrypt_blob_v2_bytes, prepare_blob_encryption};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_containers::crawl_target_container_tree_with_refusals;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_lanes_tests::{QueueHttp, make_authed_client, test_container_record};
use crate::online_sync_mock_attachments::{mock_lane_page_result, mock_parent_lane_item};
use crate::online_sync_mock_crypto::{CTR_ROOT, NOW, ORG_PERSONAL};
use crate::online_sync_refusals::{
    RefusedItemKind, cli_err_is_item_refusal, is_item_verification_refusal,
    prune_unverified_docs_in_container, prune_unverified_refused_containers,
};

fn open_ephemeral_store(tag: &str) -> Result<NativeAccountStore, CliError> {
    Ok(NativeAccountStore::open_ephemeral(
        TargetName::Development,
        tag.repeat(64),
        1_775_044_800_000,
    )?)
}

fn seed_doc_row(
    storage: &mut impl StoragePort,
    id: &str,
    snapshot_end_version: &str,
) -> Result<(), CliError> {
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents"
                    (app_kind, local_id, document_id, snapshot_end_version, updated_at)
                    VALUES (?1, ?2, ?2, ?3, ?4)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(DOCUMENTS_APP_KIND.to_owned()),
                SqlValue::Text(id.to_owned()),
                SqlValue::Text(snapshot_end_version.to_owned()),
                SqlValue::Text(NOW.to_owned()),
            ],
        })
        .map_err(RepoError::Storage)?;
    replace_document_container_links(storage, id, &[CTR_ROOT], NOW)?;
    Ok(())
}

#[test]
fn cli_err_is_item_refusal_classifies_aead_and_repo_refusals_and_excludes_faults()
-> Result<(), CliError> {
    // Real engine AEAD open failure on a blob v2 chunk tag propagates as
    // `SyncError::Port(PortError::CryptoFailed(_))` and must be classified as
    // an item refusal (matching KEK/DEK keyring and predecessor-bridge opens).
    let crypto = PureRustBulkCrypto;
    let dek = [0x42_u8; 32];
    let source = SliceBlobSource(b"secret attachment payload");
    let plan = prepare_blob_encryption(
        &crypto,
        ORG_PERSONAL,
        "blob-aead-check",
        1,
        &dek,
        &[0x11_u8; 12],
        &source,
    )?;
    let mut damaged = plan.encrypt_transport_part(&crypto, &source, 0)?;
    if let Some(last) = damaged.last_mut() {
        *last ^= 0xFF;
    }
    let aead_err =
        decrypt_blob_v2_bytes(&crypto, &dek, ORG_PERSONAL, "blob-aead-check", 1, &damaged)
            .err()
            .ok_or_else(|| {
                CliError::Runtime("expected AEAD tag verification failure".to_owned())
            })?;
    assert!(matches!(
        aead_err,
        SyncError::Port(PortError::CryptoFailed(_))
    ));
    assert!(is_item_verification_refusal(&aead_err));
    assert!(cli_err_is_item_refusal(&CliError::from(aead_err)));

    // Local crypto canary/seal, local blob-store persistence/read, storage IO,
    // and HTTP status faults must stay fatal, never treated as item refusals.
    for fatal in [
        SyncError::Port(PortError::CryptoFailed(
            "AES-GCM canary did not round-trip".to_owned(),
        )),
        SyncError::Port(PortError::CryptoFailed(
            "AES-256-GCM seal failed".to_owned(),
        )),
        SyncError::Blob(BlobError::Crypto("local blob encrypt failed".to_owned())),
        SyncError::Blob(BlobError::Integrity(
            "local blob envelope corrupt".to_owned(),
        )),
        SyncError::Crypto("failed to persist hydrated blob: disk full".to_owned()),
        SyncError::Crypto("failed to read local attachment blob: permission denied".to_owned()),
        SyncError::HttpStatus {
            status: 403,
            code: Some("FORBIDDEN".to_owned()),
            message: "denied".to_owned(),
            retry_after_ms: None,
            body: None,
        },
    ] {
        assert!(
            !is_item_verification_refusal(&fatal),
            "must stay fatal: {fatal}"
        );
        assert!(!cli_err_is_item_refusal(&CliError::Sync(fatal)));
    }
    assert!(!cli_err_is_item_refusal(&CliError::Repo(
        RepoError::Storage(PortError::Io("disk full".to_owned()))
    )));

    // Direct repository checkpoint/ownership refusals from policy persistence.
    for refusal in [
        RepoError::RollbackDetected {
            scope: "principal:organization:org-team".to_owned(),
            stored_version: 2,
            candidate_version: 1,
        },
        RepoError::EquivocationDetected {
            scope: "principal:organization:org-team".to_owned(),
            detail: "conflicting state hash".to_owned(),
        },
        RepoError::OwnershipMismatch {
            scope: "container:ctr-team".to_owned(),
            expected_org: "org-team".to_owned(),
            actual_org: "org-evil".to_owned(),
        },
    ] {
        assert!(cli_err_is_item_refusal(&CliError::Repo(refusal)));
    }
    Ok(())
}

#[test]
fn prune_unverified_docs_in_container_preserves_durable_snapshot_and_prunes_stubs()
-> Result<(), CliError> {
    let mut store = open_ephemeral_store("a")?;
    upsert_container(
        store.db_mut(),
        &test_container_record(CTR_ROOT, "meta-root"),
    )?;
    seed_doc_row(store.db_mut(), "doc-stub", "")?;
    seed_doc_row(store.db_mut(), "doc-durable", "1:1")?;
    let _ = save_container_sync_watermark(
        store.db_mut(),
        &ContainerSyncLane::Documents(CTR_ROOT.to_owned()),
        &ContainerSyncWatermark {
            watermark_updated_at: NOW.to_owned(),
            watermark_id: "doc-stub".to_owned(),
            updated_at: NOW.to_owned(),
        },
        Some(NOW),
    )?;

    prune_unverified_docs_in_container(store.db_mut(), CTR_ROOT)?;

    assert!(get_document(store.db_mut(), DOCUMENTS_APP_KIND, "doc-stub")?.is_none());
    assert!(
        get_document(store.db_mut(), DOCUMENTS_APP_KIND, "doc-durable")?.is_some(),
        "document with durable snapshot_end_version must be preserved even without a projection"
    );
    assert!(
        get_container_sync_watermark(
            store.db_mut(),
            &ContainerSyncLane::Documents(CTR_ROOT.to_owned())
        )?
        .is_none()
    );
    Ok(())
}

#[test]
fn prune_unverified_refused_containers_clears_remembered_container_organization()
-> Result<(), CliError> {
    let mut store = open_ephemeral_store("b")?;
    let mut ctr = test_container_record("ctr-spoofed", "meta-ctr-spoofed");
    ctr.organization_id = "org-spoofed".to_owned();
    upsert_container(store.db_mut(), &ctr)?;

    prune_unverified_refused_containers(store.db_mut(), &[ctr])?;

    assert!(get_container(store.db_mut(), "ctr-spoofed")?.is_none());
    assert!(
        get_listed_container_organization(store.db_mut(), "ctr-spoofed")?.is_none(),
        "pruning an unverified folder must not leave a remembered container_organization watermark"
    );
    Ok(())
}

#[test]
fn crawl_target_container_tree_skips_refused_child_parent_lane() -> Result<(), CliError> {
    let mut store = open_ephemeral_store("c")?;
    let lane_page = |lane_id: &str, items: Vec<Value>| json!({ "results": [mock_lane_page_result(lane_id, &items, false)] });
    let mut http = QueueHttp::new(vec![
        (
            200,
            lane_page(
                "root",
                vec![
                    mock_parent_lane_item("ctr-bad-parent", ORG_PERSONAL, None, "meta-bad"),
                    mock_parent_lane_item("ctr-good-parent", ORG_PERSONAL, None, "meta-good"),
                ],
            ),
        ),
        (200, json!({ "results": "malformed-child-lane" })),
        (
            200,
            lane_page(
                "parent:ctr-good-parent",
                vec![mock_parent_lane_item(
                    "ctr-good-child",
                    ORG_PERSONAL,
                    Some("ctr-good-parent"),
                    "meta-child",
                )],
            ),
        ),
        (200, lane_page("parent:ctr-good-child", Vec::new())),
    ]);
    let clock = NativeClock;
    let mut rng = NativeRng;
    let target_orgs = BTreeSet::from([ORG_PERSONAL.to_owned()]);
    let mut refused = Vec::new();
    let containers = {
        let mut client = make_authed_client(&mut http, &clock);
        crawl_target_container_tree_with_refusals(
            store.db_mut(),
            &mut client,
            &mut rng,
            &target_orgs,
            &[],
            NOW,
            Some(&mut refused),
        )?
    };
    let ids: Vec<&str> = containers.iter().map(|c| c.id.as_str()).collect();
    assert!(ids.contains(&"ctr-good-parent"));
    assert!(ids.contains(&"ctr-good-child"));
    assert_eq!(refused.len(), 1);
    assert_eq!(
        refused.first().map(|r| r.kind),
        Some(RefusedItemKind::Folder)
    );
    assert_eq!(
        refused.first().map(|r| r.id.as_str()),
        Some("ctr-bad-parent")
    );
    assert!(
        get_container_sync_watermark(
            store.db_mut(),
            &ContainerSyncLane::Parent(Some("ctr-bad-parent".to_owned()))
        )?
        .is_none()
    );
    Ok(())
}
