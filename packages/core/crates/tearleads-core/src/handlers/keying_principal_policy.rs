//! The principal policy methods of `PrincipalKeyingService`: a chain entry
//! normalized, and a whole chain verified.

use tearleads_proto::v1::{
    NormalizePrincipalPolicyChainEntryRequest, NormalizePrincipalPolicyChainEntryResponse,
    PrincipalPolicyChainEntryOrder, PrincipalPolicyChainVerified,
    VerifyPrincipalPolicyChainRequest, VerifyPrincipalPolicyChainResponse,
    VerifyPrincipalPolicyCurrentRequest, VerifyPrincipalPolicyCurrentResponse,
    normalize_principal_policy_chain_entry_response, verify_principal_policy_chain_response,
    verify_principal_policy_current_response,
};

use crate::CoreError;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_LENGTH;
use crate::keying::principal::policy::{
    CurrentMutation, ExpectedCurrent, MalformedCurrent, PolicyChainEntry, PolicyChainEntryInput,
    PolicyChainInput, PolicyCurrentArtifacts, PolicyCurrentInput, normalize_policy_chain_entry,
    verify_policy_current, verify_principal_policy,
};
use crate::keying::{JsRecord, JsValue, KeyingResult, Obligations, read_artifact};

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
                detached_projection: None,
                detached_grants: None,
            },
            signers: policy.get("signers"),
            signer_public_keys: &request.signer_public_keys,
            external_authority: policy.get("externalAuthority"),
            expected_reference: policy.get("expectedReference"),
            local_checkpoint: policy.get("localCheckpoint"),
            current_artifacts: request.current_artifacts.then(|| PolicyCurrentArtifacts {
                payload_ciphertext: request.payload_ciphertext.as_deref(),
                payload_ciphertext_hash: policy.get("payloadCiphertextHash").well_formed_str(),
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

/// Whether a verifier holds `value`: it is neither `undefined` nor `null`.
fn is_held(value: JsValue<'_>) -> bool {
    !value.is_undefined() && !value.is_null()
}

/// A record a verifier may hold.
enum Held<'t> {
    /// `undefined` or `null`.
    Nothing,
    /// A record.
    Record(JsRecord<'t>),
    /// Neither: no verifier sends it.
    Malformed,
}

impl<'t> Held<'t> {
    fn read(value: JsValue<'t>) -> Self {
        if !is_held(value) {
            return Self::Nothing;
        }
        value.as_record().map_or(Self::Malformed, Self::Record)
    }

    /// The record, `None` for nothing, or `Err` for a malformed value.
    fn record(self) -> Result<Option<JsRecord<'t>>, ()> {
        match self {
            Self::Nothing => Ok(None),
            Self::Record(record) => Ok(Some(record)),
            Self::Malformed => Err(()),
        }
    }
}

pub(super) fn verify_current(
    request: &VerifyPrincipalPolicyCurrentRequest,
) -> Result<VerifyPrincipalPolicyCurrentResponse, CoreError> {
    use verify_principal_policy_current_response::Outcome;
    if request.payload_ciphertext.as_ref().map_or(0, Vec::len) > MAX_KEYING_ARTIFACT_JSON_LENGTH {
        return Err(CoreError::InvalidArgument(
            "current carries more payload than a keying request may".to_owned(),
        ));
    }
    let mut fault = Some("current must be an object");
    let answer = read_artifact(request.current.as_ref(), "current", |current| {
        let Some(current) = current.as_record() else {
            return KeyingResult::Ok((Vec::new(), Vec::new()));
        };
        let (Some(entry), Ok(expected), Ok(mutation)) = (
            PolicyChainEntryInput::of(current.get("entry")).ok(),
            Held::read(current.get("expected")).record(),
            Held::read(current.get("mutation")).record(),
        ) else {
            return Ok((Vec::new(), Vec::new()));
        };
        let input = PolicyCurrentInput {
            entry,
            expected: expected.map(|expected| ExpectedCurrent {
                head: expected.get("head"),
                signature: expected.get("signature"),
            }),
            mutation: mutation.map(|mutation| CurrentMutation {
                signer_user_id: mutation.get("signerUserId"),
                external_authority: mutation.get("externalAuthority"),
                latest_authority: Some(mutation.get("latestAuthority"))
                    .filter(|head| is_held(*head)),
            }),
            artifacts: PolicyCurrentArtifacts {
                payload_ciphertext: request.payload_ciphertext.as_deref(),
                payload_ciphertext_hash: current.get("payloadCiphertextHash").well_formed_str(),
                member_envelopes: current.get("memberEnvelopes"),
            },
        };
        match verify_policy_current(&input) {
            Ok(answer) => {
                fault = None;
                answer.map(places)
            }
            Err(MalformedCurrent(what)) => {
                fault = Some(what);
                Ok((Vec::new(), Vec::new()))
            }
        }
    })?;
    if let Some(what) = fault {
        return Err(CoreError::InvalidArgument(what.to_owned()));
    }
    Ok(VerifyPrincipalPolicyCurrentResponse {
        outcome: Some(match answer {
            Ok(places) => Outcome::Order(super::history_index::entry_places(order(places)?)),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}
