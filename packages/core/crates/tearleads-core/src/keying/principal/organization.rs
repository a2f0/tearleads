//! An organization's signed requests: the authorization for a fresh personal
//! organization to replace another, and a member's request to leave.
//!
//! Each is signed over canonical JSON of its fields under a domain. A field is
//! carried into that text as it is, so a value canonical JSON cannot hold is
//! refused in the serializer's words, as the TypeScript refused it.

use crate::keying::{
    Draft, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    canonical_text, decode_canonical_signature, refuse,
};

const REPLACEMENT_DOMAIN: &str = "tearleads.organization-replacement.v2";
const LEAVE_REQUEST_DOMAIN: &str = "tearleads.organization-leave-request.v3";

/// The fields of a replacement authorization its signature covers, in the
/// order the TypeScript writes them.
const REPLACEMENT_FIELDS: [&str; 13] = [
    "replacesOrganizationId",
    "organizationId",
    "rootContainerId",
    "userId",
    "organizationStateHash",
    "adminGroupId",
    "adminGroupStateHash",
    "memberGroupId",
    "memberGroupStateHash",
    "rootManifestHash",
    "rootMetadataDocumentId",
    "signerDeviceId",
    "signerKeyFingerprint",
];

/// The fields of a leave request's Members head, in the order the TypeScript
/// writes them.
const MEMBERS_HEAD_FIELDS: [&str; 5] = [
    "keyEpoch",
    "keyFingerprint",
    "principalId",
    "stateHash",
    "version",
];

/// The fields of a leave request after its Members head.
const LEAVE_REQUEST_FIELDS: [&str; 5] = [
    "organizationId",
    "requestedAt",
    "signerDeviceId",
    "signerKeyFingerprint",
    "userId",
];

const SIGNATURE_INVALID: &str = "Organization replacement signature is invalid";

/// What the serializer says of the first field of an object that has none of
/// its fields, which is how a value that is no object reads.
fn undefined<T>(path: &str) -> KeyingResult<T> {
    refuse(
        KeyingVerificationCode::InvalidShape,
        format!("payload.{path} is undefined"),
    )
}

/// `organizationReplacementSigningBytes`: the bytes a replacement
/// authorization's signature covers.
///
/// # Errors
///
/// `invalid_shape`, in the canonical serializer's words, for the first field
/// canonical JSON cannot hold.
pub fn organization_replacement_frame(payload: JsValue<'_>) -> KeyingResult<Vec<u8>> {
    let Some(payload) = payload.as_record() else {
        return undefined("replacesOrganizationId");
    };
    let mut fields = Vec::with_capacity(REPLACEMENT_FIELDS.len() + 1);
    fields.push(("domain".into(), Draft::from(REPLACEMENT_DOMAIN)));
    for field in REPLACEMENT_FIELDS {
        fields.push((field.into(), payload.get(field).into()));
    }
    canonical_text(Draft::Object(fields)).map(String::into_bytes)
}

/// `organizationLeaveRequestSigningBytes`: the bytes a leave request's
/// signature covers.
///
/// # Errors
///
/// As [`organization_replacement_frame`].
pub fn organization_leave_request_frame(payload: JsValue<'_>) -> KeyingResult<Vec<u8>> {
    let head = payload
        .as_record()
        .and_then(|payload| Some((payload, payload.get("membersHead").as_record()?)));
    let Some((payload, head)) = head else {
        return undefined("membersHead.keyEpoch");
    };
    let mut fields = Vec::with_capacity(LEAVE_REQUEST_FIELDS.len() + 2);
    fields.push(("domain".into(), Draft::from(LEAVE_REQUEST_DOMAIN)));
    fields.push((
        "membersHead".into(),
        Draft::Object(
            MEMBERS_HEAD_FIELDS
                .into_iter()
                .map(|field| (field.into(), head.get(field).into()))
                .collect(),
        ),
    ));
    for field in LEAVE_REQUEST_FIELDS {
        fields.push((field.into(), payload.get(field).into()));
    }
    canonical_text(Draft::Object(fields)).map(String::into_bytes)
}

/// `verifyOrganizationReplacementAuthorization`, for an authorization its
/// schema has accepted: it stands once its signature over its frame holds
/// under `public_key`.
///
/// The signature is not checked here. It is recorded in `obligations`, and
/// the answer stands only if it verifies.
///
/// # Errors
///
/// `signature_mismatch` for a signature that is not canonical base64 of an
/// ML-DSA-87 signature; the frame's refusal; then, behind the signature,
/// `object_mismatch` for an authorization that replaces its own
/// organization.
pub fn verify_organization_replacement(
    authorization: JsValue<'_>,
    public_key: &[u8],
    obligations: &mut Obligations,
) -> KeyingResult<()> {
    let mismatch = || {
        KeyingRefusal::verification(KeyingVerificationCode::SignatureMismatch, SIGNATURE_INVALID)
    };
    let malformed = || {
        refuse(
            KeyingVerificationCode::ObjectMismatch,
            "Organization replacement authorization is missing or malformed",
        )
    };
    let Some(record) = authorization.as_record() else {
        return malformed();
    };
    // The schema makes both ids strings. They are compared below, so an
    // authorization that reached here without one is refused, not compared.
    let (Some(organization), Some(replaced)) = (
        record.get("organizationId").well_formed_str(),
        record.get("replacesOrganizationId").well_formed_str(),
    ) else {
        return malformed();
    };
    let signature = record
        .get("signature")
        .well_formed_str()
        .and_then(decode_canonical_signature)
        .ok_or_else(mismatch)?;
    let frame = organization_replacement_frame(authorization)?;
    obligations.require(signature, frame, public_key, mismatch());
    if organization == replaced {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "Organization replacement does not name a fresh destination",
        );
    }
    Ok(())
}
