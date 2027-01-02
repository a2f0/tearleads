//! Writes the rows that the local sync-refusal fixtures consist of.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};

use crate::crdt::document_shape::set_document_text;
use crate::crdt::{
    create_document, empty_version_vector, encode_base64, encode_version_vector,
    export_all_updates, export_full_history_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};

use super::SeedError;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_local_id, derive_seed_uuid};

/// Writes the fixtures of one user. Their IDs come from the user's signing key, and all of
/// them get the time of this run.
pub(super) struct FixtureWriter<'a, S: StoragePort + ?Sized> {
    pub(super) storage: &'a mut S,
    pub(super) key: &'a [u8],
    pub(super) ts: &'a str,
}

/// A note that only this device has.
pub(super) struct OfflineNoteSpec<'a> {
    pub(super) key: &'a str,
    pub(super) title: &'a str,
    pub(super) body: &'a str,
    pub(super) container_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) remote_document_id: Option<&'a str>,
    pub(super) keep_queued_update: bool,
    pub(super) sync_failure: DocumentSyncFailure,
}

impl<S: StoragePort + ?Sized> FixtureWriter<'_, S> {
    /// The ID of the part of a fixture that is called `name`.
    pub(super) fn id(&self, name: &str) -> Result<String, SeedError> {
        derive_seed_uuid(self.key, SYNC_REFUSALS_NAMESPACE, name)
    }

    /// Runs `sql` with `texts` as its parameters.
    pub(super) fn exec(&mut self, sql: &str, texts: &[&str]) -> Result<(), SeedError> {
        let bindings = texts.iter().map(|it| SqlValue::Text((*it).to_owned()));
        let _ = self
            .storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: bindings.collect(),
            })
            .map_err(RepoError::from)?;
        Ok(())
    }

    /// An intent with the ID of `name` that was tried in this run and refused.
    pub(super) fn refused_intent(
        &self,
        name: &str,
        (lane, intent_type): (LocalIntentLane, &str),
        subject_id: &str,
        target_container_id: &str,
        failure_code: &str,
        last_error: &str,
    ) -> Result<LocalIntentRecord, SeedError> {
        let id = self.id(name)?;
        Ok(LocalIntentRecord {
            sync_status: LocalIntentSyncStatus::Blocked,
            failure_code: Some(failure_code.to_owned()),
            last_error: Some(last_error.to_owned()),
            last_attempted_at: Some(self.ts.to_owned()),
            ..LocalIntentRecord::new(
                &id,
                lane,
                intent_type,
                subject_id,
                target_container_id,
                self.ts,
            )
        })
    }

    /// Saves the history over whatever the device has.
    pub(super) fn save_checkpoint(
        &mut self,
        app_kind: &str,
        local_id: &str,
        (snapshot, end_version_vector): (&[u8], String),
        revision: String,
    ) -> Result<(), SeedError> {
        let stored = get_history_checkpoint(self.storage, app_kind, local_id)?;
        let saved = save_history_checkpoint_cas(
            self.storage,
            &DocumentHistoryCheckpoint {
                app_kind: app_kind.to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(snapshot),
                end_version_vector,
                revision,
                updated_at: self.ts.to_owned(),
            },
            stored.as_ref().map(|it| it.revision.as_str()),
        )?;
        if !saved {
            return Err(SeedError::Repo(RepoError::Conflict(format!(
                "history checkpoint CAS conflict for {app_kind}/{local_id}"
            ))));
        }
        Ok(())
    }

    /// Writes the note, and returns its local ID.
    pub(super) fn note(&mut self, spec: &OfflineNoteSpec<'_>) -> Result<String, SeedError> {
        let local_id = derive_seed_local_id(
            self.key,
            SYNC_REFUSALS_NAMESPACE,
            &format!("local-doc/{}", spec.key),
        )?;
        let doc = create_document(format!("refusal:{local_id}").as_bytes())?;
        set_document_text(&doc, &format!("{}\n\n{}", spec.title, spec.body))?;
        let snapshot = export_full_history_snapshot(&doc)?;
        let updates = export_all_updates(&doc)?;
        let end_vv = encode_version_vector(&doc);
        let empty_vv = empty_version_vector();

        upsert_document(
            self.storage,
            &DocumentRecord {
                document_id: spec.remote_document_id.map(str::to_owned),
                pending_base_version: if spec.keep_queued_update {
                    Some(empty_vv.clone())
                } else {
                    Some(end_vv.clone())
                },
                snapshot_end_version: end_vv.clone(),
                sync_failure: spec.sync_failure.clone(),
                ..DocumentRecord::new("documents", &local_id, "admin", self.ts)
            },
        )?;
        self.save_checkpoint(
            "documents",
            &local_id,
            (&snapshot, end_vv.clone()),
            format!("refusal-{}", spec.key),
        )?;

        // Reset any prior history updates for idempotency on re-run.
        self.exec(
            r#"DELETE FROM "document_history_updates" WHERE app_kind = 'documents' AND local_id = ?1"#,
            &[&local_id],
        )?;
        if let Some(doc_id) = spec.remote_document_id {
            replace_document_container_links(self.storage, doc_id, &[spec.container_id], self.ts)?;
        }
        let _ = materialize_document_projections(
            self.storage,
            &doc,
            &DocumentMaterializationInput {
                local_id: &local_id,
                document_id: spec.remote_document_id,
                container_id: Some(spec.container_id),
                organization_id: Some(spec.organization_id),
                icon: None,
                updated_at: self.ts,
            },
        )?;

        if spec.keep_queued_update {
            let queued = DocumentHistoryUpdate {
                id: self.id(&format!("queued-row/{}", spec.key))?,
                app_kind: "documents".to_owned(),
                local_id: local_id.clone(),
                update_data: encode_base64(&updates),
                created_at: self.ts.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: self.id(&format!("queued-update/{}", spec.key))?,
                    partial: Some(PartialVersionRange {
                        start_version_vector: empty_vv,
                        end_version_vector: end_vv,
                    }),
                    rekey_count: 0,
                },
            };
            append_history_updates(self.storage, &[queued])?;
        }
        Ok(local_id)
    }

    /// Writes the note, and then takes it out of its folder.
    pub(super) fn orphan_note(&mut self, spec: &OfflineNoteSpec<'_>) -> Result<String, SeedError> {
        let local_id = self.note(spec)?;
        self.exec(
            r#"UPDATE "document_projection" SET container_id = NULL, organization_id = ?1 WHERE local_id = ?2"#,
            &[spec.organization_id, &local_id],
        )?;
        if let Some(doc_id) = spec.remote_document_id {
            self.exec(
                r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
                &[doc_id],
            )?;
        }
        Ok(local_id)
    }
}
