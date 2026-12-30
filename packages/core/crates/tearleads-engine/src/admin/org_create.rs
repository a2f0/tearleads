//! Organization creation (`POST /organizations`) with durable
//! `organization_provisioning_attempts` persistence, state-machine outcome
//! classification (`tearleads_client::subsystems::identity`), and replacement
//! recovery/finalization.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::org_ops::{
    OrganizationProvisioningAttempt, delete_org_provisioning_attempt, get_org_provisioning_attempt,
    load_or_save_org_provisioning_attempt,
};
use tearleads_client::subsystems::identity::{
    OrganizationCreationOutcome as CreationTransitionInput, OrganizationCreationStatus,
    transition_organization_creation,
};

use super::http::AdminHttpClient;
use super::org_replacement::resolve_replacement_verifier_key;
pub use super::org_replacement::{
    OrganizationReplacementAuthorization, pin_organization_replacement_checkpoints,
    sign_organization_replacement_authorization, verify_organization_replacement_response,
};
use super::wire::{opt_str, req_non_empty_str, req_obj, req_u64};
use crate::sync::{SyncError, is_sha256_hex};

/// Verified summary of a `POST /organizations` 200 response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateOrganizationResponse {
    /// Provisioned organization identifier.
    pub organization_id: String,
    /// Founding user identifier.
    pub user_id: String,
    /// Provisioned root container identifier.
    pub root_container_id: String,
    /// Root container metadata document identifier.
    pub root_metadata_document_id: String,
    /// Root container access epoch (must be `1` for replacements).
    pub root_metadata_access_epoch: u64,
    /// Root container manifest state hash.
    pub root_metadata_access_state_hash: String,
    /// Root bundle digest (64-char hex).
    pub root_bundle_digest: String,
    /// Organization metadata container identifier.
    pub organization_metadata_container_id: String,
    /// Optional replacement authorization echoed by the server.
    pub replacement_authorization: Option<OrganizationReplacementAuthorization>,
    /// Full validated wire response JSON for downstream bootstrap priming.
    pub raw: Value,
}

/// Parameters for [`submit_organization_creation`].
#[derive(Debug, Clone)]
pub struct CreateOrganizationSubmitRequest {
    /// Authenticated user creating the organization.
    pub user_id: String,
    /// Candidate fresh organization ID.
    pub organization_id: String,
    /// Candidate fresh root container ID.
    pub root_container_id: String,
    /// Full signed `CreateOrganizationRequest` wire JSON body.
    pub request_body: Value,
    /// Optional idempotency creation intent (only for ordinary non-replacement creates).
    pub creation_intent: Option<String>,
    /// Purged personal organization this fresh org replaces, if any.
    pub replaces_organization_id: Option<String>,
    /// Whether this creation targets a native subscription restore.
    #[cfg(feature = "billing")]
    pub native_subscription_restore: bool,
    /// Trusted ML-DSA-87 signing public key used to verify `replacementAuthorization`.
    pub replacement_signer_public_key: Option<Vec<u8>>,
    /// Current ISO-8601 timestamp for checkpoint/attempt persistence.
    pub now_iso: String,
}

/// Terminal outcome of [`submit_organization_creation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateOrganizationOutcome {
    /// Server committed the organization; `adopted_replacement` is `true` when
    /// another device's winning replacement genesis was adopted instead of the
    /// local candidate.
    Created {
        /// Parsed server response.
        response: Box<CreateOrganizationResponse>,
        /// `true` iff a different device's signed replacement genesis won.
        adopted_replacement: bool,
    },
    /// Server returned `409 user_key_epoch_stale` certifying nothing committed;
    /// the durable attempt was cleared so the caller may refresh its device
    /// chain and rebuild.
    StaleUserKeyEpoch,
    /// Server returned `410 organization_creation_purged` on an ordinary create;
    /// the durable attempt was released.
    CreationPurged,
}

