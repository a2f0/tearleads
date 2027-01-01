//! The steps that user, container and document keys share: how a keyring is laid
//! out, how a secret is sealed and opened again, and how reused keys are found.

use core::fmt;

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use zeroize::Zeroizing;

use crate::sync::SyncError;

const KEYRING_FORMAT_VERSION: u32 = 1;
const KEYRING_HEADER_BYTES: usize = 8;
const KEYRING_ENTRY_BYTES: usize = 64;

/// The plaintext of a keyring, in the layout that [`parse_keyring_entries`] reads.
///
/// Its buffer never grows, because that would leave a copy of the keys behind.
pub(super) struct KeyringPlaintext(Zeroizing<Vec<u8>>);

impl KeyringPlaintext {
    pub(super) fn for_entries(count: u32) -> Result<Self, SyncError> {
        let size = usize::try_from(count)
            .ok()
            .and_then(|entries| entries.checked_mul(KEYRING_ENTRY_BYTES))
            .and_then(|size| size.checked_add(KEYRING_HEADER_BYTES))
            .ok_or_else(|| SyncError::crypto("keyring size overflow"))?;
        let mut plaintext = Zeroizing::new(Vec::with_capacity(size));
        plaintext.extend_from_slice(&KEYRING_FORMAT_VERSION.to_be_bytes());
        plaintext.extend_from_slice(&count.to_be_bytes());
        Ok(Self(plaintext))
    }

    pub(super) fn push(&mut self, digest: &[u8; 32], secret: &[u8; 32]) {
        self.0.extend_from_slice(digest);
        self.0.extend_from_slice(secret);
    }

    pub(super) fn as_bytes(&self) -> &[u8] {
        &self.0
    }
}

pub(super) struct RawKeyringEntry<'a> {
    pub(super) digest: &'a [u8; 32],
    pub(super) secret: &'a [u8; 32],
}

/// Parses the common `version(4) || count(4) || (digest32 || secret32) * count`
/// binary keyring layout shared by user, container KEK, and document DEK keyrings.
pub(super) fn parse_keyring_entries<'a>(
    plaintext: &'a [u8],
    expected_count: u32,
    label: &str,
) -> Result<Vec<RawKeyringEntry<'a>>, SyncError> {
    let expected = usize::try_from(expected_count)
        .map_err(|_| SyncError::Crypto(format!("{label} entry count overflow")))?;
    let expected_len = expected
        .checked_mul(KEYRING_ENTRY_BYTES)
        .and_then(|n| n.checked_add(KEYRING_HEADER_BYTES))
        .ok_or_else(|| SyncError::Crypto(format!("{label} plaintext size overflow")))?;
    if plaintext.len() != expected_len {
        return Err(SyncError::Crypto(format!(
            "{label} plaintext length does not match expected entry count"
        )));
    }
    let ver = u32::from_be_bytes(
        plaintext
            .get(0..4)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto(format!("truncated {label} header")))?,
    );
    let count = u32::from_be_bytes(
        plaintext
            .get(4..8)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto(format!("truncated {label} count")))?,
    );
    if ver != KEYRING_FORMAT_VERSION || count != expected_count {
        return Err(SyncError::Crypto(format!(
            "{label} header version or count mismatch"
        )));
    }
    let mut out = Vec::with_capacity(expected);
    for idx in 0..expected {
        let off = KEYRING_HEADER_BYTES + idx * KEYRING_ENTRY_BYTES;
        let digest: &[u8; 32] = plaintext
            .get(off..off + 32)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto(format!("truncated {label} digest entry")))?;
        let secret: &[u8; 32] = plaintext
            .get(off + 32..off + 64)
            .and_then(|s| s.try_into().ok())
            .ok_or_else(|| SyncError::Crypto(format!("truncated {label} key entry")))?;
        out.push(RawKeyringEntry { digest, secret });
    }
    Ok(out)
}

/// The keys of one keyring. No key and no name may occur in it twice.
pub(super) struct DistinctKeys {
    hashes: Vec<[u8; 32]>,
    names: StringSet,
}

impl DistinctKeys {
    /// Starts with the key that seals the keyring.
    pub(super) fn sealed_by(key: &[u8; 32], name: &str) -> Self {
        Self {
            hashes: vec![sha256_bytes(key)],
            names: StringSet::from([name.to_owned()]),
        }
    }

    /// Adds a key, unless the key or its name is there already.
    pub(super) fn add(&mut self, key: &[u8; 32], name: &str) -> bool {
        let hash = sha256_bytes(key);
        if self.hashes.contains(&hash) || !self.names.insert(name.to_owned()) {
            return false;
        }
        self.hashes.push(hash);
        true
    }
}

