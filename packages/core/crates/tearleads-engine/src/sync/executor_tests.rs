//! Focused unit tests for [`super::executor::DefaultSyncLaneExecutor`] and
//! `authorizationTargets` parsing in [`super::document_sync_wire`].

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::VecDeque;

use serde_json::json;
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    DocumentPurgeCheckpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::containers::{TombstoneReason, get_container};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::test_support::{FixedClock, TestRng};

use super::containers_apply::apply_parent_lane_page;
use super::containers_types::{
    ContainerSummaryWire, ContainerTombstoneWire, ParentLaneCrawlOutcome,
};
use super::coordinator::SyncLaneExecutor;
use super::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use super::document_sync_types::WriterKeyIdentity;
use super::document_sync_wire::parse_document_sync_response;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_principals::unwrap_current_group_kem_key;
use super::hex_lower;
use super::http::SyncHttpClient;
use super::mutations::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef};
use super::mutations::wraps::CallerUnwrapKeys;
use super::projections_citations::HeldProjectionCitations;

struct UnusedHttp(VecDeque<HttpResponse>);
impl HttpPort for UnusedHttp {
    fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.0
            .pop_front()
            .ok_or_else(|| PortError::Io("unexpected HTTP request".to_owned()))
    }
}

fn make_author(seed_byte: u8) -> ContainerMutationAuthor {
    let (pk, sk) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    }
}

#[test]
fn register_trusted_signer_rejects_mismatched_fingerprint_and_accepts_chain() {
    let author = make_author(1);
    let mut exec = DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "note", 42);

    let (root_pk, _root_sk) = ml_dsa87_keygen(&[2; 32]).unwrap();
    let (dev_pk, _dev_sk) = ml_dsa87_keygen(&[3; 32]).unwrap();
    let (revoked_pk, _revoked_sk) = ml_dsa87_keygen(&[4; 32]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pk));
    let dev_fp = hex_lower(&sha256_bytes(&dev_pk));
    let revoked_fp = hex_lower(&sha256_bytes(&revoked_pk));

    let bad = exec.register_trusted_signer_key(
        WriterKeyIdentity::new("u2", "d2", &"0".repeat(64)),
        dev_pk.clone(),
    );
    assert!(bad.is_err());

    let device_uuid = "11111111-2222-3333-4444-555555555555";
    let revoked_uuid = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    let head_hash = "c".repeat(64);
    let chain = UserDeviceChain {
        user_id: "u2".to_owned(),
        root_signing_key_fingerprint: root_fp.clone(),
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version: 2.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: "b".repeat(64),
        head_state_hash: Some(head_hash.clone()),
        devices: vec![
            ChainDevice {
                device_id: device_uuid.to_owned(),
                signing_key_fingerprint: dev_fp.clone(),
                encapsulation_key_fingerprint: "d".repeat(64),
                added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                active: true,
                signing_public_key: HeldSigningKey::Bytes(dev_pk),
            },
            ChainDevice {
                device_id: revoked_uuid.to_owned(),
                signing_key_fingerprint: revoked_fp.clone(),
                encapsulation_key_fingerprint: "e".repeat(64),
                added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                active: false,
                signing_public_key: HeldSigningKey::Bytes(revoked_pk),
            },
        ],
        key_epoch_fingerprints: vec!["b".repeat(64)],
    };
    exec.register_trusted_user_chain(&root_pk, chain).unwrap();
    for root_name in [format!("signing-key:{root_fp}"), "root".to_owned()] {
        assert!(
            exec.signer_public_keys()
                .contains_key(&WriterKeyIdentity::new("u2", &root_name, &root_fp))
        );
    }
    let canonical_dev = device_signer_name(device_uuid, &head_hash).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", &canonical_dev, &dev_fp))
    );
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", device_uuid, &dev_fp))
    );
    let canonical_revoked = device_signer_name(revoked_uuid, &head_hash).unwrap();
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new(
                "u2",
                &canonical_revoked,
                &revoked_fp
            )),
        "removed/inactive device must never be registered under current head signer name"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u2", revoked_uuid, &revoked_fp)),
        "removed/inactive device must never be registered as an active trusted signer"
    );
}

