//! Birth-manifest ownership matching against recorded `POST /documents` targets
//! and post-adoption `document.placement` move enqueueing when an unsynced
//! document was moved locally before create settlement or conflict adoption.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, get_document_projection,
    list_document_create_targets, set_document_sync_failure,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, DocumentLaneRevalidation,
    FULL_RESCAN_REVALIDATION_PREFIX, is_full_rescan_revalidation,
    request_document_lane_revalidations, save_container_sync_watermark,
    settle_document_lane_revalidation, touch_container_sync_watermark_checked_at,
};
use tearleads_core::canonical::compare_canonical_strings;

use crate::auth::derive_stable_document_id;
use crate::editing::document_relink_intent::{
    DocumentPlacementIntentWrite, is_replayable_placement_intent, write_document_placement_intent,
};

use super::containers_wire::SyncWatermarkWire;
use super::executor_doc_adopt::update_local_document_projection_and_links;
use super::executor_doc_promote::PreparedPromoteAttempt;
use super::projections_citations::complete_served_access_manifest_bundle;

/// Ownership classification of a conflicted server document's birth manifest
/// relative to this device's current and previously attempted create targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum BirthManifestMatch {
    /// Foreign create (different signer, organization, or unrequested birth container).
    Foreign,
    /// Signed by this user into the current create target container.
    CurrentTarget { birth_linked_ids: Vec<String> },
    /// Signed by this user into a previously attempted create target recorded
    /// before this device moved the unsynced document locally.
    PriorAttemptedTarget { birth_linked_ids: Vec<String> },
}

fn is_birth_manifest(entry: &serde_json::Value) -> bool {
    let is_create_event = entry
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("eventType"))
        .and_then(serde_json::Value::as_str)
        == Some("document.create");
    let is_epoch_1 = entry
        .get("state")
        .and_then(|s| s.get("epoch"))
        .and_then(serde_json::Value::as_i64)
        .or_else(|| entry.get("epoch").and_then(serde_json::Value::as_i64))
        == Some(1);
    is_create_event || is_epoch_1
}

/// Classifies whether a verified document projection's birth manifest belongs
/// to this device's pending create (either for `container_id` or for one of
/// `prior_targets` recorded before a local move).
#[inline(never)]
pub(super) fn classify_birth_manifest_match(
    doc_proj: &serde_json::Value,
    expected_org_id: &str,
    container_id: &str,
    prior_targets: &[String],
    author_user_id: &str,
) -> BirthManifestMatch {
    let current = doc_proj.get("documentManifest");
    let current_org = current
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(serde_json::Value::as_str);
    if current_org != Some(expected_org_id) {
        return BirthManifestMatch::Foreign;
    }
    let birth = doc_proj
        .get("documentManifestHistory")
        .and_then(serde_json::Value::as_array)
        .and_then(|hist| hist.iter().find(|entry| is_birth_manifest(entry)))
        .or_else(|| current.filter(|m| is_birth_manifest(m)));
    let Some(birth) = birth else {
        return BirthManifestMatch::Foreign;
    };
    let birth_state = birth.get("state");
    let birth_org = birth_state
        .and_then(|s| s.get("organizationId"))
        .and_then(serde_json::Value::as_str);
    let birth_signer = birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("signerUserId"))
        .and_then(serde_json::Value::as_str);
    if birth_org != Some(expected_org_id) || birth_signer.is_some_and(|uid| uid != author_user_id) {
        return BirthManifestMatch::Foreign;
    }
    let Some(linked) = birth_state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(serde_json::Value::as_array)
    else {
        return BirthManifestMatch::Foreign;
    };
    let birth_linked_ids: Vec<String> = linked
        .iter()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_owned)
        .collect();
    if birth_linked_ids.iter().any(|cid| cid == container_id) {
        return BirthManifestMatch::CurrentTarget { birth_linked_ids };
    }
    if birth_linked_ids
        .iter()
        .any(|cid| prior_targets.iter().any(|prior| prior == cid))
    {
        return BirthManifestMatch::PriorAttemptedTarget { birth_linked_ids };
    }
    BirthManifestMatch::Foreign
}

