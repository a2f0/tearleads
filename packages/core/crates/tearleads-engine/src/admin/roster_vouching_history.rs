//! Unpinned-safe `Members` policy history loader and membership spell scan for
//! [`super::roster_vouching`].

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_history_bundle::verify_and_build_current_bundle;
use super::policy_history_persist::assert_no_checkpoint_rollback;
use super::policy_history_walk::{
    HistoryWalkState, WalkPageContext, checkpoint_to_json, extract_state_hash,
    parse_head_from_state, parse_policy_page, walk_and_verify_page,
};
use super::policy_types::{PrincipalHeadRef, parse_organization_authority_descriptor};
pub(super) use super::roster_vouching_cache::{
    StagedAdmissionCache, decode_pin_root_keys, pin_bundle_fingerprint,
};
use super::wire::push_query_param;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::is_rollback_refusal;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

const MAX_ROSTER_HISTORY_PAGES: usize = 512;

/// Verified full `Members` policy history loaded strictly in memory.
pub(super) struct VerifiedMembersHistory {
    pub(super) member_group_id: String,
    pub(super) head: PrincipalHeadRef,
    pub(super) entries: Vec<Value>,
    pub(super) current_projection: Value,
    pub(super) current_member_envelopes: Value,
}

struct VerifiedStagedPolicy {
    head: PrincipalHeadRef,
    entries: Vec<Value>,
    current_projection: Value,
    current_payload: Option<Value>,
    current_member_envelopes: Option<Value>,
}

fn fetch_staged_org_authority_descriptor<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    organization_id: &str,
) -> Result<super::policy_types::OrganizationAuthorityDescriptor, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let org_policy = fetch_and_verify_staged_policy(
        storage,
        client,
        cache,
        signers,
        "organization",
        organization_id,
        None,
        None,
    )?;
    let payload_ct = org_policy
        .current_payload
        .as_ref()
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("org policy missing currentPayload.ciphertext"))?;
    parse_organization_authority_descriptor(payload_ct)
}

#[allow(clippy::too_many_arguments)]
fn load_staged_admins_external_authority<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    admin_group_id: Option<&str>,
    member_group_id: &str,
    admins_pin: Option<&str>,
) -> Result<Option<Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(agid) = admin_group_id.filter(|id| *id != member_group_id) else {
        return Ok(None);
    };
    let admins = fetch_and_verify_staged_policy(
        storage, client, cache, signers, "group", agid, admins_pin, None,
    )?;
    Ok(Some(build_external_authority_from_entries(
        &admins.head,
        &admins.entries,
    )?))
}

#[allow(clippy::too_many_arguments)]
fn retry_members_with_org_admins_authority<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    organization_id: &str,
    member_group_id: &str,
    members_pin: Option<&str>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let desc =
        fetch_staged_org_authority_descriptor(storage, client, cache, signers, organization_id)?;
    if desc.member_group_id != member_group_id {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Unauthorized,
            "explicit membersGroupId disagrees with organization authority descriptor",
        )));
    }
    let admins_hash = desc
        .group_heads
        .iter()
        .find(|h| h.principal_id == desc.admin_group_id)
        .map(|h| h.state_hash.clone());
    let fallback_ext = load_staged_admins_external_authority(
        storage,
        client,
        cache,
        signers,
        Some(desc.admin_group_id.as_str()),
        member_group_id,
        admins_hash.as_deref(),
    )?;
    fetch_and_verify_staged_policy(
        storage,
        client,
        cache,
        signers,
        "group",
        member_group_id,
        members_pin,
        fallback_ext.as_ref(),
    )
}

