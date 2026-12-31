//! Unit tests for batched-projection sibling isolation and committed-projection
//! retry gating in [`crate::online_sync_doc_lanes`].

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    get_document_purge_checkpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::fetch_and_pin_user_identity;
use tearleads_engine::sync::{DocumentSyncPassOutcome, DocumentSyncPrefetchOptions};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_keys_tests::{D1_ID, PEER_UID, build_three_step_chain};
use crate::online_sync_lanes_tests::{
    QueueHttp, container_batch_response, make_authed_client, make_session_for_fixture,
    test_container_record,
};
use crate::online_sync_mock_crypto::{
    BuiltContainer, CTR_ROOT, CryptoFixture, NOW, ORG_PERSONAL, build_container,
};
use crate::online_sync_mock_policy::self_founded_org_policy_response;
use crate::online_sync_refusals::is_item_verification_refusal;

fn setup_root_session(
    fill: u8,
) -> Result<(BuiltContainer, NativeAccountStore, CliSyncSession), CliError> {
    let fx = CryptoFixture::from_entropy(fill)?;
    let root = build_container(
        &fx,
        CTR_ROOT,
        ORG_PERSONAL,
        None,
        fill.wrapping_add(1),
        "Vault",
    )?;
    let store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )?;
    let session = make_session_for_fixture(fill, &fx);
    Ok((root, store, session))
}

fn empty_sync_pull_response(document_id: &str) -> Value {
    json!({
        "documentId": document_id,
        "commitLsn": "0/1",
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": [],
        "contentKeyBundles": [],
        "pullPage": { "hasMore": false, "nextCursor": null, "throughUpdateCount": 0, "throughUpdateId": null },
        "updates": [],
    })
}

