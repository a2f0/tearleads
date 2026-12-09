//! Identity index codec, label validation, and HKDF local storage key
//! derivation matching `packages/cli/src/{identityIndex,storage/storageKeys}.ts`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_core::hash::hkdf_sha256;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::error::HostError;
use crate::targets::{TargetName, is_signing_fingerprint};

/// HKDF salt shared with `packages/cli/src/storage/storageKeys.ts`.
pub const STORAGE_KEY_HKDF_SALT: &str = "tearleads.cli.local-storage.hkdf-salt.v1";

const MAX_IDENTITY_LABEL_LENGTH: usize = 64;

/// Purpose label for HKDF-SHA-256 local store keys (`storageKeys.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageKeyPurpose {
    /// 32-byte `ChaCha20` `SQLite3MultipleCiphers` key.
    Sqlite,
    /// 32-byte encrypted blob store AES-256-GCM key.
    Blobs,
    /// 32-byte HMAC-SHA-256 key deriving opaque blob filenames.
    BlobNames,
    /// 32-byte principal-history store key.
    PrincipalHistory,
}

impl StorageKeyPurpose {
    /// Canonical wire/info purpose label matching `storageKeys.ts`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite",
            Self::Blobs => "blobs",
            Self::BlobNames => "blob-names",
            Self::PrincipalHistory => "principal-history",
        }
    }
}

/// Derives a 32-byte purpose-scoped local storage key via HKDF-SHA-256,
/// byte-identical to `packages/cli/src/storage/storageKeys.ts`.
///
/// # Errors
/// Returns [`HostError::Core`] on HKDF expansion failure.
pub fn derive_storage_key(
    signing_private_key: &[u8],
    purpose: StorageKeyPurpose,
    target: TargetName,
) -> Result<Zeroizing<[u8; 32]>, HostError> {
    let info = format!(
        "tearleads.cli.local-storage.{}-key.v1:{}",
        purpose.as_str(),
        target.as_str()
    );
    let derived = hkdf_sha256(
        signing_private_key,
        STORAGE_KEY_HKDF_SALT.as_bytes(),
        info.as_bytes(),
        32,
    )?;
    let arr: [u8; 32] = derived
        .as_slice()
        .try_into()
        .map_err(|_| HostError::InvalidInput("HKDF output length mismatch".to_owned()))?;
    Ok(Zeroizing::new(arr))
}

/// Metadata for one saved Tearleads identity in a target's index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedIdentity {
    /// 64-hex lowercase SHA-256 signing public key fingerprint.
    pub signing_fingerprint: String,
    /// Tearleads server user ID.
    pub user_id: String,
    /// Optional human-friendly local label (`--label`).
    pub label: Option<String>,
}

/// Saved identities and active selection for one [`TargetName`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TargetIdentityIndex {
    /// Active identity signing fingerprint, or `None` when empty.
    pub active: Option<String>,
    /// Saved identities sorted in canonical fingerprint order.
    pub identities: Vec<SavedIdentity>,
}

/// Validates and trims a local identity label (`--label`), matching `identityIndex.ts`.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if empty, oversized, containing control
/// characters, or shaped like a 64-hex signing fingerprint.
pub fn normalize_identity_label(raw: &str) -> Result<String, HostError> {
    let label = raw.trim();
    if label.is_empty() {
        return Err(HostError::InvalidInput(
            "--label cannot be empty.".to_owned(),
        ));
    }
    if label.chars().any(char::is_control) {
        return Err(HostError::InvalidInput(
            "--label cannot contain control characters.".to_owned(),
        ));
    }
    if label.chars().count() > MAX_IDENTITY_LABEL_LENGTH {
        return Err(HostError::InvalidInput(format!(
            "--label must be at most {MAX_IDENTITY_LABEL_LENGTH} characters."
        )));
    }
    if is_signing_fingerprint(&label.to_ascii_lowercase()) {
        return Err(HostError::InvalidInput(
            "--label cannot be a 64-character hex fingerprint.".to_owned(),
        ));
    }
    Ok(label.to_owned())
}

