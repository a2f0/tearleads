//! Birth-manifest ownership matching against recorded `POST /documents` targets
//! and post-adoption `document.placement` move enqueueing when an unsynced
//! document was moved locally before create settlement or conflict adoption.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::compare_canonical_strings;

use crate::editing::document_relink_intent::{
    DocumentPlacementIntentWrite, write_document_placement_intent,
};

use super::executor_doc_adopt::update_local_document_projection_and_links;
use super::executor_doc_promote::PreparedPromoteAttempt;
use super::projections_citations::complete_served_access_manifest_bundle;

/// Ownership classification of a conflicted server document's birth manifest
/// relative to this device's current and previously attempted create targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BirthManifestMatch {
    /// Foreign create (different signer, organization, or unrequested birth container).
    Foreign,
    /// Signed by this user into the current create target container.
    CurrentTarget,
    /// Signed by this user into a previously attempted create target recorded
    /// before this device moved the unsynced document locally.
    PriorAttemptedTarget,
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
    if linked.iter().any(|v| v.as_str() == Some(container_id)) {
        return BirthManifestMatch::CurrentTarget;
    }
    if linked.iter().any(|v| {
        v.as_str()
            .is_some_and(|cid| prior_targets.iter().any(|prior| prior == cid))
    }) {
        return BirthManifestMatch::PriorAttemptedTarget;
    }
    BirthManifestMatch::Foreign
}

/// Resolves whether the local projection moved away from the committed create's
/// container (either before retry or while the create HTTP request was in flight).
pub(super) fn resolve_local_move_target<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
    request_container_id: &str,
    matched_prior_target: bool,
) -> Result<Option<String>, RepoError> {
    let live_cid = get_document_projection(tx, local_id)?
        .and_then(|proj| proj.container_id)
        .filter(|cid| !cid.is_empty());
    if let Some(desired) = live_cid
        && desired != request_container_id
    {
        return Ok(Some(desired));
    }
    if matched_prior_target {
        return Ok(Some(request_container_id.to_owned()));
    }
    Ok(None)
}

pub(super) struct AdoptedLinksSpec<'a> {
    pub local_id: &'a str,
    pub document_id: &'a str,
    pub org_id: &'a str,
    pub server_linked: &'a [String],
    pub local_move_target: Option<&'a str>,
    pub move_intent_id: &'a str,
    pub now_iso: &'a str,
}

