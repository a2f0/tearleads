//! The document access methods of `DocumentKeyingService`: event bodies, link
//! sets and the manifests they derive, and the verification of link-set,
//! attachment, and purge events.

use tearleads_proto::v1::{
    AccessEventVerified, AccessManifestCheckpointPath, ArtifactJson, AttachmentEventVerified,
    DeriveDocumentLinkSetManifestRequest, DeriveDocumentLinkSetManifestResponse,
    DocumentLinkSetDerived, JsValueKind, JsValueNote, NormalizeDocumentAccessBodyRequest,
    NormalizeDocumentAccessBodyResponse, VerifyAttachmentEventRequest,
    VerifyAttachmentEventResponse, VerifyDocumentLinkSetManifestRequest,
    VerifyDocumentLinkSetManifestResponse, VerifyDocumentLinkSetSnapshotRequest,
    VerifyDocumentLinkSetSnapshotResponse, VerifyDocumentPurgeEventRequest,
    VerifyDocumentPurgeEventResponse,
};

use crate::keying::container::access::{
    check_access_manifest_local_checkpoint, verify_access_manifest_snapshot, wire as access_wire,
};
use crate::keying::document::access::{
    self, AttachmentAccessEventBody, AttachmentEventInput, DerivedDocumentLinkSetManifest,
    DocumentAccessEventBody, DocumentLinkSetManifestInput, DocumentLinkSetManifestState,
    DocumentPurgeAccessEventBody, ReceivedManifest,
};
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;
use crate::keying::{KeyingResult, Obligations, canonical_text, read_artifact, read_artifacts};
use crate::{CoreError, encode_lower_hex};

/// The label the serializer of `@tearleads/crypto` names a value by. A
/// normalizer's answer is canonical JSON, so one that is not is refused in
/// the serializer's words.
const ANSWER: &str = "payload";

/// The most JSON text the artifacts of one verification request hold
/// together: three artifacts at their bound. An event may cite 6,400
/// manifests, which is most of one artifact, and the paths that authorize it
/// then cross as two more: their containers, and their manifests' hashes.
const MAX_VERIFICATION_JSON_BYTES: usize = 3 * MAX_KEYING_ARTIFACT_JSON_BYTES;

/// The most verified manifests of a checkpoint path one request carries, as
/// `MAX_CHECKPOINT_PATH_PART` of `@tearleads/crypto` splits a longer one.
const MAX_CHECKPOINT_PATH_PART: usize = 2048;

fn invalid(problem: &str) -> CoreError {
    CoreError::InvalidArgument(problem.to_owned())
}

/// An artifact a request does not carry, read as `undefined`.
pub(super) fn absent() -> ArtifactJson {
    ArtifactJson {
        json: "null".to_owned(),
        notes: vec![JsValueNote {
            path: Vec::new(),
            kind: JsValueKind::Undefined.into(),
            utf16: Vec::new(),
        }],
    }
}

/// What an artifact counts toward a bound: its text and what its notes
/// carry, as the reader of one artifact counts them.
fn carried_bytes(artifact: &ArtifactJson) -> usize {
    artifact
        .notes
        .iter()
        .fold(artifact.json.len(), |bytes, note| {
            let path = note
                .path
                .iter()
                .fold(0_usize, |sum, segment| sum.saturating_add(segment.len()));
            bytes.saturating_add(path).saturating_add(note.utf16.len())
        })
}

/// Holds a manifest's checkpoint to a whole path, which names its
/// checkpoint: a part of one would leave the manifest unheld and still be
/// answered as accepted, and a path with no checkpoint would read as a
/// manifest held to nothing.
fn whole_checkpoint_path(
    checkpoint: Option<&AccessManifestCheckpointPath>,
) -> Result<(), CoreError> {
    let Some(path) = checkpoint else {
        return Ok(());
    };
    if path.more || path.resume.is_some() {
        return Err(invalid("checkpoint must be a whole path"));
    }
    if path.local_checkpoint.is_none() {
        return Err(invalid("local_checkpoint is required"));
    }
    if path.predecessors.len() > MAX_CHECKPOINT_PATH_PART {
        return Err(invalid(
            "checkpoint path part is longer than a request carries",
        ));
    }
    Ok(())
}

/// Holds the artifacts of one verification to the text it may carry.
pub(super) fn within_bound<const N: usize>(
    carried: [Option<&ArtifactJson>; N],
) -> Result<(), CoreError> {
    let json_bytes = carried
        .into_iter()
        .flatten()
        .fold(0_usize, |bytes, artifact| {
            bytes.saturating_add(carried_bytes(artifact))
        });
    if json_bytes > MAX_VERIFICATION_JSON_BYTES {
        return Err(invalid(
            "document access verification is larger than a keying request carries",
        ));
    }
    Ok(())
}

