//! Whether an organization's member keys should be looked at now.
//!
//! The server's list of members names the epoch of each one's newest key, but it can
//! leave that out, and asking costs a request per member. So an administrator's install
//! asks once a day, when the organization changed, or when it hears of a newer key.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::identity_pins::list_verified_user_ids;
use tearleads_client::repos::key_looks::{
    OrganizationKeyLook, get_organization_key_look, save_organization_key_look,
};
use tearleads_client::repos::org_read_model::{
    OrgDirectoryUserRow, OrgDirectoryUserStatus, load_org_directory_users, load_org_groups,
    load_org_read_model_requester, load_org_read_model_state,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet};

use super::member_key_look::NAMED_BY_SERVER;
use super::shared_org_rotation::KeyLookState;
use super::shared_org_rotation_refusals::encode_key_refusals;
use crate::auth::device_keys::decode_key_epoch_secrets;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::{SyncError, f64_to_u64};

/// How often an organization is looked at that gives no reason to.
pub const LOOK_AT_MEMBER_KEYS_EVERY_MS: i64 = 24 * 60 * 60 * 1000;
/// How long a look counts although the organization has changed since. One that
/// left a refused group does not count then, because the change may have ended the
/// refusal. The keys that it read are kept, see `UnfinishedKeyLook::finish`.
pub(crate) const LOOK_AFTER_CHANGE_EVERY_MS: i64 = 10 * 60 * 1000;

/// What an install knew when it finished a look.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinishedKeyLook {
    /// When the look finished.
    pub at_ms: i64,
    /// The cursor of the organization's read model at that time.
    pub feed_cursor: String,
    /// See [`KeyLookFacts::reasons`].
    pub reasons: StringSet,
    /// The groups that kept their keys, see
    /// [`encode_key_refusals`](super::shared_org_rotation_refusals::encode_key_refusals).
    pub refusals: Vec<Value>,
    /// How many looks in a row ended with a refusal.
    pub refused_times: u32,
}

/// Whether a look starts or goes on now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyLookStart {
    /// It does, and this is what the install knows.
    Due(KeyLookFacts),
    /// It does not. The last one left these groups with their keys.
    NotDue {
        /// See [`FinishedKeyLook::refusals`].
        refusals: Vec<Value>,
    },
}

/// What the decision rests on. Nothing in it costs a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyLookFacts {
    /// The cursor of the organization's read model that the user last applied.
    pub feed_cursor: String,
    /// What this install knows without a request and a look could act on: member
    /// keys that are newer than the ones a group is wrapped for, as
    /// `{userId}:{keyEpoch}`, and after a refusal the members whom it has verified
    /// itself, as `{userId}:verified`.
    ///
    /// An epoch that the server names is `{userId}:named:{keyEpoch}`. It may be
    /// made up, which costs one look. As it is a reason of its own, it cannot pass for
    /// a key that the install learns of later. No key is ever wrapped because of it.
    pub reasons: StringSet,
    /// Whether the organization has somebody besides the user.
    pub has_other_members: bool,
    /// The last look that finished.
    pub last: Option<FinishedKeyLook>,
}

/// How long to wait after the given number of looks that ended with a refusal.
/// Each one doubles the wait, until the daily look is sooner.
fn retry_refused_after_ms(refused_times: u32) -> i64 {
    let doublings = refused_times.saturating_sub(1).min(10);
    (LOOK_AFTER_CHANGE_EVERY_MS << doublings).min(LOOK_AT_MEMBER_KEYS_EVERY_MS)
}

/// Decides whether to look at the organization now.
#[must_use]
pub fn should_look_at_member_keys(facts: &KeyLookFacts, now_ms: i64) -> bool {
    let last = facts.last.as_ref();
    let is_news = |key: &String| last.is_none_or(|last| !last.reasons.contains(key));
    if facts.reasons.iter().any(is_news) {
        return true;
    }
    let refused_times = last.map_or(0, |last| last.refused_times);
    if !facts.has_other_members && refused_times == 0 {
        return false;
    }
    let Some(last) = last else {
        return true;
    };
    // The clock was moved back, so the stored time says nothing.
    if last.at_ms > now_ms {
        return true;
    }
    let age = now_ms.saturating_sub(last.at_ms);
    let changed = last.feed_cursor != facts.feed_cursor;
    let wait = if refused_times > 0 {
        retry_refused_after_ms(refused_times)
    } else {
        LOOK_AT_MEMBER_KEYS_EVERY_MS
    };
    age >= wait || (changed && (refused_times > 0 || age >= LOOK_AFTER_CHANGE_EVERY_MS))
}

