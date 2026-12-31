//! Explicit JSON/wire boundary for carried descendant rekey projections,
//! rebasing, placement checks, and stale citation extraction.

use serde_json::{Value, json};
use tearleads_core::canonical::StringSet;

use super::super::SyncError;
use super::super::error::HttpStatusError;
use super::super::folders::folder_key_parse::outdated_levels_in_keks;
use super::plan_helpers::read_projection_leaf;
use super::plan_rekey::speculative_projection_from_rotation_plan;
use super::verified_projection::VerifiedWriterProjection;
use super::wire_types::{CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationPlanHead};

/// Re-roots `descendant` on an unaccepted speculative `rotated` ancestor
/// projection (`rebaseContainerWriterProjection` in `rekeyProjection.ts`).
///
/// Returns `None` when `descendant` does not sit strictly below `rotated`.
#[must_use]
pub fn rebase_container_writer_projection(descendant: &Value, rotated: &Value) -> Option<Value> {
    let rot_keks = rotated.get("containerKeks")?.as_array()?;
    let rot_path = rotated.get("path")?.as_array()?;
    let desc_keks = descendant.get("containerKeks")?.as_array()?;
    let desc_path = descendant.get("path")?.as_array()?;
    if rot_keks.len() != rot_path.len() || desc_keks.len() != desc_path.len() {
        return None;
    }
    let rotated_id = rot_keks.last()?.get("containerId")?.as_str()?;
    let idx = desc_keks
        .iter()
        .position(|k| k.get("containerId").and_then(Value::as_str) == Some(rotated_id))?;
    if idx + 1 >= desc_keks.len() {
        return None;
    }
    let mut next_path = rot_path.clone();
    next_path.extend(desc_path.iter().skip(idx + 1).cloned());
    let mut next_keks = rot_keks.clone();
    next_keks.extend(desc_keks.iter().skip(idx + 1).cloned());
    let mut rebased = descendant.clone();
    if let Some(obj) = rebased.as_object_mut() {
        let _ = obj.insert("path".to_owned(), Value::Array(next_path));
        let _ = obj.insert("containerKeks".to_owned(), Value::Array(next_keks));
    }
    Some(rebased)
}

/// Rebases a served descendant projection on the deepest already-planned
/// speculative ancestor in `speculative_paths` (`rebaseOnDeepestAncestor` in
/// `carriedDescendantRekeys.ts`).
///
/// Returns `None` if `served` does not sit below any speculative ancestor.
#[must_use]
pub fn rebase_on_deepest_ancestor(served: &Value, speculative_paths: &[Value]) -> Option<Value> {
    let mut best: Option<(usize, Value)> = None;
    for candidate in speculative_paths {
        let depth = candidate
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if best
            .as_ref()
            .is_some_and(|(best_depth, _)| depth <= *best_depth)
        {
            continue;
        }
        if let Some(rebased) = rebase_container_writer_projection(served, candidate) {
            best = Some((depth, rebased));
        }
    }
    best.map(|(_, proj)| proj)
}

/// The folder IDs on `projection`'s path from root to leaf.
#[must_use]
pub fn path_container_ids(projection: &Value) -> Vec<String> {
    let levels = projection["path"].as_array().into_iter().flatten();
    levels
        .filter_map(|b| b.pointer("/state/containerId").and_then(Value::as_str))
        .map(str::to_owned)
        .collect()
}

/// The projection of the folder at `index` on the path of `descendant`.
#[must_use]
pub fn ancestor_projection(descendant: &Value, index: usize) -> Option<Value> {
    let path = descendant.get("path")?.as_array()?.get(..=index)?;
    let keks = descendant.get("containerKeks")?.as_array()?.get(..=index)?;
    let container_id = keks.last()?.get("containerId")?.clone();
    let mut ancestor = descendant.as_object()?.clone();
    let _ = ancestor.insert("containerId".to_owned(), container_id);
    let _ = ancestor.insert("path".to_owned(), Value::Array(path.to_vec()));
    let _ = ancestor.insert("containerKeks".to_owned(), Value::Array(keks.to_vec()));
    Some(Value::Object(ancestor))
}

/// The topmost folder above the one of `projection` that hangs on an older key of the
/// folder above it, and needs a new key first.
///
/// Does not look at groups: the server may refuse a rotation that changes more folders
/// than it has to. Whoever seals something for a folder below looks at them.
#[must_use]
pub fn outdated_folder_above(projection: &Value) -> Option<Value> {
    let keks = projection.get("containerKeks")?.as_array()?;
    let outdated = outdated_levels_in_keks(keks).find(|id| !id.is_empty())?;
    let index = keks
        .iter()
        .position(|level| level.get("containerId").and_then(Value::as_str) == Some(outdated))?;
    (index + 1 < keks.len())
        .then(|| ancestor_projection(projection, index))
        .flatten()
}

