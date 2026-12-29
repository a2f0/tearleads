//! Root-signed identity proof-of-possession statements (`root_identity_pop`).
//!
//! Every user's root ML-DSA-87 signing key signs a `root_identity_pop`
//! statement at registration binding `userId`, `identityTrustDomain`,
//! `rootSigningKeyFingerprint`, `rootRecoveryKeyFingerprint`, and the
//! identity-link v1 `identityBundleFingerprint`. That statement is served on
//! `GET /auth/user-identity/:userId` and committed into the transparency log as
//! a [`RootIdentityPopLeaf`] so root-identity leaves authenticate key
//! possession rather than logging unsigned public keys.

use super::json_read::{check_version, expect_exact_object, read_hash, read_string};
use super::leaf::{RootIdentityPopLeaf, TransparencyLeaf};
use super::leaf_validate::{
    sha256_hex, validate_hex_digest, validate_key_segment, validate_non_empty,
};
use crate::canonical::{KeyingHashDomain, parse_canonical_json_within};
use crate::encode_lower_hex;
use crate::identity::user_identity_bundle_fingerprint;
use crate::keying::base64::encode_canonical_base64;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{
    Draft, KeyingRefusal, KeyingResult, KeyingVerificationCode, canonical_text,
    decode_canonical_signature, domain_frame, domain_hash, is_canonical_signed_at, refuse,
};
use crate::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_dsa87_sign, ml_dsa87_verify,
};

/// Wire version of `root_identity_pop` statements.
pub const ROOT_IDENTITY_POP_VERSION: u32 = 1;

/// Signing suite of `root_identity_pop` statements.
pub const ROOT_IDENTITY_POP_SUITE: &str = "ml-dsa87-root-identity-pop-v1";

const LABEL: &str = "root identity proof of possession";

const SIGNED_KEYS: [&str; 9] = [
    "identityBundleFingerprint",
    "identityTrustDomain",
    "rootRecoveryKeyFingerprint",
    "rootSigningKeyFingerprint",
    "signature",
    "signedAt",
    "suite",
    "userId",
    "version",
];

fn validate_root_public_keys(
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
) -> KeyingResult<()> {
    if root_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{LABEL} root signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"),
        );
    }
    if root_recovery_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{LABEL} root recovery public key must be {ML_KEM1024_PUBLIC_KEY_BYTES} bytes"),
        );
    }
    Ok(())
}

/// Unsigned canonical payload of a `root_identity_pop` statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsignedRootIdentityPop {
    /// Owning user identifier.
    pub user_id: String,
    /// Deployment identity trust domain committed into `identity_bundle_fingerprint`.
    pub identity_trust_domain: String,
    /// Root ML-DSA-87 signing public key SHA-256 hex fingerprint.
    pub root_signing_key_fingerprint: String,
    /// Root ML-KEM-1024 recovery/encapsulation public key SHA-256 hex fingerprint.
    pub root_recovery_key_fingerprint: String,
    /// Identity-link v1 bundle commitment hex digest.
    pub identity_bundle_fingerprint: String,
    /// Canonical UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub signed_at: String,
}

impl UnsignedRootIdentityPop {
    /// Builds an unsigned statement from the user's raw root public keys.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if `user_id`, `identity_trust_domain`,
    /// `signed_at`, or either root public key length is malformed.
    pub fn from_root_keys(
        user_id: impl Into<String>,
        identity_trust_domain: impl Into<String>,
        root_signing_public_key: &[u8],
        root_recovery_public_key: &[u8],
        signed_at: impl Into<String>,
    ) -> KeyingResult<Self> {
        validate_root_public_keys(root_signing_public_key, root_recovery_public_key)?;
        let user_id = user_id.into();
        let identity_trust_domain = identity_trust_domain.into();
        let signed_at = signed_at.into();
        let statement = Self {
            root_signing_key_fingerprint: sha256_hex(root_signing_public_key),
            root_recovery_key_fingerprint: sha256_hex(root_recovery_public_key),
            identity_bundle_fingerprint: user_identity_bundle_fingerprint(
                &identity_trust_domain,
                &user_id,
                root_signing_public_key,
                root_recovery_public_key,
            ),
            user_id,
            identity_trust_domain,
            signed_at,
        };
        statement.validate()?;
        Ok(statement)
    }

