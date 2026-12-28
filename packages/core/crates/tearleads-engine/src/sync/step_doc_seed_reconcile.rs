//! Pull-before-push seed-tag reconciliation for adopted device-first Continuity
//! seeded documents so two devices seeding offline with different clocks/peers
//! never duplicate `LoroText` body content or `LoroList` rows on `409` adoption.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, get_history_checkpoint, list_queued_history_updates,
};
use tearleads_client::repos::run_in_savepoint;

use crate::crdt::document_shape::read_seed_tag;
use crate::editing::DOCUMENTS_APP_KIND;

use super::super::SyncError;
use super::super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use super::super::step_doc_pull::DrainPullPagesStep;
use super::super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::super::tail_settlement::reconstruct_document_from_storage;

pub(super) fn is_seeded_history_update_id(id: &str) -> bool {
    id.starts_with("seed-init:") || id.starts_with("seed-add:")
}

impl DocumentSyncStepMachine {
    /// Before pushing unsent Continuity seed updates on a document that has
    /// never pulled from the server (`last_commit_lsn` and `committed_version`
    /// both `None`, e.g., after `409 document_manifest_already_exists` adoption),
    /// pulls the server history into a read-only scratch doc to check whether
    /// another device already uploaded the matching `seedTag`.
    pub(in crate::sync) fn try_start_adopted_seed_check<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        queued: &[DocumentHistoryUpdate],
    ) -> Result<bool, SyncError> {
        if self.app_kind != DOCUMENTS_APP_KIND
            || queued.is_empty()
            || !queued.iter().all(|u| is_seeded_history_update_id(&u.id))
        {
            return Ok(false);
        }
        let Some(row) = get_document(deps.storage, &self.app_kind, &self.local_id)? else {
            return Ok(false);
        };
        if row.last_commit_lsn.is_some() || row.committed_version.is_some() {
            return Ok(false);
        }
        let Some(cp) = get_history_checkpoint(deps.storage, &self.app_kind, &self.local_id)? else {
            return Ok(false);
        };
        if !cp.revision.starts_with("seed-") {
            return Ok(false);
        }
        let recon =
            reconstruct_document_from_storage(deps.storage, &self.app_kind, &self.local_id, 1)?;
        let Some(seed_tag) = read_seed_tag(&recon.doc).filter(|s| !s.is_empty()) else {
            return Ok(false);
        };
        self.budget.seed_pull_check = super::super::step_doc_push::AdoptedSeedCheckState::Checked;
        let proj = self.current_projection()?.clone();
        let sub = DrainPullPagesStep::verify_raw(
            self.app_kind.clone(),
            self.local_id.clone(),
            self.document_id.clone(),
            proj,
        );
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(sub),
            after: PullFinishAction::ReconcileAdoptedSeed {
                expected_seed_tag: seed_tag,
            },
        };
        Ok(true)
    }

    /// Completes the read-only remote `seedTag` check. When the server already
    /// holds the matching Continuity `seedTag` and no local user edit arrived
    /// while the read was in flight, discards the duplicate local seed history
    /// and hydrates cleanly from the server; otherwise proceeds to push.
    pub(in crate::sync) fn finish_adopted_seed_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        sub: &DrainPullPagesStep,
        expected_seed_tag: &str,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let remote_matches = sub.verify.as_ref().is_some_and(|v| {
            !v.is_incomplete && read_seed_tag(&v.signed).as_deref() == Some(expected_seed_tag)
        });
        if !remote_matches {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let app_kind = self.app_kind.clone();
        let local_id = self.local_id.clone();
        let document_id = self.document_id.clone();
        let now_iso = deps.env.now_iso.to_owned();
        let discarded = run_in_savepoint(deps.storage, "discard_duplicate_adopted_seed", |tx| {
            let Some(mut live) = get_document(tx, &app_kind, &local_id)? else {
                return Ok(false);
            };
            if live.document_id.as_deref() != Some(document_id.as_str()) {
                return Ok(false);
            }
            let live_queued = list_queued_history_updates(tx, &app_kind, &local_id)?;
            if live_queued.is_empty()
                || !live_queued
                    .iter()
                    .all(|u| is_seeded_history_update_id(&u.id))
            {
                return Ok(false);
            }
            let binds = vec![
                SqlValue::Text(app_kind.clone()),
                SqlValue::Text(local_id.clone()),
            ];
            for sql in [
                r#"DELETE FROM "document_history_updates" WHERE app_kind = ?1 AND local_id = ?2"#,
                r#"DELETE FROM "document_history_checkpoints" WHERE app_kind = ?1 AND local_id = ?2"#,
            ] {
                let _ = tx.exec(&SqlQuery {
                    sql: sql.to_owned(),
                    bindings: binds.clone(),
                })?;
            }
            live.snapshot_end_version.clear();
            live.pending_base_version = None;
            live.committed_version = None;
            live.last_commit_lsn = None;
            live.pull_continuation = None;
            live.updated_at.clone_from(&now_iso);
            let _ = upsert_document(tx, &live)?;
            Ok(true)
        })?;
        if discarded {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
        } else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
        }
        Ok(None)
    }
}
