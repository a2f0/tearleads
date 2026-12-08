//! The principal policy history methods of `PrincipalKeyingService`: one run
//! of a history page verified, and entries selected from a verified history.

use tearleads_proto::v1::{
    PrincipalHistoryIndexStep, PrincipalPolicyChainVerified, PrincipalPolicyHistoryRun,
    PrincipalPolicyHistoryRunAccepted, PrincipalPolicyHistoryRunRefused,
    VerifyPrincipalPolicyHistoryPageRequest, VerifyPrincipalPolicyHistoryPageResponse,
    VerifyPrincipalPolicyHistoryReferencesRequest, VerifyPrincipalPolicyHistoryReferencesResponse,
    verify_principal_policy_history_page_response,
    verify_principal_policy_history_references_response,
};

use super::policy::order;
use crate::CoreError;
use crate::keying::limits::{MAX_KEYING_ARTIFACT_JSON_LENGTH, PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT};
use crate::keying::principal::history::{
    HistoryIndex, HistoryPageAccepted, HistoryPageFailure, HistoryPageInput, HistoryPageRefusal,
    HistoryPageStage, HistoryPageWalk, HistoryReferencesInput, MalformedHistory,
    verify_history_page, verify_history_references,
};
use crate::keying::principal::policy::PolicyChainPrincipal;
use crate::keying::{KeyingResult, Obligations, read_artifact};
use crate::transparency::{Digest, digest_from_hex};

pub(super) fn malformed(MalformedHistory(what): MalformedHistory) -> CoreError {
    CoreError::InvalidArgument(what.to_owned())
}

fn run(walk: HistoryPageWalk) -> Result<PrincipalPolicyHistoryRun, CoreError> {
    let place = walk.latest_authority_entry.map(u32::try_from).transpose();
    Ok(PrincipalPolicyHistoryRun {
        entries: walk
            .orders
            .into_iter()
            .map(order)
            .collect::<Result<_, _>>()?,
        latest_authority_entry: place.map_err(|_| {
            CoreError::InvalidArgument("a run holds more entries than a page may".to_owned())
        })?,
        signer_bundles: walk
            .signer_bundles
            .into_iter()
            .map(Option::unwrap_or_default)
            .collect(),
    })
}

pub(super) fn index_step(index: &HistoryIndex, root: Option<Digest>) -> PrincipalHistoryIndexStep {
    let mut nodes = Vec::with_capacity(index.nodes().len() * 96);
    for node in index.nodes() {
        nodes.extend_from_slice(&node.hash);
        nodes.extend_from_slice(&node.left);
        nodes.extend_from_slice(&node.right);
    }
    PrincipalHistoryIndexStep {
        frontier: index
            .frontier()
            .iter()
            .map(|level| level.map_or_else(Vec::new, |hash| hash.to_vec()))
            .collect(),
        nodes,
        root: root.map(|root| root.to_vec()),
    }
}

fn accepted(accepted: HistoryPageAccepted) -> Result<PrincipalPolicyHistoryRunAccepted, CoreError> {
    Ok(PrincipalPolicyHistoryRunAccepted {
        run: Some(run(accepted.walk)?),
        index: accepted
            .index
            .as_ref()
            .map(|index| index_step(index, accepted.index_root)),
    })
}

/// What a run was answered with besides a refusal `read_artifact` saw.
enum Answer {
    Accepted(HistoryPageAccepted),
    Refused(HistoryPageStage, Option<HistoryPageWalk>),
    Malformed(MalformedHistory),
}

/// The outcome a response carries for what a run was answered with.
fn settle(
    outcome: KeyingResult<()>,
    answer: Answer,
    more: bool,
) -> Result<verify_principal_policy_history_page_response::Outcome, CoreError> {
    use verify_principal_policy_history_page_response::Outcome;
    Ok(match (outcome, answer) {
        (_, Answer::Malformed(what)) => return Err(malformed(what)),
        (Ok(()), Answer::Accepted(run)) if more => Outcome::Pending(accepted(run)?),
        (Ok(()), Answer::Accepted(run)) => Outcome::Value(accepted(run)?),
        (Err(refusal), Answer::Refused(HistoryPageStage::Unsigned, Some(walk))) => {
            Outcome::Unsigned(PrincipalPolicyHistoryRunRefused {
                refusal: Some(refusal.into()),
                run: Some(run(walk)?),
            })
        }
        (Err(refusal), Answer::Refused(HistoryPageStage::AfterSignatures, Some(walk))) => {
            Outcome::AfterSignatures(PrincipalPolicyHistoryRunRefused {
                refusal: Some(refusal.into()),
                run: Some(run(walk)?),
            })
        }
        // A refusal of the page's structure, or one `read_artifact` made of
        // an acceptance: no part of the run stands.
        (Err(refusal), _) => Outcome::Refusal(refusal.into()),
        (Ok(()), Answer::Refused(..)) => {
            return Err(CoreError::InvalidArgument(
                "a refused page was answered as accepted".to_owned(),
            ));
        }
    })
}

