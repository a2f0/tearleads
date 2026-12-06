//! FIPS 204 ML-DSA-87 and FIPS 203 ML-KEM-1024 Sans-I/O primitives.
//!
//! All randomness enters through explicit seed slices so this crate stays free
//! of OS/JS RNG dependencies and remains deterministically testable across
//! native Rust and WebAssembly targets.

use fips203::ml_kem_1024;
use fips203::traits::{Decaps as _, Encaps as _, KeyGen as _, SerDes as _};
use fips204::ml_dsa_87;
use fips204::traits::{KeyGen as _, SerDes as _, Signer as _, Verifier as _};

use crate::CoreError;

/// ML-DSA-87 public key size in bytes (FIPS 204).
pub const ML_DSA87_PUBLIC_KEY_BYTES: usize = ml_dsa_87::PK_LEN;
/// ML-DSA-87 secret key size in bytes (FIPS 204).
pub const ML_DSA87_SECRET_KEY_BYTES: usize = ml_dsa_87::SK_LEN;
/// ML-DSA-87 signature size in bytes (FIPS 204).
pub const ML_DSA87_SIGNATURE_BYTES: usize = ml_dsa_87::SIG_LEN;
/// ML-DSA-87 keygen and signing hedge seed size in bytes.
pub const ML_DSA87_SEED_BYTES: usize = 32;
/// Maximum FIPS 204 signing/verifying context length in bytes.
pub const ML_DSA87_MAX_CONTEXT_BYTES: usize = 255;

/// ML-KEM-1024 encapsulation (public) key size in bytes (FIPS 203).
pub const ML_KEM1024_PUBLIC_KEY_BYTES: usize = ml_kem_1024::EK_LEN;
/// ML-KEM-1024 decapsulation (secret) key size in bytes (FIPS 203).
pub const ML_KEM1024_SECRET_KEY_BYTES: usize = ml_kem_1024::DK_LEN;
/// ML-KEM-1024 ciphertext size in bytes (FIPS 203).
pub const ML_KEM1024_CIPHERTEXT_BYTES: usize = ml_kem_1024::CT_LEN;
/// ML-KEM-1024 keygen seed size in bytes (`d || z`, 32 + 32).
pub const ML_KEM1024_SEED_BYTES: usize = 64;
/// ML-KEM-1024 encapsulation randomness seed size in bytes.
pub const ML_KEM1024_ENCAPS_SEED_BYTES: usize = 32;
/// ML-KEM-1024 shared secret size in bytes.
pub const ML_KEM1024_SHARED_SECRET_BYTES: usize = 32;

/// Generates an ML-DSA-87 key pair from a 32-byte seed.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `seed` is not 32 bytes.
pub fn ml_dsa87_keygen(seed: &[u8]) -> Result<(Vec<u8>, Vec<u8>), CoreError> {
    let seed_arr: [u8; ML_DSA87_SEED_BYTES] = seed.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-DSA-87 signing seed must be {ML_DSA87_SEED_BYTES} bytes"
        ))
    })?;

    let (pk, sk) = ml_dsa_87::KG::keygen_from_seed(&seed_arr);
    Ok((pk.into_bytes().to_vec(), sk.into_bytes().to_vec()))
}

/// Signs `message` with an ML-DSA-87 secret key.
///
/// Passing an empty `randomness` slice produces a deterministic FIPS 204
/// signature (`rnd = [0; 32]`); passing 32 random bytes produces a hedged
/// signature.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `secret_key`, `randomness`, or
/// `context` fail FIPS 204 validation.
pub fn ml_dsa87_sign(
    message: &[u8],
    secret_key: &[u8],
    randomness: &[u8],
    context: &[u8],
) -> Result<Vec<u8>, CoreError> {
    if context.len() > ML_DSA87_MAX_CONTEXT_BYTES {
        return Err(CoreError::InvalidArgument(format!(
            "ML-DSA-87 context must be at most {ML_DSA87_MAX_CONTEXT_BYTES} bytes"
        )));
    }

    let sk_arr: [u8; ML_DSA87_SECRET_KEY_BYTES] = secret_key.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-DSA-87 signing requires a {ML_DSA87_SECRET_KEY_BYTES}-byte secret key"
        ))
    })?;
    let sk = ml_dsa_87::PrivateKey::try_from_bytes(sk_arr).map_err(|msg| {
        CoreError::InvalidArgument(format!("invalid ML-DSA-87 secret key: {msg}"))
    })?;

    let rnd: [u8; ML_DSA87_SEED_BYTES] = if randomness.is_empty() {
        [0u8; ML_DSA87_SEED_BYTES]
    } else {
        randomness.try_into().map_err(|_| {
            CoreError::InvalidArgument(format!(
                "ML-DSA-87 randomness must be empty or {ML_DSA87_SEED_BYTES} bytes"
            ))
        })?
    };

    let sig = sk
        .try_sign_with_seed(&rnd, message, context)
        .map_err(|msg| CoreError::InvalidArgument(format!("ML-DSA-87 signing failed: {msg}")))?;
    Ok(sig.to_vec())
}