    /// Validates syntactic field invariants.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_key_segment(&self.user_id, "root_identity_pop.userId")?;
        validate_non_empty(
            &self.identity_trust_domain,
            "root_identity_pop.identityTrustDomain",
        )?;
        validate_hex_digest(
            &self.root_signing_key_fingerprint,
            "root_identity_pop.rootSigningKeyFingerprint",
        )?;
        validate_hex_digest(
            &self.root_recovery_key_fingerprint,
            "root_identity_pop.rootRecoveryKeyFingerprint",
        )?;
        validate_hex_digest(
            &self.identity_bundle_fingerprint,
            "root_identity_pop.identityBundleFingerprint",
        )?;
        if !is_canonical_signed_at(&self.signed_at) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "root_identity_pop.signedAt must be a canonical UTC ISO-8601 timestamp",
            );
        }
        Ok(())
    }

    /// Canonical payload draft (without `signature`).
    #[must_use]
    pub fn draft(&self) -> Draft<'_> {
        Draft::object([
            ("version", f64::from(ROOT_IDENTITY_POP_VERSION).into()),
            ("suite", ROOT_IDENTITY_POP_SUITE.into()),
            ("userId", self.user_id.as_str().into()),
            (
                "identityTrustDomain",
                self.identity_trust_domain.as_str().into(),
            ),
            (
                "rootSigningKeyFingerprint",
                self.root_signing_key_fingerprint.as_str().into(),
            ),
            (
                "rootRecoveryKeyFingerprint",
                self.root_recovery_key_fingerprint.as_str().into(),
            ),
            (
                "identityBundleFingerprint",
                self.identity_bundle_fingerprint.as_str().into(),
            ),
            ("signedAt", self.signed_at.as_str().into()),
        ])
    }

    /// The bytes signed by the root ML-DSA-87 key under
    /// `tearleads.keying.root-identity-pop-signing`.
    ///
    /// # Errors
    ///
    /// Returns any validation or canonical serialization refusal.
    pub fn signing_bytes(&self) -> KeyingResult<Vec<u8>> {
        self.validate()?;
        domain_frame(KeyingHashDomain::RootIdentityPopSigning, self.draft())
    }

    /// The 32-byte commitment digest (`statementHash`) under
    /// `tearleads.keying.root-identity-pop`, covering the unsigned fields so the
    /// digest is independent of hedged ML-DSA-87 signature randomness.
    ///
    /// # Errors
    ///
    /// Returns any validation or canonical serialization refusal.
    pub fn statement_hash(&self) -> KeyingResult<[u8; 32]> {
        self.validate()?;
        domain_hash(KeyingHashDomain::RootIdentityPop, self.draft())
    }
}

/// Signed `root_identity_pop` statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedRootIdentityPop {
    /// Unsigned canonical statement fields.
    pub unsigned: UnsignedRootIdentityPop,
    /// Canonical base64 ML-DSA-87 signature over `unsigned.signing_bytes()`.
    pub signature: String,
}

impl SignedRootIdentityPop {
    /// Serializes this signed statement as canonical JSON.
    ///
    /// # Errors
    ///
    /// Returns any validation or canonical serialization refusal.
    pub fn to_canonical_json(&self) -> KeyingResult<String> {
        self.unsigned.validate()?;
        let _ = decode_canonical_signature(&self.signature).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                format!("{LABEL} signature is invalid"),
            )
        })?;
        let mut draft = self.unsigned.draft();
        if let Draft::Object(entries) = &mut draft {
            entries.push((
                std::borrow::Cow::Borrowed("signature"),
                self.signature.as_str().into(),
            ));
        }
        canonical_text(draft)
    }
}

/// A `root_identity_pop` statement whose keys, bundle commitment, and ML-DSA-87
/// signature have been cryptographically verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedRootIdentityPop {
    /// Verified signed statement.
    pub signed: SignedRootIdentityPop,
    /// 64-character lowercase hex `statementHash`.
    pub statement_hash: String,
}

impl VerifiedRootIdentityPop {
    /// Converts this verified proof-of-possession statement into its canonical
    /// [`TransparencyLeaf::RootIdentityPop`].
    #[must_use]
    pub fn to_transparency_leaf(&self) -> TransparencyLeaf {
        TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
            user_id: self.signed.unsigned.user_id.clone(),
            root_signing_key_fingerprint: self.signed.unsigned.root_signing_key_fingerprint.clone(),
            root_recovery_key_fingerprint: self
                .signed
                .unsigned
                .root_recovery_key_fingerprint
                .clone(),
            identity_bundle_fingerprint: self.signed.unsigned.identity_bundle_fingerprint.clone(),
            statement_hash: self.statement_hash.clone(),
        })
    }
}

