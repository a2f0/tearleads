//! Post-adoption `document.placement` move queueing, discovery adoption
//! candidate lookup, and primed-projection helpers when an unsynced document
//! was moved locally before create settlement or conflict adoption
//! (pure birth-manifest classification and link-delta planning live in
//! [`crate::sync::documents::adopt_decisions`]).

use crate::auth::derive_stable_document_id;
use crate::editing::document_relink_intent::{
    DocumentPlacementIntentWrite, is_replayable_placement_intent, write_document_placement_intent,
};
use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::list_intent_link_targets;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, get_document_projection,
    list_document_create_targets, set_document_sync_failure,
};
use tearleads_client::repos::intent_ops::{get_local_intent, reset_local_intent_to_pending_cas};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    FULL_RESCAN_REVALIDATION_PREFIX, is_full_rescan_revalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
    settle_document_lane_revalidation, touch_container_sync_watermark_checked_at,
};

use crate::sync::crawl::containers_wire::SyncWatermarkWire;
pub(in crate::sync) use crate::sync::documents::adopt_decisions::{
    BirthManifestMatch, classify_birth_manifest_match,
};
use crate::sync::documents::adopt_decisions::{
    merge_wanted_links_into_adopted_move, plan_adopted_document_link_delta,
};
use crate::sync::proj::projections_citations::complete_served_access_manifest_bundle;
use crate::sync::runner::executor_doc_adopt::update_local_document_projection_and_links;
use crate::sync::runner::executor_doc_promote::PreparedPromoteAttempt;

/// Resolves whether the local projection moved away from the committed create's
/// birth container(s) (either before retry or while the create HTTP request was
/// in flight). Returns `None` when the desired folder is already one of the
/// birth containers so moving back to birth never overrides a peer's move.
pub(in crate::sync) fn resolve_local_move_target<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    request_container_id: &str,
    birth_linked_ids: &[String],
    matched_prior_target: bool,
) -> Result<Option<String>, RepoError> {
    let live_cid = get_document_projection(tx, local_id)?
        .and_then(|proj| proj.container_id)
        .filter(|cid| !cid.is_empty());
    let candidate = if let Some(desired) = live_cid
        && desired != request_container_id
    {
        Some(desired)
    } else if matched_prior_target {
        Some(request_container_id.to_owned())
    } else {
        None
    };
    Ok(candidate.filter(|desired| !birth_linked_ids.iter().any(|b| b == desired)))
}

pub(in crate::sync) struct AdoptedLinksSpec<'a> {
    pub local_id: &'a str,
    pub document_id: &'a str,
    pub org_id: &'a str,
    pub birth_linked: &'a [String],
    pub server_linked: &'a [String],
    pub local_move_target: Option<&'a str>,
    pub move_intent_id: &'a str,
    pub now_iso: &'a str,
}

