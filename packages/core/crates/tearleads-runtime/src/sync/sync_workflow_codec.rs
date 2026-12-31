//! Document crawl recovery after a container has been repaired.

use crate::sync::sync_runtime::WasmSyncRuntime;

impl WasmSyncRuntime {
    fn clear_container_recoverable_doc_failures<H: crate::EngineHostCallbacks>(
        storage: &mut crate::host_bridge::HostStoragePort<'_, H>,
        app_kind: &str,
        cid: &str,
    ) {
        let _ = tearleads_client::ports::StoragePort::exec(
            storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"UPDATE "documents"
                        SET sync_failure_code = NULL,
                            sync_failure_message = NULL,
                            sync_failure_attempted_at = NULL
                        WHERE app_kind = ?1
                          AND document_id IS NULL
                          AND (sync_failure_code IS NOT NULL OR sync_failure_message IS NOT NULL)
                          AND (
                            sync_failure_code IS NULL
                            OR sync_failure_code NOT IN (?3, ?4, ?5, ?6, ?7)
                          )
                          AND EXISTS (
                            SELECT 1 FROM "document_projection" p
                            WHERE p.local_id = "documents".local_id AND p.container_id = ?2
                          )"#
                .to_owned(),
                bindings: [
                    app_kind,
                    cid,
                    tearleads_client::repos::documents::FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE,
                    tearleads_client::repos::documents::REMOTELY_PURGED_REFUSAL_CODE,
                    tearleads_client::repos::documents::REFUTED_FOLDER_ROLE_REFUSAL_CODE,
                    tearleads_client::sync::attention::SyncRefusalCode::PathTooDeep.as_str(),
                    tearleads_client::sync::attention::SyncRefusalCode::CarriedRekeyLimitReached
                        .as_str(),
                ]
                .into_iter()
                .map(|s| tearleads_client::ports::SqlValue::Text(s.to_owned()))
                .collect(),
            },
        );
    }

    pub(crate) fn request_container_document_crawl_recovery<H: crate::EngineHostCallbacks>(
        &mut self,
        host: &H,
        cid: String,
    ) {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let app_kind = self.engine.config().app_kind.clone();
        Self::clear_container_recoverable_doc_failures(&mut storage, &app_kind, &cid);
        if let Ok(Some(ctr)) =
            tearleads_client::repos::containers::get_container(&mut storage, &cid)
            && let Some(meta_id) = ctr.metadata_document_id.filter(|s| !s.is_empty())
        {
            let needs_meta_sync = match tearleads_client::repos::documents::get_document(
                &mut storage,
                tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                &cid,
            ) {
                Ok(Some(doc)) => {
                    doc.snapshot_end_version.is_empty()
                        || !matches!(
                            doc.sync_failure,
                            tearleads_client::repos::documents::DocumentSyncFailure::None
                        )
                }
                _ => true,
            };
            if needs_meta_sync {
                let lane =
                    tearleads_engine::sync::coordinator::SyncLaneKind::MetadataDocumentSync {
                        container_id: cid.clone(),
                        document_id: meta_id.clone(),
                    };
                self.engine.scheduler_mut().clear_backoff(&lane.key());
                self.engine
                    .request_metadata_document_sync(cid.clone(), meta_id);
            }
        }
        if let Ok(res) = tearleads_client::ports::StoragePort::exec(
            &mut storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"SELECT d.local_id, d.document_id
                        FROM "documents" d
                        JOIN "document_container_projection" l ON l.document_id = d.document_id
                        WHERE d.app_kind = ?1
                          AND l.container_id = ?2
                          AND d.document_id IS NOT NULL
                          AND d.snapshot_end_version = ''"#
                    .to_owned(),
                bindings: vec![
                    tearleads_client::ports::SqlValue::Text(app_kind),
                    tearleads_client::ports::SqlValue::Text(cid.clone()),
                ],
            },
        ) {
            for row in res.rows {
                if let (
                    Some(tearleads_client::ports::SqlValue::Text(lid)),
                    Some(tearleads_client::ports::SqlValue::Text(did)),
                ) = (row.columns.get("local_id"), row.columns.get("document_id"))
                {
                    self.engine
                        .scheduler_mut()
                        .clear_backoff(&format!("doc:{did}"));
                    self.engine.request_document_sync(lid.clone(), did.clone());
                }
            }
        }
        self.clear_adoption_retry_for(&cid);
        self.request_document_lane_crawl(cid);
        self.engine.scheduler_mut().clear_backoff(
            &tearleads_engine::sync::coordinator_lanes::SyncLaneKind::LocalIntents.key(),
        );
        self.request_local_intents_replay();
    }
}
