//! Resumable principal policy history read behind
//! [`super::policy_history::fetch_and_verify_principal_policy_history`] and
//! [`super::policy_history::fetch_and_verify_projection_policy_history`].

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, get_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_history_bundle::try_load_cached_principal_history;
use super::policy_history_directory::false_group_held;
use super::policy_history_persist::{
    FinalizeHistoryContext, finalize_verified_history, outdated_directory,
};
use super::policy_history_signers::{
    add_device_signers, add_pinned_root_signers, lacks_only_unpinned_signers,
    missing_device_signers, pinned_chain_target,
};
use super::policy_history_walk::{
    HistoryWalkState, Restarts, VerifiedPageSlice, WalkPageContext,
    check_missing_signer_against_checkpoint, checkpoint_to_json, extract_state_hash,
    parse_policy_page, validate_principal_kind, walk_and_verify_page,
};
use super::policy_types::PrincipalHeadRef;
use super::shared_org_rotation_refusals::is_temporary;
use super::wire::push_query_param;
use crate::sync::device_chain_step::DeviceChainSyncStep;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::{
    MAX_VERIFIED_READ_RESTARTS, VerifiedReadProgress, VerifiedReadStep, take_read_response,
};
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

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
        /// Signed `currentState` the caller already holds.
        known_current_state: Option<Value>,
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
    /// External-authority anchor JSON.
    pub external_authority: Option<Value>,
    /// Head references that must appear in the verified chain.
    pub expected_references: Vec<PrincipalHeadRef>,
    /// Epoch milliseconds recorded as the stage's `touched_at`.
    pub now_epoch_ms: i64,
}

/// Progress of one walk from the first page.
struct Walk {
    checkpoint: PrincipalPolicyPin,
    state: HistoryWalkState,
    after_version: u64,
    /// Head the caller asked for, or `None` for the current one.
    requested_head: Option<String>,
    active_pin: Option<String>,
    signers: Vec<PrincipalPolicySignerKey>,
    warmed_users: StringSet,
}

/// Device chains still to read before a page's signatures can be checked.
struct SignerWarmup {
    page: VerifiedPageSlice,
    remaining: VecDeque<String>,
    active: Option<(String, DeviceChainSyncStep)>,
}

enum Phase {
    Start,
    AwaitPage(Box<Walk>),
    AwaitSigners(Box<Walk>, Box<SignerWarmup>),
}

