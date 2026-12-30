//! Request/response types and input/acknowledgement validation for
//! [`super::register`].

use serde_json::Value;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_kem1024_is_valid_public_key,
};
use zeroize::Zeroizing;

use super::device_enrollment::RootKeyMaterial;
use super::device_keys::{GeneratedDeviceKeys, UserDeviceDescriptor};
use super::register_containers::BuiltContainerPlan;
use super::register_documents::BuiltSeededDocument;
use super::register_policies::{BuiltPrincipalPolicy, RegistrationAuthorContext};
use super::register_priming::PrimedBootstrapProjections;
use super::req_str;
use crate::sync::{SyncError, is_sha256_hex};

/// Current legal terms revision accepted by the live API (`LEGAL_TERMS_VERSION`).
pub const LEGAL_TERMS_VERSION: &str = "2026-10-22";
/// Server `409` error code emitted when `acceptedLegalTermsVersion` is outdated.
pub const LEGAL_TERMS_OUTDATED_ERROR_CODE: &str = "legal_terms_outdated";
/// Maximum allowed byte length for `acceptedLegalTermsVersion`.
pub const LEGAL_TERMS_VERSION_MAX_LENGTH: usize = 10;

/// Optional app-owned system container to provision atomically with the personal org.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisionedSystemContainerSpec {
    /// Stable slot namespace (e.g. `"tearleads.trash"`).
    pub slot_namespace: String,
    /// Display name written to the container metadata Loro document.
    pub name: String,
    /// Optional icon slug written to the container metadata Loro document.
    pub icon: Option<String>,
}

/// Input parameters for [`super::register::register_user`].
#[derive(Debug)]
pub struct RegisterUserInput<'a> {
    /// Root identity ML-DSA-87 & ML-KEM-1024 keypairs.
    pub root_keys: &'a RootKeyMaterial,
    /// Legal terms version the user explicitly accepted (e.g. [`LEGAL_TERMS_VERSION`]).
    pub accepted_legal_terms_version: &'a str,
    /// Optional explicit user `UUIDv4` (random `UUIDv4` generated if `None`).
    pub user_id: Option<&'a str>,
    /// Optional explicit root container `UUIDv4` (random `UUIDv4` generated if `None`).
    pub root_container_id: Option<&'a str>,
    /// Optional genesis install device display label.
    pub device_label: Option<&'a str>,
    /// Optional genesis install device platform/OS descriptor.
    pub device_descriptor: Option<&'a UserDeviceDescriptor>,
    /// Optional personal organization profile name (defaults to `"Personal Org"`).
    pub organization_profile_name: Option<&'a str>,
    /// Optional self roster-profile nickname (omitted when unnamed so peers do not see `"You"`).
    pub roster_profile_nickname: Option<&'a str>,
    /// Optional additional app-owned system containers provisioned atomically.
    pub system_containers: &'a [ProvisionedSystemContainerSpec],
    /// Canonical ISO-8601 `signedAt` / local persistence timestamp.
    pub now_iso: &'a str,
}

/// Verified registration result returned inside [`RegisterUserOutcome::Registered`].
#[derive(Clone)]
pub struct RegisteredIdentity {
    /// Committed user `UUIDv4`.
    pub user_id: String,
    /// Committed personal organization `UUIDv4`.
    pub organization_id: String,
    /// Committed root container `UUIDv4`.
    pub root_container_id: String,
    /// Committed `rootBundleDigest` acknowledged by the server.
    pub root_bundle_digest: String,
    /// Committed root metadata document `UUIDv4`.
    pub root_metadata_document_id: String,
    /// Committed organization metadata container `UUIDv4`.
    pub organization_metadata_container_id: String,
    /// Committed roster profiles container `UUIDv4`.
    pub roster_profile_container_id: String,
    /// Genesis install device keys persisted in `user_device_enrollments`.
    pub device_keys: GeneratedDeviceKeys,
    /// Genesis device-chain state hash (version 1, 64-hex).
    pub device_chain_state_hash: String,
    /// Genesis user key epoch-1 32-byte secret (zeroized on drop).
    pub user_key_epoch1_secret: Zeroizing<[u8; 32]>,
    /// Immediate 64-hex login challenge returned by `POST /auth/register`.
    pub login_challenge: String,
    /// Optional server WAL commit LSN (`"tracked"` mode).
    pub commit_lsn: Option<String>,
    /// Server commit LSN tracking mode (`"tracked"` or `"untracked"`).
    pub commit_lsn_mode: String,
    /// All committed seed update IDs acknowledged by the server.
    pub committed_update_ids: Vec<String>,
    /// Locally authored container/document writer projections and KEKs to prime
    /// into the live sync executor.
    pub primed: PrimedBootstrapProjections,
}