/// Encodes [`TargetIdentityIndex`] into the versioned `v1.<base64url>` string
/// stored in the OS Keychain.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if JSON serialization fails.
pub fn encode_identity_index(index: &TargetIdentityIndex) -> Result<String, HostError> {
    let items: Vec<Value> = index
        .identities
        .iter()
        .map(|entry| match &entry.label {
            Some(label) => json!({
                "signingFingerprint": entry.signing_fingerprint,
                "userId": entry.user_id,
                "label": label,
            }),
            None => json!({
                "signingFingerprint": entry.signing_fingerprint,
                "userId": entry.user_id,
            }),
        })
        .collect();
    let payload = json!({
        "active": index.active,
        "identities": items,
    });
    let bytes = serde_json::to_vec(&payload).map_err(|err| {
        HostError::InvalidInput(format!("failed to encode identity index: {err}"))
    })?;
    let b64 = encode_canonical_base64(&bytes)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_owned();
    Ok(format!("v1.{b64}"))
}

/// Decodes a `v1.<base64url>` identity index string.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if the index is damaged or invalid.
pub fn decode_identity_index(raw: &str) -> Result<TargetIdentityIndex, HostError> {
    let Some(b64url) = raw.strip_prefix("v1.") else {
        return Err(HostError::InvalidInput(
            "saved identity index has unsupported version prefix".to_owned(),
        ));
    };
    let mut std_b64 = b64url.replace('-', "+").replace('_', "/");
    while std_b64.len() % 4 != 0 {
        std_b64.push('=');
    }
    let bytes = decode_canonical_base64(&std_b64)
        .ok_or_else(|| HostError::InvalidInput("saved identity index base64 invalid".to_owned()))?;
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|_| HostError::InvalidInput("saved identity index JSON invalid".to_owned()))?;
    let active = match val.get("active") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_signing_fingerprint(s) => Some(s.clone()),
        _ => {
            return Err(HostError::InvalidInput(
                "saved identity index has invalid active fingerprint".to_owned(),
            ));
        }
    };
    let arr = val
        .get("identities")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            HostError::InvalidInput("saved identity index missing identities".to_owned())
        })?;
    let mut identities = Vec::with_capacity(arr.len());
    let mut seen_fps = BTreeSet::new();
    let mut seen_labels = BTreeSet::new();
    for entry in arr {
        let parsed = parse_identity_entry(entry)?;
        if !seen_fps.insert(parsed.signing_fingerprint.clone()) {
            return Err(HostError::InvalidInput(
                "saved identity index contains duplicate signingFingerprint".to_owned(),
            ));
        }
        if let Some(ref lbl) = parsed.label
            && !seen_labels.insert(lbl.clone())
        {
            return Err(HostError::InvalidInput(
                "saved identity index contains duplicate identity label".to_owned(),
            ));
        }
        identities.push(parsed);
    }
    if let Some(ref act) = active
        && !identities.iter().any(|i| &i.signing_fingerprint == act)
    {
        return Err(HostError::InvalidInput(
            "saved identity index active fingerprint not found in identities".to_owned(),
        ));
    }
    Ok(TargetIdentityIndex { active, identities })
}

fn parse_identity_entry(entry: &Value) -> Result<SavedIdentity, HostError> {
    let fp = entry
        .get("signingFingerprint")
        .and_then(Value::as_str)
        .filter(|s| is_signing_fingerprint(s))
        .ok_or_else(|| {
            HostError::InvalidInput("identity entry invalid signingFingerprint".to_owned())
        })?
        .to_owned();
    let uid = entry
        .get("userId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| HostError::InvalidInput("identity entry missing userId".to_owned()))?
        .to_owned();
    let label = match entry.get("label") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(normalize_identity_label(s)?),
        _ => {
            return Err(HostError::InvalidInput(
                "identity entry label must be string".to_owned(),
            ));
        }
    };
    Ok(SavedIdentity {
        signing_fingerprint: fp,
        user_id: uid,
        label,
    })
}