/// Reads the facts and decides. Nothing is due for a user who is no administrator
/// of the organization as far as this install knows.
///
/// # Errors
/// Returns [`SyncError`] if local state cannot be read.
pub fn begin_key_look<S: StoragePort + ?Sized>(
    storage: &mut S,
    executor: &DefaultSyncLaneExecutor,
    api_origin: &str,
    organization_id: &str,
    user_id: &str,
    now_ms: i64,
) -> Result<KeyLookStart, SyncError> {
    let Some(facts) = read_facts(storage, executor, api_origin, organization_id, user_id)? else {
        return Ok(KeyLookStart::NotDue {
            refusals: Vec::new(),
        });
    };
    let is_under_way = executor.unfinished_key_look().is_at(organization_id);
    Ok(
        if is_under_way || should_look_at_member_keys(&facts, now_ms) {
            KeyLookStart::Due(facts)
        } else {
            KeyLookStart::NotDue {
                refusals: facts.last.map(|last| last.refusals).unwrap_or_default(),
            }
        },
    )
}

/// Scope identifying the local trust domain, organization, and acting user for a key look.
#[derive(Debug, Clone, Copy)]
pub struct KeyLookScope<'a> {
    /// Trust domain / API origin.
    pub api_origin: &'a str,
    /// Target organization identifier.
    pub organization_id: &'a str,
    /// Acting administrator user identifier.
    pub user_id: &'a str,
}

/// Records the look if it has finished. One that goes on in the next run, or that
/// failed, does not count.
///
/// # Errors
/// Returns [`SyncError`] if local state cannot be written.
pub fn record_finished_key_look<S: StoragePort + ?Sized>(
    storage: &mut S,
    executor: &DefaultSyncLaneExecutor,
    scope: &KeyLookScope<'_>,
    facts: KeyLookFacts,
    state: &KeyLookState,
    now_ms: i64,
) -> Result<(), SyncError> {
    let refusals = match state {
        KeyLookState::Unfinished => return Ok(()),
        KeyLookState::Finished => Vec::new(),
        KeyLookState::Refused(refusals) => encode_key_refusals(refusals),
    };
    let refused_times = if refusals.is_empty() {
        0
    } else {
        facts
            .last
            .map_or(0, |last| last.refused_times)
            .saturating_add(1)
    };
    let mut reasons = facts.reasons;
    if !refusals.is_empty() {
        let members = load_org_directory_users(storage, scope.organization_id)?;
        reasons.extend(known_newer_keys(
            storage,
            executor,
            scope.api_origin,
            scope.organization_id,
            scope.user_id,
            &members,
        )?);
        add_verified_members(storage, scope.api_origin, &members, &mut reasons)?;
    }
    let mut reasons_json = Vec::with_capacity(reasons.len());
    for reason in &reasons {
        reasons_json.push(Value::String(reason.clone()));
    }
    save_organization_key_look(
        storage,
        scope.organization_id,
        scope.user_id,
        &OrganizationKeyLook {
            looked_at_ms: now_ms,
            feed_cursor: facts.feed_cursor,
            reasons_json: Value::Array(reasons_json).to_string(),
            refusals_json: Value::Array(refusals).to_string(),
            refused_times: i64::from(refused_times),
        },
    )?;
    Ok(())
}

fn read_facts<S: StoragePort + ?Sized>(
    storage: &mut S,
    executor: &DefaultSyncLaneExecutor,
    api_origin: &str,
    organization_id: &str,
    user_id: &str,
) -> Result<Option<KeyLookFacts>, SyncError> {
    let Some(requester) = load_org_read_model_requester(storage, organization_id, user_id)? else {
        return Ok(None);
    };
    // The server says this, so it only saves requests. The rotation checks the
    // signed policies.
    if !requester.is_org_admin {
        return Ok(None);
    }
    let members = load_org_directory_users(storage, organization_id)?;
    let has_other_members = members
        .iter()
        .any(|user| user.user_id != user_id && user.status == OrgDirectoryUserStatus::Active);
    let last =
        get_organization_key_look(storage, organization_id, user_id)?.map(|last| FinishedKeyLook {
            at_ms: last.looked_at_ms,
            feed_cursor: last.feed_cursor,
            reasons: read_reasons(&last.reasons_json),
            refusals: read_array(&last.refusals_json),
            refused_times: u32::try_from(last.refused_times).unwrap_or(0),
        });
    let mut reasons = known_newer_keys(
        storage,
        executor,
        api_origin,
        organization_id,
        user_id,
        &members,
    )?;
    if last.as_ref().is_some_and(|last| !last.refusals.is_empty()) {
        add_verified_members(storage, api_origin, &members, &mut reasons)?;
    }
    Ok(Some(KeyLookFacts {
        feed_cursor: requester.applied_cursor,
        reasons,
        has_other_members,
        last,
    }))
}

