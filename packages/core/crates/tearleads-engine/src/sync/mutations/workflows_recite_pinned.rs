//! Locally pinned descendant re-citation helpers shared by move, revoke, share,
//! group rematerialization, synchronous ancestor repair, and `RepairDocumentAncestorsStep`.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, ReciteCandidateSnapshot, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::containers::{
    has_unsynced_container_structural_intent, list_all_containers,
};
use tearleads_client::repos::intents::{LocalIntentLane, list_unsynced_local_intents};
use tearleads_client::repos::verified_manifests::list_object_manifest_bundles;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::{StringMap, compare_canonical_strings};

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::projections_citations::complete_served_access_manifest_bundle;
use super::super::step_projection_checkpoints::record_keying_security_incident;
use super::wire_types::{
    ContainerRotationAck, MAX_CONTAINER_PATH_LENGTH, MAX_RECITES_PER_PASS,
    classify_container_mutation_http_error,
};
use super::workflows::ContainerMutationContext;
use super::workflows_move_recite::{
    commit_best_effort_recite_ack, is_ignorable_recite_http_error, plan_best_effort_recite,
};

/// Deduplicated container IDs mutated by `ack` (primary + carried rekeys) in commit order.
#[must_use]
pub fn rotation_changed_ids(ack: &ContainerRotationAck) -> Vec<String> {
    let mut ids = Vec::with_capacity(1 + ack.carried_rekeys.len());
    ids.push(ack.primary.container_id.clone());
    for carried in &ack.carried_rekeys {
        if !ids.iter().any(|existing| existing == &carried.container_id) {
            ids.push(carried.container_id.clone());
        }
    }
    ids
}

fn load_pinned_container_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_id: &str,
) -> Result<Option<Value>, SyncError> {
    let Some(cp) =
        get_access_manifest_checkpoint(storage, "container", organization_id, container_id)?
    else {
        return Ok(None);
    };
    let bundles =
        list_object_manifest_bundles(storage, organization_id, "container", container_id, 8)?;
    let Some(row) = bundles
        .into_iter()
        .find(|b| b.manifest_hash == cp.manifest_hash)
    else {
        return Ok(None);
    };
    let raw: Value = serde_json::from_str(&row.bundle_json)
        .map_err(|e| SyncError::Protocol(format!("corrupt cached manifest bundle: {e}")))?;
    complete_served_access_manifest_bundle(&raw).map(Some)
}

fn bundle_state_str<'a>(bundle: &'a Value, field: &str) -> Option<&'a str> {
    bundle.get("state")?.get(field)?.as_str()
}

fn leaf_already_cites_ancestors(path_bundles: &[Value]) -> bool {
    let (Some((leaf, ancestors)), Some(parent)) = (
        path_bundles.split_last(),
        path_bundles
            .len()
            .checked_sub(2)
            .and_then(|i| path_bundles.get(i)),
    ) else {
        return false;
    };
    if bundle_state_str(leaf, "parentContainerId") != bundle_state_str(parent, "containerId") {
        return false;
    }
    let Some(deps) = leaf
        .pointer("/event/event/dependencyManifestHashes")
        .and_then(Value::as_array)
    else {
        return false;
    };
    ancestors.iter().all(|anc| {
        anc.get("manifestHash")
            .and_then(Value::as_str)
            .is_some_and(|mh| deps.iter().any(|d| d.as_str() == Some(mh)))
    })
}

