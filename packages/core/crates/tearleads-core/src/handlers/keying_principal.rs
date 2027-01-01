//! `PrincipalKeyingService`: principal states, principal policies and their
//! history, and organization authorizations.
//!
//! An untrusted artifact arrives as an `ArtifactJson` and is read with
//! [`read_artifact`]. A refusal is an answer, carried in the response; only a
//! request that is not well-formed is an RPC error.

use tearleads_proto::v1::{self as proto, PrincipalKeyingServiceHandler};

use crate::CoreError;
use crate::handlers::answer::respond;
use crate::handlers::request::{invalid, judge_artifact};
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
        Ok(proto::PrincipalCollectionKind::Unspecified) | Err(_) => {
            Err(invalid("kind must name a principal collection"))
        }
    }
}

impl PrincipalKeyingServiceHandler for PrincipalKeyingHandler {
    type Error = CoreError;

    fn principal_history_index_leaf(
        &self,
        request: proto::PrincipalHistoryIndexLeafRequest,
    ) -> Result<proto::PrincipalHistoryIndexLeafResponse, Self::Error> {
        read_artifact(
            request.state.as_ref(),
            "state",
            principal::history_index_leaf,
        )
        .map(respond)
    }

    fn normalize_principal_state(
        &self,
        request: proto::NormalizePrincipalStateRequest,
    ) -> Result<proto::NormalizePrincipalStateResponse, Self::Error> {
        read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.frame())
        })
        .map(respond)
    }

    fn principal_state_hash(
        &self,
        request: proto::PrincipalStateHashRequest,
    ) -> Result<proto::PrincipalStateHashResponse, Self::Error> {
        read_artifact(request.state.as_ref(), "state", |state| {
            PrincipalState::normalize(state).map(|state| state.hash())
        })
        .map(respond)
    }

    fn verify_signed_principal_state(
        &self,
        request: proto::VerifySignedPrincipalStateRequest,
    ) -> Result<proto::VerifySignedPrincipalStateResponse, Self::Error> {
        use proto::verify_signed_principal_state_response::Outcome;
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
                return Err(invalid(
                    "a principal state was accepted without its signature",
                ));
            }
            (Err(refusal), _) => Outcome::Refusal(refusal.into()),
        };
        Ok(proto::VerifySignedPrincipalStateResponse {
            obligations: obligations.into_wire(),
            outcome: Some(outcome),
        })
    }

    fn normalize_principal_collection(
        &self,
        request: proto::NormalizePrincipalCollectionRequest,
    ) -> Result<proto::NormalizePrincipalCollectionResponse, Self::Error> {
        use proto::normalize_principal_collection_response::Outcome;
        let kind = collection_kind(request.kind)?;
        let answer = judge_artifact(request.items.as_ref(), "items", |items| {
            kind.normalized_order(items, request.after_key.as_deref())
        })?;
        Ok(proto::NormalizePrincipalCollectionResponse {
            outcome: Some(match answer {
                Ok(order) => Outcome::Order(proto::PrincipalCollectionOrder {
                    positions: order
                        .into_iter()
                        .map(u32::try_from)
                        .collect::<Result<_, _>>()
                        .map_err(|_| invalid("items holds more than a run of a collection may"))?,
                }),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        })
    }

    fn principal_collection_root(
        &self,
        request: proto::PrincipalCollectionRootRequest,
    ) -> Result<proto::PrincipalCollectionRootResponse, Self::Error> {
        use proto::principal_collection_root_response::Outcome;
        let kind = collection_kind(request.kind)?;
        let carry = request.carry.map(|carry| CollectionCarry {
            hash_state: carry.hash_state,
            last_key: carry.last_key,
        });
        let answer = judge_artifact(request.items.as_ref(), "items", |items| {
            kind.root_run(items, carry.as_ref(), request.more)
        })?;
        Ok(proto::PrincipalCollectionRootResponse {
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
        request: proto::OrganizationReplacementFrameRequest,
    ) -> Result<proto::OrganizationReplacementFrameResponse, Self::Error> {
        read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_replacement_frame,
        )
        .map(respond)
    }

    fn verify_organization_replacement(
        &self,
        request: proto::VerifyOrganizationReplacementRequest,
    ) -> Result<proto::VerifyOrganizationReplacementResponse, Self::Error> {
        let mut obligations = Obligations::new();
        let answer = read_artifact(request.authorization.as_ref(), "authorization", |value| {
            principal::verify_organization_replacement(value, &request.public_key, &mut obligations)
        })?;
        Ok(proto::VerifyOrganizationReplacementResponse {
            obligations: obligations.into_wire(),
            ..respond(answer.map(|()| proto::OrganizationReplacementVerified {}))
        })
    }

    fn organization_leave_request_frame(
        &self,
        request: proto::OrganizationLeaveRequestFrameRequest,
    ) -> Result<proto::OrganizationLeaveRequestFrameResponse, Self::Error> {
        read_artifact(
            request.payload.as_ref(),
            "payload",
            principal::organization_leave_request_frame,
        )
        .map(respond)
    }

    fn normalize_principal_policy_chain_entry(
        &self,
        request: proto::NormalizePrincipalPolicyChainEntryRequest,
    ) -> Result<proto::NormalizePrincipalPolicyChainEntryResponse, Self::Error> {
        policy::normalize_chain_entry(&request)
    }

    fn verify_principal_policy_chain(
        &self,
        request: proto::VerifyPrincipalPolicyChainRequest,
    ) -> Result<proto::VerifyPrincipalPolicyChainResponse, Self::Error> {
        policy::verify_chain(&request)
    }

    fn verify_principal_policy_history_page(
        &self,
        request: proto::VerifyPrincipalPolicyHistoryPageRequest,
    ) -> Result<proto::VerifyPrincipalPolicyHistoryPageResponse, Self::Error> {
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
        request: proto::VerifyPrincipalPolicyHistoryReferencesRequest,
    ) -> Result<proto::VerifyPrincipalPolicyHistoryReferencesResponse, Self::Error> {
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
        judge_artifact(
            request.input.as_ref(),
            "input",
            principal::policy::step_principal_policy,
        )
        .map(respond)
    }
}

// Directory names take no underscore here, so the tests sit beside this file.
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
