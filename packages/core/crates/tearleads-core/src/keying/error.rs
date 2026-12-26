//! Keying refusals: what a keying verifier answers when it refuses its input.
//!
//! `@tearleads/crypto` refuses by throwing, and its callers branch on the class
//! of what they catch and on its code. A refusal therefore carries its class
//! ([`KeyingRefusalKind`]), its code, and its message, and the adapter in
//! `@tearleads/crypto` throws the same error the TypeScript verifier threw.

use tearleads_proto::v1 as proto;
use thiserror::Error;

pub use crate::verification::KeyingVerificationCode;
use crate::verification::KeyingVerificationError;

/// The codes of `PrincipalPolicyValidationError` in `@tearleads/crypto`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PrincipalPolicyValidationCode {
    /// A signed artifact does not verify.
    InvalidArtifact,
    /// The input does not have the shape its artifact requires.
    InvalidShape,
    /// A state the input depends on is absent.
    MissingState,
    /// The input conflicts with a state already accepted.
    StateConflict,
    /// The signer may not sign this state.
    UnauthorizedSigner,
}

impl PrincipalPolicyValidationCode {
    /// Every code, in the order `@tearleads/crypto` lists them.
    pub const ALL: [Self; 5] = [
        Self::InvalidArtifact,
        Self::InvalidShape,
        Self::MissingState,
        Self::StateConflict,
        Self::UnauthorizedSigner,
    ];

    /// The code as `@tearleads/crypto` spells it, such as `missing_state`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::InvalidArtifact => "invalid_artifact",
            Self::InvalidShape => "invalid_shape",
            Self::MissingState => "missing_state",
            Self::StateConflict => "state_conflict",
            Self::UnauthorizedSigner => "unauthorized_signer",
        }
    }
}

impl From<PrincipalPolicyValidationCode> for proto::PrincipalPolicyValidationCode {
    fn from(code: PrincipalPolicyValidationCode) -> Self {
        match code {
            PrincipalPolicyValidationCode::InvalidArtifact => Self::InvalidArtifact,
            PrincipalPolicyValidationCode::InvalidShape => Self::InvalidShape,
            PrincipalPolicyValidationCode::MissingState => Self::MissingState,
            PrincipalPolicyValidationCode::StateConflict => Self::StateConflict,
            PrincipalPolicyValidationCode::UnauthorizedSigner => Self::UnauthorizedSigner,
        }
    }
}

/// Which error of `@tearleads/crypto` a refusal is rebuilt as.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyingRefusalKind {
    /// `KeyingVerificationError`, which `throwVerification` throws.
    Verification(KeyingVerificationCode),
    /// A plain `Error`, which has a message and no code.
    Error,
    /// `PrincipalPolicyValidationError`.
    PrincipalPolicyValidation(PrincipalPolicyValidationCode),
}

/// A refused keying input: the error its TypeScript verifier threw.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{message}")]
pub struct KeyingRefusal {
    /// The class of the error, and its code if the class has one.
    pub kind: KeyingRefusalKind,
    /// The error's message, exactly as the TypeScript verifier worded it.
    pub message: String,
    /// The user whose devices the refusal is about, if it is about anybody's. Only the engine
    /// says so: no TypeScript error has it.
    pub devices_of: Option<Box<String>>,
}

impl KeyingRefusal {
    #[inline(never)]
    fn new_kind(kind: KeyingRefusalKind, message: String) -> Self {
        Self {
            kind,
            message,
            devices_of: None,
        }
    }

    /// A `KeyingVerificationError` with `code` and `message`.
    #[must_use]
    pub fn verification(code: KeyingVerificationCode, message: impl Into<String>) -> Self {
        Self::new_kind(KeyingRefusalKind::Verification(code), message.into())
    }

    /// A plain `Error` with `message`.
    #[must_use]
    pub fn error(message: impl Into<String>) -> Self {
        Self::new_kind(KeyingRefusalKind::Error, message.into())
    }

    /// A `PrincipalPolicyValidationError` with `code` and `message`.
    #[must_use]
    pub fn principal_policy(
        code: PrincipalPolicyValidationCode,
        message: impl Into<String>,
    ) -> Self {
        Self::new_kind(
            KeyingRefusalKind::PrincipalPolicyValidation(code),
            message.into(),
        )
    }

    /// The verification code, if this refusal is a `KeyingVerificationError`.
    #[must_use]
    pub const fn verification_code(&self) -> Option<KeyingVerificationCode> {
        match self.kind {
            KeyingRefusalKind::Verification(code) => Some(code),
            KeyingRefusalKind::Error | KeyingRefusalKind::PrincipalPolicyValidation(_) => None,
        }
    }
}

/// What a keying verifier returns: its value, or the refusal it would throw.
pub type KeyingResult<T> = Result<T, KeyingRefusal>;

