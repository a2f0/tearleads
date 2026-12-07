//! Principal states: the signed header of a group's or an organization's
//! membership, grants, and key.
//!
//! A state is signed and hashed over its frame, the JSON text of its fields in
//! a fixed order ([`PrincipalState::frame`]). It is read as the type its
//! TypeScript declares for each field, so a field that holds another type is
//! refused where the TypeScript carried whatever it was handed.

use super::text::ObjectText;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::limits::{ML_KEM1024_PUBLIC_KEY_BYTES, SIGNED_AT_CONTRACT};
use crate::keying::{
    JsRecord, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    PrincipalPolicyValidationCode, decode_canonical_signature, is_canonical_signed_at, refuse,
    refuse_error, refuse_principal_policy,
};

/// The domain a principal state is signed under.
const DOMAIN: &str = "tearleads.principal-state";
/// The one membership mode a principal state has.
const MEMBERSHIP_MODE: &str = "projection";
/// The largest integer a double holds exactly: `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

const INVALID_VERSION: &str = "Principal state version must be a positive safe integer";
const INVALID_AUTHORITY: &str = "Principal state externalAuthority is invalid";
const NOT_CANONICAL_KEY: &str =
    "Principal state encapsulationPublicKey must use canonical base64 encoding";
const SIGNATURE_MISMATCH: &str = "Principal state signature verification failed";

/// The number, if `Number.isSafeInteger` accepts the value and it is at
/// least one.
pub(super) fn positive_safe_integer(value: JsValue<'_>) -> Option<f64> {
    value.as_number().filter(|number| {
        number.is_finite() && number.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(number)
    })
}

/// The number, if `Number.isInteger` accepts the value and it is not below
/// zero. Negative zero is refused: JSON does not carry it into the frame.
fn count(value: JsValue<'_>) -> Option<f64> {
    value.as_number().filter(|number| {
        number.is_finite()
            && number.fract() == 0.0
            && *number >= 0.0
            && !(*number == 0.0 && number.is_sign_negative())
    })
}

fn must_be_well_formed<T>(field: &str) -> KeyingResult<T> {
    refuse_error(format!(
        "Principal state {field} must be a well-formed string"
    ))
}

/// A field that must be a string that is not empty. `refusal` says what the
/// field is refused as, after its name, when it is no string or is empty.
fn text<'t>(state: JsRecord<'t>, field: &str, refusal: &str) -> KeyingResult<&'t str> {
    let value = state.get(field);
    match value.well_formed_str() {
        Some(text) if !text.is_empty() => Ok(text),
        // A string with a lone surrogate is not empty, and no frame holds one.
        None if value.is_string() => must_be_well_formed(field),
        _ => refuse_error(format!("Principal state {field} {refusal}")),
    }
}

/// The state before the one a principal state follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviousStateHash<'t> {
    /// The state has no `prevStateHash`, so its frame has none either.
    Absent,
    /// `null`: the state is its principal's first.
    None,
    /// The hash of the state before.
    Hash(&'t str),
}

/// The signed head of the principal that authorized a state.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PrincipalStateExternalAuthority<'t> {
    /// The authorizing group. Its principal type is always `group`.
    pub principal_id: &'t str,
    /// The version of the authorizing group's state.
    pub version: f64,
    /// Its key epoch.
    pub key_epoch: f64,
    /// Its state hash.
    pub state_hash: &'t str,
    /// Its key fingerprint.
    pub key_fingerprint: &'t str,
}

impl<'t> PrincipalStateExternalAuthority<'t> {
    pub(super) fn read(value: JsValue<'t>) -> Option<Self> {
        let authority = value.as_record()?;
        let text = |field| {
            authority
                .get(field)
                .well_formed_str()
                .filter(|text| !text.is_empty())
        };
        // Read in the order the TypeScript checks them.
        if authority.get("principalType").well_formed_str() != Some("group") {
            return None;
        }
        Some(Self {
            principal_id: text("principalId")?,
            version: positive_safe_integer(authority.get("version"))?,
            key_epoch: positive_safe_integer(authority.get("keyEpoch"))?,
            state_hash: text("stateHash")?,
            key_fingerprint: text("keyFingerprint")?,
        })
    }

    fn write(&self, out: &mut String) {
        ObjectText::open(out)
            .string("principalType", "group")
            .string("principalId", self.principal_id)
            .number("version", self.version)
            .number("keyEpoch", self.key_epoch)
            .string("stateHash", self.state_hash)
            .string("keyFingerprint", self.key_fingerprint)
            .close();
    }
}