pub(super) fn verify_page(
    request: &VerifyPrincipalPolicyHistoryPageRequest,
) -> Result<VerifyPrincipalPolicyHistoryPageResponse, CoreError> {
    use verify_principal_policy_history_page_response::Outcome;
    // What crosses beside the artifact is bounded as the artifact is.
    let beside = request
        .signer_public_keys
        .iter()
        .fold(0_usize, |bytes, key| bytes.saturating_add(key.len()));
    if beside > MAX_KEYING_ARTIFACT_JSON_LENGTH {
        return Err(CoreError::InvalidArgument(
            "page carries more keys than a keying request may".to_owned(),
        ));
    }
    let mut obligations = Obligations::new();
    // The verifier's answer reaches `read_artifact` as the refusal or the
    // acceptance it is; what else it found is kept beside it.
    let mut answer = Answer::Malformed(MalformedHistory("page must be an object"));
    let outcome = read_artifact(request.page.as_ref(), "page", |page| {
        let Some(page) = page.as_record() else {
            return KeyingResult::Ok(());
        };
        let entries: Option<Vec<_>> = page
            .get("entries")
            .as_array()
            .map(|entries| entries.iter().collect());
        if entries
            .as_ref()
            .is_some_and(|run| run.len() > PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT)
        {
            answer =
                Answer::Malformed(MalformedHistory("a run holds more entries than a page may"));
            return Ok(());
        }
        let frontier = page.get("indexFrontier");
        let index = if frontier.is_undefined() {
            None
        } else {
            match HistoryIndex::resume(frontier) {
                Ok(index) => Some(index),
                Err(what) => {
                    answer = Answer::Malformed(what);
                    return Ok(());
                }
            }
        };
        let held = |field| Some(page.get(field)).filter(|value| !value.is_null());
        let detached_signer_keys =
            Some(page.get("detachedSignerKeys")).filter(|v| !v.is_null() && !v.is_undefined());
        let input = HistoryPageInput {
            principal: PolicyChainPrincipal {
                principal_type: page.get("principalType").well_formed_str(),
                principal_id: page.get("principalId").well_formed_str(),
            },
            previous: held("previous"),
            latest_authority: held("latestAuthority"),
            entries: entries.as_deref(),
            signers: page.get("signers"),
            signer_public_keys: &request.signer_public_keys,
            detached_signer_keys,
            external_authority: page.get("externalAuthority"),
            references: page.get("references"),
            checkpoint: held("checkpoint"),
            index,
            more: request.more,
        };
        match verify_history_page(&input, &mut obligations) {
            Ok(accepted) => {
                answer = Answer::Accepted(accepted);
                Ok(())
            }
            Err(HistoryPageFailure::Malformed(what)) => {
                answer = Answer::Malformed(what);
                Ok(())
            }
            Err(HistoryPageFailure::Refused(refused)) => {
                let HistoryPageRefusal {
                    refusal,
                    stage,
                    walk,
                } = *refused;
                answer = Answer::Refused(stage, walk);
                Err(refusal)
            }
        }
    })?;
    let outcome = settle(outcome, answer, request.more)?;
    let obligations = match &outcome {
        // A page refused before any signature's mathematics names none.
        Outcome::Refusal(_) | Outcome::Unsigned(_) => Vec::new(),
        _ => obligations.into_wire(),
    };
    Ok(VerifyPrincipalPolicyHistoryPageResponse {
        obligations,
        outcome: Some(outcome),
    })
}

pub(super) fn verify_references(
    request: &VerifyPrincipalPolicyHistoryReferencesRequest,
) -> Result<VerifyPrincipalPolicyHistoryReferencesResponse, CoreError> {
    use verify_principal_policy_history_references_response::Outcome;
    let mut fault = None;
    let answer = read_artifact(request.selection.as_ref(), "selection", |selection| {
        let Some(selection) = selection.as_record() else {
            fault = Some(MalformedHistory("selection must be an object"));
            return KeyingResult::Ok(Vec::new());
        };
        let root = selection
            .get("indexRootHash")
            .well_formed_str()
            .and_then(digest_from_hex);
        let tree_size = selection.get("treeSize").as_number();
        let items = selection.get("items").as_array();
        let (Some(index_root), Some(tree_size), Some(items)) = (root, tree_size, items) else {
            fault = Some(MalformedHistory("a selection is from a verified history"));
            return Ok(Vec::new());
        };
        let items: Vec<_> = items.iter().collect();
        let input = HistoryReferencesInput {
            index_root,
            tree_size,
            items: &items,
        };
        verify_history_references(&input).unwrap_or_else(|what| {
            fault = Some(what);
            Ok(Vec::new())
        })
    })?;
    if let Some(what) = fault {
        return Err(malformed(what));
    }
    Ok(VerifyPrincipalPolicyHistoryReferencesResponse {
        outcome: Some(match answer {
            Ok(places) => Outcome::Value(PrincipalPolicyChainVerified {
                entries: places.into_iter().map(order).collect::<Result<_, _>>()?,
            }),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}
