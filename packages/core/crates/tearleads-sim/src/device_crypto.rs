//! Real ML-DSA-87, ML-KEM-1024, AES-256-GCM key material, verified authorization
//! evidence, and signed `DocumentPurgeProof` builders for the deterministic simulator.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::parse_canonical_json;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes, hash_access_manifest,
};
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use tearleads_engine::sync::attachments::{AttachmentAccessMaterial, BlobContentKeyTargetRef};
use tearleads_engine::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;
use tearleads_engine::sync::folder_key_currency::FolderPublicKey;
use tearleads_engine::sync::projections_logs::RecoveredDocumentDeks;
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use zeroize::Zeroizing;

pub use crate::device_keys::DeviceIdentityKeys;
use crate::error::SimError;
use crate::rng::SimRng;

/// Shared cryptographic trust plane for one simulated organization/container/document set.
#[derive(Clone)]
pub struct ClusterTrustPlane {
    /// Organization ID.
    pub organization_id: String,
    /// Root container ID.
    pub container_id: String,
    /// Container key epoch ID (`cke-sim-1`).
    pub container_key_epoch_id: String,
    /// Container KEK (32 bytes, zeroized).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Derived ML-KEM-1024 container wrapping public key.
    pub container_kem_public_key: Vec<u8>,
    /// Verified container manifest state JSON.
    pub container_manifest_state: Value,
    /// 64-hex canonical container manifest hash.
    pub container_manifest_hash: String,
    /// Document DEKs keyed by `document_id`.
    pub doc_deks: BTreeMap<String, RecoveredDocumentDeks>,
    /// Document manifest hashes keyed by `document_id`.
    pub doc_manifest_hashes: BTreeMap<String, String>,
    /// Document manifest states keyed by `document_id`.
    pub doc_manifest_states: BTreeMap<String, Value>,
    /// Document target hashes keyed by `document_id`.
    pub doc_target_hashes: BTreeMap<String, String>,
    /// Registered writer ML-DSA-87 public keys across all simulated devices.
    pub writer_public_keys: tearleads_engine::sync::WriterKeyMap,
    /// Direct container grant entries (all participating simulated users hold admin).
    pub direct_grants: Vec<Value>,
}

impl std::fmt::Debug for ClusterTrustPlane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClusterTrustPlane")
            .field("organization_id", &self.organization_id)
            .field("container_id", &self.container_id)
            .field("container_manifest_hash", &self.container_manifest_hash)
            .field("doc_count", &self.doc_deks.len())
            .field("writer_count", &self.writer_public_keys.len())
            .finish_non_exhaustive()
    }
}

