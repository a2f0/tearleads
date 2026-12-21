//! Shared principal policy types, identity-link projection builder, and v2
//! organization authority descriptor codec.

use serde_json::Value;
use tearleads_core::canonical::{StringSet, compare_canonical_strings};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::wire::{req_array, req_non_empty_str, req_obj, req_str, req_u64};
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};

/// Signing identity credentials used to sign principal policies and journal entries.
#[derive(Clone)]
pub struct PrincipalSigner<'a> {
    /// Authenticated user ID.
    pub user_id: &'a str,
    /// Signer device name (`"root"` or `device:<uuid>:<state_hash>`).
    pub device_id: &'a str,
    /// Raw ML-DSA-87 public key (`2,592` bytes).
    pub signing_public_key: &'a [u8],
    /// Raw ML-DSA-87 secret key (`4,896` bytes).
    pub signing_secret_key: &'a [u8],
    /// The newest states the signer's device has verified. It wraps no key for an
    /// older one, and signs no policy on top of one.
    pub checkpoints: RecipientCheckpoints,
}

impl std::fmt::Debug for PrincipalSigner<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PrincipalSigner")
            .field("user_id", &self.user_id)
            .field("device_id", &self.device_id)
            .field(
                "signing_key_fingerprint",
                &hex_lower(&sha256_bytes(self.signing_public_key)),
            )
            .finish()
    }
}

/// Verified user encryption key target for wrapping a principal's ML-KEM secret.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberEncryptionTarget {
    /// Member user ID.
    pub user_id: String,
    /// Member's current device-chain state hash (64-char hex).
    pub user_device_state_hash: String,
    /// Member's current user key epoch (`>= 1`).
    pub user_key_epoch: u64,
    /// Raw ML-KEM-1024 public key (`1,568` bytes).
    pub public_key: Vec<u8>,
}

/// Principal projection member entry (`userId`, `role`, `identityBundleFingerprint`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalProjectionEntry {
    /// Member user ID.
    pub user_id: String,
    /// `"admin"` or `"member"`.
    pub role: String,
    /// 64-char hex identity-link v1 commitment.
    pub identity_bundle_fingerprint: String,
}

impl PrincipalProjectionEntry {
    /// Encodes as wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
                    "userId": &self.user_id,
                    "role": &self.role,
                    "identityBundleFingerprint": &self.identity_bundle_fingerprint,
        }
    }
}

/// Principal container grant entry (`containerId`, `accessLevel`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalGrantEntry {
    /// Target container ID.
    pub container_id: String,
    /// `"read"`, `"write"`, or `"admin"`.
    pub access_level: String,
}

impl PrincipalGrantEntry {
    /// Encodes as wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
                    "containerId": &self.container_id,
                    "accessLevel": &self.access_level,
        }
    }
}

/// One member's wrapped principal ML-KEM-1024 secret key envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalMemberEnvelope {
    /// Recipient user ID.
    pub user_id: String,
    /// Recipient's device-chain state hash (64-char hex).
    pub user_device_state_hash: String,
    /// Recipient's user key epoch (`>= 1`).
    pub user_key_epoch: u64,
    /// SHA-256 hex fingerprint of the recipient's ML-KEM-1024 public key.
    pub member_key_fingerprint: String,
    /// Canonical base64 ML-KEM-1024 ciphertext (`1,568` raw bytes).
    pub kem_cipher_text: String,
    /// Canonical base64 AES-256-GCM wrapped ML-KEM secret key (`3,184` raw bytes).
    pub wrapped_key: String,
}

impl PrincipalMemberEnvelope {
    /// Encodes as wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
                    "userId": &self.user_id,
                    "userDeviceStateHash": &self.user_device_state_hash,
                    "userKeyEpoch": self.user_key_epoch,
                    "memberKeyFingerprint": &self.member_key_fingerprint,
                    "kemCipherText": &self.kem_cipher_text,
                    "wrappedKey": &self.wrapped_key,
        }
    }
}

/// Referenced signed principal policy head (`ReferencedPrincipalStateResponse`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHeadRef {
    /// `"group"` or `"organization"`.
    pub principal_type: String,
    /// Principal ID.
    pub principal_id: String,
    /// Policy version (`>= 1`).
    pub version: u64,
    /// Key epoch (`>= 1`).
    pub key_epoch: u64,
    /// 64-char hex policy state hash.
    pub state_hash: String,
    /// 64-char hex ML-KEM public key fingerprint.
    pub key_fingerprint: String,
}

impl PrincipalHeadRef {
    /// Encodes as wire JSON.
    #[must_use]
    pub fn to_json(&self) -> Value {
        crate::json_obj! {
                    "principalType": &self.principal_type,
                    "principalId": &self.principal_id,
                    "version": self.version,
                    "keyEpoch": self.key_epoch,
                    "stateHash": &self.state_hash,
                    "keyFingerprint": &self.key_fingerprint,
        }
    }

