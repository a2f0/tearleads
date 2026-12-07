//! The keys a policy chain's signatures are checked under, and the
//! signatures left to check.

use super::entry::PolicyChainEntry;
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

/// One signer's key, as `normalizePrincipalPolicySignerKey` accepted it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SignerKey<'t, 'k> {
    user_id: &'t str,
    fingerprint: &'t str,
    public_key: &'k [u8],
}

/// `buildPrincipalPolicySignerKeyMap`: the public keys a chain's signers
/// sign with, by user and key fingerprint.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PolicySignerKeys<'t, 'k> {
    keys: Vec<SignerKey<'t, 'k>>,
}

impl<'t, 'k> PolicySignerKeys<'t, 'k> {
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
    pub fn read(signers: JsValue<'t>, public_keys: &'k [Vec<u8>]) -> KeyingResult<Self> {
        let Some(signers) = signers.as_array() else {
            return invalid("principal policy signer keys must be an array");
        };
        if signers.len() != public_keys.len() {
            return refuse_error("principal policy signers do not pair with their public keys");
        }
        let mut read = Vec::with_capacity(signers.len());
        for (signer, public_key) in signers.iter().zip(public_keys) {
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
            read.push(SignerKey {
                user_id,
                fingerprint,
                public_key,
            });
        }
        let mut keys: Vec<SignerKey<'t, 'k>> = Vec::with_capacity(read.len());
        for key in read {
            if encode_lower_hex(&sha256_bytes(key.public_key)) != key.fingerprint {
                return refuse(
                    KeyingVerificationCode::SignerMismatch,
                    "principal policy signer key fingerprint does not match public key",
                );
            }
            let twice = keys
                .iter()
                .any(|held| held.user_id == key.user_id && held.fingerprint == key.fingerprint);
            if twice {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "principal policy signer key list contains a duplicate",
                );
            }
            keys.push(key);
        }
        Ok(Self { keys })
    }

    /// The key of the signer a state names: the key given for that user
    /// under that fingerprint.
    ///
    /// The TypeScript keyed its map by the user, a colon, and the
    /// fingerprint, and looked a state's signer up by the same text. A
    /// state's fingerprint is any text, so `user` with the fingerprint
    /// `x:<hex>` found the key of the user `user:x`. The user and the
    /// fingerprint are compared each on its own here, and
    /// `@tearleads/crypto` now looks up only a fingerprint that is one.
    #[must_use]
    pub fn key_for(&self, signer_user_id: &str, signer_key_fingerprint: &str) -> Option<&'k [u8]> {
        self.keys
            .iter()
            .find(|key| key.user_id == signer_user_id && key.fingerprint == signer_key_fingerprint)
            .map(|key| key.public_key)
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
/// The TypeScript reads a chain's signatures twice. Its first reading
/// refuses a state whose signer has no key, or whose signature is not
/// canonical base64 of a signature, before any signature's mathematics
/// runs. Such a state is recorded as an obligation with no signature, which
/// no key verifies, and nothing after it is recorded: whoever discharges the
/// obligations must refuse with the failure of the first that has no
/// signature before it checks any other.
pub fn require_policy_chain_signatures(
    chain: &[PolicyChainEntry<'_>],
    keys: &PolicySignerKeys<'_, '_>,
    obligations: &mut Obligations,
) {
    for entry in chain {
        let state = &entry.state;
        let Some(public_key) =
            keys.key_for(state.signer_user_id, state.signer_user_key_fingerprint)
        else {
            obligations.require(
                Vec::new(),
                Vec::new(),
                &[],
                KeyingRefusal::verification(
                    KeyingVerificationCode::MissingDependency,
                    "principal policy signer public key is unavailable",
                ),
            );
            return;
        };
        let Some(signature) = entry.signature.and_then(decode_canonical_signature) else {
            obligations.require(Vec::new(), Vec::new(), public_key, signature_mismatch());
            return;
        };
        obligations.require(
            signature,
            entry.frame.clone(),
            public_key,
            signature_mismatch(),
        );
    }
}