/// Applies local document links inside a promotion/adoption savepoint. When
/// `local_move_target` names a same-org local folder that differs from the
/// server's current link set, preserves the local placement and queues a
/// `document.placement` (`document.move`, `replace_linked_containers = true`)
/// intent so the user's move converges on the server.
pub(super) fn apply_adopted_links_and_optional_move<S: StoragePort + ?Sized>(
    tx: &mut S,
    spec: &AdoptedLinksSpec<'_>,
) -> Result<(), RepoError> {
    let already_at_desired = spec.local_move_target.is_some_and(|desired| {
        spec.server_linked.len() == 1
            && spec.server_linked.first().map(String::as_str) == Some(desired)
    });
    if let Some(desired) = spec.local_move_target
        && !already_at_desired
        && let Some(target_ctr) = get_container(tx, desired)?
        && target_ctr.organization_id == spec.org_id
    {
        update_local_document_projection_and_links(
            tx,
            spec.local_id,
            spec.document_id,
            Some(spec.org_id),
            &[desired],
            spec.now_iso,
        )?;
        let existing_intent =
            get_local_intent(tx, LocalIntentLane::DocumentPlacement, spec.document_id)?;
        let old_intent_id = existing_intent
            .as_ref()
            .map_or_else(|| spec.move_intent_id.to_owned(), |prev| prev.id.clone());
        let already_linked = spec.server_linked.iter().any(|cid| cid == desired);
        let mut targets: Vec<(IntentLinkOperation, String)> =
            Vec::with_capacity(spec.server_linked.len() + 1);
        targets.push((
            if already_linked {
                IntentLinkOperation::Keep
            } else {
                IntentLinkOperation::Link
            },
            desired.to_owned(),
        ));
        for cid in spec.server_linked {
            if cid != desired && !targets.iter().any(|(_, existing)| existing == cid) {
                targets.push((IntentLinkOperation::Unlink, cid.clone()));
            }
        }
        tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
            compare_canonical_strings(&a.1, &b.1)
        });
        let source_cid = spec
            .server_linked
            .iter()
            .find(|cid| cid.as_str() != desired)
            .cloned();
        write_document_placement_intent(
            tx,
            DocumentPlacementIntentWrite {
                intent_id: spec.move_intent_id,
                old_intent_id: &old_intent_id,
                intent_type: "document.move",
                server_doc_id: spec.document_id,
                local_id: spec.local_id,
                target_container_id: desired,
                source_container_id: source_cid,
                replace_linked_containers: true,
                blocked_by_local_target: target_ctr.server_created_at.is_none(),
                created_at: existing_intent
                    .map_or_else(|| spec.now_iso.to_owned(), |prev| prev.created_at),
                now_iso: spec.now_iso,
                targets: &targets,
            },
        )?;
        return Ok(());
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use serde_json::json;
    use tearleads_client::repos::document_runtime::list_intent_link_targets;
    use tearleads_client::repos::documents::{
        DocumentProjectionRecord, list_document_container_links, upsert_document_projection,
    };
    use tearleads_client::repos::intent_ops::get_local_intent;
    use tearleads_client::repos::intents::LocalIntentSyncStatus;
    use tearleads_client::schema::ensure_full_database_schema;
    use tearleads_sqlite::NativeSqliteConnection;

    use super::*;
    use crate::test_support::seed_container;

    fn sample_doc_proj(
        org: &str,
        signer: &str,
        birth_cid: &str,
        head_cid: &str,
    ) -> serde_json::Value {
        json!({
            "documentManifest": {
                "state": {
                    "epoch": 2,
                    "organizationId": org,
                    "linkedContainerIds": [head_cid]
                }
            },
            "documentManifestHistory": [{
                "event": {
                    "event": {
                        "eventType": "document.create",
                        "signerUserId": signer
                    }
                },
                "state": {
                    "epoch": 1,
                    "organizationId": org,
                    "linkedContainerIds": [birth_cid]
                }
            }]
        })
    }

    #[test]
    fn classify_birth_manifest_distinguishes_current_prior_and_foreign_targets() {
        let proj = sample_doc_proj("org-1", "alice", "drafts", "drafts");
        let cases = [
            (
                "org-1",
                "drafts",
                vec![],
                "alice",
                BirthManifestMatch::CurrentTarget,
            ),
            (
                "org-1",
                "archive",
                vec!["drafts".to_owned(), "archive".to_owned()],
                "alice",
                BirthManifestMatch::PriorAttemptedTarget,
            ),
            (
                "org-1",
                "archive",
                vec![],
                "alice",
                BirthManifestMatch::Foreign,
            ),
            (
                "org-1",
                "archive",
                vec!["other".to_owned()],
                "alice",
                BirthManifestMatch::Foreign,
            ),
            (
                "org-1",
                "archive",
                vec!["drafts".to_owned()],
                "bob",
                BirthManifestMatch::Foreign,
            ),
            (
                "org-2",
                "archive",
                vec!["drafts".to_owned()],
                "alice",
                BirthManifestMatch::Foreign,
            ),
        ];
        for (org, cid, prior, signer, expected) in cases {
            assert_eq!(
                classify_birth_manifest_match(&proj, org, cid, &prior, signer),
                expected
            );
        }
    }

    fn seed_note_projection(
        conn: &mut NativeSqliteConnection,
        local_id: &str,
        cid: &str,
        now: &str,
    ) {
        upsert_document_projection(
            conn,
            &DocumentProjectionRecord {
                local_id: local_id.to_owned(),
                document_id: None,
                container_id: Some(cid.to_owned()),
                organization_id: Some("org-1".to_owned()),
                document_kind: "note".to_owned(),
                icon: None,
                title: "Moved".to_owned(),
                updated_at: now.to_owned(),
            },
            "body",
            None,
        )
        .unwrap();
    }

    #[test]
    fn apply_adopted_links_queues_document_move_when_local_target_differs() {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut conn, 1_000).unwrap();
        let now = "2026-06-01T00:00:00.000Z";
        seed_container(&mut conn, "drafts", "org-1", Some("root"), false);
        seed_container(&mut conn, "archive", "org-1", Some("root"), false);
        seed_note_projection(&mut conn, "local-1", "archive", now);

        apply_adopted_links_and_optional_move(
            &mut conn,
            &AdoptedLinksSpec {
                local_id: "local-1",
                document_id: "doc-1",
                org_id: "org-1",
                server_linked: &["drafts".to_owned()],
                local_move_target: Some("archive"),
                move_intent_id: "intent-1",
                now_iso: now,
            },
        )
        .unwrap();

        assert_eq!(
            list_document_container_links(&mut conn, "doc-1").unwrap(),
            vec!["archive".to_owned()]
        );
        let proj = get_document_projection(&mut conn, "local-1")
            .unwrap()
            .unwrap();
        assert_eq!(proj.document_id.as_deref(), Some("doc-1"));
        assert_eq!(proj.container_id.as_deref(), Some("archive"));

        let intent = get_local_intent(&mut conn, LocalIntentLane::DocumentPlacement, "doc-1")
            .unwrap()
            .unwrap();
        assert_eq!(intent.intent_type, "document.move");
        assert_eq!(intent.target_container_id, "archive");
        assert_eq!(intent.source_container_id.as_deref(), Some("drafts"));
        assert!(intent.replace_linked_containers);
        assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);

        let targets =
            list_intent_link_targets(&mut conn, std::slice::from_ref(&intent.id)).unwrap();
        let pairs: Vec<(IntentLinkOperation, String)> = targets
            .get(&intent.id)
            .unwrap()
            .iter()
            .map(|t| (t.operation, t.container_id.clone()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                (IntentLinkOperation::Link, "archive".to_owned()),
                (IntentLinkOperation::Unlink, "drafts".to_owned()),
            ]
        );
    }

    #[test]
    fn resolve_local_move_target_detects_inflight_and_prior_moves() {
        let mut conn = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut conn, 1_000).unwrap();
        seed_note_projection(&mut conn, "local-1", "archive", "2026-06-01T00:00:00.000Z");
        assert_eq!(
            resolve_local_move_target(&mut conn, "local-1", "drafts", false).unwrap(),
            Some("archive".to_owned())
        );
        assert_eq!(
            resolve_local_move_target(&mut conn, "local-1", "archive", true).unwrap(),
            Some("archive".to_owned())
        );
        assert_eq!(
            resolve_local_move_target(&mut conn, "local-1", "archive", false).unwrap(),
            None
        );
    }
}
