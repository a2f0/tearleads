//! Group names: sealed under the organization metadata container's key into a
//! `group-metadata-v1` payload, and read back from a verified group policy.
//!
//! The payload is bit-for-bit what
//! `packages/crypto/src/organization/groupMetadata.ts` writes and reads.

use serde_json::{Map, Value};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::hkdf_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::metadata_container::VerifiedMetadataContainer;
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_directory::GroupRole;
use super::policy_snapshot::parse_snapshot_from_summary;
use crate::sync::SyncError;
use crate::sync::mutations::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};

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

/// What a group's signed payload says about its name.
enum GroupMetadata<'a> {
    /// A built-in group, named by its role.
    Builtin(GroupRole, &'static str),
    /// A custom group, whose name only holders of the container key read.
    Sealed(SealedGroupName<'a>),
}

struct SealedGroupName<'a> {
    container_id: &'a str,
    container_key_epoch_id: &'a str,
    iv: Vec<u8>,
    ciphertext: Vec<u8>,
}

fn invalid() -> SyncError {
    SyncError::protocol("Encrypted group metadata is invalid")
}

fn invalid_name() -> SyncError {
    SyncError::protocol(
        "Group names must be non-empty and contain no control, format, or surrogate characters",
    )
}

fn scope_mismatch() -> SyncError {
    SyncError::protocol("Group metadata scope does not match its signed group")
}

/// ECMAScript's `/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u`, as
/// inclusive ranges. A Rust `char` is never a surrogate (`\p{Cs}`).
const FORBIDDEN_NAME_CHARS: [(u32, u32); 27] = [
    (0x0000, 0x001F),
    (0x007F, 0x009F),
    (0x00AD, 0x00AD),
    (0x034F, 0x034F),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x206F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
];

/// Whether a group name may not contain `c`.
#[must_use]
pub fn is_forbidden_group_name_char(c: char) -> bool {
    FORBIDDEN_NAME_CHARS
        .iter()
        .any(|&(first, last)| (first..=last).contains(&u32::from(c)))
}

/// `String.prototype.trim`: unlike [`str::trim`] it strips U+FEFF and keeps
/// U+0085, so a name is accepted or refused as TypeScript would.
#[must_use]
pub fn trimmed_group_name(name: &str) -> &str {
    name.trim_matches(|c: char| c == '\u{FEFF}' || (c.is_whitespace() && c != '\u{85}'))
}

fn is_valid_name(name: &str) -> bool {
    !trimmed_group_name(name).is_empty() && !name.chars().any(is_forbidden_group_name_char)
}

fn encryption_context(key: &GroupMetadataKey<'_>, group_id: &str) -> Result<Vec<u8>, SyncError> {
    if [
        key.organization_id,
        key.container_id,
        key.container_key_epoch_id,
        group_id,
    ]
    .contains(&"")
    {
        return Err(SyncError::protocol(
            "Group metadata encryption scope fields must be non-empty",
        ));
    }
    Ok(crate::json_arr![
        GROUP_METADATA_HKDF_DOMAIN,
        key.organization_id,
        group_id,
        key.container_id,
        key.container_key_epoch_id
    ]
    .to_string()
    .into_bytes())
}

fn derive_group_metadata_dek(
    key: &GroupMetadataKey<'_>,
    context: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let derived = hkdf_sha256(key.key_material, &[], context, 32)
        .map_err(|err| SyncError::Crypto(format!("group metadata HKDF failed: {err}")))?;
    let mut dek = Zeroizing::new([0_u8; 32]);
    dek.copy_from_slice(derived.get(..32).ok_or_else(invalid)?);
    Ok(dek)
}

/// Encrypts a custom group's display name into the canonical base64
/// `group-metadata-v1` envelope matching `encryptGroupMetadata` in
/// `packages/crypto/src/organization/groupMetadata.ts`.
///
/// # Errors
/// Returns [`SyncError`] when the scope or trimmed group name is invalid or
/// contains control/format/default-ignorable characters, or when HKDF, CSPRNG,
/// or AES-256-GCM fails.
pub fn encrypt_group_metadata<C, R>(
    crypto: &C,
    rng: &mut R,
    key: &GroupMetadataKey<'_>,
    group_id: &str,
    name: &str,
) -> Result<String, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let context = encryption_context(key, group_id)?;
    let trimmed = trimmed_group_name(name);
    if !is_valid_name(trimmed) {
        return Err(invalid_name());
    }
    let dek = derive_group_metadata_dek(key, &context)?;
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)
        .map_err(|err| SyncError::Crypto(format!("group metadata IV generation failed: {err}")))?;
    let plaintext = Zeroizing::new(crate::json_obj! { "name": trimmed }.to_string());
    let ciphertext = crypto
        .aes_256_gcm_seal(&*dek, &iv, &context, plaintext.as_bytes())
        .map_err(|err| SyncError::Crypto(format!("group metadata AES-GCM seal failed: {err}")))?;
    let fields = [
        ("format", GROUP_METADATA_FORMAT),
        ("organizationId", key.organization_id),
        ("groupId", group_id),
        ("containerId", key.container_id),
        ("containerKeyEpochId", key.container_key_epoch_id),
        ("iv", &encode_canonical_base64(&iv)),
        ("ciphertext", &encode_canonical_base64(&ciphertext)),
    ]
    .map(|(field, value)| {
        format!(
            "{}:{}",
            serde_json::Value::from(field),
            serde_json::Value::from(value)
        )
    })
    .join(",");
    Ok(encode_canonical_base64(format!("{{{fields}}}").as_bytes()))
}

