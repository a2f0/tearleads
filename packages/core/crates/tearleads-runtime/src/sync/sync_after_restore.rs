//! What a running sync does once a restore has replaced the rows of the local database.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentRecord, WRITE_ACCESS_DENIED_REFUSAL_CODE,
};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::sync::http_slots::HttpSlotClass;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync::sync_effects::PendingHttpOp;
use crate::sync::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    /// A restore has replaced the rows. What sync knew about the old ones is forgotten, and
    /// the server is asked for everything again: a restore keeps no mark of what was read,
    /// and the pauses of the organizations are as old as the file. What waits in the file to
    /// be sent goes out as soon as those are read. Without a session, the next one does that.
    fn note_restore<H: EngineHostCallbacks>(&mut self, host: &H) {
        self.first_request_since_restore = self.driver.next_request_id();
        self.lost_ops_reconcile_cursor = None;
        self.attempted_root_proof_backfills.get_mut().clear();
        // Retain the in-flight transparency context for an active session_renewal
        // workflow because `finish_http_op` deliberately lets session_renewal
        // survive a database restore instead of cancelling it.
        let renewal_req_ids: Vec<u64> = self
            .session_renewal
            .in_flight_workflow_id()
            .map(|wf_id| {
                self.driver
                    .ops()
                    .filter(|op| {
                        matches!(
                            op.inner(),
                            PendingHttpOp::RemoteWorkflow(wf) if wf.workflow_id() == wf_id
                        )
                    })
                    .map(PendingHttpOp::request_id)
                    .collect()
            })
            .unwrap_or_default();
        self.transparency_in_flight
            .retain(|req_id, _| renewal_req_ids.contains(req_id));
        self.verified_transparency_coords =
            tearleads_engine::transparency::VerifiedTransparencyCoordsCache::default();
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.engine.forget_organization_pauses();
        self.memberships.refresh_pending = true;
        if let Some(org_id) = self.active_organization_id().map(str::to_owned) {
            if self.is_realtime_acknowledged() {
                self.org_read_model_syncs.enqueue_hint(&org_id, None);
            }
            self.checks.org_policy_warm.start_over(&org_id);
        }
        self.engine.request_container_crawl(None);
        if let Some(executor) = self.executor.as_mut() {
            executor.clear_prefetched_doc_caches();
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_pending_syncs(&mut storage, &mut HostRng::new(host), false);
            self.engine.request_local_intents_replay();
        }
    }

    /// Whether writable `doc` durably owes a restore-lost-ops reconcile pass.
    pub(crate) fn owes_lost_ops_reconcile<S: StoragePort + ?Sized>(
        storage: &mut S,
        doc: &DocumentRecord,
        document_id: &str,
    ) -> bool {
        matches!(doc.effective_access_level.as_str(), "write" | "admin")
            && get_document_sync_progress(storage, &doc.app_kind, &doc.local_id)
                .ok()
                .flatten()
                .is_some_and(|p| p.document_id == document_id && p.reconcile_lost_ops)
    }

    /// Re-enqueues writable, readable documents whose durable `reconcile_lost_ops = 1`
    /// flag survived a failed raw pull, restart, or waiting dependency chain.
    ///
    /// Filters access level and sync-failure eligibility directly in SQL and
    /// advances a rotating `(app_kind, local_id)` scan cursor across invocations
    /// so blocked or failed rows cannot starve relayable documents.
    pub(crate) fn enqueue_lost_ops_reconcile_reads<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        limit: i64,
    ) {
        let (after_kind, after_local_id) = self
            .lost_ops_reconcile_cursor
            .clone()
            .unwrap_or_else(|| (String::new(), String::new()));
        let query = SqlQuery {
            sql: r#"SELECT p.app_kind, p.local_id, p.document_id
                    FROM "document_sync_progress" p
                    INNER JOIN "documents" d
                      ON d.app_kind = p.app_kind AND d.local_id = p.local_id
                    WHERE p.reconcile_lost_ops = 1
                      AND d.document_id = p.document_id
                      AND p.app_kind IN (?1, ?2)
                      AND d.effective_access_level IN ('write', 'admin')
                      AND (d.sync_failure_message IS NULL OR d.sync_failure_code IN (?3, ?4))
                      AND (p.app_kind > ?5 OR (p.app_kind = ?5 AND p.local_id > ?6))
                    ORDER BY p.app_kind ASC, p.local_id ASC
                    LIMIT ?7"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                SqlValue::Text(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
                SqlValue::Text(BLOB_BYTES_MISSING_REFUSAL_CODE.to_owned()),
                SqlValue::Text(after_kind),
                SqlValue::Text(after_local_id),
                SqlValue::Integer(limit),
            ],
        };
        let Ok(res) = storage.exec(&query) else {
            return;
        };
        let mut last_key: Option<(String, String)> = None;
        for row in &res.rows {
            let (Some(SqlValue::Text(kind)), Some(SqlValue::Text(lid)), Some(SqlValue::Text(did))) = (
                row.columns.get("app_kind"),
                row.columns.get("local_id"),
                row.columns.get("document_id"),
            ) else {
                continue;
            };
            last_key = Some((kind.clone(), lid.clone()));
            if kind == CONTAINER_METADATA_APP_KIND {
                self.engine
                    .request_metadata_document_sync(lid.clone(), did.clone());
            } else {
                self.engine.request_document_sync(lid.clone(), did.clone());
            }
        }
        let filled_page = i64::try_from(res.rows.len()).unwrap_or(0) >= limit;
        self.lost_ops_reconcile_cursor = if filled_page { last_key } else { None };
    }

    /// Whether `op` was sent before a restore, for rows that are gone. Its answer would say
    /// of the restored ones that they are up to date. A sign-out ends the session whatever
    /// the rows are.
    pub(crate) fn is_outdated_by_restore(&self, op: &PendingHttpOp) -> bool {
        op.inner().request_id() < self.first_request_since_restore
            && !matches!(op.inner(), PendingHttpOp::MintWsTicket { .. })
            && op.slot_use().class != HttpSlotClass::Logout
    }
}