impl std::fmt::Debug for RegisteredIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredIdentity")
            .field("user_id", &self.user_id)
            .field("organization_id", &self.organization_id)
            .field("root_container_id", &self.root_container_id)
            .field("root_bundle_digest", &self.root_bundle_digest)
            .field("root_metadata_document_id", &self.root_metadata_document_id)
            .field(
                "organization_metadata_container_id",
                &self.organization_metadata_container_id,
            )
            .field(
                "roster_profile_container_id",
                &self.roster_profile_container_id,
            )
            .field("device_keys", &self.device_keys)
            .field("device_chain_state_hash", &self.device_chain_state_hash)
            .field("user_key_epoch1_secret", &"[REDACTED]")
            .field("login_challenge", &"[REDACTED]")
            .field("commit_lsn", &self.commit_lsn)
            .field("commit_lsn_mode", &self.commit_lsn_mode)
            .field("committed_update_ids", &self.committed_update_ids)
            .field("primed", &self.primed)
            .finish()
    }
}

/// Typed outcome of [`super::register::register_user`], separating structured
/// `409` refusals from transport/protocol/verification errors.
#[derive(Debug, Clone)]
pub enum RegisterUserOutcome {
    /// Registration succeeded and local SQLite state was committed atomically.
    Registered(Box<RegisteredIdentity>),
    /// Server returned `409 legal_terms_outdated`; caller must re-prompt terms acceptance.
    LegalTermsOutdated {
        /// The outdated version string submitted in the request.
        accepted_version: String,
        /// Human-readable server message.
        message: String,
    },
    /// Server returned `409` without `legal_terms_outdated` (signing key already registered).
    DuplicateSigningKey {
        /// Human-readable server message.
        message: String,
    },
}

pub(super) struct ParsedRegistrationResponse {
    pub(super) root_bundle_digest: String,
    pub(super) challenge: String,
    pub(super) commit_lsn: Option<String>,
    pub(super) commit_lsn_mode: String,
    pub(super) committed_update_ids: Vec<String>,
}

pub(super) fn validate_registration_inputs(input: &RegisterUserInput<'_>) -> Result<(), SyncError> {
    if input.root_keys.signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(SyncError::Crypto(format!(
            "root signing public key must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes"
        )));
    }
    if input.root_keys.recovery_public_key.len() != ML_KEM1024_PUBLIC_KEY_BYTES
        || !ml_kem1024_is_valid_public_key(&input.root_keys.recovery_public_key)
    {
        return Err(SyncError::crypto(
            "root recovery public key is not a valid ML-KEM-1024 public key",
        ));
    }
    if input.accepted_legal_terms_version.is_empty()
        || input.accepted_legal_terms_version.len() > LEGAL_TERMS_VERSION_MAX_LENGTH
    {
        return Err(SyncError::Protocol(format!(
            "acceptedLegalTermsVersion must be 1..={LEGAL_TERMS_VERSION_MAX_LENGTH} bytes"
        )));
    }
    Ok(())
}

