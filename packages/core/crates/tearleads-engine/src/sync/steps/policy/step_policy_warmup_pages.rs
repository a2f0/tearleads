//! Reads whole policies for [`crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep`].
//!
//! The server cuts a long history into pages, and the verifier needs all of it.
//! States that this device has verified and stored in its Merkle-indexed
//! `principal_history_*` store are not read or signature-checked again.

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_client::repos::listed_places::find_listed_access;
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
};

use crate::admin::policy_history::principal_history_scope_id;
use crate::admin::policy_history_bundle::whole_history_of;
use crate::admin::policy_history_resume::{
    ResumeHistoryOutcome, ResumeHistoryRequest, ResumedVerifiedHistory, try_resume_verified_history,
};

use super::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep, PolicyWarmupSubPhase};
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::runner::executor_principals::{
    StagedPolicyHistory, parse_verified_group_policy_ref, unwrap_current_group_kem_key,
};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::verified_read::MAX_VERIFIED_READ_RESTARTS;
use crate::sync::trust::organization_admins::OrganizationAdmins;
use crate::sync::trust::principal_sync::{ExpectedPrincipalHead, PrincipalPolicySignerKey};
use crate::sync::trust::principal_sync_resume::verify_principal_policy_bundle_with_resume;
use crate::sync::{SyncError, is_sha256_hex};

/// The organization page reads no more pages of one history either.
const MAX_POLICY_PAGES: usize = 512;

/// Closed local-prefix state carried from [`PolicyRead`] into bundle
/// verification and history-index persistence.
#[derive(Default)]
pub(in crate::sync) enum LocalPrefix {
    /// No reusable local format-v2 prefix was found.
    #[default]
    Absent,
    /// An existing damaged or legacy v1 prefix row was rejected and must be overwritten.
    Rejected,
    /// A cryptographically verified local prefix matching page 1's overlapping entries.
    Valid(Box<ResumedVerifiedHistory>),
}

impl LocalPrefix {
    pub(in crate::sync) fn resumed(&self) -> Option<&ResumedVerifiedHistory> {
        match self {
            Self::Valid(resumed) => Some(resumed),
            Self::Absent | Self::Rejected => None,
        }
    }

    pub(in crate::sync) const fn is_rejected(&self) -> bool {
        matches!(self, Self::Rejected)
    }
}

/// A policy that the server was asked for, and what came of it. None of it is
/// verified.
pub(in crate::sync) struct PolicyRead {
    pub(in crate::sync) kind: BundleTargetKind,
    pub(in crate::sync) existing_cp: PrincipalPolicyCheckpoint,
    path: String,
    /// The states before the current one, from the first.
    states: Vec<Value>,
    /// The current state that all pages belong to, once there is more than one.
    head: Option<String>,
    /// Closed local-prefix state discovered on page 1.
    pub(in crate::sync) local_prefix: LocalPrefix,
    answers: usize,
    restarts: u8,
}

pub(in crate::sync) enum PolicyPage {
    /// The policy goes on at this path.
    More(Box<PolicyRead>, String),
    Whole(Box<PolicyRead>, Value),
}

impl PolicyRead {
    pub(in crate::sync) fn new(
        kind: BundleTargetKind,
        existing_cp: PrincipalPolicyCheckpoint,
    ) -> Self {
        let path = format!(
            "/principals/{}/{}/policy",
            existing_cp.principal_type, existing_cp.principal_id
        );
        Self {
            kind,
            existing_cp,
            path,
            states: Vec::new(),
            head: None,
            local_prefix: LocalPrefix::Absent,
            answers: 0,
            restarts: 0,
        }
    }

