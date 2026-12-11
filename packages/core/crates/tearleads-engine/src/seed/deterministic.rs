//! Deterministic seed identifiers, member/collaborator recovery keys,
//! stable document UUIDs, and container system slot derivations matching
//! `@tearleads/app-domain`, `@tearleads/client-sdk`, and `@tearleads/crypto`
//! bit-for-bit.

use std::collections::BTreeSet;

use tearleads_core::hash::{hkdf_sha256, hmac_sha256, sha256_bytes};
use tearleads_core::identity::seed_phrase_from_entropy;
use zeroize::Zeroizing;

use crate::sync::hex_lower;

use super::SeedError;

/// HMAC domain namespace for Continuity seeded documents and folders.
pub const CONTINUITY_NAMESPACE: &str = "tearleads.continuity";

/// HMAC domain namespace for `seed-sync-refusals` folders, documents, and intents.
pub const SYNC_REFUSALS_NAMESPACE: &str = "tearleads.sync-refusals";

/// HKDF-SHA256 salt isolating Continuity roster member recovery keys from
/// container system slots (`seedRoster.ts::MEMBER_KEY_SALT`).
pub const MEMBER_RECOVERY_KEY_SALT: &str = "tearleads.continuity/member-recovery-key/v1";

/// HKDF-SHA256 salt for the derived read-only collaborator in `seed-sync-refusals`
/// (`seedSyncRefusalsCollaborator.ts::COLLABORATOR_KEY_SALT`).
pub const COLLABORATOR_RECOVERY_KEY_SALT: &str =
    "tearleads.sync-refusals/collaborator-recovery-key/v1";

/// Fixed 16-byte namespace for `deriveStableDocumentId` (`stableDocumentId.ts`).
pub const STABLE_DOCUMENT_ID_NAMESPACE_BYTES: [u8; 16] = [
    0x7a, 0x1c, 0x94, 0xe0, 0x5b, 0x63, 0x4e, 0x11, 0x9f, 0x2d, 0xa8, 0x74, 0x36, 0xc1, 0x0e, 0x52,
];

/// Organization Trash system container namespace (`ORGANIZATION_TRASH_SLOT_NAMESPACE`).
pub const ORGANIZATION_TRASH_SLOT_NAMESPACE: &str = "tearleads.organization-trash";

/// Organization Roster Profiles system container namespace.
pub const ORGANIZATION_ROSTER_PROFILES_SLOT_NAMESPACE: &str =
    "tearleads.organization-roster-profiles";

/// Contacts system container display name.
pub const CONTACTS_CONTAINER_NAME: &str = "Contacts";

/// Contacts system container icon slug.
pub const CONTACTS_CONTAINER_ICON: &str = "theme:address-book";

/// Trash system container display name.
pub const TRASH_CONTAINER_NAME: &str = "Trash";

/// Trash system container icon slug.
pub const TRASH_CONTAINER_ICON: &str = "theme:trash";

/// Lowercase 64-character hex SHA-256 digest of raw bytes (`seedDigest`).
#[must_use]
pub fn seed_digest_bytes(bytes: &[u8]) -> String {
    hex_lower(&sha256_bytes(bytes))
}

/// Lowercase 64-character hex SHA-256 digest of UTF-8 text (`seedDigest`).
#[must_use]
pub fn seed_digest_str(text: &str) -> String {
    seed_digest_bytes(text.as_bytes())
}

/// Deterministic HMAC-SHA256 hex ID scoped to `(signing_private_key, namespace, key)`
/// matching `deriveSeedLocalId`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn derive_seed_local_id(
    signing_private_key: &[u8],
    namespace: &str,
    key: &str,
) -> Result<String, SeedError> {
    let msg = format!("{namespace}/{key}");
    let tag = hmac_sha256(signing_private_key, msg.as_bytes())
        .map_err(|err| SeedError::Crypto(err.to_string()))?;
    Ok(hex_lower(tag.as_slice()))
}