impl ClusterTrustPlane {
    /// Initializes a deterministic trust plane with real ML-KEM-1024 container KEKs
    /// and a signed `container.create` manifest derived by `tearleads-core`.
    ///
    /// # Errors
    /// Returns [`SimError`] on key derivation, signing, or manifest hashing error.
    pub fn new(
        rng: &mut SimRng,
        admin: &DeviceIdentityKeys,
        organization_id: &str,
        container_id: &str,
        member_user_ids: &[String],
    ) -> Result<Self, SimError> {
        let mut kek = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *kek)?;
        let kem_kp = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
        let kem_pk_b64 = encode_canonical_base64(&kem_kp.public_key);
        let direct_grants: Vec<Value> = member_user_ids
            .iter()
            .map(|uid| {
                json!({
                    "subjectType": "user",
                    "subjectId": uid,
                    "accessLevel": "admin",
                })
            })
            .collect();
        let user_heads: Vec<Value> = member_user_ids
            .iter()
            .map(|uid| {
                json!({
                    "userId": uid,
                    "userDeviceStateHash": hex_lower(&sha256_bytes(format!("{uid}:dev").as_bytes())),
                    "userKeyEpoch": 1,
                    "keyFingerprint": hex_lower(&sha256_bytes(format!("{uid}:key").as_bytes())),
                })
            })
            .collect();
        let create_body = json!({
            "eventType": "container.create",
            "metadataDocumentId": format!("meta-{container_id}"),
            "parentContainerId": Value::Null,
            "parentManifestHash": Value::Null,
            "systemSlot": Value::Null,
            "directGrants": direct_grants,
            "referencedPrincipalHeads": [],
            "referencedUserDeviceHeads": user_heads,
            "containerKeyEpochId": "cke-sim-1",
            "containerKeyPublicKey": kem_pk_b64,
        });
        let (_ev, event_hash) = sign_access_event(
            rng,
            admin,
            &SimAccessEventSpec {
                object_kind: "container",
                object_id: container_id,
                organization_id,
                event_type: "container.create",
                previous_manifest_hash: None,
                dependency_manifest_hashes: &[],
                body: &create_body,
                signed_at: "2026-04-01T00:00:00.000Z",
            },
        )?;
        let ctr_state = json!({
            "version": 1,
            "containerId": container_id,
            "organizationId": organization_id,
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": event_hash,
            "metadataDocumentId": format!("meta-{container_id}"),
            "parentContainerId": Value::Null,
            "parentManifestHash": Value::Null,
            "systemSlot": Value::Null,
            "directGrants": direct_grants,
            "referencedPrincipalHeads": [],
            "referencedUserDeviceHeads": user_heads,
            "containerKeyEpochId": "cke-sim-1",
            "containerKeyPublicKey": kem_pk_b64,
        });
        let ctr_art = artifact_from_json(&ctr_state)?;
        let ctr_hash_hex = read_artifact(Some(&ctr_art), "containerState", |v| {
            let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
            let hashed = hash_access_manifest(derived.manifest(), None)?;
            Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&hashed.manifest_hash))
        })
        .map_err(|e| SimError::Internal(format!("container manifest artifact error: {e}")))?
        .map_err(|e| SimError::Internal(format!("container manifest hash error: {e}")))?;

        Ok(Self {
            organization_id: organization_id.to_owned(),
            container_id: container_id.to_owned(),
            container_key_epoch_id: "cke-sim-1".to_owned(),
            container_kek: kek,
            container_kem_public_key: kem_kp.public_key,
            container_manifest_state: ctr_state,
            container_manifest_hash: ctr_hash_hex,
            doc_deks: BTreeMap::new(),
            doc_manifest_hashes: BTreeMap::new(),
            doc_manifest_states: BTreeMap::new(),
            doc_target_hashes: BTreeMap::new(),
            writer_public_keys: tearleads_engine::sync::WriterKeyMap::new(),
            direct_grants,
        })
    }

    /// Registers a document DEK and canonical signed `document.link` manifest hash.
    ///
    /// # Errors
    /// Returns [`SimError`] on RNG, signing, or manifest hashing error.
    pub fn register_document(
        &mut self,
        rng: &mut SimRng,
        admin: &DeviceIdentityKeys,
        document_id: &str,
    ) -> Result<(), SimError> {
        let mut dek = Zeroizing::new([0_u8; 32]);
        rng.fill_bytes(&mut *dek)?;
        let mut by_epoch = tearleads_engine::sync::device_chain::EpochSecretMap::new();
        by_epoch.insert(1_u32, dek);
        self.doc_deks
            .insert(document_id.to_owned(), RecoveredDocumentDeks { by_epoch });

        let link_body = json!({
            "eventType": "document.link",
            "containerId": self.container_id,
            "containerManifestHash": self.container_manifest_hash,
            "blobRewraps": [],
        });
        let (_ev, event_hash) = sign_access_event(
            rng,
            admin,
            &SimAccessEventSpec {
                object_kind: "document",
                object_id: document_id,
                organization_id: &self.organization_id,
                event_type: "document.link",
                previous_manifest_hash: None,
                dependency_manifest_hashes: &[self.container_manifest_hash.as_str()],
                body: &link_body,
                signed_at: "2026-04-01T00:00:00.000Z",
            },
        )?;
        let doc_state = json!({
            "version": 1,
            "documentId": document_id,
            "organizationId": self.organization_id,
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": event_hash,
            "linkedContainerIds": [self.container_id],
        });
        let doc_art = artifact_from_json(&doc_state)?;
        let manifest_hash = read_artifact(Some(&doc_art), "documentState", |v| {
            let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
            let hashed = hash_access_manifest(derived.manifest(), None)?;
            Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&hashed.manifest_hash))
        })
        .map_err(|e| SimError::Internal(format!("doc manifest artifact error: {e}")))?
        .map_err(|e| SimError::Internal(format!("doc manifest hash error: {e}")))?;
        let target_hash = hex_lower(&sha256_bytes(
            format!("sim-target:{document_id}:{manifest_hash}").as_bytes(),
        ));
        self.doc_manifest_hashes
            .insert(document_id.to_owned(), manifest_hash);
        self.doc_manifest_states
            .insert(document_id.to_owned(), doc_state);
        self.doc_target_hashes
            .insert(document_id.to_owned(), target_hash);
        Ok(())
    }

    /// Builds verified [`DocumentWriteAuthorizationEvidence`] for `document_id`.
    #[must_use]
    pub fn doc_authorization_evidence(
        &self,
        document_id: &str,
    ) -> Option<DocumentWriteAuthorizationEvidence> {
        let manifest_hash = self.doc_manifest_hashes.get(document_id)?;
        let target_hash = self.doc_target_hashes.get(document_id)?;
        Some(DocumentWriteAuthorizationEvidence {
            document_manifest: json!({
                "manifestHash": manifest_hash,
                "state": {
                    "documentId": document_id,
                    "organizationId": self.organization_id,
                    "epoch": 1,
                    "linkedContainerIds": [self.container_id],
                },
            }),
            document_kek_targets: json!({
                "documentId": document_id,
                "linkSetManifestHash": manifest_hash,
                "documentKeyTargetHash": target_hash,
                "targets": [{
                    "containerId": self.container_id,
                    "containerManifestHash": self.container_manifest_hash,
                }],
            }),
            containers: vec![json!({
                "manifestHash": self.container_manifest_hash,
                "state": {
                    "containerId": self.container_id,
                    "organizationId": self.organization_id,
                    "parentContainerId": Value::Null,
                    "parentManifestHash": Value::Null,
                    "systemSlot": Value::Null,
                    "directGrants": self.direct_grants,
                },
                "principals": [],
            })],
            chains: vec![vec![0]],
            authorizing_container_paths: vec![0, 1],
            principal_policies: None,
            historical: false,
            floor_manifest_hashes: Vec::new(),
            container_event_dependencies: tearleads_core::canonical::StringMap::new(),
        })
    }

    /// Builds [`AttachmentAccessMaterial`] for wrapping/signing attachments on `document_id`.
    #[must_use]
    pub fn attachment_access_material(
        &self,
        document_id: &str,
    ) -> Option<AttachmentAccessMaterial> {
        let manifest_hash = self.doc_manifest_hashes.get(document_id)?;
        let mut pks = tearleads_core::canonical::StringMap::new();
        let public_key = FolderPublicKey::of_path(
            &[json!({ "state": {
                "containerKeyEpochId": self.container_key_epoch_id,
                "containerKeyPublicKey": encode_canonical_base64(&self.container_kem_public_key),
            } })],
            &[json!({ "containerKeyEpochId": self.container_key_epoch_id })],
        )
        .ok()?;
        pks.insert(self.container_key_epoch_id.clone(), public_key);
        Some(AttachmentAccessMaterial {
            organization_id: self.organization_id.clone(),
            document_manifest_hash: manifest_hash.clone(),
            authorizing_container_path_refs: json!([[self.container_manifest_hash]]),
            authorizing_container_manifest_hashes: vec![self.container_manifest_hash.clone()],
            wrap_targets: vec![BlobContentKeyTargetRef {
                binding_id: String::new(),
                document_id: document_id.to_owned(),
                container_id: self.container_id.clone(),
                container_manifest_hash: self.container_manifest_hash.clone(),
                container_key_epoch_id: self.container_key_epoch_id.clone(),
                container_key_epoch: 1,
            }],
            container_public_keys_by_epoch_id: pks,
        })
    }

    /// Returns the verified authorizing container path JSON for `verify_and_commit_document_purge_proof`.
    #[must_use]
    pub fn authorizing_container_path_json(&self) -> Value {
        json!([{
            "manifestHash": self.container_manifest_hash,
            "state": self.container_manifest_state,
        }])
    }

    /// Signs a valid ML-DSA-87 `DocumentPurgeProof` JSON authored by `admin`.
    ///
    /// # Errors
    /// Returns [`SimError`] if `document_id` is unknown or signing fails.
    pub fn sign_document_purge_proof(
        &self,
        rng: &mut SimRng,
        admin: &DeviceIdentityKeys,
        document_id: &str,
        signed_at: &str,
    ) -> Result<Value, SimError> {
        let manifest_hash = self
            .doc_manifest_hashes
            .get(document_id)
            .ok_or_else(|| SimError::Internal(format!("unknown doc {document_id}")))?;
        let doc_state = self
            .doc_manifest_states
            .get(document_id)
            .ok_or_else(|| SimError::Internal(format!("missing doc state {document_id}")))?;
        let purge_body = json!({
            "eventType": "document.purge",
            "containerId": self.container_id,
            "containerManifestHash": self.container_manifest_hash,
            "documentManifestHash": manifest_hash,
            "authorizingContainerManifestHashes": [self.container_manifest_hash],
        });
        let (ev, _) = sign_access_event(
            rng,
            admin,
            &SimAccessEventSpec {
                object_kind: "document",
                object_id: document_id,
                organization_id: &self.organization_id,
                event_type: "document.purge",
                previous_manifest_hash: Some(manifest_hash.as_str()),
                dependency_manifest_hashes: &[self.container_manifest_hash.as_str()],
                body: &purge_body,
                signed_at,
            },
        )?;
        Ok(json!({
            "documentId": document_id,
            "purgeEvent": { "event": ev, "body": purge_body },
            "documentManifest": { "manifestHash": manifest_hash, "state": doc_state },
            "reclaimedBlobStorageKeys": [],
        }))
    }
}

