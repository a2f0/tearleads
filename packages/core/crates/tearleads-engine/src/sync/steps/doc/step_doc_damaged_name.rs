//! Reads a folder's name again when the stored copy of it does not open.
//!
//! The server still has the whole signed history of the name, so a damaged row must not end
//! every later sync of it. The history is read from its beginning, with the checks of "Verify
//! history", and only a complete read replaces the stored rows. A note is left as it is: it
//! may hold text that only this device has.

use loro::LoroDoc;
use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_attribution::IncomingAttributionUpdate;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::history::{
    HistoryUpdateState, get_history_checkpoint, has_queued_history_updates,
    list_history_tail_updates, list_queued_history_updates,
};
use zeroize::Zeroizing;

use crate::crdt::{
    EngineCrdtError, create_document_with_peer_id, encode_encoded_version_vector,
    encode_version_vector, export_full_history_snapshot, export_updates_since, import_snapshot,
    satisfies_version_vector,
};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::editing::local_projection_queries::write_shown_metadata;

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::{
    is_signed_name_of, parse_signed_name_status, require_signed_name,
};
use crate::sync::documents::document_attribution::build_verified_incoming_updates_from_credited;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::peer_claim::{credited_ranges, read_peer_claims_in};
use crate::sync::documents::tail_settlement::{
    import_history_tail_updates, reconstruct_document_from_storage,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor_doc_pull::{
    PeerRecoveryCommit, commit_peer_recovery_cas, sample_fresh_peer_salt_for_step,
};
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction,
};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_verify::VerifyScratchState;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

/// Whether a stored part of a history does not open. An error of the database does not say so.
fn is_history_damaged<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> bool {
    let opened =
        reconstruct_document_from_storage(storage, app_kind, local_id, 1).and_then(|stored| {
            let queued = list_queued_history_updates(storage, app_kind, local_id)?;
            import_history_tail_updates(&stored.doc, &queued)
        });
    matches!(opened, Err(SyncError::Crdt(_)))
}

/// Puts the verified history `signed` of a document in the place of the stored one.
///
/// Changes that wait to be sent stay as they are if they still fit on the signed history. If
/// one of them does not open, `write_again` writes what the user wants on top of it, and that
/// takes their place. Later edits get a new number, as changes that were lost here may have
/// used up the old one.
///
/// Returns `false`, and changes nothing, if `signed` lacks something that the server had
/// confirmed before, or if the stored history was changed meanwhile.
fn replace_stored_history<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    [app_kind, local_id, document_id]: [&str; 3],
    signed: &LoroDoc,
    replacement_attribution: &[IncomingAttributionUpdate],
    write_again: &dyn Fn(&LoroDoc) -> Result<(), SyncError>,
) -> Result<bool, SyncError> {
    let Some(mut row) = get_document(deps.storage, app_kind, local_id)?
        .filter(|row| row.document_id.as_deref() == Some(document_id))
    else {
        return Ok(false);
    };
    let signed_ops = signed.oplog_vv();
    let signed_vv = encode_encoded_version_vector(&signed_ops);
    let confirmed = row.committed_version.as_deref().unwrap_or_default();
    if signed_ops.is_empty() || !satisfies_version_vector(Some(&signed_vv), confirmed)? {
        return Ok(false);
    }
    let old_peer = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let (new_salt, new_peer) = sample_fresh_peer_salt_for_step(
        deps,
        signed,
        old_peer,
        app_kind,
        local_id,
        Some(document_id),
    )?;
    let revision = get_history_checkpoint(deps.storage, app_kind, local_id)?.map(|c| c.revision);
    let queued = list_queued_history_updates(deps.storage, app_kind, local_id)?;
    let mut replaced = list_history_tail_updates(deps.storage, app_kind, local_id)?;
    replaced.retain(|update| matches!(update.state, HistoryUpdateState::SettledTail { .. }));

    let with_queued = create_document_with_peer_id(new_peer)?;
    let signed_snapshot = Zeroizing::new(export_full_history_snapshot(signed)?);
    import_snapshot(&with_queued, &signed_snapshot)?;
    let mut unsent = Zeroizing::new(Vec::new());
    let next = if import_history_tail_updates(&with_queued, &queued).is_ok() {
        &with_queued
    } else {
        signed
            .set_peer_id(new_peer)
            .map_err(EngineCrdtError::from)?;
        write_again(signed)?;
        if signed.oplog_vv() != signed_ops {
            crate::sync::documents::peer_claim::ensure_step_peer_claim(
                deps,
                signed,
                new_peer,
                document_id,
                Some(&new_salt),
            )?;
            unsent = Zeroizing::new(export_updates_since(signed, Some(&signed_vv))?);
        }
        replaced.extend(queued);
        signed
    };
    let snapshot = Zeroizing::new(export_full_history_snapshot(next)?);
    let replaced_ids: Vec<String> = replaced.into_iter().map(|update| update.id).collect();
    row.pull_continuation = None;
    let (new_rev, outbox_uid) = (random_uuid_v4(deps.rng)?, random_uuid_v4(deps.rng)?);
    commit_peer_recovery_cas(
        deps.storage,
        &mut row,
        &PeerRecoveryCommit {
            app_kind,
            local_id,
            expected_prev_rev: revision.as_deref(),
            new_rev: &new_rev,
            snap: &snapshot,
            end_vv: &encode_version_vector(next),
            recovery_outbox: None,
            outbox_uid: &outbox_uid,
            update_bytes: &unsent,
            committed_version: &signed_vv,
            new_salt: Some(&new_salt),
            consumed_row_ids: &replaced_ids,
            now_iso: deps.env.now_iso,
            replacement_attribution: Some(replacement_attribution),
        },
    )
}

