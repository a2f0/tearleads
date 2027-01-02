//! Authentication challenge signing, user key-epoch derivation, and sealed
//! user keyring codecs matching `@tearleads/crypto`.

use std::borrow::Cow;

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::{CanonicalJson, CanonicalNumber, CanonicalObject, StringSet};
use tearleads_core::hash::{hkdf_sha256, sha256_bytes};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_sign, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::sync::keys::sealing::{
    Base64Field, KeyringPlaintext, open_sealed, parse_keyring_entries, seal_with_fresh_iv,
};
use crate::sync::transport::http::canonical_auth_origin;
use crate::sync::{MAX_SAFE_JS_INTEGER, SyncError, decode_sha256_hex, hex_lower, is_sha256_hex};

/// Sealed user keyring wire suite (`USER_KEYRING_SEAL_SUITE`).
pub const USER_KEYRING_SEAL_SUITE: &str = "tearleads.user-keyring.aes-256-gcm.v1";

const USER_KEY_EPOCH_HKDF_SALT: &[u8] = b"tearleads.user-key-epoch.hkdf-salt.v1";
const USER_ENCAPSULATION_SEED_INFO: &[u8] =
    b"tearleads.user-key-epoch.ml-kem1024-encapsulation-seed.v1";
const USER_KEYRING_SEAL_INFO: &[u8] = b"tearleads.user-key-epoch.keyring-seal.aes-256-gcm.v1";
const USER_DEVICE_LABEL_INFO: &[u8] = b"tearleads.user-key-epoch.device-label.aes-256-gcm.v1";
const USER_DEVICE_DESCRIPTOR_INFO: &[u8] =
    b"tearleads.user-key-epoch.device-descriptor.aes-256-gcm.v1";

/// Builds a canonical JSON object from `(key, value)` pairs.
#[inline(never)]
pub(crate) fn canonical_obj<'a>(
    entries: Vec<(&'a str, CanonicalJson<'a>)>,
) -> Result<CanonicalObject<'a>, SyncError> {
    let pairs = entries
        .into_iter()
        .map(|(k, v)| (Cow::Borrowed(k), v))
        .collect();
    CanonicalObject::from_entries(pairs)
        .map_err(|err| SyncError::Crypto(format!("invalid canonical object: {err}")))
}

/// Builds a canonical JSON object from `"name": value` pairs, in any order. Wrap a `u64` in
/// [`canonical_u64`].
macro_rules! canonical {
    ($($key:literal: $value:expr),+ $(,)?) => {
        $crate::sync::crypto::canonical_obj(vec![$((
            $key,
            ::tearleads_core::canonical::CanonicalJson::from($value),
        )),+])
    };
}
pub(crate) use canonical;

/// Encodes a domain-separated canonical JSON envelope `{ domain, payload }` as UTF-8 bytes.
#[inline(never)]
pub(crate) fn canonical_domain_bytes(
    domain: &str,
    payload: CanonicalObject<'_>,
) -> Result<Vec<u8>, SyncError> {
    let root = canonical! {
        "domain": domain,
        "payload": CanonicalJson::Object(payload),
    }?;
    Ok(CanonicalJson::Object(root)
        .to_canonical_string()
        .into_bytes())
}

/// Encodes a JS-safe non-negative integer as [`CanonicalJson`].
#[inline(never)]
pub(crate) fn canonical_u64(val: u64) -> Result<CanonicalJson<'static>, SyncError> {
    if val > MAX_SAFE_JS_INTEGER {
        return Err(SyncError::Crypto(format!(
            "canonical integer {val} exceeds JS MAX_SAFE_INTEGER ({MAX_SAFE_JS_INTEGER})"
        )));
    }
    #[allow(clippy::cast_precision_loss)]
    let f = val as f64;
    CanonicalNumber::new(f)
        .map(CanonicalJson::Number)
        .map_err(|err| SyncError::Crypto(format!("invalid canonical integer: {err}")))
}

/// Derives a 32-byte HKDF-SHA-256 key wrapped in [`Zeroizing`].
#[inline(never)]
pub(crate) fn hkdf_32(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let raw = hkdf_sha256(ikm, salt, info, 32)?;
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("HKDF-SHA256 did not return 32 bytes"))?;
    Ok(Zeroizing::new(arr))
}

