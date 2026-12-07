//! `ContainerKeyingService`: access events and manifests, container access
//! manifests, and container key-encryption-key state.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{
    AccessEventHashRequest, AccessEventHashResponse, AccessEventSigningInput,
    AccessEventSigningInputRequest, AccessEventSigningInputResponse, AccessEventVerified,
    AccessManifestCheckpointAccepted, AccessManifestCheckpointPath,
    CheckAccessManifestLocalCheckpointRequest, CheckAccessManifestLocalCheckpointResponse,
    ContainerAccessPartHashRequest, ContainerAccessPartHashResponse,
    ContainerAccessStructuralHashRequest, ContainerAccessStructuralHashResponse,
    ContainerKekPartHashRequest, ContainerKekPartHashResponse, ContainerKeyingServiceHandler,
    DeriveContainerAccessManifestRequest, DeriveContainerAccessManifestResponse,
    DeriveContainerKekRecipientTargetsRequest, DeriveContainerKekRecipientTargetsResponse,
    IdentityStateHeadValue, NormalizeContainerAccessEventBodyRequest,
    NormalizeContainerAccessEventBodyResponse, NormalizeIdentityStateHeadRequest,
    NormalizeIdentityStateHeadResponse, NormalizeReferencedPrincipalHeadRequest,
    NormalizeReferencedPrincipalHeadResponse, NormalizeReferencedPrincipalHeadsRequest,
    NormalizeReferencedPrincipalHeadsResponse, ReadAccessManifestRequest,
    ReadAccessManifestResponse, ReferencedPrincipalHeadList, ResolveContainerPathAccessRequest,
    ResolveContainerPathAccessResponse, VerifyAccessEventRequest, VerifyAccessEventResponse,
    VerifyAccessManifestRequest, VerifyAccessManifestResponse,
    VerifyContainerAccessManifestRequest, VerifyContainerAccessManifestResponse,
    VerifyContainerKekStateRequest, VerifyContainerKekStateResponse,
    VerifyContainerParentEdgeRequest, VerifyContainerParentEdgeResponse,
    VerifyIdentityStateCheckpointRequest, VerifyIdentityStateCheckpointResponse,
    container_access_structural_hash_response,
};

use crate::CoreError;
use crate::keying::container::access::{
    self, AccessEvent, AccessEventBody, IdentityCheckpointStanding, IdentityStateHead,
    ReferencedPrincipalHead, UnsignedAccessEvent, wire,
};
use crate::keying::{
    Draft, JsValue, KeyingResult, Obligations, container, read_artifact, read_artifacts,
    refuse_error,
};

pub(super) struct ContainerKeyingHandler;

/// The label the serializer of `@tearleads/crypto` names a value by. A
/// normalizer's answer is canonical JSON, so one that is not is refused in
/// the serializer's words.
const ANSWER: &str = "payload";

fn invalid(problem: &str) -> CoreError {
    CoreError::InvalidArgument(problem.to_owned())
}

/// The most verified manifests of a checkpoint path one request carries, as
/// `MAX_CHECKPOINT_PATH_PART` of `@tearleads/crypto` splits a longer one.
const MAX_CHECKPOINT_PATH_PART: usize = 2048;

fn path_within_one_part(path: &AccessManifestCheckpointPath) -> Result<(), CoreError> {
    if path.predecessors.len() > MAX_CHECKPOINT_PATH_PART {
        return Err(invalid(
            "checkpoint path part is longer than a request carries",
        ));
    }
    Ok(())
}

/// Holds a manifest's checkpoint to a whole path, which names its checkpoint.
///
/// A manifest is verified against a whole path or none: a part of one would
/// leave the manifest unheld and still be answered as accepted. And a path
/// names its checkpoint, whatever value that is: a path with none would read
/// as a manifest held to nothing.
fn whole_checkpoint_path(
    checkpoint: Option<&AccessManifestCheckpointPath>,
) -> Result<(), CoreError> {
    if checkpoint.is_some_and(|path| path.more || path.resume.is_some()) {
        return Err(invalid("checkpoint must be a whole path"));
    }
    if checkpoint.is_some_and(|path| path.local_checkpoint.is_none()) {
        return Err(invalid("local_checkpoint is required"));
    }
    checkpoint.map_or(Ok(()), path_within_one_part)
}