#[test]
fn executor_refuses_sync_and_attachments_for_terminally_purged_document() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let _ = record_document_purge_checkpoint(
        &mut storage,
        &DocumentPurgeCheckpoint {
            document_id: "doc-purged".to_owned(),
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "1".repeat(64),
            purge_event_hash: "2".repeat(64),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();

    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(5), CallerUnwrapKeys::default(), "note", 77);
    let mut http = UnusedHttp(VecDeque::new());
    let clock = FixedClock(1_000);
    let mut client = SyncHttpClient::new("https://api.example.test", &mut http, &clock).unwrap();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(9);
    let mut blobs = MemoryBlobStore::new();
    let mut held = HeldProjectionCitations::default();

    let doc_err = <DefaultSyncLaneExecutor as SyncLaneExecutor<
        NativeSqliteConnection,
        UnusedHttp,
        MemoryBlobStore,
        PureRustBulkCrypto,
        FixedClock,
        TestRng,
    >>::sync_document(
        &mut exec,
        &mut storage,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        "note",
        "local-1",
        "doc-purged",
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(doc_err.to_string().contains("terminally purged"));

    let att_err = exec
        .sync_attachments(
            &mut storage,
            &mut client,
            &mut blobs,
            &crypto,
            &mut rng,
            &mut held,
            "local-1",
            "doc-purged",
            "2026-04-07T00:00:00.000Z",
        )
        .unwrap_err();
    assert!(att_err.to_string().contains("terminally purged"));
    assert_eq!(exec.stats().document_syncs_run, 0);
    assert_eq!(exec.stats().attachment_syncs_run, 0);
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
    let parsed = parse_document_sync_response(&resp, "doc-1", 1).unwrap();
    assert_eq!(parsed.updates.len(), 1);
    let targets = parsed.updates[0].authorization_targets.as_ref().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["containerId"], "ctr-1");

    let mut bad = resp;
    bad["updates"][0]["authorizationTargets"] = json!("invalid");
    assert!(parse_document_sync_response(&bad, "doc-1", 1).is_err());
}

fn make_summary(id: &str, parent_id: Option<&str>, access: &str) -> ContainerSummaryWire {
    ContainerSummaryWire {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent_id.map(str::to_owned),
        effective_access_level: access.to_owned(),
        metadata_document_id: format!("meta-{id}"),
        system_slot: None,
        restoration_id: None,
        created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

#[test]
fn root_lane_accepts_shared_subfolder_while_child_lane_rejects_mismatched_parent() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let shared_child = make_summary("shared-sub", Some("inaccessible-alice-root"), "write");
    let mut root_out = ParentLaneCrawlOutcome::default();
    assert!(
        apply_parent_lane_page(
            &mut storage,
            &ContainerSyncLane::Parent(None),
            None,
            std::slice::from_ref(&shared_child),
            &[],
            None,
            "rev-1",
            "2026-04-07T00:00:00.000Z",
            &mut root_out,
        )
        .unwrap()
    );
    let stored = get_container(&mut storage, "shared-sub").unwrap().unwrap();
    assert_eq!(stored.parent_id.as_deref(), Some("inaccessible-alice-root"));
    assert!(stored.root_lane_member);

    let err = apply_parent_lane_page(
        &mut storage,
        &ContainerSyncLane::Parent(Some("other-parent".to_owned())),
        Some("other-parent"),
        &[shared_child],
        &[],
        None,
        "rev-2",
        "2026-04-07T00:00:00.000Z",
        &mut ParentLaneCrawlOutcome::default(),
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("disagrees with requested parent lane")
    );
}

#[test]
fn root_lane_refuses_items_and_tombstones_citing_locally_held_parent() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let items = [
        make_summary("local-root", None, "admin"),
        make_summary("shared-sub", Some("inaccessible-alice-root"), "write"),
    ];
    assert!(
        apply_parent_lane_page(
            &mut storage,
            &ContainerSyncLane::Parent(None),
            None,
            &items,
            &[],
            None,
            "rev-1",
            "2026-04-07T00:00:00.000Z",
            &mut ParentLaneCrawlOutcome::default(),
        )
        .unwrap()
    );
    let shared_tomb = ContainerTombstoneWire {
        container_id: "shared-sub".to_owned(),
        parent_id: Some("inaccessible-alice-root".to_owned()),
        reason: TombstoneReason::AccessRevoked,
        updated_at: "2026-04-07T00:01:00.000Z".to_owned(),
    };
    assert!(
        apply_parent_lane_page(
            &mut storage,
            &ContainerSyncLane::Parent(None),
            None,
            &[],
            &[shared_tomb],
            None,
            "rev-2",
            "2026-04-07T00:01:00.000Z",
            &mut ParentLaneCrawlOutcome::default(),
        )
        .unwrap()
    );
    assert!(get_container(&mut storage, "shared-sub").unwrap().is_none());

    let smuggled_item = make_summary("child-of-local-root", Some("local-root"), "admin");
    let item_err = apply_parent_lane_page(
        &mut storage,
        &ContainerSyncLane::Parent(None),
        None,
        &[smuggled_item],
        &[],
        None,
        "rev-3",
        "2026-04-07T00:02:00.000Z",
        &mut ParentLaneCrawlOutcome::default(),
    )
    .unwrap_err();
    assert!(
        item_err
            .to_string()
            .contains("cites accessible parentId local-root")
    );

    let smuggled_tomb = ContainerTombstoneWire {
        container_id: "child-of-local-root".to_owned(),
        parent_id: Some("local-root".to_owned()),
        reason: TombstoneReason::Deleted,
        updated_at: "2026-04-07T00:03:00.000Z".to_owned(),
    };
    let tomb_err = apply_parent_lane_page(
        &mut storage,
        &ContainerSyncLane::Parent(None),
        None,
        &[],
        &[smuggled_tomb],
        None,
        "rev-4",
        "2026-04-07T00:03:00.000Z",
        &mut ParentLaneCrawlOutcome::default(),
    )
    .unwrap_err();
    assert!(
        tomb_err
            .to_string()
            .contains("cites accessible parentId local-root")
    );
}