/// Deterministic RFC 4122 UUID v4-shaped identifier derived from
/// `HMAC-SHA256(signing_private_key, "{namespace}/{key}")[..16]`
/// matching `deriveSeedUuid`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn derive_seed_uuid(
    signing_private_key: &[u8],
    namespace: &str,
    key: &str,
) -> Result<String, SeedError> {
    let msg = format!("{namespace}/{key}");
    let tag = hmac_sha256(signing_private_key, msg.as_bytes())
        .map_err(|err| SeedError::Crypto(err.to_string()))?;
    let mut bytes = [0_u8; 16];
    let prefix = tag
        .get(..16)
        .ok_or_else(|| SeedError::Crypto("HMAC-SHA256 digest shorter than 16 bytes".to_owned()))?;
    bytes.copy_from_slice(prefix);
    Ok(format_uuid_v4_shaped(bytes))
}

/// Deterministic Continuity document `localId` matching `seedLocalId`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn seed_local_id(
    signing_private_key: &[u8],
    root_id: &str,
    dataset_sha256: &str,
    key: &str,
) -> Result<String, SeedError> {
    derive_seed_local_id(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{root_id}/{dataset_sha256}/{key}"),
    )
}

/// Deterministic Continuity folder UUID matching `seedFolderId`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn seed_folder_id(
    signing_private_key: &[u8],
    parent_id: &str,
    name: &str,
) -> Result<String, SeedError> {
    derive_seed_uuid(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{parent_id}/folder/{name}"),
    )
}

/// Deterministic UUID for a Continuity-seeded system container (e.g. `"contacts"`),
/// derived under a dedicated `/system/` namespace so it can never collide with a
/// user-declared top-level folder of the same display name.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn seed_system_container_id(
    signing_private_key: &[u8],
    root_id: &str,
    system_name: &str,
) -> Result<String, SeedError> {
    derive_seed_uuid(
        signing_private_key,
        CONTINUITY_NAMESPACE,
        &format!("{root_id}/system/{system_name}"),
    )
}

/// Deterministic 24-word BIP-39 recovery key derived via HKDF-SHA256 from
/// `(owner_signing_private_key, salt, subject_id)` matching `deriveSeedRecoveryKey`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HKDF or BIP-39 encoding fails.
pub fn derive_seed_recovery_key(
    owner_signing_private_key: &[u8],
    salt: &str,
    subject_id: &str,
) -> Result<Zeroizing<String>, SeedError> {
    let entropy = hkdf_sha256(
        owner_signing_private_key,
        salt.as_bytes(),
        subject_id.as_bytes(),
        32,
    )
    .map_err(|err| SeedError::Crypto(err.to_string()))?;
    seed_phrase_from_entropy(entropy.as_slice()).map_err(|err| SeedError::Crypto(err.to_string()))
}

/// Deterministic 24-word recovery key for a Continuity roster member
/// matching `memberRecoveryKey`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if derivation fails.
pub fn derive_member_recovery_key(
    owner_signing_private_key: &[u8],
    contact_id: &str,
) -> Result<Zeroizing<String>, SeedError> {
    derive_seed_recovery_key(
        owner_signing_private_key,
        MEMBER_RECOVERY_KEY_SALT,
        contact_id,
    )
}

/// Deterministic 24-word recovery key for the `seed-sync-refusals` read-only
/// collaborator account.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if derivation fails.
pub fn derive_collaborator_recovery_key(
    owner_signing_private_key: &[u8],
) -> Result<Zeroizing<String>, SeedError> {
    derive_seed_recovery_key(
        owner_signing_private_key,
        COLLABORATOR_RECOVERY_KEY_SALT,
        "readonly-collaborator",
    )
}

/// Derives a stable RFC 4122 v4-shaped UUID from a 16-byte namespace and name
/// using SHA-1 (`SHA-1(namespace || name)[..16]` with version=4 and RFC 4122
/// variant bits), matching `deriveStableUuidV4Shaped` in `stableUuid.ts`.
#[must_use]
pub fn derive_stable_uuid_v4_shaped(namespace: &[u8; 16], name: &str) -> String {
    let mut input = Vec::with_capacity(16 + name.len());
    input.extend_from_slice(namespace);
    input.extend_from_slice(name.as_bytes());
    let digest = sha1_bytes(&input);
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    format_uuid_v4_shaped(bytes)
}