pub(super) fn normalize_body(
    request: &NormalizeDocumentAccessBodyRequest,
) -> Result<NormalizeDocumentAccessBodyResponse, CoreError> {
    use tearleads_proto::v1::normalize_document_access_body_request::Body;
    use tearleads_proto::v1::normalize_document_access_body_response::Outcome;
    let (body, field) = match request.body.as_ref() {
        Some(Body::LinkSet(body)) => (body, "link_set"),
        Some(Body::Attachment(body)) => (body, "attachment"),
        Some(Body::Purge(body)) => (body, "purge"),
        None => return Err(invalid("body is required")),
    };
    let answer = read_artifact(Some(body), field, |body| {
        canonical_text(match request.body {
            Some(Body::Attachment(_)) => AttachmentAccessEventBody::normalize(body)?.draft(),
            Some(Body::Purge(_)) => DocumentPurgeAccessEventBody::normalize(body)?.draft(),
            _ => DocumentAccessEventBody::normalize(body)?.draft(),
        })
    })?;
    Ok(NormalizeDocumentAccessBodyResponse {
        outcome: Some(match answer {
            Ok(json) => Outcome::Json(json),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

/// A derived link set as its answer carries it, with `manifest_hash` where
/// the manifest was hashed.
fn derived_wire(
    derived: &DerivedDocumentLinkSetManifest<'_>,
    manifest_hash: Option<[u8; 32]>,
) -> KeyingResult<DocumentLinkSetDerived> {
    Ok(DocumentLinkSetDerived {
        state: canonical_text(derived.state.draft())?,
        structural_hash: derived.structural_hash.clone(),
        grant_root: derived.grant_root.clone(),
        key_target_hash: derived.key_target_hash.clone(),
        manifest_hash: manifest_hash
            .map(|hash| encode_lower_hex(&hash))
            .unwrap_or_default(),
    })
}

pub(super) fn derive_manifest(
    request: &DeriveDocumentLinkSetManifestRequest,
) -> Result<DeriveDocumentLinkSetManifestResponse, CoreError> {
    use tearleads_proto::v1::derive_document_link_set_manifest_request::Source;
    use tearleads_proto::v1::derive_document_link_set_manifest_response::Outcome;
    let answer = match request.source.as_ref() {
        Some(Source::State(source) | Source::Structural(source)) => {
            read_artifact(Some(source), "source", |source| {
                if matches!(request.source, Some(Source::Structural(_))) {
                    return Ok(DocumentLinkSetDerived {
                        structural_hash: encode_lower_hex(
                            &access::document_link_set_structural_hash(source)?,
                        ),
                        ..DocumentLinkSetDerived::default()
                    });
                }
                let derived = DocumentLinkSetManifestState::normalize(source)?.derive()?;
                // The manifest is the answer: one canonical JSON cannot say
                // is refused in the serializer's words.
                derived.manifest().draft().guard(ANSWER)?;
                derived_wire(&derived, None)
            })?
        }
        None => Ok(DocumentLinkSetDerived {
            grant_root: encode_lower_hex(&access::document_link_set_grant_root()),
            key_target_hash: encode_lower_hex(&access::document_link_set_key_target_hash()),
            ..DocumentLinkSetDerived::default()
        }),
    };
    Ok(DeriveDocumentLinkSetManifestResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_manifest(
    request: &VerifyDocumentLinkSetManifestRequest,
) -> Result<VerifyDocumentLinkSetManifestResponse, CoreError> {
    use tearleads_proto::v1::verify_document_link_set_manifest_response::Outcome;
    let checkpoint = request.checkpoint.as_ref();
    whole_checkpoint_path(checkpoint)?;
    let apart = request.received_apart;
    if apart && (request.manifest.is_some() || checkpoint.is_some()) {
        return Err(invalid(
            "a manifest received apart crosses with neither a manifest nor a checkpoint",
        ));
    }
    let local_checkpoint = checkpoint.and_then(|path| path.local_checkpoint.as_ref());
    within_bound([
        request.body.as_ref(),
        request.evidence.as_ref(),
        request.paths.as_ref(),
        request.path_hashes.as_ref(),
        request.manifest.as_ref(),
        local_checkpoint,
    ])?;
    let predecessors = access_wire::links(checkpoint);
    let absent = absent();
    let answer = read_artifacts(
        [
            (request.body.as_ref(), "body"),
            (request.evidence.as_ref(), "evidence"),
            (Some(request.paths.as_ref().unwrap_or(&absent)), "paths"),
            (
                Some(request.path_hashes.as_ref().unwrap_or(&absent)),
                "path_hashes",
            ),
            (
                Some(request.manifest.as_ref().unwrap_or(&absent)),
                "manifest",
            ),
            (
                Some(local_checkpoint.unwrap_or(&absent)),
                "local_checkpoint",
            ),
        ],
        |[
            body,
            evidence,
            paths,
            path_hashes,
            manifest,
            local_checkpoint,
        ]| {
            let path = checkpoint
                .map(|path| access_wire::checkpoint_path(path, local_checkpoint, &predecessors));
            let verified =
                access::verify_document_link_set_manifest(&DocumentLinkSetManifestInput {
                    body,
                    evidence,
                    paths,
                    path_hashes,
                    expected_manifest_hash: access_wire::cited(
                        request.expected_manifest_hash.as_ref(),
                    ),
                    manifest: if apart {
                        ReceivedManifest::Apart
                    } else {
                        ReceivedManifest::Whole(manifest)
                    },
                    checkpoint: path.as_ref(),
                })?;
            derived_wire(&verified.derived, Some(verified.manifest_hash))
        },
    )?;
    Ok(VerifyDocumentLinkSetManifestResponse {
        outcome: Some(match answer {
            Ok(value) if apart => Outcome::DerivedApart(value),
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_snapshot(
    request: &VerifyDocumentLinkSetSnapshotRequest,
) -> Result<VerifyDocumentLinkSetSnapshotResponse, CoreError> {
    use tearleads_proto::v1::verify_document_link_set_snapshot_response::Outcome;
    let checkpoint = request.checkpoint.as_ref();
    whole_checkpoint_path(checkpoint)?;
    if request.source.is_none() && checkpoint.is_some() {
        return Err(invalid("a checkpoint crosses with the manifest it holds"));
    }
    let expected = access_wire::cited(request.expected_manifest_hash.as_ref());
    let state = read_artifact(request.state.as_ref(), "state", |state| {
        let derived = access::derive_document_link_set_snapshot(state, expected)?;
        canonical_text(derived.state.draft())
    })?;
    let state = match state {
        Ok(state) => state,
        Err(refusal) => {
            return Ok(VerifyDocumentLinkSetSnapshotResponse {
                outcome: Some(Outcome::Refusal(refusal.into())),
                state: String::new(),
            });
        }
    };
    let Some(source) = request.source.as_ref() else {
        return Ok(VerifyDocumentLinkSetSnapshotResponse {
            outcome: Some(Outcome::StateHeld(true)),
            state: String::new(),
        });
    };
    let predecessors = access_wire::links(checkpoint);
    let answer = access_wire::read_manifest(
        Some(source),
        checkpoint.and_then(|path| path.local_checkpoint.as_ref()),
        |manifest, local_checkpoint| {
            verify_access_manifest_snapshot(&manifest, expected)?;
            if let Some(path) = checkpoint {
                let path = access_wire::checkpoint_path(path, local_checkpoint, &predecessors);
                let manifest_hash = encode_lower_hex(&manifest.manifest_hash);
                check_access_manifest_local_checkpoint(&manifest.link(&manifest_hash), &path)?;
            }
            Ok((&manifest).into())
        },
    )?;
    Ok(match answer {
        Ok(read) => VerifyDocumentLinkSetSnapshotResponse {
            outcome: Some(Outcome::Value(read)),
            state,
        },
        Err(refusal) => VerifyDocumentLinkSetSnapshotResponse {
            outcome: Some(Outcome::Refusal(refusal.into())),
            state: String::new(),
        },
    })
}

pub(super) fn verify_attachment_event(
    request: &VerifyAttachmentEventRequest,
) -> Result<VerifyAttachmentEventResponse, CoreError> {
    use tearleads_proto::v1::verify_attachment_event_response::Outcome;
    within_bound([
        request.event.as_ref(),
        request.body.as_ref(),
        request.evidence.as_ref(),
        request.paths.as_ref(),
        request.path_hashes.as_ref(),
    ])?;
    let absent = absent();
    let mut obligations = Obligations::new();
    let answer = read_artifacts(
        [
            (request.event.as_ref(), "event"),
            (request.body.as_ref(), "body"),
            (request.evidence.as_ref(), "evidence"),
            (Some(request.paths.as_ref().unwrap_or(&absent)), "paths"),
            (
                Some(request.path_hashes.as_ref().unwrap_or(&absent)),
                "path_hashes",
            ),
        ],
        |[event, body, evidence, paths, path_hashes]| {
            let verified = access::verify_attachment_event(
                &AttachmentEventInput {
                    event,
                    body,
                    signer_public_key: &request.signer_public_key,
                    evidence,
                    paths,
                    path_hashes,
                },
                &mut obligations,
            )?;
            let signed = &verified.event.event;
            Ok(AttachmentEventVerified {
                event: Some(AccessEventVerified {
                    event: Some(access_wire::event_value(
                        &signed.unsigned,
                        signed.signature.as_str(),
                    )),
                    event_hash: verified.event.event_hash.to_vec(),
                }),
                body: canonical_text(verified.body.draft())?,
            })
        },
    )?;
    // A refusal reached before the signature travels alone; one reached
    // after it travels with the obligation, and is the answer only if the
    // signature holds.
    Ok(VerifyAttachmentEventResponse {
        obligations: obligations.into_wire(),
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_purge_event(
    request: &VerifyDocumentPurgeEventRequest,
) -> Result<VerifyDocumentPurgeEventResponse, CoreError> {
    use tearleads_proto::v1::verify_document_purge_event_response::Outcome;
    let answer = read_artifacts(
        [
            (request.body.as_ref(), "body"),
            (request.evidence.as_ref(), "evidence"),
        ],
        |[body, evidence]| access::verify_document_purge_event(body, evidence),
    )?;
    Ok(VerifyDocumentPurgeEventResponse {
        outcome: Some(match answer {
            Ok(()) => Outcome::Held(true),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}
