//! Unpinned-safe `Members` policy history loader and membership spell scan for
//! [`super::roster_vouching`].

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::keying::device::progress::HeldSigningKey;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_history_bundle::verify_and_build_current_bundle;
use super::policy_history_directory::{directory_in, held_directory};
use super::policy_history_persist::assert_no_checkpoint_rollback;
use super::policy_history_walk::{
    HistoryWalkState, WalkPageContext, checkpoint_to_json, extract_state_hash,
    parse_head_from_state, parse_policy_page, walk_and_verify_page,
};
use super::policy_types::{OrganizationAuthorityDescriptor, PrincipalHeadRef};
pub(super) use super::roster_vouching_cache::{
    StagedAdmissionCache, decode_pin_root_keys, pin_bundle_fingerprint,
};
use super::wire::push_query_param;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::verified_read::is_rollback_refusal;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

const MAX_ROSTER_HISTORY_PAGES: usize = 512;

/// Verified full `Members` policy history loaded strictly in memory.
#[derive(Debug)]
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
) -> Result<OrganizationAuthorityDescriptor, SyncError>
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
    directory_in(payload_ct, organization_id)
}

/// The state that `directory` names for a group.
fn named_state<'a>(directory: &'a OrganizationAuthorityDescriptor, id: &str) -> Option<&'a str> {
    let head = directory.group_heads.iter().find(|h| h.principal_id == id);
    head.map(|head| head.state_hash.as_str())
}

fn has_state(policy: &VerifiedStagedPolicy, hash: Option<&str>) -> bool {
    let states = policy.entries.iter();
    let mut hashes = states.map(|it| it.pointer("/state/stateHash").and_then(Value::as_str));
    hash.is_some() && hashes.any(|it| it == hash)
}

/// Reads the `Members` group of `directory`, the organization's signed policy. The
/// history has to contain the state that the policy names and may go further.
/// `asked_for` only says what to fetch: whoever runs the server chose it, and
/// every state of another history can be signed as well.
#[allow(clippy::too_many_arguments)]
fn read_members<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    directory: &OrganizationAuthorityDescriptor,
    asked_for: Option<&str>,
    external_authority: Option<&Value>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let id = &directory.member_group_id;
    let members = fetch_and_verify_staged_policy(
        storage,
        client,
        cache,
        signers,
        "group",
        id,
        asked_for,
        external_authority,
    )?;
    if !has_state(&members, named_state(directory, id)) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "Members history lacks the state that the organization's policy names",
        )));
    }
    Ok(members)
}

fn check_members_group_id(explicit: Option<&str>, member_group_id: &str) -> Result<(), SyncError> {
    if explicit.is_some_and(|id| id != member_group_id) {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Unauthorized,
            "explicit membersGroupId disagrees with organization authority descriptor",
        )));
    }
    Ok(())
}

/// Reads `Members` again at the state that the organization's newest policy names,
/// with the `Admins` that its states may cite.
fn read_members_again<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    cache: &mut StagedAdmissionCache,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    organization_id: &str,
    explicit: Option<&str>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let directory =
        fetch_staged_org_authority_descriptor(storage, client, cache, signers, organization_id)?;
    check_members_group_id(explicit, &directory.member_group_id)?;
    let admins = fetch_and_verify_staged_policy(
        storage,
        client,
        cache,
        signers,
        "group",
        &directory.admin_group_id,
        named_state(&directory, &directory.admin_group_id),
        None,
    )?;
    let authority = build_external_authority_from_entries(&admins.head, &admins.entries)?;
    read_members(
        storage,
        client,
        cache,
        signers,
        &directory,
        named_state(&directory, &directory.member_group_id),
        Some(&authority),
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
    let directory = match held_directory(storage, organization_id)? {
        Some(held) => held,
        None => fetch_staged_org_authority_descriptor(
            storage,
            client,
            cache,
            &mut signers,
            organization_id,
        )?,
    };
    check_members_group_id(explicit_members_group_id, &directory.member_group_id)?;
    let members = match read_members(
        storage,
        client,
        cache,
        &mut signers,
        &directory,
        explicit_members_state_hash,
        None,
    ) {
        // Another authority can vouch for an entry, and a newer policy can name
        // the state, but neither helps against the checkpoint. A list that is only
        // older than the checkpoint has a state of the history that it belongs to.
        Err(err @ SyncError::Keying(_)) => {
            let listed = explicit_members_state_hash.filter(|_| is_rollback_refusal(&err));
            if contradicts_checkpoint(&err) && listed.is_none() {
                return Err(err);
            }
            let members = read_members_again(
                storage,
                client,
                cache,
                &mut signers,
                organization_id,
                explicit_members_group_id,
            )?;
            if listed.is_some() && !has_state(&members, listed) {
                return Err(err);
            }
            members
        }
        first => first?,
    };
    let current_member_envelopes = members.current_member_envelopes.ok_or_else(|| {
        SyncError::protocol("Members policy history missing currentMemberEnvelopes")
    })?;
    Ok(VerifiedMembersHistory {
        member_group_id: members.head.principal_id.clone(),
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
    let dedup_key = |uid: &str, fp: &str| format!("{}:{uid}:{fp}", uid.len());
    let mut existing: tearleads_core::canonical::StringSet = signers
        .iter()
        .map(|s| dedup_key(&s.user_id, &s.signing_key_fingerprint))
        .collect();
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
        let signer_key = dedup_key(uid, fp);
        if existing.contains(&signer_key) {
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
            let _ = existing.insert(signer_key);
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
