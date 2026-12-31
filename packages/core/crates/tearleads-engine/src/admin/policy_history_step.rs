//! Resumable principal policy history read behind
//! [`super::policy_history::fetch_and_verify_principal_policy_history`] and the
//! reads of a history page.

use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{HttpHeader, StoragePort, TransparencyStepTape};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, get_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::transparency::TransparencyTrustManifest;

use super::policy_history::parse::PolicyPageWire;
use super::policy_history::{VerifiedPolicyAuthority, VerifiedPrincipalHistorySummary};
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_directory::false_group_held;
use super::policy_history_persist::{
    FinalizeHistoryContext, assert_no_checkpoint_rollback, compare_named_groups,
    finalize_verified_history, is_outdated, signed_directory,
};
use super::policy_history_signers::{SignerWarmup, SignerWarmupInput};
use super::policy_history_step_resume::{
    PageOneResumeAction, PlannedWalkStart, WalkResumeMode, apply_page_one_resume,
    assert_or_pin_page_state_hash, build_history_page_path, plan_walk_start,
    validate_requested_head,
};
use super::policy_history_walk::{
    HistoryWalkState, Restarts, VerifiedPageSlice, WalkPageContext,
    check_missing_signer_against_checkpoint, checkpoint_to_json, walk_and_verify_page,
};
use super::policy_signer_identities::{
    check_held_signer_identities, lacks_only_unpinned_signers, retain_used_held_signers,
};
use super::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadCall, VerifiedReadProgress, VerifiedReadStep,
    take_read_response,
};

const MAX_HISTORY_PAGES: usize = 512;

/// Where a policy history is served from.
#[derive(Debug, Clone)]
pub enum PolicyHistorySource {
    /// `GET /principals/{type}/{id}/policy`.
    Principal {
        /// Pinned head `stateHash`, or `None` to accept the first page's head.
        pinned_state_hash: Option<String>,
        /// Unique stage ID, if the caller stages its own copy.
        stage_id: Option<String>,
    },
    /// `GET /principals/history?grant=...`.
    Projection {
        /// Opaque server grant token.
        grant: String,
    },
}

/// Owned parameters of one [`PolicyHistoryReadStep`].
#[derive(Debug, Clone)]
pub struct PolicyHistoryRead {
    /// Owning organization identifier.
    pub organization_id: String,
    /// `"organization"` or `"group"`.
    pub principal_type: String,
    /// Principal UUID.
    pub principal_id: String,
    /// Endpoint and its parameters.
    pub source: PolicyHistorySource,
    /// Trusted signer ML-DSA-87 public keys.
    pub signers: Vec<PrincipalPolicySignerKey>,
    /// Verified external-authority anchor.
    pub external_authority: Option<VerifiedPolicyAuthority>,
    /// Head references that must appear in the verified chain.
    pub expected_references: Vec<PrincipalHeadRef>,
    /// Epoch milliseconds recorded as the stage's `touched_at`.
    pub now_epoch_ms: i64,
}

/// Progress of one walk from the first page (or resumed verified prefix).
struct Walk {
    checkpoint: PrincipalPolicyPin,
    state: HistoryWalkState,
    after_version: u64,
    resume_mode: WalkResumeMode,
    /// Head the caller asked for, or `None` for the current one.
    requested_head: Option<String>,
    active_pin: Option<String>,
    signers: Vec<PrincipalPolicySignerKey>,
    held: Vec<UnstoredIdentity>,
    warmed_users: StringSet,
}

enum Phase {
    Start,
    AwaitPage(Box<Walk>),
    AwaitSigners(Box<Walk>, Box<SignerWarmup>),
}

/// Pages, verifies, and commits one principal's policy history.
pub struct PolicyHistoryReadStep {
    read: PolicyHistoryRead,
    transparency_manifest: Option<TransparencyTrustManifest>,
    phase: Phase,
    restarts: Restarts,
    /// See [`lacks_only_unpinned_signers`], for the page that was refused.
    pub(super) unpinned_signers_only: bool,
}

