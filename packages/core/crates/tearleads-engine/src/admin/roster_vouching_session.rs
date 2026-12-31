//! Verified staged policy wrappers, history walker, and admission env for
//! [`super::roster_vouching`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::http::AdminHttpClient;
use super::policy_history::authority_states_of;
use super::policy_history_bundle::verify_and_build_current_bundle;
use super::policy_history_persist::assert_no_checkpoint_rollback;
use super::policy_history_walk::{
    HistoryWalkState, VerifiedPageSlice, WalkPageContext, checkpoint_to_json, extract_state_hash,
    parse_head_from_state, parse_policy_page, walk_and_verify_page,
};
use super::policy_types::PrincipalHeadRef;
use super::roster_vouching_cache::{StagedAdmissionCache, populate_staged_signers_for_entries};
pub(super) use super::roster_vouching_history::{RosterVouching, record_refused_user};
use super::wire::push_query_param;
use crate::sync::principal_sync::{
    PrincipalPolicySignerKey, verify_principal_member_envelopes_response,
};
use crate::sync::{SyncError, is_sha256_hex};

const MAX_ROSTER_HISTORY_PAGES: usize = 512;

/// Mutable I/O and staged-cache handles threaded through roster admission flows.
pub(super) struct RosterAdmissionEnv<'a, 'c, S: ?Sized, H: HttpPort + ?Sized, K: ClockPort + ?Sized>
{
    pub(super) storage: &'a mut S,
    pub(super) client: &'a mut AdminHttpClient<'c, H, K>,
    pub(super) cache: &'a mut StagedAdmissionCache,
}

/// Query parameters for fetching and cryptographically walking one staged policy.
pub(super) struct StagedPolicyQuery<'a> {
    pub(super) principal_type: &'a str,
    pub(super) principal_id: &'a str,
    pub(super) pinned_state_hash: Option<&'a str>,
    pub(super) external_authority: Option<&'a VerifiedExternalAuthority>,
}

/// One cryptographically verified entry from a staged principal policy history walk.
#[derive(Debug)]
#[repr(transparent)]
pub(super) struct VerifiedPolicyEntry(Value);

impl VerifiedPolicyEntry {
    pub(super) fn state(&self) -> Result<VerifiedPolicyState<'_>, SyncError> {
        self.0
            .get("state")
            .map(VerifiedPolicyState)
            .ok_or_else(|| SyncError::protocol("verified Members entry missing state"))
    }

    pub(super) fn state_opt(&self) -> Option<VerifiedPolicyState<'_>> {
        self.0.get("state").map(VerifiedPolicyState)
    }

    pub(super) fn projection(&self) -> Result<VerifiedPolicyProjectionRef<'_>, SyncError> {
        self.0
            .get("projection")
            .map(VerifiedPolicyProjectionRef)
            .ok_or_else(|| SyncError::protocol("verified Members entry missing projection"))
    }

    pub(super) fn projection_opt(&self) -> Option<VerifiedPolicyProjectionRef<'_>> {
        self.0.get("projection").map(VerifiedPolicyProjectionRef)
    }
}

/// Borrowed view of the signed `state` object inside a [`VerifiedPolicyEntry`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct VerifiedPolicyState<'a>(&'a Value);