pub(in crate::sync) fn collect_pinned_descendant_recite_candidates<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    ancestor_ids: &[String],
    skip_subtree: Option<&str>,
) -> Result<Vec<(String, Vec<String>)>, SyncError> {
    if ancestor_ids.is_empty() {
        return Ok(Vec::new());
    }
    let all = list_all_containers(storage)?;
    let parent_by_id: StringMap<Option<String>> = StringMap::from_pairs(
        all.into_iter()
            .filter(|c| c.organization_id == organization_id)
            .map(|c| (c.id, c.parent_id)),
    );

    let mut candidates: Vec<(usize, String, Vec<String>)> = Vec::new();
    for cid in parent_by_id.keys() {
        if ancestor_ids.iter().any(|a| a == cid) {
            continue;
        }
        let mut chain = Vec::new();
        let mut cur = Some(cid.as_str());
        let mut hits_ancestor = false;
        let mut hits_skipped = false;
        let mut valid = true;
        while let Some(id) = cur {
            if chain.len() >= MAX_CONTAINER_PATH_LENGTH || chain.iter().any(|x| x == id) {
                valid = false;
                break;
            }
            if skip_subtree == Some(id) {
                hits_skipped = true;
                break;
            }
            if ancestor_ids.iter().any(|a| a == id) {
                hits_ancestor = true;
            }
            chain.push(id.to_owned());
            let Some(p) = parent_by_id.get(id) else {
                valid = false;
                break;
            };
            cur = p.as_deref();
        }
        if valid && !hits_skipped && hits_ancestor {
            chain.reverse();
            candidates.push((chain.len(), cid.clone(), chain));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut candidates, |a, b| {
        a.0.cmp(&b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
    });
    Ok(candidates
        .into_iter()
        .map(|(_, cid, path_ids)| (cid, path_ids))
        .collect())
}

pub(in crate::sync) fn collect_unsynced_structural_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<String>, SyncError> {
    let mut ids: Vec<String> = list_unsynced_local_intents(storage, usize::MAX, None)?
        .into_iter()
        .filter(|i| {
            matches!(
                i.lane,
                LocalIntentLane::ContainerCreate | LocalIntentLane::ContainerMove
            )
        })
        .map(|i| i.subject_id)
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub(in crate::sync) fn build_pinned_descendant_recite_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    cid: &str,
    path_ids: &[String],
    unsynced_snapshot: Option<&[String]>,
) -> Result<Option<Value>, SyncError> {
    let mut path_bundles: Vec<Value> = Vec::with_capacity(path_ids.len());
    for node_id in path_ids {
        let Some(bundle) = load_pinned_container_bundle(storage, organization_id, node_id)? else {
            return Ok(None);
        };
        let expected_parent = path_bundles
            .last()
            .and_then(|p| bundle_state_str(p, "containerId"));
        if bundle_state_str(&bundle, "parentContainerId") != expected_parent {
            let unsynced = match unsynced_snapshot {
                Some(ids) => ids.iter().any(|id| id == node_id),
                None => has_unsynced_container_structural_intent(storage, node_id)?,
            };
            if unsynced {
                return Ok(None);
            }
        }
        path_bundles.push(bundle);
    }
    if !leaf_already_cites_ancestors(&path_bundles) {
        let container_keks: Vec<Value> = path_bundles
            .iter()
            .filter_map(|b| {
                let id = bundle_state_str(b, "containerKeyEpochId").filter(|s| !s.is_empty())?;
                Some(crate::json_obj! { "containerKeyEpoch": 1, "containerKeyEpochId": id })
            })
            .collect();
        if container_keks.len() == path_bundles.len() {
            return Ok(Some(crate::json_obj! {
                "containerId": cid,
                "organizationId": organization_id,
                "path": path_bundles,
                "containerKeks": container_keks,
            }));
        }
    }
    Ok(None)
}

/// Best-effort recitation of locally pinned descendants under `ancestor_ids`
/// inside `organization_id` with zero extra projection fetches.
///
/// # Errors
/// Propagates transport, `401`/`402`/`408`/`429`/`5xx`, and ack-forgery errors;
/// isolates non-admin, budget-exhausted, and per-descendant `4xx` refusals
/// (excluding `401`/`402`/`408`/`429`).
pub fn recite_held_pinned_descendants<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    ancestor_ids: &[String],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    recite_held_pinned_descendants_excluding(
        storage,
        client,
        rng,
        organization_id,
        ancestor_ids,
        None,
        0,
        ctx,
    )
}

#[allow(clippy::too_many_arguments)]
fn recite_held_pinned_descendants_excluding<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    ancestor_ids: &[String],
    skip_subtree: Option<&str>,
    reserve_steps: usize,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let snapshot = if let Some(replayed) = client.http_mut().replay_recite_snapshot() {
        replayed
    } else {
        let fresh = ReciteCandidateSnapshot {
            candidates: collect_pinned_descendant_recite_candidates(
                storage,
                organization_id,
                ancestor_ids,
                skip_subtree,
            )?,
            unsynced_structural_ids: collect_unsynced_structural_ids(storage)?,
        };
        client.http_mut().record_recite_snapshot(fresh.clone());
        fresh
    };
    let mut recited = Vec::new();
    let mut attempted = 0_usize;
    for (cid, path_ids) in snapshot.candidates {
        if attempted >= MAX_RECITES_PER_PASS {
            break;
        }
        if client
            .remaining_step_budget()
            .is_some_and(|rem| rem <= reserve_steps)
        {
            break;
        }
        let Some(synth) = build_pinned_descendant_recite_projection(
            storage,
            organization_id,
            &cid,
            &path_ids,
            Some(&snapshot.unsynced_structural_ids),
        )?
        else {
            continue;
        };
        let Some((endpoint, plan)) = plan_best_effort_recite(rng, &synth, ctx)? else {
            continue;
        };
        attempted += 1;
        let resp = match client
            .post_json(&endpoint, Some(&plan.request), true)
            .map_err(classify_container_mutation_http_error)
        {
            Ok(resp) => resp,
            Err(err) if is_ignorable_recite_http_error(&err) => continue,
            Err(err) => return Err(err),
        };
        let _ = commit_best_effort_recite_ack(storage, &plan, &resp, ctx.now_iso)?;
        recited.push(cid);
    }
    Ok(recited)
}

