//! User device key generation and sealed device labels/descriptors matching
//! `sealedDeviceField.ts`, `userDeviceLabel.ts`, `userDeviceDescriptor.ts`,
//! and `devicePairingDescriptor.ts`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::limits::{
    MAX_USER_DEVICE_DESCRIPTOR_BYTES, MAX_USER_DEVICE_LABEL_BYTES,
};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use zeroize::Zeroizing;

pub use super::device_state_author::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, AuthoredDeviceStateBundle, DevicePublicKeys,
    DeviceStateSigner, PreviousChainContext, author_user_device_state,
};
use super::{canonical_domain_bytes, canonical_obj, canonical_u64, decode_lower_hex, hkdf_32};
use crate::sync::SyncError;
use crate::sync::crypto::{derive_user_device_descriptor_key, derive_user_device_label_key};
use crate::sync::document_write::random_uuid_v4;

const AES_GCM_IV_BYTES: usize = 12;
const AES_GCM_TAG_BYTES: usize = 16;
const SEALED_OVERHEAD_BYTES: usize = AES_GCM_IV_BYTES + AES_GCM_TAG_BYTES;
const MAX_DESCRIPTOR_OS_BYTES: usize = 64;
/// Format characters, general category `Cf` as of Unicode 16.0, listed so this
/// and `userDeviceDescriptor.ts` refuse the same characters whatever Unicode
/// version their runtime ships.
const FORMAT_CHAR_RANGES: &[(char, char)] = &[
    ('\u{ad}', '\u{ad}'),
    ('\u{600}', '\u{605}'),
    ('\u{61c}', '\u{61c}'),
    ('\u{6dd}', '\u{6dd}'),
    ('\u{70f}', '\u{70f}'),
    ('\u{890}', '\u{891}'),
    ('\u{8e2}', '\u{8e2}'),
    ('\u{180e}', '\u{180e}'),
    ('\u{200b}', '\u{200f}'),
    ('\u{202a}', '\u{202e}'),
    ('\u{2060}', '\u{2064}'),
    ('\u{2066}', '\u{206f}'),
    ('\u{feff}', '\u{feff}'),
    ('\u{fff9}', '\u{fffb}'),
    ('\u{110bd}', '\u{110bd}'),
    ('\u{110cd}', '\u{110cd}'),
    ('\u{13430}', '\u{1343f}'),
    ('\u{1bca0}', '\u{1bca3}'),
    ('\u{1d173}', '\u{1d17a}'),
    ('\u{e0001}', '\u{e0001}'),
    ('\u{e0020}', '\u{e007f}'),
];
const PAIRING_DESCRIPTOR_HKDF_SALT: &[u8] = b"tearleads.device-pairing.descriptor.hkdf-salt.v1";
const PAIRING_DESCRIPTOR_HKDF_INFO: &[u8] = b"tearleads.device-pairing.descriptor.aes-256-gcm.v1";

/// Freshly generated install device keys (UUID + ML-DSA-87 + ML-KEM-1024).
#[derive(Clone)]
pub struct GeneratedDeviceKeys {
    /// Random RFC 4122 `UUIDv4` identifying this device.
    pub device_id: String,
    /// ML-DSA-87 signing public key (`2,592` bytes).
    pub signing_public_key: Vec<u8>,
    /// ML-DSA-87 signing secret key (`4,896` bytes, zeroized on drop).
    pub signing_secret_key: Zeroizing<Vec<u8>>,
    /// ML-KEM-1024 encapsulation public key (`1,568` bytes).
    pub encapsulation_public_key: Vec<u8>,
    /// ML-KEM-1024 decapsulation secret key (`3,168` bytes, zeroized on drop).
    pub encapsulation_secret_key: Zeroizing<Vec<u8>>,
}

impl std::fmt::Debug for GeneratedDeviceKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GeneratedDeviceKeys")
            .field("device_id", &self.device_id)
            .field("signing_public_key_len", &self.signing_public_key.len())
            .field("signing_secret_key", &"[REDACTED]")
            .field(
                "encapsulation_public_key_len",
                &self.encapsulation_public_key.len(),
            )
            .field("encapsulation_secret_key", &"[REDACTED]")
            .finish()
    }
}