/// An unsigned principal state every check of
/// `normalizeUnsignedPrincipalState` accepted. Its membership mode is
/// `projection`, the one mode there is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PrincipalState<'t> {
    /// `group` or `organization`. A state is not refused for another type
    /// here: the verifier of the policy it belongs to decides that.
    pub principal_type: &'t str,
    /// The principal.
    pub principal_id: &'t str,
    /// The state's version: a safe integer, one or more.
    pub version: f64,
    /// The state before.
    pub prev_state_hash: PreviousStateHash<'t>,
    /// The principal's key epoch: a safe integer, one or more.
    pub key_epoch: f64,
    /// The principal's ML-KEM-1024 public key, in canonical base64.
    pub encapsulation_public_key: &'t str,
    /// SHA-256 of that key, in lowercase hex.
    pub key_fingerprint: &'t str,
    /// The root of the member set.
    pub membership_root: &'t str,
    /// The root of the member envelopes.
    pub member_envelopes_root: &'t str,
    /// The root of the projection.
    pub projection_root: &'t str,
    /// The root of the container grants.
    pub grant_root: &'t str,
    /// The hash of the encrypted payload's ciphertext.
    pub payload_ciphertext_hash: &'t str,
    /// How many members the projection has: an integer, zero or more.
    pub member_count: f64,
    /// How many container grants the state has: an integer, zero or more.
    pub grant_count: f64,
    /// The head that authorized the state, if another principal did.
    pub external_authority: Option<PrincipalStateExternalAuthority<'t>>,
    /// When the state was signed: a canonical timestamp.
    pub signed_at: &'t str,
    /// The signing device's name.
    pub signer_device_id: &'t str,
    /// The signing user.
    pub signer_user_id: &'t str,
    /// The fingerprint of the signing user's key.
    pub signer_user_key_fingerprint: &'t str,
}

impl<'t> PrincipalState<'t> {
    /// `normalizeUnsignedPrincipalState`: the state `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a state requires, in
    /// the order the TypeScript checks them: a plain `Error`, or a
    /// `PrincipalPolicyValidationError` (`invalid_artifact`) for the key.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let Some(state) = value.as_record() else {
            return refuse_error(INVALID_VERSION);
        };
        let Some(version) = positive_safe_integer(state.get("version")) else {
            return refuse_error(INVALID_VERSION);
        };
        let Some(key_epoch) = positive_safe_integer(state.get("keyEpoch")) else {
            return refuse_error("Principal state key epoch must be a positive safe integer");
        };
        let principal_id = text(state, "principalId", "cannot be empty")?;
        let encapsulation_public_key = text(state, "encapsulationPublicKey", "cannot be empty")?;
        let key_fingerprint = text(state, "keyFingerprint", "cannot be empty")?;
        let signer_device_id = text(state, "signerDeviceId", "cannot be empty")?;
        let signer_user_id = text(state, "signerUserId", "cannot be empty")?;
        let signer_user_key_fingerprint =
            text(state, "signerUserKeyFingerprint", "cannot be empty")?;
        let signed_at = state
            .get("signedAt")
            .well_formed_str()
            .filter(|text| is_canonical_signed_at(text));
        let Some(signed_at) = signed_at else {
            return refuse_error(format!(
                "Principal state signedAt must be {SIGNED_AT_CONTRACT}"
            ));
        };
        if state.get("membershipMode").well_formed_str() != Some(MEMBERSHIP_MODE) {
            return refuse_error("Principal state membershipMode is unsupported");
        }
        let membership_root = text(state, "membershipRoot", "is required")?;
        let projection_root = text(state, "projectionRoot", "is required")?;
        let grant_root = text(state, "grantRoot", "is required")?;
        let member_envelopes_root = text(state, "memberEnvelopesRoot", "is required")?;
        let payload_ciphertext_hash = text(state, "payloadCiphertextHash", "is required")?;
        let Some(member_count) = count(state.get("memberCount")) else {
            return refuse_error("Principal state memberCount must be a non-negative integer");
        };
        let Some(grant_count) = count(state.get("grantCount")) else {
            return refuse_error("Principal state grantCount must be a non-negative integer");
        };
        check_encapsulation_key(encapsulation_public_key, key_fingerprint)?;
        // The TypeScript checked neither of the next two and carried what it
        // was handed into the frame, so they are read where it copied them.
        let principal_type = state.get("principalType");
        let Some(principal_type) = principal_type.well_formed_str() else {
            if principal_type.is_string() {
                return must_be_well_formed("principalType");
            }
            return refuse_error("Principal state principalType must be a string");
        };
        let prev_state_hash = read_previous_state_hash(state.get("prevStateHash"))?;
        let authority = state.get("externalAuthority");
        let external_authority = if authority.is_null() {
            None
        } else {
            let Some(authority) = PrincipalStateExternalAuthority::read(authority) else {
                return refuse_error(INVALID_AUTHORITY);
            };
            Some(authority)
        };
        Ok(Self {
            principal_type,
            principal_id,
            version,
            prev_state_hash,
            key_epoch,
            encapsulation_public_key,
            key_fingerprint,
            membership_root,
            member_envelopes_root,
            projection_root,
            grant_root,
            payload_ciphertext_hash,
            member_count,
            grant_count,
            external_authority,
            signed_at,
            signer_device_id,
            signer_user_id,
            signer_user_key_fingerprint,
        })
    }

    /// `encodeUnsignedPrincipalState`: the bytes the state's signature and
    /// hash cover.
    #[must_use]
    pub fn frame(&self) -> Vec<u8> {
        let mut out = String::with_capacity(self.encapsulation_public_key.len() + 1024);
        let mut frame = ObjectText::open(&mut out);
        frame
            .string("domain", DOMAIN)
            .string("principalType", self.principal_type)
            .string("principalId", self.principal_id)
            .number("version", self.version);
        match self.prev_state_hash {
            // `JSON.stringify` leaves out a property that is `undefined`.
            PreviousStateHash::Absent => {}
            PreviousStateHash::None => {
                frame.null("prevStateHash");
            }
            PreviousStateHash::Hash(hash) => {
                frame.string("prevStateHash", hash);
            }
        }
        frame
            .number("keyEpoch", self.key_epoch)
            .string("encapsulationPublicKey", self.encapsulation_public_key)
            .string("keyFingerprint", self.key_fingerprint)
            .string("membershipMode", MEMBERSHIP_MODE)
            .string("membershipRoot", self.membership_root)
            .string("memberEnvelopesRoot", self.member_envelopes_root)
            .string("projectionRoot", self.projection_root)
            .string("grantRoot", self.grant_root)
            .string("payloadCiphertextHash", self.payload_ciphertext_hash)
            .number("memberCount", self.member_count)
            .number("grantCount", self.grant_count);
        match &self.external_authority {
            None => {
                frame.null("externalAuthority");
            }
            Some(authority) => {
                frame.value("externalAuthority", |out| authority.write(out));
            }
        }
        frame
            .string("signedAt", self.signed_at)
            .string("signerDeviceId", self.signer_device_id)
            .string("signerUserId", self.signer_user_id)
            .string("signerUserKeyFingerprint", self.signer_user_key_fingerprint)
            .close();
        out.into_bytes()
    }

    /// `computePrincipalStateHash`: SHA-256 of the state's frame.
    #[must_use]
    pub fn hash(&self) -> [u8; 32] {
        sha256_bytes(&self.frame())
    }
}

