//! What a purge proof claims: the document's head, its folder path, who deleted it,
//! and the signed history that leads there from what this device has verified.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::deletions::purge::{
    CommittedDocumentPurge, DirtyPurgeFlush, DocumentPurgeLocalMode, fetch_document_purge_proof,
    verify_and_commit_parsed_purge_proof,
};
use crate::sync::deletions::purge_parse::{
    VerifiedCurrentFolder, VerifiedPurgePath, parse_proof_authorizing_path,
    parse_purge_claim_signer, raw_proof_authorizing_path,
};
use crate::sync::deletions::purge_path::{PathStanding, compare_path};
use crate::sync::deletions::purge_standing::{
    PurgeGrounds, PurgeStanding, compare_with_verified, contradiction, refused_as_contradiction,
};
use crate::sync::deletions::purge_types::{
    DocumentPurgeCommitContext, FetchPurgeClaimContext, PurgeClaimCommitContext,
    VerifiedContainerPath,
};
use crate::sync::deletions::purge_wire::{
    ParsedPurgeProof, PurgeHistoryEvidence, PurgeStandingInput,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::mutations::projection_verify::parse::doc_parse::{
    ExtraFolderHistoryWire, PurgeHistoryWire,
};
use crate::sync::mutations::projection_verify_doc_changes::verify_purge_history;
use crate::sync::runner::executor_authz::build_optional_policies;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::trust::device_chain_warmup::{
    ProjectionSignerWarmup, warm_pinned_users_device_signers_for_org,
};
use crate::sync::{SyncError, WriterKeyMap};

/// A purge proof and what has to be shown about it.
pub(in crate::sync) struct PurgeClaim {
    pub(in crate::sync) proof: Value,
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) signer_user_id: String,
    signer_device_id: String,
    signer_fp: String,
    pub(in crate::sync) head: PurgeStanding,
    pub(in crate::sync) path: PathStanding,
    /// Projection-shaped history evidence that has to be verified.
    pub(in crate::sync) evidence: PurgeHistoryEvidence,
    /// Verified folder state as read now, if this device had verified a later state.
    pub(in crate::sync) current_path: Option<VerifiedCurrentFolder>,
}

impl PurgeClaim {
    /// Reads `proof` and compares it with what this device has verified.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] if they contradict each other,
    /// [`SyncError::MissingPurgeProof`] if nothing connects them, or another
    /// [`SyncError`] if the proof is malformed or storage fails.
    pub(in crate::sync) fn read<S: StoragePort + ?Sized>(
        storage: &mut S,
        proof: Value,
        document_id: DocumentId<'_>,
    ) -> Result<Self, SyncError> {
        let standing_input =
            PurgeStandingInput::from_wire(&proof, raw_proof_authorizing_path(&proof))?;
        let (doc_org_id, head, _) = compare_with_verified(storage, &standing_input, document_id)?;
        let served_heads = parse_proof_authorizing_path(&proof)?;
        let path = compare_path(storage, &served_heads, OrganizationId::new(&doc_org_id))?;
        let signer = parse_purge_claim_signer(&proof)?;
        if signer.organization_id != doc_org_id {
            return Err(contradiction(
                KeyingVerificationCode::ObjectMismatch,
                "purge event organization disagrees with document",
            ));
        }
        let evidence = PurgeHistoryEvidence::from_wire(&proof, &head, &path);
        Ok(Self {
            organization_id: signer.organization_id,
            signer_user_id: signer.signer_user_id,
            signer_device_id: signer.signer_device_id,
            signer_fp: signer.signer_fp,
            evidence,
            current_path: None,
            proof,
            head,
            path,
        })
    }

    /// Whether the proof names any state (new or older) that must be verified.
    pub(in crate::sync) fn needs_history(&self) -> bool {
        self.head != PurgeStanding::VerifiedHead || self.path.has_news() || self.path.has_older()
    }