/// Generates a fresh install device ID, ML-DSA-87 signing keypair, and
/// ML-KEM-1024 encapsulation keypair using `rng`.
///
/// # Errors
/// Returns [`SyncError`] on RNG or PQC keygen failure.
pub fn generate_user_device_keys(rng: &mut dyn RngPort) -> Result<GeneratedDeviceKeys, SyncError> {
    let device_id = random_uuid_v4(rng)?;
    let mut sign_seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *sign_seed)?;
    let (signing_public_key, signing_secret_key) = ml_dsa87_keygen(&*sign_seed)?;
    let mut kem_seed = Zeroizing::new([0_u8; 64]);
    rng.fill_bytes(&mut *kem_seed)?;
    let (encapsulation_public_key, encapsulation_secret_key) = ml_kem1024_keygen(&*kem_seed)?;
    Ok(GeneratedDeviceKeys {
        device_id,
        signing_public_key,
        signing_secret_key: Zeroizing::new(signing_secret_key),
        encapsulation_public_key,
        encapsulation_secret_key: Zeroizing::new(encapsulation_secret_key),
    })
}

/// How an install runs Tearleads (`USER_DEVICE_PLATFORMS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserDevicePlatform {
    /// Android mobile app (`"android"`).
    Android,
    /// Command-line client (`"cli"`).
    Cli,
    /// Native desktop app (`"desktop"`).
    Desktop,
    /// iOS mobile app (`"ios"`).
    Ios,
    /// Browser web app (`"web"`).
    Web,
}

impl UserDevicePlatform {
    /// Canonical wire string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Android => "android",
            Self::Cli => "cli",
            Self::Desktop => "desktop",
            Self::Ios => "ios",
            Self::Web => "web",
        }
    }

    /// Parses canonical wire string.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "android" => Some(Self::Android),
            "cli" => Some(Self::Cli),
            "desktop" => Some(Self::Desktop),
            "ios" => Some(Self::Ios),
            "web" => Some(Self::Web),
            _ => None,
        }
    }
}

/// Platform & optional OS claim sealed into a device entry or pairing request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceDescriptor {
    /// Client runtime platform.
    pub platform: UserDevicePlatform,
    /// Optional trimmed operating-system string (`1..=64` UTF-8 bytes, no
    /// control or format characters).
    pub os: Option<String>,
}

impl UserDeviceDescriptor {
    /// Validates and encodes this descriptor to its canonical JSON plaintext bytes.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if `os` or total encoded byte length is out of bounds.
    pub fn encode_canonical(&self) -> Result<Vec<u8>, SyncError> {
        if let Some(os) = &self.os
            && (os.is_empty()
                || os.trim() != os
                || os.len() > MAX_DESCRIPTOR_OS_BYTES
                || os.chars().any(is_refused_os_char))
        {
            return Err(SyncError::protocol(
                "user device descriptor os must be 1..=64 UTF-8 bytes of trimmed text without control or format chars",
            ));
        }
        let os_val = match &self.os {
            Some(os) => CanonicalJson::from(os.as_str()),
            None => CanonicalJson::Null,
        };
        let obj = canonical_obj(vec![
            ("os", os_val),
            ("platform", CanonicalJson::from(self.platform.as_str())),
            ("version", canonical_u64(1)?),
        ])?;
        let text = CanonicalJson::Object(obj).to_canonical_string();
        if text.len() > MAX_USER_DEVICE_DESCRIPTOR_BYTES {
            return Err(SyncError::Protocol(format!(
                "user device descriptor exceeds {MAX_USER_DEVICE_DESCRIPTOR_BYTES} UTF-8 bytes"
            )));
        }
        Ok(text.into_bytes())
    }

    /// Decodes a canonical JSON descriptor plaintext, refusing non-canonical bytes.
    #[must_use]
    pub fn decode_canonical(bytes: &[u8]) -> Option<Self> {
        let text = std::str::from_utf8(bytes).ok()?;
        let parsed: Value = serde_json::from_str(text).ok()?;
        let obj = parsed.as_object()?;
        if obj.len() != 3 || obj.get("version").and_then(Value::as_u64) != Some(1) {
            return None;
        }
        let platform = UserDevicePlatform::parse(obj.get("platform")?.as_str()?)?;
        let os = match obj.get("os")? {
            Value::Null => None,
            Value::String(s) => Some(s.clone()),
            _ => return None,
        };
        let candidate = Self { platform, os };
        let canonical = candidate.encode_canonical().ok()?;
        (canonical.as_slice() == bytes).then_some(candidate)
    }
}

/// A control (`Cc`: C0, DEL, and C1) or format (`Cf`) character. The new
/// device chooses its operating system name, and approvers and the Devices
/// list show it, so it may hold neither.
#[must_use]
pub(crate) fn is_refused_os_char(ch: char) -> bool {
    ch.is_control()
        || FORMAT_CHAR_RANGES
            .iter()
            .any(|&(low, high)| (low..=high).contains(&ch))
}

