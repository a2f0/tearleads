//! Unit and security tests for [`crate::online_sync_lanes`]:
//! - `ls` and `backup` remain strictly pull-only / hydrate-only when a persistent
//!   store has queued local edits or pending attachment uploads.
//! - Missing `metadataDocument` falls back cleanly while mismatched
//!   `metadataDocument.documentId` fails closed with `SyncError::Crypto`.
//! - Terminally purged documents are skipped (never counted or passed to
//!   attachment hydration), and missing purge proofs honor `ignore_missing`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::VecDeque;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_core::canonical::StringMap;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, CallerUnwrapKeys, ContainerMutationAuthor, sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    HeldProjectionCitations, to_served_access_manifest_bundle,
};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_lanes::DocumentBatchSyncOptions;
use crate::online_sync_mock_attachments::empty_policy_evidence;
use crate::online_sync_mock_crypto::{
    CTR_ROOT, CryptoFixture, NOW, ORG_PERSONAL, USER_ID, build_container,
};
use crate::trace::Tracer;

pub(crate) struct QueueHttp {
    responses: VecDeque<HttpResponse>,
    pub(crate) seen: Vec<(String, String)>,
}

impl QueueHttp {
    pub(crate) fn new(responses: Vec<(u16, Value)>) -> Self {
        Self {
            responses: responses
                .into_iter()
                .map(|(status, body)| HttpResponse {
                    status,
                    headers: Vec::new(),
                    body: serde_json::to_vec(&body).unwrap(),
                })
                .collect(),
            seen: Vec::new(),
        }
    }
}

impl HttpPort for QueueHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.seen
            .push((format!("{:?}", request.method), request.url.clone()));
        self.responses
            .pop_front()
            .ok_or_else(|| PortError::Io(format!("unexpected HTTP request: {}", request.url)))
    }
}

pub(crate) fn make_session_for_fixture(fill: u8, fx: &CryptoFixture) -> CliSyncSession {
    let dev_signer = fx.device_signer_id().unwrap();
    let author = ContainerMutationAuthor {
        organization_id: ORG_PERSONAL.to_owned(),
        signer_user_id: USER_ID.to_owned(),
        signer_device_id: dev_signer.clone(),
        signer_public_key: fx.dev_sign_pk.clone(),
        signer_secret_key: Zeroizing::new(fx.dev_sign_sk.clone()),
    };
    let ep1_pair = tearleads_engine::sync::crypto::derive_user_encryption_key_pair(
        &[fill.wrapping_add(3); 32],
    )
    .unwrap();
    let mut user_sks = StringMap::new();
    let _ = user_sks.insert(fx.user_enc_fp.clone(), ep1_pair.secret_key);
    let caller_keys = CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: user_sks,
        group_secret_keys_by_epoch_id: StringMap::new(),
    };
    let mut executor = DefaultSyncLaneExecutor::new(author, caller_keys, DOCUMENTS_APP_KIND, 1);
    let _ = executor.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, &dev_signer, &fx.dev_sign_fp),
        fx.dev_sign_pk.clone(),
    );
    let mut session = CliSyncSession::empty_for_test();
    session.executor = executor;
    session.held_citations = HeldProjectionCitations::default();
    session
}

pub(crate) fn make_authed_client<'a>(
    http: &'a mut QueueHttp,
    clock: &'a NativeClock,
) -> SyncHttpClient<'a, QueueHttp, NativeClock> {
    let mut client = SyncHttpClient::new("https://api.example.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: USER_ID.to_owned(),
            token: "tok".to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

pub(crate) fn container_batch_response(
    ctr: &crate::online_sync_mock_crypto::BuiltContainer,
    meta_doc_override: Option<String>,
) -> Value {
    let mut bundles = serde_json::Map::new();
    let _ = bundles.insert(
        ctr.manifest_hash.clone(),
        to_served_access_manifest_bundle(&ctr.bundle).unwrap(),
    );
    let meta_val = if let Some(doc_id) = meta_doc_override {
        let _ = bundles.insert(
            ctr.meta_doc.manifest_hash.clone(),
            to_served_access_manifest_bundle(&ctr.meta_doc.bundle).unwrap(),
        );
        json!({
            "documentId": doc_id,
            "documentManifest": ctr.meta_doc.manifest_hash,
            "documentManifestHistory": [],
            "documentContainerManifestHistory": [],
            "documentManifestContainerPaths": [],
            "documentKekTargets": ctr.meta_doc.kek_targets,
            "contentKeyBundle": ctr.meta_doc.content_key_bundle,
        })
    } else {
        Value::Null
    };
    json!({
        "bundles": Value::Object(bundles),
        "omittedBundles": [],
        "policyEvidenceByOrganization": empty_policy_evidence(),
        "results": [{
            "containerId": ctr.id,
            "projection": {
                "containerId": ctr.id,
                "organizationId": ORG_PERSONAL,
                "parentContainerId": Value::Null,
                "metadataDocumentId": ctr.meta_doc_id,
                "path": [ctr.manifest_hash],
                "containerKeks": [ctr.kek_level],
            },
            "metadataDocument": meta_val,
        }],
    })
}

pub(crate) fn test_container_record(id: &str, meta_doc_id: &str) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: ORG_PERSONAL.to_owned(),
        parent_id: None,
        system_slot: None,
        metadata_document_id: Some(meta_doc_id.to_owned()),
        display_name: None,
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: true,
        server_created_at: Some(NOW.to_owned()),
        server_updated_at: Some(NOW.to_owned()),
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
    }
}

