//! Pull-before-push seed-tag reconciliation for adopted device-first Continuity
//! seeded documents so two devices seeding offline with different clocks/peers
//! never duplicate `LoroText` body content or `LoroList` rows on `409` adoption,
//! while faithfully carrying forward any local `seed-add:` additions or offline
//! user edits made after seeding.

use loro::{LoroDoc, VersionVector};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_attribution::IncomingAttributionUpdate;
use tearleads_client::repos::documents::{DocumentRecord, get_document, get_document_projection};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, get_history_checkpoint,
    list_history_tail_updates, list_queued_history_updates,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringSet;
use zeroize::Zeroizing;

use crate::crdt::document_shape::read_seed_tag;
use crate::crdt::{
    decode_base64, decode_version_vector, encode_encoded_version_vector, encode_version_vector,
    export_full_history_snapshot, export_updates_since, import_snapshot, satisfies_version_vector,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, persist_attachment_projections_in_tx, read_stored_document_icon,
};
use crate::materializer::{DocumentMaterializationInput, materialize_pulled_document_projections};
use crate::seed::deterministic::SeedProvenance;

use crate::sync::SyncError;
use crate::sync::documents::document_attribution::build_verified_incoming_updates_from_credited;
use crate::sync::documents::document_write::random_uuid_v4;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::runner::executor_doc_pull::{
    PeerRecoveryCommit, apply_peer_recovery_in_tx, sample_fresh_peer_salt_for_step,
};
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction,
};
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::doc::step_doc_push::AdoptedSeedCheckState;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

#[path = "step_doc_seed_merge.rs"]
mod seed_merge;

pub(crate) use seed_merge::carry_or_merge_doc_edits;

enum AdoptedSeedMode {
    PureSeed(DocumentHistoryCheckpoint),
    OwnerMerge(Option<DocumentHistoryCheckpoint>),
}

impl AdoptedSeedMode {
    fn checkpoint_revision(&self) -> Option<&str> {
        match self {
            Self::PureSeed(cp) => Some(cp.revision.as_str()),
            Self::OwnerMerge(cp) => cp.as_ref().map(|c| c.revision.as_str()),
        }
    }
}

enum ResolvedAdoptedSeed {
    PureSeed {
        cp: DocumentHistoryCheckpoint,
    },
    OwnerMerge {
        expected_prev_rev: Option<String>,
        plan: seed_merge::owner::OwnerMergeReplayPlan,
    },
}

struct AdoptedSeedState {
    row: DocumentRecord,
    mode: AdoptedSeedMode,
    tail: Vec<DocumentHistoryUpdate>,
}

fn is_pure_seed_revision(revision: &str) -> bool {
    revision.starts_with("seed-")
        && revision != "seed-owner-merge"
        && !revision.ends_with("+owner-seed")
        && revision != "seed-org-profile"
        && !revision.ends_with("+org-name")
}

/// Loads local Continuity seed state when the document has never synced
/// (`last_commit_lsn` and `committed_version` absent), queued outbound updates
/// exist, and the document is either a pure Continuity seed (`seed-init:` with
/// a pure `seed-*` checkpoint) or an unsynced owner self-contact merge
/// (`seed-owner:`). Legacy owner-merge / org-profile revisions without
/// `seed-owner:` are excluded so pre-merge edits are never dropped.
fn load_adopted_seed_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    expected_doc_id: Option<&str>,
) -> Result<Option<AdoptedSeedState>, SyncError> {
    let Some(row) = get_document(storage, app_kind, local_id)? else {
        return Ok(None);
    };
    if let Some(doc_id) = expected_doc_id
        && row.document_id.as_deref() != Some(doc_id)
    {
        return Ok(None);
    }
    if !row.is_never_synced() {
        return Ok(None);
    }
    let queued = list_queued_history_updates(storage, app_kind, local_id)?;
    if queued.is_empty() {
        return Ok(None);
    }
    let cp = get_history_checkpoint(storage, app_kind, local_id)?;
    let mode = if queued
        .iter()
        .any(|u| SeedProvenance::OwnerMerge.matches_update_id(&u.id))
    {
        AdoptedSeedMode::OwnerMerge(cp)
    } else if let Some(cp) = cp
        && is_pure_seed_revision(&cp.revision)
        && queued
            .iter()
            .any(|u| SeedProvenance::Initial.matches_update_id(&u.id))
    {
        AdoptedSeedMode::PureSeed(cp)
    } else {
        return Ok(None);
    };
    let tail = list_history_tail_updates(storage, app_kind, local_id)?;
    Ok(Some(AdoptedSeedState { row, mode, tail }))
}

