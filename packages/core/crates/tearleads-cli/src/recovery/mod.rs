//! Resilient mid-seed stale-state classification, verified chain/policy/container
//! refresh, and bounded retry helpers shared across `tearleads seed`,
//! co-admin delegated grants, external shares, and `seed-sync-refusals`.

mod refresh;
#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
mod tests_pinning;

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::subsystems::identity::USER_KEY_EPOCH_STALE_ERROR_CODE;
use tearleads_engine::seed::SeedError;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED,
    CODE_CONTAINER_MUTATION_STATE_STALE, missing_projection_signer,
};
use tearleads_engine::sync::recipient_checkpoints::Recipient;

use crate::error::CliError;
use crate::online_sync_keys::untrusted_signer_user_id;

#[cfg(test)]
pub(crate) use self::refresh::refresh_own_user_chain;
pub(crate) use self::refresh::{
    AccountStaleRetry, SessionRefreshContext, pin_known_root_identity,
    pin_registered_member_identities, refresh_session_chains_and_policies,
    refresh_stale_seed_state, resolve_delegated_user_grant_recipient,
    retry_account_on_stale_seed_state,
};

/// Maximum stale-state refresh-and-retry attempts per idempotent seed stage so
/// concurrent device onboarding, policy updates, and container edits converge
/// cleanly across long runs while staying strictly bounded.
pub(crate) const MAX_STALE_SEED_RETRIES: usize = 6;

/// Guard applied to [`SeedStaleRecovery::user_ids`] before retrying.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UserRefreshGate {
    /// Refresh any named user IDs without requiring a prior match or chain advance.
    Any,
    /// Refresh only known user IDs (dropping unknown server-named IDs), while
    /// still running policy/container refresh even if none matched.
    KnownUsersOptional,
    /// Require at least one named user ID to match a known/wrapped user before
    /// retrying (failing closed on server-invented stranger IDs).
    KnownUserOnly,
    /// Require a known user match AND an actual verified chain advance before
    /// retrying (failing closed on forged missing signers).
    KnownUserMustAdvance,
}

/// Classification of a recoverable mid-seed staleness error naming what local
/// verified state must be refreshed before re-running the idempotent stage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SeedStaleRecovery {
    /// Specific user IDs whose verified device chains / key epochs must be refreshed.
    pub(crate) user_ids: Vec<String>,
    /// Gate governing when `user_ids` justify retrying.
    pub(crate) user_gate: UserRefreshGate,
    /// Whether the caller's own device chain and key epochs must be refreshed.
    pub(crate) refresh_own_chain: bool,
    /// Whether organization and group principal policies must be resynced.
    pub(crate) refresh_policies: bool,
    /// Short human-readable description for `--trace` output.
    pub(crate) reason: String,
}

fn inner_sync_error(err: &CliError) -> Option<&SyncError> {
    match err {
        CliError::Seed(SeedError::Sync(sync_err)) | CliError::Sync(sync_err) => Some(sync_err),
        _ => None,
    }
}

fn extract_body_user_ids(body: Option<&Value>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    if let Some(items) = body
        .and_then(|b| b.get("userIds"))
        .and_then(Value::as_array)
    {
        for item in items {
            if let Some(uid) = item.as_str().filter(|s| !s.is_empty())
                && seen.insert(uid.to_owned())
            {
                out.push(uid.to_owned());
            }
        }
    }
    out
}

impl SeedStaleRecovery {
    fn containers(reason: String) -> Self {
        Self {
            user_ids: Vec::new(),
            user_gate: UserRefreshGate::Any,
            refresh_own_chain: false,
            refresh_policies: false,
            reason,
        }
    }

    fn policies(reason: String) -> Self {
        Self {
            refresh_policies: true,
            ..Self::containers(reason)
        }
    }

    fn user(uid: String, user_gate: UserRefreshGate, reason: String) -> Self {
        Self {
            user_ids: vec![uid],
            user_gate,
            ..Self::containers(reason)
        }
    }
}