    /// Constructs a [`PrincipalHeadRef`] after validating principal type,
    /// non-empty identifiers, positive version/key epoch, and 64-hex digests.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if any field violates invariants.
    pub fn new_validated(
        principal_type: String,
        principal_id: String,
        version: u64,
        key_epoch: u64,
        state_hash: String,
        key_fingerprint: String,
    ) -> Result<Self, SyncError> {
        if principal_type != "group" && principal_type != "organization" {
            return Err(SyncError::Protocol(format!(
                "invalid principalType '{principal_type}'"
            )));
        }
        if principal_id.is_empty() {
            return Err(SyncError::protocol("principal head principalId is empty"));
        }
        if version < 1 || key_epoch < 1 {
            return Err(SyncError::protocol(
                "principal head version and keyEpoch must be >= 1",
            ));
        }
        if !crate::sync::is_sha256_hex(&state_hash) || !crate::sync::is_sha256_hex(&key_fingerprint)
        {
            return Err(SyncError::protocol(
                "principal head stateHash and keyFingerprint must be 64-hex",
            ));
        }
        Ok(Self {
            principal_type,
            principal_id,
            version,
            key_epoch,
            state_hash,
            key_fingerprint,
        })
    }

    /// Parses wire JSON into [`PrincipalHeadRef`].
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if fields are missing or invalid.
    pub fn from_json(value: &Value) -> Result<Self, SyncError> {
        let ctx = "principal_head_ref";
        let obj = req_obj(value, ctx)?;
        Self::new_validated(
            req_str(obj, "principalType", ctx)?,
            req_non_empty_str(obj, "principalId", ctx)?,
            req_u64(obj, "version", ctx)?,
            req_u64(obj, "keyEpoch", ctx)?,
            req_non_empty_str(obj, "stateHash", ctx)?,
            req_non_empty_str(obj, "keyFingerprint", ctx)?,
        )
    }
}

/// Organization policy v2 directory descriptor stored as base64 JSON in the
/// organization policy's `encryptedPayload.ciphertext`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrganizationAuthorityDescriptor {
    /// Owning organization ID.
    pub organization_id: String,
    /// Reserved Admins group ID.
    pub admin_group_id: String,
    /// Reserved Members group ID.
    pub member_group_id: String,
    /// Canonical sorted list of active group heads in this organization.
    pub group_heads: Vec<PrincipalHeadRef>,
}

/// Current verified policy state snapshot passed into successor authoring builders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentPrincipalPolicySnapshot {
    /// Current verified head.
    pub head: PrincipalHeadRef,
    /// Current canonical base64 ML-KEM-1024 encapsulation public key.
    pub encapsulation_public_key: String,
    /// Current `encryptedPayload.ciphertext`.
    pub payload_ciphertext: String,
    /// Current projection members.
    pub projection: Vec<PrincipalProjectionEntry>,
    /// Current container grants.
    pub grants: Vec<PrincipalGrantEntry>,
    /// Current member key envelopes.
    pub member_envelopes: Vec<PrincipalMemberEnvelope>,
}

/// Signed `PutPrincipalPolicyRequest` ready for HTTP submission or journaling.
pub struct SignedPrincipalPolicyOutput {
    /// Computed head of the authored state (`stateHash` computed via `tearleads-core`).
    pub head: PrincipalHeadRef,
    /// Wire `PutPrincipalPolicyRequest` JSON object.
    pub request_json: Value,
    /// Newly generated ML-KEM-1024 secret key when key material was minted/rotated.
    pub principal_secret_key: Option<Zeroizing<Vec<u8>>>,
}

impl std::fmt::Debug for SignedPrincipalPolicyOutput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SignedPrincipalPolicyOutput")
            .field("head", &self.head)
            .field("has_secret_key", &self.principal_secret_key.is_some())
            .finish_non_exhaustive()
    }
}

/// Parsed server acknowledgement (`PrincipalPolicyMutationResponse`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalPolicyMutationAck {
    /// Server-assigned creation timestamp.
    pub created_at: String,
    /// Committed head echoed by the server.
    pub head: PrincipalHeadRef,
    /// Container mutation receipts returned alongside this policy commit.
    pub container_mutations: Vec<Value>,
}

/// Computes a member's `PrincipalProjectionEntry` with its identity-link v1 commitment.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if trust domain, user ID, or role is invalid.
pub fn build_projection_member(
    identity_trust_domain: &str,
    user_id: &str,
    role: &str,
    signing_public_key: &[u8],
    encapsulation_public_key: &[u8],
) -> Result<PrincipalProjectionEntry, SyncError> {
    if identity_trust_domain.is_empty() || user_id.is_empty() {
        return Err(SyncError::protocol(
            "identity_trust_domain and user_id must be non-empty",
        ));
    }
    if role != "admin" && role != "member" {
        return Err(SyncError::Protocol(format!("invalid member role '{role}'")));
    }
    let fp = user_identity_bundle_fingerprint(
        identity_trust_domain,
        user_id,
        signing_public_key,
        encapsulation_public_key,
    );
    Ok(PrincipalProjectionEntry {
        user_id: user_id.to_owned(),
        role: role.to_owned(),
        identity_bundle_fingerprint: fp,
    })
}

