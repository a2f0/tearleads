//! Savepoint-atomic persistence and checkpoint advancement for verified
//! principal policy history.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, advance_principal_policy_checkpoint_along,
};
use tearleads_client::repos::principal_history::{
    PrincipalHistoryEntry, PrincipalHistoryPrefix, PrincipalHistoryProofNode,
    PrincipalHistoryStage, save_principal_history_prefix, save_principal_history_stage,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, delete_principal_policy_bundle, load_current_and_retained_bundles,
    save_current_principal_policy_bundle,
};
use tearleads_client::repos::restored_checkpoints::{
    VerifiedState, compare_with_restored_checkpoints,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::policy_history::parse::{
    CurrentBundlePartsWire, HistoryEntriesRef, parse_head_from_state,
};
use super::policy_history::{
    VerifiedPrincipalHistorySummary, authority_states_of, principal_history_scope_id,
};
use super::policy_history_bundle::{
    VerifiedCurrentBundle, encode_prefix_current_json, prune_superseded_policy_bundles_for_org,
    verify_and_build_current_bundle, whole_history_of,
};
use super::policy_history_directory::directory_in;
use super::policy_history_index_write::{
    HistoryIndexRowsWrite, persist_organization_directory_if_applicable,
    write_resumed_or_full_history_index_rows,
};
use super::policy_history_resume::encode_history_prefix_progress_v2;
use super::policy_history_walk::HistoryWalkState;
use super::policy_signer_identities::ProjectionView;
use super::policy_types::{OrganizationAuthorityDescriptor, PrincipalHeadRef};
use crate::sync::named_identity::UnstoredIdentity;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};

const DEFAULT_IDENTITY_BUNDLE_FORMAT: i64 = 1;

pub(super) struct FinalizeHistoryContext<'a> {
    pub(super) organization_id: &'a str,
    pub(super) principal_type: &'a str,
    pub(super) principal_id: &'a str,
    pub(super) current_state: &'a Value,
    pub(super) current_projection: &'a Value,
    pub(super) current_grants: &'a Value,
    pub(super) current_payload: Option<&'a Value>,
    pub(super) current_member_envelopes: Option<&'a Value>,
    pub(super) existing_pin: &'a PrincipalPolicyPin,
    pub(super) held_signers: &'a [UnstoredIdentity],
    pub(super) now_iso: &'a str,
    pub(super) now_epoch_ms: i64,
    pub(super) stage_id_opt: Option<&'a str>,
    /// Whether the read asked for the newest state, and not for one by its hash.
    pub(super) is_newest: bool,
}

struct HistoryPersistPayload<'a> {
    /// The verified entries, the first version first.
    entries: &'a [(String, Value)],
    entry_rows: &'a [PrincipalHistoryEntry],
    node_rows: &'a [PrincipalHistoryProofNode],
    stage: Option<&'a PrincipalHistoryStage>,
    prefix: &'a PrincipalHistoryPrefix,
    persisted_leaf_count: usize,
    replaces_rejected_prefix: bool,
    stored_bundle: Option<&'a PrincipalPolicyBundle>,
}

fn build_stage_and_prefix(
    ctx: &FinalizeHistoryContext<'_>,
    walk: &HistoryWalkState,
    scope_id: &str,
    head: &PrincipalHeadRef,
    version_i64: i64,
    root_hex: &str,
    current_json: &str,
) -> Result<(Option<PrincipalHistoryStage>, PrincipalHistoryPrefix), SyncError> {
    let head_json = serde_json::to_string(&head.to_json())
        .map_err(|e| SyncError::Protocol(format!("serialize head failed: {e}")))?;
    let last_leaf_hex = walk
        .leaf_entries
        .last()
        .map(|(leaf_hash, _)| leaf_hash.as_str())
        .ok_or_else(|| SyncError::protocol("verified principal history has no leaves"))?;
    let progress = encode_history_prefix_progress_v2(
        head,
        root_hex,
        last_leaf_hex,
        walk.index.frontier(),
        walk.latest_authority.as_ref(),
    )?;
    let stage = ctx.stage_id_opt.map(|stage_id| PrincipalHistoryStage {
        id: stage_id.to_owned(),
        organization_id: ctx.organization_id.to_owned(),
        scope_id: scope_id.to_owned(),
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        current_json: current_json.to_owned(),
        after_version: version_i64,
        complete: true,
        touched_at: ctx.now_epoch_ms,
        progress: progress.clone(),
        root_hash: Some(root_hex.to_owned()),
    });
    let prefix = PrincipalHistoryPrefix {
        scope_id: scope_id.to_owned(),
        organization_id: ctx.organization_id.to_owned(),
        version: version_i64,
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        head_json,
        current_json: current_json.to_owned(),
        progress,
        root_hash: Some(root_hex.to_owned()),
    };
    Ok((stage, prefix))
}