/// Builds a speculative writer projection after applying a non-rotating share
/// mutation (`head`) on top of `previous_projection`, preserving the leaf KEK
/// epoch metadata and previous keyring.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if leaf KEK metadata is missing or invalid.
pub fn speculative_share_projection(
    previous_projection: &Value,
    head: &ContainerMutationPlanHead,
) -> Result<Value, SyncError> {
    let prev_kek = previous_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| SyncError::protocol("projection missing leaf containerKek"))?;
    let ep_u64 = prev_kek
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::protocol("leaf KEK missing containerKeyEpoch"))?;
    let key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::protocol("leaf containerKeyEpoch exceeds u32"))?;
    let key_epoch_id = prev_kek
        .get("containerKeyEpochId")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("leaf KEK missing containerKeyEpochId"))?;
    let mut spec = speculative_projection_from_rotation_plan(
        previous_projection,
        head,
        key_epoch,
        key_epoch_id,
        None,
    )?;
    if let Some(prev_kr) = &head.previous_keyring
        && let Some(leaf_kek) = spec
            .get_mut("containerKeks")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.last_mut())
            .and_then(Value::as_object_mut)
    {
        let _ = leaf_kek.insert("keyring".to_owned(), prev_kr.clone());
    }
    Ok(spec)
}

/// Rebases `served` on the deepest already-planned verified ancestor in
/// `speculative_paths`, returning `None` if `served` does not sit strictly
/// below any of them.
#[must_use]
pub(super) fn rebase_on_deepest_verified(
    served: &Value,
    speculative_paths: &[VerifiedWriterProjection],
) -> Option<Value> {
    let mut deepest = 0_usize;
    let mut winner: Option<Value> = None;
    for candidate in speculative_paths {
        let depth = candidate.path_depth();
        if winner.as_ref().is_none_or(|_| depth > deepest)
            && let Some(next) = rebase_container_writer_projection(served, candidate.as_value())
        {
            deepest = depth;
            winner = Some(next);
        }
    }
    winner
}

/// `served` on the new keys of `speculative_paths`, if it is the folder `container_id` of that
/// organization and sits below one of them.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server sent another folder.
pub fn place_served_descendant(
    served: &Value,
    container_id: &str,
    organization_id: &str,
    speculative_paths: &[VerifiedWriterProjection],
) -> Result<Value, SyncError> {
    let leaf = read_projection_leaf(served)?;
    if leaf.container_id != container_id {
        return Err(SyncError::Protocol(format!(
            "served descendant projection containerId {} disagreed with requested {container_id}",
            leaf.container_id
        )));
    }
    if leaf.organization_id != organization_id {
        return Err(SyncError::Protocol(format!(
            "descendant {container_id} belongs to organization {}, expected {organization_id}",
            leaf.organization_id
        )));
    }
    rebase_on_deepest_verified(served, speculative_paths).ok_or_else(|| {
        SyncError::Protocol(format!(
            "required descendant {container_id} does not sit below the rotated container"
        ))
    })
}

/// Deduplicated cited group policy heads and recipient user IDs extracted from
/// staged container mutation requests when staleness did not come from a moved
/// container manifest head.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StageStaleCitations {
    /// Deduplicated cited `"group"` policy head wire objects (`principalHeads`).
    pub principal_heads: Vec<Value>,
    /// Deduplicated cited recipient user IDs (`userIds`).
    pub user_ids: Vec<String>,
}

impl StageStaleCitations {
    /// Returns `true` when neither group heads nor user IDs were cited.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.principal_heads.is_empty() && self.user_ids.is_empty()
    }
}

fn extract_stage_stale_citations_slice(requests: &[&Value]) -> StageStaleCitations {
    let mut seen_groups = StringSet::new();
    let mut seen_users = StringSet::new();
    let mut principal_heads = Vec::new();
    let mut user_ids = Vec::new();
    for req in requests {
        if let Some(heads) = req.get("principalPolicyRefs").and_then(Value::as_array) {
            for head in heads {
                let is_group = head.get("principalType").and_then(Value::as_str) == Some("group");
                if let Some(pid) = head.get("principalId").and_then(Value::as_str)
                    && is_group
                    && !pid.is_empty()
                    && seen_groups.insert(pid.to_owned())
                {
                    principal_heads.push(head.clone());
                }
            }
        }
        for users in [
            req.get("userRecipientKeys").and_then(Value::as_array),
            req.pointer("/body/referencedUserDeviceHeads")
                .and_then(Value::as_array),
        ]
        .into_iter()
        .flatten()
        {
            for head in users {
                if let Some(uid) = head.get("userId").and_then(Value::as_str)
                    && !uid.is_empty()
                    && seen_users.insert(uid.to_owned())
                {
                    user_ids.push(uid.to_owned());
                }
            }
        }
    }
    StageStaleCitations {
        principal_heads,
        user_ids,
    }
}