fn assert_auth_context(
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
) -> Result<(), SyncError> {
    if canonical_auth_origin(api_origin)? != api_origin {
        return Err(SyncError::protocol(
            "Authentication origin must be canonical",
        ));
    }
    if !is_sha256_hex(fingerprint) {
        return Err(SyncError::protocol(
            "Authentication fingerprint must be a SHA-256 hex string",
        ));
    }
    if !is_sha256_hex(challenge_hex) {
        return Err(SyncError::protocol(
            "Authentication challenge must be canonical hex",
        ));
    }
    Ok(())
}

fn challenge_bytes(
    domain: &str,
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
) -> Result<Vec<u8>, SyncError> {
    assert_auth_context(api_origin, challenge_hex, fingerprint)?;
    let payload = canonical! {
        "apiOrigin": api_origin,
        "challenge": challenge_hex,
        "fingerprint": fingerprint,
    }?;
    canonical_domain_bytes(domain, payload)
}

/// Builds the domain-separated UTF-8 signing bytes for `POST /auth/verify`
/// (`tearleads.auth.challenge.v2`), matching `authChallengeSigningBytes`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `api_origin`, `challenge_hex`, or `fingerprint`
/// is non-canonical.
pub fn auth_challenge_signing_bytes(
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
) -> Result<Vec<u8>, SyncError> {
    challenge_bytes(
        "tearleads.auth.challenge.v2",
        api_origin,
        challenge_hex,
        fingerprint,
    )
}

/// Builds the domain-separated UTF-8 signing bytes for 2FA setup (`tearleads.auth.two-factor-setup.v1`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any input is non-canonical.
pub fn two_factor_setup_signing_bytes(
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
) -> Result<Vec<u8>, SyncError> {
    challenge_bytes(
        "tearleads.auth.two-factor-setup.v1",
        api_origin,
        challenge_hex,
        fingerprint,
    )
}

/// Builds the domain-separated UTF-8 signing bytes for 2FA enable (`tearleads.auth.two-factor-enable.v1`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any input is non-canonical.
pub fn two_factor_enable_signing_bytes(
    api_origin: &str,
    fingerprint: &str,
    setup_challenge_hex: &str,
) -> Result<Vec<u8>, SyncError> {
    assert_auth_context(api_origin, setup_challenge_hex, fingerprint)?;
    let payload = canonical! {
        "apiOrigin": api_origin,
        "fingerprint": fingerprint,
        "setupChallenge": setup_challenge_hex,
    }?;
    canonical_domain_bytes("tearleads.auth.two-factor-enable.v1", payload)
}

/// Signs `message` with an ML-DSA-87 secret key, hedged with 32 fresh random bytes.
///
/// # Errors
/// Returns [`SyncError`] if `rng` fails, or if the key is malformed.
pub(crate) fn sign_hedged<R: RngPort + ?Sized>(
    rng: &mut R,
    secret_key: &[u8],
    message: &[u8],
) -> Result<Vec<u8>, SyncError> {
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    Ok(ml_dsa87_sign(message, secret_key, &*hedge, &[], false)?)
}

/// Signs a login challenge with an ML-DSA-87 secret key and returns canonical base64.
///
/// # Errors
/// Returns [`SyncError`] if inputs are non-canonical, RNG fails, or signing fails.
pub fn sign_auth_challenge<R: RngPort + ?Sized>(
    api_origin: &str,
    challenge_hex: &str,
    fingerprint: &str,
    signing_secret_key: &[u8],
    rng: &mut R,
) -> Result<String, SyncError> {
    let msg = auth_challenge_signing_bytes(api_origin, challenge_hex, fingerprint)?;
    let signature = sign_hedged(rng, signing_secret_key, &msg)?;
    Ok(encode_canonical_base64(&signature))
}

/// ML-KEM-1024 encapsulation key pair with zeroized secret key.
pub struct KemKeyPair {
    /// 1,568-byte ML-KEM-1024 public encapsulation key.
    pub public_key: Vec<u8>,
    /// 3,168-byte ML-KEM-1024 secret decapsulation key (zeroized on drop).
    pub secret_key: Zeroizing<Vec<u8>>,
}

tearleads_core::debug_fields! { |it| KemKeyPair {
    public_key_len = it.public_key.len(), secret_key: "[REDACTED]"
} }

/// Derives a user key epoch's deterministic ML-KEM-1024 key pair from its 32-byte secret.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if HKDF or ML-KEM-1024 keygen fails.
pub fn derive_user_encryption_key_pair(secret: &[u8; 32]) -> Result<KemKeyPair, SyncError> {
    let seed = hkdf_sha256(
        secret,
        USER_KEY_EPOCH_HKDF_SALT,
        USER_ENCAPSULATION_SEED_INFO,
        64,
    )?;
    let (pk, sk) = ml_kem1024_keygen(seed.as_slice())?;
    Ok(KemKeyPair {
        public_key: pk,
        secret_key: Zeroizing::new(sk),
    })
}