#[test]
fn poisoned_sibling_batch_retries_primary_in_isolation() -> Result<(), CliError> {
    let (root, mut store, mut session) = setup_root_session(0x69)?;
    let valid_ctr_meta = container_batch_response(&root, Some(root.meta_doc_id.clone()));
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
        (200, empty_sync_pull_response(&root.meta_doc_id)),
        (200, json!({ "bundles": "poisoned-sibling-still-broken" })),
        (200, json!({ "bundles": "poisoned-sibling-still-broken" })),
    ]);
    let clock = NativeClock;
    let mut rng = NativeRng;
    let mut client = make_authed_client(&mut http, &clock);
    let mut ports = crate::online_sync_lanes::CliSyncPorts::new(
        store.db_mut(),
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
    );
    let out = session.sync_containers_and_metadata_with_refusals(
        &mut ports,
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

#[test]
fn drain_pull_refusal_does_not_retry_committed_projection() -> Result<(), CliError> {
    let (root, mut store, mut session) = setup_root_session(0x73)?;
    upsert_container(
        store.db_mut(),
        &test_container_record(CTR_ROOT, &root.meta_doc_id),
    )?;
    let mut valid_ctr_meta = container_batch_response(&root, Some(root.meta_doc_id.clone()));
    if let Some(results) = valid_ctr_meta
        .get_mut("results")
        .and_then(Value::as_array_mut)
    {
        results.push(json!({
            "containerId": "ctr-extra",
            "failure": { "status": 404, "error": "not found" },
        }));
    }
    // 1. Batched container-metadata projection query succeeds and commits primary projection.
    // 2. Document sync pull returns a mismatched documentId (Protocol refusal in DrainPull).
    // No 3rd response is queued: retrying projection/pull would fail with unexpected HTTP.
    let mut http = QueueHttp::new(vec![
        (200, valid_ctr_meta),
        (200, empty_sync_pull_response("wrong-doc-id")),
    ]);
    let clock = NativeClock;
    let mut rng = NativeRng;
    let err = {
        let mut client = make_authed_client(&mut http, &clock);
        let mut ports = crate::online_sync_lanes::CliSyncPorts::new(
            store.db_mut(),
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        session
            .sync_doc_with_optional_isolation(
                &mut ports,
                tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                    "container-metadata",
                    CTR_ROOT,
                    &root.meta_doc_id,
                    NOW,
                ),
                DocumentSyncPrefetchOptions {
                    extra_prefetch_doc_ids: Vec::new(),
                    extra_prefetch_meta_containers: vec![(
                        "ctr-extra".to_owned(),
                        "meta-extra".to_owned(),
                    )],
                    pull_only: true,
                },
                true,
            )
            .err()
            .ok_or_else(|| CliError::Runtime("expected DrainPull protocol refusal".to_owned()))?
    };
    assert!(
        is_item_verification_refusal(&err),
        "unexpected error: {err}"
    );
    assert_eq!(
        http.seen.len(),
        2,
        "must not retry after committed projection: {:?}",
        http.seen
    );
    assert!(
        http.seen[0]
            .1
            .ends_with("/containers/writer-projections/query")
    );
    assert!(
        http.seen[1]
            .1
            .ends_with(&format!("/documents/{}/sync", root.meta_doc_id))
    );
    Ok(())
}

#[test]
fn sibling_warmup_failure_after_peer_commit_retries_primary_alone() -> Result<(), CliError> {
    let fx = CryptoFixture::from_entropy(0x79)?;
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x7A, "Vault")?;
    let sib_peer = build_container(&fx, "ctr-sib-peer", ORG_PERSONAL, None, 0x7B, "Peer")?;
    let sib_bad = build_container(&fx, "ctr-sib-bad", ORG_PERSONAL, None, 0x7C, "Bad")?;
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )?;
    let mut session = make_session_for_fixture(0x79, &fx);
    let peer = build_three_step_chain(0x81);
    let clock = NativeClock;
    {
        let mut pin_http = QueueHttp::new(vec![(200, peer.identity_resp.clone())]);
        let mut pin_client = make_authed_client(&mut pin_http, &clock);
        let _ = fetch_and_pin_user_identity(
            store.db_mut(),
            &mut pin_client,
            PEER_UID,
            IdentityPinProvenance::Observed,
            NOW,
        )?;
    }
    upsert_container(
        store.db_mut(),
        &test_container_record(CTR_ROOT, &root.meta_doc_id),
    )?;
    let primary_only = container_batch_response(&root, Some(root.meta_doc_id.clone()));
    let mut batched = primary_only.clone();
    // Merge two sibling containers into the batch: `sib_peer` cites the pinned
    // peer's device signer (committing its device chain and bumping
    // `trust_commit_epoch`), while `sib_bad` cites an unpinned bad peer whose
    // identity payload fails verification before projection commit.
    let mut peer_resp = container_batch_response(&sib_peer, Some(sib_peer.meta_doc_id.clone()));
    peer_resp["bundles"][&sib_peer.manifest_hash]["event"]["event"]["signerUserId"] =
        json!(PEER_UID);
    peer_resp["bundles"][&sib_peer.manifest_hash]["event"]["event"]["signerDeviceId"] =
        json!(peer.signer(D1_ID, 0));
    let mut bad_resp = container_batch_response(&sib_bad, Some(sib_bad.meta_doc_id.clone()));
    bad_resp["bundles"][&sib_bad.manifest_hash]["event"]["event"]["signerUserId"] =
        json!("user-zzz-bad");
    for extra in [peer_resp, bad_resp] {
        if let (Some(dst), Some(src)) = (
            batched.get_mut("bundles").and_then(Value::as_object_mut),
            extra.get("bundles").and_then(Value::as_object),
        ) {
            for (k, v) in src {
                let _ = dst.insert(k.clone(), v.clone());
            }
        }
        if let Some(results) = batched.get_mut("results").and_then(Value::as_array_mut) {
            results.push(extra["results"][0].clone());
        }
    }

    let mut http = QueueHttp::new(vec![
        // 1. Batched projection query returns primary + sib_peer + sib_bad.
        (200, batched),
        // 2. Peer-chain warmup for PEER_UID commits and bumps `trust_commit_epoch`.
        (200, peer.device_states_resp),
        // 3. Identity warmup for sibling's `user-zzz-bad` fails verification.
        (200, json!({ "userId": "user-zzz-bad" })),
        // 4-5. Isolated retry for primary `CTR_ROOT` alone succeeds cleanly.
        (200, primary_only),
        (200, empty_sync_pull_response(&root.meta_doc_id)),
    ]);
    let mut rng = NativeRng;
    let epoch_before = session.executor.trust_commit_epoch();
    let res = {
        let mut client = make_authed_client(&mut http, &clock);
        let mut ports = crate::online_sync_lanes::CliSyncPorts::new(
            store.db_mut(),
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        session.sync_doc_with_optional_isolation(
            &mut ports,
            tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                "container-metadata",
                CTR_ROOT,
                &root.meta_doc_id,
                NOW,
            ),
            DocumentSyncPrefetchOptions {
                extra_prefetch_doc_ids: Vec::new(),
                extra_prefetch_meta_containers: vec![
                    (sib_peer.id.clone(), sib_peer.meta_doc_id.clone()),
                    (sib_bad.id.clone(), sib_bad.meta_doc_id.clone()),
                ],
                pull_only: true,
            },
            true,
        )
    };
    let outcome = res.map_err(|e| CliError::Runtime(format!("{e}; seen={:?}", http.seen)))?;
    assert_eq!(outcome, DocumentSyncPassOutcome::Synced);
    assert!(
        session.executor.trust_commit_epoch() > epoch_before,
        "peer-chain warmup must have bumped trust_commit_epoch before sibling failure"
    );
    Ok(())
}