#[test]
fn unwrap_current_group_kem_key_handles_wrapped_envelope_object_and_rejects_mismatch() {
    let (user_pub, user_sec) = ml_kem1024_keygen(&[11; 64]).unwrap();
    let (group_pub, group_sec) = ml_kem1024_keygen(&[22; 64]).unwrap();
    let (other_pub, _other_sec) = ml_kem1024_keygen(&[33; 64]).unwrap();
    let user_fp = hex_lower(&sha256_bytes(&user_pub));
    let group_fp = hex_lower(&sha256_bytes(&group_pub));

    let wrapped = wrap_dek(
        &group_sec,
        &[DekRecipient {
            public_key: &user_pub,
            encapsulation_seed: &[44; 32],
        }],
    )
    .unwrap();
    let env = &wrapped[0];
    let state_hash = "e".repeat(64);
    let bundle = json!({
        "currentMemberEnvelopes": {
            "principalType": "group",
            "principalId": "grp-1",
            "stateHash": state_hash,
            "epoch": 1,
            "envelopes": [{
                "userId": "alice",
                "userDeviceStateHash": "f".repeat(64),
                "userKeyEpoch": 1,
                "memberKeyFingerprint": user_fp,
                "kemCipherText": encode_canonical_base64(&env.kem_ciphertext),
                "wrappedKey": encode_canonical_base64(&env.wrapped_key),
            }],
        }
    });
    let policy = GroupPrincipalPolicyRef {
        principal_id: "grp-1".to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: state_hash.clone(),
        key_fingerprint: group_fp,
        encapsulation_public_key_b64: encode_canonical_base64(&group_pub),
        member_user_ids: vec!["alice".to_owned()],
        historical_heads: Vec::new(),
    };

    let mut caller = CallerUnwrapKeys::default();
    let _ = caller
        .user_secret_keys_by_fingerprint
        .insert(user_fp, Zeroizing::new(user_sec));
    unwrap_current_group_kem_key(&bundle, &policy, "alice", &mut caller).unwrap();
    let epoch_id = derive_principal_recipient_key_epoch_id("group", "grp-1", 1, &state_hash);
    assert_eq!(
        caller
            .group_secret_keys_by_epoch_id
            .get(&epoch_id)
            .map(|k| k.as_slice()),
        Some(group_sec.as_slice())
    );

    let mut wrong_policy = policy;
    wrong_policy.encapsulation_public_key_b64 = encode_canonical_base64(&other_pub);
    let _ = caller.group_secret_keys_by_epoch_id.remove(&epoch_id);
    let err =
        unwrap_current_group_kem_key(&bundle, &wrong_policy, "alice", &mut caller).unwrap_err();
    assert!(
        err.to_string()
            .contains("does not match signed encapsulationPublicKey")
    );
}
