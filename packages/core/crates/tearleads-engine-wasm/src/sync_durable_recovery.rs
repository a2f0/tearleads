//! Durable sync-work recovery on `syncInstallCredentials` / reconnect so
//! queued edits, pending attachments, unhydrated metadata/documents, and
//! uncrawled containers resume cleanly across page reloads and restarts.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::container_reconcile::{
    forget_unheld_container_metadata_revalidations, list_container_metadata_revalidations,
};
use tearleads_client::repos::document_discovery::{
    find_document_listing_revalidation, forget_unheld_document_listing_revalidations,
    list_owed_document_listing_revalidations,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, list_document_container_links,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_client::repos::refuted_container_roles::list_parents_seeking_refuted_roles;
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, get_container_sync_watermark, list_owed_document_lane_containers,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::held_placements::asks_when_opened;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_step_lanes::{LiveSyncOp, live_sync_invalidation_effect};

const RECOVERY_SCAN_LIMIT: i64 = 256;

/// Whether the last sync read the document, also if it could not send anything.
pub(crate) fn may_be_read(failure: &DocumentSyncFailure) -> bool {
    matches!(failure, DocumentSyncFailure::None)
        || failure.is_write_access_denied()
        || failure.is_blob_bytes_missing()
}

impl WasmSyncRuntime {
    pub(crate) fn record_failed_live_sync_side_effects<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &mut LiveSyncOp,
        effects: &mut Vec<HostEffect>,
    ) {
        match op {
            LiveSyncOp::Document(doc_op) => {
                self.unsettled_deletion_orgs
                    .extend(doc_op.machine.take_unsettled_deletion_orgs());
                if doc_op.machine.pulled_updates() {
                    effects.push(live_sync_invalidation_effect());
                    let app_kind = doc_op.machine.app_kind().to_owned();
                    if app_kind != CONTAINER_METADATA_APP_KIND {
                        let mut s = HostStoragePort::new(host);
                        self.enqueue_unhydrated_attachments_for_doc(
                            &mut s,
                            &app_kind,
                            &doc_op.local_id,
                            &doc_op.document_id,
                        );
                    }
                } else if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND {
                    effects.push(live_sync_invalidation_effect());
                }
                if doc_op.machine.checked_doubtful_deletion()
                    || doc_op.machine.recorded_content_key_rewind()
                {
                    effects.push(HostEffect::InvalidateSlices {
                        slice_keys: vec!["system-monitor".to_owned()],
                    });
                }
            }
            LiveSyncOp::Attachment(att_op) => {
                self.rearm_attachment_repair_if_needed(att_op);
                if self.record_live_attachment_downloads(host, att_op) {
                    effects.push(live_sync_invalidation_effect());
                }
            }
        }
    }

    /// Scans SQLite for durable incomplete sync work and enqueues the
    /// corresponding lanes on the sync scheduler, preserving persisted
    /// `update_id` values so retries after lost responses remain idempotent.
    pub(crate) fn enqueue_durable_pending_syncs<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        rng: &mut R,
        cold_start: bool,
    ) {
        self.enqueue_durable_outbound_syncs(storage, rng, cold_start);
        self.enqueue_durable_discovery_syncs(storage);
    }

    /// Enqueues durable locally authored outbound writes (queued history updates
    /// and pending attachment uploads) without issuing read-only discovery probes.
    pub(crate) fn enqueue_durable_outbound_syncs<S: StoragePort + ?Sized, R: RngPort + ?Sized>(
        &mut self,
        storage: &mut S,
        _rng: &mut R,
        _cold_start: bool,
    ) {
        let app_kind = self.engine.config().app_kind.clone();
        self.engine
            .enqueue_durable_outbound_syncs(storage, &app_kind, RECOVERY_SCAN_LIMIT);
    }

    /// Enqueues durable inbound discovery & hydration lanes (unhydrated container
    /// metadata, unhydrated documents, documents that a listing still owes a
    /// read, unhydrated attachments, and uncrawled container document lanes).
    pub(crate) fn enqueue_durable_discovery_syncs<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
    ) {
        let app_kind = self.engine.config().app_kind.clone();
        self.enqueue_doubtful_deletions(storage);
        self.enqueue_unhydrated_container_metadata(storage);
        self.enqueue_unhydrated_documents(storage, &app_kind);
        self.enqueue_owed_document_reads(storage, &app_kind);
        self.enqueue_unhydrated_attachments(storage, &app_kind);
        self.enqueue_uncrawled_containers(storage);
        for parent_id in list_parents_seeking_refuted_roles(storage).unwrap_or_default() {
            self.engine.request_container_crawl(Some(parent_id));
        }
    }

    /// Requests a passive document sync (e.g. opening a document in Explorer)
    /// only when the document is not already covered by the acknowledged
    /// realtime session and its container listing(s) (`listingCoverage.ts`).
    pub(crate) fn request_document_sync_if_needed<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        local_id: String,
        document_id: String,
    ) {
        let app_kind = self.engine.config().app_kind.clone();
        if self.is_document_covered_by_listing(storage, &app_kind, &local_id, &document_id) {
            self.enqueue_unhydrated_attachments_for_doc(
                storage,
                &app_kind,
                &local_id,
                &document_id,
            );
            return;
        }
        self.engine.request_document_sync(local_id, document_id);
    }

    fn is_document_covered_by_listing<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) -> bool {
        if !self.engine.realtime().is_acknowledged() {
            return false;
        }
        let Ok(Some(doc)) = get_document(storage, app_kind, local_id) else {
            return false;
        };
        if doc.document_id.as_deref() != Some(document_id)
            || doc.snapshot_end_version.is_empty()
            || doc.pull_continuation.is_some()
            || !(matches!(doc.sync_failure, DocumentSyncFailure::None)
                || doc.sync_failure.is_blob_bytes_missing())
        {
            return false;
        }
        if has_queued_history_updates(storage, app_kind, local_id).unwrap_or(true) {
            return false;
        }
        if find_document_listing_revalidation(storage, local_id, document_id)
            .ok()
            .flatten()
            .is_some()
            || asks_when_opened(storage, document_id).unwrap_or(true)
            || Self::owes_lost_ops_reconcile(storage, app_kind, local_id, document_id)
        {
            return false;
        }
        let Ok(pending_atts) = storage.exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "document_pending_attachments" WHERE local_id = ?1 LIMIT 1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        }) else {
            return false;
        };
        if !pending_atts.rows.is_empty() {
            return false;
        }
        let Ok(links) = list_document_container_links(storage, document_id) else {
            return false;
        };
        if links.is_empty() {
            return false;
        }
        for cid in &links {
            let has_watermark = storage
                .exec(&SqlQuery {
                    sql: r#"SELECT 1 FROM "container_sync_watermarks"
                            WHERE lane_kind = 'container_documents' AND lane_id = ?1
                            LIMIT 1"#
                        .to_owned(),
                    bindings: vec![SqlValue::Text(cid.clone())],
                })
                .is_ok_and(|r| !r.rows.is_empty());
            if !has_watermark
                && get_container_sync_watermark(storage, &ContainerSyncLane::Documents(cid.clone()))
                    .ok()
                    .flatten()
                    .is_none()
            {
                return false;
            }
        }
        true
    }

    /// Enqueues an `AttachmentSync` lane for `(local_id, document_id)` when at
    /// least one recorded attachment slot on that document is not yet hydrated
    /// locally (and not awaiting outbound upload).
    pub(crate) fn enqueue_unhydrated_attachments_for_doc<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) {
        if get_document(storage, app_kind, local_id)
            .ok()
            .flatten()
            .is_some_and(|doc| {
                doc.document_id.as_deref() == Some(document_id)
                    && doc.sync_failure.is_blob_bytes_missing()
            })
        {
            self.engine
                .request_attachment_sync(local_id.to_owned(), document_id.to_owned());
            return;
        }
        let Ok(res) = storage.exec(&SqlQuery {
            sql: r#"SELECT 1
                    FROM "document_recorded_attachment_slots" s
                    INNER JOIN "documents" d
                      ON d.app_kind = s.app_kind AND d.local_id = s.local_id
                    WHERE s.app_kind = ?1
                      AND s.local_id = ?2
                      AND s.document_id = ?3
                      AND d.document_id = ?3
                      AND COALESCE(d.sync_failure_code, '') IN ('', 'write_access_denied')
                      AND NOT EXISTS (
                        SELECT 1 FROM "document_attachment_blob_projection" p
                        WHERE p.local_id = s.local_id
                          AND p.slot_id = s.slot_id
                          AND p.detached_at IS NULL
                          AND p.storage_key <> ''
                      )
                      AND NOT EXISTS (
                        SELECT 1 FROM "document_pending_attachments" a
                        WHERE a.local_id = s.local_id
                          AND a.slot_id = s.slot_id
                      )
                    LIMIT 1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
            ],
        }) else {
            return;
        };
        if !res.rows.is_empty() {
            self.engine
                .request_attachment_sync(local_id.to_owned(), document_id.to_owned());
        }
    }

    /// Enqueues `AttachmentSync` lanes for synced documents whose recorded
    /// attachment slots are missing local hydrated bytes.
    pub(crate) fn enqueue_unhydrated_attachments<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
    ) {
        let Ok(res) = storage.exec(&SqlQuery {
            sql: r#"SELECT local_id, document_id FROM (
                      SELECT DISTINCT s.local_id, s.document_id, 0 AS priority
                      FROM "document_recorded_attachment_slots" s
                      INNER JOIN "documents" d
                        ON d.app_kind = s.app_kind AND d.local_id = s.local_id
                      WHERE s.app_kind = ?1
                        AND s.document_id <> ''
                        AND d.document_id = s.document_id
                        AND COALESCE(d.sync_failure_code, '') IN ('', 'write_access_denied', 'blob_bytes_missing')
                        AND NOT EXISTS (
                          SELECT 1 FROM "document_attachment_blob_projection" p
                          WHERE p.local_id = s.local_id
                            AND p.slot_id = s.slot_id
                            AND p.detached_at IS NULL
                            AND p.storage_key <> ''
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM "document_pending_attachments" a
                          WHERE a.local_id = s.local_id
                            AND a.slot_id = s.slot_id
                        )
                      UNION ALL
                      SELECT d.local_id, d.document_id, 1 AS priority
                      FROM "documents" d
                      WHERE d.app_kind = ?1
                        AND d.document_id IS NOT NULL
                        AND d.document_id <> ''
                        AND d.sync_failure_code = 'blob_bytes_missing'
                    )
                    GROUP BY local_id, document_id
                    ORDER BY MIN(priority) ASC, local_id ASC
                    LIMIT ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Integer(RECOVERY_SCAN_LIMIT),
            ],
        }) else {
            return;
        };
        for row in &res.rows {
            if let (Some(SqlValue::Text(local_id)), Some(SqlValue::Text(doc_id))) =
                (row.columns.get("local_id"), row.columns.get("document_id"))
            {
                self.engine
                    .request_attachment_sync(local_id.clone(), doc_id.clone());
            }
        }
    }

    /// Asks for the names that were never read, and for those of folders whose listed
    /// role or place no signed head settled before the last session ended. Those come
    /// first, and also if an earlier read failed: until then, the account gets no folder
    /// for the role, and a folder in doubt cannot be deleted for good.
    fn enqueue_unhydrated_container_metadata<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        let Ok(meta_res) = storage.exec(&SqlQuery {
            sql: r#"WITH claimed(id) AS (
                      SELECT container_id FROM "container_role_claims"
                      UNION SELECT id FROM "container_listed_places"
                    )
                    SELECT c.id, c.metadata_document_id
                    FROM "containers" c
                    LEFT JOIN "documents" d
                      ON d.app_kind = ?1 AND d.local_id = c.id
                    LEFT JOIN claimed r ON r.id = c.id
                    WHERE c.metadata_document_id IS NOT NULL
                      AND c.metadata_document_id <> ''
                      AND (d.local_id IS NULL OR COALESCE(d.snapshot_end_version, '') = ''
                           OR r.id IS NOT NULL)
                      AND (d.sync_failure_code IS NULL OR d.sync_failure_code = ''
                           OR r.id IS NOT NULL)
                    ORDER BY r.id IS NULL ASC, c.id ASC
                    LIMIT ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                SqlValue::Integer(RECOVERY_SCAN_LIMIT),
            ],
        }) else {
            return;
        };
        for row in &meta_res.rows {
            if let (Some(SqlValue::Text(cid)), Some(SqlValue::Text(meta_id))) = (
                row.columns.get("id"),
                row.columns.get("metadata_document_id"),
            ) {
                self.engine
                    .request_metadata_document_sync(cid.clone(), meta_id.clone());
            }
        }
    }

    fn enqueue_unhydrated_documents<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
    ) {
        let Ok(doc_res) = storage.exec(&SqlQuery {
            sql: r#"SELECT d.local_id, d.document_id
                    FROM "documents" d
                    WHERE d.app_kind = ?1
                      AND d.document_id IS NOT NULL
                      AND d.document_id <> ''
                      AND COALESCE(d.snapshot_end_version, '') = ''
                      AND (d.sync_failure_code IS NULL OR d.sync_failure_code = '')
                    ORDER BY d.local_id ASC
                    LIMIT ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Integer(RECOVERY_SCAN_LIMIT),
            ],
        }) else {
            return;
        };
        for row in &doc_res.rows {
            if let (Some(SqlValue::Text(local_id)), Some(SqlValue::Text(doc_id))) =
                (row.columns.get("local_id"), row.columns.get("document_id"))
            {
                self.engine
                    .request_document_sync(local_id.clone(), doc_id.clone());
            }
        }
    }

    /// Asks again for the notes and folder names that an earlier launch saw
    /// change in a listing but did not get to read. One whose last sync failed
    /// waits for another reason to sync, like an unhydrated one, unless only its
    /// edits were refused.
    fn enqueue_owed_document_reads<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
    ) {
        let _ = forget_unheld_document_listing_revalidations(storage);
        for owed in list_owed_document_listing_revalidations(storage).unwrap_or_default() {
            if let Ok(Some(doc)) = get_document(storage, app_kind, &owed.local_id)
                && may_be_read(&doc.sync_failure)
            {
                self.engine
                    .request_document_sync(owed.local_id, owed.document_id);
            }
        }
        let _ = forget_unheld_container_metadata_revalidations(storage);
        for owed in list_container_metadata_revalidations(storage).unwrap_or_default() {
            if let Ok(Some(doc)) =
                find_document_by_server_id(storage, CONTAINER_METADATA_APP_KIND, &owed.document_id)
                && may_be_read(&doc.sync_failure)
            {
                self.engine
                    .request_metadata_document_sync(doc.local_id, owed.document_id);
            }
        }
        self.enqueue_lost_ops_reconcile_reads(storage, app_kind, RECOVERY_SCAN_LIMIT);
    }

    fn enqueue_uncrawled_containers<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        if let Ok(docs_res) = storage.exec(&SqlQuery {
            sql: r#"SELECT c.id
                    FROM "containers" c
                    WHERE c.server_created_at IS NOT NULL
                      AND c.server_created_at <> ''
                      AND NOT EXISTS (
                        SELECT 1 FROM "container_sync_watermarks" w
                        WHERE w.lane_kind = 'container_documents'
                          AND w.lane_id = c.id
                      )
                    ORDER BY c.id ASC
                    LIMIT ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Integer(RECOVERY_SCAN_LIMIT)],
        }) {
            for row in &docs_res.rows {
                if let Some(SqlValue::Text(cid)) = row.columns.get("id") {
                    self.engine.request_document_lane_crawl(cid.clone());
                }
            }
        }
        if let Ok(owed) = list_owed_document_lane_containers(storage) {
            for cid in owed {
                self.engine.request_document_lane_crawl(cid);
            }
        }
    }
}