    /// Everybody who signed the purge or the history that has to be verified, and
    /// whose key is not in `signers`.
    pub(in crate::sync) fn missing_signers(&self, signers: &WriterKeyMap) -> Vec<String> {
        let mut people = if self.needs_history() {
            self.evidence.missing_signer_users(signers)
        } else {
            Vec::new()
        };
        if self.signer_key(signers).is_none() && !people.contains(&self.signer_user_id) {
            people.push(self.signer_user_id.clone());
        }
        people
    }

    pub(in crate::sync) fn signer_key<'k>(&self, signers: &'k WriterKeyMap) -> Option<&'k [u8]> {
        find_purge_signer_pk(
            signers,
            &self.signer_user_id,
            &self.signer_device_id,
            &self.signer_fp,
        )
    }

    /// Folder states that this device has verified itself along the path.
    pub(in crate::sync) fn verified_path(&self) -> VerifiedPurgePath {
        let current = self
            .current_path
            .as_ref()
            .map_or(&[][..], |folder| folder.heads.as_slice());
        VerifiedPurgePath::from_heads([&self.path.verified, current].concat())
    }

    /// Verifies what is new here, and commits the purge. The people who signed it and
    /// the groups they were in have to be loaded.
    ///
    /// # Errors
    /// Returns [`SyncError::MissingPurgeProof`] if the proof does not follow from what
    /// this device has verified, or another [`SyncError`] if it does not hold or
    /// storage fails.
    pub(in crate::sync) fn commit<S: StoragePort + ?Sized>(
        self,
        storage: &mut S,
        ctx: &PurgeClaimCommitContext<'_>,
        flush_dirty_session: Option<&mut DirtyPurgeFlush<'_, S>>,
    ) -> Result<CommittedDocumentPurge, SyncError> {
        let signer_pk = self
            .signer_key(ctx.signers)
            .ok_or(SyncError::MissingPurgeProof)?;
        let is_new = self.head != PurgeStanding::VerifiedHead || self.path.has_news();
        if self.needs_history() {
            let since = match &self.head {
                PurgeStanding::ChangedSince(head) => head.as_deref(),
                PurgeStanding::VerifiedHead => None,
            };
            let extra_history = self
                .current_path
                .as_ref()
                .map_or_else(Vec::new, VerifiedCurrentFolder::history_bundle_refs);
            verify_purge_history(
                PurgeHistoryWire::from_wire(self.evidence.as_value()),
                since,
                ExtraFolderHistoryWire::from_refs(&extra_history),
                ctx.signers,
                ctx.groups,
            )?;
        }
        if let Some(current) = &self.current_path {
            self.path.check_older_ancestry(current)?;
            if !self
                .path
                .still_allows(current, &self.signer_user_id, ctx.groups)?
            {
                return Err(SyncError::MissingPurgeProof);
            }
        }
        let named = VerifiedContainerPath::from_canonical_heads(&self.path.named)?;
        let parsed_proof = ParsedPurgeProof::parse_for_commit(
            &self.proof,
            ctx.document_id,
            OrganizationId::new(&self.organization_id),
        )?;
        let policies = build_optional_policies(ctx.groups);
        let grounds = PurgeGrounds {
            head: is_new.then_some(self.head),
            history: is_new.then_some(self.evidence),
            current_path: self.current_path,
        };
        let commit_ctx = DocumentPurgeCommitContext {
            document_id: ctx.document_id,
            organization_id: OrganizationId::new(&self.organization_id),
            signer_public_key: signer_pk,
            authorizing_path: &named,
            principal_policies: policies.as_ref(),
            recreation_secret: None,
            app_kind: ctx.app_kind,
            now_iso: ctx.now_iso,
        };
        verify_and_commit_parsed_purge_proof(
            storage,
            &parsed_proof,
            &commit_ctx,
            ctx.local_mode,
            &grounds,
            flush_dirty_session,
        )
    }
}

