//! Native Rust additional-organization provisioning (`POST /organizations`)
//! using the caller's enrolled device signing key and latest user key epoch
//! from local SQLite, reusing the founding organization bundle builders and
//! atomic SQLite bootstrap persistence shared with `POST /auth/register`.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::device_enrollments::UserDeviceEnrollment;
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::subsystems::identity::USER_KEY_EPOCH_STALE_ERROR_CODE;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;

use super::current_enrollment::load_current_enrollment;
use super::derive_registration_organization_id;
use super::device_enrollment::{decode_enrollment_keys, decode_key_epoch_secrets};
use super::register::build_founding_organization_bundle;
use super::register_persist::{OrgBootstrapPersistInput, persist_organization_bootstrap};
use super::register_policies::RegistrationAuthorContext;
use super::register_priming::{PrimedBootstrapProjections, build_primed_bootstrap_projections};
use super::register_types::{
    ProvisionedSystemContainerSpec, assemble_org_provisioning_body_fields,
};
use crate::admin::http::AdminHttpClient;
use crate::admin::org_create::{
    CreateOrganizationOutcome, CreateOrganizationSubmitRequest,
    OrganizationReplacementAuthorization, sign_organization_replacement_authorization,
    submit_organization_creation,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};

/// Input parameters for [`provision_organization`].
#[derive(Debug)]
pub struct ProvisionOrganizationInput<'a> {
    /// Authenticated user creating the additional organization.
    pub user_id: &'a str,
    /// Optional organization profile display name.
    pub organization_profile_name: Option<&'a str>,
    /// Optional founding admin roster-profile nickname (defaults to `"You"`).
    pub roster_profile_nickname: Option<&'a str>,
    /// Optional additional app-owned system containers provisioned atomically.
    pub system_containers: &'a [ProvisionedSystemContainerSpec],
    /// Purged personal organization being replaced, if any.
    pub replaces_organization_id: Option<&'a str>,
    /// Whether this organization is provisioned as the destination of a native
    /// subscription restore (`nativeSubscriptionRestore: true` on the wire).
    #[cfg(feature = "billing")]
    pub native_subscription_restore: bool,
    /// Canonical ISO-8601 `signedAt` / local persistence timestamp.
    pub now_iso: &'a str,
}

/// Verified additional-organization provisioning result returned by [`provision_organization`].
#[derive(Debug, Clone)]
pub struct ProvisionedOrganization {
    /// Committed organization `UUIDv4`.
    pub organization_id: String,
    /// Authenticated founding admin user `UUIDv4`.
    pub user_id: String,
    /// Committed root container `UUIDv4`.
    pub root_container_id: String,
    /// Committed root metadata document `UUIDv4`.
    pub root_metadata_document_id: String,
    /// Committed organization metadata container `UUIDv4`.
    pub organization_metadata_container_id: String,
    /// Committed roster profiles container `UUIDv4`.
    pub roster_profile_container_id: String,
    /// Committed `rootBundleDigest`.
    pub root_bundle_digest: String,
    /// `true` iff another device's signed replacement genesis won.
    pub adopted_replacement: bool,
    /// Full validated wire response JSON.
    pub raw: Value,
    /// Locally authored container/document writer projections and KEKs to prime
    /// into the live sync executor.
    pub primed: PrimedBootstrapProjections,
}

