//! Organization membership fetching, `--org` / paused-org selection
//! (`selectTargetOrganizations` parity), and principal policy synchronization
//! for [`crate::online_sync`].

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_engine::admin::policy_types::parse_organization_authority_descriptor;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::principal_sync::PrincipalPolicySyncOutcome;
use tearleads_engine::sync::{
    PrincipalPolicyResolveSyncRequest, SyncError, sync_principal_policy_with_authority_and_resolver,
};

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_policy::{
    cached_bundle_to_json, collect_policy_bundle_signer_refs, json_array_field_str, json_field_str,
    json_member_envelopes_str, ordered_org_group_ids, parse_policy_snapshot,
    verified_org_admins_for_group,
};
use crate::online_sync_refusals::{RefusedItemKind, RefusedSyncItem, cli_err_is_item_refusal};

/// Parsed organization membership row from `GET /organization-memberships`
/// (or legacy `GET /organizations`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrganizationMembership {
    /// Organization identifier.
    pub(crate) organization_id: String,
    /// Optional server-supplied organization display name.
    pub(crate) name: Option<String>,
    /// True for the caller's own personal organization (never skipped when paused).
    pub(crate) is_personal_organization_owner: bool,
    /// True when sync is paused for this organization on the user's devices.
    pub(crate) sync_paused: bool,
    /// Optional ISO-8601 timestamp when a leave request was filed.
    pub(crate) leave_requested_at: Option<String>,
}

/// Result of applying `--org` filtering and paused-org skipping rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SelectedOrganizations {
    /// Active target organizations to synchronize.
    pub(crate) selected: Vec<OrganizationMembership>,
    /// Non-personal paused organizations skipped because `--org` was not passed.
    pub(crate) skipped_paused_organization_ids: Vec<String>,
}

/// Fetches organization memberships via `GET /organization-memberships`
/// (falling back to `GET /organizations` on HTTP 404 for compatibility).
///
/// # Errors
/// Returns [`CliError`] on HTTP or protocol failure.
pub(crate) fn fetch_organization_memberships<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<Vec<OrganizationMembership>, CliError> {
    let body = match client.get_json("/organization-memberships", true) {
        Ok(val) => val,
        Err(SyncError::HttpStatus(http)) if http.status == 404 => {
            client.get_json("/organizations", true)?
        }
        Err(err) => return Err(err.into()),
    };
    Ok(parse_organizations_response(&body))
}

/// Parses memberships from `{ memberships: [...] }`, `{ organizations: [...] }`,
/// or a bare JSON array.
#[must_use]
pub(crate) fn parse_organizations_response(body: &Value) -> Vec<OrganizationMembership> {
    let Some(rows) = body
        .get("memberships")
        .or_else(|| body.get("organizations"))
        .and_then(Value::as_array)
        .or_else(|| body.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(org_id) = row
            .get("organizationId")
            .or_else(|| row.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        out.push(OrganizationMembership {
            organization_id: org_id.to_owned(),
            name: row
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned),
            is_personal_organization_owner: row
                .get("isPersonalOrganizationOwner")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            sync_paused: row
                .get("syncPaused")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            leave_requested_at: row
                .get("leaveRequestedAt")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
        });
    }
    out
}

/// Selects target organizations for sync:
/// - Explicit `--org <id>` must belong to `memberships` and must not be paused
///   (unless personal owner).
/// - Without `--org`, paused non-personal organizations are skipped and reported.
///
/// # Errors
/// Returns [`CliError::Runtime`] when `--org` is unknown or sync-paused.
pub(crate) fn select_target_organizations(
    memberships: &[OrganizationMembership],
    requested_org_id: Option<&str>,
) -> Result<SelectedOrganizations, CliError> {
    if let Some(req_id) = requested_org_id {
        let Some(matched) = memberships
            .iter()
            .find(|m| m.organization_id == req_id)
            .cloned()
        else {
            return Err(CliError::Runtime(format!(
                "You are not a member of organization {req_id}."
            )));
        };
        if matched.sync_paused && !matched.is_personal_organization_owner {
            return Err(CliError::Runtime(format!(
                "Sync of organization {req_id} is paused for your devices; resume it in the app to sync it here."
            )));
        }
        return Ok(SelectedOrganizations {
            selected: vec![matched],
            skipped_paused_organization_ids: Vec::new(),
        });
    }

    let mut selected = Vec::new();
    let mut skipped_paused = Vec::new();
    for membership in memberships {
        if membership.sync_paused && !membership.is_personal_organization_owner {
            skipped_paused.push(membership.organization_id.clone());
        } else {
            selected.push(membership.clone());
        }
    }
    Ok(SelectedOrganizations {
        selected,
        skipped_paused_organization_ids: skipped_paused,
    })
}