/// Durably persists the provisioning attempt in `organization_provisioning_attempts`
/// BEFORE issuing `POST /organizations`, classifies the outcome via
/// `transition_organization_creation`, verifies replacement authorizations, and
/// releases certified terminal/completed attempts cleanly.
///
/// # Errors
/// Returns [`SyncError`] on invalid attempt consistency, ambiguous/transient HTTP
/// errors (while retaining the durable attempt for safe replay), or verification refusal.
pub fn submit_organization_creation<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    req: &CreateOrganizationSubmitRequest,
) -> Result<CreateOrganizationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    #[cfg(feature = "billing")]
    let native_restore = req.native_subscription_restore;
    #[cfg(not(feature = "billing"))]
    let native_restore = false;
    let attempt_key = provisioning_attempt_key(req);
    let creation_intent = if req.replaces_organization_id.is_some() || native_restore {
        None
    } else {
        req.creation_intent.clone()
    };
    let serialized = serde_json::to_string(&req.request_body).map_err(|e| {
        SyncError::Protocol(format!("failed to serialize org provisioning request: {e}"))
    })?;
    let candidate = OrganizationProvisioningAttempt {
        replaced_organization_id: attempt_key,
        user_id: req.user_id.clone(),
        organization_id: req.organization_id.clone(),
        root_container_id: req.root_container_id.clone(),
        identity_bundle_format: 1,
        serialized_artifacts: serialized,
        creation_intent,
        created_at: req.now_iso.clone(),
    };
    let (mut durable, mut durable_body) = load_or_save_attempt(storage, &candidate)?;
    // A request stored before one of the user's devices was removed is wrapped for
    // a key that the removed device still holds. It is not sent again, although the
    // server may have committed it: a second organization is better than one that
    // the removed device can open.
    if founder_key(&durable_body) != founder_key(&req.request_body) {
        let _ = delete_org_provisioning_attempt(
            storage,
            &durable.replaced_organization_id,
            &req.user_id,
            Some(&durable.organization_id),
        )?;
        (durable, durable_body) = load_or_save_attempt(storage, &candidate)?;
    }

    let http_result =
        client.post_json_verified(storage, "/organizations", Some(&durable_body), true);
    let (result_ok, result_is_http, http_status, error_code) = match &http_result {
        Ok(_) => (true, false, 0, ""),
        Err(SyncError::HttpStatus(http)) => (
            false,
            true,
            i32::from(http.status),
            http.code.as_deref().unwrap_or(""),
        ),
        Err(_) => (false, false, 0, ""),
    };
    let (next_status, _) = transition_organization_creation(
        OrganizationCreationStatus::Pending,
        &CreationTransitionInput {
            same_request: true,
            has_result: true,
            result_ok,
            result_is_http,
            http_status,
            error_code,
            replaces_organization: req.replaces_organization_id.is_some(),
            #[cfg(feature = "billing")]
            native_subscription_restore: req.native_subscription_restore,
        },
    );

    match next_status {
        OrganizationCreationStatus::StaleUserKeyEpoch => {
            let _ = delete_org_provisioning_attempt(
                storage,
                &durable.replaced_organization_id,
                &req.user_id,
                Some(&durable.organization_id),
            )?;
            Ok(CreateOrganizationOutcome::StaleUserKeyEpoch)
        }
        OrganizationCreationStatus::Refused => {
            let _ = delete_org_provisioning_attempt(
                storage,
                &durable.replaced_organization_id,
                &req.user_id,
                Some(&durable.organization_id),
            )?;
            Ok(CreateOrganizationOutcome::CreationPurged)
        }
        OrganizationCreationStatus::Pending => match http_result {
            Err(err) => Err(err),
            Ok(_) => Err(SyncError::protocol(
                "unexpected pending state after ok create-organization response",
            )),
        },
        OrganizationCreationStatus::Received => {
            let raw = http_result?;
            handle_received_organization_creation(storage, client, req, &durable, &raw)
        }
    }
}

