//! Signed access events: `accessEvent.ts` of `@tearleads/crypto`.

use std::borrow::Cow;

use crate::canonical::{CanonicalJson, KeyingHashDomain, keying_domain_hash};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::enums::{
    AccessEventType, AccessObjectKind, expected_object_kind_for_event_type,
    normalize_access_event_type, normalize_access_object_kind,
};
use crate::keying::reader::{
    assert_exact_keys, normalize_unique_sorted_strings, read_hash_string,
    read_nullable_hash_string, read_signed_at, read_string, read_string_array, read_version,
};
use crate::keying::signed_name::read_access_event_name;
use crate::keying::{
    Draft, JsRecord, JsString, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode,
    Obligations, decode_canonical_signature, domain_frame, domain_hash,
    normalize_canonical_json_value, refuse,
};

const LABEL: &str = "access event";

const UNSIGNED_KEYS: [&str; 13] = [
    "bodyHash",
    "dependencyManifestHashes",
    "eventId",
    "eventType",
    "objectId",
    "objectKind",
    "organizationId",
    "previousManifestHash",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerUserId",
    "version",
];

const SIGNED_KEYS: [&str; 14] = [
    "bodyHash",
    "dependencyManifestHashes",
    "eventId",
    "eventType",
    "objectId",
    "objectKind",
    "organizationId",
    "previousManifestHash",
    "signature",
    "signedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "signerUserId",
    "version",
];

/// An access event before it is signed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsignedAccessEvent<'t> {
    /// The event's id, a name its signer chose.
    pub event_id: &'t str,
    /// What the event does.
    pub event_type: AccessEventType,
    /// The kind of object it does it to, which its type decides.
    pub object_kind: AccessObjectKind,
    /// The object.
    pub object_id: JsString<'t>,
    /// The organization the object belongs to.
    pub organization_id: JsString<'t>,
    /// The manifest the event follows, or `None` for an object's first.
    pub previous_manifest_hash: Option<&'t str>,
    /// The manifests the event depends on, in canonical order.
    pub dependency_manifest_hashes: Vec<JsString<'t>>,
    /// The hash of the event's body.
    pub body_hash: &'t str,
    /// The user who signed.
    pub signer_user_id: JsString<'t>,
    /// The device that signed.
    pub signer_device_id: &'t str,
    /// The fingerprint of the key that signed.
    pub signer_key_fingerprint: &'t str,
    /// When the event was signed.
    pub signed_at: &'t str,
}

impl<'t> UnsignedAccessEvent<'t> {
    /// `normalizeUnsignedAccessEvent`: the event `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what an event requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        Self::read(assert_exact_keys(value, &UNSIGNED_KEYS, LABEL)?)
    }

    fn read(record: JsRecord<'t>) -> KeyingResult<Self> {
        let event_type = normalize_access_event_type(record.get("eventType"), LABEL)?;
        let object_kind = normalize_access_object_kind(record.get("objectKind"), LABEL)?;
        let expected = expected_object_kind_for_event_type(event_type);
        if object_kind != expected {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                format!(
                    "access event {} must use objectKind {}",
                    event_type.as_str(),
                    expected.as_str()
                ),
            );
        }
        read_version(record, LABEL)?;
        Ok(Self {
            event_id: read_access_event_name(record, "eventId")?,
            event_type,
            object_kind,
            object_id: read_string(record, "objectId", LABEL)?,
            organization_id: read_string(record, "organizationId", LABEL)?,
            previous_manifest_hash: read_nullable_hash_string(
                record,
                "previousManifestHash",
                LABEL,
            )?,
            dependency_manifest_hashes: normalize_unique_sorted_strings(
                read_string_array(record, "dependencyManifestHashes", LABEL)?,
                "access event dependencyManifestHashes",
            )?,
            body_hash: read_hash_string(record, "bodyHash", LABEL)?,
            signer_user_id: read_string(record, "signerUserId", LABEL)?,
            signer_device_id: read_access_event_name(record, "signerDeviceId")?,
            signer_key_fingerprint: read_hash_string(record, "signerKeyFingerprint", LABEL)?,
            signed_at: read_signed_at(record, "signedAt", LABEL)?,
        })
    }

    fn entries(&self) -> Vec<(Cow<'t, str>, Draft<'t>)> {
        let entries: [(&'static str, Draft<'t>); 13] = [
            ("version", 1_u32.into()),
            ("eventId", self.event_id.into()),
            ("eventType", self.event_type.as_str().into()),
            ("objectKind", self.object_kind.as_str().into()),
            ("objectId", self.object_id.into()),
            ("organizationId", self.organization_id.into()),
            ("previousManifestHash", self.previous_manifest_hash.into()),
            (
                "dependencyManifestHashes",
                self.dependency_manifest_hashes.clone().into(),
            ),
            ("bodyHash", self.body_hash.into()),
            ("signerUserId", self.signer_user_id.into()),
            ("signerDeviceId", self.signer_device_id.into()),
            ("signerKeyFingerprint", self.signer_key_fingerprint.into()),
            ("signedAt", self.signed_at.into()),
        ];
        entries
            .into_iter()
            .map(|(key, value)| (Cow::Borrowed(key), value))
            .collect()
    }

    /// The event as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::Object(self.entries())
    }
}

