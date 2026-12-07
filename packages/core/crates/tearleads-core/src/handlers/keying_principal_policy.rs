//! The principal policy methods of `PrincipalKeyingService`: a chain entry
//! normalized, and a whole chain verified.

use tearleads_proto::v1::{
    NormalizePrincipalPolicyChainEntryRequest, NormalizePrincipalPolicyChainEntryResponse,
    PrincipalPolicyChainEntryOrder, PrincipalPolicyChainVerified,
    VerifyPrincipalPolicyChainRequest, VerifyPrincipalPolicyChainResponse,
    normalize_principal_policy_chain_entry_response, verify_principal_policy_chain_response,
};

use crate::CoreError;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_LENGTH;
use crate::keying::principal::policy::{
    PolicyChainEntry, PolicyChainEntryInput, PolicyChainInput, PolicyCurrentArtifacts,
    normalize_policy_chain_entry, verify_principal_policy,
};
use crate::keying::{KeyingResult, Obligations, read_artifact};

/// Where the items of a normalized collection stood as they were given.
type Places = (Vec<usize>, Vec<usize>);

fn places(entry: PolicyChainEntry<'_>) -> Places {
    (entry.projection_order, entry.grant_order)
}

pub(super) fn order(
    (projection, grants): Places,
) -> Result<PrincipalPolicyChainEntryOrder, CoreError> {
    let positions = |places: Vec<usize>| {
        places
            .into_iter()
            .map(u32::try_from)
            .collect::<Result<Vec<u32>, _>>()
            .map_err(|_| {
                CoreError::InvalidArgument(
                    "a chain entry holds more than a keying request may".to_owned(),
                )
            })
    };
    Ok(PrincipalPolicyChainEntryOrder {
        projection: positions(projection)?,
        grants: positions(grants)?,
    })
}

pub(super) fn normalize_chain_entry(
    request: &NormalizePrincipalPolicyChainEntryRequest,
) -> Result<NormalizePrincipalPolicyChainEntryResponse, CoreError> {
    use normalize_principal_policy_chain_entry_response::Outcome;
    let answer = read_artifact(request.entry.as_ref(), "entry", |entry| {
        let input = PolicyChainEntryInput::of(entry)?;
        normalize_policy_chain_entry(input).map(places)
    })?;
    Ok(NormalizePrincipalPolicyChainEntryResponse {
        outcome: Some(match answer {
            Ok(places) => Outcome::Order(order(places)?),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_chain(
    request: &VerifyPrincipalPolicyChainRequest,
) -> Result<VerifyPrincipalPolicyChainResponse, CoreError> {
    use verify_principal_policy_chain_response::Outcome;
    // What crosses beside the artifact is bounded as the artifact is: the
    // core never gives back memory a request grew it to.
    let beside = request.signer_public_keys.iter().fold(
        request.payload_ciphertext.as_ref().map_or(0, Vec::len),
        |bytes, key| bytes.saturating_add(key.len()),
    );
    if beside > MAX_KEYING_ARTIFACT_JSON_LENGTH {
        return Err(CoreError::InvalidArgument(
            "policy carries more keys and payload than a keying request may".to_owned(),
        ));
    }
    let mut obligations = Obligations::new();
    // A policy that is no object is a malformed request. It is kept apart
    // from the verifier's answer, which `read_artifact` must see as the
    // refusal or the value it is.
    let mut malformed = false;
    let answer = read_artifact(request.policy.as_ref(), "policy", |policy| {
        let Some(policy) = policy.as_record() else {
            malformed = true;
            return KeyingResult::Ok(Vec::new());
        };
        let input = PolicyChainInput {
            previous_states: policy.get("previousStates"),
            current: PolicyChainEntryInput {
                state: policy.get("currentState"),
                projection: policy.get("currentProjection"),
                grants: policy.get("currentGrants"),
            },
            signers: policy.get("signers"),
            signer_public_keys: &request.signer_public_keys,
            external_authority: policy.get("externalAuthority"),
            expected_reference: policy.get("expectedReference"),
            local_checkpoint: policy.get("localCheckpoint"),
            current_artifacts: request.current_artifacts.then(|| PolicyCurrentArtifacts {
                payload_ciphertext: request.payload_ciphertext.as_deref(),
                member_envelopes: policy.get("currentMemberEnvelopes"),
            }),
        };
        verify_principal_policy(&input, &mut obligations)
            .map(|chain| chain.entries.into_iter().map(places).collect())
    })?;
    if malformed {
        return Err(CoreError::InvalidArgument(
            "policy must be an object".to_owned(),
        ));
    }
    let outcome = match answer {
        Ok(entries) => Outcome::Value(PrincipalPolicyChainVerified {
            entries: entries.into_iter().map(order).collect::<Result<_, _>>()?,
        }),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    Ok(VerifyPrincipalPolicyChainResponse {
        obligations: obligations.into_wire(),
        outcome: Some(outcome),
    })
}