impl<'a> VerifiedPolicyState<'a> {
    fn req_field(self, field: &str) -> Result<&'a str, SyncError> {
        self.0
            .get(field)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                SyncError::Protocol(format!("state missing non-empty string field {field}"))
            })
    }

    pub(super) fn version(self) -> Result<u64, SyncError> {
        self.0
            .get("version")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("verified Members entry missing version"))
    }

    pub(super) fn version_opt(self) -> Option<u64> {
        self.0.get("version").and_then(Value::as_u64)
    }

    pub(super) fn key_epoch(self) -> Result<u64, SyncError> {
        self.0
            .get("keyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("Members state missing keyEpoch"))
    }

    pub(super) fn key_epoch_opt(self) -> Option<u64> {
        self.0.get("keyEpoch").and_then(Value::as_u64)
    }

    pub(super) fn state_hash(self) -> Result<&'a str, SyncError> {
        self.req_field("stateHash")
    }

    pub(super) fn state_hash_opt(self) -> Option<&'a str> {
        self.0.get("stateHash").and_then(Value::as_str)
    }

    pub(super) fn key_fingerprint_opt(self) -> Option<&'a str> {
        self.0.get("keyFingerprint").and_then(Value::as_str)
    }

    pub(super) fn signer_user_id(self) -> Result<&'a str, SyncError> {
        self.req_field("signerUserId")
    }

    pub(super) fn signer_user_id_opt(self) -> Option<&'a str> {
        self.0.get("signerUserId").and_then(Value::as_str)
    }

    pub(super) fn signer_device_id(self) -> Result<&'a str, SyncError> {
        self.req_field("signerDeviceId")
    }

    pub(super) fn signer_user_key_fingerprint(self) -> Result<&'a str, SyncError> {
        self.req_field("signerUserKeyFingerprint")
    }

    pub(super) fn signer_user_key_fingerprint_opt(self) -> Option<&'a str> {
        self.0
            .get("signerUserKeyFingerprint")
            .and_then(Value::as_str)
    }

    pub(super) fn member_envelopes_root(self) -> Result<&'a str, SyncError> {
        self.req_field("memberEnvelopesRoot")
    }

    pub(super) fn external_authority_ref(self) -> Option<(Option<&'a str>, Option<u64>)> {
        let ea = self.0.get("externalAuthority").filter(|v| v.is_object())?;
        Some((
            ea.get("stateHash").and_then(Value::as_str),
            ea.get("version").and_then(Value::as_u64),
        ))
    }
}

/// Owned cryptographically verified projection from a staged policy load.
#[derive(Debug)]
#[repr(transparent)]
pub(super) struct VerifiedPolicyProjection(Value);

impl VerifiedPolicyProjection {
    pub(super) const fn as_ref(&self) -> VerifiedPolicyProjectionRef<'_> {
        VerifiedPolicyProjectionRef(&self.0)
    }
}

/// Borrowed view of a verified principal policy projection array.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct VerifiedPolicyProjectionRef<'a>(&'a Value);

impl<'a> VerifiedPolicyProjectionRef<'a> {
    pub(super) fn find_member(self, user_id: &str) -> Option<VerifiedProjectionMember<'a>> {
        self.0
            .as_array()?
            .iter()
            .find(|m| m.get("userId").and_then(Value::as_str) == Some(user_id))
            .map(VerifiedProjectionMember)
    }

    fn as_array(self) -> Result<&'a [Value], SyncError> {
        self.0
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| SyncError::protocol("Members projection is not an array"))
    }
}

/// Borrowed member entry inside a [`VerifiedPolicyProjectionRef`].
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub(super) struct VerifiedProjectionMember<'a>(&'a Value);

impl<'a> VerifiedProjectionMember<'a> {
    pub(super) fn identity_bundle_fingerprint(self) -> Option<&'a str> {
        self.0
            .get("identityBundleFingerprint")
            .and_then(Value::as_str)
    }
}

/// Verified external authority JSON built strictly from a verified `Admins` staged policy.
#[derive(Debug)]
#[repr(transparent)]
pub(super) struct VerifiedExternalAuthority(Value);

impl VerifiedExternalAuthority {
    pub(super) const fn as_value(&self) -> &Value {
        &self.0
    }

    pub(super) fn projections(&self) -> impl Iterator<Item = VerifiedPolicyProjectionRef<'_>> {
        self.0
            .get("states")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|state| state.get("projection"))
            .map(VerifiedPolicyProjectionRef)
    }

    pub(super) fn projection_for_head(
        &self,
        state_hash: &str,
        version: u64,
    ) -> Option<VerifiedPolicyProjectionRef<'_>> {
        self.0
            .get("states")?
            .as_array()?
            .iter()
            .find(|candidate| {
                candidate.pointer("/head/stateHash").and_then(Value::as_str) == Some(state_hash)
                    && candidate.pointer("/head/version").and_then(Value::as_u64) == Some(version)
            })
            .and_then(|candidate| candidate.get("projection"))
            .map(VerifiedPolicyProjectionRef)
    }
}