impl std::fmt::Debug for PolicyHistoryReadStep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PolicyHistoryReadStep")
            .field("principal_id", &self.read.principal_id)
            .field("restarts", &self.restarts)
            .finish_non_exhaustive()
    }
}

type Progress = VerifiedReadProgress<VerifiedPrincipalHistorySummary>;

impl PolicyHistoryReadStep {
    /// Prepares a read of `read`.
    #[must_use]
    pub const fn new(read: PolicyHistoryRead) -> Self {
        Self {
            read,
            transparency_manifest: None,
            phase: Phase::Start,
            restarts: Restarts::ZERO,
            unpinned_signers_only: false,
        }
    }

    /// Enables online transparency enforcement on unpinned signer identity fetches.
    #[must_use]
    pub fn with_transparency_manifest(
        mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        self.transparency_manifest = manifest;
        self
    }

    /// Loads the local checkpoint, refusing a principal pinned to another
    /// organization. The owner is pinned only once the history is verified.
    fn load_checkpoint<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<PrincipalPolicyPin, SyncError> {
        let (kind, id) = (&self.read.principal_type, &self.read.principal_id);
        Ok(match get_principal_policy_checkpoint(storage, kind, id)? {
            Some(row) if row.organization_id == self.read.organization_id => row.pin,
            Some(_) => {
                pin_principal_policy_owner(storage, kind, id, &self.read.organization_id)?.pin
            }
            None => PrincipalPolicyPin::OwnerOnly,
        })
    }

    fn start<S: StoragePort + ?Sized>(&mut self, storage: &mut S) -> Result<Progress, SyncError> {
        let requested_head = validate_requested_head(&self.read)?;
        let checkpoint = self.load_checkpoint(storage)?;
        if let PolicyHistorySource::Principal {
            pinned_state_hash: Some(pin),
            stage_id: None,
        } = &self.read.source
            && self.read.expected_references.is_empty()
            && let Some(cached) = try_load_cached_principal_history(
                storage,
                &self.read.principal_type,
                &self.read.principal_id,
                pin,
            )?
            && assert_no_checkpoint_rollback(&cached.head, &checkpoint).is_ok()
        {
            return Ok(VerifiedReadProgress::Done(cached));
        }
        let PlannedWalkStart {
            state,
            after_version,
            resume_mode,
        } = plan_walk_start(storage, &self.read, &checkpoint)?;
        Ok(self.request_page(Box::new(Walk {
            checkpoint,
            state,
            after_version,
            resume_mode,
            active_pin: requested_head.clone(),
            requested_head,
            signers: self.read.signers.clone(),
            held: Vec::new(),
            warmed_users: StringSet::new(),
        })))
    }

    fn request_page(&mut self, walk: Box<Walk>) -> Progress {
        let path =
            build_history_page_path(&self.read, walk.active_pin.as_deref(), walk.after_version);
        self.phase = Phase::AwaitPage(walk);
        VerifiedReadProgress::Get(path)
    }

