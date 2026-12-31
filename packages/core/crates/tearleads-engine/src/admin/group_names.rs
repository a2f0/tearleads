//! Reads the names of an organization's custom groups out of their signed policies.
//!
//! The policy itself says which container's key seals the name. So the server has no
//! say in that, and nothing here trusts what it answers about the container: the keys
//! that come out open the name, or they do not.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::group_names::{
    StoredGroupName, UnreadGroupName, list_group_names, save_group_name,
};
use tearleads_client::repos::org_read_model::load_org_read_model_state;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::group_metadata::{GroupNameFailure, open_group_name};
use super::group_name_schedule::NameMiss;
use super::policy_history::parse::HistoryEntriesRef;
use super::policy_history_directory::{GroupHistory, GroupHistoryReadStep, GroupRole};
use super::policy_history_step::{PolicyHistoryRead, PolicyHistorySource};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::query_single_container_projection;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::root_founders::NEEDS_TWO_FACTORS;
use crate::sync::step_projection_checkpoints::keying_incident_code;
use crate::sync::verified_read::run_verified_read;

/// One group may have a fault of its own. If two fail, the rest would as well, and a
/// fault of the server costs no more requests for many groups than for a few.
const MISSES_PER_PASS: usize = 2;

/// The keys of a container by key epoch.
pub type ContainerKeys = StringMap<Zeroizing<[u8; 32]>>;

/// Whose group names a pass reads, and as whom.
#[derive(Debug)]
pub struct GroupNamesRead<'a> {
    /// The organization.
    pub organization_id: &'a str,
    /// Keys of signers that this device trusts already.
    pub signers: Vec<PrincipalPolicySignerKey>,
    /// Time of the pass.
    pub now_iso: &'a str,
    /// The same as epoch milliseconds.
    pub now_epoch_ms: i64,
}

/// What a pass did.
#[derive(Debug, Default)]
pub struct GroupNamesReport {
    /// How many names it stored, with those that nobody can read.
    pub stored: usize,
    /// The names that it did not read, and why.
    pub missed: Vec<(UnreadGroupName, NameMiss)>,
    /// The refusals to record, and the group that each is about.
    pub refusals: Vec<(String, SyncError)>,
    /// Whether it may have stored policies, and moved their checkpoints with that.
    pub kept_policies: bool,
}

impl GroupNamesReport {
    /// Keeps why a name was not read, if that is to be recorded. No later pass comes across a
    /// false policy, so each is kept, but only once if several groups depend on it, as on that
    /// of Admins. Anything else comes again, and may well have the same cause for every group,
    /// so one of those is enough.
    fn keep_refusal(&mut self, group_id: &str, err: SyncError) {
        let cause = false_group(&err);
        let mut kept = self.refusals.iter();
        let is_new = kept.all(|(_, kept)| false_group(kept) != cause);
        if is_new && (keying_incident_code(&err).is_some() || err.is_transparency_violation()) {
            self.refusals.push((group_id.to_owned(), err));
        }
    }
}

/// The group of which this device holds a false policy.
fn false_group(err: &SyncError) -> Option<&str> {
    match err {
        SyncError::Repo(RepoError::FalseGroupPolicy(false_group)) => Some(&false_group.group_id),
        _ => None,
    }
}

/// Reads `names` and stores each as soon as it has it. A pass that lacks an answer
/// ends there, and has changed nothing for the name it was at.
///
/// `open_container` opens the keys of the container that a projection ends at, with
/// those of the user and of the groups whose policies are stored.
///
/// # Errors
/// Returns [`SyncError`] if storage fails.
pub fn read_group_names<S, H, K, O>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    read: &GroupNamesRead<'_>,
    names: &[UnreadGroupName],
    open_container: O,
) -> Result<GroupNamesReport, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    O: FnMut(&mut S, &Value) -> Result<ContainerKeys, SyncError>,
{
    let mut report = GroupNamesReport::default();
    if names.is_empty() {
        return Ok(report);
    }
    let mut pass = Pass {
        client,
        read,
        stored: list_group_names(storage, read.organization_id)?,
        open_container,
        containers: StringMap::new(),
        has_read_members: false,
    };
    let mut misses = 0;
    for group in names {
        if misses >= MISSES_PER_PASS {
            report.missed.push((group.clone(), NameMiss::Postponed));
            continue;
        }
        let name = match pass.read_name(storage, group)? {
            Ok(name) => Some(name),
            Err(GroupNameFailure::Unreadable(_)) => None,
            Err(GroupNameFailure::Missing(err)) => {
                let miss = miss_of(&err);
                match (&err, miss) {
                    // Without a connection the others get no answer either.
                    (SyncError::Port(_), _) => misses = MISSES_PER_PASS,
                    (_, NameMiss::Missed) => misses += 1,
                    _ => {}
                }
                report.kept_policies |= !matches!(err, SyncError::Port(_));
                report.missed.push((group.clone(), miss));
                report.keep_refusal(&group.group_id, err);
                continue;
            }
        };
        save_group_name(storage, read.organization_id, group, name.as_deref())?;
        report.stored += 1;
        report.kept_policies = true;
    }
    Ok(report)
}

