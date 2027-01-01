//! What the tests of the sync runner start from: an author, a database, a chain of
//! devices, a stored note, and a document that was written under an older manifest.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_client::repos::documents::DocumentRecord;
use tearleads_client::repos::history::{DocumentHistoryUpdate, HistoryUpdateState};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{
    AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_base64};
use crate::sync::documents::document_pull::document_authorization_key;
use crate::sync::documents::document_sync_types::{DocumentPeerFrontier, DocumentSyncUpdateWire};
use crate::sync::documents::document_sync_wire::DocumentWriteAuthorizationEvidence;
use crate::sync::documents::peer_rebase::PeerRefusalKind;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;
use crate::sync::runner::executor_doc_pull::{
    PeerRefusalRecoveryInput, apply_peer_refusal_recovery,
};
use crate::sync::runner::parse::HistoricalContentKeyBundlesRef;
use crate::sync::trust::device_chain::SyncedUserDeviceChain;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TestRng, synced_document};

/// When everything here was made.
pub(in crate::sync) const MADE_AT: &str = "2026-04-07T00:00:00.000Z";

pub(in crate::sync) fn make_author(seed: u8) -> ContainerMutationAuthor {
    let (public_key, secret_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: public_key,
        signer_secret_key: Zeroizing::new(secret_key),
    }
}

/// The executor of `make_author(seed)`, for notes, editing as `peer_id`.
pub(in crate::sync) fn note_executor(seed: u8, peer_id: u64) -> DefaultSyncLaneExecutor {
    DefaultSyncLaneExecutor::new(
        make_author(seed),
        CallerUnwrapKeys::default(),
        "note",
        peer_id,
    )
}

pub(in crate::sync) fn migrated_storage() -> NativeSqliteConnection {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    storage
}

/// A public signing key and its fingerprint.
pub(in crate::sync) fn signing_key(seed: u8) -> (Vec<u8>, String) {
    let (public_key, _) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&public_key));
    (public_key, fingerprint)
}

/// A device of a chain. `encapsulation` fills the fingerprint of its encryption key.
pub(in crate::sync) fn chain_device(
    device_id: &str,
    public_key: &[u8],
    encapsulation: &str,
    active: bool,
) -> ChainDevice {
    ChainDevice {
        device_id: device_id.to_owned(),
        signing_key_fingerprint: hex_lower(&sha256_bytes(public_key)),
        encapsulation_key_fingerprint: encapsulation.repeat(64),
        added_at: MADE_AT.to_owned(),
        active,
        signing_public_key: HeldSigningKey::Bytes(public_key.to_vec()),
    }
}

/// The entry that enrolled a [`chain_device`].
pub(in crate::sync) fn added_device(
    device_id: &str,
    public_key: &[u8],
    encapsulation: &str,
    added_version: f64,
) -> AddedDevice {
    AddedDevice {
        device_id: device_id.to_owned(),
        signing_public_key: encode_canonical_base64(public_key),
        signing_key_fingerprint: hex_lower(&sha256_bytes(public_key)),
        encapsulation_public_key: String::new(),
        encapsulation_key_fingerprint: encapsulation.repeat(64),
        added_at: MADE_AT.to_owned(),
        added_version,
        removed_version: None,
    }
}

/// A chain in its first key epoch.
pub(in crate::sync) fn user_chain(
    user_id: &str,
    root_fingerprint: &str,
    head_version: f64,
    head_hash: &str,
    devices: Vec<ChainDevice>,
) -> UserDeviceChain {
    UserDeviceChain {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: root_fingerprint.to_owned(),
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: "b".repeat(64),
        head_state_hash: Some(head_hash.to_owned()),
        devices,
        key_epoch_fingerprints: vec!["b".repeat(64)],
    }
}

/// Alice's chain as a sync leaves it, with what the sync added.
pub(in crate::sync) fn synced_chain(
    root_fingerprint: &str,
    head_version: i64,
    head_hash: &str,
    devices: Vec<ChainDevice>,
    advance: ChainAdvance,
) -> SyncedUserDeviceChain {
    #[allow(clippy::cast_precision_loss)]
    let version = head_version as f64;
    SyncedUserDeviceChain {
        chain: user_chain("alice", root_fingerprint, version, head_hash, devices),
        advance,
        checkpoint: UserDeviceChainCheckpoint {
            identity_trust_domain: "http://127.0.0.1".to_owned(),
            user_id: "alice".to_owned(),
            root_signing_key_fingerprint: root_fingerprint.to_owned(),
            root_recovery_key_fingerprint: "a".repeat(64),
            version: head_version,
            state_hash: head_hash.to_owned(),
            updated_at: MADE_AT.to_owned(),
        },
    }
}

/// A note in which `peer_id` typed `text`.
pub(in crate::sync) fn typed_note(peer_id: u64, text: &str) -> LoroDoc {
    let doc = create_document_with_peer_id(peer_id).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    doc
}

