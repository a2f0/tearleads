#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};

use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::crdt::document_shape::read_document_text;
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
    import_update_slice,
};
use crate::sync::SyncError;
use crate::sync::containers::{ContainerDocumentLaneRequest, query_container_document_lanes};
use crate::sync::projections::{
    MAX_CONTAINER_KEK_WRAPS_PER_EPOCH, fetch_container_kek_log, fetch_document_dek_log,
    query_document_writer_projections,
};
use crate::sync::projections_wire::{
    HeldProjectionCitations, compute_access_manifest_bundle_digest,
};
use crate::sync::tail_settlement::{
    TailCompactionOutcome, compact_deferred_tail_cas, reconstruct_document_from_storage,
};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

fn make_minimal_doc_manifest_bundle(doc_id: &str) -> (Value, String) {
    let bundle = json!({
        "event": {
            "event": {
                "version": 1, "objectKind": "document", "objectId": doc_id,
                "organizationId": "org-1", "eventType": "document.create",
                "previousManifestHash": Value::Null, "bodyHash": "1".repeat(64),
                "dependencyManifestHashes": [], "signerUserId": "user-1",
                "signerDeviceId": "dev-1", "signerKeyFingerprint": "2".repeat(64),
                "signedAt": "2026-04-01T00:00:00.000Z", "signature": "AA==",
            },
            "body": { "eventType": "document.create" },
        },
        "manifest": {
            "version": 1, "objectKind": "document", "objectId": doc_id,
            "organizationId": "org-1", "epoch": 1, "previousManifestHash": Value::Null,
            "eventHash": "3".repeat(64), "stateHash": "4".repeat(64),
        },
        "manifestHash": "a".repeat(64),
        "state": {
            "version": 1, "documentId": doc_id, "organizationId": "org-1",
            "epoch": 1, "previousManifestHash": Value::Null, "eventHash": "3".repeat(64),
            "linkedContainerIds": ["ctr-1"],
        },
    });
    let digest = compute_access_manifest_bundle_digest(&bundle).unwrap();
    (bundle, digest)
}

