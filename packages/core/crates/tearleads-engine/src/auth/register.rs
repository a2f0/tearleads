//! User registration and personal organization bootstrap (`POST /auth/register`)
//! matching `packages/api/src/routes/auth/register.ts` and
//! `packages/client-sdk/src/workflows/registration/registerIdentity.ts`.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, author_user_device_state,
    generate_user_device_keys,
};
use super::register_containers::{
    BuiltContainerPlan, build_child_system_container_plan, build_root_container_plan,
};
use super::register_documents::{
    BuiltSeededDocument, build_container_metadata_loro_update, build_provisioned_document,
    build_structured_profile_loro_update,
};
use super::register_persist::{
    RegistrationPersistInput, SeededContainerPersistence, SeededProfileDocPersistence,
    persist_registration_state,
};
use super::register_policies::{RegistrationAuthorContext, build_founding_principal_policies};
pub use super::register_types::{
    LEGAL_TERMS_OUTDATED_ERROR_CODE, LEGAL_TERMS_VERSION, LEGAL_TERMS_VERSION_MAX_LENGTH,
    ProvisionedSystemContainerSpec, RegisterUserInput, RegisterUserOutcome, RegisteredIdentity,
};
use super::register_types::{
    assemble_registration_request_body, validate_registration_inputs,
    validate_registration_response,
};
use super::{
    derive_organization_system_slot, derive_registration_organization_id,
    derive_stable_document_id, derive_system_container_id,
};
use crate::sync::document_write::random_uuid_v4;
use crate::sync::http::SyncHttpClient;
use crate::sync::{SyncError, hex_lower};

const ORG_METADATA_SLOT_NAMESPACE: &str = "tearleads.organization-metadata";
const ORG_ROSTER_PROFILES_SLOT_NAMESPACE: &str = "tearleads.organization-roster-profiles";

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
    let empty_labels = BTreeMap::new();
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
            update_device_descriptors: &BTreeMap::new(),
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
        root_keys: input.root_keys,
        root_signing_fp: &root_signing_fp,
        signer_device_id: &signer_device_id,
        genesis_device_state_hash: &genesis_device.state_hash,
        user_epoch1_secret: &epoch1_secret,
        signed_at: input.now_iso,
    };

    let (admin_policy, member_policy, org_policy) = build_founding_principal_policies(
        rng,
        &ctx,
        &root_container_id,
        &org_metadata_container_id,
    )?;

    let commit_ts_secs = i64::try_from(client.now_ms() / 1_000).unwrap_or(0);
    let root_container = build_root_container_plan(
        rng,
        &ctx,
        &root_container_id,
        &root_container_id,
        None,
        &admin_policy,
        None,
    )?;
    let (root_meta_upd, root_meta_vv) =
        build_container_metadata_loro_update(rng, "/", None, commit_ts_secs)?;
    let root_meta_doc = build_provisioned_document(
        crypto,
        rng,
        &ctx,
        &root_container_id,
        &root_container,
        &[&root_container],
        &root_meta_upd,
        root_meta_vv,
    )?;

    let org_meta_slot =
        derive_organization_system_slot(ORG_METADATA_SLOT_NAMESPACE, &organization_id)?;
    let org_meta_container = build_root_container_plan(
        rng,
        &ctx,
        &org_metadata_container_id,
        &org_metadata_container_id,
        Some(&org_meta_slot),
        &admin_policy,
        Some(&member_policy),
    )?;
    let (org_meta_upd, org_meta_vv) =
        build_container_metadata_loro_update(rng, "Organization Metadata", None, commit_ts_secs)?;
    let org_meta_doc = build_provisioned_document(
        crypto,
        rng,
        &ctx,
        &org_metadata_container_id,
        &org_meta_container,
        &[&org_meta_container],
        &org_meta_upd,
        org_meta_vv,
    )?;
    let org_profile_local_id = format!("org-profile:{organization_id}");
    let org_profile_doc = build_org_profile_doc(
        crypto,
        rng,
        &ctx,
        &org_meta_container,
        &org_profile_local_id,
        input.organization_profile_name,
        commit_ts_secs,
    )?;

    let roster_slot =
        derive_organization_system_slot(ORG_ROSTER_PROFILES_SLOT_NAMESPACE, &organization_id)?;
    let roster_container_id = random_uuid_v4(rng)?;
    let roster_container = build_child_system_container_plan(
        rng,
        &ctx,
        &roster_container_id,
        &roster_slot,
        &root_container,
        &admin_policy,
    )?;
    let (roster_meta_upd, roster_meta_vv) =
        build_container_metadata_loro_update(rng, "Roster Profiles", None, commit_ts_secs)?;
    let roster_meta_doc = build_provisioned_document(
        crypto,
        rng,
        &ctx,
        &roster_container_id,
        &roster_container,
        &[&root_container, &roster_container],
        &roster_meta_upd,
        roster_meta_vv,
    )?;
    let roster_profile_local_id = format!("org-profile:{organization_id}:{user_id}");
    let roster_profile_doc = build_roster_profile_doc(
        crypto,
        rng,
        &ctx,
        (&root_container, &roster_container),
        &roster_profile_local_id,
        input.roster_profile_nickname,
        commit_ts_secs,
    )?;

    let mut custom_containers: Vec<(
        BuiltContainerPlan,
        BuiltSeededDocument,
        &ProvisionedSystemContainerSpec,
    )> = Vec::with_capacity(input.system_containers.len());
    for spec in input.system_containers {
        let slot = derive_organization_system_slot(&spec.slot_namespace, &organization_id)?;
        let cid = derive_system_container_id(&root_container_id, &slot);
        let plan = build_child_system_container_plan(
            rng,
            &ctx,
            &cid,
            &slot,
            &root_container,
            &admin_policy,
        )?;
        let (upd, vv) = build_container_metadata_loro_update(
            rng,
            &spec.name,
            spec.icon.as_deref(),
            commit_ts_secs,
        )?;
        let doc = build_provisioned_document(
            crypto,
            rng,
            &ctx,
            &cid,
            &plan,
            &[&root_container, &plan],
            &upd,
            vv,
        )?;
        custom_containers.push((plan, doc, spec));
    }

    let req_body = assemble_registration_request_body(
        &ctx,
        input.accepted_legal_terms_version,
        &genesis_device.bundle_json,
        &admin_policy,
        &member_policy,
        &org_policy,
        &root_container,
        &root_meta_doc,
        &org_meta_slot,
        &org_meta_container,
        &org_meta_doc,
        &org_profile_doc,
        &roster_slot,
        &roster_container,
        &roster_meta_doc,
        &roster_profile_doc,
        &custom_containers,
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

    let mut containers_to_persist = vec![
        SeededContainerPersistence {
            plan: &root_container,
            display_name: "/",
            icon: None,
            metadata_doc: &root_meta_doc,
        },
        SeededContainerPersistence {
            plan: &org_meta_container,
            display_name: "Organization Metadata",
            icon: None,
            metadata_doc: &org_meta_doc,
        },
        SeededContainerPersistence {
            plan: &roster_container,
            display_name: "Roster Profiles",
            icon: None,
            metadata_doc: &roster_meta_doc,
        },
    ];
    for (plan, doc, spec) in &custom_containers {
        containers_to_persist.push(SeededContainerPersistence {
            plan,
            display_name: &spec.name,
            icon: spec.icon.as_deref(),
            metadata_doc: doc,
        });
    }
    let profile_docs = [
        SeededProfileDocPersistence {
            local_id: &org_profile_local_id,
            doc: &org_profile_doc,
        },
        SeededProfileDocPersistence {
            local_id: &roster_profile_local_id,
            doc: &roster_profile_doc,
        },
    ];
    let committed_set: BTreeSet<String> = parsed.committed_update_ids.iter().cloned().collect();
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
            policies: &[&admin_policy, &member_policy, &org_policy],
            containers: &containers_to_persist,
            profile_docs: &profile_docs,
            committed_update_ids: &committed_set,
            commit_lsn: parsed.commit_lsn.as_deref(),
            now_iso: input.now_iso,
        },
    )?;

    Ok(RegisterUserOutcome::Registered(Box::new(
        RegisteredIdentity {
            user_id,
            organization_id,
            root_container_id,
            root_bundle_digest: parsed.root_bundle_digest,
            root_metadata_document_id: root_meta_doc.document_id,
            organization_metadata_container_id: org_metadata_container_id,
            roster_profile_container_id: roster_container_id,
            device_keys,
            device_chain_state_hash: genesis_device.state_hash,
            user_key_epoch1_secret: epoch1_secret,
            login_challenge: parsed.challenge,
            commit_lsn: parsed.commit_lsn,
            commit_lsn_mode: parsed.commit_lsn_mode,
            committed_update_ids: parsed.committed_update_ids,
        },
    )))
}