struct SimAccessEventSpec<'a> {
    object_kind: &'a str,
    object_id: &'a str,
    organization_id: &'a str,
    event_type: &'a str,
    previous_manifest_hash: Option<&'a str>,
    dependency_manifest_hashes: &'a [&'a str],
    body: &'a Value,
    signed_at: &'a str,
}

fn sign_access_event(
    rng: &mut SimRng,
    signer: &DeviceIdentityKeys,
    spec: &SimAccessEventSpec<'_>,
) -> Result<(Value, String), SimError> {
    let body_text = serde_json::to_string(spec.body)
        .map_err(|e| SimError::Internal(format!("serialize access event body: {e}")))?;
    let body_canon = parse_canonical_json(&body_text)
        .map_err(|e| SimError::Internal(format!("canonical access event body: {e}")))?;
    let body_hash = hex_lower(&access_event_body_hash(&body_canon));
    let mut ev = json!({
        "version": 1,
        "eventId": format!("ev-{}-{}", spec.event_type, spec.object_id),
        "objectKind": spec.object_kind,
        "objectId": spec.object_id,
        "organizationId": spec.organization_id,
        "eventType": spec.event_type,
        "previousManifestHash": spec.previous_manifest_hash,
        "bodyHash": body_hash,
        "dependencyManifestHashes": spec.dependency_manifest_hashes,
        "signerUserId": signer.user_id,
        "signerDeviceId": signer.device_id,
        "signerKeyFingerprint": signer.signing_fingerprint,
        "signedAt": spec.signed_at,
    });
    let u_art = artifact_from_json(&ev)?;
    let signing_bytes = read_artifact(Some(&u_art), "unsignedEvent", |v| {
        let u = UnsignedAccessEvent::normalize(v)?;
        access_event_signing_bytes(&u)
    })
    .map_err(|e| SimError::Internal(format!("unsigned event read: {e}")))?
    .map_err(|e| SimError::Internal(format!("unsigned event bytes: {e}")))?;
    let mut sign_rnd = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *sign_rnd)?;
    let sig = ml_dsa87_sign(
        &signing_bytes,
        &signer.signing_secret_key,
        &*sign_rnd,
        &[],
        false,
    )
    .map_err(|e| SimError::Internal(format!("ml_dsa87_sign event: {e}")))?;
    if let Some(obj) = ev.as_object_mut() {
        obj.insert(
            "signature".to_owned(),
            Value::String(encode_canonical_base64(&sig)),
        );
    }
    let s_art = artifact_from_json(&ev)?;
    let ev_hash = read_artifact(Some(&s_art), "signedEvent", |v| {
        let verified = AccessEvent::normalize(v)?;
        access_event_hash(&verified)
    })
    .map_err(|e| SimError::Internal(format!("signed event read: {e}")))?
    .map_err(|e| SimError::Internal(format!("signed event hash: {e}")))?;
    Ok((ev, hex_lower(&ev_hash)))
}
