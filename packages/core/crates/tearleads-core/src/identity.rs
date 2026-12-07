//! Identity seed phrases, the identity keys they derive, and the identity
//! bundle commitment.
//!
//! An identity seed phrase is a 24-word English BIP-39 mnemonic over 256 bits
//! of entropy. Derivation suite
//! `bip39-english-256-hkdf-sha256-ml-dsa87-ml-kem1024-v1` turns that entropy
//! into the identity's key generation seeds with HKDF-SHA256 under a fixed
//! salt and one `info` label per key:
//!
//! - 32 bytes for the ML-DSA-87 signing key pair, and
//! - 64 bytes (`d || z`) for the ML-KEM-1024 encapsulation key pair.
//!
//! The suite keys off the entropy itself. The BIP-39 PBKDF2-HMAC-SHA512 seed
//! is not part of it, so it is not implemented here.
//!
//! Entropy enters as an argument: the host draws it from its CSPRNG, and this
//! crate stays deterministic.

mod bip39;
mod bundle;
mod compat;
mod text;
mod wordlist;

use core::fmt;

use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

pub use self::bundle::user_identity_bundle_fingerprint;
use crate::CoreError;
use crate::pqc::{ML_DSA87_SEED_BYTES, ML_KEM1024_SEED_BYTES, ml_dsa87_keygen, ml_kem1024_keygen};

/// Entropy bytes behind an identity seed phrase.
pub const SEED_PHRASE_ENTROPY_BYTES: usize = bip39::ENTROPY_BYTES;
/// Words in an identity seed phrase.
pub const SEED_PHRASE_WORDS: usize = bip39::WORD_COUNT;

const HKDF_SALT: &[u8] = b"tearleads.identity-seed-phrase.hkdf-salt.v1";
const SIGNING_SEED_INFO: &[u8] = b"tearleads.identity-seed-phrase.ml-dsa87-signing-seed.v1";
const ENCAPSULATION_SEED_INFO: &[u8] =
    b"tearleads.identity-seed-phrase.ml-kem1024-encapsulation-seed.v1";

/// Why a seed phrase was refused. A reader reports the first failure in this
/// order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeedPhraseError {
    /// The phrase does not hold exactly [`SEED_PHRASE_WORDS`] words.
    WrongWordCount,
    /// A word is not in the BIP-39 English wordlist.
    UnknownWord,
    /// Every word is known, but the BIP-39 checksum does not match.
    InvalidChecksum,
}

/// A seed phrase that passed validation.
pub struct SeedPhrase {
    /// The phrase lowercased, with its words joined by single spaces.
    pub normalized: Zeroizing<String>,
    /// The 256 bits of entropy the phrase encodes.
    pub entropy: Zeroizing<[u8; SEED_PHRASE_ENTROPY_BYTES]>,
}

impl fmt::Debug for SeedPhrase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SeedPhrase").finish_non_exhaustive()
    }
}

/// The key generation seeds an identity's entropy derives.
pub struct IdentitySeeds {
    /// The ML-DSA-87 key generation seed.
    pub signing: Zeroizing<[u8; ML_DSA87_SEED_BYTES]>,
    /// The ML-KEM-1024 key generation seed (`d || z`).
    pub encapsulation: Zeroizing<[u8; ML_KEM1024_SEED_BYTES]>,
}

impl fmt::Debug for IdentitySeeds {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IdentitySeeds").finish_non_exhaustive()
    }
}

/// An identity's ML-DSA-87 signing and ML-KEM-1024 encapsulation key pairs.
pub struct IdentityKeyPairs {
    /// The ML-DSA-87 public key.
    pub signing_public_key: Vec<u8>,
    /// The ML-DSA-87 secret key.
    pub signing_secret_key: Zeroizing<Vec<u8>>,
    /// The ML-KEM-1024 encapsulation key.
    pub encapsulation_public_key: Vec<u8>,
    /// The ML-KEM-1024 decapsulation key.
    pub encapsulation_secret_key: Zeroizing<Vec<u8>>,
}

impl fmt::Debug for IdentityKeyPairs {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IdentityKeyPairs").finish_non_exhaustive()
    }
}

