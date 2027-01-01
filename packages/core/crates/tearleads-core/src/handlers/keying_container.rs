//! `ContainerKeyingService`: access events and manifests, container access
//! manifests, and container key-encryption-key state.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{self as proto, ContainerKeyingServiceHandler};

use crate::CoreError;
use crate::handlers::answer::{owed_if_accepted, respond};
use crate::handlers::request::{ANSWER, invalid, path_within_one_part, whole_checkpoint_path};
use crate::keying::container::access::{
    self, AccessEvent, AccessEventBody, IdentityCheckpointStanding, IdentityStateHead,
    ReferencedPrincipalHead, UnsignedAccessEvent, wire,
};
use crate::keying::{
    Draft, JsValue, KeyingResult, Obligations, container, read_artifact, read_artifacts,
    refuse_error,
};

pub(super) struct ContainerKeyingHandler;

/// A head as its answer carries it, refused if canonical JSON cannot say it.
fn identity_head_answer(
    head: &IdentityStateHead<'_>,
) -> KeyingResult<proto::IdentityStateHeadValue> {
    head.draft().guard(ANSWER)?;
    Ok(head.into())
}

/// Answers `VerifyAccessEvent` for an event whose body is `body`.
fn verify_access_event(
    event: JsValue<'_>,
    body: AccessEventBody<'_>,
    signer_public_key: &[u8],
    obligations: &mut Obligations,
) -> KeyingResult<proto::AccessEventVerified> {
    let verified = access::verify_signed_access_event(body, event, signer_public_key, obligations)?;
    Ok(proto::AccessEventVerified {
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
        request: proto::ContainerAccessStructuralHashRequest,
    ) -> Result<proto::ContainerAccessStructuralHashResponse, Self::Error> {
        read_artifact(
            request.structural.as_ref(),
            "structural",
            container::container_access_structural_hash,
        )
        .map(respond)
    }

    fn verify_access_event(
        &self,
        request: proto::VerifyAccessEventRequest,
    ) -> Result<proto::VerifyAccessEventResponse, Self::Error> {
        use proto::verify_access_event_request::BodySource;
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
        Ok(proto::VerifyAccessEventResponse {
            obligations: owed_if_accepted(&answer, obligations),
            ..respond(answer)
        })
    }

    fn access_event_hash(
        &self,
        request: proto::AccessEventHashRequest,
    ) -> Result<proto::AccessEventHashResponse, Self::Error> {
        read_artifact(request.event.as_ref(), "event", |event| {
            access::access_event_hash(&AccessEvent::normalize(event)?)
        })
        .map(respond)
    }

    fn access_event_signing_input(
        &self,
        request: proto::AccessEventSigningInputRequest,
    ) -> Result<proto::AccessEventSigningInputResponse, Self::Error> {
        read_artifact(request.event.as_ref(), "event", |event| {
            let event = UnsignedAccessEvent::normalize(event)?;
            Ok(proto::AccessEventSigningInput {
                signing_bytes: access::access_event_signing_bytes(&event)?,
                event: Some(wire::event_value(&event, "")),
            })
        })
        .map(respond)
    }

    fn normalize_referenced_principal_head(
        &self,
        request: proto::NormalizeReferencedPrincipalHeadRequest,
    ) -> Result<proto::NormalizeReferencedPrincipalHeadResponse, Self::Error> {
        read_artifact(request.head.as_ref(), "head", |head| {
            let head = access::normalize_referenced_principal_head(head)?;
            head.draft().guard(ANSWER)?;
            Ok((&head).into())
        })
        .map(respond)
    }

    fn normalize_referenced_principal_heads(
        &self,
        request: proto::NormalizeReferencedPrincipalHeadsRequest,
    ) -> Result<proto::NormalizeReferencedPrincipalHeadsResponse, Self::Error> {
        let after = request
            .after
            .as_ref()
            .map(wire::principal_key)
            .transpose()?;
        read_artifact(request.heads.as_ref(), "heads", |heads| {
            let Some(heads) = heads.as_array() else {
                return refuse_error("referenced principal heads must be an array");
            };
            let heads =
                access::normalize_referenced_principal_heads_after(heads.iter(), after.as_ref())?;
            Draft::Array(heads.iter().map(ReferencedPrincipalHead::draft).collect())
                .guard(ANSWER)?;
            Ok(proto::ReferencedPrincipalHeadList {
                heads: heads.iter().map(Into::into).collect(),
            })
        })
        .map(respond)
    }

    fn read_access_manifest(
        &self,
        request: proto::ReadAccessManifestRequest,
    ) -> Result<proto::ReadAccessManifestResponse, Self::Error> {
        let expected = request.expected_manifest_hash.as_ref();
        wire::read_manifest(request.source.as_ref(), None, |manifest, _| {
            if expected.is_some() {
                access::verify_access_manifest_snapshot(&manifest, wire::cited(expected))?;
            }
            Ok((&manifest).into())
        })
        .map(respond)
    }

    fn verify_access_manifest(
        &self,
        request: proto::VerifyAccessManifestRequest,
    ) -> Result<proto::VerifyAccessManifestResponse, Self::Error> {
        let expectations = wire::expectations(&request);
        let checkpoint = request.checkpoint.as_ref();
        whole_checkpoint_path(checkpoint)?;
        let predecessors = wire::links(checkpoint);
        wire::read_manifest(
            request.source.as_ref(),
            checkpoint.and_then(|path| path.local_checkpoint.as_ref()),
            |manifest, local_checkpoint| {
                let path = checkpoint
                    .map(|path| wire::checkpoint_path(path, local_checkpoint, &predecessors));
                access::verify_access_manifest(&manifest, &expectations, path.as_ref())?;
                Ok((&manifest).into())
            },
        )
        .map(respond)
    }

    fn check_access_manifest_local_checkpoint(
        &self,
        request: proto::CheckAccessManifestLocalCheckpointRequest,
    ) -> Result<proto::CheckAccessManifestLocalCheckpointResponse, Self::Error> {
        use proto::check_access_manifest_local_checkpoint_response::Outcome;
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
        Ok(proto::CheckAccessManifestLocalCheckpointResponse {
            outcome: Some(match answer {
                Ok(Some(resume)) => Outcome::Resume(resume),
                Ok(None) => Outcome::Value(proto::AccessManifestCheckpointAccepted {}),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_identity_state_head(
        &self,
        request: proto::NormalizeIdentityStateHeadRequest,
    ) -> Result<proto::NormalizeIdentityStateHeadResponse, Self::Error> {
        read_artifact(request.head.as_ref(), "head", |head| {
            identity_head_answer(&IdentityStateHead::normalize(head)?)
        })
        .map(respond)
    }

    fn verify_identity_state_checkpoint(
        &self,
        request: proto::VerifyIdentityStateCheckpointRequest,
    ) -> Result<proto::VerifyIdentityStateCheckpointResponse, Self::Error> {
        use proto::verify_identity_state_checkpoint_response::Outcome;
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
        Ok(proto::VerifyIdentityStateCheckpointResponse {
            outcome: Some(answer.unwrap_or_else(|refusal| Outcome::Refusal(refusal.into()))),
        })
    }

    fn normalize_container_access_event_body(
        &self,
        request: proto::NormalizeContainerAccessEventBodyRequest,
    ) -> Result<proto::NormalizeContainerAccessEventBodyResponse, Self::Error> {
        grants::normalize_body(&request)
    }

    fn derive_container_access_manifest(
        &self,
        request: proto::DeriveContainerAccessManifestRequest,
    ) -> Result<proto::DeriveContainerAccessManifestResponse, Self::Error> {
        grants::derive_manifest(&request)
    }

    fn container_access_part_hash(
        &self,
        request: proto::ContainerAccessPartHashRequest,
    ) -> Result<proto::ContainerAccessPartHashResponse, Self::Error> {
        grants::part_hash(&request)
    }

    fn verify_container_access_manifest(
        &self,
        request: proto::VerifyContainerAccessManifestRequest,
    ) -> Result<proto::VerifyContainerAccessManifestResponse, Self::Error> {
        grants::verify_manifest(&request)
    }

    fn resolve_container_path_access(
        &self,
        request: proto::ResolveContainerPathAccessRequest,
    ) -> Result<proto::ResolveContainerPathAccessResponse, Self::Error> {
        grants::resolve_path_access(&request)
    }

    fn normalize_container_delete_body(
        &self,
        request: proto::NormalizeContainerDeleteBodyRequest,
    ) -> Result<proto::NormalizeContainerDeleteBodyResponse, Self::Error> {
        delete::normalize_body(&request)
    }

    fn verify_container_delete_event(
        &self,
        request: proto::VerifyContainerDeleteEventRequest,
    ) -> Result<proto::VerifyContainerDeleteEventResponse, Self::Error> {
        delete::verify_event(&request)
    }

    fn verify_container_parent_edge(
        &self,
        request: proto::VerifyContainerParentEdgeRequest,
    ) -> Result<proto::VerifyContainerParentEdgeResponse, Self::Error> {
        grants::verify_parent_edge(&request)
    }

    fn verify_container_kek_state(
        &self,
        request: proto::VerifyContainerKekStateRequest,
    ) -> Result<proto::VerifyContainerKekStateResponse, Self::Error> {
        kek::verify_state(&request)
    }

    fn derive_container_kek_recipient_targets(
        &self,
        request: proto::DeriveContainerKekRecipientTargetsRequest,
    ) -> Result<proto::DeriveContainerKekRecipientTargetsResponse, Self::Error> {
        kek::derive_recipient_targets(&request)
    }

    fn container_kek_part_hash(
        &self,
        request: proto::ContainerKekPartHashRequest,
    ) -> Result<proto::ContainerKekPartHashResponse, Self::Error> {
        kek::part_hash(&request)
    }

    fn derive_content_key_kek_targets(
        &self,
        request: proto::DeriveContentKeyKekTargetsRequest,
    ) -> Result<proto::DeriveContentKeyKekTargetsResponse, Self::Error> {
        kek_sealed::derive_content_key_targets(&request)
    }

    fn measure_sealed_container_kek_keyring_part(
        &self,
        request: proto::MeasureSealedContainerKekKeyringPartRequest,
    ) -> Result<proto::MeasureSealedContainerKekKeyringPartResponse, Self::Error> {
        kek_sealed::measure_sealed_keyring_part(&request)
    }

    fn check_container_kek_sealed_artifact(
        &self,
        request: proto::CheckContainerKekSealedArtifactRequest,
    ) -> Result<proto::CheckContainerKekSealedArtifactResponse, Self::Error> {
        kek_sealed::check_sealed_artifact(&request)
    }
}

// Directory names take no underscore here, so the rest of this service and
// the tests sit beside this file.
#[path = "keying_container_delete.rs"]
mod delete;

#[path = "keying_container_grants.rs"]
mod grants;

#[path = "keying_container_kek.rs"]
mod kek;

#[path = "keying_container_kek_sealed.rs"]
mod kek_sealed;

#[cfg(test)]
#[path = "keying_container_grants_tests.rs"]
mod grants_tests;

#[cfg(test)]
#[path = "keying_container_kek_sealed_tests.rs"]
mod kek_sealed_tests;

#[cfg(test)]
#[path = "keying_container_kek_tests.rs"]
mod kek_tests;

#[cfg(test)]
#[path = "keying_container_access_tests.rs"]
mod access_tests;
