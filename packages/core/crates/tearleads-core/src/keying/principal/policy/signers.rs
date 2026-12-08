//! The keys a policy chain's signatures are checked under, and the
//! signatures left to check.

use super::entry::PolicyChainEntry;
use super::stream_store::{DetachedSignerKeys, take_detached_signer_keys};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::reader::is_sha256_hex;
use crate::keying::{
    JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    decode_canonical_signature, refuse, refuse_error,
};

fn invalid<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidShape, message)
}

/// Validates one signer record and its raw key bytes (Pass 1 of signer reading).
pub(super) fn validate_signer_record<'t>(
    signer: JsValue<'t>,
    public_key: &[u8],
) -> KeyingResult<(&'t str, &'t str)> {
    let Some(signer) = signer.as_record() else {
        return invalid("principal policy signer key must be an object");
    };
    let user = signer.get("userId");
    let Some(user_id) = user.well_formed_str() else {
        return invalid(if user.is_string() {
            "principal policy signer user must be a well-formed string"
        } else {
            "principal policy signer user must be a string"
        });
    };
    if user_id.is_empty() {
        return invalid("principal policy signer user missing");
    }
    let fingerprint = signer.get("signingKeyFingerprint").well_formed_str();
    let Some(fingerprint) = fingerprint.filter(|text| is_sha256_hex(text)) else {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "principal policy signer fingerprint must be a 64-character lowercase hex hash",
        );
    };
    if public_key.is_empty() {
        return invalid("principal policy signer public key missing");
    }
    Ok((user_id, fingerprint))
}

/// Verifies fingerprints and uniqueness of a signer-key set (Pass 2).
pub(super) fn verify_signer_keys(set: &DetachedSignerKeys) -> KeyingResult<()> {
    for (index, public_key) in set.keys.iter().enumerate() {
        let Some(user_id) = set.meta.get(index * 2) else {
            return invalid("principal policy signer user missing");
        };
        let Some(fingerprint) = set.meta.get(index * 2 + 1) else {
            return invalid("principal policy signer fingerprint missing");
        };
        if encode_lower_hex(&sha256_bytes(public_key)) != *fingerprint {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "principal policy signer key fingerprint does not match public key",
            );
        }
        for earlier in 0..index {
            if set.meta.get(earlier * 2) == Some(user_id)
                && set.meta.get(earlier * 2 + 1) == Some(fingerprint)
            {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "principal policy signer key list contains a duplicate",
                );
            }
        }
    }
    Ok(())
}

/// `buildPrincipalPolicySignerKeyMap`: the public keys a chain's signers
/// sign with, by user and key fingerprint.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PolicySignerKeys {
    keys: DetachedSignerKeys,
}

impl PolicySignerKeys {
    /// The keys `signers` names: an array of `{ userId,
    /// signingKeyFingerprint }`, each with its key at the same place in
    /// `public_keys`.
    ///
    /// # Errors
    ///
    /// For the first signer with no user, with a fingerprint that is not 64
    /// lowercase hex, or with no key: `invalid_shape`, `hash_mismatch`, or
    /// `invalid_shape`. Then, for the first whose fingerprint is not its
    /// key's, or that is given twice: `signer_mismatch` or
    /// `duplicate_entry`. A plain `Error` for signers and keys that do not
    /// pair, and `invalid_shape` for a signer that is not one, where the
    /// TypeScript threw the engine's `TypeError`.
    pub fn read(signers: JsValue<'_>, public_keys: &[Vec<u8>]) -> KeyingResult<Self> {
        let Some(signers) = signers.as_array() else {
            return invalid("principal policy signer keys must be an array");
        };
        if signers.len() != public_keys.len() {
            return refuse_error("principal policy signers do not pair with their public keys");
        }
        let mut set = DetachedSignerKeys {
            meta: Vec::with_capacity(signers.len() * 2),
            keys: Vec::with_capacity(signers.len()),
        };
        for (signer, public_key) in signers.iter().zip(public_keys) {
            let (user_id, fingerprint) = validate_signer_record(signer, public_key)?;
            set.meta.push(user_id.to_owned());
            set.meta.push(fingerprint.to_owned());
            set.keys.push(public_key.clone());
        }
        verify_signer_keys(&set)?;
        Ok(Self { keys: set })
    }

    /// Reads either inline `signers` + `public_keys` or a core-authenticated
    /// detached signer-keys handle from `StepPrincipalPolicy`.
    ///
    /// # Errors
    ///
    /// Returns a refusal if both inline keys and a detached handle are given,
    /// if the detached handle is invalid/consumed, or if inline reading fails.
    pub fn read_or_detached(
        signers: JsValue<'_>,
        public_keys: &[Vec<u8>],
        detached: Option<JsValue<'_>>,
    ) -> KeyingResult<Self> {
        if detached.is_some() && !public_keys.is_empty() {
            return refuse_error(
                "signer public keys and detached signer keys are mutually exclusive",
            );
        }
        if let Some(handle) = detached {
            return Ok(Self {
                keys: take_detached_signer_keys(handle)?,
            });
        }
        Self::read(signers, public_keys)
    }

    /// The key of the signer a state names: the key given for that user
    /// under that fingerprint.
    #[must_use]
    pub fn key_for(&self, signer_user_id: &str, signer_key_fingerprint: &str) -> Option<&[u8]> {
        for (index, public_key) in self.keys.keys.iter().enumerate() {
            if self.keys.meta.get(index * 2).map(String::as_str) == Some(signer_user_id)
                && self.keys.meta.get(index * 2 + 1).map(String::as_str)
                    == Some(signer_key_fingerprint)
            {
                return Some(public_key.as_slice());
            }
        }
        None
    }
}

fn signature_mismatch() -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::SignatureMismatch,
        "principal policy state signature verification failed",
    )
}

/// `verifyPrincipalPolicyChainSignatures`: records the signature of each
/// state of `chain`, in order, as an obligation.
///
/// The TypeScript reads a chain's signatures twice, and its first reading
/// refuses a state whose signer has no key, or whose signature is not
/// canonical base64 of a signature, before any signature's mathematics
/// runs. So every state's key and signature are read here before any
/// obligation is recorded: such a state refuses the chain with no signature
/// left to check.
///
/// # Errors
///
/// For the first state it applies to: `missing_dependency` for a signer
/// with no key, or `signature_mismatch` for a signature that is none.
pub fn require_policy_chain_signatures(
    chain: &[PolicyChainEntry<'_>],
    keys: &PolicySignerKeys,
    obligations: &mut Obligations,
) -> KeyingResult<()> {
    let mut read = Vec::with_capacity(chain.len());
    for entry in chain {
        let state = &entry.state;
        let Some(public_key) =
            keys.key_for(state.signer_user_id, state.signer_user_key_fingerprint)
        else {
            return refuse(
                KeyingVerificationCode::MissingDependency,
                "principal policy signer public key is unavailable",
            );
        };
        let Some(signature) = entry.signature.and_then(decode_canonical_signature) else {
            return Err(signature_mismatch());
        };
        read.push((signature, public_key));
    }
    for (entry, (signature, public_key)) in chain.iter().zip(read) {
        obligations.require(
            signature,
            entry.frame.clone(),
            public_key,
            signature_mismatch(),
        );
    }
    Ok(())
}