/// Seals a device display label (`1..=128` UTF-8 bytes) under the user key epoch.
///
/// # Errors
/// Returns [`SyncError`] on invalid label length or AES-GCM / RNG failure.
pub fn seal_user_device_label<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    epoch_secret: &[u8; 32],
    user_id: &str,
    device_id: &str,
    label: &str,
) -> Result<String, SyncError> {
    if label.is_empty() || label.len() > MAX_USER_DEVICE_LABEL_BYTES {
        return Err(SyncError::Protocol(format!(
            "user device label must be 1 to {MAX_USER_DEVICE_LABEL_BYTES} UTF-8 bytes"
        )));
    }
    let key = derive_user_device_label_key(epoch_secret)?;
    let aad = device_field_aad("tearleads.user-device-label.aad", user_id, device_id)?;
    seal_device_field(crypto, rng, &key, &aad, label.as_bytes())
}

fn open_epoch_device_field<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    key: &[u8; 32],
    aad_domain: &str,
    user_id: &str,
    device_id: &str,
    encrypted: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, SyncError> {
    let aad = device_field_aad(aad_domain, user_id, device_id)?;
    open_device_field(crypto, key, &aad, encrypted, max_bytes)
}

/// Opens a sealed device label under the user key epoch.
///
/// # Errors
/// Returns [`SyncError`] on invalid base64/length, authentication failure, or invalid UTF-8.
pub fn open_user_device_label<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    epoch_secret: &[u8; 32],
    user_id: &str,
    device_id: &str,
    encrypted_label: &str,
) -> Result<String, SyncError> {
    let key = derive_user_device_label_key(epoch_secret)?;
    let pt = open_epoch_device_field(
        crypto,
        &key,
        "tearleads.user-device-label.aad",
        user_id,
        device_id,
        encrypted_label,
        MAX_USER_DEVICE_LABEL_BYTES,
    )?;
    String::from_utf8(pt).map_err(|_| SyncError::crypto("opened device label is not UTF-8"))
}

/// Seals a [`UserDeviceDescriptor`] under the user key epoch.
///
/// # Errors
/// Returns [`SyncError`] on invalid descriptor or AES-GCM / RNG failure.
pub fn seal_user_device_descriptor<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    epoch_secret: &[u8; 32],
    user_id: &str,
    device_id: &str,
    descriptor: &UserDeviceDescriptor,
) -> Result<String, SyncError> {
    let pt = descriptor.encode_canonical()?;
    let key = derive_user_device_descriptor_key(epoch_secret)?;
    let aad = device_field_aad("tearleads.user-device-descriptor.aad", user_id, device_id)?;
    seal_device_field(crypto, rng, &key, &aad, &pt)
}

/// Opens a sealed [`UserDeviceDescriptor`] under the user key epoch.
///
/// # Errors
/// Returns [`SyncError`] on invalid base64, decryption failure, or non-canonical JSON.
pub fn open_user_device_descriptor<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    epoch_secret: &[u8; 32],
    user_id: &str,
    device_id: &str,
    encrypted_descriptor: &str,
) -> Result<UserDeviceDescriptor, SyncError> {
    let key = derive_user_device_descriptor_key(epoch_secret)?;
    let pt = open_epoch_device_field(
        crypto,
        &key,
        "tearleads.user-device-descriptor.aad",
        user_id,
        device_id,
        encrypted_descriptor,
        MAX_USER_DEVICE_DESCRIPTOR_BYTES,
    )?;
    UserDeviceDescriptor::decode_canonical(&pt)
        .ok_or_else(|| SyncError::crypto("opened user device descriptor is not canonical"))
}

/// Seals a [`UserDeviceDescriptor`] under a 32-hex pairing nonce for `POST /auth/device-pairing`.
///
/// # Errors
/// Returns [`SyncError`] on invalid nonce/descriptor or AES-GCM / RNG failure.
pub fn seal_device_pairing_descriptor<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    pairing_nonce_hex: &str,
    device_id: &str,
    descriptor: &UserDeviceDescriptor,
) -> Result<String, SyncError> {
    let key = derive_pairing_descriptor_key(pairing_nonce_hex)?;
    let aad = pairing_descriptor_aad(device_id)?;
    let pt = descriptor.encode_canonical()?;
    seal_device_field(crypto, rng, &key, &aad, &pt)
}

/// Opens a pairing request's sealed [`UserDeviceDescriptor`] under the 32-hex pairing nonce.
///
/// # Errors
/// Returns [`SyncError`] on invalid nonce, base64, decryption failure, or non-canonical JSON.
pub fn open_device_pairing_descriptor<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    pairing_nonce_hex: &str,
    device_id: &str,
    sealed_descriptor: &str,
) -> Result<UserDeviceDescriptor, SyncError> {
    let key = derive_pairing_descriptor_key(pairing_nonce_hex)?;
    let aad = pairing_descriptor_aad(device_id)?;
    let pt = open_device_field(
        crypto,
        &key,
        &aad,
        sealed_descriptor,
        MAX_USER_DEVICE_DESCRIPTOR_BYTES,
    )?;
    UserDeviceDescriptor::decode_canonical(&pt)
        .ok_or_else(|| SyncError::crypto("opened pairing descriptor is not canonical"))
}

