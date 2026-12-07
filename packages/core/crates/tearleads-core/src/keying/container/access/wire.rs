//! How the access verifiers' values cross: the messages of
//! `keying_container.proto` to and from the types of this module.

use tearleads_proto::v1 as proto;

use super::checkpoint::{AccessManifestCheckpointPath, AccessManifestLink, ChainResume};
use super::cited::Cited;
use super::event::UnsignedAccessEvent;
use super::identity::IdentityStateHead;
use super::manifest::{
    AccessEventEvidence, AccessManifest, AccessManifestExpectations, ExpectedAccessObject,
    HashedAccessManifest, UserDeviceHeads, hash_access_manifest,
};
use super::principal::{ReferencedPrincipalHead, ReferencedPrincipalKey};
use crate::CoreError;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{
    Draft, JsValue, KeyingRefusal, KeyingRefusalKind, KeyingResult, KeyingVerificationCode,
    PrincipalPolicyValidationCode, read_artifacts,
};

fn invalid(problem: &str) -> CoreError {
    CoreError::InvalidArgument(problem.to_owned())
}

/// The evidence `message` carries. A field that is absent reads as a value
/// that is neither a string nor `null`.
pub(crate) fn cited(message: Option<&proto::CitedText>) -> Cited<'_> {
    match message.and_then(|message| message.value.as_ref()) {
        Some(proto::cited_text::Value::Text(text)) => Cited::Text(text),
        Some(proto::cited_text::Value::Null(_)) => Cited::Null,
        None => Cited::Other,
    }
}

fn cited_wire(value: Cited<'_>) -> proto::CitedText {
    proto::CitedText {
        value: match value {
            Cited::Text(text) => Some(proto::cited_text::Value::Text(text.to_owned())),
            Cited::Null => Some(proto::cited_text::Value::Null(true)),
            Cited::Other => None,
        },
    }
}

/// One verified manifest of a checkpoint path.
pub(crate) fn link(message: &proto::AccessManifestLink) -> AccessManifestLink<'_> {
    AccessManifestLink {
        object_kind: cited(message.object_kind.as_ref()),
        object_id: cited(message.object_id.as_ref()),
        organization_id: cited(message.organization_id.as_ref()),
        epoch: message.epoch,
        manifest_hash: cited(message.manifest_hash.as_ref()),
        previous_manifest_hash: cited(message.previous_manifest_hash.as_ref()),
    }
}

/// The verified manifests of a checkpoint path, oldest first.
pub(crate) fn links(
    path: Option<&proto::AccessManifestCheckpointPath>,
) -> Vec<AccessManifestLink<'_>> {
    path.map(|path| path.predecessors.iter().map(link).collect())
        .unwrap_or_default()
}

/// The checkpoint path `message` carries, over `local_checkpoint` and
/// `predecessors` as they were read from it.
pub(crate) fn checkpoint_path<'t, 'e>(
    message: &'e proto::AccessManifestCheckpointPath,
    local_checkpoint: JsValue<'t>,
    predecessors: &'e [AccessManifestLink<'e>],
) -> AccessManifestCheckpointPath<'t, 'e> {
    AccessManifestCheckpointPath {
        local_checkpoint,
        predecessors,
        resume: message.resume.as_ref().map(|resume| ChainResume {
            expected_epoch: resume.expected_epoch,
            expected_previous_manifest_hash: cited(resume.expected_previous_manifest_hash.as_ref()),
        }),
        more: message.more,
    }
}

/// Where a checkpoint path resumes, as its answer carries it.
pub(crate) fn resume_wire(resume: ChainResume<'_>) -> proto::AccessManifestChainResume {
    proto::AccessManifestChainResume {
        expected_epoch: resume.expected_epoch,
        expected_previous_manifest_hash: Some(cited_wire(resume.expected_previous_manifest_hash)),
    }
}