/// `accessEventSigningBytes`: the bytes an event's signature covers.
///
/// # Errors
///
/// The serializer's refusal of an id that is not well-formed Unicode.
pub fn access_event_signing_bytes(event: &UnsignedAccessEvent<'_>) -> KeyingResult<Vec<u8>> {
    domain_frame(KeyingHashDomain::AccessEventSigning, event.draft())
}

/// A signed access event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessEvent<'t> {
    /// What was signed.
    pub unsigned: UnsignedAccessEvent<'t>,
    /// The signature, as the artifact spells it.
    pub signature: JsString<'t>,
}

impl<'t> AccessEvent<'t> {
    /// `normalizeAccessEvent`: the signed event `value` holds.
    ///
    /// # Errors
    ///
    /// As [`UnsignedAccessEvent::normalize`], then for a signature that is no
    /// string.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &SIGNED_KEYS, LABEL)?;
        Ok(Self {
            unsigned: UnsignedAccessEvent::read(record)?,
            signature: read_string(record, "signature", LABEL)?,
        })
    }

    /// The event as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let mut entries = self.unsigned.entries();
        entries.push((Cow::Borrowed("signature"), self.signature.into()));
        Draft::Object(entries)
    }
}

/// `computeAccessEventBodyHash`: the hash an event commits to as its
/// `bodyHash`.
#[must_use]
pub fn access_event_body_hash(body: &CanonicalJson<'_>) -> [u8; 32] {
    keying_domain_hash(KeyingHashDomain::AccessEventBody, body)
}

/// `computeAccessEventHash`: the hash an access manifest commits to as its
/// `eventHash`.
///
/// # Errors
///
/// The serializer's refusal of a string that is not well-formed Unicode.
pub fn access_event_hash(event: &AccessEvent<'_>) -> KeyingResult<[u8; 32]> {
    domain_hash(KeyingHashDomain::AccessEvent, event.draft())
}

/// The body of an event being verified.
#[derive(Debug, Clone, Copy)]
pub enum AccessEventBody<'t> {
    /// The body itself.
    Value(JsValue<'t>),
    /// The hash of a body its caller already found to be canonical JSON: one
    /// too long to cross into the core whole.
    Hash([u8; 32]),
}

/// A signed access event that verified, once its signature holds.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedAccessEvent<'t> {
    /// The event.
    pub event: AccessEvent<'t>,
    /// The event's body, with every object's keys in canonical order. `None`
    /// when only the body's hash was given.
    pub body: Option<CanonicalJson<'t>>,
    /// The event's hash.
    pub event_hash: [u8; 32],
}

/// `verifySignedAccessEvent`: accepts a signed event and its body.
///
/// The event's structure, its body hash, and its signer's fingerprint are
/// checked first, as the TypeScript checks them. The signature is not checked
/// here: it is recorded in `obligations`, and the answer holds only if it
/// verifies.
///
/// # Errors
///
/// The refusal the TypeScript gives before it checks the signature.
pub fn verify_signed_access_event<'t>(
    body: AccessEventBody<'t>,
    event: JsValue<'t>,
    signer_public_key: &[u8],
    obligations: &mut Obligations,
) -> KeyingResult<VerifiedAccessEvent<'t>> {
    let body = match body {
        AccessEventBody::Value(body) => {
            Ok(normalize_canonical_json_value(body, "access event body")?)
        }
        AccessEventBody::Hash(hash) => Err(hash),
    };
    let event = AccessEvent::normalize(event)?;
    let body_hash = match &body {
        Ok(body) => access_event_body_hash(body),
        Err(hash) => *hash,
    };
    if encode_lower_hex(&body_hash) != event.unsigned.body_hash {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "access event body hash does not match body",
        );
    }
    if encode_lower_hex(&sha256_bytes(signer_public_key)) != event.unsigned.signer_key_fingerprint {
        return refuse(
            KeyingVerificationCode::SignerMismatch,
            "access event signer fingerprint does not match signer public key",
        );
    }
    let Some(signature) = event
        .signature
        .well_formed()
        .and_then(decode_canonical_signature)
    else {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            "access event signature invalid",
        );
    };
    obligations.require(
        signature,
        access_event_signing_bytes(&event.unsigned)?,
        signer_public_key,
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "access event signature verification failed",
        ),
    );
    let event_hash = access_event_hash(&event)?;
    Ok(VerifiedAccessEvent {
        event,
        body: body.ok(),
        event_hash,
    })
}
