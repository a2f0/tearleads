//! Cached principal policy history loader and current-bundle hash verification.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    prune_superseded_principal_policy_bundles,
};
use tearleads_core::keying::principal::{
    principal_member_envelopes_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};

use super::policy_history::parse::{
    CurrentBundlePartsWire, CurrentBundleRef, HistoryEntriesRef, parse_head_from_state,
};
use super::policy_history::{
    VerifiedPrincipalHistorySummary, authority_states_of, principal_history_scope_id,
};
use super::policy_history_directory::held_directory;
use super::policy_signer_identities::ProjectionView;
use super::policy_snapshot::check_covered_by_state;
use super::wire::{req_non_empty_str, req_obj, req_str};
use crate::sync::{SyncError, artifact_from_json, hex_lower};

/// Current policy bundle whose `currentPayload.ciphertext` hash and
/// `currentMemberEnvelopes` root have been cryptographically verified against
/// the signed `currentState`.
///
/// Can only be constructed by [`verify_and_build_current_bundle`].
#[derive(Debug, Clone, PartialEq, Eq)]
#[repr(transparent)]
pub(crate) struct VerifiedCurrentBundle(Value);

impl VerifiedCurrentBundle {
    /// Borrows this verified bundle for prefix metadata encoding.
    #[must_use]
    pub(super) const fn as_bundle_ref(&self) -> CurrentBundleRef<'_> {
        CurrentBundleRef::from_persisted_input(&self.0)
    }

    /// Consumes the verified wrapper to populate public summary JSON fields.
    #[must_use]
    pub(crate) fn into_value(self) -> Value {
        self.0
    }
}

fn load_cached_previous_entries(
    previous_states_json: &str,
    head_version: u64,
) -> Option<Vec<Value>> {
    if head_version <= 1 {
        return Some(Vec::new());
    }
    let entries = serde_json::from_str::<Vec<Value>>(previous_states_json).ok()?;
    (u64::try_from(entries.len()).ok()? == head_version - 1).then_some(entries)
}

#[inline(never)]
pub(super) fn try_load_cached_principal_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
    pinned_state_hash: &str,
) -> Result<Option<VerifiedPrincipalHistorySummary>, SyncError> {
    let stored = get_current_principal_policy_bundle(storage, principal_type, principal_id)?;
    Ok(stored
        .filter(|stored| stored.state_hash == pinned_state_hash)
        .and_then(|stored| whole_history_of(&stored)))
}

/// What `stored` says, or `None` if it is damaged and does not match the state that its hash
/// names. A damaged policy counts as none, so it is read from the server again.
///
/// The earlier states are not checked. Whoever stored them had walked their chain.
#[inline(never)]
pub(crate) fn whole_history_of(
    stored: &PrincipalPolicyBundle,
) -> Option<VerifiedPrincipalHistorySummary> {
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).ok();
    let mut current_state = parse(&stored.current_state_json)?;
    if let Some(obj) = current_state.as_object_mut()
        && !obj.contains_key("createdAt")
    {
        let fallback = obj
            .get("signedAt")
            .and_then(Value::as_str)
            .unwrap_or(&stored.updated_at)
            .to_owned();
        obj.insert("createdAt".to_owned(), Value::String(fallback));
    }
    let head = parse_head_from_state(&current_state).ok()?;
    let is_named = head.principal_type == stored.principal_type
        && head.principal_id == stored.principal_id
        && head.state_hash == stored.state_hash;
    if head.version == 0 || !is_named {
        return None;
    }
    let current_projection = parse(&stored.current_projection_json)?;
    let current_grants = parse(&stored.current_grants_json)?;
    let current_payload = parse(&stored.current_payload_json)?;
    let raw_envelopes = parse(&stored.current_member_envelopes_json)?;
    let mut entries = load_cached_previous_entries(&stored.previous_states_json, head.version)?;
    entries.push(crate::json_obj! {
        "state": &current_state,
        "projection": &current_projection,
        "grants": &current_grants,
    });
    let current_member_envelopes = if raw_envelopes.is_array() {
        crate::json_obj! {
            "principalType": &stored.principal_type,
            "principalId": &stored.principal_id,
            "epoch": head.key_epoch,
            "stateHash": &head.state_hash,
            "envelopes": raw_envelopes,
        }
    } else {
        raw_envelopes
    };
    let current_bundle = verify_and_build_current_bundle(CurrentBundlePartsWire {
        state: &current_state,
        projection: &current_projection,
        grants: &current_grants,
        payload: Some(&current_payload),
        member_envelopes: Some(&current_member_envelopes),
    })
    .ok()?
    .map(VerifiedCurrentBundle::into_value);
    let authority_states = authority_states_of(HistoryEntriesRef::from_entries(&entries))?;
    let encapsulation_public_key = current_state
        .get("encapsulationPublicKey")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let tree_size = head.version;
    let summary = VerifiedPrincipalHistorySummary {
        scope_id: principal_history_scope_id(&stored.principal_type, &stored.principal_id),
        head,
        encapsulation_public_key,
        member_user_ids: ProjectionView(&current_projection).member_user_ids(),
        current_bundle,
        entries,
        authority_states,
        index_root_hash: String::new(),
        tree_size,
        pages_fetched: 0,
    };
    check_covered_by_state(&summary).ok()?;
    Some(summary)
}