/// Pages, verifies, and commits one principal's policy history.
pub struct PolicyHistoryReadStep {
    read: PolicyHistoryRead,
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
            phase: Phase::Start,
            restarts: Restarts::ZERO,
            unpinned_signers_only: false,
        }
    }

    fn known_current_state(&self) -> Option<&Value> {
        match &self.read.source {
            PolicyHistorySource::Projection {
                known_current_state,
                ..
            } => known_current_state.as_ref(),
            PolicyHistorySource::Principal { .. } => None,
        }
    }

    /// Validates the request and returns the head hash it already names.
    fn requested_head(&self) -> Result<Option<String>, SyncError> {
        validate_principal_kind(&self.read.principal_type)?;
        validate_path_segment(&self.read.principal_id, "principalId")?;
        match &self.read.source {
            PolicyHistorySource::Principal {
                pinned_state_hash, ..
            } => {
                if pinned_state_hash
                    .as_deref()
                    .is_some_and(|hash| !is_sha256_hex(hash))
                {
                    return Err(SyncError::protocol("pinned stateHash must be 64-hex"));
                }
                Ok(pinned_state_hash.clone())
            }
            PolicyHistorySource::Projection {
                grant,
                known_current_state,
            } => {
                if grant.is_empty() || grant.len() > 4096 {
                    return Err(SyncError::protocol(
                        "projection history grant must be 1..=4096 bytes",
                    ));
                }
                known_current_state
                    .as_ref()
                    .map(extract_state_hash)
                    .transpose()
            }
        }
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
        let requested_head = self.requested_head()?;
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
        {
            return Ok(VerifiedReadProgress::Done(cached));
        }
        Ok(self.request_page(Box::new(Walk {
            checkpoint,
            state: HistoryWalkState::new(),
            after_version: 0,
            active_pin: requested_head.clone(),
            requested_head,
            signers: self.read.signers.clone(),
            warmed_users: StringSet::new(),
        })))
    }

    fn request_page(&mut self, walk: Box<Walk>) -> Progress {
        let after_version = walk.after_version.to_string();
        let path = match &self.read.source {
            PolicyHistorySource::Principal { .. } => {
                let mut path = format!(
                    "/principals/{}/{}/policy",
                    self.read.principal_type, self.read.principal_id
                );
                if let Some(pin) = walk.active_pin.as_deref() {
                    push_query_param(&mut path, "stateHash", pin);
                    push_query_param(&mut path, "afterVersion", &after_version);
                }
                path
            }
            PolicyHistorySource::Projection {
                grant,
                known_current_state,
            } => {
                let mut path = "/principals/history".to_owned();
                push_query_param(&mut path, "grant", grant);
                push_query_param(&mut path, "afterVersion", &after_version);
                if known_current_state.is_some()
                    && let Some(hash) = walk.active_pin.as_deref()
                {
                    push_query_param(&mut path, "knownStateHash", hash);
                }
                path
            }
        };
        self.phase = Phase::AwaitPage(walk);
        VerifiedReadProgress::Get(path)
    }

    fn receive_page<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut walk: Box<Walk>,
        body: &Value,
    ) -> Result<Progress, SyncError> {
        let page = parse_policy_page(body, walk.after_version, self.known_current_state())?;
        assert_or_pin_page_state_hash(&mut walk.active_pin, &page.current_state)?;
        add_pinned_root_signers(storage, api_origin, &page.entries, &mut walk.signers);
        let remaining = missing_device_signers(&page.entries, &walk.signers, &walk.warmed_users);
        let warmup = Box::new(SignerWarmup {
            page,
            remaining,
            active: None,
        });
        self.warm_signers(storage, api_origin, now_iso, walk, warmup, None)
    }

    /// Reads the device chains that `warmup` still needs, then checks its page.
    fn warm_signers<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        mut walk: Box<Walk>,
        mut warmup: Box<SignerWarmup>,
        mut incoming: Option<Result<Value, SyncError>>,
    ) -> Result<Progress, SyncError> {
        loop {
            if warmup.active.is_none() {
                let Some(user_id) = warmup.remaining.pop_front() else {
                    return self.check_page(storage, api_origin, now_iso, walk, &warmup.page);
                };
                let _ = walk.warmed_users.insert(user_id.clone());
                let Some(target) = pinned_chain_target(storage, api_origin, &user_id) else {
                    continue;
                };
                warmup.active = Some((user_id, DeviceChainSyncStep::new(target)));
            }
            let Some((user_id, chain)) = warmup.active.as_mut() else {
                continue;
            };
            match chain.step(storage, api_origin, now_iso, incoming.take()) {
                Ok(VerifiedReadProgress::Get(path)) => {
                    self.phase = Phase::AwaitSigners(walk, warmup);
                    return Ok(VerifiedReadProgress::Get(path));
                }
                Ok(VerifiedReadProgress::Done(synced)) => {
                    add_device_signers(&mut walk.signers, user_id, &synced);
                }
                Err(err) if is_temporary(&err) || matches!(err, SyncError::Keying(_)) => {
                    return Err(err);
                }
                // The page check reports a signer that stays unknown.
                Err(_) => {}
            }
            warmup.active = None;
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
        if let Err(err) = walk_and_verify_page(&mut walk.state, &page.entries, &walk_ctx) {
            if check_missing_signer_against_checkpoint(
                &err,
                &walk.checkpoint,
                walk.after_version,
                page,
            )? {
                self.unpinned_signers_only =
                    lacks_only_unpinned_signers(storage, api_origin, &page.entries, &walk.signers);
            }
            return Err(err);
        }
        let Some(next) = page.next_after_version else {
            return self.finish(storage, now_iso, *walk, page);
        };
        if next <= walk.after_version {
            return Err(SyncError::protocol(match self.read.source {
                PolicyHistorySource::Principal { .. } => "principal history cursor did not advance",
                PolicyHistorySource::Projection { .. } => {
                    "projection history cursor did not advance"
                }
            }));
        }
        if walk.state.pages_fetched >= MAX_HISTORY_PAGES {
            return Err(SyncError::protocol(match self.read.source {
                PolicyHistorySource::Principal { .. } => {
                    "principal policy history exceeded maximum page cap"
                }
                PolicyHistorySource::Projection { .. } => {
                    "projection policy history exceeded maximum page cap"
                }
            }));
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
        let checkpoint = pin_principal_policy_owner(
            storage,
            &read.principal_type,
            &read.principal_id,
            &read.organization_id,
        )?;
        let verified = finalize_verified_history(
            storage,
            &mut walk.state,
            &FinalizeHistoryContext {
                organization_id: &read.organization_id,
                principal_type: &read.principal_type,
                principal_id: &read.principal_id,
                current_state: &page.current_state,
                current_projection: &page.current_projection,
                current_grants: &page.current_grants,
                current_payload: page.current_payload.as_ref(),
                current_member_envelopes: page.current_member_envelopes.as_ref(),
                existing_pin: &checkpoint.pin,
                now_iso,
                now_epoch_ms: read.now_epoch_ms,
                stage_id_opt: match &read.source {
                    PolicyHistorySource::Principal { stage_id, .. } => stage_id.as_deref(),
                    PolicyHistorySource::Projection { .. } => None,
                },
            },
        )?;
        if self.read.principal_type == "organization"
            && walk.requested_head.is_none()
            && let Some(directory) = outdated_directory(storage, &verified)?
        {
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
        Ok(VerifiedReadProgress::Done(verified))
    }

    /// Starts over, or returns `None` if it did so often enough.
    fn restart<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        restarts: impl FnOnce(&mut Restarts) -> &mut u8,
    ) -> Option<Result<Progress, SyncError>> {
        let restarts = restarts(&mut self.restarts);
        if *restarts >= MAX_VERIFIED_READ_RESTARTS {
            return None;
        }
        *restarts += 1;
        Some(self.start(storage))
    }
}

impl VerifiedReadStep for PolicyHistoryReadStep {
    type Output = VerifiedPrincipalHistorySummary;

    fn step<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        api_origin: &str,
        now_iso: &str,
        incoming: Option<Result<Value, SyncError>>,
    ) -> Result<VerifiedReadProgress<Self::Output>, SyncError> {
        match std::mem::replace(&mut self.phase, Phase::Start) {
            Phase::Start => self.start(storage),
            Phase::AwaitPage(walk) => {
                let body = take_read_response(incoming)?;
                self.receive_page(storage, api_origin, now_iso, walk, &body)
            }
            Phase::AwaitSigners(walk, warmup) => {
                self.warm_signers(storage, api_origin, now_iso, walk, warmup, incoming)
            }
        }
    }
}

fn assert_or_pin_page_state_hash(
    active_pin: &mut Option<String>,
    current_state: &Value,
) -> Result<(), SyncError> {
    let page_hash = extract_state_hash(current_state)?;
    match active_pin.as_deref() {
        Some(expected) if expected != page_hash => {
            Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!(
                    "principal history currentState.stateHash mismatch: expected {expected}, got {page_hash}"
                ),
            )))
        }
        Some(_) => Ok(()),
        None => {
            *active_pin = Some(page_hash);
            Ok(())
        }
    }
}
