//! Keying verification refusals.
//!
//! A keying verifier answers a refused input with one stable code and a
//! message. The codes are the `KeyingVerificationCode` values of
//! `@tearleads/crypto`, and callers branch on them, so a refusal keeps its code
//! wherever its verifier runs.

use tearleads_proto::v1 as proto;
use thiserror::Error;

/// Why a keying verifier refused its input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyingVerificationCode {
    /// A set held the same entry twice.
    DuplicateEntry,
    /// Two artifacts claim the same position.
    Equivocation,
    /// A hash is malformed or does not match what it commits to.
    HashMismatch,
    /// A domain, version, or kind is not one this verifier supports.
    InvalidDomain,
    /// The input does not have the shape its artifact requires.
    InvalidShape,
    /// A key epoch reuses key material or an epoch id.
    KeyEpochReuse,
    /// An artifact the input depends on is absent.
    MissingDependency,
    /// The input is about another object than the one expected.
    ObjectMismatch,
    /// The input is older than a state already accepted.
    Rollback,
    /// A signature does not verify.
    SignatureMismatch,
    /// The signer is not the one the artifact names.
    SignerMismatch,
    /// The input does not build on the current predecessor.
    StalePredecessor,
    /// The signer may not make this change.
    Unauthorized,
}

impl KeyingVerificationCode {
    /// Every code, in the order `@tearleads/crypto` lists them.
    pub const ALL: [Self; 13] = [
        Self::DuplicateEntry,
        Self::Equivocation,
        Self::HashMismatch,
        Self::InvalidDomain,
        Self::InvalidShape,
        Self::KeyEpochReuse,
        Self::MissingDependency,
        Self::ObjectMismatch,
        Self::Rollback,
        Self::SignatureMismatch,
        Self::SignerMismatch,
        Self::StalePredecessor,
        Self::Unauthorized,
    ];

    /// The code as `@tearleads/crypto` spells it, such as `invalid_shape`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DuplicateEntry => "duplicate_entry",
            Self::Equivocation => "equivocation",
            Self::HashMismatch => "hash_mismatch",
            Self::InvalidDomain => "invalid_domain",
            Self::InvalidShape => "invalid_shape",
            Self::KeyEpochReuse => "key_epoch_reuse",
            Self::MissingDependency => "missing_dependency",
            Self::ObjectMismatch => "object_mismatch",
            Self::Rollback => "rollback",
            Self::SignatureMismatch => "signature_mismatch",
            Self::SignerMismatch => "signer_mismatch",
            Self::StalePredecessor => "stale_predecessor",
            Self::Unauthorized => "unauthorized",
        }
    }
}

impl From<KeyingVerificationCode> for proto::KeyingVerificationCode {
    fn from(code: KeyingVerificationCode) -> Self {
        match code {
            KeyingVerificationCode::DuplicateEntry => Self::DuplicateEntry,
            KeyingVerificationCode::Equivocation => Self::Equivocation,
            KeyingVerificationCode::HashMismatch => Self::HashMismatch,
            KeyingVerificationCode::InvalidDomain => Self::InvalidDomain,
            KeyingVerificationCode::InvalidShape => Self::InvalidShape,
            KeyingVerificationCode::KeyEpochReuse => Self::KeyEpochReuse,
            KeyingVerificationCode::MissingDependency => Self::MissingDependency,
            KeyingVerificationCode::ObjectMismatch => Self::ObjectMismatch,
            KeyingVerificationCode::Rollback => Self::Rollback,
            KeyingVerificationCode::SignatureMismatch => Self::SignatureMismatch,
            KeyingVerificationCode::SignerMismatch => Self::SignerMismatch,
            KeyingVerificationCode::StalePredecessor => Self::StalePredecessor,
            KeyingVerificationCode::Unauthorized => Self::Unauthorized,
        }
    }
}

/// A refused keying input: the code callers branch on and a message for people.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{message}")]
pub struct KeyingVerificationError {
    /// The stable refusal code.
    pub code: KeyingVerificationCode,
    /// What was wrong with the input.
    pub message: String,
}

impl KeyingVerificationError {
    /// A refusal with `code` and `message`.
    #[must_use]
    pub fn new(code: KeyingVerificationCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// An `invalid_shape` refusal.
    #[must_use]
    pub fn invalid_shape(message: impl Into<String>) -> Self {
        Self::new(KeyingVerificationCode::InvalidShape, message)
    }
}

impl From<KeyingVerificationError> for proto::KeyingRefusal {
    fn from(error: KeyingVerificationError) -> Self {
        Self {
            code: proto::KeyingVerificationCode::from(error.code).into(),
            message: error.message,
            kind: proto::KeyingErrorKind::Verification.into(),
            policy_code: proto::PrincipalPolicyValidationCode::Unspecified.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_code_keeps_its_typescript_spelling_and_its_wire_value() {
        let spelled: Vec<&str> = KeyingVerificationCode::ALL
            .iter()
            .map(|code| code.as_str())
            .collect();
        assert_eq!(
            spelled,
            [
                "duplicate_entry",
                "equivocation",
                "hash_mismatch",
                "invalid_domain",
                "invalid_shape",
                "key_epoch_reuse",
                "missing_dependency",
                "object_mismatch",
                "rollback",
                "signature_mismatch",
                "signer_mismatch",
                "stale_predecessor",
                "unauthorized",
            ]
        );
        for (index, code) in KeyingVerificationCode::ALL.into_iter().enumerate() {
            let wire = proto::KeyingVerificationCode::from(code);
            // Wire values follow the list order, after the unspecified zero.
            assert_eq!(i32::from(wire), i32::try_from(index).unwrap() + 1);
            // The generated name is the TypeScript code in upper snake case.
            assert_eq!(
                wire.as_str_name(),
                format!("KEYING_VERIFICATION_CODE_{}", code.as_str().to_uppercase())
            );
        }
    }

    #[test]
    fn a_refusal_carries_its_code_and_message_onto_the_wire() {
        let refusal = proto::KeyingRefusal::from(KeyingVerificationError::new(
            KeyingVerificationCode::HashMismatch,
            "hash differs",
        ));
        assert_eq!(
            refusal.code,
            i32::from(proto::KeyingVerificationCode::HashMismatch)
        );
        assert_eq!(refusal.message, "hash differs");
        assert_eq!(
            refusal.kind,
            i32::from(proto::KeyingErrorKind::Verification)
        );
        assert_eq!(refusal.policy_code, 0);
        assert_eq!(
            KeyingVerificationError::invalid_shape("bad").to_string(),
            "bad"
        );
    }
}