fn read_non_empty_field<'a>(
    obj: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a str, SyncError> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)
}

fn decode_payload(payload: &str) -> Result<Map<String, Value>, SyncError> {
    let value = decode_canonical_base64(payload)
        .and_then(|bytes| crate::json_build::parse_json_slice(&bytes).ok())
        .ok_or_else(invalid)?;
    match value {
        Value::Object(obj) => Ok(obj),
        _ => Err(invalid()),
    }
}

fn builtin_role(obj: &Map<String, Value>) -> Option<(GroupRole, &'static str)> {
    if obj.get("format").and_then(Value::as_str) != Some(GROUP_METADATA_FORMAT) || obj.len() != 2 {
        return None;
    }
    match obj.get("role").and_then(Value::as_str) {
        Some("admins") => Some((GroupRole::Admins, "Admins")),
        Some("members") => Some((GroupRole::Members, "Members")),
        _ => None,
    }
}

/// Reads what `payload` says about the name of `group_id`.
fn read_group_metadata<'a>(
    obj: &'a Map<String, Value>,
    organization_id: &str,
    group_id: &str,
) -> Result<GroupMetadata<'a>, SyncError> {
    if obj.get("format").and_then(Value::as_str) != Some(GROUP_METADATA_FORMAT) {
        return Err(invalid());
    }
    if let Some((role, name)) = builtin_role(obj) {
        return Ok(GroupMetadata::Builtin(role, name));
    }
    if obj.len() != 7 || obj.contains_key("role") {
        return Err(invalid());
    }
    let bytes =
        |field| decode_canonical_base64(read_non_empty_field(obj, field)?).ok_or_else(invalid);
    let owner = read_non_empty_field(obj, "organizationId")?;
    let group = read_non_empty_field(obj, "groupId")?;
    let sealed = SealedGroupName {
        container_id: read_non_empty_field(obj, "containerId")?,
        container_key_epoch_id: read_non_empty_field(obj, "containerKeyEpochId")?,
        iv: bytes("iv")?,
        ciphertext: bytes("ciphertext")?,
    };
    if sealed.iv.len() != 12 || sealed.ciphertext.len() < 16 {
        return Err(invalid());
    }
    if owner != organization_id || group != group_id {
        return Err(scope_mismatch());
    }
    Ok(GroupMetadata::Sealed(sealed))
}

fn open_sealed_name<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    key: &GroupMetadataKey<'_>,
    group_id: &str,
    sealed: &SealedGroupName<'_>,
) -> Result<String, SyncError> {
    let context = encryption_context(key, group_id)?;
    if sealed.container_id != key.container_id
        || sealed.container_key_epoch_id != key.container_key_epoch_id
    {
        return Err(scope_mismatch());
    }
    let dek = derive_group_metadata_dek(key, &context)?;
    let plaintext = Zeroizing::new(
        crypto
            .aes_256_gcm_open(&*dek, &sealed.iv, &context, &sealed.ciphertext)
            .map_err(|err| SyncError::Crypto(format!("group metadata decryption failed: {err}")))?,
    );
    crate::json_build::parse_json_slice(&plaintext)
        .ok()
        .as_ref()
        .and_then(|value| value.get("name"))
        .and_then(Value::as_str)
        .filter(|name| is_valid_name(name))
        .map(str::to_owned)
        .ok_or_else(invalid_name)
}

/// Decrypts and verifies a base64 `group-metadata-v1` envelope matching
/// `decryptGroupMetadata` in `packages/crypto/src/organization/groupMetadata.ts`.
///
/// # Errors
/// Returns [`SyncError`] on a malformed envelope, scope mismatch, AEAD
/// authentication failure, or invalid name.
pub fn decrypt_group_metadata<C>(
    crypto: &C,
    key: &GroupMetadataKey<'_>,
    group_id: &str,
    payload: &str,
) -> Result<String, SyncError>
where
    C: BulkCryptoPort + ?Sized,
{
    let payload = decode_payload(payload)?;
    match read_group_metadata(&payload, key.organization_id, group_id)? {
        GroupMetadata::Sealed(sealed) => open_sealed_name(crypto, key, group_id, &sealed),
        GroupMetadata::Builtin(_, _) => Err(scope_mismatch()),
    }
}