/// Applies local document links inside a promotion/adoption savepoint. When
/// `local_move_target` names a same-org local folder that differs from the
/// birth links, preserves peer-added links alongside `desired` and queues a
/// non-replace `document.placement` (`replace_linked_containers = false`)
/// intent unlinking only still-linked birth containers and keeping/linking
/// `desired`, so peer links survive and canceling an unlinked target coalesces
/// cleanly.
pub(in crate::sync) fn apply_adopted_links_and_optional_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &AdoptedLinksSpec<'_>,
) -> Result<(), RepoError> {
    if let Some(desired) = spec.local_move_target
        && let Some(target_ctr) = get_container(tx, desired)?
        && target_ctr.organization_id == spec.org_id
        && let Some(delta) =
            plan_adopted_document_link_delta(spec.birth_linked, spec.server_linked, desired)
    {
        let existing_intent =
            get_local_intent(tx, LocalIntentLane::DocumentPlacement, spec.document_id)?;
        let existing_wanted: Vec<String> = match existing_intent
            .as_ref()
            .filter(|prev| is_replayable_placement_intent(prev))
        {
            Some(prev) => list_intent_link_targets(tx, std::slice::from_ref(&prev.id))?
                .remove(&prev.id)
                .unwrap_or_default()
                .into_iter()
                .filter(|t| t.operation.is_wanted())
                .map(|t| t.container_id)
                .collect(),
            None => Vec::new(),
        };
        let (merged_links, targets, source_cid) = merge_wanted_links_into_adopted_move(
            &delta,
            spec.server_linked,
            desired,
            &existing_wanted,
        );
        let local_links: Vec<&str> = merged_links.iter().map(String::as_str).collect();
        update_local_document_projection_and_links(
            tx,
            spec.local_id,
            spec.document_id,
            spec.org_id,
            &local_links,
            spec.now_iso,
        )?;
        let old_intent_id = existing_intent
            .as_ref()
            .map_or_else(|| spec.move_intent_id.to_owned(), |prev| prev.id.clone());
        let mut blocked = target_ctr.server_created_at.is_none();
        if !blocked {
            for (op, cid) in &targets {
                if op.is_wanted()
                    && cid != desired
                    && get_container(tx, cid)?.is_none_or(|c| c.server_created_at.is_none())
                {
                    blocked = true;
                    break;
                }
            }
        }
        write_document_placement_intent(
            tx,
            DocumentPlacementIntentWrite {
                intent_id: spec.move_intent_id,
                old_intent_id: &old_intent_id,
                intent_type: if source_cid.is_some() {
                    "document.move"
                } else {
                    "document.link"
                },
                server_doc_id: spec.document_id,
                local_id: spec.local_id,
                target_container_id: desired,
                source_container_id: source_cid,
                replace_linked_containers: false,
                blocked_by_local_target: blocked,
                created_at: existing_intent
                    .map_or_else(|| spec.now_iso.to_owned(), |prev| prev.created_at),
                now_iso: spec.now_iso,
                targets: &targets,
            },
        )?;
        return Ok(());
    }
    let merged_links = merge_replayable_placement_links_and_unblock(
        tx,
        spec.document_id,
        spec.server_linked,
        spec.now_iso,
    )?;
    let link_refs: Vec<&str> = merged_links.iter().map(String::as_str).collect();
    update_local_document_projection_and_links(
        tx,
        spec.local_id,
        spec.document_id,
        spec.org_id,
        &link_refs,
        spec.now_iso,
    )
}

fn merge_replayable_placement_links_and_unblock<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_id: &str,
    server_linked: &[String],
    now_iso: &str,
) -> Result<Vec<String>, RepoError> {
    let mut merged_links: Vec<String> = server_linked.to_vec();
    let Some(existing_intent) =
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, document_id)?
    else {
        return Ok(merged_links);
    };
    if !is_replayable_placement_intent(&existing_intent) {
        return Ok(merged_links);
    }
    let targets = list_intent_link_targets(tx, std::slice::from_ref(&existing_intent.id))?
        .remove(&existing_intent.id)
        .unwrap_or_default();
    let mut all_wanted_synced = true;
    for target in &targets {
        if !target.operation.is_wanted() {
            continue;
        }
        if !merged_links.iter().any(|cid| cid == &target.container_id) {
            merged_links.push(target.container_id.clone());
        }
        if get_container(tx, &target.container_id)?
            .is_none_or(|ctr| ctr.server_created_at.is_none())
        {
            all_wanted_synced = false;
        }
    }
    if existing_intent.sync_status == LocalIntentSyncStatus::Blocked
        && existing_intent.failure_code.is_none()
        && all_wanted_synced
    {
        let _ = reset_local_intent_to_pending_cas(
            tx,
            LocalIntentLane::DocumentPlacement,
            document_id,
            &existing_intent.id,
            &existing_intent.updated_at,
            now_iso,
        )?;
    }
    Ok(merged_links)
}

