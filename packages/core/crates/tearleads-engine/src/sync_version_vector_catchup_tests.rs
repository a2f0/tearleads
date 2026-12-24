#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, record_document_sync_verdicts,
};
use tearleads_core::canonical::StringSet;

use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_encoded_version_vector,
    encode_version_vector, export_updates_since, merge_version_vectors, version_vectors_equal,
};
use crate::sync::containers::{
    DocumentLaneBatchEntry, DocumentLaneCrawlOutcome, ParentLaneBatchEntry,
    step_container_document_lanes_batch, step_container_parent_lanes_batch,
};
use crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use crate::sync::tail_settlement::{TailCompactionOutcome, compact_deferred_tail_cas};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_document_stub};

const NOW_ISO: &str = "2026-04-01T00:10:00Z";

fn find_reordered_equal_version_vectors() -> (String, String, String, u64) {
    // `loro::VersionVector` (loro-internal 1.20) serializes an unsorted
    // `FxHashMap`, so identical `(peer, counter)` maps built with different
    // insertion orders produce distinct base64 strings.
    for seed in 1_u64..128 {
        let (p1, p2, p3) = (
            seed * 1_000_003 + 1,
            seed * 2_000_003 + 7,
            seed * 3_000_017 + 13,
        );
        let mk = |order: [(u64, i32); 3]| {
            let mut vv = loro::VersionVector::new();
            for (p, c) in order {
                vv.insert(p, c);
            }
            encode_encoded_version_vector(&vv)
        };
        let a = mk([(p1, 4), (p2, 6), (p3, 10)]);
        let b = mk([(p3, 10), (p1, 4), (p2, 6)]);
        if a == b {
            continue;
        }
        assert!(version_vectors_equal(Some(&a), Some(&b)).unwrap());
        let mut one = loro::VersionVector::new();
        one.insert(p1, 1);
        let one_enc = encode_encoded_version_vector(&one);
        let mut behind = loro::VersionVector::new();
        behind.insert(p1, 4);
        behind.insert(p2, 6);
        let behind_enc = encode_encoded_version_vector(&behind);
        if merge_version_vectors(&[&a, &one_enc]).unwrap() != a {
            return (a, b, behind_enc, p1);
        }
        if merge_version_vectors(&[&b, &one_enc]).unwrap() != b {
            return (b, a, behind_enc, p1);
        }
    }
    panic!("expected two distinct VersionVector encodings for the same peer set");
}

fn set_frontier<S: StoragePort>(db: &mut S, kind: &str, local_id: &str, frontier: &str) {
    let mut row = get_document(db, kind, local_id).unwrap().unwrap();
    row.snapshot_end_version = frontier.to_owned();
    let _ = upsert_document(db, &row).unwrap();
}

fn seed_caught_up_record<S: StoragePort>(
    db: &mut S,
    kind: &str,
    local_id: &str,
    document_id: &str,
    through_vv: &str,
    persisted_vv: &str,
) {
    seed_document_stub(db, kind, local_id, document_id);
    set_frontier(db, kind, local_id, through_vv);
    // The head that the listings name, and its folder.
    let mut row = get_document(db, kind, local_id).unwrap().unwrap();
    row.access_state_hash = Some("a".repeat(64));
    let _ = upsert_document(db, &row).unwrap();
    replace_document_container_links(db, document_id, &["ctr-1"], NOW_ISO).unwrap();
    let _ = record_document_sync_verdicts(
        db,
        &DocumentSyncVerdictInput {
            app_kind: kind,
            local_id,
            document_id,
            judge: DOCUMENT_VERDICT_JUDGE,
            now_iso: NOW_ISO,
            accepted_update_ids: &[],
            voids: &[],
            preemptions: &[],
            pull_page: Some(&PullPagePosition {
                kind: PullPageKind::Single,
                sent_cursor: None,
                through_update_count: 2,
                through_update_id: Some("upd-2".to_owned()),
            }),
        },
    )
    .unwrap();
    set_frontier(db, kind, local_id, persisted_vv);
}

