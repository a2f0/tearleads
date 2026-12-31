//! Reads of a policy history page (`loadPolicyHistoryPage`) and of a verified user
//! identity (`importVerifiedUser`): what local state answers, and how results are
//! encoded.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_effective_user_identity_pin,
    get_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::transparency::TransparencyTrustManifest;
use tearleads_engine::admin::group_commit::directory_member_identity;
use tearleads_engine::admin::policy_history_page_step::{
    PolicyHistoryPageRead, PolicyHistoryPageReadStep,
};
use tearleads_engine::admin::roster_vouching::pin_bundle_fingerprint;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::{
    ExpectedUserIdentityFingerprints, verify_expected_identity_fingerprints,
};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::user_identity_step::UserIdentityReadStep;

use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::commands_verified_read::{PreparedRead, ReadOutput, VerifiedRead};

/// The signers that sync already trusts for `organization_id`. A read looks
/// everybody else up itself.
pub(crate) fn trusted_signers(
    executor: Option<&DefaultSyncLaneExecutor>,
    organization_id: Option<&str>,
) -> Vec<PrincipalPolicySignerKey> {
    let scoped = executor.map(|exec| exec.signers_for_org(organization_id));
    let mut signers: Vec<PrincipalPolicySignerKey> = Vec::new();
    for (id, public_key) in scoped.iter().flat_map(|map| map.iter()) {
        // Sync knows a key by the device as well, and a read refuses a list that has it twice.
        let is_there = signers.iter().any(|it| {
            it.user_id == id.writer_user_id
                && it.signing_key_fingerprint == id.writer_key_fingerprint
        });
        if !is_there {
            signers.push(PrincipalPolicySignerKey {
                user_id: id.writer_user_id.clone(),
                signing_key_fingerprint: id.writer_key_fingerprint.clone(),
                signing_public_key: public_key.clone(),
            });
        }
    }
    signers
}

/// The page is read beside whatever the engine shares with sync, so it only
/// borrows the signers that sync already trusts.
pub(crate) fn prepare_load_policy_history_page(
    executor: Option<&DefaultSyncLaneExecutor>,
    mut read: PolicyHistoryPageRead,
    now_ms: u64,
    transparency_manifest: Option<TransparencyTrustManifest>,
) -> PreparedRead {
    read.history.signers = trusted_signers(executor, Some(&read.history.organization_id));
    read.history.now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    PreparedRead::PolicyHistoryPage(Box::new(
        PolicyHistoryPageReadStep::new(read).with_transparency_manifest(transparency_manifest),
    ))
}

fn verify_cached_user_identity_pin(
    api_origin: &str,
    user_id: &str,
    cached: &TrustedUserIdentityPin,
    expected: ExpectedUserIdentityFingerprints<'_>,
) -> Result<(), SyncError> {
    let signing_pk = decode_canonical_base64(&cached.signing_public_key).ok_or_else(|| {
        SyncError::Crypto("cached user signingPublicKey is not canonical base64".to_owned())
    })?;
    let enc_pk = decode_canonical_base64(&cached.encapsulation_public_key).ok_or_else(|| {
        SyncError::Crypto("cached user encapsulationPublicKey is not canonical base64".to_owned())
    })?;
    verify_expected_identity_fingerprints(
        api_origin,
        user_id,
        &signing_pk,
        &cached.signing_key_fingerprint,
        &enc_pk,
        &cached.encapsulation_key_fingerprint,
        expected,
    )
}

/// Result of `importVerifiedUser` for a pin the caller may rely on.
pub(crate) fn encode_imported_user(pin: &TrustedUserIdentityPin) -> Result<ReadOutput, SyncError> {
    let user = encode_linkable_user(pin, false)?;
    Ok((user, vec!["contacts", "org-manager"]))
}

/// The pin with the fingerprint that an identity link to this user names.
fn encode_linkable_user(
    pin: &TrustedUserIdentityPin,
    include_found: bool,
) -> Result<Value, SyncError> {
    let fingerprint = pin_bundle_fingerprint(&pin.identity_trust_domain, pin)?;
    let mut user = encode_user_identity_pin(pin, include_found);
    if let Some(fields) = user.as_object_mut() {
        fields.insert("bundleFingerprint".to_owned(), Value::String(fingerprint));
    }
    Ok(user)
}

pub(crate) fn encode_user_identity_pin(pin: &TrustedUserIdentityPin, include_found: bool) -> Value {
    let mut val = tearleads_engine::json_obj! {
        "identityTrustDomain": &pin.identity_trust_domain,
        "userId": &pin.user_id,
        "signingPublicKey": &pin.signing_public_key,
        "signingKeyFingerprint": &pin.signing_key_fingerprint,
        "encapsulationPublicKey": &pin.encapsulation_public_key,
        "encapsulationKeyFingerprint": &pin.encapsulation_key_fingerprint,
        "provenance": pin.provenance.as_str(),
        "firstSeenAt": &pin.first_seen_at,
    };
    if include_found && let Some(obj) = val.as_object_mut() {
        obj.insert("found".to_owned(), Value::Bool(true));
    }
    val
}