fn miss_of(err: &SyncError) -> NameMiss {
    match err {
        // The user can turn that on at any time.
        SyncError::HttpStatus(http) if http.code.as_deref() == Some(NEEDS_TWO_FACTORS) => {
            NameMiss::Missed
        }
        SyncError::HttpStatus(http) if matches!(http.status, 403 | 404 | 410) => NameMiss::Refused,
        SyncError::Repo(RepoError::FalseGroupPolicy(_)) => NameMiss::Refused,
        _ => NameMiss::Missed,
    }
}

/// Whether the state `old` among the verified `entries` of a group sealed the same name as
/// `new`. A change of the members or of their rights leaves the name as it was sealed.
fn seals_the_same(entries: HistoryEntriesRef<'_>, old: &str, new: &str) -> bool {
    let sealed_in = |state_hash: &str| {
        let mut states = entries.as_slice().iter().map(|entry| &entry["state"]);
        let state = states.find(|state| state["stateHash"] == state_hash)?;
        state["payloadCiphertextHash"].as_str()
    };
    sealed_in(old).is_some_and(|sealed| sealed_in(new) == Some(sealed))
}

struct Pass<'a, 'c, H: HttpPort + ?Sized, K: ClockPort + ?Sized, O> {
    client: &'a mut SyncHttpClient<'c, H, K>,
    read: &'a GroupNamesRead<'a>,
    /// What this device has read out of earlier states.
    stored: Vec<StoredGroupName>,
    open_container: O,
    /// The containers that seal names, as the server has them. Nothing verified them.
    containers: StringMap<Value>,
    has_read_members: bool,
}

