//! Derived remote-table clearing phase for
//! [`crate::sync::transport::remote_reset::clear_remote_sync_state`].

use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::forget_started_uploads;
use tearleads_client::repos::document_runtime::delete_document_loro_state;
use tearleads_client::repos::typed_places::{forget_typed_places, keep_places_of_all_unsent_work};

use crate::editing::{CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND};
use crate::sync::SyncError;
use crate::sync::transport::remote_reset_plans::{build_reset_plans, queue_document_content};
use crate::sync::transport::remote_reset_scope::{
    CONTAINER_ID_LANES, CONTAINER_PARENT_LANE, PARENT_LANE_PREFIX, ROOT_LANE_ID,
    RemoteSyncStateSnapshot, ResetDocumentRow,
};

pub(in crate::sync) fn clear_derived_remote_tables<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    snapshot: &RemoteSyncStateSnapshot,
) -> Result<(), SyncError> {
    for table in [
        "organization_data_usage_snapshots",
        "organization_read_model_container_grants",
        "organization_read_model_group_members",
        "organization_read_model_directory_users",
        "organization_group_names",
        "organization_leave_request_checks",
        "organization_policy_directories",
        "organization_read_model_groups",
        "organization_read_model_requesters",
        "organization_read_model_state",
        "organization_presentation_denials",
        "dormant_container_metadata",
        "dormant_metadata_sweep_requests",
        "folders_left_out",
        "personal_root_proofs",
        "verified_session_roots",
        "verified_access_manifest_bundles",
        "principal_history_entries",
        "principal_history_nodes",
        "principal_history_prefixes",
        "principal_key_envelope_archive",
        "principal_history_stages",
    ] {
        tx.exec(&SqlQuery {
            sql: format!(r#"DELETE FROM "{table}" WHERE "organization_id" = ?1"#),
            bindings: vec![SqlValue::Text(organization_id.to_owned())],
        })?;
    }
    for (table, col) in [
        ("refuted_container_roles", "container_id"),
        ("container_signed_places", "id"),
        ("container_listed_places", "id"),
    ] {
        tx.exec(&SqlQuery {
            sql: format!(
                r#"DELETE FROM "{table}"
                   WHERE "{col}" IN (
                     SELECT "lane_id" FROM "container_sync_watermarks"
                     WHERE "lane_kind" = 'container_organization' AND "watermark_id" = ?1
                   )"#
            ),
            bindings: vec![SqlValue::Text(organization_id.to_owned())],
        })?;
    }
    clear_discovery_and_principal_caches(tx, snapshot)?;
    clear_container_and_placement_rows(tx, snapshot)?;
    clear_document_sync_rows(tx, snapshot)?;
    clear_sync_cursors(tx, &snapshot.container_ids)?;
    Ok(())
}

fn clear_discovery_and_principal_caches<S: StoragePort + ?Sized>(
    tx: &mut S,
    snapshot: &RemoteSyncStateSnapshot,
) -> Result<(), SyncError> {
    tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_discovery_heads""#.to_owned(),
        bindings: Vec::new(),
    })?;
    tx.exec(&SqlQuery {
        sql:
            r#"INSERT INTO "document_discovery_sequence" ("id", "generation", "invalidated_through")
                VALUES ('requests', 1, 1)
                ON CONFLICT("id") DO UPDATE SET
                  "generation" = "document_discovery_sequence"."generation" + 1,
                  "invalidated_through" = "document_discovery_sequence"."generation" + 1"#
                .to_owned(),
        bindings: Vec::new(),
    })?;
    for cid in &snapshot.container_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "pending_document_discoveries" WHERE "container_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(cid.clone())],
        })?;
    }
    for did in &snapshot.old_document_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "pending_document_discoveries" WHERE "document_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(did.clone())],
        })?;
    }
    for key in &snapshot.principal_keys {
        for table in [
            "principal_policy_bundles",
            "principal_policy_bundle_references",
        ] {
            tx.exec(&SqlQuery {
                sql: format!(
                    r#"DELETE FROM "{table}" WHERE "principal_type" = ?1 AND "principal_id" = ?2"#
                ),
                bindings: vec![
                    SqlValue::Text(key.principal_type.clone()),
                    SqlValue::Text(key.principal_id.clone()),
                ],
            })?;
        }
    }
    Ok(())
}