/// Cryptographically verified `memberEnvelopes` payload matching a signed `Members` state.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct VerifiedMemberEnvelopes(Value);

/// Parsed device-chain envelope reference for one member inside [`VerifiedMemberEnvelopes`].
pub(super) struct MemberEnvelopeRef<'a> {
    pub(super) user_device_state_hash: &'a str,
    pub(super) user_key_epoch: u64,
    pub(super) member_key_fingerprint: &'a str,
}

impl VerifiedMemberEnvelopes {
    /// Verifies `envelopes_resp` against `state`'s `memberEnvelopesRoot` and checks that
    /// its user set matches `projection` exactly.
    pub(super) fn verify(
        member_group_id: &str,
        state: VerifiedPolicyState<'_>,
        projection: VerifiedPolicyProjectionRef<'_>,
        envelopes_resp: Value,
    ) -> Result<Self, SyncError> {
        let key_epoch = state.key_epoch()?;
        let state_hash = state.state_hash()?;
        let expected_root = state.member_envelopes_root()?;
        verify_principal_member_envelopes_response(
            &envelopes_resp,
            "group",
            member_group_id,
            key_epoch,
            state_hash,
            expected_root,
        )?;
        let verified = Self(envelopes_resp);
        let envs = verified.envelopes_slice()?;
        let proj_arr = projection.as_array()?;
        let env_users: StringSet = envs
            .iter()
            .filter_map(|e| e.get("userId").and_then(Value::as_str))
            .collect();
        let exact_members = env_users.len() == proj_arr.len()
            && proj_arr.iter().all(|m| {
                m.get("userId")
                    .and_then(Value::as_str)
                    .is_some_and(|uid| env_users.contains(uid))
            });
        if !exact_members {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "Members state envelopes do not match the signed state",
            )));
        }
        Ok(verified)
    }

    fn envelopes_slice(&self) -> Result<&[Value], SyncError> {
        self.0
            .get("envelopes")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(|| {
                SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "Members memberEnvelopes response missing envelopes array",
                ))
            })
    }

    pub(super) fn find_member_ref(
        &self,
        user_id: &str,
        mismatch_message: &str,
    ) -> Result<MemberEnvelopeRef<'_>, SyncError> {
        let envelopes = self.envelopes_slice()?;
        let Some(env) = envelopes
            .iter()
            .find(|e| e.get("userId").and_then(Value::as_str) == Some(user_id))
        else {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                mismatch_message,
            )));
        };
        let (Some(user_device_state_hash), Some(user_key_epoch), Some(member_key_fingerprint)) = (
            env.get("userDeviceStateHash").and_then(Value::as_str),
            env.get("userKeyEpoch").and_then(Value::as_u64),
            env.get("memberKeyFingerprint").and_then(Value::as_str),
        ) else {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                mismatch_message,
            )));
        };
        Ok(MemberEnvelopeRef {
            user_device_state_hash,
            user_key_epoch,
            member_key_fingerprint,
        })
    }
}

/// Cryptographically walked staged policy history kept strictly in memory.
pub(super) struct VerifiedStagedPolicy {
    pub(super) head: PrincipalHeadRef,
    pub(super) entries: Vec<VerifiedPolicyEntry>,
    pub(super) current_projection: VerifiedPolicyProjection,
    pub(super) current_payload: Option<Value>,
    pub(super) current_member_envelopes: Option<VerifiedMemberEnvelopes>,
}

impl VerifiedStagedPolicy {
    pub(super) fn build_external_authority(&self) -> Result<VerifiedExternalAuthority, SyncError> {
        let raw_entries: Vec<Value> = self.entries.iter().map(|e| e.0.clone()).collect();
        let states = authority_states_of(&raw_entries)
            .ok_or_else(|| SyncError::protocol("authority entry missing state or projection"))?;
        Ok(VerifiedExternalAuthority(crate::json_obj! {
            "currentHead": self.head.to_json(),
            "states": states,
        }))
    }
}