/// Computes the 64-hex SHA-256 fingerprint of a user key epoch's derived ML-KEM-1024 public key.
///
/// # Errors
/// Returns [`SyncError`] on key derivation failure.
pub fn compute_user_encryption_key_fingerprint(secret: &[u8; 32]) -> Result<String, SyncError> {
    let pair = derive_user_encryption_key_pair(secret)?;
    Ok(hex_lower(&sha256_bytes(&pair.public_key)))
}

/// Derives the 32-byte AES-256-GCM key that seals a user keyring for `secret`.
///
/// # Errors
/// Returns [`SyncError`] on HKDF failure.
pub fn derive_user_keyring_seal_key(secret: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    hkdf_32(secret, USER_KEY_EPOCH_HKDF_SALT, USER_KEYRING_SEAL_INFO)
}

/// Derives the 32-byte AES-256-GCM key for user device labels.
///
/// # Errors
/// Returns [`SyncError`] on HKDF failure.
pub fn derive_user_device_label_key(secret: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    hkdf_32(secret, USER_KEY_EPOCH_HKDF_SALT, USER_DEVICE_LABEL_INFO)
}

/// Derives the 32-byte AES-256-GCM key for user device descriptors.
///
/// # Errors
/// Returns [`SyncError`] on HKDF failure.
pub fn derive_user_device_descriptor_key(
    secret: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    hkdf_32(
        secret,
        USER_KEY_EPOCH_HKDF_SALT,
        USER_DEVICE_DESCRIPTOR_INFO,
    )
}

/// Wire representation of a `SealedUserKeyring` (`userKeyring.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedUserKeyringWire {
    /// Always `1`.
    pub version: u32,
    /// Always [`USER_KEYRING_SEAL_SUITE`].
    pub sealing_suite: String,
    /// User `UUIDv4`.
    pub user_id: String,
    /// Current key epoch (`>= 2`).
    pub key_epoch: u32,
    /// 64-hex SHA-256 fingerprint of current epoch's user encryption public key.
    pub user_encryption_key_fingerprint: String,
    /// Canonical base64 12-byte IV.
    pub iv: String,
    /// Canonical base64 AES-256-GCM ciphertext + tag.
    pub sealed: String,
}

/// Recovered predecessor epoch entry opened from a [`SealedUserKeyringWire`].
pub struct OpenedUserKeyringEntry {
    /// 1-based predecessor key epoch (`1..current_epoch`).
    pub key_epoch: u32,
    /// Verified 64-hex user encryption key fingerprint.
    pub user_encryption_key_fingerprint: String,
    /// Verified 32-byte epoch secret (zeroized on drop).
    pub secret: Zeroizing<[u8; 32]>,
}

tearleads_core::debug_fields! { |it| OpenedUserKeyringEntry {
    key_epoch, fingerprint = it.user_encryption_key_fingerprint, secret: "[REDACTED]"
} }

fn user_keyring_aad(
    user_id: &str,
    key_epoch: u32,
    user_encryption_key_fingerprint: &str,
) -> Result<Vec<u8>, SyncError> {
    let payload = canonical! {
        "version": 1_u32,
        "sealingSuite": USER_KEYRING_SEAL_SUITE,
        "userId": user_id,
        "keyEpoch": key_epoch,
        "userEncryptionKeyFingerprint": user_encryption_key_fingerprint,
    }?;
    canonical_domain_bytes("tearleads.user-keyring.aad", payload)
}