/// Encodes an [`OrganizationAuthorityDescriptor`] as canonical base64 UTF-8 JSON.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the descriptor has invalid/duplicate groups.
pub fn encode_organization_authority_descriptor(
    descriptor: &OrganizationAuthorityDescriptor,
) -> Result<String, SyncError> {
    if descriptor.organization_id.is_empty()
        || descriptor.admin_group_id.is_empty()
        || descriptor.member_group_id.is_empty()
        || descriptor.admin_group_id == descriptor.member_group_id
    {
        return Err(SyncError::protocol(
            "invalid organization authority descriptor identifiers",
        ));
    }
    let mut sorted = descriptor.group_heads.clone();
    tearleads_core::canonical::sort_stable_by(&mut sorted, |a, b| {
        compare_canonical_strings(&a.principal_id, &b.principal_id)
    });
    let mut seen = tearleads_core::canonical::StringSet::new();
    for h in &sorted {
        if h.principal_type != "group" || !seen.insert_str(h.principal_id.as_str()) {
            return Err(SyncError::protocol(
                "organization authority descriptor has invalid or duplicate group heads",
            ));
        }
    }
    if !seen.contains(descriptor.admin_group_id.as_str())
        || !seen.contains(descriptor.member_group_id.as_str())
    {
        return Err(SyncError::protocol(
            "organization authority descriptor must include Admins and Members heads",
        ));
    }
    let encoded = serde_json::to_string(&crate::json_obj! {
            "version": 2,
            "organizationId": &descriptor.organization_id,
            "adminGroupId": &descriptor.admin_group_id,
            "memberGroupId": &descriptor.member_group_id,
            "groupHeads": sorted.iter().map(PrincipalHeadRef::to_json).collect::<Vec<_>>(),
    })
    .map_err(|e| SyncError::Protocol(format!("failed to encode org descriptor: {e}")))?;
    Ok(encode_canonical_base64(encoded.as_bytes()))
}

/// Decodes and validates a base64-encoded v2 [`OrganizationAuthorityDescriptor`].
///
/// # Errors
/// Returns [`SyncError::Protocol`] if base64, JSON, exact keys, or group heads fail.
pub fn parse_organization_authority_descriptor(
    ciphertext: &str,
) -> Result<OrganizationAuthorityDescriptor, SyncError> {
    let raw = decode_canonical_base64(ciphertext).ok_or_else(|| {
        SyncError::protocol("organization authority descriptor is not valid base64")
    })?;
    let val: Value = crate::json_build::parse_json_slice(&raw)
        .map_err(|_| SyncError::protocol("organization authority descriptor is invalid JSON"))?;
    let ctx = "org_authority_descriptor";
    let obj = req_obj(&val, ctx)?;
    if obj.len() != 5 || req_u64(obj, "version", ctx)? != 2 {
        return Err(SyncError::protocol(
            "organization authority descriptor must be v2 with exact keys",
        ));
    }
    let organization_id = req_non_empty_str(obj, "organizationId", ctx)?;
    let admin_group_id = req_non_empty_str(obj, "adminGroupId", ctx)?;
    let member_group_id = req_non_empty_str(obj, "memberGroupId", ctx)?;
    if admin_group_id == member_group_id {
        return Err(SyncError::protocol(
            "adminGroupId and memberGroupId must differ",
        ));
    }
    let arr = req_array(obj, "groupHeads", ctx)?;
    let mut heads = Vec::with_capacity(arr.len());
    let mut seen = StringSet::new();
    for item in arr {
        let head_obj = req_obj(item, "org_authority_descriptor.head")?;
        if head_obj.len() != 6 {
            return Err(SyncError::protocol(
                "organization authority descriptor group head must have exact keys",
            ));
        }
        let head = PrincipalHeadRef::from_json(item)?;
        if head.principal_type != "group" || !seen.insert(head.principal_id.clone()) {
            return Err(SyncError::protocol(
                "invalid or duplicate group head in organization descriptor",
            ));
        }
        heads.push(head);
    }
    if !seen.contains(&admin_group_id) || !seen.contains(&member_group_id) {
        return Err(SyncError::protocol(
            "organization authority descriptor missing Admins or Members head",
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut heads, |a, b| {
        compare_canonical_strings(&a.principal_id, &b.principal_id)
    });
    Ok(OrganizationAuthorityDescriptor {
        organization_id,
        admin_group_id,
        member_group_id,
        group_heads: heads,
    })
}