/// Target principal coordinates for [`sync_principal_and_unwrap_with_refusals`].
#[derive(Clone, Copy)]
pub(crate) struct PrincipalSyncTarget<'a> {
    pub(crate) organization_id: &'a str,
    pub(crate) principal_type: &'a str,
    pub(crate) principal_id: &'a str,
}

impl<'a> PrincipalSyncTarget<'a> {
    #[must_use]
    pub(crate) const fn organization(organization_id: &'a str) -> Self {
        Self {
            organization_id,
            principal_type: "organization",
            principal_id: organization_id,
        }
    }
}

/// Syncs a principal policy bundle (`organization` or `group`), checkpoints and
/// caches it locally, and ingests verified `group` policies + member KEM keys
/// into `session.executor`.
pub(crate) fn sync_principal_and_unwrap<S, H, K>(
    session: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    sync_principal_and_unwrap_with_refusals(
        session,
        storage,
        client,
        PrincipalSyncTarget {
            organization_id,
            principal_type,
            principal_id,
        },
        now_iso,
        None,
    )
}

/// Variant of [`sync_principal_and_unwrap`] that, when `refused_items` is
/// `Some`, records per-group verification refusals in `organization` group
/// fan-out instead of aborting the entire organization.
pub(crate) fn sync_principal_and_unwrap_with_refusals<S, H, K>(
    session: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    target: PrincipalSyncTarget<'_>,
    now_iso: &str,
    refused_items: Option<&mut Vec<RefusedSyncItem>>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(outcome) = fetch_and_sync_principal_policy(session, storage, client, target, now_iso)?
    else {
        return Ok(());
    };
    match outcome {
        PrincipalPolicySyncOutcome::Updated { head, bundle, .. } => {
            let ver_i64 = i64::try_from(head.version).map_err(|_| {
                SyncError::Protocol("principal policy version exceeds i64".to_owned())
            })?;
            let persisted = PrincipalPolicyBundle {
                principal_type: target.principal_type.to_owned(),
                principal_id: target.principal_id.to_owned(),
                state_hash: head.state_hash.clone(),
                is_current: true,
                identity_bundle_format: 1,
                current_state_json: json_field_str(&bundle, "currentState"),
                current_payload_json: json_field_str(&bundle, "currentPayload"),
                current_projection_json: json_array_field_str(&bundle, "currentProjection"),
                current_grants_json: json_array_field_str(&bundle, "currentGrants"),
                current_member_envelopes_json: json_member_envelopes_str(&bundle),
                previous_states_json: json_array_field_str(&bundle, "previousStates"),
                updated_at: now_iso.to_owned(),
            };
            let _ = save_current_principal_policy_bundle(
                storage,
                &persisted,
                ver_i64,
                None,
                Some((ver_i64, head.state_hash.as_str())),
                &[],
            )?;
            ingest_policy_bundle(
                session,
                target.principal_type,
                target.principal_id,
                &head.state_hash,
                &bundle,
            )?;
        }
        PrincipalPolicySyncOutcome::Unchanged { .. } => {
            hydrate_cached_principal_policy(
                session,
                storage,
                target.principal_type,
                target.principal_id,
            )?;
        }
    }
    if target.principal_type == "organization" {
        sync_organization_group_heads(
            session,
            storage,
            client,
            target.organization_id,
            target.principal_id,
            now_iso,
            refused_items,
        )?;
    }
    Ok(())
}

fn ingest_policy_bundle(
    session: &mut CliSyncSession,
    principal_type: &str,
    principal_id: &str,
    state_hash: &str,
    bundle: &Value,
) -> Result<(), CliError> {
    if principal_type == "group" {
        session.executor.ingest_verified_group_policy_bundle(
            principal_id,
            tearleads_engine::sync::VerifiedPolicyBundleRef::from_verified_json(bundle),
        )?;
    }
    let _ = session.verified_policy_bundles.insert(
        (principal_type.to_owned(), principal_id.to_owned()),
        bundle.clone(),
    );
    if let Some(state_val) = bundle.get("currentState")
        && let Some(snap) = parse_policy_snapshot(
            state_val,
            state_hash,
            bundle.get("currentPayload"),
            bundle.get("currentProjection"),
            bundle.get("currentGrants"),
            bundle.get("currentMemberEnvelopes"),
        )
    {
        let _ = session
            .principal_policy_snapshots
            .insert((principal_type.to_owned(), principal_id.to_owned()), snap);
    }
    Ok(())
}