fn handle_received_organization_creation<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    req: &CreateOrganizationSubmitRequest,
    durable: &OrganizationProvisioningAttempt,
    raw: &Value,
) -> Result<CreateOrganizationOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let response = parse_create_organization_response(raw)?;
    if let Some(replaces_id) = req.replaces_organization_id.as_deref() {
        let signer_pk = req
            .replacement_signer_public_key
            .as_deref()
            .ok_or_else(|| {
                SyncError::protocol(
                    "replacement_signer_public_key is required to verify replacement",
                )
            })?;
        let verifier_pk = resolve_replacement_verifier_key(
            storage,
            client,
            &req.user_id,
            &response,
            signer_pk,
            &req.now_iso,
        )?;
        let verified = verify_organization_replacement_response(
            &response,
            replaces_id,
            &req.user_id,
            &verifier_pk,
        )?;
        pin_organization_replacement_checkpoints(storage, &verified, &req.now_iso)?;
    }
    let adopted_replacement = response.organization_id != durable.organization_id
        || response.root_container_id != durable.root_container_id;
    if adopted_replacement
        && (req.replaces_organization_id.is_none() || response.user_id != req.user_id)
    {
        return Err(SyncError::protocol(
            "organization provisioning returned an unexpected organization",
        ));
    }
    #[cfg(feature = "billing")]
    let keep_for_native_restore = req.native_subscription_restore;
    #[cfg(not(feature = "billing"))]
    let keep_for_native_restore = false;
    if req.replaces_organization_id.is_none() && !keep_for_native_restore {
        let _ = delete_org_provisioning_attempt(
            storage,
            &durable.replaced_organization_id,
            &req.user_id,
            Some(&durable.organization_id),
        )?;
    }
    Ok(CreateOrganizationOutcome::Created {
        response: Box::new(response),
        adopted_replacement,
    })
}

/// Finalizes a previously provisioned purged personal-organization replacement
/// by loading the stored attempt, setting `finalizeReplacement: true`,
/// submitting `POST /organizations`, verifying its signed authorization, and
/// removing the stored attempt on completion.
///
/// # Errors
/// Returns [`SyncError`] if no stored attempt exists, ownership/consistency
/// checks fail, HTTP fails, or replacement authorization verification fails.
pub fn finalize_organization_replacement<S, H, K>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    replaced_organization_id: &str,
    user_id: &str,
    signer_public_key: &[u8],
    now_iso: &str,
) -> Result<CreateOrganizationResponse, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let stored = get_org_provisioning_attempt(storage, replaced_organization_id)?
        .ok_or_else(|| SyncError::protocol("organization replacement attempt is unavailable"))?;
    if stored.user_id != user_id {
        return Err(SyncError::protocol(
            "stored organization replacement attempt belongs to another user",
        ));
    }
    let mut body: Value = serde_json::from_str(&stored.serialized_artifacts).map_err(|e| {
        SyncError::Protocol(format!("stored replacement attempt invalid JSON: {e}"))
    })?;
    validate_attempt_body(&body, &stored)?;
    let obj = body.as_object_mut().ok_or_else(|| {
        SyncError::protocol("stored replacement attempt body must be a JSON object")
    })?;
    obj.insert("finalizeReplacement".to_owned(), Value::Bool(true));
    obj.insert(
        "replacesOrganizationId".to_owned(),
        Value::String(replaced_organization_id.to_owned()),
    );
    let raw = client.post_json_verified(storage, "/organizations", Some(&body), true)?;
    let response = parse_create_organization_response(&raw)?;
    let verifier_pk = resolve_replacement_verifier_key(
        storage,
        client,
        user_id,
        &response,
        signer_public_key,
        now_iso,
    )?;
    let verified = verify_organization_replacement_response(
        &response,
        replaced_organization_id,
        user_id,
        &verifier_pk,
    )?;
    pin_organization_replacement_checkpoints(storage, &verified, now_iso)?;
    let _ = delete_org_provisioning_attempt(
        storage,
        replaced_organization_id,
        user_id,
        Some(&stored.organization_id),
    )?;
    Ok(response)
}

/// Removes the durable native-subscription-restore provisioning attempt for
/// `(user_id, organization_id)` once subscription claim completes.
///
/// # Errors
/// Returns [`SyncError`] if the stored attempt conflicts with `(user_id, organization_id)`.
#[cfg(feature = "billing")]
pub fn remove_native_restore_provisioning_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    user_id: &str,
    organization_id: &str,
) -> Result<bool, SyncError> {
    let key = format!("native-subscription-restore:{user_id}");
    let Some(stored) = get_org_provisioning_attempt(storage, &key)? else {
        return Ok(true);
    };
    if stored.user_id != user_id || stored.organization_id != organization_id {
        return Err(SyncError::protocol(
            "stored native restore provisioning attempt is inconsistent",
        ));
    }
    Ok(delete_org_provisioning_attempt(
        storage,
        &key,
        user_id,
        Some(organization_id),
    )?)
}

