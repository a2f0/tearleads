//! What a running sync does once a restore has replaced the rows of the local database.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_client::sync::http_slots::HttpSlotClass;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync_durable_recovery::may_be_read;
use crate::sync_effects::PendingHttpOp;
use crate::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    /// A restore has replaced the rows. What sync knew about the old ones is forgotten, and
    /// the server is asked for everything again: a restore keeps no mark of what was read,
    /// and the pauses of the organizations are as old as the file. What waits in the file to
    /// be sent goes out as soon as those are read. Without a session, the next one does that.
    fn note_restore<H: EngineHostCallbacks>(&mut self, host: &H) {
        self.first_request_since_restore = self.driver.next_request_id();
        self.attempted_root_proof_backfills.get_mut().clear();
        *self.engine.held_citations_mut() = HeldProjectionCitations::default();
        self.engine.forget_organization_pauses();
        self.memberships.refresh_pending = true;
        self.engine.request_container_crawl(None);
        if let Some(executor) = self.executor.as_mut() {
            executor.clear_prefetched_doc_caches();
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_pending_syncs(&mut storage, &mut HostRng::new(host), false);
            self.engine.request_local_intents_replay();
        }
    }

    /// Whether `(app_kind, local_id)` durably owes a restore-lost-ops reconcile pass.
    pub(crate) fn owes_lost_ops_reconcile<S: StoragePort + ?Sized>(
        storage: &mut S,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
    ) -> bool {
        get_document_sync_progress(storage, app_kind, local_id)
            .ok()
            .flatten()
            .is_some_and(|p| p.document_id == document_id && p.reconcile_lost_ops)
    }

    /// Re-enqueues documents whose durable `reconcile_lost_ops = 1` flag survived
    /// a failed raw pull, restart, or waiting dependency chain.
    pub(crate) fn enqueue_lost_ops_reconcile_reads<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        limit: i64,
    ) {
        let query = SqlQuery {
            sql: r#"SELECT p.app_kind, p.local_id, p.document_id
                    FROM "document_sync_progress" p
                    INNER JOIN "documents" d
                      ON d.app_kind = p.app_kind AND d.local_id = p.local_id
                    WHERE p.reconcile_lost_ops = 1
                      AND d.document_id = p.document_id
                      AND p.app_kind IN (?1, ?2)
                    ORDER BY p.app_kind ASC, p.local_id ASC
                    LIMIT ?3"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(CONTAINER_METADATA_APP_KIND.to_owned()),
                SqlValue::Integer(limit),
            ],
        };
        let Ok(res) = storage.exec(&query) else {
            return;
        };
        for row in &res.rows {
            let (Some(SqlValue::Text(kind)), Some(SqlValue::Text(lid)), Some(SqlValue::Text(did))) = (
                row.columns.get("app_kind"),
                row.columns.get("local_id"),
                row.columns.get("document_id"),
            ) else {
                continue;
            };
            if let Ok(Some(doc)) = get_document(storage, kind, lid)
                && may_be_read(&doc.sync_failure)
            {
                if kind == CONTAINER_METADATA_APP_KIND {
                    self.engine
                        .request_metadata_document_sync(lid.clone(), did.clone());
                } else {
                    self.engine.request_document_sync(lid.clone(), did.clone());
                }
            }
        }
    }

    /// Whether `op` was sent before a restore, for rows that are gone. Its answer would say
    /// of the restored ones that they are up to date. A sign-out ends the session whatever
    /// the rows are.
    pub(crate) fn is_outdated_by_restore(&self, op: &PendingHttpOp) -> bool {
        op.request_id() < self.first_request_since_restore
            && !matches!(op, PendingHttpOp::MintWsTicket { .. })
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