/// What a manifest is held to, as a request carries it.
pub(crate) fn expectations(
    request: &proto::VerifyAccessManifestRequest,
) -> AccessManifestExpectations<'_> {
    let event = request.event.as_ref();
    AccessManifestExpectations {
        expected_manifest_hash: cited(request.expected_manifest_hash.as_ref()),
        event: AccessEventEvidence {
            event_hash: cited(event.and_then(|event| event.event_hash.as_ref())),
            object_kind: cited(event.and_then(|event| event.object_kind.as_ref())),
            object_id: cited(event.and_then(|event| event.object_id.as_ref())),
            organization_id: cited(event.and_then(|event| event.organization_id.as_ref())),
            previous_manifest_hash: cited(
                event.and_then(|event| event.previous_manifest_hash.as_ref()),
            ),
        },
        expected_object: request
            .expected_object
            .as_ref()
            .map(|expected| ExpectedAccessObject {
                object_kind: cited(expected.object_kind.as_ref()),
                object_id: cited(expected.object_id.as_ref()),
            }),
        expected_previous_manifest_hash: request
            .expected_previous_manifest_hash
            .as_ref()
            .map(|expected| cited(Some(expected))),
    }
}

/// The key a part of a list of heads comes after.
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] for a key of no principal type.
pub(crate) fn principal_key(
    message: &proto::ReferencedPrincipalKey,
) -> Result<ReferencedPrincipalKey<'_>, CoreError> {
    Ok(ReferencedPrincipalKey {
        principal_type: ManagedPrincipalKind::parse(&message.principal_type)
            .ok_or_else(|| invalid("after names no principal type"))?,
        principal_id: message.principal_id.as_str().into(),
    })
}

impl From<&ReferencedPrincipalHead<'_>> for proto::ReferencedPrincipalHeadValue {
    fn from(head: &ReferencedPrincipalHead<'_>) -> Self {
        Self {
            principal_type: head.principal_type.as_str().to_owned(),
            principal_id: head.principal_id.as_str().to_owned(),
            version: head.version,
            key_epoch: head.key_epoch,
            state_hash: head.state_hash.to_owned(),
            key_fingerprint: head.key_fingerprint.to_owned(),
        }
    }
}

impl From<&IdentityStateHead<'_>> for proto::IdentityStateHeadValue {
    fn from(head: &IdentityStateHead<'_>) -> Self {
        Self {
            identity_id: head.identity_id.as_str().to_owned(),
            version: head.version,
            state_hash: head.state_hash.to_owned(),
            previous_state_hash: head.previous_state_hash.map(str::to_owned),
        }
    }
}

/// A normalized event as its answer carries it. `signature` is empty for an
/// event that is not signed.
pub(crate) fn event_value(
    event: &UnsignedAccessEvent<'_>,
    signature: &str,
) -> proto::AccessEventValue {
    proto::AccessEventValue {
        event_id: event.event_id.to_owned(),
        event_type: event.event_type.as_str().to_owned(),
        object_kind: event.object_kind.as_str().to_owned(),
        object_id: event.object_id.as_str().to_owned(),
        organization_id: event.organization_id.as_str().to_owned(),
        previous_manifest_hash: event.previous_manifest_hash.map(str::to_owned),
        dependency_manifest_hashes: event
            .dependency_manifest_hashes
            .iter()
            .map(|hash| hash.as_str().to_owned())
            .collect(),
        body_hash: event.body_hash.to_owned(),
        signer_user_id: event.signer_user_id.as_str().to_owned(),
        signer_device_id: event.signer_device_id.to_owned(),
        signer_key_fingerprint: event.signer_key_fingerprint.to_owned(),
        signed_at: event.signed_at.to_owned(),
        signature: signature.to_owned(),
    }
}

impl From<&HashedAccessManifest<'_>> for proto::AccessManifestRead {
    fn from(hashed: &HashedAccessManifest<'_>) -> Self {
        let manifest = &hashed.manifest;
        Self {
            manifest: Some(proto::AccessManifestValue {
                object_kind: manifest.object_kind.as_str().to_owned(),
                object_id: manifest.object_id.as_str().to_owned(),
                organization_id: manifest.organization_id.as_str().to_owned(),
                epoch: manifest.epoch,
                previous_manifest_hash: manifest.previous_manifest_hash.map(str::to_owned),
                event_hash: manifest.event_hash.to_owned(),
                structural_hash: manifest.structural_hash.to_owned(),
                grant_root: manifest.grant_root.to_owned(),
                referenced_principal_heads: manifest
                    .referenced_principal_heads
                    .iter()
                    .map(Into::into)
                    .collect(),
                key_target_hash: manifest.key_target_hash.to_owned(),
            }),
            manifest_hash: hashed.manifest_hash.to_vec(),
        }
    }
}