fn read_previous_state_hash(value: JsValue<'_>) -> KeyingResult<PreviousStateHash<'_>> {
    if value.is_undefined() {
        return Ok(PreviousStateHash::Absent);
    }
    if value.is_null() {
        return Ok(PreviousStateHash::None);
    }
    match value.well_formed_str() {
        Some(hash) => Ok(PreviousStateHash::Hash(hash)),
        None if value.is_string() => must_be_well_formed("prevStateHash"),
        None => refuse_error("Principal state prevStateHash must be a string or null"),
    }
}

/// `validatePrincipalEncapsulationKey`: the key is canonical base64 of an
/// ML-KEM-1024 public key, and the fingerprint is its SHA-256.
fn check_encapsulation_key(key: &str, fingerprint: &str) -> KeyingResult<()> {
    let invalid = PrincipalPolicyValidationCode::InvalidArtifact;
    let Some(bytes) = decode_canonical_base64(key) else {
        return refuse_principal_policy(invalid, NOT_CANONICAL_KEY);
    };
    if bytes.len() != ML_KEM1024_PUBLIC_KEY_BYTES {
        return refuse_principal_policy(
            invalid,
            format!(
                "Principal state encapsulationPublicKey must contain exactly \
                 {ML_KEM1024_PUBLIC_KEY_BYTES} bytes"
            ),
        );
    }
    if encode_lower_hex(&sha256_bytes(&bytes)) != fingerprint {
        return refuse_principal_policy(
            invalid,
            "Principal state keyFingerprint does not match encapsulationPublicKey",
        );
    }
    Ok(())
}

/// `verifySignedPrincipalStateResult`: the state `value` holds, once its
/// signature over the state's frame holds under `public_key`.
///
/// The signature is not checked here. It is recorded in `obligations`, and
/// the answer stands only if it verifies.
///
/// # Errors
///
/// `invalid_shape` with the message of the refusal
/// [`PrincipalState::normalize`] gives, whatever its class; then
/// `signature_mismatch` for a signature that is not canonical base64 of an
/// ML-DSA-87 signature.
pub fn verify_signed_principal_state<'t>(
    value: JsValue<'t>,
    public_key: &[u8],
    obligations: &mut Obligations,
) -> KeyingResult<PrincipalState<'t>> {
    let state = PrincipalState::normalize(value)
        .or_else(|refusal| refuse(KeyingVerificationCode::InvalidShape, refusal.message))?;
    let mismatch = || {
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            SIGNATURE_MISMATCH,
        )
    };
    let signature = value
        .as_record()
        .and_then(|record| record.get("signature").well_formed_str())
        .and_then(decode_canonical_signature)
        .ok_or_else(mismatch)?;
    obligations.require(signature, state.frame(), public_key, mismatch());
    Ok(state)
}