pub(super) fn validate_registration_response(
    resp: &Value,
    expected_user_id: &str,
    expected_org_id: &str,
    expected_root_container_id: &str,
    expected_org_meta_container_id: &str,
) -> Result<ParsedRegistrationResponse, SyncError> {
    let resp_uid = req_str(resp, "userId", "POST /auth/register")?;
    let resp_org = req_str(resp, "organizationId", "POST /auth/register")?;
    let resp_root = req_str(resp, "rootContainerId", "POST /auth/register")?;
    let resp_root_meta = req_str(resp, "rootMetadataDocumentId", "POST /auth/register")?;
    let resp_org_meta = req_str(
        resp,
        "organizationMetadataContainerId",
        "POST /auth/register",
    )?;
    if resp_uid != expected_user_id
        || resp_org != expected_org_id
        || resp_root != expected_root_container_id
        || resp_root_meta != expected_root_container_id
        || resp_org_meta != expected_org_meta_container_id
    {
        return Err(SyncError::protocol(
            "POST /auth/register acknowledgement IDs disagreed with submitted bootstrap",
        ));
    }
    let root_bundle_digest = req_str(resp, "rootBundleDigest", "POST /auth/register")?.to_owned();
    let challenge = req_str(resp, "challenge", "POST /auth/register")?.to_owned();
    if !is_sha256_hex(&challenge) {
        return Err(SyncError::protocol(
            "POST /auth/register returned non-canonical login challenge",
        ));
    }
    let commit_lsn_mode = req_str(resp, "commitLsnMode", "POST /auth/register")?.to_owned();
    if commit_lsn_mode != "tracked" && commit_lsn_mode != "untracked" {
        return Err(SyncError::Protocol(format!(
            "POST /auth/register returned invalid commitLsnMode {commit_lsn_mode}"
        )));
    }
    let commit_lsn = match resp.get("commitLsn") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_non_zero_wal_lsn(s) => Some(s.clone()),
        Some(_) => {
            return Err(SyncError::protocol(
                "POST /auth/register returned invalid commitLsn",
            ));
        }
    };
    if (commit_lsn_mode == "tracked" && commit_lsn.is_none())
        || (commit_lsn_mode == "untracked" && commit_lsn.is_some())
    {
        return Err(SyncError::protocol(
            "POST /auth/register commitLsn disagrees with commitLsnMode",
        ));
    }
    let mut committed_update_ids = Vec::new();
    for field in [
        "committedCoreMetadataUpdateIds",
        "committedProfileUpdateIds",
    ] {
        if let Some(arr) = resp.get(field).and_then(Value::as_array) {
            for item in arr {
                if let Some(id) = item.as_str().filter(|s| !s.is_empty()) {
                    committed_update_ids.push(id.to_owned());
                }
            }
        }
    }
    Ok(ParsedRegistrationResponse {
        root_bundle_digest,
        challenge,
        commit_lsn,
        commit_lsn_mode,
        committed_update_ids,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn assemble_org_provisioning_body_fields(
    req: &mut serde_json::Map<String, Value>,
    ctx: &RegistrationAuthorContext<'_>,
    admin_policy: &BuiltPrincipalPolicy,
    member_policy: &BuiltPrincipalPolicy,
    org_policy: &BuiltPrincipalPolicy,
    root_container: &BuiltContainerPlan,
    root_meta_doc: &BuiltSeededDocument,
    org_meta_slot: &str,
    org_meta_container: &BuiltContainerPlan,
    org_meta_doc: &BuiltSeededDocument,
    org_profile_doc: &BuiltSeededDocument,
    roster_slot: &str,
    roster_container: &BuiltContainerPlan,
    roster_meta_doc: &BuiltSeededDocument,
    roster_profile_doc: &BuiltSeededDocument,
    custom_containers: &[(
        BuiltContainerPlan,
        BuiltSeededDocument,
        &ProvisionedSystemContainerSpec,
    )],
) {
    req.insert("userId".to_owned(), Value::String(ctx.user_id.to_owned()));
    req.insert(
        "organizationId".to_owned(),
        Value::String(ctx.organization_id.to_owned()),
    );
    req.insert(
        "rootContainerId".to_owned(),
        Value::String(root_container.container_id.clone()),
    );
    req.insert(
        "initialAdminGroup".to_owned(),
        crate::json_obj! {
            "groupId": &admin_policy.principal_id,
            "initialGroupPolicy": &admin_policy.request_json,
        },
    );
    req.insert(
        "initialMemberGroup".to_owned(),
        crate::json_obj! {
            "groupId": &member_policy.principal_id,
            "initialGroupPolicy": &member_policy.request_json,
        },
    );
    req.insert(
        "initialOrganizationPolicy".to_owned(),
        org_policy.request_json.clone(),
    );
    req.insert(
        "initialRootContainer".to_owned(),
        root_container.request_json.clone(),
    );
    req.insert(
        "initialRootMetadataDocument".to_owned(),
        root_meta_doc.provisioned_request_json.clone(),
    );
    req.insert(
        "initialOrganizationMetadataContainer".to_owned(),
        system_container_request_json(org_meta_slot, org_meta_container, org_meta_doc),
    );
    req.insert(
        "initialOrganizationProfileDocument".to_owned(),
        org_profile_doc.provisioned_request_json.clone(),
    );
    req.insert(
        "initialRosterProfileContainer".to_owned(),
        system_container_request_json(roster_slot, roster_container, roster_meta_doc),
    );
    req.insert(
        "initialRosterProfileDocument".to_owned(),
        roster_profile_doc.provisioned_request_json.clone(),
    );
    if !custom_containers.is_empty() {
        let items: Vec<Value> = custom_containers
            .iter()
            .map(|(plan, doc, _)| {
                system_container_request_json(
                    plan.system_slot.as_deref().unwrap_or_default(),
                    plan,
                    doc,
                )
            })
            .collect();
        req.insert("initialSystemContainers".to_owned(), Value::Array(items));
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn assemble_registration_request_body(
    ctx: &RegistrationAuthorContext<'_>,
    accepted_legal_terms_version: &str,
    genesis_device_bundle: &Value,
    root_identity_pop: &Value,
    admin_policy: &BuiltPrincipalPolicy,
    member_policy: &BuiltPrincipalPolicy,
    org_policy: &BuiltPrincipalPolicy,
    root_container: &BuiltContainerPlan,
    root_meta_doc: &BuiltSeededDocument,
    org_meta_slot: &str,
    org_meta_container: &BuiltContainerPlan,
    org_meta_doc: &BuiltSeededDocument,
    org_profile_doc: &BuiltSeededDocument,
    roster_slot: &str,
    roster_container: &BuiltContainerPlan,
    roster_meta_doc: &BuiltSeededDocument,
    roster_profile_doc: &BuiltSeededDocument,
    custom_containers: &[(
        BuiltContainerPlan,
        BuiltSeededDocument,
        &ProvisionedSystemContainerSpec,
    )],
) -> Value {
    let mut req = serde_json::Map::new();
    assemble_org_provisioning_body_fields(
        &mut req,
        ctx,
        admin_policy,
        member_policy,
        org_policy,
        root_container,
        root_meta_doc,
        org_meta_slot,
        org_meta_container,
        org_meta_doc,
        org_profile_doc,
        roster_slot,
        roster_container,
        roster_meta_doc,
        roster_profile_doc,
        custom_containers,
    );
    req.insert(
        "signingPublicKey".to_owned(),
        Value::String(encode_canonical_base64(ctx.root_signing_public_key)),
    );
    req.insert(
        "encapsulationPublicKey".to_owned(),
        Value::String(encode_canonical_base64(ctx.root_recovery_public_key)),
    );
    req.insert(
        "acceptedLegalTermsVersion".to_owned(),
        Value::String(accepted_legal_terms_version.to_owned()),
    );
    req.insert(
        "initialUserDeviceState".to_owned(),
        genesis_device_bundle.clone(),
    );
    req.insert("rootIdentityPop".to_owned(), root_identity_pop.clone());
    Value::Object(req)
}

fn is_valid_non_zero_wal_lsn(lsn: &str) -> bool {
    let Some((hi, lo)) = lsn.split_once('/') else {
        return false;
    };
    if !(1..=8).contains(&hi.len()) || !(1..=8).contains(&lo.len()) {
        return false;
    }
    let Ok(hi_val) = u32::from_str_radix(hi, 16) else {
        return false;
    };
    let Ok(lo_val) = u32::from_str_radix(lo, 16) else {
        return false;
    };
    hi_val != 0 || lo_val != 0
}

fn system_container_request_json(
    system_slot: &str,
    plan: &BuiltContainerPlan,
    metadata_doc: &BuiltSeededDocument,
) -> Value {
    crate::json_obj! {
        "systemSlot": system_slot,
        "container": &plan.request_json,
        "metadataDocument": &metadata_doc.base_create_json,
        "initialMetadataSync": &metadata_doc.initial_sync_json,
    }
}