/// Extracts deduplicated cited group `principalHeads` and `userIds` from
/// staged container mutation requests so outer refresh loops can refresh
/// advanced policies or user key epochs when container heads did not move.
#[must_use]
pub fn extract_stage_stale_citations<'a>(
    requests: impl IntoIterator<Item = &'a Value>,
) -> StageStaleCitations {
    let list: Vec<&'a Value> = requests.into_iter().collect();
    extract_stage_stale_citations_slice(&list)
}

/// Returns `true` if at least one container in `stale_ids` has a refreshed leaf
/// `manifestHash` different from the `previousManifestHash` it was signed
/// against (or lacks manifest state metadata). Returns `false` when every stale
/// container's own manifest head is unchanged, meaning staleness came from an
/// advanced cited group policy or user key epoch.
#[must_use]
pub fn any_stale_manifest_head_changed<'a>(
    stale_ids: &[String],
    prev_request: impl Fn(&str) -> Option<&'a Value>,
    refreshed: impl Fn(&str) -> Option<&'a Value>,
) -> bool {
    for cid in stale_ids {
        let Some(prev_hash) = prev_request(cid)
            .and_then(|req| req.pointer("/event/previousManifestHash"))
            .and_then(Value::as_str)
        else {
            return true;
        };
        let live_hash = refreshed(cid)
            .and_then(|proj| proj.get("path")?.as_array()?.last())
            .and_then(|leaf| leaf.get("manifestHash"))
            .and_then(Value::as_str);
        if live_hash != Some(prev_hash) {
            return true;
        }
    }
    false
}

/// Fails with a retryable `409 carried_rekey_stage_stale` carrying cited group
/// policy heads and recipient user IDs if none of `stale_ids` moved its own
/// manifest head since signing.
///
/// # Errors
/// Returns a retryable `409 carried_rekey_stage_stale` [`SyncError::HttpStatus`]
/// with citations when every stale container's manifest head is unchanged.
pub fn require_stale_manifest_head_changed<'a>(
    stale_ids: &[String],
    prev_request: impl Fn(&str) -> Option<&'a Value>,
    refreshed: impl Fn(&str) -> Option<&'a Value>,
) -> Result<(), SyncError> {
    if any_stale_manifest_head_changed(stale_ids, &prev_request, refreshed) {
        return Ok(());
    }
    let list: Vec<&'a Value> = stale_ids
        .iter()
        .filter_map(|cid| prev_request(cid))
        .collect();
    let citations = extract_stage_stale_citations_slice(&list);
    Err(carried_rekey_stage_stale_error_with_citations(
        "carried-rekey stage stale due to updated cited policy or user key",
        stale_ids,
        &citations,
    ))
}

/// Builds a retryable `409 carried_rekey_stage_stale` conflict error carrying
/// optional cited group `principalHeads` and `userIds` so outer refresh loops
/// can advance stale recipient policies or user key epochs.
#[must_use]
pub fn carried_rekey_stage_stale_error_with_citations(
    message: &str,
    stale_container_ids: &[String],
    citations: &StageStaleCitations,
) -> SyncError {
    SyncError::HttpStatus(Box::new(HttpStatusError {
        status: 409,
        code: Some(CODE_CARRIED_REKEY_STAGE_STALE.to_owned()),
        message: message.to_owned(),
        retry_after_ms: None,
        body: Some(json!({
            "code": CODE_CARRIED_REKEY_STAGE_STALE,
            "error": message,
            "staleContainerIds": stale_container_ids,
            "principalHeads": &citations.principal_heads,
            "userIds": &citations.user_ids,
        })),
    }))
}

/// Builds a retryable `409 carried_rekey_stage_stale` conflict error.
#[must_use]
pub(crate) fn carried_rekey_stage_stale_error(
    message: &str,
    stale_container_ids: &[String],
) -> SyncError {
    carried_rekey_stage_stale_error_with_citations(
        message,
        stale_container_ids,
        &StageStaleCitations::default(),
    )
}

#[cfg(test)]
#[path = "carried_rekey_parse_tests.rs"]
mod tests;