impl DocumentSyncStepMachine {
    /// Advances the machine until the next HTTP boundary or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, verification failure, HTTP error,
    /// crypto failure, or SQLite error.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match self.step_phases(deps, incoming.take()) {
                Err(err) => self.read_damaged_name(deps, err)?,
                progress => return progress,
            }
        }
    }

    /// Starts to read the name again if `err` is that its stored copy does not open, once in a
    /// run. Any other error is returned as it is, and so is this one if the document that is
    /// held is not the name of this folder.
    fn read_damaged_name<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: SyncError,
    ) -> Result<(), SyncError> {
        if !matches!(err, SyncError::Crdt(_))
            || self.app_kind != CONTAINER_METADATA_APP_KIND
            || self.budget.name_reads > 0
            || !self.holds_signed_name()
            || !is_history_damaged(deps.storage, &self.app_kind, &self.local_id)
        {
            return Err(err);
        }
        let projection = self.take_projection()?;
        self.budget.name_reads += 1;
        self.phase = DocSyncPhase::DrainPull {
            sub: Box::new(DrainPullPagesStep::verify_raw(
                self.app_kind.clone(),
                self.local_id.clone(),
                self.document_id.clone(),
                projection,
            )),
            after: PullFinishAction::ReplaceDamagedName(Box::new(err)),
        };
        Ok(())
    }

    /// Fails if `newer`, a copy of the document from the middle of a sync, is not the name of
    /// this folder any more. To be asked before anything is decided from it.
    pub(in crate::sync) fn require_own_name(
        &self,
        newer: VerifiedDocumentHeadRef<'_>,
    ) -> Result<(), SyncError> {
        if self.app_kind != CONTAINER_METADATA_APP_KIND {
            return Ok(());
        }
        let status =
            parse_signed_name_status(newer.as_projection(), &self.local_id, &self.document_id);
        require_signed_name(status)
    }

    /// Whether the document that is held is the one that the folder's signed head names.
    fn holds_signed_name(&self) -> bool {
        self.doc_projection.as_ref().is_some_and(|held| {
            is_signed_name_of(parse_signed_name_status(
                held,
                &self.local_id,
                &self.document_id,
            ))
        })
    }

    /// Builds verified attribution updates from a completed scratch read.
    pub(in crate::sync) fn build_verified_scratch_attribution<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        scratch: &VerifyScratchState,
    ) -> Result<Vec<IncomingAttributionUpdate>, SyncError> {
        let org_id = self.doc_projection.as_ref().and_then(|p| {
            crate::sync::runner::executor::projection_org_id(
                crate::sync::ServedProjectionRef::from_wire(p),
            )
        });
        let signers = scratch.held.effective_signers_for_org(deps.exec, org_id);
        let claims = read_peer_claims_in(
            &mut credited_ranges(&scratch.credited),
            &scratch.signed,
            &self.document_id,
            &signers,
        );
        build_verified_incoming_updates_from_credited(&scratch.credited, Some(&claims.verified))
            .map_err(SyncError::from)
    }

    /// Stores the name that was read again. `damage` is returned if it cannot be used.
    pub(in crate::sync) fn replace_damaged_name<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        sub: &mut DrainPullPagesStep,
        damage: SyncError,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let read = sub.take_verify_scratch().unwrap_or_default();
        let folder = get_container(deps.storage, &self.local_id)?;
        let write_shown = |doc: &LoroDoc| {
            folder.as_ref().map_or(Ok(()), |folder| {
                write_shown_metadata(doc, folder).map_err(SyncError::from)
            })
        };
        let name = [&*self.app_kind, &*self.local_id, &*self.document_id];
        // The document may have been asked for once more while its pages were read.
        if read.is_incomplete() || !self.holds_signed_name() {
            return Err(damage);
        }
        let incoming_attr = self.build_verified_scratch_attribution(deps, &read)?;
        if !replace_stored_history(deps, name, &read.signed, &incoming_attr, &write_shown)? {
            return Err(damage);
        }
        // Another pass would only read once more if the changes still have to wait.
        if has_queued_history_updates(deps.storage, &self.app_kind, &self.local_id)?
            && !self.edits_wait(deps)?
        {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        self.finalize_sync(deps)?;
        Ok(Some(SyncStepProgress::Done(())))
    }
}