/// Classifies `err` into a [`SeedStaleRecovery`] plan when it reflects
/// recoverable concurrent state advancement (device pairing, user key-epoch
/// rotation, principal policy commit, container mutation, or newly enrolled
/// device signer), returning `None` for non-stale errors.
#[must_use]
pub(crate) fn classify_seed_stale_error(err: &CliError) -> Option<SeedStaleRecovery> {
    let sync_err = inner_sync_error(err)?;
    match sync_err {
        SyncError::RecipientBehind(Recipient::User(uid)) => Some(SeedStaleRecovery::user(
            uid.clone(),
            UserRefreshGate::Any,
            format!("stale device state for user {uid}"),
        )),
        SyncError::RecipientBehind(Recipient::Group(gid)) => Some(SeedStaleRecovery::policies(
            format!("stale policy state for group {gid}"),
        )),
        SyncError::RecipientBehind(Recipient::Organization(oid)) => Some(
            SeedStaleRecovery::policies(format!("stale policy state for organization {oid}")),
        ),
        SyncError::RecipientBehind(Recipient::CitedGroup(head)) => Some(
            SeedStaleRecovery::policies(format!("stale cited group policy {}", head.principal_id)),
        ),
        SyncError::RecipientBehind(Recipient::Folder(cid)) => Some(SeedStaleRecovery::containers(
            format!("stale container state for {cid}"),
        )),
        SyncError::ContainerKekRepairRequired { container_id } => Some(SeedStaleRecovery {
            refresh_own_chain: true,
            ..SeedStaleRecovery::policies(format!("stale folder key on {container_id}"))
        }),
        SyncError::HttpStatus(http) if http.status == 409 => {
            classify_409_stale_error(http.code.as_deref(), http.body.as_ref())
        }
        other => missing_projection_signer(other)
            .or_else(|| untrusted_signer_user_id(other))
            .map(|uid| {
                SeedStaleRecovery::user(
                    uid.to_owned(),
                    UserRefreshGate::KnownUserMustAdvance,
                    format!("newly enrolled device signer for user {uid}"),
                )
            }),
    }
}

fn classify_409_stale_error(code: Option<&str>, body: Option<&Value>) -> Option<SeedStaleRecovery> {
    match code? {
        USER_KEY_EPOCH_STALE_ERROR_CODE => {
            let user_ids = extract_body_user_ids(body);
            let refresh_own_chain = user_ids.is_empty();
            Some(SeedStaleRecovery {
                user_ids,
                user_gate: if refresh_own_chain {
                    UserRefreshGate::Any
                } else {
                    UserRefreshGate::KnownUserOnly
                },
                refresh_own_chain,
                ..SeedStaleRecovery::policies(
                    "stale user key epoch (409 user_key_epoch_stale)".to_owned(),
                )
            })
        }
        "principal_policy_stale" => Some(SeedStaleRecovery {
            refresh_own_chain: true,
            ..SeedStaleRecovery::policies(
                "stale principal policy (409 principal_policy_stale)".to_owned(),
            )
        }),
        CODE_CARRIED_REKEY_STAGE_STALE => Some(SeedStaleRecovery {
            user_ids: extract_body_user_ids(body),
            user_gate: UserRefreshGate::KnownUsersOptional,
            ..SeedStaleRecovery::policies(
                "stale carried rekey stage (409 carried_rekey_stage_stale)".to_owned(),
            )
        }),
        CODE_CONTAINER_MUTATION_STATE_STALE
        | CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED
        | "document_sync_state_stale" => Some(SeedStaleRecovery::containers(format!(
            "stale container or document state (409 {})",
            code.unwrap_or("conflict")
        ))),
        _ => None,
    }
}

/// Retries `step` up to [`MAX_STALE_SEED_RETRIES`] times when it fails with a
/// recoverable staleness error, invoking `on_stale` to refresh local verified
/// state. If `on_stale` returns `Ok(false)` (nothing known could be advanced),
/// surfaces the original error immediately; if `on_stale` itself encounters a
/// concurrent stale error, retries the refresh against the same retry budget.
pub(crate) fn retry_on_stale_seed_state<Ctx, T>(
    ctx: &mut Ctx,
    mut step: impl FnMut(&mut Ctx) -> Result<T, CliError>,
    mut on_stale: impl FnMut(&mut Ctx, &SeedStaleRecovery, usize) -> Result<bool, CliError>,
) -> Result<T, CliError> {
    let mut attempts = 0_usize;
    loop {
        match step(ctx) {
            Ok(out) => return Ok(out),
            Err(err) => {
                let mut pending = match classify_seed_stale_error(&err) {
                    Some(recovery) if attempts < MAX_STALE_SEED_RETRIES => recovery,
                    _ => return Err(err),
                };
                let mut last_err = err;
                loop {
                    attempts += 1;
                    match on_stale(ctx, &pending, attempts) {
                        Ok(true) => break,
                        Ok(false) => return Err(last_err),
                        Err(refresh_err) => match classify_seed_stale_error(&refresh_err) {
                            Some(next) if attempts < MAX_STALE_SEED_RETRIES => {
                                pending = next;
                                last_err = refresh_err;
                            }
                            _ => return Err(refresh_err),
                        },
                    }
                }
            }
        }
    }
}