fn single_lane_page(lane_id: &str, item: &Value) -> Value {
    json!({
        "results": [{
            "laneId": lane_id,
            "page": { "items": [item], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    })
}

fn run_doc_lane<S: StoragePort>(db: &mut S, payload: &Value) -> Vec<String> {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![json_resp(200, payload)]);
    let mut client = authed_client(&mut http, &clock);
    let mut entries = [DocumentLaneBatchEntry {
        container_id: "ctr-1".to_owned(),
        lane_id: "docs:ctr-1".to_owned(),
        watermark: None,
        revalidation_revision: None,
        outcome: DocumentLaneCrawlOutcome::default(),
    }];
    let _ = step_container_document_lanes_batch(
        db,
        &mut TestRng(7),
        &mut client,
        "documents",
        NOW_ISO,
        &mut entries,
    )
    .unwrap();
    std::mem::take(&mut entries[0].outcome.discovered_document_ids)
}

fn run_parent_lane<S: StoragePort>(db: &mut S, payload: &Value) -> Vec<(String, String)> {
    let clock = FixedClock(1_765_000_000_000);
    let mut http = ScriptedHttp::new(vec![json_resp(200, payload)]);
    let mut client = authed_client(&mut http, &clock);
    let mut entries = [ParentLaneBatchEntry::new(
        None,
        "parent:root".to_owned(),
        None,
        "rev-1".to_owned(),
        StringSet::new(),
    )];
    let _ = step_container_parent_lanes_batch(db, &mut client, NOW_ISO, &mut entries).unwrap();
    std::mem::take(&mut entries[0].outcome.metadata_sync_container_ids)
}

#[test]
fn catch_up_handles_reordered_version_vectors_and_enqueues_when_behind() {
    let dir = TempTestDir::new("vv-reorder-catchup");
    let mut db = open_chacha_db(&dir, "reorder.db", 0x7a);
    let (vv_a, vv_b, vv_behind, _) = find_reordered_equal_version_vectors();
    let meta_kind = crate::editing::CONTAINER_METADATA_APP_KIND;

    seed_caught_up_record(&mut db, "documents", "loc-doc", "srv-doc", &vv_a, &vv_b);
    seed_caught_up_record(&mut db, meta_kind, "ctr-1", "srv-meta", &vv_a, &vv_b);

    let doc_page = single_lane_page(
        "docs:ctr-1",
        &json!({
            "id": "srv-doc",
            "currentAccessEpoch": 1,
            "currentAccessStateHash": "a".repeat(64),
            "effectiveAccessLevel": "admin",
            "linkedContainerIds": ["ctr-1"],
            "updateCount": 2,
            "createdAt": NOW_ISO,
            "updatedAt": NOW_ISO,
        }),
    );
    let parent_page = single_lane_page(
        "parent:root",
        &json!({
            "id": "ctr-1",
            "organizationId": "org-1",
            "parentId": null,
            "metadataDocumentId": "srv-meta",
            "metadataUpdateCount": 2,
            "hasChildContainers": false,
            "systemSlot": null,
            "effectiveAccessLevel": "admin",
            "createdAt": NOW_ISO,
            "updatedAt": NOW_ISO,
            "restorationId": null,
        }),
    );

    assert_eq!(run_doc_lane(&mut db, &doc_page), Vec::<String>::new());
    assert_eq!(
        run_parent_lane(&mut db, &parent_page),
        Vec::<(String, String)>::new()
    );

    set_frontier(&mut db, "documents", "loc-doc", &vv_behind);
    set_frontier(&mut db, meta_kind, "ctr-1", &vv_behind);
    assert_eq!(run_doc_lane(&mut db, &doc_page), vec!["srv-doc"]);
    assert_eq!(
        run_parent_lane(&mut db, &parent_page),
        vec![("ctr-1".to_owned(), "srv-meta".to_owned())]
    );
}

#[test]
fn tail_compaction_preserves_covering_snapshot_end_version_encoding() {
    let dir = TempTestDir::new("vv-compact-preserve");
    let mut db = open_chacha_db(&dir, "compact.db", 0x7b);
    let (vv_a, _, _, p1) = find_reordered_equal_version_vectors();

    let d1 = create_document_with_peer_id(p1).unwrap();
    d1.get_text("text").insert(0, "a").unwrap();
    d1.commit();
    let b1 = export_updates_since(&d1, None).unwrap();
    let d1_vv = encode_version_vector(&d1);
    assert_ne!(merge_version_vectors(&[&vv_a, &d1_vv]).unwrap(), vv_a);

    seed_document_stub(&mut db, "documents", "loc-compact", "srv-compact");
    set_frontier(&mut db, "documents", "loc-compact", &vv_a);
    let state = HistoryUpdateState::SettledTail {
        origin: SettledTailOrigin::Remote,
        rekey_count: 0,
    };
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "remote:u-compact-1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: "loc-compact".to_owned(),
            update_data: encode_base64(&b1),
            created_at: NOW_ISO.to_owned(),
            state,
        }],
    )
    .unwrap();

    let compact_out =
        compact_deferred_tail_cas(&mut db, "documents", "loc-compact", p1, "rev-c1", NOW_ISO)
            .unwrap();
    assert!(matches!(
        compact_out,
        TailCompactionOutcome::Compacted { .. }
    ));
    assert_eq!(
        get_document(&mut db, "documents", "loc-compact")
            .unwrap()
            .unwrap()
            .snapshot_end_version,
        vv_a
    );
}