impl WasmEngineState {
    /// Forgets what the engine keeps in memory about the rows that a restore has replaced.
    pub(crate) fn note_restore<H: EngineHostCallbacks>(&mut self, host: &H) {
        self.editing_sessions.clear();
        self.primary_doc_cache.clear();
        self.slice_badge_counts.clear();
        if let Some(sync) = self.sync.as_mut() {
            sync.note_restore(host);
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
    use tearleads_client::repos::verdicts::{
        record_committed_seed_progress, set_document_reconcile_lost_ops,
    };
    use tearleads_engine::sync::coordinator::SyncEngineConfig;

    use crate::host_bridge::HostStoragePort;
    use crate::sync::sync_runtime::WasmSyncRuntime;
    use crate::test_host::NativeCallbackHost;

    fn seed_doc(
        storage: &mut HostStoragePort<'_, NativeCallbackHost>,
        local_id: &str,
        doc_id: &str,
        access: &str,
        failure_code: Option<&str>,
    ) {
        let now = "2026-04-01T00:00:00.000Z";
        let failure_msg = failure_code.map(|_| "terminal");
        let _ = storage
            .exec(&SqlQuery {
                sql: r#"INSERT INTO "documents" (
                     app_kind, local_id, document_id, access_epoch, effective_access_level,
                     snapshot_end_version, sync_failure_code, sync_failure_message,
                     sync_failure_attempted_at, updated_at
                   ) VALUES ('documents', ?1, ?2, 1, ?3, 'v1', ?4, ?5, ?6, ?7)"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(doc_id.to_owned()),
                    SqlValue::Text(access.to_owned()),
                    failure_code.map_or(SqlValue::Null, |c| SqlValue::Text(c.to_owned())),
                    failure_msg.map_or(SqlValue::Null, |m| SqlValue::Text(m.to_owned())),
                    failure_code.map_or(SqlValue::Null, |_| SqlValue::Text(now.to_owned())),
                    SqlValue::Text(now.to_owned()),
                ],
            })
            .unwrap();
        record_committed_seed_progress(storage, "documents", local_id, doc_id, "u1", "v1", "judge")
            .unwrap();
        set_document_reconcile_lost_ops(storage, "documents", local_id, doc_id, true).unwrap();
    }

    #[test]
    fn enqueue_lost_ops_filters_in_sql_and_rotates_cursor() {
        let host = NativeCallbackHost::open_memory().unwrap();
        let mut state = crate::session_state::WasmEngineState::new();
        crate::proto_system::migrate_schema_core(&host, &mut state).unwrap();
        let mut storage = HostStoragePort::new(&host);
        seed_doc(&mut storage, "a-readonly", "doc-ro", "read", None);
        seed_doc(
            &mut storage,
            "b-failed",
            "doc-fail",
            "write",
            Some("peer_refusal"),
        );
        seed_doc(&mut storage, "c-ok-1", "doc-1", "write", None);
        seed_doc(&mut storage, "d-ok-2", "doc-2", "admin", None);

        let mut rt = WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.example.com".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "u1".to_owned(),
            device_id: "d1".to_owned(),
        });
        rt.enqueue_lost_ops_reconcile_reads(&mut storage, "documents", 1);
        assert_eq!(
            rt.lost_ops_reconcile_cursor,
            Some(("documents".to_owned(), "c-ok-1".to_owned()))
        );
        rt.enqueue_lost_ops_reconcile_reads(&mut storage, "documents", 1);
        assert_eq!(
            rt.lost_ops_reconcile_cursor,
            Some(("documents".to_owned(), "d-ok-2".to_owned()))
        );
        rt.enqueue_lost_ops_reconcile_reads(&mut storage, "documents", 1);
        assert_eq!(rt.lost_ops_reconcile_cursor, None);
    }
}