/// Whether two epochs of a named object follow each other.
pub(super) fn are_consecutive_epochs(object_id: &str, predecessor: u32, successor: u32) -> bool {
    !object_id.is_empty() && predecessor >= 1 && predecessor.checked_add(1) == Some(successor)
}

/// The key of one epoch, and the name that commits to it: a document key's
/// `contentKeyCommitment`, or a container key's `containerKeyEpochId`.
pub(crate) struct EpochKey<'a> {
    pub epoch: u32,
    pub name: &'a str,
    pub key: &'a [u8; 32],
}

impl fmt::Debug for EpochKey<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EpochKey")
            .field("epoch", &self.epoch)
            .field("name", &self.name)
            .field("key", &"[REDACTED]")
            .finish()
    }
}

/// What a predecessor bridge is sealed from: the key of one epoch of a document
/// or container, to be wrapped under the key of the next epoch.
#[derive(Debug)]
pub(crate) struct SealBridgeInput<'a> {
    pub object_id: &'a str,
    pub predecessor: EpochKey<'a>,
    pub successor: EpochKey<'a>,
}

impl SealBridgeInput<'_> {
    /// Refuses epochs that do not follow each other or that pass `max_epoch`.
    pub(super) fn check_epochs(
        &self,
        max_epoch: u32,
        refusal: &'static str,
    ) -> Result<(), SyncError> {
        let (predecessor, successor) = (self.predecessor.epoch, self.successor.epoch);
        if are_consecutive_epochs(self.object_id, predecessor, successor) && successor <= max_epoch
        {
            return Ok(());
        }
        Err(refused(KeyingVerificationCode::InvalidShape, refusal))
    }

    /// Refuses a key or name that both epochs share, then a name that is not the
    /// one `name_of` derives from its key.
    pub(super) fn check_keys(
        &self,
        name_of: impl Fn(&str, u32, &[u8; 32]) -> Result<String, SyncError>,
        reuse_refusal: &'static str,
        mismatch_refusal: &'static str,
    ) -> Result<(), SyncError> {
        let (predecessor, successor) = (&self.predecessor, &self.successor);
        if *predecessor.key == *successor.key || predecessor.name == successor.name {
            return Err(refused(
                KeyingVerificationCode::KeyEpochReuse,
                reuse_refusal,
            ));
        }
        for EpochKey { epoch, name, key } in [predecessor, successor] {
            if name_of(self.object_id, *epoch, key)? != *name {
                return Err(refused(
                    KeyingVerificationCode::HashMismatch,
                    mismatch_refusal,
                ));
            }
        }
        Ok(())
    }
}

/// A refusal to seal, with the code that callers match on.
pub(super) fn refused(code: KeyingVerificationCode, reason: impl Into<String>) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(code, reason))
}

/// Seals under a fresh IV. Returns the IV and the ciphertext as canonical base64.
pub(super) fn seal_with_fresh_iv<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    key: &[u8; 32],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<(String, String), SyncError> {
    let mut iv = [0_u8; 12];
    rng.fill_bytes(&mut iv)?;
    let sealed = crypto.aes_256_gcm_seal(key, &iv, aad, plaintext)?;
    Ok((
        encode_canonical_base64(&iv),
        encode_canonical_base64(&sealed),
    ))
}

/// A base64 field of a sealed artifact, with the refusal if it is not canonical.
pub(super) struct Base64Field<'a> {
    pub(super) text: &'a str,
    pub(super) refusal: &'static str,
}

impl Base64Field<'_> {
    fn decode(&self) -> Result<Vec<u8>, SyncError> {
        decode_canonical_base64(self.text).ok_or_else(|| SyncError::crypto(self.refusal))
    }
}

/// Opens what [`seal_with_fresh_iv`] sealed.
pub(super) fn open_sealed<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    key: &[u8; 32],
    aad: &[u8],
    iv: &Base64Field<'_>,
    ciphertext: &Base64Field<'_>,
) -> Result<Zeroizing<Vec<u8>>, SyncError> {
    let (iv, ciphertext) = (iv.decode()?, ciphertext.decode()?);
    Ok(Zeroizing::new(crypto.aes_256_gcm_open(
        key,
        &iv,
        aad,
        &ciphertext,
    )?))
}

/// The 32-byte key that was opened, or `refusal` if it has another length.
pub(super) fn opened_key(
    opened: &[u8],
    refusal: &'static str,
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    opened
        .try_into()
        .map(Zeroizing::new)
        .map_err(|_| SyncError::crypto(refusal))
}