/// Verifies an ML-DSA-87 signature against `message` and `public_key`.
///
/// Malformed keys, signatures, or overlong contexts return `false` rather than
/// throwing, matching Tearleads' verifier contract.
#[must_use]
pub fn ml_dsa87_verify(
    signature: &[u8],
    message: &[u8],
    public_key: &[u8],
    context: &[u8],
) -> bool {
    if context.len() > ML_DSA87_MAX_CONTEXT_BYTES {
        return false;
    }

    let Ok(sig_arr) = <[u8; ML_DSA87_SIGNATURE_BYTES]>::try_from(signature) else {
        return false;
    };
    let Ok(pk_arr) = <[u8; ML_DSA87_PUBLIC_KEY_BYTES]>::try_from(public_key) else {
        return false;
    };
    let Ok(pk) = ml_dsa_87::PublicKey::try_from_bytes(pk_arr) else {
        return false;
    };

    pk.verify(message, &sig_arr, context)
}

/// Generates an ML-KEM-1024 key pair from a 64-byte seed (`d || z`).
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `seed` is not 64 bytes.
pub fn ml_kem1024_keygen(seed: &[u8]) -> Result<(Vec<u8>, Vec<u8>), CoreError> {
    let (d_slice, z_slice) = seed
        .split_at_checked(32)
        .filter(|(_, z)| z.len() == 32)
        .ok_or_else(|| {
            CoreError::InvalidArgument(format!(
                "ML-KEM-1024 seed must be {ML_KEM1024_SEED_BYTES} bytes"
            ))
        })?;

    let d: [u8; 32] = d_slice.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 seed must be {ML_KEM1024_SEED_BYTES} bytes"
        ))
    })?;
    let z: [u8; 32] = z_slice.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 seed must be {ML_KEM1024_SEED_BYTES} bytes"
        ))
    })?;

    let (ek, dk) = ml_kem_1024::KG::keygen_from_seed(d, z);
    Ok((ek.into_bytes().to_vec(), dk.into_bytes().to_vec()))
}

/// Checks whether `public_key` satisfies FIPS 203 section 7.2 encapsulation-key
/// validation (exact length and all packed 12-bit coefficients strictly below `q = 3329`).
#[must_use]
pub fn ml_kem1024_is_valid_public_key(public_key: &[u8]) -> bool {
    let Ok(ek_arr) = <[u8; ML_KEM1024_PUBLIC_KEY_BYTES]>::try_from(public_key) else {
        return false;
    };
    ml_kem_1024::EncapsKey::try_from_bytes(ek_arr).is_ok()
}

/// Encapsulates a 32-byte shared secret for `public_key` using a 32-byte seed.
///
/// Returns `(ciphertext, shared_secret)`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `public_key` fails FIPS 203
/// validation or `seed` is not 32 bytes.
pub fn ml_kem1024_encapsulate(
    public_key: &[u8],
    seed: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), CoreError> {
    let ek_arr: [u8; ML_KEM1024_PUBLIC_KEY_BYTES] = public_key.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 public key must be {ML_KEM1024_PUBLIC_KEY_BYTES} bytes"
        ))
    })?;
    let ek = ml_kem_1024::EncapsKey::try_from_bytes(ek_arr).map_err(|msg| {
        CoreError::InvalidArgument(format!("invalid ML-KEM-1024 public key: {msg}"))
    })?;

    let seed_arr: [u8; ML_KEM1024_ENCAPS_SEED_BYTES] = seed.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 encapsulation seed must be {ML_KEM1024_ENCAPS_SEED_BYTES} bytes"
        ))
    })?;

    let (ss, ct) = ek.encaps_from_seed(&seed_arr);
    Ok((ct.into_bytes().to_vec(), ss.into_bytes().to_vec()))
}