fn hydrate_cached_principal_policy<S: StoragePort + ?Sized>(
    session: &mut CliSyncSession,
    storage: &mut S,
    principal_type: &str,
    principal_id: &str,
) -> Result<(), CliError> {
    if let Some(cached) =
        get_current_principal_policy_bundle(storage, principal_type, principal_id)?
        && let Some(bundle) = cached_bundle_to_json(&cached)
    {
        ingest_policy_bundle(
            session,
            principal_type,
            principal_id,
            &cached.state_hash,
            &bundle,
        )?;
    }
    Ok(())
}

fn sync_organization_group_heads<S, H, K>(
    session: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    principal_id: &str,
    now_iso: &str,
    mut refused_items: Option<&mut Vec<RefusedSyncItem>>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if let Some(org_snap) = session
        .principal_policy_snapshots
        .get(&("organization".to_owned(), principal_id.to_owned()))
        .cloned()
        && let Ok(desc) = parse_organization_authority_descriptor(&org_snap.payload_ciphertext)
    {
        for group_id in ordered_org_group_ids(&desc) {
            match sync_principal_and_unwrap_with_refusals(
                session,
                storage,
                client,
                PrincipalSyncTarget {
                    organization_id,
                    principal_type: "group",
                    principal_id: &group_id,
                },
                now_iso,
                None,
            ) {
                Ok(()) => {}
                Err(err) if cli_err_is_item_refusal(&err) => {
                    if let Some(refused) = refused_items.as_deref_mut() {
                        refused.push(RefusedSyncItem {
                            kind: RefusedItemKind::Group,
                            id: group_id,
                            reason: err.to_string(),
                        });
                    } else {
                        return Err(err);
                    }
                }
                Err(err) => return Err(err),
            }
        }
    }
    Ok(())
}

enum PolicySyncStepError {
    PolicyFetch(SyncError),
    ResolveSigner(CliError),
}

impl From<SyncError> for PolicySyncStepError {
    fn from(err: SyncError) -> Self {
        Self::PolicyFetch(err)
    }
}

fn fetch_and_sync_principal_policy<S, H, K>(
    session: &mut CliSyncSession,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    target: PrincipalSyncTarget<'_>,
    now_iso: &str,
) -> Result<Option<PrincipalPolicySyncOutcome>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let has_matching_cached_bundle = match (
        get_principal_policy_checkpoint(storage, target.principal_type, target.principal_id)?,
        get_current_principal_policy_bundle(storage, target.principal_type, target.principal_id)?,
    ) {
        (Some(cp), Some(cached)) => match cp.pin {
            PrincipalPolicyPin::Pinned { state_hash, .. } => cached.state_hash == state_hash,
            PrincipalPolicyPin::OwnerOnly => false,
        },
        _ => false,
    };
    let req = PrincipalPolicyResolveSyncRequest {
        organization_id: target.organization_id,
        principal_type: target.principal_type,
        principal_id: target.principal_id,
        expected_reference: None,
        force_unconditional: !has_matching_cached_bundle,
        now_iso,
    };
    let org_admins = verified_org_admins_for_group(
        session,
        target.organization_id,
        target.principal_type,
        target.principal_id,
    )?;
    match sync_principal_policy_with_authority_and_resolver(
        storage,
        client,
        &req,
        org_admins.as_ref(),
        |storage, client, bundle| -> Result<_, PolicySyncStepError> {
            for (uid, did) in collect_policy_bundle_signer_refs(bundle) {
                session
                    .ensure_signer_chain_current(
                        storage,
                        client,
                        target.organization_id,
                        &uid,
                        &did,
                        now_iso,
                    )
                    .map_err(PolicySyncStepError::ResolveSigner)?;
            }
            session
                .executor
                .resolve_policy_signers_for_bundle_in(
                    Some(target.organization_id),
                    tearleads_engine::sync::PolicyBundleWireRef::from_wire(bundle),
                )
                .map_err(|err| PolicySyncStepError::ResolveSigner(CliError::from(err)))
        },
    ) {
        Ok(outcome) => Ok(Some(outcome)),
        Err(PolicySyncStepError::PolicyFetch(SyncError::HttpStatus(http)))
            if http.status == 404
                && get_current_principal_policy_bundle(
                    storage,
                    target.principal_type,
                    target.principal_id,
                )?
                .is_none() =>
        {
            Ok(None)
        }
        Err(PolicySyncStepError::PolicyFetch(err)) => Err(CliError::from(err)),
        Err(PolicySyncStepError::ResolveSigner(err)) => Err(err),
    }
}
