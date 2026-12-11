//! Encrypted custom group metadata (`group-metadata-v1`) matching
//! `packages/crypto/src/organization/groupMetadata.ts` bit-for-bit.

use serde_json::{Map, Value, json};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::hash::hkdf_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::SeedError;
use super::ordered_json::OrderedJson;

/// Canonical wire format identifier for group metadata envelopes.
pub const GROUP_METADATA_FORMAT: &str = "group-metadata-v1";

const GROUP_METADATA_HKDF_DOMAIN: &str = "tearleads.group-metadata.v1";

/// Organization container-KEK material used to encrypt and decrypt custom group
/// metadata payloads (`packages/crypto/src/organization/groupMetadata.ts::GroupMetadataKey`).
#[derive(Clone, Copy)]
pub struct GroupMetadataKey<'a> {
    /// Owning organization UUID.
    pub organization_id: &'a str,
    /// Organization root (or metadata) container ID.
    pub container_id: &'a str,
    /// Active container key epoch ID matching `key_material`.
    pub container_key_epoch_id: &'a str,
    /// 32-byte unwrapped container KEK material.
    pub key_material: &'a [u8; 32],
}

impl std::fmt::Debug for GroupMetadataKey<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GroupMetadataKey")
            .field("organization_id", &self.organization_id)
            .field("container_id", &self.container_id)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("key_material", &"[REDACTED]")
            .finish()
    }
}

/// Returns `true` when `c` matches ECMAScript
/// `/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u`
/// (Rust `char` excludes UTF-16 surrogates `\p{Cs}` by construction).
#[must_use]
pub fn is_forbidden_group_name_char(c: char) -> bool {
    matches!(
        c as u32,
        0x0000..=0x001F
            | 0x007F..=0x009F
            | 0x00AD
            | 0x034F
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x115F..=0x1160
            | 0x17B4..=0x17B5
            | 0x180B..=0x180F
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x206F
            | 0x3164
            | 0xFE00..=0xFE0F
            | 0xFEFF
            | 0xFFA0
            | 0xFFF0..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0000..=0xE0FFF
    )
}

fn validate_metadata_scope(key: &GroupMetadataKey<'_>, group_id: &str) -> Result<(), SeedError> {
    if key.organization_id.is_empty()
        || key.container_id.is_empty()
        || key.container_key_epoch_id.is_empty()
        || group_id.is_empty()
    {
        return Err(SeedError::InvalidSpec(
            "Group metadata encryption scope fields must be non-empty".to_owned(),
        ));
    }
    Ok(())
}

fn build_group_metadata_context(
    key: &GroupMetadataKey<'_>,
    group_id: &str,
) -> Result<Vec<u8>, SeedError> {
    serde_json::to_vec(&json!([
        GROUP_METADATA_HKDF_DOMAIN,
        key.organization_id,
        group_id,
        key.container_id,
        key.container_key_epoch_id,
    ]))
    .map_err(|err| SeedError::Crypto(format!("failed to encode group metadata context: {err}")))
}

fn derive_group_metadata_dek(
    key: &GroupMetadataKey<'_>,
    context: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SeedError> {
    let raw = hkdf_sha256(key.key_material, &[], context, 32)
        .map_err(|err| SeedError::Crypto(format!("group metadata HKDF failed: {err}")))?;
    let mut dek = Zeroizing::new([0_u8; 32]);
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SeedError::Crypto("group metadata HKDF did not return 32 bytes".to_owned()))?;
    *dek = arr;
    Ok(dek)
}

/// Encrypts a custom group's display name into the canonical base64
/// `group-metadata-v1` envelope matching `encryptGroupMetadata` in
/// `packages/crypto/src/organization/groupMetadata.ts`.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] when the scope or trimmed group name is
/// invalid or contains control/format/default-ignorable characters, or
/// [`SeedError::Crypto`] when HKDF, CSPRNG, or AES-256-GCM fails.
pub fn encrypt_group_metadata<C, R>(
    crypto: &C,
    rng: &mut R,
    key: &GroupMetadataKey<'_>,
    group_id: &str,
    name: &str,
) -> Result<String, SeedError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_metadata_scope(key, group_id)?;
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.chars().any(is_forbidden_group_name_char) {
        return Err(SeedError::InvalidSpec(
            "Group metadata name is invalid".to_owned(),
        ));
    }
    let context = build_group_metadata_context(key, group_id)?;
    let dek = derive_group_metadata_dek(key, &context)?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)
        .map_err(|err| SeedError::Crypto(format!("group metadata IV generation failed: {err}")))?;
    let plaintext = serde_json::to_vec(&json!({ "name": trimmed }))
        .map_err(|err| SeedError::Crypto(format!("failed to serialize group name: {err}")))?;
    let ciphertext = crypto
        .aes_256_gcm_seal(&*dek, &iv, &context, &plaintext)
        .map_err(|err| SeedError::Crypto(format!("group metadata AES-GCM seal failed: {err}")))?;
    let envelope = OrderedJson::Object(vec![
        (
            "format".to_owned(),
            OrderedJson::String(GROUP_METADATA_FORMAT.to_owned()),
        ),
        (
            "organizationId".to_owned(),
            OrderedJson::String(key.organization_id.to_owned()),
        ),
        (
            "groupId".to_owned(),
            OrderedJson::String(group_id.to_owned()),
        ),
        (
            "containerId".to_owned(),
            OrderedJson::String(key.container_id.to_owned()),
        ),
        (
            "containerKeyEpochId".to_owned(),
            OrderedJson::String(key.container_key_epoch_id.to_owned()),
        ),
        (
            "iv".to_owned(),
            OrderedJson::String(encode_canonical_base64(&iv)),
        ),
        (
            "ciphertext".to_owned(),
            OrderedJson::String(encode_canonical_base64(&ciphertext)),
        ),
    ]);
    Ok(encode_canonical_base64(
        envelope.to_json_string().as_bytes(),
    ))
}