fn read_array(text: &str) -> Vec<Value> {
    match serde_json::from_str(text) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn read_reasons(text: &str) -> StringSet {
    let mut reasons = StringSet::new();
    for reason in read_array(text) {
        if let Value::String(reason) = reason {
            let _ = reasons.insert(reason);
        }
    }
    reasons
}

/// Adds the members whom this install has verified itself. One it had not verified
/// when somebody was refused is a reason to try again: it may be that member, or
/// an administrator who vouches for them.
fn add_verified_members<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    members: &[OrgDirectoryUserRow],
    reasons: &mut StringSet,
) -> Result<(), SyncError> {
    let verified = list_verified_user_ids(storage, api_origin)?;
    for member in members {
        if verified.contains(&member.user_id) {
            let _ = reasons.insert(format!("{}:verified", member.user_id));
        }
    }
    Ok(())
}

/// Compares the wraps of the cached groups with the user's own keys, with the device
/// chains that this session has verified for other reasons, and with the epochs that the
/// server's list of members names.
fn known_newer_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    executor: &DefaultSyncLaneExecutor,
    api_origin: &str,
    organization_id: &str,
    own_user_id: &str,
    members: &[OrgDirectoryUserRow],
) -> Result<StringSet, SyncError> {
    let own_epoch = get_user_device_enrollment(storage, api_origin, own_user_id)?
        .filter(|row| row.status == DeviceEnrollmentStatus::Enrolled)
        .map(|row| decode_key_epoch_secrets(&row.key_epoch_secrets))
        .transpose()?
        .map_or(0, |secrets| secrets.len() as u64);
    let mut named_epochs = StringMap::new();
    for member in members {
        if let Some(epoch) = member
            .user_key_epoch
            .and_then(|epoch| u64::try_from(epoch).ok())
        {
            let _ = named_epochs.insert(member.user_id.clone(), epoch);
        }
    }
    let mut group_ids: Vec<String> = load_org_groups(storage, organization_id)?
        .into_iter()
        .map(|group| group.group_id)
        .collect();
    // The server's list of groups leaves this one out.
    group_ids.extend(
        load_org_read_model_state(storage, organization_id)?.map(|state| state.member_group_id),
    );
    let mut reasons = StringSet::new();
    for group_id in &group_ids {
        let Some(bundle) = get_current_principal_policy_bundle(storage, "group", group_id)? else {
            continue;
        };
        // An unreadable cache is replaced by the next sync. It is no news.
        let Ok(stored) = serde_json::from_str::<Value>(&bundle.current_member_envelopes_json)
        else {
            continue;
        };
        let envelopes = stored.get("envelopes").unwrap_or(&stored).as_array();
        for envelope in envelopes.into_iter().flatten() {
            let (Some(user_id), Some(wrapped)) = (
                envelope.get("userId").and_then(Value::as_str),
                envelope.get("userKeyEpoch").and_then(Value::as_u64),
            ) else {
                continue;
            };
            let mut current = executor
                .trusted_user_chain_for_org(Some(organization_id), user_id)
                .map(|chain| f64_to_u64(chain.head_key_epoch))
                .transpose()?
                .unwrap_or(0);
            if user_id == own_user_id {
                current = current.max(own_epoch);
            }
            if current > wrapped {
                let _ = reasons.insert(format!("{user_id}:{current}"));
            }
            let named = named_epochs
                .get(user_id)
                .copied()
                .unwrap_or(0)
                .max(executor.hinted_user_key_epoch(user_id).map_or(0, u64::from));
            // Also if the install knows that key: the next session has to read it first.
            if named > wrapped {
                let _ = reasons.insert(format!("{user_id}{NAMED_BY_SERVER}:{named}"));
            }
        }
    }
    Ok(reasons)
}

#[cfg(test)]
#[path = "key_look_hint_tests.rs"]
mod hint_tests;