fn build_stored_policy_bundle(
    walk: &HistoryWalkState,
    ctx: &FinalizeHistoryContext<'_>,
    head_state_hash: &str,
    current_json: &str,
) -> Result<Option<PrincipalPolicyBundle>, SyncError> {
    let (Some(payload), Some(envelopes)) = (ctx.current_payload, ctx.current_member_envelopes)
    else {
        return Ok(None);
    };
    let previous_states: Vec<Value> = walk
        .leaf_entries
        .iter()
        .take(walk.leaf_entries.len().saturating_sub(1))
        .filter_map(|(_, entry)| {
            let entry_state = entry.get("state")?.clone();
            let projection = entry.get("projection")?.clone();
            let grants = entry
                .get("grants")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            Some(crate::json_obj! {
                "state": entry_state,
                "projection": projection,
                "grants": grants,
            })
        })
        .collect();
    Ok(Some(PrincipalPolicyBundle {
        principal_type: ctx.principal_type.to_owned(),
        principal_id: ctx.principal_id.to_owned(),
        state_hash: head_state_hash.to_owned(),
        is_current: true,
        identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
        current_state_json: current_json.to_owned(),
        current_payload_json: serde_json::to_string(payload)
            .map_err(|e| SyncError::Protocol(format!("serialize currentPayload failed: {e}")))?,
        current_projection_json: serde_json::to_string(ctx.current_projection)
            .map_err(|e| SyncError::Protocol(format!("serialize currentProjection failed: {e}")))?,
        current_grants_json: serde_json::to_string(ctx.current_grants)
            .map_err(|e| SyncError::Protocol(format!("serialize currentGrants failed: {e}")))?,
        current_member_envelopes_json: serde_json::to_string(
            envelopes.get("envelopes").unwrap_or(envelopes),
        )
        .map_err(|e| {
            SyncError::Protocol(format!("serialize currentMemberEnvelopes failed: {e}"))
        })?,
        previous_states_json: serde_json::to_string(&previous_states)
            .map_err(|e| SyncError::Protocol(format!("serialize previousStates failed: {e}")))?,
        updated_at: ctx.now_iso.to_owned(),
    }))
}

/// Stores `policy`, whose checkpoint is `version`, unless it is stored already. It takes the
/// place of a damaged one.
pub(crate) fn store_verified_policy<S: StoragePort + ?Sized>(
    tx: &mut S,
    organization_id: &str,
    policy: &PrincipalPolicyBundle,
    version: i64,
) -> Result<(), RepoError> {
    let hash = &policy.state_hash;
    let stored =
        load_current_and_retained_bundles(tx, &policy.principal_type, &policy.principal_id, hash)?;
    let (whole, damaged): (Vec<_>, Vec<_>) = stored
        .into_iter()
        .partition(|it| whole_history_of(it).is_some());
    for it in damaged {
        delete_principal_policy_bundle(tx, &it.principal_type, &it.principal_id, &it.state_hash)?;
    }
    if whole.iter().all(|it| it.state_hash != *hash) {
        let checkpoint = Some((version, hash.as_str()));
        let _ = save_current_principal_policy_bundle(tx, policy, version, None, checkpoint, &[])?;
    }
    prune_superseded_policy_bundles_for_org(
        tx,
        organization_id,
        &policy.principal_type,
        &policy.principal_id,
    )?;
    Ok(())
}

/// The hash of the state that `entries`, a whole history, have at `version`.
fn hash_at_version(entries: &[(String, Value)], version: i64) -> Option<String> {
    let index = usize::try_from(version).ok()?.checked_sub(1)?;
    let (_, entry) = entries.get(index)?;
    let head = parse_head_from_state(entry.get("state")?).ok()?;
    Some(head.state_hash)
}