/// The stored row of a note. The server has `committed_version` of it.
pub(in crate::sync) fn note_record(
    local_id: &str,
    document_id: &str,
    committed_version: Option<&str>,
) -> DocumentRecord {
    DocumentRecord {
        access_state_hash: Some("a".repeat(64)),
        pending_base_version: committed_version.map(str::to_owned),
        committed_version: committed_version.map(str::to_owned),
        updated_at: MADE_AT.to_owned(),
        ..synced_document("note", local_id, document_id)
    }
}

/// A stored change of a note.
pub(in crate::sync) fn history_row(
    id: &str,
    local_id: &str,
    bytes: &[u8],
    created_at: &str,
    state: HistoryUpdateState,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: "note".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(bytes),
        created_at: created_at.to_owned(),
        state,
    }
}

/// Recovers a note whose push was refused. The server has nothing from `peers`.
pub(in crate::sync) fn recover_refused_push(
    storage: &mut NativeSqliteConnection,
    seed: u8,
    local_id: &str,
    kind: PeerRefusalKind,
    peers: &[&str],
    now_iso: &str,
) -> bool {
    let frontiers: Vec<DocumentPeerFrontier> = peers
        .iter()
        .map(|peer_id| DocumentPeerFrontier {
            peer_id: (*peer_id).to_owned(),
            committed_end_counter: 0,
        })
        .collect();
    apply_peer_refusal_recovery(
        storage,
        &mut TestRng(seed),
        &PeerRefusalRecoveryInput::for_test(local_id, kind, &frontiers, now_iso),
    )
    .unwrap()
}

/// `doc-1` in `ctr-1`. Its second manifest is the current one, and what was written under
/// the first one cites that.
pub(in crate::sync) struct HistoricalDocument {
    /// Whom the folder's key reaches.
    pub(in crate::sync) target: Value,
    pub(in crate::sync) target_hash: String,
    pub(in crate::sync) first_manifest_hash: String,
    projection: Value,
}

impl HistoricalDocument {
    pub(in crate::sync) fn new() -> Self {
        let (current_hash, first_manifest_hash) = ("1".repeat(64), "2".repeat(64));
        let folder_hash = "3".repeat(64);
        let target = json!({
            "containerId": "ctr-1",
            "containerManifestHash": folder_hash,
            "containerKeyEpochId": "ep-1",
            "containerKeyEpoch": 1,
        });
        let target_hash = compute_document_content_key_target_hash(&json!([target])).unwrap();
        let state = json!({ "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] });
        let folder = json!({
            "manifestHash": folder_hash,
            "state": {
                "containerId": "ctr-1",
                "organizationId": "org-1",
                "parentContainerId": null,
                "parentManifestHash": null,
                "referencedPrincipalHeads": [],
            },
        });
        let projection = json!({
            "documentId": "doc-1",
            "documentManifest": { "manifestHash": current_hash, "state": state },
            "documentManifestHistory": [{ "manifestHash": first_manifest_hash, "state": state }],
            "documentKekTargets": {
                "documentId": "doc-1",
                "linkSetManifestHash": current_hash,
                "documentKeyTargetHash": target_hash,
                "linkedContainerManifestHashes": [folder_hash],
                "linkedContainerKeyEpochIds": ["ep-1"],
                "targets": [target],
            },
            "contentKeyBundle": { "contentKeyEpoch": 2 },
            "authorizingContainerPaths": [{ "path": [folder], "containerKeks": [] }],
        });
        Self {
            target,
            target_hash,
            first_manifest_hash,
            projection,
        }
    }

    /// What allows a write under the first manifest whose header names `target_hash`.
    pub(in crate::sync) fn authorize(
        &self,
        target_hash: &str,
        authorization_targets: Option<Vec<Value>>,
        content_key_bundles: &[Value],
    ) -> Result<StringMap<DocumentWriteAuthorizationEvidence>, SyncError> {
        let update = DocumentSyncUpdateWire {
            id: "u-hist".to_owned(),
            document_id: "doc-1".to_owned(),
            access_epoch: 1,
            author_fingerprint: "a".repeat(64),
            created_at: MADE_AT.to_owned(),
            dependency_version_vector: String::new(),
            partial_start_version_vector: String::new(),
            partial_end_version_vector: String::new(),
            plaintext_hash: "b".repeat(64),
            encrypted_data: "{}".to_owned(),
            write_header: json!({
                "version": 1,
                "accessManifestHash": self.first_manifest_hash,
                "targetHash": target_hash,
                "dependencyManifestHashes": [self.target["containerManifestHash"]],
            }),
            authorization_targets,
        };
        build_document_write_authorizations_for_updates(
            VerifiedDocumentHeadRef::from_verified(&self.projection),
            HistoricalContentKeyBundlesRef::from_slice(content_key_bundles),
            &[update],
            &StringMap::new(),
        )
    }

    /// Expects `allowed` to let this device take writes under the first manifest.
    #[track_caller]
    pub(in crate::sync) fn assert_allows_history(
        &self,
        allowed: &StringMap<DocumentWriteAuthorizationEvidence>,
    ) {
        let key = document_authorization_key(&self.first_manifest_hash, &self.target_hash);
        assert!(
            allowed
                .get(&key)
                .expect("an entry for the write")
                .historical
        );
    }
}