/// Returns `true` when `signed_ops` already contains this device's own local
/// seed lineage (e.g., an earlier `/sync` push committed on the server before
/// its HTTP response was lost). In that case normal idempotent Loro sync
/// converges with zero duplication, and replaying local edits would duplicate.
fn server_holds_own_seed_lineage(
    signed_ops: &VersionVector,
    signed_vv: &str,
    cp_end_vv: &str,
) -> Result<bool, SyncError> {
    if satisfies_version_vector(Some(signed_vv), cp_end_vv)? {
        return Ok(true);
    }
    let seed_vv = decode_version_vector(Some(cp_end_vv))?;
    Ok(seed_vv
        .iter()
        .any(|(peer, ctr)| *ctr > 0 && signed_ops.get(peer).copied().unwrap_or(0) > 0))
}

fn commit_adopted_seed_replacement_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    expected_local_end_vv: &str,
    doc: &LoroDoc,
    commit: &PeerRecoveryCommit<'_>,
) -> Result<bool, SyncError> {
    let icon = read_stored_document_icon(doc);
    let consumed_set: StringSet = commit.consumed_row_ids.iter().map(String::as_str).collect();
    run_in_savepoint(storage, "replace_adopted_seed_history", |tx| {
        let Some(mut live) =
            load_adopted_seed_state(tx, commit.app_kind, commit.local_id, Some(document_id))
                .map_err(|err| RepoError::InvalidInput(err.to_string()))?
        else {
            return Ok(false);
        };
        if live.mode.checkpoint_revision() != commit.expected_prev_rev
            || live.row.snapshot_end_version != expected_local_end_vv
            || live.tail.len() != consumed_set.len()
            || !live
                .tail
                .iter()
                .all(|u| consumed_set.contains(u.id.as_str()))
        {
            return Ok(false);
        }
        live.row.pending_base_version = Some(commit.end_vv.to_owned());
        live.row.last_commit_lsn = None;
        live.row.pull_continuation = None;
        if !apply_peer_recovery_in_tx(tx, &mut live.row, commit)? {
            return Ok(false);
        }
        let existing_proj = get_document_projection(tx, commit.local_id)?;
        let _ = materialize_pulled_document_projections(
            tx,
            doc,
            &DocumentMaterializationInput {
                local_id: commit.local_id,
                document_id: Some(document_id),
                container_id: existing_proj
                    .as_ref()
                    .and_then(|p| p.container_id.as_deref()),
                organization_id: existing_proj
                    .as_ref()
                    .and_then(|p| p.organization_id.as_deref()),
                icon: icon.as_deref(),
                updated_at: commit.now_iso,
            },
        )?;
        if commit.app_kind == DOCUMENTS_APP_KIND {
            persist_attachment_projections_in_tx(tx, doc, commit.local_id, &[], commit.now_iso)?;
        }
        Ok(true)
    })
    .map_err(SyncError::from)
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
        self.budget.seed_pull_check = AdoptedSeedCheckState::Checked;
        if self.app_kind != DOCUMENTS_APP_KIND
            || queued.is_empty()
            || load_adopted_seed_state(deps.storage, &self.app_kind, &self.local_id, None)?
                .is_none()
        {
            return Ok(false);
        }
        let recon =
            reconstruct_document_from_storage(deps.storage, &self.app_kind, &self.local_id, 1)?;
        let Some(seed_tag) = read_seed_tag(&recon.doc).filter(|s| !s.is_empty()) else {
            return Ok(false);
        };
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

    /// Completes the read-only remote `seedTag` check. Refuses to push
    /// duplicate local seed ops if verification remains incomplete, skips
    /// rewriting if the server already holds this device's own seed lineage,
    /// and otherwise atomically CAS-installs the verified signed history and
    /// verified attribution while merging ONLY missing `seed-add:` additions
    /// and post-seed local edits.
    pub(in crate::sync) fn finish_adopted_seed_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        sub: &mut DrainPullPagesStep,
        expected_seed_tag: &str,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some(verify) = sub.take_verify_scratch() else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        };
        if let Some(reason) = verify.stop_reason {
            let detail = match reason {
                crate::sync::steps::doc::step_doc_verify::VerifyStopReason::TooLarge => {
                    "exceeded update cap before confirming remote seedTag"
                }
                crate::sync::steps::doc::step_doc_verify::VerifyStopReason::Rejected
                | crate::sync::steps::doc::step_doc_verify::VerifyStopReason::Unsettled => {
                    "stalled before confirming remote seedTag"
                }
            };
            return Err(SyncError::Protocol(format!(
                "adopted seed verification for {} {detail}",
                self.document_id
            )));
        }
        let signed_ops = verify.signed.oplog_vv();
        let remote_tag = read_seed_tag(&verify.signed);
        let tags_match = remote_tag.as_deref() == Some(expected_seed_tag);
        let owner_tag_mismatch = !tags_match
            && remote_tag.is_some()
            && seed_merge::owner::is_owner_self_contact(&verify.signed);
        if signed_ops.is_empty() || (!tags_match && !owner_tag_mismatch) {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let Some(state) = load_adopted_seed_state(
            deps.storage,
            &self.app_kind,
            &self.local_id,
            Some(&self.document_id),
        )?
        else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        };
        let signed_vv = encode_encoded_version_vector(&signed_ops);
        let resolved = match state.mode {
            AdoptedSeedMode::PureSeed(cp) => ResolvedAdoptedSeed::PureSeed { cp },
            AdoptedSeedMode::OwnerMerge(cp) => {
                let Some(plan) =
                    seed_merge::owner::build_owner_merge_plan(cp.as_ref(), &state.tail)?
                else {
                    self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
                    return Ok(None);
                };
                ResolvedAdoptedSeed::OwnerMerge {
                    expected_prev_rev: cp.map(|c| c.revision),
                    plan,
                }
            }
        };
        let lineage_vv = match &resolved {
            ResolvedAdoptedSeed::PureSeed { cp } => cp.end_version_vector.as_str(),
            ResolvedAdoptedSeed::OwnerMerge { plan, .. } => plan.lineage_vv.as_str(),
        };
        if server_holds_own_seed_lineage(&signed_ops, &signed_vv, lineage_vv)? {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let org_id = self
            .doc_projection
            .as_ref()
            .and_then(crate::sync::runner::executor::projection_org_id);
        let signers = verify.held.effective_signers_for_org(deps.exec, org_id);
        let verified_claims =
            crate::sync::documents::peer_claim::resolve_verified_peer_claims_for_credited(
                &verify.signed,
                &self.document_id,
                &verify.credited,
                &signers,
            );
        let replacement_attribution = build_verified_incoming_updates_from_credited(
            &verify.credited,
            Some(&verified_claims),
        )?;
        self.apply_adopted_seed_reconcile(
            deps,
            &verify.signed,
            &signed_ops,
            &signed_vv,
            &state.row,
            state.tail,
            &resolved,
            owner_tag_mismatch.then_some(expected_seed_tag),
            &replacement_attribution,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_adopted_seed_reconcile<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        signed: &LoroDoc,
        signed_ops: &VersionVector,
        signed_vv: &str,
        row: &DocumentRecord,
        tail: Vec<DocumentHistoryUpdate>,
        resolved: &ResolvedAdoptedSeed,
        owner_version_tag: Option<&str>,
        replacement_attribution: &[IncomingAttributionUpdate],
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let local_recon =
            reconstruct_document_from_storage(deps.storage, &self.app_kind, &self.local_id, 1)?;
        if owner_version_tag.is_some()
            && !seed_merge::owner::is_owner_self_contact(&local_recon.doc)
        {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
            return Ok(None);
        }
        let old_peer =
            deps.exec
                .peer_id_for_document(deps.storage, &self.app_kind, &self.local_id)?;
        let (new_salt, write_peer) = if !signed_ops.contains_key(&old_peer)
            && !local_recon.doc.oplog_vv().contains_key(&old_peer)
        {
            (None, old_peer)
        } else {
            let (salt, peer) = sample_fresh_peer_salt_for_step(
                deps,
                signed,
                old_peer,
                &self.app_kind,
                &self.local_id,
                Some(&self.document_id),
            )?;
            (Some(salt), peer)
        };
        let working = build_reconciled_working_doc(
            signed,
            write_peer,
            resolved,
            &tail,
            &local_recon.doc,
            owner_version_tag,
        )?;

        let unsent = if working.oplog_vv() == *signed_ops {
            Zeroizing::new(Vec::new())
        } else {
            let claim_salt = new_salt.as_deref().or(row.peer_salt.as_deref());
            crate::sync::documents::peer_claim::ensure_step_peer_claim(
                deps,
                &working,
                write_peer,
                &self.document_id,
                claim_salt,
            )?;
            Zeroizing::new(export_updates_since(&working, Some(signed_vv))?)
        };
        let snapshot = Zeroizing::new(export_full_history_snapshot(&working)?);
        let end_vv = encode_version_vector(&working);
        let consumed_row_ids: Vec<String> = tail.into_iter().map(|u| u.id).collect();
        let (new_rev, outbox_uid) = (random_uuid_v4(deps.rng)?, random_uuid_v4(deps.rng)?);
        let expected_prev_rev = match resolved {
            ResolvedAdoptedSeed::PureSeed { cp } => Some(cp.revision.as_str()),
            ResolvedAdoptedSeed::OwnerMerge {
                expected_prev_rev, ..
            } => expected_prev_rev.as_deref(),
        };
        let replaced = commit_adopted_seed_replacement_cas(
            deps.storage,
            &self.document_id,
            &row.snapshot_end_version,
            &working,
            &PeerRecoveryCommit {
                app_kind: &self.app_kind,
                local_id: &self.local_id,
                expected_prev_rev,
                new_rev: &new_rev,
                snap: &snapshot,
                end_vv: &end_vv,
                recovery_outbox: None,
                outbox_uid: &outbox_uid,
                update_bytes: &unsent,
                committed_version: signed_vv,
                new_salt: new_salt.as_deref(),
                consumed_row_ids: &consumed_row_ids,
                now_iso: deps.env.now_iso,
                replacement_attribution: Some(replacement_attribution),
            },
        )?;
        if !replaced {
            return Err(SyncError::Protocol(format!(
                "concurrent local write during adopted seed reconciliation for {}",
                self.document_id
            )));
        }
        if unsent.is_empty() {
            self.enter_pull_all(PullFinishAction::FinalizeSync)?;
        } else {
            self.phase = DocSyncPhase::StartPass(PassEntry::Fresh);
        }
        Ok(None)
    }
}