/// Authors a fresh organization using this install's enrolled device signing
/// key and latest user key epoch, submits `POST /organizations` durably via
/// [`submit_organization_creation`], and atomically persists the founding
/// principal policies, containers, seeded snapshots, and projections into SQLite.
///
/// The key comes from the newest state of the user's device chain that this
/// device has verified. If the server knows a newer one, the chain is read and
/// the organization is authored once more.
///
/// # Errors
/// Returns [`SyncError`] if no active device enrollment or trusted self identity
/// pin is stored, crypto/signing fails, the server refuses the request, or
/// local SQLite persistence fails.
pub fn provision_organization<S, H, K, C, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &ProvisionOrganizationInput<'_>,
) -> Result<ProvisionedOrganization, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut read_again = false;
    loop {
        let enrollment = load_current_enrollment(
            storage,
            client.as_sync_client_mut(),
            crypto,
            input.user_id,
            read_again,
            input.now_iso,
        )?;
        match provision_with_enrollment(storage, client, crypto, rng, input, &enrollment) {
            Err(SyncError::HttpStatus { code, .. })
                if !read_again && code.as_deref() == Some(USER_KEY_EPOCH_STALE_ERROR_CODE) =>
            {
                read_again = true;
            }
            outcome => return outcome,
        }
    }
}