/// Refuses as `throwVerification(code, message)` does.
///
/// # Errors
///
/// Always: this is the refusal.
pub fn refuse<T>(code: KeyingVerificationCode, message: impl Into<String>) -> KeyingResult<T> {
    Err(KeyingRefusal::verification(code, message))
}

/// Refuses as `throw new Error(message)` does.
///
/// # Errors
///
/// Always: this is the refusal.
pub fn refuse_error<T>(message: impl Into<String>) -> KeyingResult<T> {
    Err(KeyingRefusal::error(message))
}

/// Refuses as `throwPrincipalPolicyValidationError(code, message)` does.
///
/// # Errors
///
/// Always: this is the refusal.
pub fn refuse_principal_policy<T>(
    code: PrincipalPolicyValidationCode,
    message: impl Into<String>,
) -> KeyingResult<T> {
    Err(KeyingRefusal::principal_policy(code, message))
}

impl From<KeyingVerificationError> for KeyingRefusal {
    fn from(error: KeyingVerificationError) -> Self {
        Self::verification(error.code, error.message)
    }
}

impl From<KeyingRefusal> for proto::KeyingRefusal {
    fn from(refusal: KeyingRefusal) -> Self {
        let unspecified_code = proto::KeyingVerificationCode::Unspecified;
        let unspecified_policy_code = proto::PrincipalPolicyValidationCode::Unspecified;
        let (kind, code, policy_code) = match refusal.kind {
            KeyingRefusalKind::Verification(code) => (
                proto::KeyingErrorKind::Verification,
                code.into(),
                unspecified_policy_code,
            ),
            KeyingRefusalKind::Error => (
                proto::KeyingErrorKind::Error,
                unspecified_code,
                unspecified_policy_code,
            ),
            KeyingRefusalKind::PrincipalPolicyValidation(code) => (
                proto::KeyingErrorKind::PrincipalPolicyValidation,
                unspecified_code,
                code.into(),
            ),
        };
        Self {
            code: code.into(),
            message: refusal.message,
            kind: kind.into(),
            policy_code: policy_code.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_policy_code_keeps_its_typescript_spelling_and_its_wire_value() {
        let spelled: Vec<&str> = PrincipalPolicyValidationCode::ALL
            .iter()
            .map(|code| code.as_str())
            .collect();
        assert_eq!(
            spelled,
            [
                "invalid_artifact",
                "invalid_shape",
                "missing_state",
                "state_conflict",
                "unauthorized_signer",
            ]
        );
        for (index, code) in PrincipalPolicyValidationCode::ALL.into_iter().enumerate() {
            let wire = proto::PrincipalPolicyValidationCode::from(code);
            assert_eq!(i32::from(wire), i32::try_from(index).unwrap() + 1);
            assert_eq!(
                wire.as_str_name(),
                format!(
                    "PRINCIPAL_POLICY_VALIDATION_CODE_{}",
                    code.as_str().to_uppercase()
                )
            );
        }
    }

    #[test]
    fn a_refusal_names_its_class_and_only_that_class_s_code_on_the_wire() {
        let verification: proto::KeyingRefusal =
            refuse::<()>(KeyingVerificationCode::Rollback, "older than accepted")
                .unwrap_err()
                .into();
        assert_eq!(
            verification.kind,
            i32::from(proto::KeyingErrorKind::Verification)
        );
        assert_eq!(
            verification.code,
            i32::from(proto::KeyingVerificationCode::Rollback)
        );
        assert_eq!(verification.policy_code, 0);
        assert_eq!(verification.message, "older than accepted");

        let plain: proto::KeyingRefusal =
            refuse_error::<()>("grant is invalid").unwrap_err().into();
        assert_eq!(plain.kind, i32::from(proto::KeyingErrorKind::Error));
        assert_eq!((plain.code, plain.policy_code), (0, 0));
        assert_eq!(plain.message, "grant is invalid");

        let policy: proto::KeyingRefusal = refuse_principal_policy::<()>(
            PrincipalPolicyValidationCode::StateConflict,
            "head moved",
        )
        .unwrap_err()
        .into();
        assert_eq!(
            policy.kind,
            i32::from(proto::KeyingErrorKind::PrincipalPolicyValidation)
        );
        assert_eq!(policy.code, 0);
        assert_eq!(
            policy.policy_code,
            i32::from(proto::PrincipalPolicyValidationCode::StateConflict)
        );
    }

    #[test]
    fn a_canonical_refusal_becomes_a_verification_refusal() {
        let refusal = KeyingRefusal::from(KeyingVerificationError::invalid_shape("bad"));
        assert_eq!(
            refusal.verification_code(),
            Some(KeyingVerificationCode::InvalidShape)
        );
        assert_eq!(refusal.to_string(), "bad");
        assert_eq!(KeyingRefusal::error("plain").verification_code(), None);
    }
}
