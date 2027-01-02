//! Offline unit tests for peer-refusal CAS rebase (`documents.peer_salt`),
//! device-chain revocation eviction, and historical `authorizationTargets`
//! verification in [`crate::sync::runner::executor_authz`].

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::documents::{DocumentRecord, get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_core::canonical::device_signer_name;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::{read_document_text, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_version_vector, export_updates_since, import_updates,
};

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::documents::peer_rebase::PeerRefusalKind;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::runner::executor_doc_pull::{
    PeerRecoveryCommit, commit_peer_recovery_cas, resolve_document_peer_id,
};
use crate::sync::runner::fixtures::{
    HistoricalDocument, chain_device, history_row, migrated_storage, note_executor, note_record,
    recover_refused_push, signing_key, typed_note, user_chain,
};
use crate::test_support::read_from_the_start;

#[test]
fn a_removed_device_keeps_only_its_earlier_signer_name() {
    let mut exec = note_executor(1, 42);
    let (root_pk, root_fp) = signing_key(2);
    let (dev_pk, dev_fp) = signing_key(3);
    let dev_uuid = "11111111-2222-3333-4444-555555555555";
    let h1 = "1".repeat(64);
    let h2 = "2".repeat(64);

    let active = vec![chain_device(dev_uuid, &dev_pk, "c", true)];
    let chain_v1 = user_chain("u-peer", &root_fp, 1.0, &h1, active);
    exec.register_synced_user_chain(&root_pk, &read_from_the_start(chain_v1, &[]))
        .unwrap();
    let name_v1 = device_signer_name(dev_uuid, &h1).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v1, &dev_fp))
    );

    let revoked = vec![chain_device(dev_uuid, &dev_pk, "c", false)];
    let chain_v2_revoked = UserDeviceChain {
        head_key_epoch: 2.0,
        head_user_encryption_key_fingerprint: "d".repeat(64),
        key_epoch_fingerprints: vec!["b".repeat(64), "d".repeat(64)],
        ..user_chain("u-peer", &root_fp, 2.0, &h2, revoked)
    };
    let chain_v2_revoked = read_from_the_start(chain_v2_revoked, &[h1]);
    exec.register_synced_user_chain(&root_pk, &chain_v2_revoked)
        .unwrap();
    let name_v2 = device_signer_name(dev_uuid, &h2).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v1, &dev_fp)),
        "historical v1 signer name must stay verifiable after later revocation"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v2, &dev_fp)),
        "revoked device must be refused under the post-removal v2 head"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", dev_uuid, &dev_fp)),
        "revoked device bare id must be evicted once inactive"
    );
}

/// Moves `loc-1` to a new peer, if its checkpoint is still at `expected_rev`.
fn commit_salt(
    storage: &mut NativeSqliteConnection,
    doc: &mut DocumentRecord,
    expected_rev: &str,
    now_iso: &str,
) -> bool {
    commit_peer_recovery_cas(
        storage,
        doc,
        &PeerRecoveryCommit {
            app_kind: "note",
            local_id: "loc-1",
            expected_prev_rev: Some(expected_rev),
            new_rev: "rev-next",
            snap: b"snap",
            end_vv: "vv1",
            recovery_outbox: None,
            outbox_uid: "out-1",
            update_bytes: b"upd",
            committed_version: "cv1",
            new_salt: Some("salt-1"),
            consumed_row_ids: &[],
            now_iso,
            replacement_attribution: None,
        },
    )
    .unwrap()
}