fn build_org_profile_doc<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    org_meta_container: &BuiltContainerPlan,
    local_id: &str,
    org_profile_name: Option<&str>,
    commit_ts_secs: i64,
) -> Result<BuiltSeededDocument, SyncError> {
    let doc_id = derive_stable_document_id(local_id);
    let mut fields = BTreeMap::new();
    fields.insert(
        "name".to_owned(),
        Some(org_profile_name.unwrap_or("Personal Org").to_owned()),
    );
    let (upd, vv) =
        build_structured_profile_loro_update(rng, "organization_profile", &fields, commit_ts_secs)?;
    build_provisioned_document(
        crypto,
        rng,
        ctx,
        &doc_id,
        org_meta_container,
        &[org_meta_container],
        &upd,
        vv,
    )
}

fn build_roster_profile_doc<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    containers: (&BuiltContainerPlan, &BuiltContainerPlan),
    local_id: &str,
    nickname: Option<&str>,
    commit_ts_secs: i64,
) -> Result<BuiltSeededDocument, SyncError> {
    let (root_container, roster_container) = containers;
    let doc_id = derive_stable_document_id(local_id);
    let mut fields = BTreeMap::new();
    fields.insert(
        "encapsulationPublicKey".to_owned(),
        Some(encode_canonical_base64(&ctx.root_keys.recovery_public_key)),
    );
    fields.insert("isSelf".to_owned(), Some("1".to_owned()));
    fields.insert("userId".to_owned(), Some(ctx.user_id.to_owned()));
    fields.insert(
        "nickname".to_owned(),
        Some(nickname.unwrap_or("You").to_owned()),
    );
    let (upd, vv) = build_structured_profile_loro_update(rng, "contact", &fields, commit_ts_secs)?;
    build_provisioned_document(
        crypto,
        rng,
        ctx,
        &doc_id,
        roster_container,
        &[root_container, roster_container],
        &upd,
        vv,
    )
}