/// A head as its answer carries it, refused if canonical JSON cannot say it.
fn identity_head_answer(head: &IdentityStateHead<'_>) -> KeyingResult<IdentityStateHeadValue> {
    head.draft().guard(ANSWER)?;
    Ok(head.into())
}

/// Answers `VerifyAccessEvent` for an event whose body is `body`.
fn verify_access_event(
    event: JsValue<'_>,
    body: AccessEventBody<'_>,
    signer_public_key: &[u8],
    obligations: &mut Obligations,
) -> KeyingResult<AccessEventVerified> {
    let verified = access::verify_signed_access_event(body, event, signer_public_key, obligations)?;
    Ok(AccessEventVerified {
        event: Some(wire::event_value(
            &verified.event.unsigned,
            verified.event.signature.as_str(),
        )),
        event_hash: verified.event_hash.to_vec(),
    })
}

impl ContainerKeyingServiceHandler for ContainerKeyingHandler {
    type Error = CoreError;

    fn container_access_structural_hash(
        &self,
        request: ContainerAccessStructuralHashRequest,
    ) -> Result<ContainerAccessStructuralHashResponse, Self::Error> {
        use container_access_structural_hash_response::Outcome;
        let answer = read_artifact(
            request.structural.as_ref(),
            "structural",
            container::container_access_structural_hash,
        )?;
        Ok(ContainerAccessStructuralHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_access_event(
        &self,
        request: VerifyAccessEventRequest,
    ) -> Result<VerifyAccessEventResponse, Self::Error> {
        use tearleads_proto::v1::verify_access_event_request::BodySource;
        use tearleads_proto::v1::verify_access_event_response::Outcome;
        let mut obligations = Obligations::new();
        let key = request.signer_public_key.as_slice();
        let answer = match request.body_source.as_ref() {
            Some(BodySource::Body(body)) => read_artifacts(
                [(request.event.as_ref(), "event"), (Some(body), "body")],
                |[event, body]| {
                    verify_access_event(event, AccessEventBody::Value(body), key, &mut obligations)
                },
            )?,
            Some(BodySource::BodyHash(hash)) => {
                let hash = <[u8; 32]>::try_from(hash.as_slice())
                    .map_err(|_| invalid("body_hash must be a SHA-256 digest"))?;
                read_artifact(request.event.as_ref(), "event", |event| {
                    verify_access_event(event, AccessEventBody::Hash(hash), key, &mut obligations)
                })?
            }
            None => return Err(invalid("body is required")),
        };
        Ok(match answer {
            Ok(value) => VerifyAccessEventResponse {
                obligations: obligations.into_wire(),
                outcome: Some(Outcome::Value(value)),
            },
            // The verifier refuses before it reaches the signature or not at
            // all, so a refusal is the whole answer.
            Err(refusal) => VerifyAccessEventResponse {
                obligations: Vec::new(),
                outcome: Some(Outcome::Refusal(refusal.into())),
            },
        })
    }

    fn access_event_hash(
        &self,
        request: AccessEventHashRequest,
    ) -> Result<AccessEventHashResponse, Self::Error> {
        use tearleads_proto::v1::access_event_hash_response::Outcome;
        let answer = read_artifact(request.event.as_ref(), "event", |event| {
            access::access_event_hash(&AccessEvent::normalize(event)?)
        })?;
        Ok(AccessEventHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn access_event_signing_input(
        &self,
        request: AccessEventSigningInputRequest,
    ) -> Result<AccessEventSigningInputResponse, Self::Error> {
        use tearleads_proto::v1::access_event_signing_input_response::Outcome;
        let answer = read_artifact(request.event.as_ref(), "event", |event| {
            let event = UnsignedAccessEvent::normalize(event)?;
            Ok(AccessEventSigningInput {
                signing_bytes: access::access_event_signing_bytes(&event)?,
                event: Some(wire::event_value(&event, "")),
            })
        })?;
        Ok(AccessEventSigningInputResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_referenced_principal_head(
        &self,
        request: NormalizeReferencedPrincipalHeadRequest,
    ) -> Result<NormalizeReferencedPrincipalHeadResponse, Self::Error> {
        use tearleads_proto::v1::normalize_referenced_principal_head_response::Outcome;
        let answer = read_artifact(request.head.as_ref(), "head", |head| {
            let head = access::normalize_referenced_principal_head(head)?;
            head.draft().guard(ANSWER)?;
            Ok((&head).into())
        })?;
        Ok(NormalizeReferencedPrincipalHeadResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_referenced_principal_heads(
        &self,
        request: NormalizeReferencedPrincipalHeadsRequest,
    ) -> Result<NormalizeReferencedPrincipalHeadsResponse, Self::Error> {
        use tearleads_proto::v1::normalize_referenced_principal_heads_response::Outcome;
        let after = request
            .after
            .as_ref()
            .map(wire::principal_key)
            .transpose()?;
        let answer = read_artifact(request.heads.as_ref(), "heads", |heads| {
            let Some(heads) = heads.as_array() else {
                return refuse_error("referenced principal heads must be an array");
            };
            let heads =
                access::normalize_referenced_principal_heads_after(heads.iter(), after.as_ref())?;
            Draft::Array(heads.iter().map(ReferencedPrincipalHead::draft).collect())
                .guard(ANSWER)?;
            Ok(ReferencedPrincipalHeadList {
                heads: heads.iter().map(Into::into).collect(),
            })
        })?;
        Ok(NormalizeReferencedPrincipalHeadsResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn read_access_manifest(
        &self,
        request: ReadAccessManifestRequest,
    ) -> Result<ReadAccessManifestResponse, Self::Error> {
        use tearleads_proto::v1::read_access_manifest_response::Outcome;
        let expected = request.expected_manifest_hash.as_ref();
        let answer = wire::read_manifest(request.source.as_ref(), None, |manifest, _| {
            if expected.is_some() {
                access::verify_access_manifest_snapshot(&manifest, wire::cited(expected))?;
            }
            Ok((&manifest).into())
        })?;
        Ok(ReadAccessManifestResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_access_manifest(
        &self,
        request: VerifyAccessManifestRequest,
    ) -> Result<VerifyAccessManifestResponse, Self::Error> {
        use tearleads_proto::v1::verify_access_manifest_response::Outcome;
        let expectations = wire::expectations(&request);
        let checkpoint = request.checkpoint.as_ref();
        whole_checkpoint_path(checkpoint)?;
        let predecessors = wire::links(checkpoint);
        let answer = wire::read_manifest(
            request.source.as_ref(),
            checkpoint.and_then(|path| path.local_checkpoint.as_ref()),
            |manifest, local_checkpoint| {
                let path = checkpoint
                    .map(|path| wire::checkpoint_path(path, local_checkpoint, &predecessors));
                access::verify_access_manifest(&manifest, &expectations, path.as_ref())?;
                Ok((&manifest).into())
            },
        )?;
        Ok(VerifyAccessManifestResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn check_access_manifest_local_checkpoint(
        &self,
        request: CheckAccessManifestLocalCheckpointRequest,
    ) -> Result<CheckAccessManifestLocalCheckpointResponse, Self::Error> {
        use tearleads_proto::v1::check_access_manifest_local_checkpoint_response::Outcome;
        let current = request
            .current
            .as_ref()
            .map(wire::link)
            .ok_or_else(|| invalid("current is required"))?;
        let checkpoint = request
            .checkpoint
            .as_ref()
            .ok_or_else(|| invalid("checkpoint is required"))?;
        path_within_one_part(checkpoint)?;
        let predecessors = wire::links(Some(checkpoint));
        let answer = read_artifact(
            checkpoint.local_checkpoint.as_ref(),
            "local_checkpoint",
            |local_checkpoint| {
                let path = wire::checkpoint_path(checkpoint, local_checkpoint, &predecessors);
                let resume = access::check_access_manifest_local_checkpoint(&current, &path)?;
                Ok(resume.map(wire::resume_wire))
            },
        )?;
        Ok(CheckAccessManifestLocalCheckpointResponse {
            outcome: Some(match answer {
                Ok(Some(resume)) => Outcome::Resume(resume),
                Ok(None) => Outcome::Value(AccessManifestCheckpointAccepted {}),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_identity_state_head(
        &self,
        request: NormalizeIdentityStateHeadRequest,
    ) -> Result<NormalizeIdentityStateHeadResponse, Self::Error> {
        use tearleads_proto::v1::normalize_identity_state_head_response::Outcome;
        let answer = read_artifact(request.head.as_ref(), "head", |head| {
            identity_head_answer(&IdentityStateHead::normalize(head)?)
        })?;
        Ok(NormalizeIdentityStateHeadResponse {
            outcome: Some(match answer {
                Ok(value) => Outcome::Value(value),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_identity_state_checkpoint(
        &self,
        request: VerifyIdentityStateCheckpointRequest,
    ) -> Result<VerifyIdentityStateCheckpointResponse, Self::Error> {
        use tearleads_proto::v1::verify_identity_state_checkpoint_response::Outcome;
        let head = (request.head.as_ref(), "head");
        let local_checkpoint = (request.local_checkpoint.as_ref(), "local_checkpoint");
        let answer = match request.checkpoint_predecessors.as_ref() {
            Some(predecessors) => read_artifacts(
                [
                    head,
                    local_checkpoint,
                    (Some(predecessors), "checkpoint_predecessors"),
                ],
                |[head, local_checkpoint, predecessors]| {
                    let head = access::verify_identity_state_checkpoint(
                        head,
                        local_checkpoint,
                        predecessors,
                    )?;
                    identity_head_answer(&head).map(Outcome::Value)
                },
            )?,
            // Without its predecessors, a head ahead of its checkpoint is
            // answered as pending and never as accepted.
            None => read_artifacts([head, local_checkpoint], |[head, local_checkpoint]| {
                match access::identity_checkpoint_standing(head, local_checkpoint)? {
                    IdentityCheckpointStanding::Settled(head) => {
                        identity_head_answer(&head).map(Outcome::Value)
                    }
                    IdentityCheckpointStanding::Ahead(head, _) => {
                        identity_head_answer(&head).map(|_| Outcome::ChainPending(true))
                    }
                }
            })?,
        };
        Ok(VerifyIdentityStateCheckpointResponse {
            outcome: Some(answer.unwrap_or_else(|refusal| Outcome::Refusal(refusal.into()))),
        })
    }

    fn normalize_container_access_event_body(
        &self,
        request: NormalizeContainerAccessEventBodyRequest,
    ) -> Result<NormalizeContainerAccessEventBodyResponse, Self::Error> {
        grants::normalize_body(&request)
    }

    fn derive_container_access_manifest(
        &self,
        request: DeriveContainerAccessManifestRequest,
    ) -> Result<DeriveContainerAccessManifestResponse, Self::Error> {
        grants::derive_manifest(&request)
    }

    fn container_access_part_hash(
        &self,
        request: ContainerAccessPartHashRequest,
    ) -> Result<ContainerAccessPartHashResponse, Self::Error> {
        grants::part_hash(&request)
    }

    fn verify_container_access_manifest(
        &self,
        request: VerifyContainerAccessManifestRequest,
    ) -> Result<VerifyContainerAccessManifestResponse, Self::Error> {
        grants::verify_manifest(&request)
    }

    fn resolve_container_path_access(
        &self,
        request: ResolveContainerPathAccessRequest,
    ) -> Result<ResolveContainerPathAccessResponse, Self::Error> {
        grants::resolve_path_access(&request)
    }

    fn verify_container_parent_edge(
        &self,
        request: VerifyContainerParentEdgeRequest,
    ) -> Result<VerifyContainerParentEdgeResponse, Self::Error> {
        grants::verify_parent_edge(&request)
    }

    fn verify_container_kek_state(
        &self,
        request: VerifyContainerKekStateRequest,
    ) -> Result<VerifyContainerKekStateResponse, Self::Error> {
        kek::verify_state(&request)
    }

    fn derive_container_kek_recipient_targets(
        &self,
        request: DeriveContainerKekRecipientTargetsRequest,
    ) -> Result<DeriveContainerKekRecipientTargetsResponse, Self::Error> {
        kek::derive_recipient_targets(&request)
    }

    fn container_kek_part_hash(
        &self,
        request: ContainerKekPartHashRequest,
    ) -> Result<ContainerKekPartHashResponse, Self::Error> {
        kek::part_hash(&request)
    }
}

// Directory names take no underscore here, so the rest of this service and
// the tests sit beside this file.
#[path = "keying_container_grants.rs"]
mod grants;

#[path = "keying_container_kek.rs"]
mod kek;

#[cfg(test)]
#[path = "keying_container_grants_tests.rs"]
mod grants_tests;

#[cfg(test)]
#[path = "keying_container_kek_tests.rs"]
mod kek_tests;

#[cfg(test)]
#[path = "keying_container_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "keying_container_access_tests.rs"]
mod access_tests;