/// Resolves whether the local projection moved away from the committed create's
/// birth container(s) (either before retry or while the create HTTP request was
/// in flight). Returns `None` when the desired folder is already one of the
/// birth containers so moving back to birth never overrides a peer's move.
pub(super) fn resolve_local_move_target<S: StoragePort + ?Sized>(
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

pub(super) struct AdoptedLinksSpec<'a> {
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
pub(super) fn apply_adopted_links_and_optional_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &AdoptedLinksSpec<'_>,
) -> Result<(), RepoError> {
    if let Some(desired) = spec.local_move_target
        && let Some(target_ctr) = get_container(tx, desired)?
        && target_ctr.organization_id == spec.org_id
    {
        let already_linked = spec.server_linked.iter().any(|cid| cid == desired);
        let mut unlink_cids: Vec<String> = Vec::new();
        for cid in spec.birth_linked {
            if cid != desired
                && spec.server_linked.iter().any(|linked| linked == cid)
                && !unlink_cids.iter().any(|u| u == cid)
            {
                unlink_cids.push(cid.clone());
            }
        }
        if !already_linked || !unlink_cids.is_empty() {
            let mut local_links: Vec<&str> = vec![desired];
            for cid in spec.server_linked {
                if cid != desired
                    && !unlink_cids.iter().any(|u| u == cid)
                    && !local_links.contains(&cid.as_str())
                {
                    local_links.push(cid.as_str());
                }
            }
            update_local_document_projection_and_links(
                tx,
                spec.local_id,
                spec.document_id,
                Some(spec.org_id),
                &local_links,
                spec.now_iso,
            )?;
            let existing_intent =
                get_local_intent(tx, LocalIntentLane::DocumentPlacement, spec.document_id)?;
            let old_intent_id = existing_intent
                .as_ref()
                .map_or_else(|| spec.move_intent_id.to_owned(), |prev| prev.id.clone());
            let mut targets: Vec<(IntentLinkOperation, String)> =
                Vec::with_capacity(unlink_cids.len() + 1);
            // Always include `desired` (`Link` when absent, `Keep` when already linked)
            // so replay ensures `desired` is linked before executing any `Unlink`.
            targets.push((
                if already_linked {
                    IntentLinkOperation::Keep
                } else {
                    IntentLinkOperation::Link
                },
                desired.to_owned(),
            ));
            for cid in &unlink_cids {
                targets.push((IntentLinkOperation::Unlink, cid.clone()));
            }
            tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
                compare_canonical_strings(&a.1, &b.1)
            });
            let source_cid = unlink_cids.first().cloned();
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
                    blocked_by_local_target: target_ctr.server_created_at.is_none(),
                    created_at: existing_intent
                        .map_or_else(|| spec.now_iso.to_owned(), |prev| prev.created_at),
                    now_iso: spec.now_iso,
                    targets: &targets,
                },
            )?;
            return Ok(());
        }
    }
    let link_refs: Vec<&str> = spec.server_linked.iter().map(String::as_str).collect();
    update_local_document_projection_and_links(
        tx,
        spec.local_id,
        spec.document_id,
        Some(spec.org_id),
        &link_refs,
        spec.now_iso,
    )
}

pub(super) fn build_primed_doc_projection_from_create(
    container_id: &str,
    prepared: &PreparedPromoteAttempt,
) -> Option<Value> {
    let (ctr_proj, target, plan) = (&prepared.ctr_proj, &prepared.target, &prepared.plan);
    let completed_manifest = complete_served_access_manifest_bundle(&plan.served_bundle).ok()?;
    let ctr_path = ctr_proj.get("path")?.clone();
    let policy_evidence = ctr_proj
        .get("policyEvidence")
        .cloned()
        .unwrap_or_else(|| json!({}));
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
    Some(json!({
        "documentId": plan.document_id, "organizationId": target.org_id,
        "documentManifest": completed_manifest, "documentManifestHistory": [],
        "documentContainerManifestHistory": [], "documentManifestContainerPaths": [ctr_path],
        "authorizingContainerPaths": [auth_entry], "linkedContainerPublicPaths": [],
        "contentKeyBundle": ckb, "policyEvidence": policy_evidence,
        "documentKekTargets": {
            "documentId": plan.document_id, "documentKeyTargetHash": plan.target_hash,
            "linkSetManifestHash": plan.manifest_hash, "linkedContainerKeyEpochIds": [target.ctr_ke_id],
            "linkedContainerManifestHashes": [target.ctr_mh],
            "targets": [{
                "containerId": container_id, "containerManifestHash": target.ctr_mh,
                "containerKeyEpochId": target.ctr_ke_id, "containerKeyEpoch": target.ctr_ke,
            }],
        },
    }))
}

pub(super) fn extract_adopted_manifest_meta(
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

pub(super) fn record_adopt_failure<S: StoragePort + ?Sized>(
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
pub(super) fn has_replayable_placement_intent<S: StoragePort + ?Sized>(
    tx: &mut S,
    document_id: &str,
) -> Result<bool, RepoError> {
    Ok(
        get_local_intent(tx, LocalIntentLane::DocumentPlacement, document_id)?
            .as_ref()
            .is_some_and(is_replayable_placement_intent),
    )
}

pub(super) fn finish_document_lane_page_state<S: StoragePort + ?Sized>(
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
pub(super) fn is_superseded_doc_row<S: StoragePort + ?Sized>(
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
pub(super) fn find_discovery_adoption_candidate<S: StoragePort + ?Sized>(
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