/// The refusal `@tearleads/crypto` hands back for the core to answer with in
/// the verifier's order.
fn refusal(message: &proto::KeyingRefusal) -> Result<KeyingRefusal, CoreError> {
    let kind = match proto::KeyingErrorKind::try_from(message.kind) {
        Ok(proto::KeyingErrorKind::Verification) => KeyingVerificationCode::ALL
            .into_iter()
            .find(|code| i32::from(proto::KeyingVerificationCode::from(*code)) == message.code)
            .map(KeyingRefusalKind::Verification),
        Ok(proto::KeyingErrorKind::Error) => Some(KeyingRefusalKind::Error),
        Ok(proto::KeyingErrorKind::PrincipalPolicyValidation) => PrincipalPolicyValidationCode::ALL
            .into_iter()
            .find(|code| {
                i32::from(proto::PrincipalPolicyValidationCode::from(*code)) == message.policy_code
            })
            .map(KeyingRefusalKind::PrincipalPolicyValidation),
        Ok(proto::KeyingErrorKind::Unspecified) | Err(_) => None,
    };
    Ok(KeyingRefusal {
        kind: kind.ok_or_else(|| invalid("user_device_heads_refusal names no error"))?,
        message: message.message.clone(),
    })
}

/// Reads the manifest of a request and runs `verify` on it, normalized and
/// hashed, with the local checkpoint the request holds it to (`undefined` if
/// it carries none).
///
/// # Errors
///
/// Returns [`CoreError::InvalidArgument`] for a request that is not
/// well-formed: one without a manifest or what became of its user device
/// heads, with a detached hash that is no SHA-256 digest, or with an
/// artifact [`read_artifacts`] does not read.
pub(crate) fn read_manifest<T>(
    source: Option<&proto::AccessManifestSource>,
    local_checkpoint: Option<&proto::ArtifactJson>,
    verify: impl for<'t> FnOnce(HashedAccessManifest<'t>, JsValue<'t>) -> KeyingResult<T>,
) -> Result<KeyingResult<T>, CoreError> {
    use proto::access_manifest_source::UserDeviceHeadsSource;
    let source = source.ok_or_else(|| invalid("source is required"))?;
    let detached = source
        .detached_manifest_hash
        .as_deref()
        .map(<[u8; 32]>::try_from)
        .transpose()
        .map_err(|_| invalid("detached_manifest_hash must be a SHA-256 digest"))?;
    let (heads, refused) = match source.user_device_heads_source.as_ref() {
        // Normalized heads are a list; the text of anything else is not one.
        Some(UserDeviceHeadsSource::UserDeviceHeads(heads)) if heads.json.starts_with('[') => {
            (Some(heads), None)
        }
        Some(UserDeviceHeadsSource::UserDeviceHeads(_)) => {
            return Err(invalid("user_device_heads must be an array"));
        }
        Some(UserDeviceHeadsSource::UserDeviceHeadsRefusal(message)) => {
            (None, Some(refusal(message)?))
        }
        None => return Err(invalid("user_device_heads is required")),
    };
    // An artifact the request does not carry is read as a value that says so.
    let absent = proto::ArtifactJson {
        json: "null".to_owned(),
        notes: vec![proto::JsValueNote {
            path: Vec::new(),
            kind: proto::JsValueKind::Undefined.into(),
            utf16: Vec::new(),
        }],
    };
    read_artifacts(
        [
            (source.manifest.as_ref(), "manifest"),
            (Some(heads.unwrap_or(&absent)), "user_device_heads"),
            (
                Some(local_checkpoint.unwrap_or(&absent)),
                "local_checkpoint",
            ),
        ],
        |[manifest, heads, local_checkpoint]| {
            let heads = refused.map_or_else(
                || UserDeviceHeads::Normalized(Draft::from(heads)),
                UserDeviceHeads::Refused,
            );
            let manifest = AccessManifest::normalize(manifest, heads)?;
            verify(hash_access_manifest(manifest, detached)?, local_checkpoint)
        },
    )
}