#[test]
fn sync_containers_and_metadata_handles_missing_metadata_and_refuses_document_id_mismatch() {
    let fx = CryptoFixture::from_entropy(0x61).unwrap();
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x62, "Vault").unwrap();
    let ctr_rec = test_container_record(CTR_ROOT, &root.meta_doc_id);

    // Case A: genuinely missing metadataDocument -> falls back to verify_container_fallback, ready=false.
    let mut store_a = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let mut session_a = make_session_for_fixture(0x61, &fx);
    let mut http_a = QueueHttp::new(vec![
        (200, container_batch_response(&root, None)),
        (200, container_batch_response(&root, None)),
    ]);
    let clock = NativeClock;
    let mut rng = NativeRng;
    let mut client_a = make_authed_client(&mut http_a, &clock);
    let mut ports_a = crate::online_sync_lanes::CliSyncPorts::new(
        store_a.db_mut(),
        &mut client_a,
        &PureRustBulkCrypto,
        &mut rng,
    );
    let (projs, ready) = session_a
        .sync_containers_and_metadata(&mut ports_a, std::slice::from_ref(&ctr_rec), NOW, None)
        .expect("missing metadataDocument must fall back cleanly");
    assert!(projs.contains_key(CTR_ROOT));
    assert!(!ready.contains(CTR_ROOT));

    // Case B: mismatched metadataDocument.documentId -> hard SyncError::Crypto refusal!
    let mut store_b = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let mut session_b = make_session_for_fixture(0x61, &fx);
    let mut http_b = QueueHttp::new(vec![(
        200,
        container_batch_response(&root, Some("meta-wrong-id".to_owned())),
    )]);
    let mut client_b = make_authed_client(&mut http_b, &clock);
    let mut ports_b = crate::online_sync_lanes::CliSyncPorts::new(
        store_b.db_mut(),
        &mut client_b,
        &PureRustBulkCrypto,
        &mut rng,
    );
    let err = session_b
        .sync_containers_and_metadata(&mut ports_b, std::slice::from_ref(&ctr_rec), NOW, None)
        .expect_err("mismatched metadataDocument.documentId must fail closed");
    assert!(
        matches!(err, CliError::Sync(SyncError::Crypto(_))),
        "expected SyncError::Crypto on metadataDocument documentId mismatch, got {err:?}"
    );
}

