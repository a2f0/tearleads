//! Access event ML-DSA-87 signing and canonical container/document manifest
//! derivation backed by `tearleads-core`.

use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{compare_canonical_strings, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes, hash_access_manifest,
};
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::super::{SyncError, artifact_from_json, hex_lower};

/// Signer identity and ML-DSA-87 signing keypair for container & document mutations.
#[derive(Clone)]
pub struct ContainerMutationAuthor {
    /// Owning organization ID for the author.
    pub organization_id: String,
    /// Signing user ID.
    pub signer_user_id: String,
    /// Signing device ID.
    pub signer_device_id: String,
    /// Raw ML-DSA-87 public key (`2,592` bytes).
    pub signer_public_key: Vec<u8>,
    /// Raw ML-DSA-87 secret key (`4,896` bytes, zeroized on drop).
    pub signer_secret_key: Zeroizing<Vec<u8>>,
}

impl ContainerMutationAuthor {
    /// Computes the lowercase 64-hex SHA-256 fingerprint of `signer_public_key`.
    #[must_use]
    pub fn signer_key_fingerprint(&self) -> String {
        hex_lower(&sha256_bytes(&self.signer_public_key))
    }
}

impl fmt::Debug for ContainerMutationAuthor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerMutationAuthor")
            .field("organization_id", &self.organization_id)
            .field("signer_user_id", &self.signer_user_id)
            .field("signer_device_id", &self.signer_device_id)
            .field("signer_public_key_len", &self.signer_public_key.len())
            .field("signer_secret_key", &"[REDACTED]")
            .finish()
    }
}

/// Verified recipient user ML-KEM-1024 encryption key target for a user grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserEncryptionTarget {
    /// Target user ID.
    pub user_id: String,
    /// 64-hex SHA-256 state hash of the user's verified device chain head.
    pub user_device_state_hash: String,
    /// Positive user key epoch (`>= 1`).
    pub user_key_epoch: u32,
    /// Raw 1,568-byte ML-KEM-1024 encapsulation public key.
    pub public_key: Vec<u8>,
    /// 64-hex SHA-256 fingerprint of `public_key`.
    pub key_fingerprint: String,
}

impl UserEncryptionTarget {
    /// Builds the `ReferencedUserDeviceHead` JSON cited in container manifests.
    #[must_use]
    pub fn referenced_user_device_head_json(&self) -> Value {
        json!({
            "userId": self.user_id,
            "userDeviceStateHash": self.user_device_state_hash,
            "userKeyEpoch": self.user_key_epoch,
            "keyFingerprint": self.key_fingerprint,
        })
    }
}

/// Verified current group principal policy summary used when granting/rotating
/// containers with group grants.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupPrincipalPolicyRef {
    /// Group principal UUID.
    pub principal_id: String,
    /// Positive policy head version.
    pub version: u64,
    /// Positive principal key epoch.
    pub key_epoch: u64,
    /// 64-hex SHA-256 policy state hash.
    pub state_hash: String,
    /// 64-hex SHA-256 fingerprint of `encapsulation_public_key_b64`.
    pub key_fingerprint: String,
    /// Canonical base64 1,568-byte ML-KEM-1024 encapsulation public key.
    pub encapsulation_public_key_b64: String,
    /// Active member user IDs in this group head.
    pub member_user_ids: Vec<String>,
}

impl GroupPrincipalPolicyRef {
    /// Builds the `ReferencedPrincipalHead` JSON cited inside container manifests.
    #[must_use]
    pub fn referenced_principal_head_json(&self) -> Value {
        json!({
            "principalType": "group",
            "principalId": self.principal_id,
            "version": self.version,
            "keyEpoch": self.key_epoch,
            "stateHash": self.state_hash,
            "keyFingerprint": self.key_fingerprint,
        })
    }

    /// Builds the `PrincipalPolicyRef` JSON sent in mutation `principalPolicyRefs`.
    #[must_use]
    pub fn policy_ref_json(&self) -> Value {
        json!({
            "principalType": "group",
            "principalId": self.principal_id,
            "version": self.version,
            "stateHash": self.state_hash,
        })
    }
}