#[test]
fn query_document_writer_projections_retries_without_citations_and_evicts_cited_entries() {
    let clock = FixedClock(1_765_000_000_000);
    let (doc_bundle, _) = make_minimal_doc_manifest_bundle("doc-1");
    let doc_hash = "a".repeat(64);
    let unrelated_hash = "e".repeat(64);
    let mut held = HeldProjectionCitations::default();
    held.insert_served_bundle(doc_bundle.clone());
    held.insert_served_bundle(json!({ "manifestHash": unrelated_hash, "keep": true }));

    let make_proj = |doc_ref: &str| {
        json!({
            "documentId": "doc-1",
            "organizationId": "org-1",
            "documentManifest": doc_ref,
            "documentManifestHistory": [],
            "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": [],
            "authorizingContainerPaths": [{
                "path": [doc_ref],
                "containerKeks": [{ "containerManifestHistory": [] }],
            }],
        })
    };
    // First response cites `doc_hash` (in `held`) plus an unheld missing hash ->
    // decode fails, selective eviction drops `doc_hash` while keeping `unrelated_hash`,
    // and retry succeeds without `knownCitations`.
    let bad_first = json!({
        "bundles": {},
        "omittedBundles": [doc_hash, "f".repeat(64)],
        "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
        "results": [{ "documentId": "doc-1", "projection": make_proj(&doc_hash) }],
    });
    let good_retry = json!({
        "bundles": { doc_hash.clone(): doc_bundle },
        "omittedBundles": [],
        "policyEvidenceByOrganization": { "org-1": { "organizationPayloads": [] } },
        "results": [{ "documentId": "doc-1", "projection": make_proj(&doc_hash) }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_first),
        json_resp(200, &good_retry),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let batch =
        query_document_writer_projections(&mut db, &mut client, &["doc-1".to_owned()], &mut held)
            .unwrap();
    assert_eq!(batch.results.len(), 1);
    assert_eq!(http.seen.len(), 2);
    let req1: Value = serde_json::from_slice(&http.seen[0].body).unwrap();
    let req2: Value = serde_json::from_slice(&http.seen[1].body).unwrap();
    assert!(req1.get("knownCitations").is_some());
    assert!(req2.get("knownCitations").is_none());
    assert!(!held.bundles.contains_key(&doc_hash));
    assert!(held.bundles.contains_key(&unrelated_hash));
}

#[test]
fn fetch_key_log_pages_refuses_non_increasing_empty_has_more_multi_keyring_and_excess_wraps() {
    let clock = FixedClock(1_765_000_000_000);
    let non_increasing = json!({
        "epochs": [
            { "containerKeyEpoch": 2, "containerKeyEpochId": "2".repeat(64) },
            { "containerKeyEpoch": 2, "containerKeyEpochId": "2".repeat(64) },
        ],
        "hasMore": false,
    });
    let empty_has_more = json!({ "epochs": [], "hasMore": true });
    let two_keyrings = json!({
        "epochs": [
            { "contentKeyEpoch": 1, "contentKeyCommitment": "1".repeat(64), "sealedKeyring": { "iv": "a" } },
            { "contentKeyEpoch": 2, "contentKeyCommitment": "2".repeat(64), "sealedKeyring": { "iv": "b" } },
        ],
        "hasMore": false,
    });
    let too_many_wraps = json!({
        "epochs": [{
            "containerKeyEpoch": 1,
            "containerKeyEpochId": "1".repeat(64),
            "wraps": vec![json!({}); MAX_CONTAINER_KEK_WRAPS_PER_EPOCH + 1],
        }],
        "hasMore": false,
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &non_increasing),
        json_resp(200, &empty_has_more),
        json_resp(200, &two_keyrings),
        json_resp(200, &too_many_wraps),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    assert!(matches!(
        fetch_container_kek_log(&mut db, &mut client, "ctr-1", None, None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        fetch_container_kek_log(&mut db, &mut client, "ctr-1", None, None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        fetch_document_dek_log(&mut db, &mut client, "doc-1", None, None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        fetch_container_kek_log(&mut db, &mut client, "ctr-1", None, None),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn document_lane_wire_rejects_non_positive_epoch_and_negative_update_count() {
    let clock = FixedClock(1_765_000_000_000);
    let zero_epoch_item = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-1", "currentAccessEpoch": 0,
                    "currentAccessStateHash": "a".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-1"], "updateCount": 0,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let neg_count_head = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [],
                "heads": [{
                    "id": "doc-1", "currentAccessEpoch": 1,
                    "currentAccessStateHash": "a".repeat(64), "updateCount": -1,
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &zero_epoch_item),
        json_resp(200, &neg_count_head),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        query_container_document_lanes(
            &mut client,
            &[ContainerDocumentLaneRequest {
                lane_id: "docs:ctr-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: false,
            }],
            None,
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_container_document_lanes(
            &mut client,
            &[ContainerDocumentLaneRequest {
                lane_id: "docs:ctr-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: true,
            }],
            None,
        ),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn tail_reconstruction_and_compaction_handle_clock_skewed_out_of_order_created_at_rows() {
    let dir = TempTestDir::new("tail-clock-skew");
    let mut db = open_chacha_db(&dir, "skew.db", 0x6c);

    // Remote peer 101 creates initial text with a LATER server timestamp.
    let remote_doc = create_document_with_peer_id(101).unwrap();
    remote_doc.get_text("text").insert(0, "remote-").unwrap();
    remote_doc.commit();
    let remote_bytes = export_updates_since(&remote_doc, None).unwrap();
    let remote_vv = encode_version_vector(&remote_doc);

    // Local peer 202 imports remote op and appends dependent edit with an EARLIER local clock!
    let local_doc = create_document_with_peer_id(202).unwrap();
    import_update_slice(&local_doc, &remote_bytes).unwrap();
    local_doc.get_text("text").insert(7, "local").unwrap();
    local_doc.commit();
    let local_bytes = export_updates_since(&local_doc, Some(&remote_vv)).unwrap();

    // Store local row with earlier created_at so `ORDER BY created_at ASC` returns it BEFORE remote!
    append_history_updates(
        &mut db,
        &[
            DocumentHistoryUpdate {
                id: "local-skewed-1".to_owned(),
                app_kind: "notes".to_owned(),
                local_id: "loc-skew".to_owned(),
                update_data: encode_base64(&local_bytes),
                created_at: "2026-04-01T00:00:01Z".to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Local,
                    rekey_count: 0,
                },
            },
            DocumentHistoryUpdate {
                id: "remote:u-1".to_owned(),
                app_kind: "notes".to_owned(),
                local_id: "loc-skew".to_owned(),
                update_data: encode_base64(&remote_bytes),
                created_at: "2026-04-01T00:05:00Z".to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Remote,
                    rekey_count: 0,
                },
            },
        ],
    )
    .unwrap();

    let rebuilt = reconstruct_document_from_storage(&mut db, "notes", "loc-skew", 202).unwrap();
    assert_eq!(read_document_text(&rebuilt.doc), "remote-local");

    let compacted = compact_deferred_tail_cas(
        &mut db,
        "notes",
        "loc-skew",
        202,
        "rev-skew-1",
        "2026-04-01T00:06:00Z",
    )
    .unwrap();
    assert!(matches!(
        compacted,
        TailCompactionOutcome::Compacted {
            settled_rows_deleted: 2,
            ..
        }
    ));
    let after = reconstruct_document_from_storage(&mut db, "notes", "loc-skew", 202).unwrap();
    assert_eq!(read_document_text(&after.doc), "remote-local");
}