/// Resolves and cryptographically verifies the organization's `Members` group
/// history (including `Admins` external authority when needed) using staged
/// signers without writing checkpoints or pins to SQLite.
#[allow(clippy::too_many_arguments)]
pub(super) fn load_verified_members_history<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    organization_id: &str,
    explicit_members_group_id: Option<&str>,
    explicit_members_state_hash: Option<&str>,
    seed_signers: &[PrincipalPolicySignerKey],
) -> Result<VerifiedMembersHistory, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    validate_path_segment(organization_id, "organizationId")?;
    let mut signers = seed_signers.to_vec();
    let (member_group_id, members_pin, admin_group_id, admins_pin) =
        if let Some(mgid) = explicit_members_group_id {
            validate_path_segment(mgid, "membersGroupId")?;
            (
                mgid.to_owned(),
                explicit_members_state_hash.map(str::to_owned),
                None,
                None,
            )
        } else {
            let desc = fetch_staged_org_authority_descriptor(
                storage,
                client,
                cache,
                &mut signers,
                organization_id,
            )?;
            let find_head = |pid: &str| {
                desc.group_heads
                    .iter()
                    .find(|h| h.principal_id == pid)
                    .map(|h| h.state_hash.clone())
            };
            let members_hash = explicit_members_state_hash
                .map(str::to_owned)
                .or_else(|| find_head(&desc.member_group_id));
            let admins_hash = find_head(&desc.admin_group_id);
            (
                desc.member_group_id,
                members_hash,
                Some(desc.admin_group_id),
                admins_hash,
            )
        };
    let ext_authority = load_staged_admins_external_authority(
        storage,
        client,
        cache,
        &mut signers,
        admin_group_id.as_deref(),
        &member_group_id,
        admins_pin.as_deref(),
    )?;
    let members = match fetch_and_verify_staged_policy(
        storage,
        client,
        cache,
        &mut signers,
        "group",
        &member_group_id,
        members_pin.as_deref(),
        ext_authority.as_ref(),
    ) {
        Ok(verified) => verified,
        // Another authority can vouch for an entry, but not against the checkpoint.
        Err(err @ SyncError::Keying(_))
            if ext_authority.is_none() && !contradicts_checkpoint(&err) =>
        {
            retry_members_with_org_admins_authority(
                storage,
                client,
                cache,
                &mut signers,
                organization_id,
                &member_group_id,
                members_pin.as_deref(),
            )?
        }
        Err(err) => return Err(err),
    };
    let current_member_envelopes = members.current_member_envelopes.ok_or_else(|| {
        SyncError::protocol("Members policy history missing currentMemberEnvelopes")
    })?;
    Ok(VerifiedMembersHistory {
        member_group_id,
        head: members.head,
        entries: members.entries,
        current_projection: members.current_projection,
        current_member_envelopes,
    })
}

const fn contradicts_checkpoint(err: &SyncError) -> bool {
    is_rollback_refusal(err)
        || matches!(
            err,
            SyncError::Keying(KeyingRefusal {
                kind: KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation),
                ..
            })
        )
}

#[allow(clippy::too_many_arguments)]
fn fetch_and_verify_staged_policy<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    principal_type: &str,
    principal_id: &str,
    pinned_state_hash: Option<&str>,
    external_authority: Option<&Value>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(hash) = pinned_state_hash
        && !is_sha256_hex(hash)
    {
        return Err(SyncError::protocol("pinned stateHash must be 64-hex"));
    }
    let checkpoint = get_principal_policy_checkpoint(storage, principal_type, principal_id)?;
    let cp_json = checkpoint
        .as_ref()
        .and_then(|cp| checkpoint_to_json(&cp.pin));
    let mut walk = HistoryWalkState::new();
    let mut after_version: u64 = 0;
    let mut active_pin = pinned_state_hash.map(str::to_owned);

    for _ in 0..MAX_ROSTER_HISTORY_PAGES {
        let mut path = format!("/principals/{principal_type}/{principal_id}/policy");
        if let Some(pin) = active_pin.as_deref() {
            push_query_param(&mut path, "stateHash", pin);
            push_query_param(&mut path, "afterVersion", &after_version.to_string());
        }
        let body = client.get_json(&path, true)?;
        let slice = parse_policy_page(&body, after_version, None)?;
        let page_hash = extract_state_hash(&slice.current_state)?;
        if let Some(expected) = active_pin.as_deref() {
            if expected != page_hash {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "principal history stateHash mismatch: expected {expected}, got {page_hash}"
                    ),
                )));
            }
        } else {
            active_pin = Some(page_hash);
        }
        populate_staged_signers_for_entries(storage, client, cache, signers, &slice.entries)?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type,
                principal_id,
                signers,
                external_authority,
                expected_references: &[],
                checkpoint_json: cp_json.as_ref(),
                more: slice.next_after_version.is_some(),
            },
        )?;
        match slice.next_after_version {
            Some(next) if next > after_version => after_version = next,
            Some(_) => {
                return Err(SyncError::protocol(
                    "principal history cursor did not advance",
                ));
            }
            None => {
                let _ = verify_and_build_current_bundle(
                    &slice.current_state,
                    &slice.current_projection,
                    &slice.current_grants,
                    slice.current_payload.as_ref(),
                    slice.current_member_envelopes.as_ref(),
                )?;
                let head = parse_head_from_state(&slice.current_state)?;
                // The walk only compares the checkpoint with a state of the same
                // version, so a head from before it must be refused here.
                if let Some(checkpoint) = &checkpoint {
                    assert_no_checkpoint_rollback(&head, &checkpoint.pin)?;
                }
                let entries = walk.leaf_entries.into_iter().map(|(_, e)| e).collect();
                return Ok(VerifiedStagedPolicy {
                    head,
                    entries,
                    current_projection: slice.current_projection,
                    current_payload: slice.current_payload,
                    current_member_envelopes: slice.current_member_envelopes,
                });
            }
        }
    }
    Err(SyncError::protocol(
        "principal policy history exceeded maximum page cap",
    ))
}