    fn inspect_resumed_prefix<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        page: &Value,
        has_more: bool,
    ) -> Result<(), SyncError> {
        let outcome = try_resume_verified_history(
            storage,
            &ResumeHistoryRequest {
                organization_id: &self.existing_cp.organization_id,
                principal_type: &self.existing_cp.principal_type,
                principal_id: &self.existing_cp.principal_id,
                checkpoint: &self.existing_cp.pin,
                external_authority: None,
                check_external_authority: false,
                expected_references: &[],
            },
        )?;
        match outcome {
            ResumeHistoryOutcome::None | ResumeHistoryOutcome::Ineligible => {}
            ResumeHistoryOutcome::Rejected => {
                self.local_prefix = LocalPrefix::Rejected;
            }
            ResumeHistoryOutcome::Valid(resumed) => {
                let mut page_entries = page
                    .get("previousStates")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if !has_more
                    && let (Some(st), Some(proj), Some(gr)) = (
                        page.get("currentState"),
                        page.get("currentProjection"),
                        page.get("currentGrants"),
                    )
                {
                    page_entries.push(crate::json_obj! {
                        "state": st,
                        "projection": proj,
                        "grants": gr,
                    });
                }
                let overlap = page_entries.len().min(resumed.leaf_entries.len());
                if overlap > 0 && resumed.wire_prefix_matches(&page_entries, overlap) {
                    self.local_prefix = LocalPrefix::Valid(resumed);
                }
            }
        }
        Ok(())
    }

    /// Adds the next answer.
    pub(in crate::sync) fn add<S: StoragePort + ?Sized>(
        mut self: Box<Self>,
        storage: &mut S,
        mut page: Value,
    ) -> Result<PolicyPage, SyncError> {
        self.answers += 1;
        let next = page
            .pointer("/historyPage/nextAfterVersion")
            .and_then(Value::as_u64);
        if self.head.is_none() {
            self.inspect_resumed_prefix(storage, &page, next.is_some())?;
        }
        if next.is_none() && self.head.is_none() {
            return Ok(PolicyPage::Whole(self, page));
        }
        let malformed = || SyncError::protocol("principal policy history page is malformed");
        let (hash, version) = head_of(&page).ok_or_else(malformed)?;
        if self.head.as_ref().is_some_and(|head| *head != hash) {
            return self.start_over();
        }
        let added = page
            .get_mut("previousStates")
            .and_then(Value::as_array_mut)
            .filter(|added| !added.is_empty())
            .ok_or_else(malformed)?;
        self.states.append(added);
        let Some(next) = next else {
            return Ok(self.whole(page));
        };
        if count(&self.states) != next || next >= version {
            return Err(malformed());
        }
        if self.answers >= MAX_POLICY_PAGES {
            return Err(SyncError::protocol(
                "principal policy history has too many pages",
            ));
        }
        if self.head.is_none() {
            let max_prev = usize::try_from(version - 1).unwrap_or(usize::MAX);
            match &self.local_prefix {
                LocalPrefix::Valid(resumed) => {
                    if next < resumed.head.version {
                        self.states = resumed
                            .leaf_entries
                            .iter()
                            .take(max_prev)
                            .map(|(_, entry)| entry.clone())
                            .collect();
                    }
                }
                LocalPrefix::Absent => {
                    let mut stored = stored_states(storage, &self.existing_cp)?;
                    stored.truncate(max_prev);
                    if next < count(&stored) {
                        self.states = stored;
                    }
                }
                LocalPrefix::Rejected => {}
            }
            if count(&self.states) + 1 == version {
                return Ok(self.whole(page));
            }
            self.head = Some(hash.clone());
        }
        let path = format!(
            "{}?stateHash={hash}&afterVersion={}",
            self.path,
            self.states.len()
        );
        Ok(PolicyPage::More(self, path))
    }

    fn whole(mut self: Box<Self>, mut page: Value) -> PolicyPage {
        if let Some(previous) = page.get_mut("previousStates") {
            *previous = Value::Array(std::mem::take(&mut self.states));
        }
        PolicyPage::Whole(self, page)
    }

    /// The policy has another current state than the pages so far.
    fn start_over(mut self: Box<Self>) -> Result<PolicyPage, SyncError> {
        if self.restarts >= MAX_VERIFIED_READ_RESTARTS {
            return Err(SyncError::protocol(
                "principal policy changed each time it was read",
            ));
        }
        self.restarts += 1;
        self.states.clear();
        self.head = None;
        self.local_prefix = LocalPrefix::Absent;
        let path = self.path.clone();
        Ok(PolicyPage::More(self, path))
    }
}

fn count(states: &[Value]) -> u64 {
    u64::try_from(states.len()).unwrap_or(u64::MAX)
}