fn build_reconciled_working_doc(
    signed: &LoroDoc,
    write_peer: u64,
    resolved: &ResolvedAdoptedSeed,
    tail: &[DocumentHistoryUpdate],
    local_doc: &LoroDoc,
    owner_version_tag: Option<&str>,
) -> Result<LoroDoc, SyncError> {
    let mut working = seed_merge::clone_doc_with_peer(signed, write_peer)?;
    match resolved {
        ResolvedAdoptedSeed::PureSeed { cp } => {
            if let Some(tag) = owner_version_tag {
                let seed_doc = LoroDoc::new();
                if !cp.snapshot.is_empty() {
                    import_snapshot(&seed_doc, &Zeroizing::new(decode_base64(&cp.snapshot)?))?;
                }
                seed_merge::owner::merge_owner_seed_version_onto(&working, &seed_doc, tag)?;
            } else if cp.revision.ends_with("+add") {
                seed_merge::reapply_missing_seed_additions(&working, &cp.end_version_vector, tail)?;
            }
            seed_merge::replay_post_seed_edits(&mut working, cp, tail, local_doc, write_peer)?;
        }
        ResolvedAdoptedSeed::OwnerMerge { plan, .. } => {
            if let Some(tag) = owner_version_tag {
                seed_merge::owner::merge_owner_seed_version_onto(
                    &working,
                    &plan.latest_seed_doc,
                    tag,
                )?;
            }
            seed_merge::owner::replay_owner_merge_plan(&working, plan)?;
        }
    }
    Ok(working)
}