/// Seals `predecessor_secrets` (epochs `1..N`, oldest first) under `current_secret`
/// (epoch `N + 1`), matching `sealUserKeyring`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if `predecessor_secrets` is empty, reuses any
/// secret, or AES-GCM sealing fails.
pub fn seal_user_keyring<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    user_id: &str,
    current_secret: &[u8; 32],
    predecessor_secrets: &[Zeroizing<[u8; 32]>],
) -> Result<SealedUserKeyringWire, SyncError> {
    if predecessor_secrets.is_empty() {
        return Err(SyncError::crypto(
            "sealed user keyring requires at least 1 predecessor key epoch",
        ));
    }
    let pred_count = u32::try_from(predecessor_secrets.len())
        .map_err(|_| SyncError::crypto("too many user keyring entries"))?;
    let key_epoch = pred_count
        .checked_add(1)
        .ok_or_else(|| SyncError::crypto("user key epoch overflow"))?;
    let current_fp = compute_user_encryption_key_fingerprint(current_secret)?;

    let mut plaintext = KeyringPlaintext::for_entries(pred_count)?;
    let mut seen_hashes: Vec<[u8; 32]> = Vec::with_capacity(1 + predecessor_secrets.len());
    seen_hashes.push(sha256_bytes(current_secret));
    let mut seen_fps: StringSet = StringSet::new();
    seen_fps.insert(current_fp.clone());
    for secret in predecessor_secrets {
        let hash = sha256_bytes(&**secret);
        if seen_hashes.contains(&hash) {
            return Err(SyncError::crypto(
                "user keyring entry reuses a key epoch secret",
            ));
        }
        seen_hashes.push(hash);
        let fp = compute_user_encryption_key_fingerprint(secret)?;
        if !seen_fps.insert(fp.clone()) {
            return Err(SyncError::crypto(
                "user keyring entry reuses a key epoch fingerprint",
            ));
        }
        plaintext.push(&decode_sha256_hex(&fp)?, secret);
    }

    let seal_key = derive_user_keyring_seal_key(current_secret)?;
    let aad = user_keyring_aad(user_id, key_epoch, &current_fp)?;
    let (iv, sealed) = seal_with_fresh_iv(crypto, rng, &seal_key, &aad, plaintext.as_bytes())?;
    Ok(SealedUserKeyringWire {
        version: 1,
        sealing_suite: USER_KEYRING_SEAL_SUITE.to_owned(),
        user_id: user_id.to_owned(),
        key_epoch,
        user_encryption_key_fingerprint: current_fp,
        iv,
        sealed,
    })
}

/// Opens a [`SealedUserKeyringWire`] with `current_secret` and proves every
/// recovered secret derives its committed fingerprint without epoch reuse.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on fingerprint mismatch, decryption failure,
/// corrupt plaintext layout, or epoch reuse.
pub fn open_user_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    keyring: &SealedUserKeyringWire,
    current_secret: &[u8; 32],
) -> Result<Vec<OpenedUserKeyringEntry>, SyncError> {
    if keyring.version != 1
        || keyring.sealing_suite != USER_KEYRING_SEAL_SUITE
        || keyring.key_epoch < 2
    {
        return Err(SyncError::crypto(
            "sealed user keyring header metadata is invalid",
        ));
    }
    let current_fp = compute_user_encryption_key_fingerprint(current_secret)?;
    if current_fp != keyring.user_encryption_key_fingerprint {
        return Err(SyncError::crypto(
            "sealed user keyring is not sealed under this key epoch secret",
        ));
    }
    let seal_key = derive_user_keyring_seal_key(current_secret)?;
    let aad = user_keyring_aad(
        &keyring.user_id,
        keyring.key_epoch,
        &keyring.user_encryption_key_fingerprint,
    )?;
    let plaintext = open_sealed(
        crypto,
        &seal_key,
        &aad,
        &Base64Field {
            text: &keyring.iv,
            refusal: "sealed user keyring IV is invalid base64",
        },
        &Base64Field {
            text: &keyring.sealed,
            refusal: "sealed user keyring ciphertext is invalid base64",
        },
    )?;
    let raw_entries = parse_keyring_entries(&plaintext, keyring.key_epoch - 1, "user keyring")?;
    let mut entries = Vec::with_capacity(raw_entries.len());
    let mut seen_fps = StringSet::new();
    seen_fps.insert(current_fp);
    for (idx, raw) in raw_entries.into_iter().enumerate() {
        let secret = Zeroizing::new(*raw.secret);
        let fp_hex = hex_lower(raw.digest);
        if compute_user_encryption_key_fingerprint(&secret)? != fp_hex {
            return Err(SyncError::Crypto(format!(
                "user keyring entry {idx} does not derive the key it names"
            )));
        }
        if !seen_fps.insert(fp_hex.clone()) {
            return Err(SyncError::Crypto(format!(
                "user keyring entry {idx} repeats a key epoch"
            )));
        }
        let epoch_u32 =
            u32::try_from(idx + 1).map_err(|_| SyncError::crypto("user keyring epoch overflow"))?;
        entries.push(OpenedUserKeyringEntry {
            key_epoch: epoch_u32,
            user_encryption_key_fingerprint: fp_hex,
            secret,
        });
    }
    Ok(entries)
}
