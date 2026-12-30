//! Step-driven lifecycle, client-construction, refusal, and lane-parking
//! helpers for [`crate::sync::transport::coordinator::SyncEngine`].

use crate::blobs::BlobStorePort;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, SqlQuery, SqlValue, StoragePort, WebSocketFrame,
    WebSocketPort,
};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, find_document_by_server_id, get_document, list_document_container_links,
};
use tearleads_client::sync::reconciliation::OwedDiscoveryResumeState;
use tearleads_core::canonical::StringSet;

use super::coordinator::{SyncEngine, SyncEngineDeps};
use super::coordinator_lanes::{HELD_BIRTHS_FAILURE_KEY, SyncLaneKind, lane_key_of_failure};
use super::coordinator_types::{
    LaneFailure, SyncEngineLifecycle, classify_sync_error, is_http_access_loss, load_interest_nodes,
};
use super::http::{SessionContext, SyncHttpClient};
use super::realtime::RealtimeEffects;
use crate::sync::SyncError;
use crate::sync::documents::document_write::random_uuid_v4;

/// The documents `d` whose edits may be sent. Those that were refused wait until a
/// listing gives their user "write" again. It is unsigned, but this only asks.
const MAY_BE_SENT: &str = "(COALESCE(d.sync_failure_code, '') IN ('', 'blob_bytes_missing')
                       OR (d.sync_failure_code = 'write_access_denied'
                           AND d.effective_access_level IN ('write', 'admin')))";

impl SyncEngine {
    /// Ensures the engine has not been permanently logged out.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if logged out.
    pub fn ensure_active(&self) -> Result<(), SyncError> {
        match self.lifecycle {
            SyncEngineLifecycle::Active => Ok(()),
            SyncEngineLifecycle::LoggedOut => Err(SyncError::protocol(
                "sync engine is logged out; create a new engine for a new session",
            )),
        }
    }

    /// Transitions permanently to [`SyncEngineLifecycle::LoggedOut`] and clears
    /// session credentials, parked lanes, and caches.
    pub fn enter_logged_out(&mut self) {
        self.lifecycle = SyncEngineLifecycle::LoggedOut;
        self.session = None;
        self.pause_gate.clear_parked();
        self.lane_failures.clear();
        self.purge_hint_document_ids.clear();
        self.attachment_repair_document_ids.clear();
        self.restored_document_lane_ids.clear();
        self.held_citations.bundles.clear();
        self.held_citations.kek_levels.clear();
        self.tree_ready = false;
        self.owed_resume = OwedDiscoveryResumeState::AwaitingHydration;
    }

    /// Records that the lane or realtime step `key` is failing with `err`.
    pub fn record_lane_failure(&mut self, key: &str, err: &SyncError) {
        let refusal = classify_sync_error(err)
            .or_else(|| self.lane_failures.get(key).and_then(|prior| prior.refusal));
        self.lane_failures.insert(
            key.to_owned(),
            LaneFailure {
                message: err.to_string(),
                refusal,
                latest_is_http_access_loss: is_http_access_loss(err),
                failed_at_ms: None,
            },
        );
    }

    /// Forgets the failure recorded for `key`, which is no longer failing.
    pub fn clear_lane_failure(&mut self, key: &str) {
        let _ = self.lane_failures.remove(key);
    }

    /// Latest error text of every lane and realtime step that is failing now.
    pub fn lane_errors(&self) -> impl Iterator<Item = (&str, &str)> {
        self.lane_failures
            .iter()
            .map(|(key, failure)| (key.as_str(), failure.message.as_str()))
    }

    /// Error text and time of the last run of the lane `key`, if that run failed.
    #[must_use]
    pub fn failed_run(&self, key: &str) -> Option<(&str, u64)> {
        let failure = self.lane_failures.get(key)?;
        Some((failure.message.as_str(), failure.failed_at_ms?))
    }

    /// Settles a lane whose run ended without an error: it completed, was parked
    /// behind a pause, or had nothing left to do.
    pub fn settle_lane(&mut self, key: &str, token: u64) {
        self.scheduler.settle_success(key, token);
        self.clear_lane_failure(key);
    }

