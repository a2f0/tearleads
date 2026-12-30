//! What a purge proof claims: the document's head, its folder path, who deleted it,
//! and the signed history that leads there from what this device has verified.

use serde_json::{Map, Value};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::KeyingVerificationCode;

use crate::sync::deletions::purge::{
    CommittedDocumentPurge, DirtyPurgeFlush, DocumentPurgeLocalMode, fetch_document_purge_proof,
    verify_and_commit_document_purge_proof_with_mode,
};
use crate::sync::deletions::purge_path::{
    PathStanding, compare_path, current_folder_for, path_of, projection_folder_history,
};
use crate::sync::deletions::purge_standing::{
    PurgeGrounds, PurgeStanding, compare_with_verified, contradiction, refused_as_contradiction,
};
use crate::sync::deletions::purge_types::{
    DocumentPurgeCommitContext, FetchPurgeClaimContext, PurgeClaimCommitContext,
    VerifiedContainerPath,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::ids::OrganizationId;
use crate::sync::mutations::projection_verify_doc_changes::verify_purge_history;
use crate::sync::runner::executor_authz::build_optional_policies;
use crate::sync::runner::executor_peer_collect::collect_missing_projection_signer_users;
use crate::sync::transport::http::SyncHttpClient;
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
    /// `{ path }` with the path that the purge names, and all of the history that
    /// has to be verified, with the names that a writer projection gives its parts.
    pub(in crate::sync) evidence: Value,
    /// `{ path }` as read now, if this device had verified a later state.
    pub(in crate::sync) current_path: Option<Value>,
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
        document_id: &str,
    ) -> Result<Self, SyncError> {
        let served = proof.get("authorizingContainerPath");
        let served = served
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        let (doc_org_id, head, _) = compare_with_verified(storage, &proof, served, document_id)?;
        let path = compare_path(storage, served, &doc_org_id)?;
        let event = proof
            .pointer("/purgeEvent/event")
            .ok_or_else(|| SyncError::protocol("purge proof missing purgeEvent.event"))?;
        let event = |field| req_field(event, field, "purge event").map(str::to_owned);
        let organization_id = event("organizationId")?;
        if organization_id != doc_org_id {
            return Err(contradiction(
                KeyingVerificationCode::ObjectMismatch,
                "purge event organization disagrees with document",
            ));
        }
        Ok(Self {
            organization_id,
            signer_user_id: event("signerUserId")?,
            signer_device_id: event("signerDeviceId")?,
            signer_fp: event("signerKeyFingerprint")?,
            evidence: evidence_of(&proof, &head, &path),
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
            collect_missing_projection_signer_users(&self.evidence, signers)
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

    /// `{ path }` with the folder states that this device has verified itself.
    pub(in crate::sync) fn verified_path(&self) -> Value {
        let current = self.current_path.as_ref().map_or(&[][..], path_of);
        let path = [&self.path.verified, current].concat();
        crate::json_obj! { "path": path }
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
                .map_or_else(Vec::new, projection_folder_history);
            verify_purge_history(
                &self.evidence,
                since,
                &extra_history,
                ctx.signers,
                ctx.groups,
            )?;
        }
        if let Some(current) = &self.current_path {
            self.path.check_older_ancestry(current)?;
            let signer = &self.signer_user_id;
            if !self
                .path
                .still_allows(path_of(current), signer, ctx.groups)?
            {
                return Err(SyncError::MissingPurgeProof);
            }
        }
        let named = VerifiedContainerPath::from_verified_projection(
            &crate::json_obj! { "path": self.path.named },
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
        verify_and_commit_document_purge_proof_with_mode(
            storage,
            &self.proof,
            &commit_ctx,
            ctx.local_mode,
            &grounds,
            flush_dirty_session,
        )
    }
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
    let doc_id = ctx.document_id.as_str();
    let proof = fetch_document_purge_proof(storage, client, doc_id, ctx.verified_head)?;
    let mut claim = PurgeClaim::read(storage, proof, doc_id).map_err(refused_as_contradiction)?;
    if claim.organization_id != ctx.organization_id.as_str() {
        return Err(contradiction(
            KeyingVerificationCode::ObjectMismatch,
            "document purge proof belongs to another organization",
        ));
    }
    if let Some(later) = claim.path.later_folder() {
        claim.current_path = Some(current_folder_for(ctx.folder, later));
    }
    let commit_ctx = PurgeClaimCommitContext {
        signers: ctx.signers,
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

/// What `proof` shows of the changes that this device has not verified.
fn evidence_of(proof: &Value, head: &PurgeStanding, path: &PathStanding) -> Value {
    let mut evidence = Map::new();
    let mut take = |name: &str, field: &str| {
        let part = proof.get(field).cloned().unwrap_or(Value::Null);
        let _ = evidence.insert(name.to_owned(), part);
    };
    if *head != PurgeStanding::VerifiedHead {
        take("documentManifest", "documentManifest");
        take("documentManifestHistory", "documentManifestPredecessors");
        take(
            "documentManifestContainerPaths",
            "documentManifestContainerPaths",
        );
    } else if !path.has_news() && !path.has_older() {
        return crate::json_obj! { "path": &path.named };
    }
    take(
        "documentContainerManifestHistory",
        "documentContainerManifestHistory",
    );
    take("path", "authorizingContainerPath");
    Value::Object(evidence)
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
