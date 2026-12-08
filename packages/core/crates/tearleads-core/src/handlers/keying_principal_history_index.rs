//! The history index methods of `PrincipalKeyingService`, and a policy
//! bundle held to a verified history.

use tearleads_proto::v1::{
    AppendPrincipalHistoryIndexRequest, AppendPrincipalHistoryIndexResponse,
    PrincipalHistoryIndexPath, PrincipalHistoryIndexProof, PrincipalPolicyBundleHistoryRun,
    PrincipalPolicyEntryPlaces, ResolvePrincipalHistoryIndexProofRequest,
    ResolvePrincipalHistoryIndexProofResponse, VerifyPrincipalPolicyBundleHistoryRequest,
    VerifyPrincipalPolicyBundleHistoryResponse, resolve_principal_history_index_proof_response,
    verify_principal_policy_bundle_history_response,
};

use super::history::{index_step, malformed};
use super::policy::order;
use crate::CoreError;
use crate::keying::principal::history::{
    BundleHistoryInput, HistoryIndex, IndexProofInput, IndexProofStep, MalformedHistory,
    resolve_history_index_proof, verify_bundle_history,
};
use crate::keying::principal::policy::PolicyChainPrincipal;
use crate::keying::{KeyingResult, read_artifact};
use crate::transparency::{Digest, digest_from_hex};

/// An entry's order as this file's responses carry one.
pub(super) fn entry_places(
    order: tearleads_proto::v1::PrincipalPolicyChainEntryOrder,
) -> PrincipalPolicyEntryPlaces {
    PrincipalPolicyEntryPlaces {
        projection: order.projection,
        grants: order.grants,
    }
}

const NOT_A_FRONTIER: MalformedHistory =
    MalformedHistory("frontier must hold a hash or nothing at each level");

/// The most leaves one request appends: a history page's entries.
const MAX_LEAVES: usize = crate::keying::limits::PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT;

pub(super) fn append_index(
    request: &AppendPrincipalHistoryIndexRequest,
) -> Result<AppendPrincipalHistoryIndexResponse, CoreError> {
    if request.frontier.len() > 53 {
        return Err(malformed(NOT_A_FRONTIER));
    }
    let frontier = request
        .frontier
        .iter()
        .map(|level| {
            if level.is_empty() {
                return Ok(None);
            }
            Digest::try_from(level.as_slice())
                .map(Some)
                .map_err(|_| malformed(NOT_A_FRONTIER))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let (leaves, rest) = request.leaves.as_chunks::<32>();
    if !rest.is_empty() || leaves.len() > MAX_LEAVES {
        return Err(malformed(MalformedHistory(
            "leaves must hold at most a page of 32-byte leaf hashes",
        )));
    }
    let mut index = HistoryIndex::of(frontier);
    for leaf in leaves {
        index.append(*leaf);
    }
    let root = if request.root { index.root() } else { None };
    let step = index_step(&index, root);
    Ok(AppendPrincipalHistoryIndexResponse {
        frontier: step.frontier,
        nodes: step.nodes,
        root: step.root,
    })
}

pub(super) fn resolve_proof(
    request: &ResolvePrincipalHistoryIndexProofRequest,
) -> Result<ResolvePrincipalHistoryIndexProofResponse, CoreError> {
    use resolve_principal_history_index_proof_response::Outcome;
    let mut fault = Some(MalformedHistory("walk must be an object"));
    let answer = read_artifact(request.walk.as_ref(), "walk", |walk| {
        let Some(walk) = walk.as_record() else {
            return KeyingResult::Ok(IndexProofStep::Path(Vec::new()));
        };
        let given = walk.get("nodes");
        let nodes: Option<Vec<_>> = given.as_array().map(|nodes| nodes.iter().collect());
        if nodes.is_none() && !given.is_undefined() {
            fault = Some(MalformedHistory("nodes must be an array"));
            return Ok(IndexProofStep::Path(Vec::new()));
        }
        let input = IndexProofInput {
            root_hash: walk.get("rootHash"),
            tree_size: walk.get("treeSize"),
            version: walk.get("version"),
            nodes: nodes.as_deref(),
        };
        match resolve_history_index_proof(&input) {
            Ok(answer) => {
                fault = None;
                answer
            }
            Err(what) => {
                fault = Some(what);
                Ok(IndexProofStep::Path(Vec::new()))
            }
        }
    })?;
    if let Some(what) = fault {
        return Err(malformed(what));
    }
    Ok(ResolvePrincipalHistoryIndexProofResponse {
        outcome: Some(match answer {
            Ok(IndexProofStep::Path(right)) => Outcome::Path(PrincipalHistoryIndexPath { right }),
            Ok(IndexProofStep::Proof { leaf, audit_path }) => {
                Outcome::Proof(PrincipalHistoryIndexProof {
                    leaf_hash: leaf.to_vec(),
                    audit_path: audit_path.concat(),
                })
            }
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_bundle(
    request: &VerifyPrincipalPolicyBundleHistoryRequest,
) -> Result<VerifyPrincipalPolicyBundleHistoryResponse, CoreError> {
    use verify_principal_policy_bundle_history_response::Outcome;
    let mut fault = Some(MalformedHistory(
        "run must hold a verified history's bundle",
    ));
    let mut accepted = None;
    let answer = read_artifact(request.run.as_ref(), "run", |run| {
        let Some(run) = run.as_record() else {
            return KeyingResult::Ok(());
        };
        let entries: Option<Vec<_>> = run
            .get("entries")
            .as_array()
            .map(|entries| entries.iter().collect());
        let expected = run.get("expectedRootHash");
        let expected_root = expected.well_formed_str().and_then(digest_from_hex);
        let index = HistoryIndex::resume(run.get("indexFrontier"));
        let first_version = run.get("firstVersion").as_number().filter(|version| {
            version.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(version)
        });
        let entries = entries.filter(|entries| !entries.is_empty());
        let (Some(entries), Ok(index), Some(first_version)) = (entries, index, first_version)
        else {
            return Ok(());
        };
        // A bundle's last run names the root, and no other run does.
        if expected_root.is_some() == request.more || expected.is_undefined() != request.more {
            return Ok(());
        }
        fault = None;
        let input = BundleHistoryInput {
            principal: PolicyChainPrincipal {
                principal_type: run.get("principalType").well_formed_str(),
                principal_id: run.get("principalId").well_formed_str(),
            },
            first_version,
            entries: &entries,
            index,
            expected_root,
        };
        accepted = Some(verify_bundle_history(&input)?);
        Ok(())
    })?;
    if let Some(what) = fault {
        return Err(malformed(what));
    }
    let outcome = match (answer, accepted) {
        (Ok(()), Some((places, index))) => {
            let run = PrincipalPolicyBundleHistoryRun {
                entries: places
                    .into_iter()
                    .map(|places| order(places).map(entry_places))
                    .collect::<Result<_, _>>()?,
                frontier: index
                    .frontier()
                    .iter()
                    .map(|level| level.map_or_else(Vec::new, |hash| hash.to_vec()))
                    .collect(),
            };
            if request.more {
                Outcome::Pending(run)
            } else {
                Outcome::Value(run)
            }
        }
        (Err(refusal), _) => Outcome::Refusal(refusal.into()),
        (Ok(()), None) => {
            return Err(CoreError::InvalidArgument(
                "a refused bundle was answered as accepted".to_owned(),
            ));
        }
    };
    Ok(VerifyPrincipalPolicyBundleHistoryResponse {
        outcome: Some(outcome),
    })
}