/// Encodes 32 bytes of entropy as a 24-word seed phrase.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `entropy` is not 32 bytes.
pub fn seed_phrase_from_entropy(entropy: &[u8]) -> Result<Zeroizing<String>, CoreError> {
    let entropy = Zeroizing::new(
        <[u8; SEED_PHRASE_ENTROPY_BYTES]>::try_from(entropy).map_err(|_| {
            CoreError::InvalidArgument(format!(
                "identity seed phrase entropy must be {SEED_PHRASE_ENTROPY_BYTES} bytes"
            ))
        })?,
    );
    bip39::encode(&entropy).ok_or_else(|| {
        CoreError::InvalidArgument("identity seed phrase entropy could not be encoded".to_owned())
    })
}

/// Lowercases `seed_phrase` and joins its whitespace-separated words with
/// single spaces. It does not validate: any text normalizes.
#[must_use]
pub fn normalize_seed_phrase(seed_phrase: &str) -> Zeroizing<String> {
    text::join_words(&text::lowercase(seed_phrase))
}

/// Reads a seed phrase, tolerating case and whitespace differences.
///
/// # Errors
///
/// Returns the first [`SeedPhraseError`] found: the word count, then an
/// unknown word, then the checksum.
pub fn read_seed_phrase(seed_phrase: &str) -> Result<SeedPhrase, SeedPhraseError> {
    let lowercased = text::lowercase(seed_phrase);
    if text::words(&lowercased).count() != SEED_PHRASE_WORDS {
        return Err(SeedPhraseError::WrongWordCount);
    }

    let mut indices = Zeroizing::new([0u16; SEED_PHRASE_WORDS]);
    for (slot, word) in indices.iter_mut().zip(text::words(&lowercased)) {
        *slot = text::word_index(word).ok_or(SeedPhraseError::UnknownWord)?;
    }
    let entropy = bip39::decode(&indices).ok_or(SeedPhraseError::InvalidChecksum)?;

    Ok(SeedPhrase {
        normalized: text::join_words(&lowercased),
        entropy,
    })
}

fn expand_seed<const N: usize>(
    hkdf: &Hkdf<Sha256>,
    info: &[u8],
) -> Result<Zeroizing<[u8; N]>, CoreError> {
    let mut seed = Zeroizing::new([0u8; N]);
    hkdf.expand(info, seed.as_mut_slice()).map_err(|_| {
        CoreError::InvalidArgument("identity seed length exceeds the HKDF-SHA256 limit".to_owned())
    })?;
    Ok(seed)
}

/// Derives the identity's key generation seeds from its entropy.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] only if a seed length exceeded the
/// HKDF-SHA256 output limit, which the fixed lengths do not.
pub fn derive_identity_seeds(
    entropy: &[u8; SEED_PHRASE_ENTROPY_BYTES],
) -> Result<IdentitySeeds, CoreError> {
    let hkdf = Hkdf::<Sha256>::new(Some(HKDF_SALT), entropy);
    Ok(IdentitySeeds {
        signing: expand_seed(&hkdf, SIGNING_SEED_INFO)?,
        encapsulation: expand_seed(&hkdf, ENCAPSULATION_SEED_INFO)?,
    })
}

/// Derives both identity key pairs from the identity's entropy.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] only if seed derivation or key
/// generation refused its fixed-length input.
pub fn derive_identity_key_pairs(
    entropy: &[u8; SEED_PHRASE_ENTROPY_BYTES],
) -> Result<IdentityKeyPairs, CoreError> {
    let seeds = derive_identity_seeds(entropy)?;
    let (signing_public_key, signing_secret_key) = ml_dsa87_keygen(seeds.signing.as_slice())?;
    let signing_secret_key = Zeroizing::new(signing_secret_key);
    let (encapsulation_public_key, encapsulation_secret_key) =
        ml_kem1024_keygen(seeds.encapsulation.as_slice())?;
    Ok(IdentityKeyPairs {
        signing_public_key,
        signing_secret_key,
        encapsulation_public_key,
        encapsulation_secret_key: Zeroizing::new(encapsulation_secret_key),
    })
}

#[cfg(test)]
mod tests;
