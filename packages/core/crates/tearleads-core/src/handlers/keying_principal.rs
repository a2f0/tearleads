//! `PrincipalKeyingService`: principal states, principal policies and their
//! history, and organization authorizations.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1 as proto;
use tearleads_proto::v1::{
    NormalizePrincipalCollectionRequest, NormalizePrincipalCollectionResponse,
    NormalizePrincipalPolicyChainEntryRequest, NormalizePrincipalPolicyChainEntryResponse,
    NormalizePrincipalStateRequest, NormalizePrincipalStateResponse,
    OrganizationLeaveRequestFrameRequest, OrganizationLeaveRequestFrameResponse,
    OrganizationReplacementFrameRequest, OrganizationReplacementFrameResponse,
    OrganizationReplacementVerified, PrincipalCollectionRootRequest,
    PrincipalCollectionRootResponse, PrincipalHistoryIndexLeafRequest,
    PrincipalHistoryIndexLeafResponse, PrincipalKeyingServiceHandler, PrincipalStateHashRequest,
    PrincipalStateHashResponse, VerifyOrganizationReplacementRequest,
    VerifyOrganizationReplacementResponse, VerifyPrincipalPolicyChainRequest,
    VerifyPrincipalPolicyChainResponse, VerifyPrincipalPolicyHistoryPageRequest,
    VerifyPrincipalPolicyHistoryPageResponse, VerifyPrincipalPolicyHistoryReferencesRequest,
    VerifyPrincipalPolicyHistoryReferencesResponse, VerifySignedPrincipalStateRequest,
    VerifySignedPrincipalStateResponse, normalize_principal_collection_response,
    normalize_principal_state_response, organization_leave_request_frame_response,
    organization_replacement_frame_response, principal_collection_root_response,
    principal_history_index_leaf_response, principal_state_hash_response,
    verify_organization_replacement_response, verify_signed_principal_state_response,
};

use crate::CoreError;
use crate::keying::principal::{
    self, CollectionCarry, PrincipalCollectionKind, PrincipalState, RootStep,
};
use crate::keying::{Obligations, read_artifact, read_artifacts};

#[path = "keying_principal_history.rs"]
mod history;
#[path = "keying_principal_history_index.rs"]
mod history_index;
#[path = "keying_principal_policy.rs"]
mod policy;

pub(super) struct PrincipalKeyingHandler;

/// The kind of collection a request names.
fn collection_kind(kind: i32) -> Result<PrincipalCollectionKind, CoreError> {
    match proto::PrincipalCollectionKind::try_from(kind) {
        Ok(proto::PrincipalCollectionKind::Members) => Ok(PrincipalCollectionKind::Members),
        Ok(proto::PrincipalCollectionKind::MemberEnvelopes) => {
            Ok(PrincipalCollectionKind::MemberEnvelopes)
        }
        Ok(proto::PrincipalCollectionKind::Projection) => Ok(PrincipalCollectionKind::Projection),
        Ok(proto::PrincipalCollectionKind::Grants) => Ok(PrincipalCollectionKind::Grants),
        Ok(proto::PrincipalCollectionKind::Unspecified) | Err(_) => Err(
            CoreError::InvalidArgument("kind must name a principal collection".to_owned()),
        ),
    }
}

impl PrincipalKeyingServiceHandler for PrincipalKeyingHandler {
    type Error = CoreError;