/// Fetches and cryptographically walks a principal policy history in memory without
/// persisting checkpoints or identity pins to SQLite.
pub(super) fn fetch_and_verify_staged_policy<S, H, K>(
    env: &mut RosterAdmissionEnv<'_, '_, S, H, K>,
    signers: &mut Vec<PrincipalPolicySignerKey>,
    query: &StagedPolicyQuery<'_>,
) -> Result<VerifiedStagedPolicy, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(hash) = query.pinned_state_hash
        && !is_sha256_hex(hash)
    {
        return Err(SyncError::protocol("pinned stateHash must be 64-hex"));
    }
    let checkpoint =
        get_principal_policy_checkpoint(env.storage, query.principal_type, query.principal_id)?;
    let cp_json = checkpoint
        .as_ref()
        .and_then(|cp| checkpoint_to_json(&cp.pin));
    let mut walk = HistoryWalkState::new();
    let mut after_version: u64 = 0;
    let mut active_pin = query.pinned_state_hash.map(str::to_owned);
    let ext_val = query
        .external_authority
        .map(VerifiedExternalAuthority::as_value);

    for _ in 0..MAX_ROSTER_HISTORY_PAGES {
        let mut path = format!(
            "/principals/{}/{}/policy",
            query.principal_type, query.principal_id
        );
        if let Some(pin) = active_pin.as_deref() {
            push_query_param(&mut path, "stateHash", pin);
            push_query_param(&mut path, "afterVersion", &after_version.to_string());
        }
        let body = env.client.get_json_verified(env.storage, &path, true)?;
        let slice = parse_policy_page(&body, after_version)?;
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
        populate_staged_signers_for_entries(env, signers, &walk, &slice, query.external_authority)?;
        walk_and_verify_page(
            &mut walk,
            &slice.entries,
            &WalkPageContext {
                principal_type: query.principal_type,
                principal_id: query.principal_id,
                signers,
                external_authority: ext_val,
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
                return finish_staged_policy(
                    query,
                    checkpoint.as_ref().map(|cp| &cp.pin),
                    walk,
                    slice,
                );
            }
        }
    }
    Err(SyncError::protocol(
        "principal policy history exceeded maximum page cap",
    ))
}

fn finish_staged_policy(
    query: &StagedPolicyQuery<'_>,
    checkpoint_pin: Option<&PrincipalPolicyPin>,
    walk: HistoryWalkState,
    slice: VerifiedPageSlice,
) -> Result<VerifiedStagedPolicy, SyncError> {
    let _ = verify_and_build_current_bundle(
        &slice.current_state,
        &slice.current_projection,
        &slice.current_grants,
        slice.current_payload.as_ref(),
        slice.current_member_envelopes.as_ref(),
    )?;
    let head = parse_head_from_state(&slice.current_state)?;
    // The walk only compares the checkpoint with a state of the same version,
    // so a head from before it must be refused here.
    if let Some(pin) = checkpoint_pin {
        assert_no_checkpoint_rollback(&head, pin)?;
    }
    let entries: Vec<VerifiedPolicyEntry> = walk
        .leaf_entries
        .into_iter()
        .map(|(_, e)| VerifiedPolicyEntry(e))
        .collect();
    let current_projection = VerifiedPolicyProjection(slice.current_projection);
    let current_member_envelopes = match slice.current_member_envelopes {
        Some(raw) if query.principal_type == "group" => {
            let head_state = entries
                .last()
                .ok_or_else(|| SyncError::protocol("verified history ended with zero entries"))?
                .state()?;
            Some(VerifiedMemberEnvelopes::verify(
                query.principal_id,
                head_state,
                current_projection.as_ref(),
                raw,
            )?)
        }
        Some(_) | None => None,
    };
    Ok(VerifiedStagedPolicy {
        head,
        entries,
        current_projection,
        current_payload: slice.current_payload,
        current_member_envelopes,
    })
}