fn provisioning_attempt_key(req: &CreateOrganizationSubmitRequest) -> String {
    if let Some(replaced) = req.replaces_organization_id.as_deref() {
        return replaced.to_owned();
    }
    #[cfg(feature = "billing")]
    if req.native_subscription_restore {
        return format!("native-subscription-restore:{}", req.user_id);
    }
    req.organization_id.clone()
}

/// Stores `candidate`, or loads the request stored earlier for the same intent.
fn load_or_save_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &OrganizationProvisioningAttempt,
) -> Result<(OrganizationProvisioningAttempt, Value), SyncError> {
    let durable = load_or_save_org_provisioning_attempt(storage, candidate)?;
    if durable.user_id != candidate.user_id {
        return Err(SyncError::protocol(
            "stored organization provisioning attempt belongs to another user",
        ));
    }
    let body: Value = serde_json::from_str(&durable.serialized_artifacts).map_err(|e| {
        SyncError::Protocol(format!("stored provisioning attempt invalid JSON: {e}"))
    })?;
    validate_attempt_body(&body, &durable)?;
    Ok((durable, body))
}

/// The user key that the Admins group's secret is wrapped for.
fn founder_key(body: &Value) -> Option<&str> {
    body.pointer("/initialAdminGroup/initialGroupPolicy/memberEnvelopes/0/memberKeyFingerprint")?
        .as_str()
}

fn validate_attempt_body(
    body: &Value,
    attempt: &OrganizationProvisioningAttempt,
) -> Result<(), SyncError> {
    let obj = req_obj(body, "provisioning_attempt")?;
    let org_id = req_non_empty_str(obj, "organizationId", "provisioning_attempt")?;
    let root_id = req_non_empty_str(obj, "rootContainerId", "provisioning_attempt")?;
    let user_id = req_non_empty_str(obj, "userId", "provisioning_attempt")?;
    if org_id != attempt.organization_id
        || root_id != attempt.root_container_id
        || user_id != attempt.user_id
    {
        return Err(SyncError::protocol(
            "stored organization provisioning attempt is inconsistent",
        ));
    }
    Ok(())
}

fn parse_create_organization_response(
    value: &Value,
) -> Result<CreateOrganizationResponse, SyncError> {
    let ctx = "create_organization_response";
    let root = req_obj(value, ctx)?;
    let root_bundle_digest = req_non_empty_str(root, "rootBundleDigest", ctx)?;
    if !is_sha256_hex(&root_bundle_digest) {
        return Err(SyncError::protocol(
            "create_organization_response rootBundleDigest must be 64-char hex",
        ));
    }
    let replacement_authorization = match root.get("replacementAuthorization") {
        None | Some(Value::Null) => None,
        Some(v) => Some(OrganizationReplacementAuthorization::from_json(v)?),
    };
    let _ = opt_str(root, "organizationProfileDocumentId", ctx)?;
    Ok(CreateOrganizationResponse {
        organization_id: req_non_empty_str(root, "organizationId", ctx)?,
        user_id: req_non_empty_str(root, "userId", ctx)?,
        root_container_id: req_non_empty_str(root, "rootContainerId", ctx)?,
        root_metadata_document_id: req_non_empty_str(root, "rootMetadataDocumentId", ctx)?,
        root_metadata_access_epoch: req_u64(root, "rootMetadataAccessEpoch", ctx)?,
        root_metadata_access_state_hash: req_non_empty_str(
            root,
            "rootMetadataAccessStateHash",
            ctx,
        )?,
        root_bundle_digest,
        organization_metadata_container_id: req_non_empty_str(
            root,
            "organizationMetadataContainerId",
            ctx,
        )?,
        replacement_authorization,
        raw: value.clone(),
    })
}
