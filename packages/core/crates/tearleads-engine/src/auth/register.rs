//! User registration and personal organization bootstrap (`POST /auth/register`)
//! matching `packages/api/src/routes/auth/register.ts` and
//! `packages/client-sdk/src/workflows/registration/registerIdentity.ts`.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use super::derive_registration_organization_id;
use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, author_user_device_state,
    generate_user_device_keys,
};
pub(super) use super::register_bundle::{FoundingOrgBundle, build_founding_organization_bundle};
pub use super::register_org_create::{
    ProvisionOrganizationInput, ProvisionedOrganization, provision_organization,
};
use super::register_persist::{RegistrationPersistInput, persist_registration_state};
use super::register_policies::RegistrationAuthorContext;
use super::register_priming::build_primed_bootstrap_projections;
pub use super::register_types::{
    LEGAL_TERMS_OUTDATED_ERROR_CODE, LEGAL_TERMS_VERSION, LEGAL_TERMS_VERSION_MAX_LENGTH,
    ProvisionedSystemContainerSpec, RegisterUserInput, RegisterUserOutcome, RegisteredIdentity,
};
use super::register_types::{
    assemble_registration_request_body, validate_registration_inputs,
    validate_registration_response,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::http::SyncHttpClient;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{SyncError, hex_lower};

/// Registers a new user identity and personal organization via unauthenticated
/// `POST /auth/register`, verifies the server acknowledgement, and atomically
/// persists the root identity pin, genesis device enrollment/checkpoint,
/// founding principal policies, containers, and seeded documents into SQLite.
///
/// # Errors
/// Returns [`SyncError`] on invalid key material, invalid legal-terms version,
/// crypto/signing failure, unexpected HTTP failure, response mismatch, or
/// SQLite persistence failure.
#[allow(clippy::too_many_lines)]
pub fn register_user<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    input: &RegisterUserInput<'_>,
) -> Result<RegisterUserOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_registration_inputs(input)?;

    let user_id = match input.user_id {
        Some(id) => id.to_owned(),
        None => random_uuid_v4(rng)?,
    };
    let root_container_id = match input.root_container_id {
        Some(id) => id.to_owned(),
        None => random_uuid_v4(rng)?,
    };
    let organization_id = derive_registration_organization_id(&root_container_id);
    let org_metadata_container_id = random_uuid_v4(rng)?;
    let root_signing_fp = hex_lower(&sha256_bytes(&input.root_keys.signing_public_key));
    let signer_device_id = format!("signing-key:{root_signing_fp}");

    let device_keys = generate_user_device_keys(rng)?;
    let mut epoch1_secret = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *epoch1_secret)?;
    let add_spec = AuthoredDeviceSpec {
        device_id: &device_keys.device_id,
        signing_public_key: &device_keys.signing_public_key,
        encapsulation_public_key: &device_keys.encapsulation_public_key,
        label: input.device_label,
        descriptor: input.device_descriptor,
    };
    let empty_labels = tearleads_core::canonical::StringMap::new();
    let genesis_device = author_user_device_state(
        crypto,
        rng,
        &AuthorDeviceStateInput {
            user_id: &user_id,
            root_signing_public_key: &input.root_keys.signing_public_key,
            root_recovery_public_key: &input.root_keys.recovery_public_key,
            previous: None,
            add_devices: &[add_spec],
            remove_device_ids: &[],
            update_device_labels: &empty_labels,
            update_device_descriptors: &tearleads_core::canonical::StringMap::new(),
            key_epoch_secrets: &[*epoch1_secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &input.root_keys.signing_secret_key,
            },
            signed_at: input.now_iso,
        },
    )?;

    let api_origin = client.api_origin().to_owned();
    let ctx = RegistrationAuthorContext {
        api_origin: &api_origin,
        user_id: &user_id,
        organization_id: &organization_id,
        root_signing_public_key: &input.root_keys.signing_public_key,
        root_recovery_public_key: &input.root_keys.recovery_public_key,
        signer_signing_public_key: &input.root_keys.signing_public_key,
        signer_signing_secret_key: &input.root_keys.signing_secret_key,
        signer_key_fingerprint: &root_signing_fp,
        signer_device_id: &signer_device_id,
        user_device_state_hash: &genesis_device.state_hash,
        user_key_epoch: 1,
        user_epoch_secret: &epoch1_secret,
        signed_at: input.now_iso,
    };

    let commit_ts_secs = i64::try_from(client.now_ms() / 1_000).unwrap_or(0);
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

    let req_body = assemble_registration_request_body(
        &ctx,
        input.accepted_legal_terms_version,
        &genesis_device.bundle_json,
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

    let resp = match client.post_json("/auth/register", Some(&req_body), false) {
        Ok(val) => val,
        Err(SyncError::HttpStatus {
            status: 409,
            code: Some(code),
            message,
            ..
        }) if code == LEGAL_TERMS_OUTDATED_ERROR_CODE => {
            return Ok(RegisterUserOutcome::LegalTermsOutdated {
                accepted_version: input.accepted_legal_terms_version.to_owned(),
                message,
            });
        }
        Err(SyncError::HttpStatus {
            status: 409,
            code: None,
            message,
            ..
        }) => {
            return Ok(RegisterUserOutcome::DuplicateSigningKey { message });
        }
        Err(err) => return Err(err),
    };

    let parsed = validate_registration_response(
        &resp,
        &user_id,
        &organization_id,
        &root_container_id,
        &org_metadata_container_id,
    )?;

    let containers_to_persist = bundle.containers_to_persist();
    let profile_docs = bundle.profile_docs_to_persist();
    let mut committed_set = tearleads_core::canonical::StringSet::from_iter(
        parsed.committed_update_ids.iter().cloned(),
    );
    if let Some(sys_arr) = resp
        .get("systemContainers")
        .and_then(serde_json::Value::as_array)
    {
        let ack_cids: tearleads_core::canonical::StringSet = sys_arr
            .iter()
            .filter_map(|e| {
                e.get("container")
                    .and_then(|c| c.get("containerId"))
                    .and_then(serde_json::Value::as_str)
            })
            .collect();
        for (plan, meta_doc, _) in &bundle.custom_containers {
            if ack_cids.contains(plan.container_id.as_str()) {
                let _ = committed_set.insert(meta_doc.seed_update_id.clone());
            }
        }
    }
    persist_registration_state(
        storage,
        &RegistrationPersistInput {
            api_origin: &api_origin,
            user_id: &user_id,
            organization_id: &organization_id,
            root_keys: input.root_keys,
            device_keys: &device_keys,
            genesis_device_bundle: &genesis_device,
            user_epoch1_secret: &epoch1_secret,
            policies: &[
                &bundle.admin_policy,
                &bundle.member_policy,
                &bundle.org_policy,
            ],
            containers: &containers_to_persist,
            profile_docs: &profile_docs,
            committed_update_ids: &committed_set,
            commit_lsn: parsed.commit_lsn.as_deref(),
            now_iso: input.now_iso,
        },
    )?;

    let primed = build_primed_bootstrap_projections(&organization_id, &bundle)?;

    Ok(RegisterUserOutcome::Registered(Box::new(
        RegisteredIdentity {
            user_id,
            organization_id,
            root_container_id,
            root_bundle_digest: parsed.root_bundle_digest,
            root_metadata_document_id: bundle.root_meta_doc.document_id,
            organization_metadata_container_id: org_metadata_container_id,
            roster_profile_container_id: bundle.roster_container_id,
            device_keys,
            device_chain_state_hash: genesis_device.state_hash,
            user_key_epoch1_secret: epoch1_secret,
            login_challenge: parsed.challenge,
            commit_lsn: parsed.commit_lsn,
            commit_lsn_mode: parsed.commit_lsn_mode,
            committed_update_ids: parsed.committed_update_ids,
            primed,
        },
    )))
}