/// The current key of the container that `container` ends at, from the `keks`
/// it opened.
pub(crate) fn current_group_metadata_key<'a>(
    organization_id: &'a str,
    container: &'a VerifiedMetadataContainer,
    keks: &'a StringMap<Zeroizing<[u8; 32]>>,
) -> Result<GroupMetadataKey<'a>, SyncError> {
    container
        .as_value()
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|entries| entries.last()?.as_object())
        .and_then(|leaf| {
            let container_key_epoch_id = leaf.get("containerKeyEpochId")?.as_str()?;
            Some(GroupMetadataKey {
                organization_id,
                container_id: leaf.get("containerId")?.as_str()?,
                container_key_epoch_id,
                key_material: keks.get(container_key_epoch_id)?,
            })
        })
        .ok_or_else(|| SyncError::protocol("Group metadata container key is unavailable"))
}

/// Seals a new group's name under the current key of the verified metadata
/// `container` that `caller_keys` open.
///
/// # Errors
/// Returns [`SyncError`] if the keys do not open the container, or the name is
/// not valid.
pub fn seal_group_name<C, R>(
    crypto: &C,
    rng: &mut R,
    organization_id: &str,
    group_id: &str,
    name: &str,
    container: &VerifiedMetadataContainer,
    caller_keys: &CallerUnwrapKeys,
) -> Result<String, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let keks = unwrap_container_kek_path_for_mutation(
        crypto,
        crate::sync::mutations::ContainerProjectionWire::from_wire(container.as_value()),
        caller_keys,
        &StringMap::new(),
    )?;
    let key = current_group_metadata_key(organization_id, container, &keks)?;
    encrypt_group_metadata(crypto, rng, &key, group_id, name)
}

/// Why the name in a verified group policy did not open.
#[derive(Debug)]
pub enum GroupNameFailure {
    /// The policy and the key are here, and hold no name for this group. Trying again
    /// with the same policy changes nothing.
    Unreadable(SyncError),
    /// The key is not here, or could not be asked for.
    Missing(SyncError),
}

/// The name in a verified group policy. A custom group's is sealed under one of
/// the keys that `open_container` returns for the container it is given; a built-in
/// group needs none, and is accepted only when `expected_role` matches the verified
/// role from the organization's policy.
///
/// # Errors
/// Returns [`GroupNameFailure::Missing`] if `open_container` fails or has not the key
/// that the name is sealed under, and [`GroupNameFailure::Unreadable`] if the payload
/// was sealed for another organization or group, disagrees with `expected_role`, or
/// holds no valid name.
pub fn open_group_name<C, K>(
    crypto: &C,
    summary: &VerifiedPrincipalHistorySummary,
    organization_id: &str,
    expected_role: GroupRole,
    open_container: K,
) -> Result<String, GroupNameFailure>
where
    C: BulkCryptoPort + ?Sized,
    K: FnOnce(&str) -> Result<StringMap<Zeroizing<[u8; 32]>>, SyncError>,
{
    let mut open_once = Some(open_container);
    open_group_name_dyn(
        crypto,
        summary,
        organization_id,
        expected_role,
        &mut |container_id| {
            open_once
                .take()
                .ok_or_else(|| SyncError::protocol("group container opener invoked twice"))?(
                container_id,
            )
        },
    )
}

type ContainerKeyOpener<'a> =
    dyn FnMut(&str) -> Result<StringMap<Zeroizing<[u8; 32]>>, SyncError> + 'a;

#[inline(never)]
fn open_group_name_dyn<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    summary: &VerifiedPrincipalHistorySummary,
    organization_id: &str,
    expected_role: GroupRole,
    open_container: &mut ContainerKeyOpener<'_>,
) -> Result<String, GroupNameFailure> {
    use GroupNameFailure::{Missing, Unreadable};
    let snapshot = parse_snapshot_from_summary(summary).map_err(Unreadable)?;
    let payload = decode_payload(&snapshot.payload_ciphertext).map_err(Unreadable)?;
    let group_id = &snapshot.head.principal_id;
    let metadata = read_group_metadata(&payload, organization_id, group_id).map_err(Unreadable)?;
    let sealed = match (expected_role, metadata) {
        (expected, GroupMetadata::Builtin(claimed, name)) if expected == claimed => {
            return Ok(name.to_owned());
        }
        (GroupRole::Custom, GroupMetadata::Sealed(sealed)) => sealed,
        _ => return Err(Unreadable(scope_mismatch())),
    };
    let keks = open_container(sealed.container_id).map_err(Missing)?;
    let key = GroupMetadataKey {
        organization_id,
        container_id: sealed.container_id,
        container_key_epoch_id: sealed.container_key_epoch_id,
        key_material: keks.get(sealed.container_key_epoch_id).ok_or_else(|| {
            Missing(SyncError::ContainerKekTargetUnreachable {
                container_id: sealed.container_id.to_owned(),
            })
        })?,
    };
    open_sealed_name(crypto, &key, group_id, &sealed).map_err(Unreadable)
}