fn head_of(page: &Value) -> Option<(String, u64)> {
    let state = page.get("currentState")?;
    let hash = state.get("stateHash")?.as_str()?;
    let version = state.get("version")?.as_u64()?;
    is_sha256_hex(hash).then(|| (hash.to_owned(), version))
}

/// The states of the policy that this device has stored, from the first. A damaged policy
/// counts as none.
fn stored_states<S: StoragePort + ?Sized>(
    storage: &mut S,
    of: &PrincipalPolicyCheckpoint,
) -> Result<Vec<Value>, SyncError> {
    let stored =
        get_current_principal_policy_bundle(storage, &of.principal_type, &of.principal_id)?;
    let whole = stored.and_then(|stored| whole_history_of(&stored));
    Ok(whole.map_or_else(Vec::new, |policy| policy.entries))
}

/// `policy`, which is verified, as a row to store.
fn row_of(policy: &Value, now_iso: &str) -> Option<PrincipalPolicyBundle> {
    let state = policy.get("currentState")?;
    let text = |name| state.get(name)?.as_str().map(str::to_owned);
    let json = |path| policy.pointer(path).map(Value::to_string);
    Some(PrincipalPolicyBundle {
        principal_type: text("principalType")?,
        principal_id: text("principalId")?,
        state_hash: text("stateHash")?,
        is_current: true,
        identity_bundle_format: 1,
        current_state_json: state.to_string(),
        current_payload_json: json("/currentPayload")?,
        current_projection_json: json("/currentProjection")?,
        current_grants_json: json("/currentGrants")?,
        current_member_envelopes_json: json("/currentMemberEnvelopes/envelopes")?,
        previous_states_json: json("/previousStates")?,
        updated_at: now_iso.to_owned(),
    })
}

impl GroupPolicyWarmupStep {
    pub(in crate::sync) fn begin_policy_fetch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        principal_type: &str,
        pid: &str,
        org_id: &str,
        kind: BundleTargetKind,
    ) -> Result<HttpRequest, SyncError> {
        let existing_cp = Self::load_checkpoint(deps, principal_type, pid, org_id)?;
        let read = Box::new(PolicyRead::new(kind, existing_cp));
        let path = read.path.clone();
        self.ask_for_policy(deps, read, &path)
    }

    pub(in crate::sync) fn ask_for_policy<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        read: Box<PolicyRead>,
        path: &str,
    ) -> Result<HttpRequest, SyncError> {
        let request = deps
            .env
            .build_json_request(HttpMethod::Get, path, None, true)?;
        self.sub = PolicyWarmupSubPhase::AwaitPolicyBundle(read);
        Ok(request)
    }

    /// Records verified local resume context captured by `read` for downstream
    /// incremental verification and persistence.
    pub(in crate::sync) fn note_resumed(&mut self, read: &mut PolicyRead) {
        let scope = principal_history_scope_id(
            &read.existing_cp.principal_type,
            &read.existing_cp.principal_id,
        );
        let _ = self
            .resumed_contexts
            .insert(scope, std::mem::take(&mut read.local_prefix));
    }

    /// Prepares policy and founder warmup for served projections, forcing a
    /// fresh server read of any group referenced along a path whose folder has
    /// an unsettled `listed_access_level` discrepancy.
    pub(in crate::sync) fn for_served<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        served: &[&Value],
        held: crate::sync::trust::held_people::HeldPeople,
    ) -> Result<Self, SyncError> {
        let mut step = Self::for_projections(deps, served);
        let mut force_ids = tearleads_core::canonical::StringSet::new();
        for projection in served {
            collect_listed_access_group_ids(deps.storage, projection, &mut force_ids)?;
        }
        for id in &force_ids {
            let _ = step.working_policies.remove(id);
        }
        step.force_refresh_ids = force_ids;
        step.held = held;
        step.read_founders_of(deps, served)?;
        Ok(step)
    }

    /// Reads the current policy of each group of `outdated` (forcing a refresh
    /// even if cached), plus any group in `referenced` that the executor does
    /// not yet satisfy (including missing `member_identities` for held signers).
    pub(in crate::sync) fn for_outdated<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        outdated: Vec<ReferencedGroupTarget>,
        referenced: Vec<ReferencedGroupTarget>,
    ) -> Self {
        let force_ids: Vec<String> = outdated
            .iter()
            .map(|target| target.head.principal_id.clone())
            .collect();
        let mut targets = outdated;
        targets.extend(referenced);
        let mut step = Self::for_targets(deps, targets);
        step.force_refresh_ids = force_ids.iter().cloned().collect();
        for id in force_ids {
            let _ = step.working_policies.remove(&id);
        }
        step
    }

    /// Reads the current policy of each group, and stores it with the identities of
    /// its members. The executor keeps only their IDs.
    pub(in crate::sync) fn for_members<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        groups: Vec<ReferencedGroupTarget>,
    ) -> Self {
        Self::for_outdated(deps, groups, Vec::new())
    }

    /// Notes `policy`, which is verified, as the newest that the server has and stages
    /// it for unified SQLite persistence (`principal_policy_bundles`, `principal_history_*`,
    /// and `organization_policy_directories`) so subsequent syncs and Policy History views
    /// hit warm caches instead of re-downloading and re-verifying from genesis.
    pub(in crate::sync) fn keep_served(&mut self, policy: &Value, now_iso: &str) {
        self.staged.note_newest(policy);
        if let Some(row) = row_of(policy, now_iso) {
            let scope = principal_history_scope_id(&row.principal_type, &row.principal_id);
            let force_full_rewrite = self
                .resumed_contexts
                .remove(&scope)
                .is_some_and(|prefix| prefix.is_rejected());
            self.staged.histories.push(StagedPolicyHistory {
                bundle: row,
                force_full_rewrite,
            });
        }
    }
}

