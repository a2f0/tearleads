//! Keying verification: what every keying verifier is built from.
//!
//! A keying verifier decides whether a signed artifact (a write header, an
//! access manifest, a principal policy, a device state) is one its reader may
//! act on. The verifiers were written in TypeScript, and each port here must
//! accept what its TypeScript accepted and refuse what it refused, with the
//! same error, code, and message, checked in the same order. This module is
//! what makes that mechanical:
//!
//! - [`read_artifact`] reads an untrusted artifact as the JavaScript value it
//!   was ([`JsValue`]), so a reader sees what the TypeScript reader saw.
//! - [`reader`], [`enums`], and [`signed_name`] mirror the readers of
//!   `keying/core` in `@tearleads/crypto`, message for message.
//! - A [`Draft`] is a value on its way into canonical JSON; [`domain_hash`],
//!   [`domain_frame`], and [`canonical_text`] guard it as the TypeScript
//!   serializer does.
//! - A [`KeyingRefusal`] is the error the TypeScript threw; [`refuse`] is
//!   `throwVerification`.
//! - [`Obligations`] holds the signatures a verifier reached. The core never
//!   checks a signature: `@tearleads/crypto` checks them, in order.
//! - [`limits`] holds the bounds verifiers enforce.
//!
//! Each keying service has a module of its own below: [`document`],
//! [`container`], [`principal`], and [`device`]. The crate's README says how
//! to port a verifier into one.

mod artifact;
pub mod base64;
pub mod container;
pub mod device;
pub mod document;
pub mod enums;
mod error;
pub mod limits;
mod obligation;
pub mod principal;
pub mod reader;
mod signed_at;
pub mod signed_name;

#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) mod vectors;

pub use self::artifact::{
    Draft, JsArray, JsRecord, JsString, JsType, JsValue, JsValueKind, canonical_text, domain_frame,
    domain_hash, normalize_canonical_json_value, read_artifact, read_artifacts,
};
pub use self::error::{
    KeyingRefusal, KeyingRefusalKind, KeyingResult, KeyingVerificationCode,
    PrincipalPolicyValidationCode, refuse, refuse_error, refuse_principal_policy,
};
pub use self::obligation::{Obligations, SignatureObligation, decode_canonical_signature};
pub use self::signed_at::is_canonical_signed_at;