#[test]
fn sync_documents_batch_skips_purged_documents_and_respects_ignore_missing() {
    let fx = CryptoFixture::from_entropy(0x65).unwrap();
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x66, "Vault").unwrap();
    let mut rng = NativeRng;
    let dev_signer = fx.device_signer_id().unwrap();
    let author = ContainerMutationAuthor {
        organization_id: ORG_PERSONAL.to_owned(),
        signer_user_id: USER_ID.to_owned(),
        signer_device_id: dev_signer,
        signer_public_key: fx.dev_sign_pk.clone(),
        signer_secret_key: Zeroizing::new(fx.dev_sign_sk.clone()),
    };
    let doc_id = "doc-purged-1";

    // Build a minimal valid signed document link-set manifest + signed purge proof for `doc_id`.
    let link_body = json!({
        "eventType": "document.link",
        "containerId": CTR_ROOT,
        "containerManifestHash": root.manifest_hash,
        "blobRewraps": [],
    });
    let signed_link = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: doc_id,
            organization_id: ORG_PERSONAL,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: std::slice::from_ref(&root.manifest_hash),
            body: &link_body,
            event_id: "evt-link-purge-test",
            signed_at: NOW,
        },
        &author,
    )
    .unwrap();
    let derived =
        tearleads_engine::sync::mutations::derive_document_link_set_manifest_from_state(&json!({
            "version": 1,
            "documentId": doc_id,
            "organizationId": ORG_PERSONAL,
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": signed_link.event_hash,
            "linkedContainerIds": [CTR_ROOT],
        }))
        .unwrap();
    let purge_body = json!({
        "authorizingContainerManifestHashes": [root.manifest_hash],
        "eventType": "document.purge",
        "containerId": CTR_ROOT,
        "containerManifestHash": root.manifest_hash,
        "documentManifestHash": derived.manifest_hash,
    });
    let signed_purge = sign_access_event(
        &mut rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: doc_id,
            organization_id: ORG_PERSONAL,
            event_type: "document.purge",
            previous_manifest_hash: Some(&derived.manifest_hash),
            dependency_manifest_hashes: std::slice::from_ref(&root.manifest_hash),
            body: &purge_body,
            event_id: "evt-purge-test",
            signed_at: NOW,
        },
        &author,
    )
    .unwrap();
    let purge_proof = json!({
        "documentId": doc_id,
        "documentManifest": {
            "manifestHash": derived.manifest_hash,
            "manifest": derived.manifest,
            "state": derived.state,
            "event": { "event": signed_link.event, "body": link_body, "eventHash": signed_link.event_hash },
        },
        "authorizingContainerPath": [root.bundle.clone()],
        "purgeEvent": {
            "event": signed_purge.event,
            "body": purge_body,
            "eventHash": signed_purge.event_hash,
        },
    });
    let coded_404_batch = json!({
        "bundles": {},
        "omittedBundles": [],
        "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": doc_id,
            "failure": { "status": 404, "code": "document_not_found", "error": "Document not found" },
        }],
    });

    // Case A: coded 404 + valid purge proof with include_blobs=true skips without counting or hydrating.
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let mut session = make_session_for_fixture(0x65, &fx);
    let mut http = QueueHttp::new(vec![
        (200, container_batch_response(&root, None)),
        (200, coded_404_batch.clone()),
        (200, coded_404_batch.clone()),
        (200, purge_proof),
    ]);
    let clock = NativeClock;
    let tracer = Tracer::disabled();
    let targets = vec![(doc_id.to_owned(), doc_id.to_owned())];
    let download_run = crate::online_sync_doc_lanes::DocumentBatchRun {
        options: DocumentBatchSyncOptions {
            attachments: crate::online_sync_lanes::BatchAttachmentMode::DownloadBlobs,
            ignore_missing: false,
            pull_only: true,
        },
        now_iso: NOW,
        deadline: None,
        tracer: &tracer,
    };
    {
        let mut client = make_authed_client(&mut http, &clock);
        let _ = session
            .executor
            .verify_and_unwrap_container(
                store.db_mut(),
                &mut client,
                &PureRustBulkCrypto,
                &mut session.held_citations,
                tearleads_engine::sync::ContainerUnwrapRequest::new(CTR_ROOT, NOW),
            )
            .expect("verify root container before syncing documents");
        let mut ports = crate::online_sync_doc_lanes::CliStorePorts::new(
            &mut store,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        let (docs, blobs) = session
            .sync_documents_batch(&mut ports, &targets, &download_run)
            .expect("verified purge must be skipped cleanly even with include_blobs=true");
        assert_eq!((docs, blobs), (0, 0));
    }
    assert!(
        get_document_purge_checkpoint(store.db_mut(), doc_id)
            .unwrap()
            .is_some()
    );
    // Second run hits local purge checkpoint with ZERO HTTP calls.
    let mut empty_http = QueueHttp::new(Vec::new());
    {
        let mut client = make_authed_client(&mut empty_http, &clock);
        let mut ports = crate::online_sync_doc_lanes::CliStorePorts::new(
            &mut store,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        let (docs, blobs) = session
            .sync_documents_batch(&mut ports, &targets, &download_run)
            .unwrap();
        assert_eq!((docs, blobs), (0, 0));
    }
    assert_eq!(empty_http.seen.len(), 0);

    // Case B: missing purge proof skips when ignore_missing=true, fails when ignore_missing=false.
    let mut store_missing = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )
    .unwrap();
    let mut session_missing = make_session_for_fixture(0x65, &fx);
    let mut http_missing = QueueHttp::new(vec![
        (200, coded_404_batch.clone()),
        (404, json!({ "error": "no purge proof" })),
        (200, coded_404_batch),
        (404, json!({ "error": "no purge proof" })),
    ]);
    let mut client_missing = make_authed_client(&mut http_missing, &clock);
    let mut ports_missing = crate::online_sync_doc_lanes::CliStorePorts::new(
        &mut store_missing,
        &mut client_missing,
        &PureRustBulkCrypto,
        &mut rng,
    );
    let skipped = session_missing
        .sync_documents_batch(
            &mut ports_missing,
            &targets,
            &crate::online_sync_doc_lanes::DocumentBatchRun {
                options: DocumentBatchSyncOptions {
                    attachments: crate::online_sync_lanes::BatchAttachmentMode::None,
                    ignore_missing: true,
                    pull_only: true,
                },
                now_iso: NOW,
                deadline: None,
                tracer: &tracer,
            },
        )
        .expect("ignore_missing=true must skip MissingPurgeProof");
    assert_eq!(skipped, (0, 0));

    let failed = session_missing
        .sync_documents_batch(
            &mut ports_missing,
            &targets,
            &crate::online_sync_doc_lanes::DocumentBatchRun {
                options: DocumentBatchSyncOptions {
                    attachments: crate::online_sync_lanes::BatchAttachmentMode::None,
                    ignore_missing: false,
                    pull_only: true,
                },
                now_iso: NOW,
                deadline: None,
                tracer: &tracer,
            },
        )
        .expect_err("ignore_missing=false must surface MissingPurgeProof");
    assert!(
        matches!(failed, CliError::Sync(SyncError::MissingPurgeProof)),
        "expected MissingPurgeProof, got {failed:?}"
    );
}