    fn principal_history_index_leaf(
        &self,
        request: PrincipalHistoryIndexLeafRequest,
    ) -> Result<PrincipalHistoryIndexLeafResponse, Self::Error> {
        use principal_history_index_leaf_response::Outcome;
        let answer = read_artifact(
            request.state.as_ref(),
            "state",
            principal::history_index_leaf,
        )?;
        Ok(PrincipalHistoryIndexLeafResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_principal_state(
        &self,
        request: NormalizePrincipalStateRequest,
    ) -> Result<NormalizePrincipalStateResponse, Self::Error> {
        use normalize_principal_state_response::Outcome;
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.frame())
        })?;
        Ok(NormalizePrincipalStateResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn principal_state_hash(
        &self,
        request: PrincipalStateHashRequest,
    ) -> Result<PrincipalStateHashResponse, Self::Error> {
        use principal_state_hash_response::Outcome;
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.hash())
        })?;
        Ok(PrincipalStateHashResponse {
            outcome: Some(match answer {
                Ok(digest) => Outcome::Digest(digest.to_vec()),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_signed_principal_state(
        &self,
        request: VerifySignedPrincipalStateRequest,
    ) -> Result<VerifySignedPrincipalStateResponse, Self::Error> {
        use verify_signed_principal_state_response::Outcome;
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.state.as_ref(), "state", |state| {
            principal::verify_signed_principal_state(state, &request.public_key, &mut obligations)
                .map(|_| ())
        })?;
        // The value is the state's frame, which its one obligation holds.
        let frame = obligations
            .as_slice()
            .first()
            .map(|obligation| obligation.message.clone());
        let outcome = match (answer, frame) {
            (Ok(()), Some(frame)) => Outcome::Value(frame),
            (Ok(()), None) => {
                return Err(CoreError::InvalidArgument(
                    "a principal state was accepted without its signature".to_owned(),
                ));
            }
            (Err(refusal), _) => Outcome::Refusal(refusal.into()),
        };
        Ok(VerifySignedPrincipalStateResponse {
            obligations: obligations.into_wire(),
            outcome: Some(outcome),
        })
    }

    fn normalize_principal_collection(
        &self,
        request: NormalizePrincipalCollectionRequest,
    ) -> Result<NormalizePrincipalCollectionResponse, Self::Error> {
        use normalize_principal_collection_response::Outcome;
        let kind = collection_kind(request.kind)?;
        // A run that does not follow the one before it is a malformed
        // request. It is kept apart from the verifier's answer, which
        // `read_artifact` must see as the refusal or the value it is.
        let mut malformed = None;
        let answer = read_artifact(request.items.as_ref(), "items", |items| {
            kind.normalized_order(items, request.after_key.as_deref())
                .unwrap_or_else(|error| {
                    malformed = Some(error);
                    Ok(Vec::new())
                })
        })?;
        if let Some(error) = malformed {
            return Err(error);
        }
        Ok(NormalizePrincipalCollectionResponse {
            outcome: Some(match answer {
                Ok(order) => Outcome::Order(proto::PrincipalCollectionOrder {
                    positions: order
                        .into_iter()
                        .map(u32::try_from)
                        .collect::<Result<_, _>>()
                        .map_err(|_| {
                            CoreError::InvalidArgument(
                                "items holds more than a run of a collection may".to_owned(),
                            )
                        })?,
                }),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn principal_collection_root(
        &self,
        request: PrincipalCollectionRootRequest,
    ) -> Result<PrincipalCollectionRootResponse, Self::Error> {
        use principal_collection_root_response::Outcome;
        let kind = collection_kind(request.kind)?;
        let carry = request.carry.map(|carry| CollectionCarry {
            hash_state: carry.hash_state,
            last_key: carry.last_key,
        });
        let mut malformed = None;
        let answer = read_artifact(request.items.as_ref(), "items", |items| {
            kind.root_run(items, carry.as_ref(), request.more)
                .unwrap_or_else(|error| {
                    malformed = Some(error);
                    Ok(RootStep::Root([0; 32]))
                })
        })?;
        if let Some(error) = malformed {
            return Err(error);
        }
        Ok(PrincipalCollectionRootResponse {
            outcome: Some(match answer {
                Ok(RootStep::Root(digest)) => Outcome::Digest(digest.to_vec()),
                Ok(RootStep::Carry(carry)) => Outcome::Carry(proto::PrincipalCollectionCarry {
                    hash_state: carry.hash_state,
                    last_key: carry.last_key,
                }),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn organization_replacement_frame(
        &self,
        request: OrganizationReplacementFrameRequest,
    ) -> Result<OrganizationReplacementFrameResponse, Self::Error> {
        use organization_replacement_frame_response::Outcome;
        let answer = read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_replacement_frame,
        )?;
        Ok(OrganizationReplacementFrameResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn verify_organization_replacement(
        &self,
        request: VerifyOrganizationReplacementRequest,
    ) -> Result<VerifyOrganizationReplacementResponse, Self::Error> {
        use verify_organization_replacement_response::Outcome;
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.authorization.as_ref(), "authorization", |value| {
            principal::verify_organization_replacement(value, &request.public_key, &mut obligations)
        })?;
        Ok(VerifyOrganizationReplacementResponse {
            obligations: obligations.into_wire(),
            outcome: Some(match answer {
                Ok(()) => Outcome::Value(OrganizationReplacementVerified {}),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn organization_leave_request_frame(
        &self,
        request: OrganizationLeaveRequestFrameRequest,
    ) -> Result<OrganizationLeaveRequestFrameResponse, Self::Error> {
        use organization_leave_request_frame_response::Outcome;
        let answer = read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_leave_request_frame,
        )?;
        Ok(OrganizationLeaveRequestFrameResponse {
            outcome: Some(match answer {
                Ok(frame) => Outcome::Frame(frame),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn normalize_principal_policy_chain_entry(
        &self,
        request: NormalizePrincipalPolicyChainEntryRequest,
    ) -> Result<NormalizePrincipalPolicyChainEntryResponse, Self::Error> {
        policy::normalize_chain_entry(&request)
    }

    fn verify_principal_policy_chain(
        &self,
        request: VerifyPrincipalPolicyChainRequest,
    ) -> Result<VerifyPrincipalPolicyChainResponse, Self::Error> {
        policy::verify_chain(&request)
    }

    fn verify_principal_policy_history_page(
        &self,
        request: VerifyPrincipalPolicyHistoryPageRequest,
    ) -> Result<VerifyPrincipalPolicyHistoryPageResponse, Self::Error> {
        history::verify_page(&request)
    }

    fn append_principal_history_index(
        &self,
        request: proto::AppendPrincipalHistoryIndexRequest,
    ) -> Result<proto::AppendPrincipalHistoryIndexResponse, Self::Error> {
        history_index::append_index(&request)
    }

    fn resolve_principal_history_index_proof(
        &self,
        request: proto::ResolvePrincipalHistoryIndexProofRequest,
    ) -> Result<proto::ResolvePrincipalHistoryIndexProofResponse, Self::Error> {
        history_index::resolve_proof(&request)
    }

    fn verify_principal_policy_current(
        &self,
        request: proto::VerifyPrincipalPolicyCurrentRequest,
    ) -> Result<proto::VerifyPrincipalPolicyCurrentResponse, Self::Error> {
        policy::verify_current(&request)
    }

    fn verify_principal_policy_bundle_history(
        &self,
        request: proto::VerifyPrincipalPolicyBundleHistoryRequest,
    ) -> Result<proto::VerifyPrincipalPolicyBundleHistoryResponse, Self::Error> {
        history_index::verify_bundle(&request)
    }

    fn verify_principal_policy_history_references(
        &self,
        request: VerifyPrincipalPolicyHistoryReferencesRequest,
    ) -> Result<VerifyPrincipalPolicyHistoryReferencesResponse, Self::Error> {
        history::verify_references(&request)
    }

    fn resolve_principal_policy_references(
        &self,
        request: proto::ResolvePrincipalPolicyReferencesRequest,
    ) -> Result<proto::ResolvePrincipalPolicyReferencesResponse, Self::Error> {
        let answer = read_artifacts(
            [
                (request.references.as_ref(), "references"),
                (request.entries.as_ref(), "entries"),
            ],
            |[references, entries]| {
                principal::policy::resolve_principal_policy_references(references, entries)
            },
        )?;
        Ok(match answer {
            Ok(matches) => proto::ResolvePrincipalPolicyReferencesResponse {
                matches: matches
                    .into_iter()
                    .map(|m| proto::ResolvedPrincipalPolicyReference {
                        matched: m.matched,
                        policy_index: m.policy_index,
                        is_current: m.is_current,
                        history_index: m.history_index,
                    })
                    .collect(),
                refusal: None,
            },
            Err(refusal) => proto::ResolvePrincipalPolicyReferencesResponse {
                matches: Vec::new(),
                refusal: Some(refusal.into()),
            },
        })
    }

    fn check_principal_policy_member(
        &self,
        request: proto::CheckPrincipalPolicyMemberRequest,
    ) -> Result<proto::CheckPrincipalPolicyMemberResponse, Self::Error> {
        let answer = read_artifacts(
            [
                (request.member_user_ids.as_ref(), "member_user_ids"),
                (request.user_id.as_ref(), "user_id"),
            ],
            |[member_user_ids, user_id]| {
                principal::policy::check_principal_policy_member(member_user_ids, user_id)
            },
        )?;
        Ok(match answer {
            Ok(is_member) => proto::CheckPrincipalPolicyMemberResponse {
                is_member,
                refusal: None,
            },
            Err(refusal) => proto::CheckPrincipalPolicyMemberResponse {
                is_member: false,
                refusal: Some(refusal.into()),
            },
        })
    }

    fn step_principal_policy(
        &self,
        request: proto::StepPrincipalPolicyRequest,
    ) -> Result<proto::StepPrincipalPolicyResponse, Self::Error> {
        use proto::step_principal_policy_response::Outcome;
        let key_bytes: usize = request
            .public_keys
            .iter()
            .fold(0_usize, |sum, key| sum.saturating_add(key.len()));
        if key_bytes > crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_LENGTH {
            return Err(CoreError::InvalidArgument(
                "step carries more public keys than a keying request may".to_owned(),
            ));
        }
        let mut obligations = Obligations::new();
        let mut step_error: Option<CoreError> = None;
        let answer = read_artifact(request.input.as_ref(), "input", |input| {
            match principal::policy::step_principal_policy(
                input,
                &request.public_keys,
                &mut obligations,
            ) {
                Ok(result) => result,
                Err(error) => {
                    step_error = Some(error);
                    Ok(String::new())
                }
            }
        })?;
        if let Some(error) = step_error {
            return Err(error);
        }
        let outcome = match answer {
            Ok(json) => Outcome::Json(json),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        };
        Ok(proto::StepPrincipalPolicyResponse {
            obligations: obligations.into_wire(),
            outcome: Some(outcome),
        })
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
#[cfg(test)]
#[path = "keying_principal_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "keying_principal_port_tests.rs"]
mod port_tests;

#[cfg(test)]
#[path = "keying_principal_collection_tests.rs"]
mod collection_tests;

#[cfg(test)]
#[path = "keying_principal_policy_tests.rs"]
mod policy_tests;

#[cfg(test)]
#[path = "keying_principal_history_tests.rs"]
mod history_tests;

#[cfg(test)]
#[path = "keying_principal_history_index_tests.rs"]
mod history_index_tests;
