//! Member envelopes: a principal's key wrapped for each of its members.

use super::collection::item_text;
use super::state::positive_safe_integer;
use super::text::ObjectText;
use crate::envelope::aead::AES_GCM_TAG_BYTES;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::limits::MAX_USER_KEY_EPOCH;
use crate::keying::reader::is_sha256_hex;
use crate::keying::{JsValue, KeyingRefusal, KeyingResult, PrincipalPolicyValidationCode};
use crate::pqc::{ML_KEM1024_CIPHERTEXT_BYTES, ML_KEM1024_SECRET_KEY_BYTES};

/// A principal's key wrapped for one member. Ordered by user id; a principal
/// has at most one envelope for a user.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PrincipalStateMemberEnvelope<'t> {
    /// The member.
    pub user_id: &'t str,
    /// The member's device state the key was wrapped under: 64 lowercase hex.
    pub user_device_state_hash: &'t str,
    /// The member's key epoch: 1 to `MAX_USER_KEY_EPOCH`.
    pub user_key_epoch: f64,
    /// The fingerprint of the member's key: 64 lowercase hex.
    pub member_key_fingerprint: &'t str,
    /// The ML-KEM-1024 ciphertext, in canonical base64.
    pub kem_cipher_text: &'t str,
    /// The wrapped principal key, in canonical base64.
    pub wrapped_key: &'t str,
}

pub(super) fn invalid_envelope(message: impl Into<String>) -> KeyingRefusal {
    KeyingRefusal::principal_policy(PrincipalPolicyValidationCode::InvalidArtifact, message)
}

/// An envelope as it was given. The TypeScript orders envelopes before it
/// checks one, so reading an envelope refuses nothing.
#[derive(Debug, Clone, Copy)]
pub(super) struct GivenEnvelope<'t> {
    pub(super) item: JsValue<'t>,
}

impl<'t> GivenEnvelope<'t> {
    /// The envelope's identity, if it is one: the member, the member's device
    /// state, key epoch, and key fingerprint.
    fn identity(&self) -> Option<(&'t str, &'t str, f64, &'t str)> {
        let record = self.item.as_record()?;
        let hash = |field| item_text(self.item, field).filter(|text| is_sha256_hex(text));
        Some((
            item_text(self.item, "userId").filter(|text| !text.is_empty())?,
            hash("userDeviceStateHash")?,
            positive_safe_integer(record.get("userKeyEpoch"))
                .filter(|epoch| *epoch <= f64::from(MAX_USER_KEY_EPOCH))?,
            hash("memberKeyFingerprint")?,
        ))
    }

    /// A field that is canonical base64 of exactly `bytes` bytes.
    fn sized(&self, field: &str, label: &str, bytes: usize) -> KeyingResult<&'t str> {
        let text = item_text(self.item, field);
        let Some((text, decoded)) =
            text.and_then(|text| Some((text, decode_canonical_base64(text)?)))
        else {
            return Err(invalid_envelope(format!(
                "{label} must use canonical base64 encoding"
            )));
        };
        if decoded.len() != bytes {
            return Err(invalid_envelope(format!(
                "{label} must contain exactly {bytes} bytes"
            )));
        }
        Ok(text)
    }
}

const INVALID_IDENTITY: &str = "Principal member envelope identity is invalid";

impl<'t> GivenEnvelope<'t> {
    pub(super) fn key(&self) -> &'t str {
        item_text(self.item, "userId").unwrap_or("")
    }

    pub(super) fn admit(&self) -> KeyingResult<()> {
        self.identity()
            .map(|_| ())
            .ok_or_else(|| invalid_envelope(INVALID_IDENTITY))
    }

    pub(super) fn finish(self) -> KeyingResult<PrincipalStateMemberEnvelope<'t>> {
        let Some((user_id, user_device_state_hash, user_key_epoch, member_key_fingerprint)) =
            self.identity()
        else {
            return Err(invalid_envelope(INVALID_IDENTITY));
        };
        Ok(PrincipalStateMemberEnvelope {
            user_id,
            user_device_state_hash,
            user_key_epoch,
            member_key_fingerprint,
            kem_cipher_text: self.sized(
                "kemCipherText",
                "Principal member envelope KEM ciphertext",
                ML_KEM1024_CIPHERTEXT_BYTES,
            )?,
            wrapped_key: self.sized(
                "wrappedKey",
                "Principal member envelope wrapped key",
                ML_KEM1024_SECRET_KEY_BYTES + AES_GCM_TAG_BYTES,
            )?,
        })
    }
}

impl PrincipalStateMemberEnvelope<'_> {
    pub(super) fn write(&self, out: &mut String) {
        ObjectText::open(out)
            .string("userId", self.user_id)
            .string("userDeviceStateHash", self.user_device_state_hash)
            .number("userKeyEpoch", self.user_key_epoch)
            .string("memberKeyFingerprint", self.member_key_fingerprint)
            .string("kemCipherText", self.kem_cipher_text)
            .string("wrappedKey", self.wrapped_key)
            .close();
    }
}