#[test]
fn container_metadata_sync_handles_unsettled_and_reversed_deletion_checks() -> Result<(), CliError>
{
    let fill = 0x79;
    let fx = CryptoFixture::from_entropy(fill)?;
    let root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, fill + 1, "Vault")?;
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx.root_sign_fp,
        1_775_044_800_000,
    )?;
    let mut session = make_session_for_fixture(fill, &fx);
    let policy_resp =
        self_founded_org_policy_response(&mut store, fill, &fx, "https://api.example.test")?;
    let ctr = test_container_record(CTR_ROOT, &root.meta_doc_id);
    upsert_container(store.db_mut(), &ctr)?;
    for (org_id, hash) in [
        (ORG_PERSONAL, root.meta_doc.manifest_hash.clone()),
        ("org-foreign", "f".repeat(64)),
    ] {
        let _ = advance_access_manifest_checkpoint(
            store.db_mut(),
            &AccessManifestCheckpoint {
                object_kind: "document".to_owned(),
                organization_id: org_id.to_owned(),
                object_id: root.meta_doc_id.clone(),
                epoch: 1,
                manifest_hash: hash,
                updated_at: NOW.to_owned(),
            },
        )?;
    }
    let _ = record_document_purge_checkpoint(
        store.db_mut(),
        &DocumentPurgeCheckpoint {
            document_id: root.meta_doc_id.clone(),
            organization_id: "org-foreign".to_owned(),
            document_manifest_hash: "f".repeat(64),
            purge_event_hash: "e".repeat(64),
            updated_at: NOW.to_owned(),
        },
    )?;

    let valid_ctr_meta = container_batch_response(&root, Some(root.meta_doc_id.clone()));
    let clock = NativeClock;
    let mut rng = NativeRng;
    // 1. Unsettled deletion check (404 policy) must keep metadata_ready false.
    let mut http_unsettled = QueueHttp::new(vec![
        (404, json!({ "error": "no policy" })),
        (200, valid_ctr_meta.clone()),
    ]);
    let unsettled_out = {
        let mut client = make_authed_client(&mut http_unsettled, &clock);
        let mut ports = crate::online_sync_lanes::CliSyncPorts::new(
            store.db_mut(),
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        session.sync_containers_and_metadata_with_refusals(
            &mut ports,
            std::slice::from_ref(&ctr),
            NOW,
            None,
            false,
        )?
    };
    assert!(
        !unsettled_out.metadata_ready.contains(CTR_ROOT),
        "unsettled deletion check must not report metadata_ready"
    );

    // 2. Reversed deletion check must loop to pull metadata and mark metadata_ready true.
    let mut http_reversed = QueueHttp::new(vec![
        (200, policy_resp),
        (200, valid_ctr_meta),
        (200, empty_sync_pull_response(&root.meta_doc_id)),
    ]);
    let reversed_out = {
        let mut client = make_authed_client(&mut http_reversed, &clock);
        let mut ports = crate::online_sync_lanes::CliSyncPorts::new(
            store.db_mut(),
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
        );
        session.sync_containers_and_metadata_with_refusals(
            &mut ports,
            std::slice::from_ref(&ctr),
            NOW,
            None,
            false,
        )?
    };
    assert!(
        reversed_out.metadata_ready.contains(CTR_ROOT),
        "reversed deletion check must pull metadata and mark metadata_ready"
    );
    assert_eq!(
        get_document_purge_checkpoint(store.db_mut(), &root.meta_doc_id)?,
        None
    );
    Ok(())
}
