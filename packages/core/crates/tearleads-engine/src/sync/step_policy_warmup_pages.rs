//! Reads whole policies for [`super::step_policy_warmup::GroupPolicyWarmupStep`].
//!
//! The server cuts a long history into pages, and the verifier needs all of it.
//! States that this device has verified and stored before are not read again.
//! They are joined with the new ones, and the verifier checks the result like a
//! history that came in one answer.

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
};

use super::executor_principal_signers::ReferencedGroupTarget;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep, PolicyWarmupSubPhase};
use super::verified_read::MAX_VERIFIED_READ_RESTARTS;
use super::{SyncError, is_sha256_hex};

/// The organization page reads no more pages of one history either.
const MAX_POLICY_PAGES: usize = 512;

/// A history that takes more answers than this is stored, so that the next read
/// goes on from it. A shorter one is not, as each version is stored in full.
const MAX_ANSWERS_WITHOUT_STORING: usize = 2;

/// A policy that the server was asked for, and what came of it. None of it is
/// verified.
pub(super) struct PolicyRead {
    pub(super) kind: BundleTargetKind,
    pub(super) existing_cp: PrincipalPolicyCheckpoint,
    path: String,
    /// The states before the current one, from the first.
    states: Vec<Value>,
    /// The current state that all pages belong to, once there is more than one.
    head: Option<String>,
    answers: usize,
    restarts: u8,
}

pub(super) enum PolicyPage {
    /// The policy goes on at this path.
    More(Box<PolicyRead>, String),
    Whole(Box<PolicyRead>, Value),
}

impl PolicyRead {
    pub(super) fn new(kind: BundleTargetKind, existing_cp: PrincipalPolicyCheckpoint) -> Self {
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
            answers: 0,
            restarts: 0,
        }
    }

    /// Adds the next answer.
    pub(super) fn add<S: StoragePort + ?Sized>(
        mut self: Box<Self>,
        storage: &mut S,
        mut page: Value,
    ) -> Result<PolicyPage, SyncError> {
        self.answers += 1;
        let next = page
            .pointer("/historyPage/nextAfterVersion")
            .and_then(Value::as_u64);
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
            let mut stored = stored_states(storage, &self.existing_cp)?;
            stored.truncate(usize::try_from(version - 1).unwrap_or(usize::MAX));
            if next < count(&stored) {
                self.states = stored;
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

/// The states of the policy that this device has stored, from the first.
fn stored_states<S: StoragePort + ?Sized>(
    storage: &mut S,
    of: &PrincipalPolicyCheckpoint,
) -> Result<Vec<Value>, SyncError> {
    let stored =
        get_current_principal_policy_bundle(storage, &of.principal_type, &of.principal_id)?;
    let Some(stored) = stored else {
        return Ok(Vec::new());
    };
    let parse = |raw: &str| serde_json::from_str::<Value>(raw);
    let (Ok(Value::Array(mut states)), Ok(state), Ok(projection), Ok(grants)) = (
        parse(&stored.previous_states_json),
        parse(&stored.current_state_json),
        parse(&stored.current_projection_json),
        parse(&stored.current_grants_json),
    ) else {
        return Ok(Vec::new());
    };
    states.push(crate::json_obj! { "state": state, "projection": projection, "grants": grants });
    Ok(states)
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
    pub(super) fn begin_policy_fetch<P: StepPorts>(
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

    pub(super) fn ask_for_policy<P: StepPorts>(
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

    /// Notes how long the read was that `read` has finished.
    pub(super) fn note_length(&mut self, read: &PolicyRead) {
        let id = &read.existing_cp.principal_id;
        if read.answers > MAX_ANSWERS_WITHOUT_STORING {
            let _ = self.long_reads.insert(id.clone());
        } else {
            let _ = self.long_reads.remove(id);
        }
    }

    /// Reads the current policy of each group, and stores it with the identities of
    /// its members. The executor keeps only their IDs.
    pub(super) fn for_members<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        groups: Vec<ReferencedGroupTarget>,
    ) -> Self {
        let mut step = Self::for_outdated(deps, groups, Vec::new());
        step.stores_all = true;
        step
    }

    /// Stages `policy`, which is verified, if it took long to read, all are stored,
    /// or it tells who founded an organization, so that none is asked for again.
    pub(super) fn keep_if_needed_again(&mut self, policy: &Value, now_iso: &str) {
        if let Some(row) = row_of(policy, now_iso).filter(|row| {
            let id = &row.principal_id;
            let names_founder = row.principal_type == "organization";
            self.long_reads.remove(id)
                || self.stores_all
                || (names_founder && self.founder_reads.need(id))
        }) {
            self.staged.histories.push(row);
        }
    }
}