/// Derives the stable remote `documentId` from `local_id`, matching
/// `deriveStableDocumentId` in `packages/client-sdk/src/data/documents/shared/stableDocumentId.ts`.
#[must_use]
pub fn derive_stable_document_id(local_id: &str) -> String {
    derive_stable_uuid_v4_shaped(&STABLE_DOCUMENT_ID_NAMESPACE_BYTES, local_id)
}

/// Derives a `sys_v1_<43 base64url chars>` user system container slot via
/// HMAC-SHA256, matching `deriveContainerSystemSlot` in `systemSlot.ts`.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if JSON formatting or HMAC fails.
pub fn derive_container_system_slot(
    namespace: &str,
    projector_id: Option<&str>,
    slot_id: &str,
    version: u32,
    secret_key: &[u8],
) -> Result<String, SeedError> {
    let label = format!(
        "{{\"namespace\":{},\"projectorId\":{},\"slotId\":{},\"version\":{version}}}",
        serde_json::to_string(namespace)
            .map_err(|err| SeedError::Crypto(format!("failed to encode namespace: {err}")))?,
        match projector_id {
            Some(pid) => serde_json::to_string(pid)
                .map_err(|err| SeedError::Crypto(format!("failed to encode projectorId: {err}")))?,
            None => "null".to_owned(),
        },
        serde_json::to_string(slot_id)
            .map_err(|err| SeedError::Crypto(format!("failed to encode slotId: {err}")))?,
    );
    let tag = hmac_sha256(secret_key, label.as_bytes())
        .map_err(|err| SeedError::Crypto(err.to_string()))?;
    Ok(format_container_system_slot(&tag))
}

/// Derives the v1 Contacts system container slot from the root signing private key.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn derive_contacts_system_slot_v1(signing_private_key: &[u8]) -> Result<String, SeedError> {
    derive_container_system_slot(
        "tearleads.contacts",
        Some("contact"),
        "contacts",
        1,
        signing_private_key,
    )
}

/// Derives the v2 Contacts system container slot from the epoch-1 user
/// encryption secret key.
///
/// # Errors
/// Returns [`SeedError::Crypto`] if HMAC fails.
pub fn derive_contacts_system_slot_v2(
    epoch1_user_encryption_secret_key: &[u8],
) -> Result<String, SeedError> {
    derive_container_system_slot(
        "tearleads.contacts",
        Some("contact"),
        "contacts",
        2,
        epoch1_user_encryption_secret_key,
    )
}

/// Derives an organization-scoped system container slot (`deriveOrganizationSystemSlot`).
#[must_use]
pub fn derive_organization_system_slot(namespace: &str, organization_id: &str) -> String {
    let ns_json = serde_json::to_string(namespace).unwrap_or_else(|_| "\"\"".to_owned());
    let org_json = serde_json::to_string(organization_id).unwrap_or_else(|_| "\"\"".to_owned());
    let label = format!("{{\"namespace\":{ns_json},\"organizationId\":{org_json},\"version\":1}}");
    format_container_system_slot(&sha256_bytes(label.as_bytes()))
}

/// Derives the organization Trash system container slot (`deriveOrganizationTrashSystemSlot`).
#[must_use]
pub fn derive_organization_trash_system_slot(organization_id: &str) -> String {
    derive_organization_system_slot(ORGANIZATION_TRASH_SLOT_NAMESPACE, organization_id)
}

/// Derives the organization Roster Profiles system container slot
/// (`organizationRosterProfileContainerSystemSlot`).
#[must_use]
pub fn derive_organization_roster_profile_system_slot(organization_id: &str) -> String {
    derive_organization_system_slot(ORGANIZATION_ROSTER_PROFILES_SLOT_NAMESPACE, organization_id)
}

/// Returns `name`, or `name (2)`, `name (3)`, ... when `sibling_names` already
/// contains it, matching `uniqueFolderName` in `folderTree.ts`.
#[must_use]
pub fn unique_folder_name(name: &str, sibling_names: &BTreeSet<String>) -> String {
    if !sibling_names.contains(name) {
        return name.to_owned();
    }
    let mut suffix: u64 = 2;
    loop {
        let candidate = format!("{name} ({suffix})");
        if !sibling_names.contains(&candidate) {
            return candidate;
        }
        suffix = suffix.saturating_add(1);
    }
}