fn derive_pairing_descriptor_key(
    pairing_nonce_hex: &str,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    if pairing_nonce_hex.len() != 32 {
        return Err(SyncError::crypto(
            "pairing nonce must be 32 lowercase hex characters",
        ));
    }
    let nonce_bytes = Zeroizing::new(decode_lower_hex(pairing_nonce_hex)?);
    hkdf_32(
        &nonce_bytes,
        PAIRING_DESCRIPTOR_HKDF_SALT,
        PAIRING_DESCRIPTOR_HKDF_INFO,
    )
}

fn pairing_descriptor_aad(device_id: &str) -> Result<Vec<u8>, SyncError> {
    let payload = canonical_obj(vec![
        ("deviceId", CanonicalJson::from(device_id)),
        ("version", canonical_u64(1)?),
    ])?;
    canonical_domain_bytes("tearleads.device-pairing.descriptor.aad", payload)
}

fn device_field_aad(domain: &str, user_id: &str, device_id: &str) -> Result<Vec<u8>, SyncError> {
    let payload = canonical_obj(vec![
        ("deviceId", CanonicalJson::from(device_id)),
        ("userId", CanonicalJson::from(user_id)),
        ("version", canonical_u64(1)?),
    ])?;
    canonical_domain_bytes(domain, payload)
}

fn seal_device_field<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    key: &[u8; 32],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<String, SyncError> {
    let mut iv = [0_u8; AES_GCM_IV_BYTES];
    rng.fill_bytes(&mut iv)?;
    let ct = crypto.aes_256_gcm_seal(key, &iv, aad, plaintext)?;
    let mut combined = Vec::with_capacity(AES_GCM_IV_BYTES + ct.len());
    combined.extend_from_slice(&iv);
    combined.extend_from_slice(&ct);
    Ok(encode_canonical_base64(&combined))
}

fn open_device_field<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    key: &[u8; 32],
    aad: &[u8],
    sealed_b64: &str,
    max_plaintext_bytes: usize,
) -> Result<Vec<u8>, SyncError> {
    let bytes = decode_canonical_base64(sealed_b64)
        .ok_or_else(|| SyncError::crypto("sealed device field is not canonical base64"))?;
    if bytes.len() <= SEALED_OVERHEAD_BYTES
        || bytes.len() > SEALED_OVERHEAD_BYTES + max_plaintext_bytes
    {
        return Err(SyncError::crypto(
            "sealed device field length out of bounds",
        ));
    }
    let (Some(iv), Some(ct)) = (bytes.get(..AES_GCM_IV_BYTES), bytes.get(AES_GCM_IV_BYTES..))
    else {
        return Err(SyncError::crypto("truncated sealed device field"));
    };
    Ok(crypto.aes_256_gcm_open(key, iv, aad, ct)?)
}

/// Encodes ordered 32-byte user key-epoch secrets into the canonical JSON array
/// stored in `user_device_enrollments.key_epoch_secrets`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if serialization fails.
pub fn encode_key_epoch_secrets(secrets: &[[u8; 32]]) -> Result<String, SyncError> {
    let encoded: Vec<String> = secrets.iter().map(|s| encode_canonical_base64(s)).collect();
    serde_json::to_string(&encoded)
        .map_err(|err| SyncError::Protocol(format!("failed to encode key_epoch_secrets: {err}")))
}

/// Decodes `user_device_enrollments.key_epoch_secrets` back into ordered 32-byte secrets.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if JSON or any base64 32-byte secret is malformed.
pub fn decode_key_epoch_secrets(raw_json: &str) -> Result<Vec<Zeroizing<[u8; 32]>>, SyncError> {
    let items: Vec<String> = serde_json::from_str(raw_json)
        .map_err(|err| SyncError::Crypto(format!("invalid key_epoch_secrets JSON: {err}")))?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let bytes = decode_canonical_base64(&item)
            .ok_or_else(|| SyncError::crypto("key_epoch_secrets entry invalid base64"))?;
        let arr: [u8; 32] = bytes
            .as_slice()
            .try_into()
            .map_err(|_| SyncError::crypto("key_epoch_secrets entry must be 32 bytes"))?;
        out.push(Zeroizing::new(arr));
    }
    Ok(out)
}