    fn receive_page<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut walk: Box<Walk>,
        body: PolicyPageWire<'_>,
        tape: Option<&mut TransparencyStepTape>,
    ) -> Result<Progress, SyncError> {
        let mut page = body.parse_page(walk.after_version)?;
        assert_or_pin_page_state_hash(&mut walk.active_pin, &page)?;
        let has_history_page = body.has_history_page();
        match apply_page_one_resume(
            &mut walk.state,
            &mut walk.after_version,
            &mut walk.resume_mode,
            has_history_page,
            &mut page,
        ) {
            PageOneResumeAction::VerifyPage => {}
            PageOneResumeAction::FinishUnchanged => {
                return self.finish(storage, now_iso, *walk, &page);
            }
            PageOneResumeAction::RequestNextPage => return Ok(self.request_page(walk)),
        }
        let warmup = Box::new(SignerWarmup::begin(
            storage,
            &SignerWarmupInput {
                api_origin,
                organization_id: &self.read.organization_id,
                walk: &walk.state,
                held: &walk.held,
                warmed_users: &walk.warmed_users,
                external_authority: self.read.external_authority.as_ref(),
                transparency_manifest: self.transparency_manifest.clone(),
            },
            page,
            &mut walk.signers,
        ));
        let call = VerifiedReadCall {
            api_origin,
            now_iso,
            incoming: None,
            tape,
        };
        self.warm_signers(storage, call, walk, warmup)
    }

    /// Reads the signer identities and device chains that `warmup` still needs,
    /// then checks its page.
    fn warm_signers<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
        mut walk: Box<Walk>,
        mut warmup: Box<SignerWarmup>,
    ) -> Result<Progress, SyncError> {
        let (api_origin, now_iso) = (call.api_origin, call.now_iso);
        match warmup.step(
            storage,
            call,
            &mut walk.signers,
            &mut walk.held,
            &mut walk.warmed_users,
        )? {
            VerifiedReadProgress::Get(path) => {
                self.phase = Phase::AwaitSigners(walk, warmup);
                Ok(VerifiedReadProgress::Get(path))
            }
            VerifiedReadProgress::Done(()) => {
                self.check_page(storage, api_origin, now_iso, walk, &warmup.page)
            }
        }
    }

    fn check_page<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut walk: Box<Walk>,
        page: &VerifiedPageSlice,
    ) -> Result<Progress, SyncError> {
        let checkpoint = checkpoint_to_json(&walk.checkpoint);
        let walk_ctx = WalkPageContext {
            principal_type: &self.read.principal_type,
            principal_id: &self.read.principal_id,
            signers: &walk.signers,
            external_authority: self.read.external_authority.as_ref(),
            expected_references: &self.read.expected_references,
            checkpoint_json: checkpoint.as_ref(),
            more: page.next_after_version.is_some(),
        };
        if let Err(err) = walk_and_verify_page(&mut walk.state, page, &walk_ctx) {
            if check_missing_signer_against_checkpoint(
                &err,
                &walk.checkpoint,
                walk.after_version,
                page,
            )? {
                self.unpinned_signers_only = lacks_only_unpinned_signers(
                    storage,
                    api_origin,
                    &self.read.organization_id,
                    page,
                    &walk.signers,
                    &walk.held,
                );
            }
            return Err(err);
        }
        check_held_signer_identities(
            &walk.held,
            &walk.state,
            &self.read.signers,
            self.read.external_authority.as_ref(),
        )?;
        let Some(next) = page.next_after_version else {
            return self.finish(storage, now_iso, *walk, page);
        };
        let kind = match self.read.source {
            PolicyHistorySource::Principal { .. } => "principal",
            PolicyHistorySource::Projection { .. } => "projection",
        };
        if next <= walk.after_version {
            return Err(SyncError::Protocol(format!(
                "{kind} history cursor did not advance"
            )));
        }
        if walk.state.pages_fetched >= MAX_HISTORY_PAGES {
            return Err(SyncError::Protocol(format!(
                "{kind} policy history exceeded maximum page cap"
            )));
        }
        walk.after_version = next;
        Ok(self.request_page(walk))
    }

    fn finish<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        now_iso: &str,
        mut walk: Walk,
        page: &VerifiedPageSlice,
    ) -> Result<Progress, SyncError> {
        let read = &self.read;
        if self.load_checkpoint(storage)? != walk.checkpoint {
            // The walk proved descent from the checkpoint it started with, which
            // says nothing about one that another operation set since.
            let again = self.restart(storage, |count| &mut count.checkpoint_moved);
            return again.unwrap_or_else(|| {
                Err(SyncError::protocol(
                    "principal policy kept changing while its history was read",
                ))
            });
        }
        retain_used_held_signers(&mut walk.held, &walk.state);
        check_held_signer_identities(
            &walk.held,
            &walk.state,
            &read.signers,
            read.external_authority.as_ref(),
        )?;
        let checkpoint = pin_principal_policy_owner(
            storage,
            &read.principal_type,
            &read.principal_id,
            &read.organization_id,
        )?;
        let is_newest = matches!(
            read.source,
            PolicyHistorySource::Principal {
                pinned_state_hash: None,
                ..
            }
        );
        let stage_id_opt = match &read.source {
            PolicyHistorySource::Principal { stage_id, .. } => stage_id.as_deref(),
            PolicyHistorySource::Projection { .. } => None,
        };
        let ctx = FinalizeHistoryContext {
            organization_id: &read.organization_id,
            principal_type: &read.principal_type,
            principal_id: &read.principal_id,
            current_state: &page.current_state,
            current_projection: &page.current_projection,
            current_grants: &page.current_grants,
            current_payload: page.current_payload.as_ref(),
            current_member_envelopes: page.current_member_envelopes.as_ref(),
            existing_pin: &checkpoint.pin,
            held_signers: &walk.held,
            now_iso,
            now_epoch_ms: read.now_epoch_ms,
            stage_id_opt,
            is_newest,
        };
        let verified = finalize_verified_history(storage, &mut walk.state, &ctx)?;
        if self.read.principal_type == "organization"
            && walk.requested_head.is_none()
            && let Some(directory) = signed_directory(&verified)
        {
            if is_outdated(storage, &directory)? {
                // Another operation may have read the group while this one waited.
                let again = self.restart(storage, |count| &mut count.group_read);
                return again.unwrap_or_else(|| {
                    let false_group = false_group_held(storage, &directory)?;
                    Err(false_group.unwrap_or_else(|| {
                        SyncError::Keying(KeyingRefusal::verification(
                            KeyingVerificationCode::Rollback,
                            "Requested principal history predates the local checkpoint: the organization directory names an older group",
                        ))
                    }))
                });
            }
            compare_named_groups(storage, &directory, now_iso)?;
        }
        Ok(VerifiedReadProgress::Done(verified))
    }

    fn restart<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        restarts: impl FnOnce(&mut Restarts) -> &mut u8,
    ) -> Option<Result<Progress, SyncError>> {
        let count = restarts(&mut self.restarts);
        if *count >= MAX_VERIFIED_READ_RESTARTS {
            return None;
        }
        *count += 1;
        Some(self.start(storage))
    }
}

