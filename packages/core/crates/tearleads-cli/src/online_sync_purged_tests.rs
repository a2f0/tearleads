//! Regression tests ensuring `apply_one_member_task` (`cmd_seed_additions_doc`)
//! and `read_subtree_documents` (`sync_transfer_doc_read`) skip terminally
//! purged documents cleanly without queuing new updates or returning stale rows.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value, json};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::mutations::ContainerMutationAuthor;
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::cmd_seed_additions::PendingMemberTask;
use crate::cmd_seed_additions_doc::apply_one_member_task;
use crate::io_ctx::derive_identity_from_phrase;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_lanes_tests::{QueueHttp, make_authed_client, make_session_for_fixture};
use crate::online_sync_mock_attachments::empty_policy_evidence;
use crate::online_sync_mock_crypto::{
    CTR_CHILD, CTR_ROOT, CryptoFixture, DOC_NOTE, NOW, ORG_PERSONAL, USER_ID,
};
use crate::online_sync_mock_docs::{MockSyncDataset, build_dataset};
use crate::sync_transfer::PersonalAccountContext;
use crate::sync_transfer_doc_read::read_subtree_documents;
use crate::trace::Tracer;

fn fixture_author(fx: &CryptoFixture) -> ContainerMutationAuthor {
    ContainerMutationAuthor {
        organization_id: ORG_PERSONAL.to_owned(),
        signer_user_id: USER_ID.to_owned(),
        signer_device_id: fx.device_signer_id().unwrap(),
        signer_public_key: fx.dev_sign_pk.clone(),
        signer_secret_key: Zeroizing::new(fx.dev_sign_sk.clone()),
    }
}

fn build_doc_projection_batch(ds: &MockSyncDataset, doc_id: &str) -> Value {
    let doc = &ds.docs[doc_id];
    let root = &ds.containers[CTR_ROOT];
    let child = &ds.containers[CTR_CHILD];
    let mut bundles = Map::new();
    let _ = bundles.insert(
        root.manifest_hash.clone(),
        to_served_access_manifest_bundle(&root.bundle).unwrap(),
    );
    let _ = bundles.insert(
        child.manifest_hash.clone(),
        to_served_access_manifest_bundle(&child.bundle).unwrap(),
    );
    let _ = bundles.insert(
        doc.manifest_hash.clone(),
        to_served_access_manifest_bundle(&doc.bundle).unwrap(),
    );
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": empty_policy_evidence(),
        "results": [{
            "documentId": doc.id,
            "projection": {
                "documentId": doc.id,
                "organizationId": doc.org_id,
                "authorizingContainerPaths": [{
                    "containerId": doc.container_id,
                    "organizationId": doc.org_id,
                    "path": [root.manifest_hash, child.manifest_hash],
                    "containerKeks": [root.kek_level, child.kek_level],
                }],
                "documentManifest": doc.manifest_hash,
                "documentManifestHistory": [],
                "documentContainerManifestHistory": [],
                "documentManifestContainerPaths": [],
                "documentKekTargets": doc.kek_targets,
                "contentKeyBundle": doc.content_key_bundle,
            },
        }],
    })
}