fn persist_verified_history_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    ctx: &FinalizeHistoryContext<'_>,
    scope_id: &str,
    version_i64: i64,
    head_state_hash: &str,
    payload: &HistoryPersistPayload<'_>,
) -> Result<(), SyncError> {
    run_in_savepoint(storage, "finalize_verified_history", |tx| {
        for person in ctx.held_signers {
            person.store_verified_in(tx)?;
        }
        let replaces = write_resumed_or_full_history_index_rows(
            tx,
            &HistoryIndexRowsWrite {
                scope_id,
                organization_id: ctx.organization_id,
                entries: payload.entries,
                delta_entry_rows: payload.entry_rows,
                delta_node_rows: payload.node_rows,
                persisted_leaf_count: payload.persisted_leaf_count,
                replaces_rejected_prefix: payload.replaces_rejected_prefix,
            },
        )?;
        if let Some(stage_row) = payload.stage {
            save_principal_history_stage(tx, stage_row, None)?;
        }
        let _saved = save_principal_history_prefix(tx, payload.prefix, replaces)?;
        let verified = VerifiedState {
            object_kind: ctx.principal_type,
            object_id: ctx.principal_id,
            organization_id: ctx.organization_id,
            position: version_i64,
            hash: head_state_hash,
            is_newest: ctx.is_newest,
            now_iso: ctx.now_iso,
        };
        let _cp = advance_principal_policy_checkpoint_along(tx, &verified, &|version| {
            hash_at_version(payload.entries, version)
        })?;
        if let Some(bundle_row) = payload.stored_bundle {
            store_verified_policy(tx, ctx.organization_id, bundle_row, version_i64)?;
        }
        let expected_payload_hash = ctx
            .current_state
            .get("payloadCiphertextHash")
            .and_then(Value::as_str);
        let payload_ciphertext = ctx
            .current_payload
            .and_then(|p| p.get("ciphertext"))
            .and_then(Value::as_str);
        if let Err(err) = persist_organization_directory_if_applicable(
            tx,
            ctx.organization_id,
            ctx.principal_type,
            version_i64,
            head_state_hash,
            expected_payload_hash,
            payload_ciphertext,
        ) {
            return Err(match err {
                SyncError::Repo(repo_err) => repo_err,
                other => RepoError::Conflict(other.to_string()),
            });
        }
        Ok(())
    })?;
    Ok(())
}

pub(super) fn finalize_verified_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    walk: &mut HistoryWalkState,
    ctx: &FinalizeHistoryContext<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    let head = parse_head_from_state(ctx.current_state)?;
    assert_no_checkpoint_rollback(&head, ctx.existing_pin)?;
    let tree_size = u64::try_from(walk.leaf_entries.len())
        .map_err(|_| SyncError::protocol("principal history leaf count exceeds u64"))?;
    if tree_size != head.version {
        return Err(SyncError::Protocol(format!(
            "verified principal history leaf count {tree_size} != head version {}",
            head.version
        )));
    }
    let root_digest = walk
        .index
        .root()
        .ok_or_else(|| SyncError::protocol("verified principal history index has no root"))?;
    let root_hex = hex_lower(&root_digest);
    let scope_id = principal_history_scope_id(ctx.principal_type, ctx.principal_id);
    let version_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal head version exceeds i64"))?;

    let (entry_rows, node_rows) = build_history_index_rows(walk, &scope_id, ctx.organization_id)?;
    let current_state_json = serde_json::to_string(ctx.current_state)
        .map_err(|e| SyncError::Protocol(format!("serialize currentState failed: {e}")))?;
    let current_bundle = verify_and_build_current_bundle(CurrentBundlePartsWire {
        state: ctx.current_state,
        projection: ctx.current_projection,
        grants: ctx.current_grants,
        payload: ctx.current_payload,
        member_envelopes: ctx.current_member_envelopes,
    })?;
    let prefix_current_json = encode_prefix_current_json(
        &head,
        current_bundle
            .as_ref()
            .map(VerifiedCurrentBundle::as_bundle_ref),
    )?;
    let (stage, prefix) = build_stage_and_prefix(
        ctx,
        walk,
        &scope_id,
        &head,
        version_i64,
        &root_hex,
        &prefix_current_json,
    )?;
    let stored_bundle =
        build_stored_policy_bundle(walk, ctx, &head.state_hash, &current_state_json)?;
    persist_verified_history_rows(
        storage,
        ctx,
        &scope_id,
        version_i64,
        &head.state_hash,
        &HistoryPersistPayload {
            entries: &walk.leaf_entries,
            entry_rows: &entry_rows,
            node_rows: &node_rows,
            stage: stage.as_ref(),
            prefix: &prefix,
            persisted_leaf_count: walk.prefix_base.persisted_leaves(),
            replaces_rejected_prefix: walk.prefix_base.replaces_rejected(),
            stored_bundle: stored_bundle.as_ref(),
        },
    )?;

    let encapsulation_public_key = ctx
        .current_state
        .get("encapsulationPublicKey")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let member_user_ids = ProjectionView(ctx.current_projection).member_user_ids();

    let entries: Vec<Value> = walk
        .leaf_entries
        .iter()
        .map(|(_, entry)| entry.clone())
        .collect();
    let authority_states = authority_states_of(HistoryEntriesRef::from_entries(&entries))
        .ok_or_else(|| SyncError::protocol("verified principal history entry is malformed"))?;

    Ok(VerifiedPrincipalHistorySummary {
        scope_id,
        head,
        encapsulation_public_key,
        member_user_ids,
        current_bundle: current_bundle.map(VerifiedCurrentBundle::into_value),
        entries,
        authority_states,
        index_root_hash: root_hex,
        tree_size,
        pages_fetched: walk.pages_fetched,
    })
}