impl VerifiedReadStep for PolicyHistoryReadStep {
    type Output = VerifiedPrincipalHistorySummary;

    fn request_headers(&self) -> Vec<HttpHeader> {
        match &self.phase {
            Phase::AwaitSigners(_, warmup) => warmup.request_headers(),
            Phase::Start | Phase::AwaitPage(_) => Vec::new(),
        }
    }

    fn step_with_tape<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        call: VerifiedReadCall<'_>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        match std::mem::replace(&mut self.phase, Phase::Start) {
            Phase::Start => self.start(storage),
            Phase::AwaitPage(walk) => {
                let VerifiedReadCall {
                    api_origin,
                    now_iso,
                    incoming,
                    tape,
                } = call;
                if walk.resume_mode.can_fallback_on_400()
                    && walk.state.pages_fetched == 0
                    && matches!(incoming.as_ref(), Some(Err(SyncError::HttpStatus(h))) if h.status == 400)
                {
                    let state =
                        HistoryWalkState::with_base(walk.state.prefix_base.reset_to_genesis());
                    let fresh = Box::new(Walk {
                        checkpoint: walk.checkpoint,
                        state,
                        after_version: 0,
                        resume_mode: WalkResumeMode::Fresh,
                        active_pin: walk.requested_head.clone(),
                        requested_head: walk.requested_head,
                        signers: self.read.signers.clone(),
                        held: Vec::new(),
                        warmed_users: StringSet::new(),
                    });
                    return Ok(self.request_page(fresh));
                }
                let body = take_read_response(incoming)?;
                self.receive_page(
                    storage,
                    api_origin,
                    now_iso,
                    walk,
                    PolicyPageWire::from_wire(&body),
                    tape,
                )
            }
            Phase::AwaitSigners(walk, warmup) => self.warm_signers(storage, call, walk, warmup),
        }
    }
}