#[test]
fn apply_one_member_task_returns_false_without_queuing_on_purged_document() {
    let fx = CryptoFixture::from_entropy(0x66).unwrap();
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let doc_id = "doc-member-purged";
    let _ = record_document_purge_checkpoint(
        store.db_mut(),
        &DocumentPurgeCheckpoint {
            document_id: doc_id.to_owned(),
            organization_id: ORG_PERSONAL.to_owned(),
            document_manifest_hash: "a".repeat(64),
            purge_event_hash: "b".repeat(64),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();

    let mut session = make_session_for_fixture(0x66, &fx);
    let mut http = QueueHttp::new(Vec::new());
    let clock = NativeClock;
    let mut client = make_authed_client(&mut http, &clock);
    let mut rng = NativeRng;
    let derived = derive_identity_from_phrase(
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
    )
    .unwrap();
    let task = PendingMemberTask::Note {
        local_id: doc_id.to_owned(),
        document_id: doc_id.to_owned(),
        text: "Should not be queued".to_owned(),
    };

    let applied = apply_one_member_task(
        &mut session,
        &mut store,
        &mut client,
        PureRustBulkCrypto,
        &mut rng,
        USER_ID,
        &derived,
        &task,
        NOW,
    )
    .unwrap();
    assert!(!applied, "purged document must return Ok(false)");
    assert!(http.seen.is_empty(), "checkpoint must avoid HTTP requests");
    assert!(
        list_queued_history_updates(store.db_mut(), DOCUMENTS_APP_KIND, doc_id)
            .unwrap()
            .is_empty(),
        "purged document must not queue any local history updates"
    );
}

#[test]
fn read_subtree_documents_omits_purged_doc_while_returning_live_sibling() {
    let ds = build_dataset(0x67, "https://api.example.test".to_owned()).unwrap();
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &ds.fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let purged_id = "doc-subtree-purged";
    let _ = record_document_purge_checkpoint(
        store.db_mut(),
        &DocumentPurgeCheckpoint {
            document_id: purged_id.to_owned(),
            organization_id: ORG_PERSONAL.to_owned(),
            document_manifest_hash: "c".repeat(64),
            purge_event_hash: "d".repeat(64),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();

    let session = make_session_for_fixture(0x67, &ds.fx);
    let live_doc = &ds.docs[DOC_NOTE];
    let lane_resp = json!({
        "results": [{
            "laneId": format!("docs:{CTR_CHILD}"),
            "page": {
                "items": [
                    {
                        "id": purged_id,
                        "currentAccessEpoch": 1,
                        "currentAccessStateHash": "c".repeat(64),
                        "effectiveAccessLevel": "admin",
                        "linkedContainerIds": [CTR_CHILD],
                        "updateCount": 0,
                        "createdAt": NOW,
                        "updatedAt": NOW,
                    },
                    {
                        "id": DOC_NOTE,
                        "currentAccessEpoch": 1,
                        "currentAccessStateHash": live_doc.manifest_hash,
                        "effectiveAccessLevel": "admin",
                        "linkedContainerIds": [CTR_CHILD],
                        "updateCount": 1,
                        "createdAt": NOW,
                        "updatedAt": NOW,
                    },
                ],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": Value::Null,
            },
        }],
    });
    let pull_resp = json!({
        "documentId": DOC_NOTE,
        "commitLsn": "0/10",
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": [],
        "updates": [live_doc.sync_update],
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": 1,
            "throughUpdateId": live_doc.sync_update["id"],
        },
    });
    let mut http = QueueHttp::new(vec![
        (200, lane_resp),
        (200, build_doc_projection_batch(&ds, DOC_NOTE)),
        (200, pull_resp),
    ]);
    let clock = NativeClock;
    let mut client = make_authed_client(&mut http, &clock);
    let mut rng = NativeRng;
    let tracer = Tracer::disabled();

    let child_ctr = ContainerRecord {
        id: CTR_CHILD.to_owned(),
        organization_id: ORG_PERSONAL.to_owned(),
        parent_id: Some(CTR_ROOT.to_owned()),
        metadata_document_id: None,
        system_slot: None,
        display_name: Some("Projects".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
        server_created_at: Some(NOW.to_owned()),
        server_updated_at: Some(NOW.to_owned()),
    };
    let mut account = PersonalAccountContext {
        root_id: CTR_ROOT.to_owned(),
        author: fixture_author(&ds.fx),
        sync: session,
        containers: vec![child_ctr.clone()],
        container_projections: BTreeMap::new(),
        metadata_ready_ids: BTreeSet::new(),
        own_peer_id: 1,
    };

    let by_folder = read_subtree_documents(
        &mut account,
        &mut store,
        &mut client,
        &mut rng,
        &[&child_ctr],
        NOW,
        &tracer,
    )
    .unwrap();
    let docs = by_folder.get(CTR_CHILD).expect("child folder entry");
    assert_eq!(docs.len(), 1, "purged sibling must be omitted: {docs:?}");
    assert_eq!(docs[0].document_id, DOC_NOTE);
    assert_eq!(docs[0].title, "Roadmap");
}