/// Decapsulates `ciphertext` using `secret_key`, returning the 32-byte shared secret.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] if `ciphertext` or `secret_key` have
/// invalid lengths or fail FIPS 203 deserialization.
pub fn ml_kem1024_decapsulate(ciphertext: &[u8], secret_key: &[u8]) -> Result<Vec<u8>, CoreError> {
    let ct_arr: [u8; ML_KEM1024_CIPHERTEXT_BYTES] = ciphertext.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 ciphertext must be {ML_KEM1024_CIPHERTEXT_BYTES} bytes"
        ))
    })?;
    let ct = ml_kem_1024::CipherText::try_from_bytes(ct_arr).map_err(|msg| {
        CoreError::InvalidArgument(format!("invalid ML-KEM-1024 ciphertext: {msg}"))
    })?;

    let dk_arr: [u8; ML_KEM1024_SECRET_KEY_BYTES] = secret_key.try_into().map_err(|_| {
        CoreError::InvalidArgument(format!(
            "ML-KEM-1024 secret key must be {ML_KEM1024_SECRET_KEY_BYTES} bytes"
        ))
    })?;
    let dk = ml_kem_1024::DecapsKey::try_from_bytes(dk_arr).map_err(|msg| {
        CoreError::InvalidArgument(format!("invalid ML-KEM-1024 secret key: {msg}"))
    })?;

    let ss = dk.try_decaps(&ct).map_err(|msg| {
        CoreError::InvalidArgument(format!("ML-KEM-1024 decapsulation failed: {msg}"))
    })?;
    Ok(ss.into_bytes().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{encode_lower_hex, sha256_bytes};

    #[test]
    fn ml_dsa87_matches_noble_post_quantum_vectors() {
        let seed: Vec<u8> = (0u8..32).collect();
        let (pk, sk) = ml_dsa87_keygen(&seed).unwrap();
        assert_eq!(pk.len(), 2592);
        assert_eq!(sk.len(), 4896);
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&pk)),
            "91dc389cfaa01470b7f66eee45a4ae9026d154817c754dfe22298b3fa241ffcd"
        );
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&sk)),
            "764d3e223ed90c07bc91a0ab6ecd170e5c66ffe39f7039298596039a36005435"
        );

        let message = b"tearleads fips204 test vector";
        let sig_det = ml_dsa87_sign(message, &sk, &[], &[]).unwrap();
        assert_eq!(sig_det.len(), 4627);
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&sig_det)),
            "e0ae199f5752baa7e15038df2a6a174f17947a4f66d105c25f21ad18be3a4a1a"
        );
        assert!(ml_dsa87_verify(&sig_det, message, &pk, &[]));
        assert!(!ml_dsa87_verify(&sig_det, b"tampered", &pk, &[]));

        let rand: Vec<u8> = (200u8..232).collect();
        let sig_hedged = ml_dsa87_sign(message, &sk, &rand, &[]).unwrap();
        assert_eq!(sig_hedged.len(), 4627);
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&sig_hedged)),
            "930638af6913c596a57f55fe1b8c5cf0c3fee04094dc95a6a81d793a3e46b1f0"
        );
        assert!(ml_dsa87_verify(&sig_hedged, message, &pk, &[]));
    }

    #[test]
    fn ml_kem1024_matches_noble_post_quantum_vectors() {
        let seed: Vec<u8> = (0u8..64).collect();
        let (pk, sk) = ml_kem1024_keygen(&seed).unwrap();
        assert_eq!(pk.len(), 1568);
        assert_eq!(sk.len(), 3168);
        assert!(ml_kem1024_is_valid_public_key(&pk));
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&pk)),
            "c7b8fa0aa471d5ae18922d6ccad5b31e1d84f92ae723abfd13747018740a8530"
        );
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&sk)),
            "3a2a676c5a242ee683cb6097c8f3e64fbef4d90267f9250ec2beab8f99621fad"
        );

        let enc_seed: Vec<u8> = (100u8..132).collect();
        let (ct, ss) = ml_kem1024_encapsulate(&pk, &enc_seed).unwrap();
        assert_eq!(ct.len(), 1568);
        assert_eq!(ss.len(), 32);
        assert_eq!(
            encode_lower_hex(&sha256_bytes(&ct)),
            "1fe22ad629280fa1dc35fb4e640ab7cef0eae704976517f163d599966f231e9d"
        );
        assert_eq!(
            encode_lower_hex(&ss),
            "f64fab54e0b56ccc058bf30d5d5d9dc2023e266432bf4e8009fbbaf3c8602331"
        );

        let dec_ss = ml_kem1024_decapsulate(&ct, &sk).unwrap();
        assert_eq!(dec_ss, ss);
    }

    #[test]
    fn ml_kem1024_rejects_out_of_range_public_key_coefficients() {
        let mut bad_pk = vec![0xffu8; ML_KEM1024_PUBLIC_KEY_BYTES];
        assert!(!ml_kem1024_is_valid_public_key(&bad_pk));
        bad_pk.truncate(10);
        assert!(!ml_kem1024_is_valid_public_key(&bad_pk));
    }
}