#[test]
fn peer_rebase_cas_persists_peer_salt_and_aborts_cleanly_on_cas_conflict() {
    let mut storage = migrated_storage();
    let mut doc = note_record("loc-1", "doc-1", None);
    let _ = upsert_document(&mut storage, &doc).unwrap();
    assert!(
        save_history_checkpoint_cas(
            &mut storage,
            &DocumentHistoryCheckpoint {
                app_kind: "note".to_owned(),
                local_id: "loc-1".to_owned(),
                snapshot: "AQ==".to_owned(),
                end_version_vector: String::new(),
                revision: "rev-current".to_owned(),
                updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    assert_eq!(
        resolve_document_peer_id(&mut storage, "note", "loc-1", 42, "user-1").unwrap(),
        42
    );

    let conflicted = commit_salt(
        &mut storage,
        &mut doc,
        "rev-stale",
        "2026-04-07T00:00:01.000Z",
    );
    assert!(!conflicted, "stale CAS revision must return Ok(false)");
    assert!(
        get_document(&mut storage, "note", "loc-1")
            .unwrap()
            .unwrap()
            .peer_salt
            .is_none()
    );
    assert_eq!(
        resolve_document_peer_id(&mut storage, "note", "loc-1", 42, "user-1").unwrap(),
        42
    );

    let committed = commit_salt(
        &mut storage,
        &mut doc,
        "rev-current",
        "2026-04-07T00:00:02.000Z",
    );
    assert!(committed);
    let stored = get_document(&mut storage, "note", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(stored.peer_salt.as_deref(), Some("salt-1"));
    let exec_after_restart = note_executor(1, 42);
    let rotated_peer = exec_after_restart
        .peer_id_for_document(&mut storage, "note", "loc-1")
        .unwrap();
    assert_ne!(rotated_peer, 42);
}

#[test]
fn peer_relay_recovery_preserves_queued_local_edits_on_reconstruction() {
    let mut storage = migrated_storage();

    let remote_doc = typed_note(10, "Base committed");
    let remote_bytes = export_updates_since(&remote_doc, None).unwrap();
    let committed_vv = encode_version_vector(&remote_doc);

    let local_doc = create_document_with_peer_id(42).unwrap();
    import_updates(&local_doc, &[&remote_bytes]).unwrap();
    let before_local_vv = encode_version_vector(&local_doc);
    set_document_text(&local_doc, "Base committed + unsent local edit").unwrap();
    let local_delta = export_updates_since(&local_doc, Some(&before_local_vv)).unwrap();

    let _ = upsert_document(
        &mut storage,
        &note_record("loc-relay", "doc-relay", Some(&committed_vv)),
    )
    .unwrap();
    append_history_updates(
        &mut storage,
        &[
            history_row(
                "remote:base",
                "loc-relay",
                &remote_bytes,
                "2026-04-07T00:00:00.000Z",
                HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Remote,
                    rekey_count: 0,
                },
            ),
            history_row(
                "local:unsent-1",
                "loc-relay",
                &local_delta,
                "2026-04-07T00:00:01.000Z",
                HistoryUpdateState::QueuedLocal {
                    update_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    rekey_count: 0,
                    partial: None,
                },
            ),
        ],
    )
    .unwrap();

    let recovered = recover_refused_push(
        &mut storage,
        77,
        "loc-relay",
        PeerRefusalKind::DependencyUncommitted,
        &["10"],
        "2026-04-07T00:00:02.000Z",
    );
    assert!(
        recovered,
        "regressed dependency frontier must trigger Relay"
    );

    let queued = list_queued_history_updates(&mut storage, "note", "loc-relay").unwrap();
    assert_eq!(queued.len(), 1);
    assert!(matches!(queued[0].state, HistoryUpdateState::Outbox { .. }));
    assert!(!queued[0].id.starts_with("recovery:"));
    let recon = reconstruct_document_from_storage(&mut storage, "note", "loc-relay", 42).unwrap();
    assert_eq!(
        read_document_text(&recon.doc),
        "Base committed + unsent local edit"
    );
    assert!(
        get_document(&mut storage, "note", "loc-relay")
            .unwrap()
            .unwrap()
            .peer_salt
            .is_none()
    );
}

#[test]
fn historical_authorization_builder_verifies_and_rejects_tampered_target_hash() {
    let document = HistoricalDocument::new();
    let targets = || Some(vec![document.target.clone()]);
    let allowed = document.authorize(&document.target_hash, targets(), &[]);
    document.assert_allows_history(&allowed.unwrap());

    let tampered = document
        .authorize(&"f".repeat(64), targets(), &[])
        .unwrap_err();
    assert!(
        tampered
            .to_string()
            .contains("authorizationTargets hash disagrees with writeHeader targetHash"),
        "unexpected error: {tampered}"
    );
}

#[test]
fn parse_document_sync_response_handles_authorization_targets_field() {
    let base_update = json!({
        "id": "u-1",
        "documentId": "doc-1",
        "accessEpoch": 1,
        "authorFingerprint": "a".repeat(64),
        "createdAt": "2026-04-07T00:00:00.000Z",
        "dependencyVersionVector": "",
        "partialStartVersionVector": "",
        "partialEndVersionVector": "",
        "plaintextHash": "b".repeat(64),
        "encryptedData": "{}",
        "writeHeader": { "version": 1 },
        "authorizationTargets": [{
            "containerId": "ctr-1",
            "containerManifestHash": "c".repeat(64),
            "containerKeyEpochId": "ep-1",
            "containerKeyEpoch": 1
        }]
    });
    let resp = json!({
        "documentId": "doc-1",
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": null,
            "throughUpdateCount": 1,
            "throughUpdateId": "u-1"
        },
        "updates": [base_update]
    });
    let parsed =
        crate::sync::documents::document_sync_wire::parse_document_sync_response(&resp, "doc-1", 1)
            .unwrap();
    assert_eq!(parsed.updates.len(), 1);
    let targets = parsed.updates[0].authorization_targets.as_ref().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["containerId"], "ctr-1");

    let mut bad = resp;
    bad["updates"][0]["authorizationTargets"] = json!("invalid");
    assert!(
        crate::sync::documents::document_sync_wire::parse_document_sync_response(&bad, "doc-1", 1)
            .is_err()
    );
}