/// The current policy of these parts, if its state covers the payload and the envelopes.
#[inline(never)]
pub(crate) fn verify_and_build_current_bundle(
    parts: CurrentBundlePartsWire<'_>,
) -> Result<Option<VerifiedCurrentBundle>, SyncError> {
    let (Some(payload), Some(member_envelopes)) = (parts.payload, parts.member_envelopes) else {
        return Ok(None);
    };
    let ciphertext = req_str(
        req_obj(payload, "currentPayload")?,
        "ciphertext",
        "currentPayload",
    )?;
    let expected_payload_hash = req_non_empty_str(
        req_obj(parts.state, "currentState")?,
        "payloadCiphertextHash",
        "currentState",
    )?;
    if hex_lower(&principal_state_payload_ciphertext_hash(&ciphertext)) != expected_payload_hash {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "currentPayload.ciphertext hash does not match signed currentState.payloadCiphertextHash",
        )));
    }
    let env_obj = req_obj(member_envelopes, "currentMemberEnvelopes")?;
    let envelopes = env_obj
        .get("envelopes")
        .filter(|v| v.is_array())
        .ok_or_else(|| SyncError::protocol("currentMemberEnvelopes missing envelopes array"))?;
    let env_art = artifact_from_json(envelopes)?;
    let env_root = hex_lower(&read_artifact(
        Some(&env_art),
        "memberEnvelopes",
        principal_member_envelopes_root,
    )??);
    let expected_env_root = req_non_empty_str(
        req_obj(parts.state, "currentState")?,
        "memberEnvelopesRoot",
        "currentState",
    )?;
    if env_root != expected_env_root {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::HashMismatch,
            "currentMemberEnvelopes root does not match signed currentState.memberEnvelopesRoot",
        )));
    }
    Ok(Some(VerifiedCurrentBundle(crate::json_obj! {
        "currentState": parts.state,
        "currentProjection": parts.projection,
        "currentGrants": parts.grants,
        "currentPayload": payload,
        "currentMemberEnvelopes": member_envelopes,
    })))
}

/// Encodes `principal_history_prefixes.current_json` in the canonical format
/// indexed by `principal_history_prefixes_key_fingerprint_idx`.
pub(super) fn encode_prefix_current_json(
    head: &super::policy_types::PrincipalHeadRef,
    current_bundle: Option<CurrentBundleRef<'_>>,
) -> Result<String, SyncError> {
    match current_bundle {
        Some(bundle) => {
            let mut normalized = bundle.as_value().clone();
            if let Some(obj) = normalized.as_object_mut()
                && let Some(env_array) = obj
                    .get("currentMemberEnvelopes")
                    .and_then(|v| v.get("envelopes"))
                    .filter(|v| v.is_array())
                    .cloned()
            {
                obj.insert("currentMemberEnvelopes".to_owned(), env_array);
            }
            serde_json::to_string(&normalized)
                .map_err(|e| SyncError::Protocol(format!("serialize currentBundle failed: {e}")))
        }
        None => serde_json::to_string(&head.to_json())
            .map_err(|e| SyncError::Protocol(format!("serialize head failed: {e}"))),
    }
}

/// Prunes superseded (`is_current = 0`) bundles for `(principal_type, principal_id)`
/// while preserving any group bundle still cited by the held organization directory
/// (for `directory_member_identity` / `get_signed_member_identity`). When an
/// organization policy itself is stored, also prunes newly obsolete superseded rows
/// for every group in its updated directory.
///
/// # Errors
/// Returns [`RepoError`] on SQLite failure.
pub fn prune_superseded_policy_bundles_for_org<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
) -> Result<(), RepoError> {
    let dir = match held_directory(tx, organization_id) {
        Ok(dir) => dir,
        Err(SyncError::Repo(err)) => return Err(err),
        Err(_) => None,
    };
    if principal_type == "group" {
        let cited_hash = dir.as_ref().and_then(|d| {
            d.group_heads
                .iter()
                .find(|h| h.principal_id == principal_id)
                .map(|h| h.state_hash.as_str())
        });
        return prune_superseded_principal_policy_bundles(tx, "group", principal_id, cited_hash);
    }
    prune_superseded_principal_policy_bundles(tx, principal_type, principal_id, None)?;
    if principal_type == "organization"
        && let Some(dir) = dir
    {
        for group_head in &dir.group_heads {
            prune_superseded_principal_policy_bundles(
                tx,
                "group",
                &group_head.principal_id,
                Some(&group_head.state_hash),
            )?;
        }
    }
    Ok(())
}