#[allow(clippy::too_many_lines)]
pub(crate) fn provision_with_enrollment<S, H, K, C, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &ProvisionOrganizationInput<'_>,
    enrollment: &UserDeviceEnrollment,
) -> Result<ProvisionedOrganization, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    #[cfg(feature = "billing")]
    let native_subscription_restore = input.native_subscription_restore;
    #[cfg(not(feature = "billing"))]
    let native_subscription_restore = false;
    if native_subscription_restore && input.replaces_organization_id.is_some() {
        return Err(SyncError::protocol(
            "nativeSubscriptionRestore cannot be combined with replacesOrganizationId",
        ));
    }

    let api_origin = client.as_sync_client().api_origin().to_owned();
    let device_keys = decode_enrollment_keys(enrollment)?;
    let epoch_secrets = decode_key_epoch_secrets(&enrollment.key_epoch_secrets)?;
    let latest_epoch_secret = epoch_secrets.last().ok_or_else(|| {
        SyncError::protocol(
            "Creating an organization requires an enrolled user device encryption key",
        )
    })?;
    let user_key_epoch = u64::try_from(epoch_secrets.len()).unwrap_or(1);

    let root_pin =
        get_trusted_user_identity_pin(storage, &api_origin, input.user_id)?.ok_or_else(|| {
            SyncError::protocol(
                "Creating an organization requires a trusted local root identity pin",
            )
        })?;
    let root_signing_pk = decode_canonical_base64(&root_pin.signing_public_key)
        .ok_or_else(|| SyncError::crypto("stored root signingPublicKey is not canonical base64"))?;
    let root_recovery_pk =
        decode_canonical_base64(&root_pin.encapsulation_public_key).ok_or_else(|| {
            SyncError::crypto("stored root encapsulationPublicKey is not canonical base64")
        })?;

    let signer_key_fp = hex_lower(&sha256_bytes(&device_keys.signing_public_key));
    let signer_device_id = format!(
        "device:{}:{}",
        enrollment.device_id, enrollment.chain_state_hash
    );

    let root_container_id = random_uuid_v4(rng)?;
    // Only the personal organization can be replaced, and its id tells that it is the
    // personal one, as after a registration.
    let organization_id = if input.replaces_organization_id.is_some() {
        derive_registration_organization_id(&root_container_id)
    } else {
        random_uuid_v4(rng)?
    };
    let org_metadata_container_id = random_uuid_v4(rng)?;

    let ctx = RegistrationAuthorContext {
        api_origin: &api_origin,
        user_id: input.user_id,
        organization_id: &organization_id,
        root_signing_public_key: &root_signing_pk,
        root_recovery_public_key: &root_recovery_pk,
        signer_signing_public_key: &device_keys.signing_public_key,
        signer_signing_secret_key: &device_keys.signing_secret_key,
        signer_key_fingerprint: &signer_key_fp,
        signer_device_id: &signer_device_id,
        user_device_state_hash: &enrollment.chain_state_hash,
        user_key_epoch,
        user_epoch_secret: latest_epoch_secret,
        signed_at: input.now_iso,
    };

    let commit_ts_secs = i64::try_from(client.as_sync_client().now_ms() / 1_000).unwrap_or(0);
    let bundle = build_founding_organization_bundle(
        crypto,
        rng,
        &RecipientCheckpoints::load(storage)?,
        &ctx,
        &root_container_id,
        &org_metadata_container_id,
        input.organization_profile_name,
        input.roster_profile_nickname,
        input.system_containers,
        commit_ts_secs,
    )?;

    let mut req_map = serde_json::Map::new();
    assemble_org_provisioning_body_fields(
        &mut req_map,
        &ctx,
        &bundle.admin_policy,
        &bundle.member_policy,
        &bundle.org_policy,
        &bundle.root_container,
        &bundle.root_meta_doc,
        &bundle.org_meta_slot,
        &bundle.org_meta_container,
        &bundle.org_meta_doc,
        &bundle.org_profile_doc,
        &bundle.roster_slot,
        &bundle.roster_container,
        &bundle.roster_meta_doc,
        &bundle.roster_profile_doc,
        &bundle.custom_containers,
    );
    if let Some(replaced_org_id) = input.replaces_organization_id {
        let unsigned = OrganizationReplacementAuthorization {
            replaces_organization_id: replaced_org_id.to_owned(),
            organization_id: organization_id.clone(),
            root_container_id: root_container_id.clone(),
            user_id: input.user_id.to_owned(),
            organization_state_hash: bundle.org_policy.state_hash.clone(),
            admin_group_id: bundle.admin_policy.principal_id.clone(),
            admin_group_state_hash: bundle.admin_policy.state_hash.clone(),
            member_group_id: bundle.member_policy.principal_id.clone(),
            member_group_state_hash: bundle.member_policy.state_hash.clone(),
            root_manifest_hash: bundle.root_container.manifest_hash.clone(),
            root_metadata_document_id: bundle.root_meta_doc.document_id.clone(),
            signer_device_id: signer_device_id.clone(),
            signer_key_fingerprint: signer_key_fp.clone(),
            signature: String::new(),
        };
        let signed_auth = sign_organization_replacement_authorization(
            rng,
            &unsigned,
            &device_keys.signing_public_key,
            &device_keys.signing_secret_key,
        )?;
        let _ = req_map.insert(
            "replacesOrganizationId".to_owned(),
            Value::String(replaced_org_id.to_owned()),
        );
        let _ = req_map.insert("replacementAuthorization".to_owned(), signed_auth.to_json());
    }
    #[cfg(feature = "billing")]
    if input.native_subscription_restore {
        let _ = req_map.insert("nativeSubscriptionRestore".to_owned(), Value::Bool(true));
    }
    let request_body = Value::Object(req_map);
    let creation_intent =
        (input.replaces_organization_id.is_none() && !native_subscription_restore).then(|| {
            let sys_json: Vec<Value> = input
                .system_containers
                .iter()
                .map(|c| {
                    crate::json_obj! {
                        "icon": &c.icon,
                        "name": &c.name,
                        "slotNamespace": &c.slot_namespace,
                    }
                })
                .collect();
            crate::json_obj! {
                "encapsulationPublicKey": root_pin.encapsulation_public_key,
                "organizationProfileName": input.organization_profile_name,
                "provisionedSystemContainers": sys_json,
                "rosterProfileNickname": input.roster_profile_nickname,
                "signingPublicKey": root_pin.signing_public_key,
                "userId": input.user_id,
            }
            .to_string()
        });

    let outcome = submit_organization_creation(
        storage,
        client,
        &CreateOrganizationSubmitRequest {
            user_id: input.user_id.to_owned(),
            organization_id: organization_id.clone(),
            root_container_id: root_container_id.clone(),
            request_body,
            creation_intent,
            replaces_organization_id: input.replaces_organization_id.map(str::to_owned),
            #[cfg(feature = "billing")]
            native_subscription_restore: input.native_subscription_restore,
            replacement_signer_public_key: input
                .replaces_organization_id
                .map(|_| device_keys.signing_public_key.clone()),
            now_iso: input.now_iso.to_owned(),
        },
    )?;

    let (response, adopted_replacement) = match outcome {
        CreateOrganizationOutcome::Created {
            response,
            adopted_replacement,
        } => (response, adopted_replacement),
        CreateOrganizationOutcome::StaleUserKeyEpoch => {
            return Err(SyncError::HttpStatus {
                status: 409,
                code: Some(USER_KEY_EPOCH_STALE_ERROR_CODE.to_owned()),
                message:
                    "User key epoch is stale; refresh device chain before creating organization"
                        .to_owned(),
                retry_after_ms: None,
                body: None,
            });
        }
        CreateOrganizationOutcome::CreationPurged => {
            return Err(SyncError::HttpStatus {
                status: 410,
                code: Some("organization_creation_purged".to_owned()),
                message: "Organization creation was purged".to_owned(),
                retry_after_ms: None,
                body: None,
            });
        }
    };

    if adopted_replacement
        || response.organization_id != organization_id
        || response.root_container_id != root_container_id
    {
        return Ok(ProvisionedOrganization {
            organization_id: response.organization_id,
            user_id: response.user_id,
            root_container_id: response.root_container_id,
            root_metadata_document_id: response.root_metadata_document_id,
            organization_metadata_container_id: response.organization_metadata_container_id,
            roster_profile_container_id: String::new(),
            root_bundle_digest: response.root_bundle_digest,
            adopted_replacement,
            raw: response.raw,
            primed: PrimedBootstrapProjections::default(),
        });
    }

    let mut committed_set = StringSet::new();
    for field in [
        "committedCoreMetadataUpdateIds",
        "committedProfileUpdateIds",
    ] {
        if let Some(arr) = response.raw.get(field).and_then(Value::as_array) {
            for item in arr {
                if let Some(id) = item.as_str().filter(|s| !s.is_empty()) {
                    committed_set.insert(id.to_owned());
                }
            }
        }
    }

    if let Some(sys_arr) = response
        .raw
        .get("systemContainers")
        .and_then(Value::as_array)
    {
        let ack_cids: tearleads_core::canonical::StringSet = sys_arr
            .iter()
            .filter_map(|e| {
                e.get("container")
                    .and_then(|c| c.get("containerId"))
                    .and_then(Value::as_str)
            })
            .collect();
        for (plan, meta_doc, _) in &bundle.custom_containers {
            if ack_cids.contains(plan.container_id.as_str()) {
                let _ = committed_set.insert(meta_doc.seed_update_id.clone());
            }
        }
    }

    let containers_to_persist = bundle.containers_to_persist();
    let profile_docs = bundle.profile_docs_to_persist();
    persist_organization_bootstrap(
        storage,
        &OrgBootstrapPersistInput {
            founder_user_id: input.user_id,
            organization_id: &response.organization_id,
            root_signing_public_key: None,
            policies: &[
                &bundle.admin_policy,
                &bundle.member_policy,
                &bundle.org_policy,
            ],
            containers: &containers_to_persist,
            profile_docs: &profile_docs,
            committed_update_ids: &committed_set,
            commit_lsn: None,
            now_iso: input.now_iso,
            adopt_local_tree: false,
        },
    )?;

    let primed = build_primed_bootstrap_projections(&response.organization_id, &bundle)?;

    Ok(ProvisionedOrganization {
        organization_id: response.organization_id,
        user_id: response.user_id,
        root_container_id: response.root_container_id,
        root_metadata_document_id: response.root_metadata_document_id,
        organization_metadata_container_id: response.organization_metadata_container_id,
        roster_profile_container_id: bundle.roster_container_id,
        root_bundle_digest: response.root_bundle_digest,
        adopted_replacement: false,
        raw: response.raw,
        primed,
    })
}