/// Signs `unsigned` with `root_signing_secret_key` using ML-DSA-87.
///
/// # Errors
///
/// Refuses with `invalid_shape` if `unsigned` or signing key/randomness inputs
/// are invalid.
pub fn sign_root_identity_pop(
    unsigned: UnsignedRootIdentityPop,
    root_signing_secret_key: &[u8],
    randomness: &[u8],
    deterministic: bool,
) -> KeyingResult<SignedRootIdentityPop> {
    let bytes = unsigned.signing_bytes()?;
    let signature = ml_dsa87_sign(
        &bytes,
        root_signing_secret_key,
        randomness,
        &[],
        deterministic,
    )
    .map_err(|err| {
        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, err.to_string())
    })?;
    Ok(SignedRootIdentityPop {
        unsigned,
        signature: encode_canonical_base64(&signature),
    })
}

/// Parses and cryptographically verifies a signed `root_identity_pop` JSON
/// statement against the user's raw root signing and recovery public keys and
/// deployment trust domain.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `object_mismatch`,
/// `signer_mismatch`, `hash_mismatch`, or `signature_mismatch`.
pub fn verify_root_identity_pop(
    signed_json: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    expected_identity_trust_domain: &str,
    expected_user_id: Option<&str>,
) -> KeyingResult<VerifiedRootIdentityPop> {
    validate_root_public_keys(root_signing_public_key, root_recovery_public_key)?;
    let value = parse_canonical_json_within(signed_json, MAX_KEYING_ARTIFACT_VALUES)?;
    let record = expect_exact_object(&value, &SIGNED_KEYS, LABEL)?;
    check_version(record, ROOT_IDENTITY_POP_VERSION, LABEL)?;
    let suite = read_string(record, "suite", LABEL)?;
    if suite != ROOT_IDENTITY_POP_SUITE {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            format!("{LABEL}.suite is unsupported"),
        );
    }
    let unsigned = UnsignedRootIdentityPop {
        user_id: read_string(record, "userId", LABEL)?,
        identity_trust_domain: read_string(record, "identityTrustDomain", LABEL)?,
        root_signing_key_fingerprint: read_hash(record, "rootSigningKeyFingerprint", LABEL)?,
        root_recovery_key_fingerprint: read_hash(record, "rootRecoveryKeyFingerprint", LABEL)?,
        identity_bundle_fingerprint: read_hash(record, "identityBundleFingerprint", LABEL)?,
        signed_at: read_string(record, "signedAt", LABEL)?,
    };
    unsigned.validate()?;

    if let Some(expected_user) = expected_user_id
        && unsigned.user_id != expected_user
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            format!("{LABEL}.userId does not match expected user"),
        );
    }
    if unsigned.identity_trust_domain != expected_identity_trust_domain {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            format!("{LABEL}.identityTrustDomain does not match expected trust domain"),
        );
    }
    if sha256_hex(root_signing_public_key) != unsigned.root_signing_key_fingerprint {
        return refuse(
            KeyingVerificationCode::SignerMismatch,
            format!("{LABEL}.rootSigningKeyFingerprint does not match root signing public key"),
        );
    }
    if sha256_hex(root_recovery_public_key) != unsigned.root_recovery_key_fingerprint {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            format!("{LABEL}.rootRecoveryKeyFingerprint does not match root recovery public key"),
        );
    }
    let expected_bundle = user_identity_bundle_fingerprint(
        expected_identity_trust_domain,
        &unsigned.user_id,
        root_signing_public_key,
        root_recovery_public_key,
    );
    if unsigned.identity_bundle_fingerprint != expected_bundle {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            format!("{LABEL}.identityBundleFingerprint does not match root public keys"),
        );
    }

    let signature_text = read_string(record, "signature", LABEL)?;
    let signature_bytes = decode_canonical_signature(&signature_text).ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            format!("{LABEL} signature is invalid"),
        )
    })?;
    let signing_bytes = unsigned.signing_bytes()?;
    if !ml_dsa87_verify(
        &signature_bytes,
        &signing_bytes,
        root_signing_public_key,
        &[],
    ) {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            format!("{LABEL} signature verification failed"),
        );
    }

    let statement_hash = encode_lower_hex(&unsigned.statement_hash()?);
    Ok(VerifiedRootIdentityPop {
        signed: SignedRootIdentityPop {
            unsigned,
            signature: signature_text,
        },
        statement_hash,
    })
}
