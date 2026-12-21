//! Access event ML-DSA-87 signing and canonical container/document manifest
//! derivation backed by `tearleads-core`.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{StringMap, compare_canonical_strings, parse_canonical_json};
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
        crate::json_obj! {
            "userId": &self.user_id,
            "userDeviceStateHash": &self.user_device_state_hash,
            "userKeyEpoch": self.user_key_epoch,
            "keyFingerprint": &self.key_fingerprint,
        }
    }
}

/// Verified historical policy head and membership snapshot for a managed group
/// principal, enabling `membershipAt: "referenced"` verification of past
/// container and document manifests after later membership changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoricalGroupPrincipalHead {
    /// Historical policy version (`>= 1`).
    pub version: u64,
    /// Historical principal key epoch (`>= 1`).
    pub key_epoch: u64,
    /// 64-hex SHA-256 policy state hash at this historical version.
    pub state_hash: String,
    /// 64-hex SHA-256 fingerprint of the encapsulation public key at this version.
    pub key_fingerprint: String,
    /// Verified member user IDs at this historical policy version.
    pub member_user_ids: Vec<String>,
    /// What this version names as its members' identities, see
    /// [`GroupPrincipalPolicyRef::member_identities`].
    pub member_identities: StringMap<String>,
}

/// Verified current group principal policy summary (plus any verified historical
/// heads) used when granting, rotating, or verifying group-authored history.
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
    /// Active member user IDs in this current group head.
    pub member_user_ids: Vec<String>,
    /// The `identityBundleFingerprint` of each member by user ID, as the policy names it.
    /// Somebody who is missing here is not named: that never counts as a match.
    pub member_identities: StringMap<String>,
    /// Verified historical heads and membership snapshots for referenced-version replay.
    pub historical_heads: Vec<HistoricalGroupPrincipalHead>,
}

impl GroupPrincipalPolicyRef {
    /// Joins two verified states of one group: the newer one, with every other
    /// state either of them knows as its history. `self` wins a tie.
    #[must_use]
    pub fn merged_with(self, other: Self) -> Self {
        let (mut newest, older) = if self.version >= other.version {
            (self, other)
        } else {
            (other, self)
        };
        let head = HistoricalGroupPrincipalHead {
            version: older.version,
            key_epoch: older.key_epoch,
            state_hash: older.state_hash,
            key_fingerprint: older.key_fingerprint,
            member_user_ids: older.member_user_ids,
            member_identities: older.member_identities,
        };
        let known = std::mem::take(&mut newest.historical_heads).into_iter();
        for state in known.chain([head]).chain(older.historical_heads) {
            let target = if state.state_hash == newest.state_hash {
                Some(&mut newest.member_identities)
            } else {
                newest
                    .historical_heads
                    .iter_mut()
                    .find(|h| h.state_hash == state.state_hash)
                    .map(|h| &mut h.member_identities)
            };
            if let Some(identities) = target {
                for (uid, fp) in state.member_identities {
                    let _ = identities.get_or_insert_with(&uid, || fp);
                }
            } else {
                newest.historical_heads.push(state);
            }
        }
        newest
    }

    /// Builds the `ReferencedPrincipalHead` JSON cited inside container manifests.
    #[must_use]
    pub fn referenced_principal_head_json(&self) -> Value {
        crate::json_obj! {
            "principalType": "group",
            "principalId": &self.principal_id,
            "version": self.version,
            "keyEpoch": self.key_epoch,
            "stateHash": &self.state_hash,
            "keyFingerprint": &self.key_fingerprint,
        }
    }

    /// Builds the `PrincipalPolicyRef` JSON sent in mutation `principalPolicyRefs`.
    #[must_use]
    pub fn policy_ref_json(&self) -> Value {
        crate::json_obj! {
            "principalType": "group",
            "principalId": &self.principal_id,
            "version": self.version,
            "stateHash": &self.state_hash,
        }
    }