impl<H, K, O> Pass<'_, '_, H, K, O>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    /// Reads the name of `group`. Undoes what it stored if an answer is missing, since
    /// the pass then runs again from here, with that answer.
    fn read_name<S>(
        &mut self,
        storage: &mut S,
        group: &UnreadGroupName,
    ) -> Result<Result<String, GroupNameFailure>, SyncError>
    where
        S: StoragePort + ?Sized,
        O: FnMut(&mut S, &Value) -> Result<ContainerKeys, SyncError>,
    {
        let mut unanswered = None;
        let result = run_in_savepoint(storage, "read_group_name", |tx| {
            match self.try_read_name(tx, group) {
                Err(GroupNameFailure::Missing(err @ SyncError::Port(_))) => {
                    unanswered = Some(err);
                    Err(RepoError::InvalidInput("an answer is missing".to_owned()))
                }
                result => Ok(result),
            }
        });
        match (result, unanswered) {
            (Err(RepoError::InvalidInput(_)), Some(err)) => Ok(Err(GroupNameFailure::Missing(err))),
            (result, _) => Ok(result?),
        }
    }

    fn try_read_name<S>(
        &mut self,
        storage: &mut S,
        group: &UnreadGroupName,
    ) -> Result<String, GroupNameFailure>
    where
        S: StoragePort + ?Sized,
        O: FnMut(&mut S, &Value) -> Result<ContainerKeys, SyncError>,
    {
        let missing = GroupNameFailure::Missing;
        let policy = self.read_policy(storage, &group.group_id, &group.state_hash);
        let policy = policy.map_err(missing)?;
        if let Some(name) = self.name_as_before(&group.group_id, &policy) {
            return Ok(name);
        }
        match self.open(storage, &policy) {
            Err(GroupNameFailure::Missing(SyncError::ContainerKekTargetUnreachable { .. }))
                if !self.has_read_members => {}
            opened => return opened,
        }
        // A device that has not synced yet opens the container only once it has read
        // Members, which everyone in the organization is in.
        self.has_read_members = true;
        let directory = load_org_read_model_state(storage, self.read.organization_id);
        if let Some(directory) = directory.map_err(|err| missing(err.into()))? {
            let (id, state_hash) = (directory.member_group_id, directory.member_group_state_hash);
            // Its failure is not the group's: what opens next says what is missing.
            if let Err(err @ SyncError::Port(_)) = self.read_policy(storage, &id, &state_hash) {
                return Err(missing(err));
            }
        }
        self.open(storage, &policy)
    }

    /// The name that this device has read before, if the group still has it. Nobody has to
    /// open it again then.
    fn name_as_before(&self, group_id: &str, policy: &GroupHistory) -> Option<String> {
        let stored = self.stored.iter().find(|it| it.group_id == group_id)?;
        let GroupHistory { role, summary } = policy;
        let is_same = *role == GroupRole::Custom
            && seals_the_same(
                HistoryEntriesRef::from_entries(&summary.entries),
                &stored.state_hash,
                &summary.head.state_hash,
            );
        stored.name.clone().filter(|_| is_same)
    }

    fn read_policy<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        group_id: &str,
        state_hash: &str,
    ) -> Result<GroupHistory, SyncError> {
        let mut step = GroupHistoryReadStep::new(PolicyHistoryRead {
            organization_id: self.read.organization_id.to_owned(),
            principal_type: "group".to_owned(),
            principal_id: group_id.to_owned(),
            source: PolicyHistorySource::pinned(state_hash),
            signers: self.read.signers.clone(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: self.read.now_epoch_ms,
        })
        .with_transparency_manifest(self.client.transparency_manifest().cloned());
        run_verified_read(&mut step, storage, self.client, self.read.now_iso)
    }

    fn open<S>(
        &mut self,
        storage: &mut S,
        policy: &GroupHistory,
    ) -> Result<String, GroupNameFailure>
    where
        S: StoragePort + ?Sized,
        O: FnMut(&mut S, &Value) -> Result<ContainerKeys, SyncError>,
    {
        open_group_name(
            &PureRustBulkCrypto,
            &policy.summary,
            self.read.organization_id,
            policy.role,
            |container_id| {
                if let Some(held) = self.containers.get(container_id) {
                    return (self.open_container)(storage, held);
                }
                let held = &mut HeldProjectionCitations::default();
                let found =
                    query_single_container_projection(storage, self.client, held, container_id)?;
                let keys = (self.open_container)(storage, &found);
                let _ = self.containers.insert(container_id.to_owned(), found);
                keys
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

    use super::*;

    #[test]
    fn only_a_name_that_was_sealed_once_is_the_same() {
        let state = |hash: &str, sealed: &str| {
            let state = crate::json_obj! { "stateHash": hash, "payloadCiphertextHash": sealed };
            crate::json_obj! { "state": state }
        };
        let entries = [
            state("1", "Family"),
            state("2", "Family"),
            state("3", "Work"),
        ];
        let entries = HistoryEntriesRef::from_entries(&entries);
        assert!(seals_the_same(entries, "1", "2"));
        for (old, new) in [
            ("1", "3"),
            ("2", "3"),
            ("unknown", "3"),
            ("unknown", "none"),
        ] {
            assert!(!seals_the_same(entries, old, new), "{old} {new}");
        }
    }

    #[test]
    fn every_false_policy_is_kept_and_one_other_refusal() {
        let outdated = || {
            let code = KeyingVerificationCode::Rollback;
            SyncError::Keying(KeyingRefusal::verification(code, "older"))
        };
        let is_false = |group_id: &str| {
            SyncError::Repo(RepoError::false_group_policy(
                "org".to_owned(),
                group_id.to_owned(),
            ))
        };
        let hidden = || SyncError::protocol("no signature is wrong");
        let kept = |found: Vec<(&str, SyncError)>| {
            let mut report = GroupNamesReport::default();
            for (id, err) in found {
                report.keep_refusal(id, err);
            }
            let kept = report.refusals.into_iter().map(|(id, _)| id);
            kept.collect::<Vec<_>>()
        };
        let others_first = vec![
            ("hidden", hidden()),
            ("outdated", outdated()),
            ("outdated too", outdated()),
            ("false", is_false("false")),
            ("depends", is_false("admins")),
            ("depends too", is_false("admins")),
        ];
        assert_eq!(kept(others_first), ["outdated", "false", "depends"]);
        let false_first = vec![
            ("false", is_false("false")),
            ("hidden", hidden()),
            ("outdated", outdated()),
            ("outdated too", outdated()),
        ];
        assert_eq!(kept(false_first), ["false", "outdated"]);
    }
}