pub(in crate::sync) fn resumed_in<'a>(
    contexts: &'a tearleads_core::canonical::StringMap<LocalPrefix>,
    principal_type: &str,
    principal_id: &str,
) -> Option<&'a ResumedVerifiedHistory> {
    let scope = principal_history_scope_id(principal_type, principal_id);
    contexts.get(&scope).and_then(LocalPrefix::resumed)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn verify_group_bundle_core(
    bundle: &Value,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_head: Option<&ExpectedPrincipalHead>,
    existing_cp: &PrincipalPolicyCheckpoint,
    resumed: Option<&ResumedVerifiedHistory>,
    author_uid: &str,
    working_caller: &mut CallerUnwrapKeys,
) -> Result<(i64, String, GroupPrincipalPolicyRef), SyncError> {
    let head = verify_principal_policy_bundle_with_resume(
        bundle,
        signers,
        admins,
        expected_head,
        existing_cp,
        resumed,
    )?;
    let ver_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?;
    let policy_ref = parse_verified_group_policy_ref(bundle, &head.principal_id)?;
    unwrap_current_group_kem_key(bundle, &policy_ref, author_uid, working_caller)?;
    Ok((ver_i64, head.state_hash, policy_ref))
}

fn collect_path_listed_access_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &[Value],
    out: &mut tearleads_core::canonical::StringSet,
) -> Result<(), SyncError> {
    let mut has_listed_access = false;
    for cid in path
        .iter()
        .filter_map(|b| b.pointer("/state/containerId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
    {
        if find_listed_access(storage, cid)?.is_some() {
            has_listed_access = true;
            break;
        }
    }
    if !has_listed_access {
        return Ok(());
    }
    for head in path
        .iter()
        .filter_map(|b| b.pointer("/state/referencedPrincipalHeads")?.as_array())
        .flatten()
    {
        if head.get("principalType").and_then(Value::as_str) == Some("group")
            && let Some(pid) = head.get("principalId").and_then(Value::as_str)
        {
            let _ = out.insert(pid.to_owned());
        }
    }
    Ok(())
}

fn collect_listed_access_group_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
    out: &mut tearleads_core::canonical::StringSet,
) -> Result<(), SyncError> {
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        collect_path_listed_access_groups(storage, path, out)?;
    }
    if let Some(auth_paths) = projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for entry in auth_paths {
            if let Some(path) = entry.get("path").and_then(Value::as_array) {
                collect_path_listed_access_groups(storage, path, out)?;
            }
        }
    }
    Ok(())
}