    /// Settles a lane whose run failed with `err`, backing it off for a retry. If the lane was
    /// woken in the meantime, neither `err` nor an earlier failure is true any more.
    pub fn settle_failed_lane(&mut self, key: &str, token: u64, now_ms: u64, err: &SyncError) {
        if !self.scheduler.settle_failure(key, token, now_ms, true) {
            return self.clear_lane_failure(key);
        }
        self.record_lane_failure(key, err);
        if let Some(failure) = self.lane_failures.get_mut(key) {
            failure.failed_at_ms = Some(now_ms);
        }
    }

    /// Marks realtime container interest for resync and records the failure.
    pub fn record_interest_sync_error(&mut self, err: &SyncError) {
        self.realtime_mut().mark_interest_resync_needed();
        self.record_lane_failure("realtime:interest", err);
    }

    /// Parks a paused lane for automatic replay when pauses clear.
    pub fn park_lane(&mut self, key: String, kind: SyncLaneKind) {
        self.pause_gate.park(key, kind);
    }

    /// Re-queues all lanes previously parked behind organization sync pauses.
    pub fn replay_parked_lanes(&mut self) {
        for (_, kind) in self.pause_gate.take_parked() {
            self.scheduler.request_immediate(kind, None);
        }
    }

    /// Lists `(is_metadata, local_or_container_id, document_id)` tuples for
    /// tracked `DocumentSync`, `AttachmentSync`, and optionally
    /// `MetadataDocumentSync` lanes (running, queued, backed off, delayed, or
    /// parked), excluding synthetic empty-`local_id` deletion-check lanes.
    #[must_use]
    pub fn tracked_document_lane_pairs(
        &self,
        include_metadata: bool,
    ) -> Vec<(bool, String, String)> {
        let mut out = Vec::new();
        let mut push = |kind: &SyncLaneKind| match kind {
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            }
            | SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            } if !local_id.is_empty() => {
                let entry = (false, local_id.clone(), document_id.clone());
                if !out.contains(&entry) {
                    out.push(entry);
                }
            }
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            } if include_metadata && !container_id.is_empty() => {
                let entry = (true, container_id.clone(), document_id.clone());
                if !out.contains(&entry) {
                    out.push(entry);
                }
            }
            _ => {}
        };
        for lane in self.scheduler.lanes.values() {
            push(&lane.kind);
        }
        for kind in self.pause_gate.parked_lane_kinds() {
            push(kind);
        }
        out
    }

    /// Removes any queued or parked document/attachment sync lanes matching
    /// `local_id` or `server_doc_id` so a locally deleted document is neither
    /// admitted on the next step nor replayed when an org resumes.
    pub fn drop_document_lanes(&mut self, local_id: &str, server_doc_id: Option<&str>) {
        self.scheduler
            .cancel_document_lanes(local_id, server_doc_id);
        self.forget_cancelled_lane_failures();
        self.pause_gate.retain_parked(|_, kind| match kind {
            SyncLaneKind::DocumentSync {
                local_id: lid,
                document_id: did,
            }
            | SyncLaneKind::AttachmentSync {
                local_id: lid,
                document_id: did,
            } => {
                (local_id.is_empty() || lid != local_id)
                    && server_doc_id.is_none_or(|sid| did != sid)
            }
            SyncLaneKind::ContainerParent { .. }
            | SyncLaneKind::ContainerDocuments { .. }
            | SyncLaneKind::ContainerRestorations
            | SyncLaneKind::HeldPlacements
            | SyncLaneKind::LocalIntents
            | SyncLaneKind::MetadataDocumentSync { .. } => true,
        });
    }

    /// Removes any queued or parked `ContainerParent`/`ContainerDocuments` lanes
    /// targeting any container ID in `deleted_ids`.
    pub fn drop_container_lanes(&mut self, deleted_ids: &StringSet) {
        self.scheduler.cancel_container_lanes(deleted_ids);
        self.restored_document_lane_ids
            .retain(|cid| !deleted_ids.contains(cid));
        self.forget_cancelled_lane_failures();
        self.pause_gate.retain_parked(|_, kind| {
            kind.target_container_id()
                .is_none_or(|id| !deleted_ids.contains(id))
        });
    }

    /// Drops the failures of lanes the scheduler no longer holds: they never run
    /// again, so no success would clear them. The release of held documents is not
    /// a lane of its own and clears its failure itself.
    fn forget_cancelled_lane_failures(&mut self) {
        let lanes = &self.scheduler.lanes;
        self.lane_failures.retain(|key, _| {
            key.starts_with("realtime:")
                || key == HELD_BIRTHS_FAILURE_KEY
                || lanes.contains_key(&lane_key_of_failure(key))
        });
    }

    /// Returns `true` when sync for a document identified by `(local_id, document_id)`
    /// is blocked by organization sync pauses. Unions container links across both keys
    /// so a paused link on either key always blocks, and fails closed if neither key
    /// resolves to any container.
    ///
    /// # Errors
    /// Returns [`SyncError`] on SQLite read failure.
    pub fn is_document_keys_org_blocked<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        local_id: &str,
        document_id: &str,
    ) -> Result<bool, SyncError> {
        if let Some(blocked) = self.pause_gate_fast_path() {
            return Ok(blocked);
        }
        let mut linked = tearleads_core::canonical::StringSet::from_iter(
            list_document_container_links(storage, local_id)?,
        );
        if document_id != local_id {
            linked.extend(list_document_container_links(storage, document_id)?);
        }
        if linked.is_empty() {
            return Ok(true); // Fail closed when neither key resolves to any container.
        }
        for cid in &linked {
            if self.is_container_org_blocked(storage, cid)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Builds a [`SyncHttpClient`] bound to `config().api_origin` and the active
    /// session (if installed).
    ///
    /// # Errors
    /// Returns [`SyncError`] if `api_origin` is invalid or session binding fails.
    pub fn http_client<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
        &self,
        http: &'a mut H,
        clock: &'a K,
    ) -> Result<SyncHttpClient<'a, H, K>, SyncError> {
        let mut client = SyncHttpClient::new(&self.config.api_origin, http, clock)?;
        client.set_transparency_manifest(self.transparency_trust_manifest.clone());
        if let Some(sess) = self.session.clone() {
            client.set_session(sess)?;
        }
        Ok(client)
    }

    /// Replaces the stored session snapshot (e.g. after consuming a single-use
    /// `login_ws_ticket`).
    pub fn replace_session_snapshot(&mut self, session: Option<SessionContext>) {
        self.session = session;
    }

    /// Generates a random UUID v4 revalidation revision for parent-lane crawls.
    ///
    /// # Errors
    /// Returns [`SyncError`] on CSPRNG failure.
    pub fn next_revalidation_revision<R: RngPort + ?Sized>(
        rng: &mut R,
    ) -> Result<String, SyncError> {
        random_uuid_v4(rng)
    }

    /// Handles one incoming realtime WebSocket frame and routes invalidation hints.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out, or on SQLite or WebSocket send failure.
    pub fn on_ws_frame<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        frame: &WebSocketFrame,
    ) -> Result<RealtimeEffects, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        let ready = self.is_tree_ready();
        let storage = &mut *deps.storage;
        let effects = self
            .realtime_mut()
            .on_ws_frame_with_nodes(deps.ws, frame, ready, || load_interest_nodes(storage))?;
        self.apply_realtime_effects(storage, &effects)?;
        Ok(effects)
    }

    pub(in crate::sync) fn apply_realtime_effects<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        effects: &RealtimeEffects,
    ) -> Result<(), SyncError> {
        if effects.crawl_root_lane {
            self.attempted_fenced_root_fallbacks.clear();
            self.request_container_crawl(None);
        }
        if !effects.evict_writer_projection_container_ids.is_empty() {
            // Coarse full-cache eviction is safe and avoids stale transitive citations.
            let citations = self.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }
        for cid in &effects.reconcile_container_ids {
            self.request_container_crawl(Some(cid.clone()));
            self.request_document_lane_crawl(cid.clone());
        }
        let app_kind = self.config().app_kind.clone();
        for doc_id in &effects.sync_document_ids {
            if let Some(doc) = find_document_by_server_id(storage, &app_kind, doc_id)? {
                self.request_document_sync(doc.local_id, doc_id.clone());
            } else if let Some(meta) = find_document_by_server_id(
                storage,
                crate::editing::CONTAINER_METADATA_APP_KIND,
                doc_id,
            )? {
                self.request_metadata_document_sync(meta.local_id, doc_id.clone());
            } else if let Some(cids) = effects.sync_document_containers.get(doc_id) {
                for cid in cids {
                    self.request_document_lane_crawl(cid.clone());
                }
            }
        }
        self.apply_post_sync_realtime_effects(storage, &app_kind, effects)
    }

    /// Updates cached un-clearable fenced fallback generations from a completed root crawl.
    ///
    /// # Errors
    /// Returns [`tearleads_client::repos::RepoError`] on SQLite query failure.
    pub fn record_fenced_root_fallback_results<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        hydrated_ids: &[String],
        fenced_ids: &[String],
    ) -> Result<(), tearleads_client::repos::RepoError> {
        crate::sync::crawl::containers::record_fenced_root_fallback_results(
            storage,
            &mut self.attempted_fenced_root_fallbacks,
            hydrated_ids,
            fenced_ids,
        )
    }

    /// Enqueues durable outbound writes and requested attachment repairs.
    pub fn enqueue_durable_outbound_syncs<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        limit: i64,
    ) {
        let meta_kind = crate::editing::CONTAINER_METADATA_APP_KIND;
        if let Ok(res) = storage.exec(&SqlQuery {
            sql: format!(
                r#"SELECT DISTINCT u.app_kind, u.local_id,
                           COALESCE(NULLIF(d.document_id, ''),
                             CASE WHEN u.app_kind = ?2 THEN NULLIF(c.metadata_document_id, '') ELSE NULL END
                           ) AS resolved_document_id
                    FROM "document_history_updates" u
                    LEFT JOIN "documents" d
                      ON d.app_kind = u.app_kind AND d.local_id = u.local_id
                    LEFT JOIN "containers" c
                      ON u.app_kind = ?2 AND c.id = u.local_id
                    WHERE u.update_id IS NOT NULL
                      AND u.app_kind IN (?1, ?2)
                      AND {MAY_BE_SENT}
                    ORDER BY u.local_id ASC
                    LIMIT ?3"#
            ),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(meta_kind.to_owned()),
                SqlValue::Integer(limit),
            ],
        }) {
            for row in &res.rows {
                let (
                    Some(SqlValue::Text(row_kind)),
                    Some(SqlValue::Text(local_id)),
                    Some(SqlValue::Text(doc_id)),
                ) = (
                    row.columns.get("app_kind"),
                    row.columns.get("local_id"),
                    row.columns.get("resolved_document_id"),
                )
                else {
                    continue;
                };
                if doc_id.is_empty() {
                    continue;
                }
                if row_kind == meta_kind {
                    self.request_metadata_document_sync(local_id.clone(), doc_id.clone());
                } else {
                    self.request_document_sync(local_id.clone(), doc_id.clone());
                }
            }
        }
        self.enqueue_pending_attachments(storage, app_kind, limit);
        self.enqueue_requested_attachment_repairs(storage, app_kind, limit);
    }

    /// Enqueues durable pending attachment uploads for documents whose writes may
    /// currently be sent.
    pub fn enqueue_pending_attachments<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        limit: i64,
    ) {
        if let Ok(att_res) = storage.exec(&SqlQuery {
            sql: format!(
                r#"SELECT DISTINCT a.local_id, d.document_id
                    FROM "document_pending_attachments" a
                    INNER JOIN "documents" d
                      ON d.app_kind = ?1 AND d.local_id = a.local_id
                    WHERE d.document_id IS NOT NULL
                      AND d.document_id <> ''
                      AND {MAY_BE_SENT}
                    ORDER BY a.local_id ASC
                    LIMIT ?2"#
            ),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Integer(limit),
            ],
        }) {
            for row in &att_res.rows {
                if let (Some(SqlValue::Text(local_id)), Some(SqlValue::Text(doc_id))) =
                    (row.columns.get("local_id"), row.columns.get("document_id"))
                {
                    self.request_attachment_sync(local_id.clone(), doc_id.clone());
                }
            }
        }
    }

    /// Requests attachment sync when a document recovered from
    /// `write_access_denied` with pending uploads, or still holds
    /// `blob_bytes_missing` so hydration can reconcile removed/rebound slots.
    ///
    /// # Errors
    /// Returns [`SyncError`] if local SQLite lookups fail.
    pub fn wake_recovered_attachments<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) -> Result<(), SyncError> {
        let Some(rec) = get_document(storage, app_kind, local_id)?
            .filter(|rec| rec.document_id.as_deref() == Some(document_id))
        else {
            return Ok(());
        };
        let needs_wake = rec.sync_failure.is_blob_bytes_missing()
            || (matches!(rec.sync_failure, DocumentSyncFailure::None)
                && !list_pending_attachments(storage, local_id)?.is_empty());
        if needs_wake {
            self.request_attachment_sync(local_id.to_owned(), document_id.to_owned());
        }
        Ok(())
    }
}