    /// Builds one `PrincipalPolicyDirectory` entry for `tearleads-core` verification.
    pub(super) fn policy_directory_entry_json(&self) -> Value {
        let history: Vec<Value> = self
            .historical_heads
            .iter()
            .map(|h| {
                crate::json_obj! {
                    "head": crate::json_obj! {
                        "principalType": "group",
                        "principalId": &self.principal_id,
                        "version": h.version,
                        "keyEpoch": h.key_epoch,
                        "stateHash": &h.state_hash,
                        "keyFingerprint": &h.key_fingerprint,
                    },
                    "members": &h.member_user_ids,
                }
            })
            .collect();
        crate::json_obj! {
            "current": self.referenced_principal_head_json(),
            "currentMembers": &self.member_user_ids,
            "history": history,
        }
    }

    /// Returns `true` iff `head` matches `self` (current or a verified historical
    /// head) on `(principalType, principalId, version, keyEpoch, stateHash, keyFingerprint)`
    /// AND `user_id` was a member at that exact referenced version.
    pub(super) fn is_user_member_at_referenced_head(&self, head: &Value, user_id: &str) -> bool {
        let state = self.state_at_referenced_head(head);
        state.is_some_and(|(members, _)| members.iter().any(|id| id == user_id))
    }

    /// The fingerprint that the state in `head` names as the identity of `user_id`.
    pub(super) fn identity_at_referenced_head(&self, head: &Value, user_id: &str) -> Option<&str> {
        let (_, identities) = self.state_at_referenced_head(head)?;
        identities.get(user_id).map(String::as_str)
    }

    /// The members and their identities in the state that `head` refers to.
    fn state_at_referenced_head(&self, head: &Value) -> Option<(&[String], &StringMap<String>)> {
        if head.get("principalType").and_then(Value::as_str) != Some("group")
            || head.get("principalId").and_then(Value::as_str) != Some(self.principal_id.as_str())
        {
            return None;
        }
        let ver = head.get("version").and_then(Value::as_u64);
        let ke = head.get("keyEpoch").and_then(Value::as_u64);
        let sh = head.get("stateHash").and_then(Value::as_str);
        let fp = head.get("keyFingerprint").and_then(Value::as_str);
        if ver == Some(self.version)
            && ke == Some(self.key_epoch)
            && sh == Some(self.state_hash.as_str())
            && fp == Some(self.key_fingerprint.as_str())
        {
            return Some((&self.member_user_ids, &self.member_identities));
        }
        let earlier = self.historical_heads.iter().find(|h| {
            ver == Some(h.version)
                && ke == Some(h.key_epoch)
                && sh == Some(h.state_hash.as_str())
                && fp == Some(h.key_fingerprint.as_str())
        })?;
        Some((&earlier.member_user_ids, &earlier.member_identities))
    }
}

/// Builds a `tearleads-core` `PrincipalPolicyDirectory` JSON payload with
/// `membershipAt: "referenced"` so past container and document manifests verify
/// against the exact group membership at the version each manifest cites.
pub(crate) fn build_referenced_principal_policies_json(
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Value {
    let policies: Vec<Value> = group_policies
        .values()
        .map(GroupPrincipalPolicyRef::policy_directory_entry_json)
        .collect();
    crate::json_obj! {
        "membershipAt": "referenced",
        "policies": policies,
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
        crate::json_obj! {
            "subjectType": &self.subject_type,
            "subjectId": &self.subject_id,
            "accessLevel": &self.access_level,
        }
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
    tearleads_core::canonical::sort_stable_by(&mut deps, |a, b| compare_canonical_strings(a, b));
    deps.dedup();

    let unsigned = crate::json_obj! {
        "version": 1,
        "eventId": input.event_id,
        "eventType": input.event_type,
        "objectKind": input.object_kind,
        "objectId": input.object_id,
        "organizationId": input.organization_id,
        "previousManifestHash": input.previous_manifest_hash,
        "dependencyManifestHashes": deps,
        "bodyHash": body_hash,
        "signerUserId": &author.signer_user_id,
        "signerDeviceId": &author.signer_device_id,
        "signerKeyFingerprint": author.signer_key_fingerprint(),
        "signedAt": input.signed_at,
    };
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
        .ok_or_else(|| SyncError::protocol("unsigned access event must be object"))?;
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
    crate::json_obj! {
        "id": container_key_epoch_id,
        "containerId": container_id,
        "keyEpoch": key_epoch,
        "accessManifestHash": manifest_hash,
        "parentContainerKeyEpochId": parent_container_key_epoch_id,
        "createdByEventHash": event_hash,
        "createdByManifestHash": manifest_hash,
    }
}