/// Direct grant subject and access level for share/create/revoke operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDirectGrantInput {
    /// `"user"` or `"group"`.
    pub subject_type: String,
    /// User or group ID.
    pub subject_id: String,
    /// `"read"`, `"write"`, or `"admin"`.
    pub access_level: String,
}

impl ContainerDirectGrantInput {
    /// Serializes this grant into canonical JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "subjectType": self.subject_type,
            "subjectId": self.subject_id,
            "accessLevel": self.access_level,
        })
    }
}

/// Signed access event JSON and its canonical 64-hex `computeAccessEventHash`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedAccessEventResult {
    /// Complete signed `AccessEvent` JSON object.
    pub event: Value,
    /// Canonical 64-hex `eventHash`.
    pub event_hash: String,
}

/// Normalized access manifest state, derived `AccessManifest` JSON, and its
/// canonical 64-hex `manifestHash`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DerivedAccessManifestResult {
    /// Normalized manifest state JSON.
    pub state: Value,
    /// Derived `AccessManifest` JSON.
    pub manifest: Value,
    /// Canonical 64-hex `manifestHash`.
    pub manifest_hash: String,
}

/// Inputs for [`sign_access_event`].
#[derive(Debug, Clone, Copy)]
pub struct AccessEventSignInput<'a> {
    /// `"container"` or `"document"`.
    pub object_kind: &'a str,
    /// Target container or document ID.
    pub object_id: &'a str,
    /// Owning organization ID committed into the event.
    pub organization_id: &'a str,
    /// Event type (e.g. `"container.create"`, `"container.rekey"`, `"document.link"`).
    pub event_type: &'a str,
    /// Predecessor manifest hash (`None` for epoch 1).
    pub previous_manifest_hash: Option<&'a str>,
    /// Dependency manifest hashes (sorted & deduplicated before signing).
    pub dependency_manifest_hashes: &'a [String],
    /// Event body JSON (canonically hashed into `bodyHash`).
    pub body: &'a Value,
    /// Unique event ID (`UUIDv4` or valid access event name).
    pub event_id: &'a str,
    /// Canonical ISO-8601 UTC `signedAt` timestamp.
    pub signed_at: &'a str,
}

