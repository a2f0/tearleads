//! Unit tests for refusal classification, unverified-stub pruning, and
//! poisoned-sibling batch isolation in [`crate::online_sync_refusals`].

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::{get_document, replace_document_container_links};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    save_container_sync_watermark,
};
use tearleads_engine::blobs::{PureRustBulkCrypto, SliceBlobSource};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::{decrypt_blob_v2_bytes, prepare_blob_encryption};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_lanes_tests::{
    QueueHttp, container_batch_response, make_authed_client, make_session_for_fixture,
    test_container_record,
};
use crate::online_sync_mock_crypto::{CTR_ROOT, CryptoFixture, NOW, ORG_PERSONAL, build_container};
use crate::online_sync_refusals::{
    cli_err_is_item_refusal, is_item_verification_refusal, prune_unverified_docs_in_container,
};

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

    // Local crypto canary/seal faults must stay fatal, never treated as item refusals.
    assert!(!is_item_verification_refusal(&SyncError::Port(
        PortError::CryptoFailed("AES-GCM canary did not round-trip".to_owned())
    )));
    assert!(!is_item_verification_refusal(&SyncError::Port(
        PortError::CryptoFailed("AES-256-GCM seal failed".to_owned())
    )));

    // Direct repository checkpoint/ownership refusals from policy persistence.
    assert!(cli_err_is_item_refusal(&CliError::Repo(
        RepoError::RollbackDetected {
            scope: "principal:organization:org-team".to_owned(),
            stored_version: 2,
            candidate_version: 1,
        }
    )));
    assert!(cli_err_is_item_refusal(&CliError::Repo(
        RepoError::EquivocationDetected {
            scope: "principal:organization:org-team".to_owned(),
            detail: "conflicting state hash".to_owned(),
        }
    )));
    assert!(cli_err_is_item_refusal(&CliError::Repo(
        RepoError::OwnershipMismatch {
            scope: "container:ctr-team".to_owned(),
            expected_org: "org-team".to_owned(),
            actual_org: "org-evil".to_owned(),
        }
    )));

    // Storage IO and HTTP status faults must remain fatal.
    assert!(!cli_err_is_item_refusal(&CliError::Repo(
        RepoError::Storage(PortError::Io("disk full".to_owned()))
    )));
    assert!(!cli_err_is_item_refusal(&CliError::Sync(
        SyncError::HttpStatus {
            status: 403,
            code: Some("FORBIDDEN".to_owned()),
            message: "denied".to_owned(),
            retry_after_ms: None,
            body: None,
        }
    )));
    Ok(())
}

#[test]
fn prune_unverified_docs_in_container_preserves_durable_snapshot_and_prunes_stubs()
-> Result<(), CliError> {
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        "a".repeat(64),
        1_775_044_800_000,
    )?;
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

    assert!(
        get_document(store.db_mut(), DOCUMENTS_APP_KIND, "doc-stub")?.is_none(),
        "unverified discovery stub must be pruned after a failed document-lane crawl"
    );
    assert!(
        get_document(store.db_mut(), DOCUMENTS_APP_KIND, "doc-durable")?.is_some(),
        "document with durable snapshot_end_version must be preserved even without a projection"
    );
    assert!(
        get_container_sync_watermark(
            store.db_mut(),
            &ContainerSyncLane::Documents(CTR_ROOT.to_owned())
        )?
        .is_none(),
        "document-lane watermark must be reset after a failed crawl"
    );
    Ok(())
}

#[test]
fn poisoned_sibling_batch_retries_primary_in_isolation() -> Result<(), CliError> {
    let fx = CryptoFixture::from_entropy(0x69)?;
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x6A, "Vault")?;
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )?;
    let mut session = make_session_for_fixture(0x69, &fx);
    let valid_ctr_meta = container_batch_response(&root, Some(root.meta_doc_id.clone()));
    let sync_resp = json!({
        "documentId": root.meta_doc_id,
        "commitLsn": "0/1",
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": [],
        "contentKeyBundles": [],
        "pullPage": { "hasMore": false, "nextCursor": null, "throughUpdateCount": 0, "throughUpdateId": null },
        "updates": [],
    });
    let containers = vec![
        test_container_record(CTR_ROOT, &root.meta_doc_id),
        test_container_record("ctr-poisoned", "meta-ctr-poisoned"),
    ];
    for ctr in &containers {
        upsert_container(store.db_mut(), ctr)?;
    }
    // 1. Batched container-metadata query (CTR_ROOT + ctr-poisoned) fails decode.
    // 2. Isolated retry of CTR_ROOT alone succeeds.
    // 3. Metadata sync pull for CTR_ROOT succeeds.
    // 4. Subsequent query for ctr-poisoned (with held citations) fails decode.
    // 5. Citation-eviction retry for ctr-poisoned fails decode and records refusal.
    let mut http = QueueHttp::new(vec![
        (200, json!({ "bundles": "poisoned-sibling-batch" })),
        (200, valid_ctr_meta),
        (200, sync_resp),
        (200, json!({ "bundles": "poisoned-sibling-still-broken" })),
        (200, json!({ "bundles": "poisoned-sibling-still-broken" })),
    ]);
    let clock = NativeClock;
    let mut rng = NativeRng;
    let mut client = make_authed_client(&mut http, &clock);
    let out = session.sync_containers_and_metadata_with_refusals(
        store.db_mut(),
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &containers,
        NOW,
        None,
        true,
    )?;
    assert!(out.projections.contains_key(CTR_ROOT));
    assert!(out.metadata_ready.contains(CTR_ROOT));
    assert_eq!(out.refused_containers.len(), 1);
    assert_eq!(
        out.refused_containers.first().map(|c| c.id.as_str()),
        Some("ctr-poisoned")
    );
    Ok(())
}