fn format_uuid_v4_shaped(mut bytes: [u8; 16]) -> String {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = hex_lower(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        hex.get(0..8).unwrap_or_default(),
        hex.get(8..12).unwrap_or_default(),
        hex.get(12..16).unwrap_or_default(),
        hex.get(16..20).unwrap_or_default(),
        hex.get(20..32).unwrap_or_default(),
    )
}

const fn base64url_char(sextet: u8) -> char {
    match sextet & 0x3f {
        v @ 0..=25 => (b'A' + v) as char,
        v @ 26..=51 => (b'a' + (v - 26)) as char,
        v @ 52..=61 => (b'0' + (v - 52)) as char,
        62 => '-',
        _ => '_',
    }
}

fn format_container_system_slot(digest: &[u8; 32]) -> String {
    let mut slot = String::with_capacity(7 + 43);
    slot.push_str("sys_v1_");
    let (triples, tail) = digest.as_chunks::<3>();
    for &[a, b, c] in triples {
        slot.push(base64url_char(a >> 2));
        slot.push(base64url_char(((a & 0x03) << 4) | (b >> 4)));
        slot.push(base64url_char(((b & 0x0f) << 2) | (c >> 6)));
        slot.push(base64url_char(c & 0x3f));
    }
    if let [a, b] = *tail {
        slot.push(base64url_char(a >> 2));
        slot.push(base64url_char(((a & 0x03) << 4) | (b >> 4)));
        slot.push(base64url_char((b & 0x0f) << 2));
    }
    slot
}

/// Pure FIPS 180-4 / RFC 3174 SHA-1 used exclusively for RFC 4122 v5-style
/// deterministic `deriveStableDocumentId` parity with `stableUuid.ts`.
pub(crate) fn sha1_bytes(input: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let (blocks, _) = padded.as_chunks::<64>();
    for block in blocks {
        let mut schedule = [0_u32; 80];
        let (words, _) = block.as_chunks::<4>();
        for (dst, src) in schedule.iter_mut().take(16).zip(words.iter()) {
            *dst = u32::from_be_bytes(*src);
        }
        for idx in 16..80 {
            let mixed = schedule.get(idx - 3).copied().unwrap_or(0)
                ^ schedule.get(idx - 8).copied().unwrap_or(0)
                ^ schedule.get(idx - 14).copied().unwrap_or(0)
                ^ schedule.get(idx - 16).copied().unwrap_or(0);
            if let Some(slot) = schedule.get_mut(idx) {
                *slot = mixed.rotate_left(1);
            }
        }

        let (mut aa, mut bb, mut cc, mut dd, mut ee) = (h0, h1, h2, h3, h4);
        for (round, &word) in schedule.iter().enumerate() {
            let (round_f, round_k) = match round {
                0..=19 => ((bb & cc) | ((!bb) & dd), 0x5A82_7999_u32),
                20..=39 => (bb ^ cc ^ dd, 0x6ED9_EBA1_u32),
                40..=59 => ((bb & cc) | (bb & dd) | (cc & dd), 0x8F1B_BCDC_u32),
                _ => (bb ^ cc ^ dd, 0xCA62_C1D6_u32),
            };
            let temp = aa
                .rotate_left(5)
                .wrapping_add(round_f)
                .wrapping_add(ee)
                .wrapping_add(round_k)
                .wrapping_add(word);
            ee = dd;
            dd = cc;
            cc = bb.rotate_left(30);
            bb = aa;
            aa = temp;
        }
        h0 = h0.wrapping_add(aa);
        h1 = h1.wrapping_add(bb);
        h2 = h2.wrapping_add(cc);
        h3 = h3.wrapping_add(dd);
        h4 = h4.wrapping_add(ee);
    }

    let mut out = [0_u8; 20];
    let state = [h0, h1, h2, h3, h4];
    for (chunk, word) in out.as_chunks_mut::<4>().0.iter_mut().zip(state.iter()) {
        *chunk = word.to_be_bytes();
    }
    out
}