/// Normalizes, frames, and ML-DSA-87 signs an access event via `tearleads-core`,
/// returning the signed event JSON and its canonical 64-hex `eventHash`.
///
/// # Errors
/// Returns [`SyncError`] on invalid body/event fields, RNG failure, or signing failure.
pub fn sign_access_event<R: RngPort + ?Sized>(
    rng: &mut R,
    input: &AccessEventSignInput<'_>,
    author: &ContainerMutationAuthor,
) -> Result<SignedAccessEventResult, SyncError> {
    let body_raw = serde_json::to_string(input.body)
        .map_err(|err| SyncError::Protocol(format!("failed to serialize event body: {err}")))?;
    let body_canon = parse_canonical_json(&body_raw)
        .map_err(|err| SyncError::Crypto(format!("event body is not canonical JSON: {err}")))?;
    let body_hash = hex_lower(&access_event_body_hash(&body_canon));

    let mut deps: Vec<String> = input.dependency_manifest_hashes.to_vec();
    deps.sort_by(|a, b| compare_canonical_strings(a, b));
    deps.dedup();

    let unsigned = json!({
        "version": 1,
        "eventId": input.event_id,
        "eventType": input.event_type,
        "objectKind": input.object_kind,
        "objectId": input.object_id,
        "organizationId": input.organization_id,
        "previousManifestHash": input.previous_manifest_hash,
        "dependencyManifestHashes": deps,
        "bodyHash": body_hash,
        "signerUserId": author.signer_user_id,
        "signerDeviceId": author.signer_device_id,
        "signerKeyFingerprint": author.signer_key_fingerprint(),
        "signedAt": input.signed_at,
    });
    let unsigned_art = artifact_from_json(&unsigned)?;
    let signing_bytes = read_artifact(Some(&unsigned_art), "unsignedAccessEvent", |v| {
        let ev = UnsignedAccessEvent::normalize(v)?;
        access_event_signing_bytes(&ev)
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig = ml_dsa87_sign(
        &signing_bytes,
        &author.signer_secret_key,
        &*hedge,
        &[],
        false,
    )?;

    let mut signed_obj = unsigned
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::Protocol("unsigned access event must be object".to_owned()))?;
    signed_obj.insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    let event = Value::Object(signed_obj);
    let signed_art = artifact_from_json(&event)?;
    let event_hash = read_artifact(Some(&signed_art), "signedAccessEvent", |v| {
        let ev = AccessEvent::normalize(v)?;
        Ok::<_, KeyingRefusal>(hex_lower(&access_event_hash(&ev)?))
    })??;
    Ok(SignedAccessEventResult { event, event_hash })
}

/// Normalizes a `ContainerAccessManifestState` JSON and derives its canonical
/// `AccessManifest` and 64-hex `manifestHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the state fails normalization or hashing.
pub fn derive_container_manifest_from_state(
    state_json: &Value,
) -> Result<DerivedAccessManifestResult, SyncError> {
    let art = artifact_from_json(state_json)?;
    let (norm_state_str, manifest_str, manifest_hash) =
        read_artifact(Some(&art), "containerAccessManifestState", |v| {
            let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
            let hashed = hash_access_manifest(derived.manifest(), None)?;
            let state_str = derived.state.draft().guard("state")?.to_canonical_string();
            let man_str = hashed
                .manifest
                .draft()
                .guard("manifest")?
                .to_canonical_string();
            Ok::<_, KeyingRefusal>((state_str, man_str, hex_lower(&hashed.manifest_hash)))
        })??;
    let state = serde_json::from_str(&norm_state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse normalized state: {err}")))?;
    let manifest = serde_json::from_str(&manifest_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse derived manifest: {err}")))?;
    Ok(DerivedAccessManifestResult {
        state,
        manifest,
        manifest_hash,
    })
}

/// Normalizes a `DocumentLinkSetManifestState` JSON and derives its canonical
/// `AccessManifest` and 64-hex `manifestHash` via `tearleads-core`.
///
/// # Errors
/// Returns [`SyncError`] if the state fails normalization or hashing.
pub fn derive_document_link_set_manifest_from_state(
    state_json: &Value,
) -> Result<DerivedAccessManifestResult, SyncError> {
    let art = artifact_from_json(state_json)?;
    let (norm_state_str, manifest_str, manifest_hash) =
        read_artifact(Some(&art), "documentLinkSetManifestState", |v| {
            let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
            let hashed = hash_access_manifest(derived.manifest(), None)?;
            let state_str = derived.state.draft().guard("state")?.to_canonical_string();
            let man_str = hashed
                .manifest
                .draft()
                .guard("manifest")?
                .to_canonical_string();
            Ok::<_, KeyingRefusal>((state_str, man_str, hex_lower(&hashed.manifest_hash)))
        })??;
    let state = serde_json::from_str(&norm_state_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse document state: {err}")))?;
    let manifest = serde_json::from_str(&manifest_str)
        .map_err(|err| SyncError::Protocol(format!("failed to parse document manifest: {err}")))?;
    Ok(DerivedAccessManifestResult {
        state,
        manifest,
        manifest_hash,
    })
}

/// Builds a `ContainerKeyEpoch` JSON record.
#[must_use]
pub fn build_container_key_epoch_json(
    container_id: &str,
    container_key_epoch_id: &str,
    key_epoch: u32,
    manifest_hash: &str,
    event_hash: &str,
    parent_container_key_epoch_id: Option<&str>,
) -> Value {
    json!({
        "id": container_key_epoch_id,
        "containerId": container_id,
        "keyEpoch": key_epoch,
        "accessManifestHash": manifest_hash,
        "parentContainerKeyEpochId": parent_container_key_epoch_id,
        "createdByEventHash": event_hash,
        "createdByManifestHash": manifest_hash,
    })
}