fn not_found() -> PreparedRead {
    PreparedRead::Local((tearleads_engine::json_obj! { "found": false }, Vec::new()))
}

/// Answers from the local pin when the caller allows it, or prepares the fetch.
///
/// A pin is never replaced, and the server can make people up. So it is not asked who
/// somebody is until a signed policy of the caller's organization names their identity,
/// unless the caller has their identity link. The signed-in user is pinned already.
pub(crate) fn prepare_import_verified_user<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    spec: &OrgWorkflowSpec,
    transparency_manifest: Option<TransparencyTrustManifest>,
) -> Result<PreparedRead, SyncError> {
    let OrgWorkflowSpec::ImportVerifiedUser(import) = spec else {
        return Err(SyncError::Protocol(
            "expected ImportVerifiedUser spec".to_owned(),
        ));
    };
    let crate::org::commands_remote_org_local::ImportVerifiedUserSpec {
        organization_id,
        user_id,
        provenance,
        expected_signing_key_fingerprint,
        expected_encapsulation_key_fingerprint,
        expected_bundle_fingerprint,
        use_cached_pin,
        pin_only,
    } = import.as_ref();
    let expected = ExpectedUserIdentityFingerprints {
        signing_key_fingerprint: expected_signing_key_fingerprint.as_deref(),
        encapsulation_key_fingerprint: expected_encapsulation_key_fingerprint.as_deref(),
        bundle_fingerprint: expected_bundle_fingerprint.as_deref(),
        signed_bundle_fingerprint: None,
    };
    // Checking a verified identity link (`Link`/`SelfPin`) must NEVER be blocked
    // by an unverified org-scoped `Observed` pin from another organization.
    let load_cached_pin = |storage: &mut S| {
        if *provenance >= IdentityPinProvenance::Link {
            get_trusted_user_identity_pin(storage, api_origin, user_id)
        } else {
            get_effective_user_identity_pin(
                storage,
                api_origin,
                organization_id.as_deref(),
                user_id,
            )
        }
    };
    if *pin_only {
        let Some(cached) = load_cached_pin(storage)?.filter(|pin| pin.provenance >= *provenance)
        else {
            return Ok(not_found());
        };
        verify_cached_user_identity_pin(api_origin, user_id, &cached, expected)?;
        return Ok(PreparedRead::Local((
            encode_linkable_user(&cached, true)?,
            Vec::new(),
        )));
    }
    if *use_cached_pin && let Some(cached) = load_cached_pin(storage)? {
        if cached.provenance >= *provenance {
            verify_cached_user_identity_pin(api_origin, user_id, &cached, expected)?;
            return Ok(PreparedRead::Local(encode_imported_user(&cached)?));
        }
        if verify_cached_user_identity_pin(api_origin, user_id, &cached, expected).is_ok() {
            return Ok(PreparedRead::RaisePin {
                pin: Box::new(TrustedUserIdentityPin {
                    provenance: *provenance,
                    ..cached
                }),
                fetch: Box::new(
                    UserIdentityReadStep::for_organization(
                        organization_id.as_deref(),
                        user_id,
                        *provenance,
                        expected,
                    )
                    .with_transparency_manifest(transparency_manifest),
                ),
            });
        }
        if cached.provenance >= IdentityPinProvenance::Link {
            verify_cached_user_identity_pin(api_origin, user_id, &cached, expected)?;
        }
    }
    let mut signed = None;
    if *provenance == IdentityPinProvenance::Observed {
        if let Some(organization_id) = organization_id {
            signed = directory_member_identity(storage, organization_id, user_id)?;
        }
        if signed.is_none() {
            return Ok(not_found());
        }
    }
    let expected = ExpectedUserIdentityFingerprints {
        signed_bundle_fingerprint: signed.as_deref(),
        ..expected
    };
    Ok(PreparedRead::Remote(VerifiedRead::UserIdentity(Box::new(
        UserIdentityReadStep::for_organization(
            organization_id.as_deref(),
            user_id,
            *provenance,
            expected,
        )
        .with_transparency_manifest(transparency_manifest),
    ))))
}

pub(crate) enum VerifiedReadResult {
    UserIdentity(Box<TrustedUserIdentityPin>),
    DeviceList(Vec<tearleads_engine::auth::device_management::UserDeviceSummary>),
}

impl VerifiedReadResult {
    pub(crate) fn encode(self) -> Result<ReadOutput, SyncError> {
        Ok(match self {
            Self::UserIdentity(pin) => encode_imported_user(&pin)?,
            Self::DeviceList(devices) => (
                crate::auth::commands_verified_device_read::encode_device_list(devices),
                Vec::new(),
            ),
        })
    }
}

pub(crate) fn record_verified_read_incident<H: crate::host_bridge::EngineHostCallbacks>(
    storage: &mut crate::host_bridge::HostStoragePort<'_, H>,
    api_origin: &str,
    operation: &str,
    now_iso: &str,
    err: &SyncError,
) {
    use tearleads_engine::sync::step_projection_checkpoints::{
        KeyingIncidentSubject, record_keying_security_incident,
    };
    record_keying_security_incident(
        storage,
        &KeyingIncidentSubject::principal(Some(api_origin), operation),
        err,
        now_iso,
    );
}