fn populate_staged_signers_for_entries<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    entries: &[Value],
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let mut existing: BTreeSet<(String, String)> = tearleads_core::canonical::collect_btree_set(
        signers
            .iter()
            .map(|s| (s.user_id.clone(), s.signing_key_fingerprint.clone())),
    );
    for entry in entries {
        let Some(state) = entry.get("state") else {
            continue;
        };
        let (Some(uid), Some(dev_id), Some(fp)) = (
            state.get("signerUserId").and_then(Value::as_str),
            state.get("signerDeviceId").and_then(Value::as_str),
            state
                .get("signerUserKeyFingerprint")
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        if existing.contains(&(uid.to_owned(), fp.to_owned())) {
            continue;
        }
        let Some(pin) = cache.load_pin(storage, client, uid)? else {
            continue;
        };
        let maybe_pk = match parse_artifact_signer(dev_id) {
            ArtifactSigner::Root if pin.signing_key_fingerprint == fp => {
                decode_pin_root_keys(&pin).ok().map(|(sig, _)| sig)
            }
            ArtifactSigner::Device {
                device_id,
                state_hash,
            } => cache
                .load_chain(storage, client, uid, &pin)?
                .and_then(|sc| {
                    let resolved = sc.history.resolve_signer(state_hash, device_id, fp).ok()?;
                    match sc.chain.devices.get(resolved.device)?.signing_public_key {
                        HeldSigningKey::Bytes(ref bytes) => Some(bytes.clone()),
                        _ => None,
                    }
                }),
            ArtifactSigner::Root => None,
        };
        if let Some(pk) = maybe_pk {
            let _ = existing.insert((uid.to_owned(), fp.to_owned()));
            signers.push(PrincipalPolicySignerKey {
                user_id: uid.to_owned(),
                signing_key_fingerprint: fp.to_owned(),
                signing_public_key: pk,
            });
        }
    }
    Ok(())
}

fn build_external_authority_from_entries(
    head: &PrincipalHeadRef,
    entries: &[Value],
) -> Result<Value, SyncError> {
    let mut states = Vec::with_capacity(entries.len());
    for entry in entries {
        let st = entry
            .get("state")
            .ok_or_else(|| SyncError::protocol("authority entry missing state"))?;
        let proj = entry
            .get("projection")
            .ok_or_else(|| SyncError::protocol("authority entry missing projection"))?;
        let entry_head = parse_head_from_state(st)?;
        states.push(json!({
            "head": entry_head.to_json(),
            "projection": proj,
        }));
    }
    Ok(json!({
        "currentHead": head.to_json(),
        "states": states,
    }))
}

/// Scans ascending `entries` backwards from `at_version` for the earliest state
/// of `user_id`'s contiguous membership spell.
pub(super) fn membership_start<'a>(
    entries: &'a [Value],
    user_id: &str,
    at_version: u64,
    current: bool,
) -> Option<&'a Value> {
    let mut start: Option<&'a Value> = None;
    for entry in entries.iter().rev() {
        let ver = entry.pointer("/state/version").and_then(Value::as_u64)?;
        if ver > at_version {
            continue;
        }
        let is_member = entry
            .get("projection")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
            });
        if !is_member {
            if start.is_some() || current {
                return start;
            }
            continue;
        }
        start = Some(entry);
        if ver == 1 {
            return start;
        }
    }
    start
}

pub(super) fn req_state_field<'a>(state: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    state
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("state missing non-empty string field {field}")))
}