/// Signs the locally pinned folders below `changed` again, and returns them.
/// The server has that change by then, so it stands. If recitation fails for
/// any reason other than a step-driven HTTP yield, local recitation writes are
/// rolled back, any integrity refusal is recorded as a security incident, and
/// `Ok(Vec::new())` is returned.
///
/// # Errors
/// Propagates step-driven HTTP yield sentinels and unrecoverable SQLite errors.
pub fn recite_pinned_descendants_best_effort<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    changed: &[String],
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    recite_pinned_descendants_best_effort_excluding(
        storage,
        client,
        rng,
        organization_id,
        changed,
        None,
        0,
        ctx,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn recite_pinned_descendants_best_effort_excluding<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    changed: &[String],
    skip_subtree: Option<&str>,
    reserve_steps: usize,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if changed.is_empty() {
        return Ok(Vec::new());
    }
    let mut failure = None;
    let recited = run_in_savepoint(storage, "recite_below_change", |tx| {
        recite_held_pinned_descendants_excluding(
            tx,
            client,
            rng,
            organization_id,
            changed,
            skip_subtree,
            reserve_steps,
            ctx,
        )
        .map_err(|err| {
            let undone = if err.is_storage_full() {
                RepoError::Storage(tearleads_client::ports::PortError::StorageFull(
                    err.to_string(),
                ))
            } else {
                RepoError::InvalidInput(err.to_string())
            };
            failure = Some(err);
            undone
        })
    });
    match (recited, failure) {
        (Err(RepoError::InvalidInput(_)), Some(err)) if err.is_step_http_yield() => Err(err),
        (Err(RepoError::Storage(err)), Some(captured)) if err.is_storage_full() => Err(captured),
        (Err(RepoError::InvalidInput(_)), Some(err)) => {
            record_keying_security_incident(
                storage,
                Some(client.api_origin()),
                "container.recite",
                "container",
                changed.first().map(String::as_str),
                Some(organization_id),
                &err,
                ctx.now_iso,
            );
            Ok(Vec::new())
        }
        (recited, _) => Ok(recited?),
    }
}

#[cfg(test)]
mod tests {
    use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
    use tearleads_core::canonical::StringMap;
    use zeroize::Zeroizing;

    use super::*;
    use crate::sync::document_sync_wire::WriterKeyMap;
    use crate::sync::mutations::author::ContainerMutationAuthor;
    use crate::sync::mutations::wraps::CallerUnwrapKeys;
    use crate::sync_transport_tests::ScriptedHttp;
    use crate::test_support::{FixedClock, TestRng};

    struct AutoAbortOnFullStorage;

    impl StoragePort for AutoAbortOnFullStorage {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            let sql = query.sql.trim();
            if sql.starts_with("SAVEPOINT ") {
                Ok(SqlQueryResult::default())
            } else if sql.starts_with("ROLLBACK TO SAVEPOINT")
                || sql.starts_with("RELEASE SAVEPOINT")
            {
                // Mimic real SQLite auto-aborting the enclosing savepoint on SQLITE_FULL.
                Err(PortError::Io("no such savepoint".to_owned()))
            } else {
                Err(PortError::StorageFull(
                    "SQLITE_FULL: database or disk is full".to_owned(),
                ))
            }
        }
    }

    #[test]
    fn recite_best_effort_preserves_storage_full_across_savepoint_auto_abort() {
        let mut storage = AutoAbortOnFullStorage;
        let mut http = ScriptedHttp::new(Vec::new());
        let clock = FixedClock(1_775_044_800_000);
        let mut client =
            SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).expect("client");
        let mut rng = TestRng(7);
        let author = ContainerMutationAuthor {
            organization_id: "org-1".to_owned(),
            signer_user_id: "user-1".to_owned(),
            signer_device_id: "dev-1".to_owned(),
            signer_public_key: vec![0_u8; 32],
            signer_secret_key: Zeroizing::new(vec![0_u8; 32]),
        };
        let caller_keys = CallerUnwrapKeys::default();
        let user_targets = StringMap::new();
        let group_policies = StringMap::new();
        let signer_public_keys = WriterKeyMap::new();
        let ctx = ContainerMutationContext {
            author: &author,
            caller_keys: &caller_keys,
            user_targets: &user_targets,
            user_chain_histories: None,
            group_policies: &group_policies,
            unread_groups: None,
            signer_public_keys: &signer_public_keys,
            signed_access_sink: None,
            now_iso: "2026-04-01T00:00:00.000Z",
        };

        let err = recite_pinned_descendants_best_effort(
            &mut storage,
            &mut client,
            &mut rng,
            "org-1",
            &["ctr-1".to_owned()],
            &ctx,
        )
        .expect_err("StorageFull must propagate instead of being swallowed or masked");
        assert!(err.is_storage_full(), "expected StorageFull, got {err:?}");
    }
}