pub(in crate::sync) fn build_primed_doc_projection_from_create(
    container_id: &str,
    prepared: &PreparedPromoteAttempt,
) -> Option<Value> {
    let (folder, plan) = (&prepared.folder, &prepared.plan);
    let (ctr_proj, target) = (&folder.projection, &folder.target);
    let completed_manifest = complete_served_access_manifest_bundle(&plan.served_bundle).ok()?;
    let ctr_path = ctr_proj.get("path")?.clone();
    let policy_evidence = ctr_proj
        .get("policyEvidence")
        .cloned()
        .unwrap_or_else(|| crate::json_obj! {});
    let mut ckb = plan.request.get("contentKeyBundle")?.clone();
    if let Some(obj) = ckb.as_object_mut() {
        obj.insert(
            "documentId".to_owned(),
            Value::String(plan.document_id.clone()),
        );
    }
    let mut auth_entry = ctr_proj.clone();
    if let Some(obj) = auth_entry.as_object_mut() {
        obj.remove("policyEvidence");
    }
    Some(crate::json_obj! {
        "documentId": &plan.document_id, "organizationId": &target.org_id,
        "documentManifest": completed_manifest, "documentManifestHistory": crate::json_arr![],
        "documentContainerManifestHistory": crate::json_arr![], "documentManifestContainerPaths": crate::json_arr![ctr_path],
        "authorizingContainerPaths": crate::json_arr![auth_entry], "linkedContainerPublicPaths": crate::json_arr![],
        "contentKeyBundle": ckb, "policyEvidence": policy_evidence,
        "documentKekTargets": crate::json_obj! {
            "documentId": &plan.document_id, "documentKeyTargetHash": &plan.target_hash,
            "linkSetManifestHash": &plan.manifest_hash, "linkedContainerKeyEpochIds": crate::json_arr![&target.ctr_ke_id],
            "linkedContainerManifestHashes": crate::json_arr![&target.ctr_mh],
            "targets": crate::json_arr![crate::json_obj! {
                "containerId": container_id, "containerManifestHash": &target.ctr_mh,
                "containerKeyEpochId": &target.ctr_ke_id, "containerKeyEpoch": target.ctr_ke,
            }],
        },
    })
}

pub(in crate::sync) fn extract_adopted_manifest_meta(
    doc_proj: &serde_json::Value,
    fallback_container_id: &str,
) -> (Vec<String>, i64, Option<String>) {
    let manifest = doc_proj.get("documentManifest");
    let state = manifest.and_then(|m| m.get("state"));
    let current_linked: Vec<String> = state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(serde_json::Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .filter(|ids: &Vec<String>| !ids.is_empty())
        .unwrap_or_else(|| vec![fallback_container_id.to_owned()]);
    let access_epoch = state
        .and_then(|s| s.get("epoch"))
        .and_then(serde_json::Value::as_i64)
        .or_else(|| {
            manifest
                .and_then(|m| m.get("epoch"))
                .and_then(serde_json::Value::as_i64)
        })
        .unwrap_or(1);
    let access_hash = manifest
        .and_then(|m| m.get("manifestHash"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    (current_linked, access_epoch, access_hash)
}

pub(in crate::sync) fn record_adopt_failure<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    code: Option<&str>,
    message: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = set_document_sync_failure(
        storage,
        app_kind,
        local_id,
        &DocumentSyncFailure::Failed {
            code: code.map(str::to_owned),
            message: message.to_owned(),
            attempted_at: now_iso.to_owned(),
        },
        now_iso,
    )?;
    Ok(())
}

/// Returns `true` when `document_id` has an active, replayable
/// `document.placement` intent (`Pending`, or `Blocked` solely on a local
/// parent without a recorded refusal or error).
pub(in crate::sync) fn has_replayable_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    Ok(
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, document_id)?
            .as_ref()
            .is_some_and(is_replayable_placement_intent),
    )
}

/// Returns `true` when `document_id` has a cancelled `document.placement`
/// intent waiting for a fresh signed head read before settling.
pub(in crate::sync) fn has_cancelled_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    Ok(
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, document_id)?
            .as_ref()
            .is_some_and(crate::editing::cancelled_moves::is_cancelled),
    )
}

/// The folder that shows a document once `signed`, the folders of its verified head, are
/// read. It stays in the folder that shows it while it is in there, or while a move made
/// on this device is still to be sent. If a listing has hidden the document in the one
/// that this gives, another is stored.
pub(in crate::sync) fn folder_shown_after_read<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    signed: &[&str],
) -> Result<Option<String>, RepoError> {
    let shown = get_document_projection(storage, local_id)?.and_then(|doc| doc.container_id);
    if let Some(folder) = shown
        && (signed.contains(&folder.as_str())
            || has_replayable_placement_intent(storage, document_id)?
            || has_cancelled_placement_intent(storage, document_id)?)
    {
        return Ok(Some(folder));
    }
    Ok(signed.first().map(|&folder| folder.to_owned()))
}