fn read_non_empty_field<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a str, SeedError> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SeedError::Crypto("Encrypted group metadata is invalid".to_owned()))
}

/// Decrypts and verifies a base64 `group-metadata-v1` envelope matching
/// `decryptGroupMetadata` in `packages/crypto/src/organization/groupMetadata.ts`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] or [`SeedError::InvalidSpec`] on malformed
/// envelope, scope mismatch, AEAD authentication failure, or invalid name.
pub fn decrypt_group_metadata<C>(
    crypto: &C,
    key: &GroupMetadataKey<'_>,
    group_id: &str,
    payload: &str,
) -> Result<String, SeedError>
where
    C: BulkCryptoPort + ?Sized,
{
    validate_metadata_scope(key, group_id)?;
    let raw_bytes = decode_canonical_base64(payload)
        .ok_or_else(|| SeedError::Crypto("invalid group metadata base64".to_owned()))?;
    let raw_str = std::str::from_utf8(&raw_bytes)
        .map_err(|err| SeedError::Crypto(format!("invalid group metadata UTF-8: {err}")))?;
    let val: Value = serde_json::from_str(raw_str)
        .map_err(|err| SeedError::Crypto(format!("invalid group metadata JSON: {err}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| SeedError::Crypto("Group metadata format is invalid".to_owned()))?;
    if obj.get("format").and_then(Value::as_str) != Some(GROUP_METADATA_FORMAT) {
        return Err(SeedError::Crypto(
            "Group metadata format is invalid".to_owned(),
        ));
    }
    if obj.contains_key("role") {
        return Err(SeedError::Crypto(
            "Group metadata scope does not match".to_owned(),
        ));
    }
    if obj.len() != 7 {
        return Err(SeedError::Crypto(
            "Encrypted group metadata is invalid".to_owned(),
        ));
    }
    let org_id = read_non_empty_field(obj, "organizationId")?;
    let grp_id = read_non_empty_field(obj, "groupId")?;
    let ctr_id = read_non_empty_field(obj, "containerId")?;
    let epoch_id = read_non_empty_field(obj, "containerKeyEpochId")?;
    let iv_b64 = read_non_empty_field(obj, "iv")?;
    let ct_b64 = read_non_empty_field(obj, "ciphertext")?;
    if org_id != key.organization_id
        || grp_id != group_id
        || ctr_id != key.container_id
        || epoch_id != key.container_key_epoch_id
    {
        return Err(SeedError::Crypto(
            "Group metadata scope does not match".to_owned(),
        ));
    }
    let iv = decode_canonical_base64(iv_b64)
        .ok_or_else(|| SeedError::Crypto("Encrypted group metadata is invalid".to_owned()))?;
    let ciphertext = decode_canonical_base64(ct_b64)
        .ok_or_else(|| SeedError::Crypto("Encrypted group metadata is invalid".to_owned()))?;
    if iv.len() != 12 || ciphertext.len() < 16 {
        return Err(SeedError::Crypto(
            "Encrypted group metadata is invalid".to_owned(),
        ));
    }
    let context = build_group_metadata_context(key, group_id)?;
    let dek = derive_group_metadata_dek(key, &context)?;
    let plaintext = crypto
        .aes_256_gcm_open(&*dek, &iv, &context, &ciphertext)
        .map_err(|err| SeedError::Crypto(format!("group metadata decryption failed: {err}")))?;
    let plain_str = std::str::from_utf8(&plaintext)
        .map_err(|err| SeedError::Crypto(format!("invalid decrypted group metadata: {err}")))?;
    let plain_val: Value = serde_json::from_str(plain_str).map_err(|err| {
        SeedError::Crypto(format!("invalid decrypted group metadata JSON: {err}"))
    })?;
    let name = plain_val
        .as_object()
        .and_then(|m| m.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.chars().any(is_forbidden_group_name_char))
        .ok_or_else(|| SeedError::InvalidSpec("Group metadata name is invalid".to_owned()))?;
    Ok(name.to_owned())
}