fn build_history_index_rows(
    walk: &HistoryWalkState,
    scope_id: &str,
    organization_id: &str,
) -> Result<(Vec<PrincipalHistoryEntry>, Vec<PrincipalHistoryProofNode>), SyncError> {
    let start = walk
        .prefix_base
        .persisted_leaves()
        .min(walk.leaf_entries.len());
    let entry_rows: Vec<PrincipalHistoryEntry> = walk
        .leaf_entries
        .iter()
        .skip(start)
        .map(|(leaf_hash, entry)| {
            Ok(PrincipalHistoryEntry {
                scope_id: scope_id.to_owned(),
                organization_id: organization_id.to_owned(),
                leaf_hash: leaf_hash.clone(),
                identity_bundle_format: DEFAULT_IDENTITY_BUNDLE_FORMAT,
                entry_json: serde_json::to_string(entry).map_err(|e| {
                    SyncError::Protocol(format!("failed to serialize history entry: {e}"))
                })?,
            })
        })
        .collect::<Result<_, SyncError>>()?;
    let node_rows: Vec<PrincipalHistoryProofNode> = walk
        .index
        .nodes()
        .iter()
        .map(|n| PrincipalHistoryProofNode {
            hash: hex_lower(&n.hash),
            left_hash: hex_lower(&n.left),
            right_hash: hex_lower(&n.right),
        })
        .collect();
    Ok((entry_rows, node_rows))
}

pub(super) fn assert_no_checkpoint_rollback(
    head: &PrincipalHeadRef,
    existing_pin: &PrincipalPolicyPin,
) -> Result<(), SyncError> {
    if let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = existing_pin
    {
        let pinned_v = u64::try_from(*version).unwrap_or(0);
        if head.version < pinned_v {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Rollback,
                "Requested principal history predates the local checkpoint",
            )));
        }
        if head.version == pinned_v && head.state_hash != *state_hash {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                "Requested principal history conflicts with the local checkpoint",
            )));
        }
    }
    Ok(())
}

/// The directory that `organization` signs.
pub(super) fn signed_directory(
    organization: &VerifiedPrincipalHistorySummary,
) -> Option<OrganizationAuthorityDescriptor> {
    let bundle = organization.current_bundle.as_ref()?;
    let payload = bundle.pointer("/currentPayload/ciphertext")?.as_str()?;
    directory_in(payload, &organization.head.principal_id).ok()
}

/// Whether `directory` names a group by a state older than its checkpoint. Both change
/// in one commit, so the server has a newer directory then.
pub(super) fn is_outdated<S: StoragePort + ?Sized>(
    storage: &mut S,
    directory: &OrganizationAuthorityDescriptor,
) -> Result<bool, SyncError> {
    let checkpoints = RecipientCheckpoints::load(storage)?;
    Ok(directory.group_heads.iter().any(|group| {
        checkpoints
            .check_principal(
                "group",
                &group.principal_id,
                group.version,
                &group.state_hash,
            )
            .is_err()
    }))
}

/// Compares the groups that the server's newest directory names with a restored file. For
/// the same reason, a group is no further than the directory says.
pub(super) fn compare_named_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    directory: &OrganizationAuthorityDescriptor,
    now_iso: &str,
) -> Result<(), SyncError> {
    for group in &directory.group_heads {
        let named = VerifiedState {
            object_kind: "group",
            object_id: &group.principal_id,
            organization_id: &directory.organization_id,
            position: i64::try_from(group.version)
                .map_err(|_| SyncError::protocol("principal head version exceeds i64"))?,
            hash: &group.state_hash,
            is_newest: true,
            now_iso,
        };
        compare_with_restored_checkpoints(storage, &named, &|_| None)?;
    }
    Ok(())
}