fn clear_container_and_placement_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    snapshot: &RemoteSyncStateSnapshot,
) -> Result<(), SyncError> {
    for cid in &snapshot.container_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_container_projection" WHERE "container_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(cid.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_intents"
                    WHERE "lane" IN ('container.create', 'container.move') AND "subject_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(cid.clone())],
        })?;
        for table in [
            "container_hydration_tombstones",
            "container_restorations",
            "container_role_claims",
            "refuted_container_roles",
        ] {
            tx.exec(&SqlQuery {
                sql: format!(r#"DELETE FROM "{table}" WHERE "container_id" = ?1"#),
                bindings: vec![SqlValue::Text(cid.clone())],
            })?;
        }
        for table in ["container_signed_places", "container_listed_places"] {
            tx.exec(&SqlQuery {
                sql: format!(r#"DELETE FROM "{table}" WHERE "id" = ?1"#),
                bindings: vec![SqlValue::Text(cid.clone())],
            })?;
        }
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "container_verified_attribution"
                    WHERE "object_kind" = 'container' AND "object_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(cid.clone())],
        })?;
        forget_typed_places(tx, CONTAINER_METADATA_APP_KIND, cid)?;
    }
    for did in &snapshot.old_document_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_container_projection" WHERE "document_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(did.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "container_verified_attribution"
                    WHERE "object_kind" = 'document' AND "object_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(did.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "blob_verified_attribution" WHERE "document_id" = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(did.clone())],
        })?;
    }
    for lid in &snapshot.document_local_ids {
        forget_typed_places(tx, DOCUMENTS_APP_KIND, lid)?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_intent_link_targets"
                    WHERE "intent_id" IN (
                      SELECT "id" FROM "local_intents"
                      WHERE "lane" = 'document.placement' AND "local_id" = ?1
                    )"#
            .to_owned(),
            bindings: vec![SqlValue::Text(lid.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "local_intents"
                    WHERE "lane" = 'document.placement' AND "local_id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(lid.clone())],
        })?;
    }
    Ok(())
}

/// The files of the uploads that are not planned again stay, as those of any upload that
/// is given up do: the notes are still here, and their history can restore them.
fn clear_document_sync_rows<S: StoragePort + ?Sized>(
    tx: &mut S,
    snapshot: &RemoteSyncStateSnapshot,
) -> Result<(), SyncError> {
    for lid in &snapshot.document_local_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_pending_attachments" WHERE "local_id" = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(lid.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "blob_verified_attribution" WHERE "local_id" = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(lid.clone())],
        })?;
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "document_listing_revalidations" WHERE "local_id" = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(lid.clone())],
        })?;
    }
    for row in &snapshot.document_rows {
        forget_sent_updates(tx, &row.app_kind, &row.local_id)?;
    }
    Ok(())
}

/// Leaves no update of a document in the queue, and forgets how far its server copy had got.
fn forget_sent_updates<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), SyncError> {
    let document = || {
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ]
    };
    tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "document_history_updates"
                WHERE "app_kind" = ?1 AND "local_id" = ?2 AND "origin" = 'outbox'"#
            .to_owned(),
        bindings: document(),
    })?;
    tx.exec(&SqlQuery {
        sql: r#"UPDATE "document_history_updates"
                SET "update_id" = NULL, "partial_start_version_vector" = NULL,
                    "partial_end_version_vector" = NULL, "rekey_count" = 0,
                    "push_attempted" = 0
                WHERE "app_kind" = ?1 AND "local_id" = ?2 AND "update_id" IS NOT NULL"#
            .to_owned(),
        bindings: document(),
    })?;
    for table in [
        "document_sync_progress",
        "document_verified_attribution",
        "document_void_updates",
        "document_peer_preemptions",
    ] {
        tx.exec(&SqlQuery {
            sql: format!(r#"DELETE FROM "{table}" WHERE "app_kind" = ?1 AND "local_id" = ?2"#),
            bindings: document(),
        })?;
    }
    delete_document_loro_state(tx, app_kind, &[local_id.to_owned()])?;
    Ok(())
}

/// Queues all that a document holds, as a reset does: its whole text as one update, and the
/// attachments that its former server copy already had. An attachment that was half sent
/// starts again. Doing it again changes nothing.
pub(in crate::sync) fn queue_whole_document<S, R>(
    tx: &mut S,
    rng: &mut R,
    app_kind: &str,
    local_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    R: RngPort + ?Sized,
{
    let document = ResetDocumentRow {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id: None,
        recovery_document_id: None,
    };
    let plans = build_reset_plans(tx, &[document])?;
    forget_sent_updates(tx, app_kind, local_id)?;
    forget_started_uploads(tx, local_id)?;
    queue_document_content(tx, rng, &plans, None, None, now_iso)?;
    Ok(keep_places_of_all_unsent_work(tx)?)
}

fn clear_sync_cursors<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_ids: &[String],
) -> Result<(), SyncError> {
    tx.exec(&SqlQuery {
        sql: r#"DELETE FROM "container_sync_watermarks" WHERE "lane_kind" = ?1 AND "lane_id" = ?2"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(CONTAINER_PARENT_LANE.to_owned()),
            SqlValue::Text(ROOT_LANE_ID.to_owned()),
        ],
    })?;
    for cid in container_ids {
        tx.exec(&SqlQuery {
            sql: r#"DELETE FROM "container_sync_watermarks" WHERE "lane_kind" = ?1 AND "lane_id" = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(CONTAINER_PARENT_LANE.to_owned()),
                SqlValue::Text(format!("{PARENT_LANE_PREFIX}{cid}")),
            ],
        })?;
        for lane in CONTAINER_ID_LANES {
            tx.exec(&SqlQuery {
                sql: r#"DELETE FROM "container_sync_watermarks" WHERE "lane_kind" = ?1 AND "lane_id" = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text((*lane).to_owned()),
                    SqlValue::Text(cid.clone()),
                ],
            })?;
        }
    }
    Ok(())
}