fn read_and_prepare_claim<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    ctx: &FetchPurgeClaimContext<'_>,
) -> Result<PurgeClaim, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let doc_id = ctx.document_id.as_str();
    let proof = fetch_document_purge_proof(storage, client, doc_id, ctx.verified_head)?;
    let mut claim =
        PurgeClaim::read(storage, proof, ctx.document_id).map_err(refused_as_contradiction)?;
    if claim.organization_id != ctx.organization_id.as_str() {
        return Err(contradiction(
            KeyingVerificationCode::ObjectMismatch,
            "document purge proof belongs to another organization",
        ));
    }
    if let Some(later) = claim.path.later_folder() {
        claim.current_path = Some(VerifiedCurrentFolder::from_verified_projection(
            ctx.folder,
            Some(later),
        )?);
    }
    Ok(claim)
}

fn commit_prepared_claim<S: StoragePort + ?Sized>(
    storage: &mut S,
    claim: PurgeClaim,
    ctx: &FetchPurgeClaimContext<'_>,
    signers: &WriterKeyMap,
) -> Result<CommittedDocumentPurge, SyncError> {
    let commit_ctx = PurgeClaimCommitContext {
        signers,
        groups: ctx.groups,
        document_id: ctx.document_id,
        app_kind: ctx.app_kind,
        now_iso: ctx.now_iso,
        local_mode: DocumentPurgeLocalMode::MarkRemotelyPurgedDeleteProjections,
    };
    claim
        .commit(storage, &commit_ctx, None)
        .map_err(refused_as_contradiction)
}

/// Fetches the proof that a document was deleted, and commits it if it follows from
/// what this device has verified. For a caller who has loaded the people and the
/// groups, and read the document's folder just now: `ctx.folder` is its projection.
///
/// # Errors
/// As [`PurgeClaim::commit`], or [`SyncError`] if the request fails.
pub(crate) fn fetch_and_commit_claim<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    ctx: &FetchPurgeClaimContext<'_>,
) -> Result<CommittedDocumentPurge, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let claim = read_and_prepare_claim(storage, client, ctx)?;
    commit_prepared_claim(storage, claim, ctx, ctx.signers)
}

/// Like [`fetch_and_commit_claim`], lazily warming missing pinned-user device
/// signers named by the purge proof or its history into `warmed_slot` before
/// committing (failing closed for unpinned or forged signers).
///
/// # Errors
/// As [`fetch_and_commit_claim`], or device-chain sync errors for pinned users.
pub(crate) fn fetch_and_commit_claim_warming<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    ctx: &FetchPurgeClaimContext<'_>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<CommittedDocumentPurge, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let claim = read_and_prepare_claim(storage, client, ctx)?;
    let current = warmed_slot.as_ref().unwrap_or(ctx.signers);
    let missing = claim.missing_signers(current);
    if !missing.is_empty() {
        let signers = warmed_slot.get_or_insert_with(|| ctx.signers.clone());
        warm_pinned_users_device_signers_for_org(
            storage,
            client,
            ProjectionSignerWarmup {
                organization_id: Some(ctx.organization_id.as_str()),
                only: None,
                now_iso: ctx.now_iso,
            },
            missing.into_iter().collect(),
            signers,
            None,
        )?;
    }
    let effective_signers = warmed_slot.as_ref().unwrap_or(ctx.signers);
    commit_prepared_claim(storage, claim, ctx, effective_signers)
}

pub(in crate::sync) fn find_purge_signer_pk<'a>(
    signers: &'a WriterKeyMap,
    user_id: &str,
    device_id: &str,
    fp: &str,
) -> Option<&'a [u8]> {
    if let Some(pk) = signers.get(&WriterKeyIdentity::new(user_id, device_id, fp)) {
        return Some(pk.as_slice());
    }
    match parse_artifact_signer(device_id) {
        ArtifactSigner::Root => signers
            .get(&WriterKeyIdentity::new(user_id, "root", fp))
            .or_else(|| {
                signers.get(&WriterKeyIdentity::new(
                    user_id,
                    &format!("signing-key:{fp}"),
                    fp,
                ))
            })
            .map(Vec::as_slice),
        ArtifactSigner::Device { .. } => None,
    }
}