pub(in crate::sync) fn finish_document_lane_page_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    lane_key: &ContainerSyncLane,
    next_watermark: Option<&SyncWatermarkWire>,
    settle_revision: Option<&str>,
    skipped_for_placement: bool,
    now_iso: &str,
) -> Result<bool, RepoError> {
    if !skipped_for_placement && let Some(wm) = next_watermark {
        let _ = save_container_sync_watermark(
            tx,
            lane_key,
            &ContainerSyncWatermark {
                watermark_updated_at: wm.updated_at.clone(),
                watermark_id: wm.id.clone(),
                updated_at: now_iso.to_owned(),
            },
            Some(now_iso),
        )?;
    } else {
        let _ = touch_container_sync_watermark_checked_at(tx, lane_key, now_iso)?;
    }
    let settled = match settle_revision {
        Some(rev) => settle_document_lane_revalidation(tx, container_id, rev)?,
        None => false,
    };
    if skipped_for_placement {
        let prefix = if is_full_rescan_revalidation(settle_revision) {
            FULL_RESCAN_REVALIDATION_PREFIX
        } else {
            ""
        };
        request_document_lane_revalidations(
            tx,
            &[DocumentLaneRevalidation {
                container_id: container_id.to_owned(),
                revision: format!("{prefix}placement-skip:{now_iso}"),
                requested_at: now_iso.to_owned(),
            }],
        )?;
    }
    Ok(settled)
}

/// Returns `true` when `local_id` is a discovery shell (`local_id == document_id`)
/// whose `documents` row has already been discarded while another `local_id`
/// owns `document_id` (e.g. a local-only create promoted or adopted in place).
pub(in crate::sync) fn is_superseded_doc_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) -> Result<bool, RepoError> {
    if local_id != document_id
        || app_kind == crate::editing::CONTAINER_METADATA_APP_KIND
        || get_document(storage, app_kind, local_id)?.is_some()
    {
        return Ok(false);
    }
    Ok(find_document_by_server_id(storage, app_kind, document_id)?
        .is_some_and(|existing| existing.local_id != local_id))
}

/// Finds a local-only document (`document_id IS NULL`) matching `document_id`
/// that either currently lives in `container_id` or previously attempted
/// `POST /documents` into `container_id`.
pub(in crate::sync) fn find_discovery_adoption_candidate<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    container_id: &str,
    document_id: &str,
) -> Result<Option<String>, RepoError> {
    let candidates = tx.exec(&SqlQuery {
        sql: r#"SELECT d.local_id, d.recovery_document_id,
                       (p.container_id = ?2
                        OR EXISTS (
                          SELECT 1 FROM "document_container_projection" l
                          WHERE l.document_id = d.local_id AND l.container_id = ?2
                        )) AS in_listed_container
                FROM "documents" d
                LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                WHERE d.app_kind = ?1
                  AND d.document_id IS NULL
                  AND (
                    p.container_id = ?2
                    OR EXISTS (
                      SELECT 1 FROM "document_container_projection" l
                      WHERE l.document_id = d.local_id AND l.container_id = ?2
                    )
                    OR d.create_target_container_ids IS NOT NULL
                  )"#
        .to_owned(),
        bindings: vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    })?;
    for row in &candidates.rows {
        let Some(SqlValue::Text(local_id)) = row.columns.get("local_id") else {
            continue;
        };
        let rec_doc_id = match row.columns.get("recovery_document_id") {
            Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.as_str()),
            _ => None,
        };
        let id_matches = rec_doc_id.map_or_else(
            || derive_stable_document_id(local_id) == document_id,
            |rid| rid == document_id,
        );
        if !id_matches {
            continue;
        }
        let in_listed = matches!(
            row.columns.get("in_listed_container"),
            Some(SqlValue::Integer(1))
        );
        if in_listed
            || list_document_create_targets(tx, app_kind, local_id)?
                .iter()
                .any(|target| target == container_id)
        {
            return Ok(Some(local_id.clone()));
        }
    }
    Ok(None)
}
