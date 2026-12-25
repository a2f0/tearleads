//! Whether saved identity keys belong together.

use zeroize::Zeroizing;

use super::{IdentityKeyPairs, derive_identity_key_pairs, read_seed_phrase};
use crate::pqc::{
    ML_KEM1024_ENCAPS_SEED_BYTES, ml_dsa87_sign, ml_dsa87_verify, ml_kem1024_decapsulate,
    ml_kem1024_encapsulate,
};

const PROBE_MESSAGE: &[u8] = b"tearleads.identity-key-package.probe";

/// Why saved identity keys were refused. A check reports the first failure in this
/// order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdentityCheckError {
    /// The signing secret key cannot sign.
    SigningKeyUnusable,
    /// The signing secret key belongs to another public key.
    SigningKeysDiffer,
    /// The encapsulation secret key is unusable or belongs to another public key.
    EncapsulationKeysDiffer,
    /// The seed phrase is none.
    SeedPhraseInvalid,
    /// The seed phrase derives other keys.
    SeedPhraseDiffers,
}

/// Checks that each secret key belongs to its public key, and that `seed_phrase`, if
/// there is one, derives all of them. Returns the normalized phrase.
///
/// `randomness` comes from the host, so that nobody who hands over the keys knows what
/// they are tried with.
///
/// # Errors
///
/// Returns the first [`IdentityCheckError`] found.
pub fn check_identity_key_pairs(
    keys: &IdentityKeyPairs,
    seed_phrase: Option<&str>,
    randomness: &[u8; ML_KEM1024_ENCAPS_SEED_BYTES],
) -> Result<Option<Zeroizing<String>>, IdentityCheckError> {
    let signature = ml_dsa87_sign(PROBE_MESSAGE, &keys.signing_secret_key, &[], &[], true)
        .map_err(|_| IdentityCheckError::SigningKeyUnusable)?;
    if !ml_dsa87_verify(&signature, PROBE_MESSAGE, &keys.signing_public_key, &[]) {
        return Err(IdentityCheckError::SigningKeysDiffer);
    }
    if !encapsulation_keys_match(keys, randomness) {
        return Err(IdentityCheckError::EncapsulationKeysDiffer);
    }
    let Some(seed_phrase) = seed_phrase else {
        return Ok(None);
    };
    let phrase =
        read_seed_phrase(seed_phrase).map_err(|_| IdentityCheckError::SeedPhraseInvalid)?;
    let derived = derive_identity_key_pairs(&phrase.entropy)
        .map_err(|_| IdentityCheckError::SeedPhraseInvalid)?;
    // The public keys belong to these secret keys, as was just checked.
    if !ct_eq(&derived.signing_secret_key, &keys.signing_secret_key)
        || !ct_eq(
            &derived.encapsulation_secret_key,
            &keys.encapsulation_secret_key,
        )
    {
        return Err(IdentityCheckError::SeedPhraseDiffers);
    }
    Ok(Some(phrase.normalized))
}

fn ct_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (x, y) in left.iter().zip(right.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn encapsulation_keys_match(
    keys: &IdentityKeyPairs,
    randomness: &[u8; ML_KEM1024_ENCAPS_SEED_BYTES],
) -> bool {
    let Ok((ciphertext, sent)) = ml_kem1024_encapsulate(&keys.encapsulation_public_key, randomness)
    else {
        return false;
    };
    let sent = Zeroizing::new(sent);
    // A secret key of another pair answers with another secret, not with an error.
    ml_kem1024_decapsulate(&ciphertext, &keys.encapsulation_secret_key)
        .is_ok_and(|received| ct_eq(&Zeroizing::new(received), &sent))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{SEED_PHRASE_ENTROPY_BYTES, seed_phrase_from_entropy};

    const RANDOMNESS: [u8; ML_KEM1024_ENCAPS_SEED_BYTES] = [9; ML_KEM1024_ENCAPS_SEED_BYTES];

    fn keys_of(entropy: u8) -> IdentityKeyPairs {
        derive_identity_key_pairs(&[entropy; SEED_PHRASE_ENTROPY_BYTES]).unwrap()
    }

    fn phrase_of(entropy: u8) -> Zeroizing<String> {
        seed_phrase_from_entropy(&[entropy; SEED_PHRASE_ENTROPY_BYTES]).unwrap()
    }

    fn check(
        keys: &IdentityKeyPairs,
        phrase: Option<&str>,
    ) -> Result<Option<String>, IdentityCheckError> {
        check_identity_key_pairs(keys, phrase, &RANDOMNESS)
            .map(|phrase| phrase.map(|phrase| phrase.to_string()))
    }

    #[test]
    fn accepts_keys_that_belong_together_and_normalizes_the_phrase() {
        let phrase = phrase_of(1);
        assert_eq!(check(&keys_of(1), None), Ok(None));
        let typed = format!("  {}\n", phrase.to_uppercase().replace(' ', "  "));
        assert_eq!(
            check(&keys_of(1), Some(&typed)),
            Ok(Some(phrase.to_string()))
        );
    }

    #[test]
    fn names_the_signing_key_that_is_wrong() {
        let mut keys = keys_of(1);
        keys.signing_public_key = keys_of(2).signing_public_key;
        assert_eq!(
            check(&keys, None),
            Err(IdentityCheckError::SigningKeysDiffer)
        );
        let _ = keys.signing_secret_key.pop();
        assert_eq!(
            check(&keys, None),
            Err(IdentityCheckError::SigningKeyUnusable)
        );
    }

    #[test]
    fn refuses_encapsulation_keys_that_do_not_belong_together() {
        let mut swapped = keys_of(1);
        swapped.encapsulation_secret_key = keys_of(2).encapsulation_secret_key;
        let mut cut_secret = keys_of(1);
        let _ = cut_secret.encapsulation_secret_key.pop();
        let mut cut_public = keys_of(1);
        let _ = cut_public.encapsulation_public_key.pop();
        for keys in [swapped, cut_secret, cut_public] {
            assert_eq!(
                check(&keys, None),
                Err(IdentityCheckError::EncapsulationKeysDiffer)
            );
        }
    }

    #[test]
    fn refuses_a_phrase_that_is_none_or_derives_other_keys() {
        assert_eq!(
            check(&keys_of(1), Some("not a phrase")),
            Err(IdentityCheckError::SeedPhraseInvalid)
        );
        assert_eq!(
            check(&keys_of(1), Some(&phrase_of(2))),
            Err(IdentityCheckError::SeedPhraseDiffers)
        );
        // Each pair is genuine, but only one of them is the phrase's.
        let other = keys_of(2);
        let mut other_signing = keys_of(1);
        other_signing.signing_public_key = other.signing_public_key;
        other_signing.signing_secret_key = other.signing_secret_key;
        let mut other_encapsulation = keys_of(1);
        other_encapsulation.encapsulation_public_key = other.encapsulation_public_key;
        other_encapsulation.encapsulation_secret_key = other.encapsulation_secret_key;
        for keys in [other_signing, other_encapsulation] {
            assert_eq!(check(&keys, None), Ok(None));
            assert_eq!(
                check(&keys, Some(&phrase_of(1))),
                Err(IdentityCheckError::SeedPhraseDiffers)
            );
        }
    }
}
