//! Organization policy history (`loadPolicyHistory`) and verified user identity
//! (`importVerifiedUser`) reads: what local state answers, and how results are
//! encoded.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::group_commit::directory_member_identity;
use tearleads_engine::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, VerifiedPrincipalHistorySummary,
};
use tearleads_engine::admin::policy_history_directory::{GroupHistoryReadStep, GroupRole};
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

use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_verified_read::{PreparedRead, ReadOutput, VerifiedRead};

/// Adds the signers the sync executor already trusts to the caller's.
pub(crate) fn merge_trusted_signers(
    mut signers: Vec<PrincipalPolicySignerKey>,
    executor: Option<&DefaultSyncLaneExecutor>,
) -> Vec<PrincipalPolicySignerKey> {
    for (id, public_key) in executor
        .into_iter()
        .flat_map(DefaultSyncLaneExecutor::signer_public_keys)
    {
        if !signers.iter().any(|s| {
            s.user_id == id.writer_user_id && s.signing_key_fingerprint == id.writer_key_fingerprint
        }) {
            signers.push(PrincipalPolicySignerKey {
                user_id: id.writer_user_id.clone(),
                signing_key_fingerprint: id.writer_key_fingerprint.clone(),
                signing_public_key: public_key.clone(),
            });
        }
    }
    signers
}

pub(crate) fn prepare_load_policy_history(
    executor: Option<&DefaultSyncLaneExecutor>,
    spec: OrgWorkflowSpec,
    now_ms: u64,
) -> Result<PreparedRead, SyncError> {
    let OrgWorkflowSpec::LoadPolicyHistory {
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        signers,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected LoadPolicyHistory spec".to_owned(),
        ));
    };
    let is_group = principal_type == "group";
    let read = PolicyHistoryRead {
        organization_id,
        principal_type,
        principal_id,
        source: PolicyHistorySource::Principal {
            pinned_state_hash,
            stage_id: None,
        },
        signers: merge_trusted_signers(signers, executor),
        external_authority: None,
        expected_references: Vec::new(),
        now_epoch_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
    };
    Ok(PreparedRead::Remote(if is_group {
        VerifiedRead::GroupHistory(Box::new(GroupHistoryReadStep::new(read)))
    } else {
        VerifiedRead::PolicyHistory(Box::new(PolicyHistoryReadStep::new(read)))
    }))
}

/// The page is read beside whatever the engine shares with sync, so it only
/// borrows the signers that sync already trusts.
pub(crate) fn prepare_load_policy_history_page(
    executor: Option<&DefaultSyncLaneExecutor>,
    mut read: PolicyHistoryPageRead,
    now_ms: u64,
) -> PreparedRead {
    read.history.signers = merge_trusted_signers(read.history.signers, executor);
    read.history.now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    PreparedRead::Remote(VerifiedRead::PolicyHistoryPage(Box::new(
        PolicyHistoryPageReadStep::new(read),
    )))
}

/// `group_role` is what the organization's policy says the principal is, if it
/// is a group.
pub(crate) fn encode_policy_history(
    summary: VerifiedPrincipalHistorySummary,
    group_role: Option<GroupRole>,
) -> Value {
    let external_authority = summary.external_authority();
    let mut head_json = summary.head.to_json();
    if let Some(obj) = head_json.as_object_mut() {
        obj.insert(
            "encapsulationPublicKey".to_owned(),
            Value::String(summary.encapsulation_public_key),
        );
        obj.insert(
            "memberUserIds".to_owned(),
            serde_json::Value::from(summary.member_user_ids),
        );
    }
    tearleads_engine::json_obj! {
        "scopeId": summary.scope_id,
        "head": head_json,
        "currentBundle": summary.current_bundle,
        "groupRole": group_role.map(GroupRole::as_str),
        "externalAuthority": external_authority,
        "indexRootHash": summary.index_root_hash,
        "treeSize": summary.tree_size,
        "pagesFetched": summary.pages_fetched,
    }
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
) -> Result<PreparedRead, SyncError> {
    let OrgWorkflowSpec::ImportVerifiedUser {
        organization_id,
        user_id,
        provenance,
        expected_signing_key_fingerprint,
        expected_encapsulation_key_fingerprint,
        expected_bundle_fingerprint,
        use_cached_pin,
        pin_only,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected ImportVerifiedUser spec".to_owned(),
        ));
    };
    let expected = ExpectedUserIdentityFingerprints {
        signing_key_fingerprint: expected_signing_key_fingerprint.as_deref(),
        encapsulation_key_fingerprint: expected_encapsulation_key_fingerprint.as_deref(),
        bundle_fingerprint: expected_bundle_fingerprint.as_deref(),
        signed_bundle_fingerprint: None,
    };
    if *pin_only {
        let Some(cached) = get_trusted_user_identity_pin(storage, api_origin, user_id)?
            .filter(|pin| pin.provenance >= *provenance)
        else {
            return Ok(not_found());
        };
        verify_cached_user_identity_pin(api_origin, user_id, &cached, expected)?;
        return Ok(PreparedRead::Local((
            encode_linkable_user(&cached, true)?,
            Vec::new(),
        )));
    }
    if *use_cached_pin
        && let Some(cached) = get_trusted_user_identity_pin(storage, api_origin, user_id)?
    {
        verify_cached_user_identity_pin(api_origin, user_id, &cached, expected)?;
        if cached.provenance >= *provenance {
            return Ok(PreparedRead::Local(encode_imported_user(&cached)?));
        }
        return Ok(PreparedRead::RaisePin {
            pin: Box::new(TrustedUserIdentityPin {
                provenance: *provenance,
                ..cached
            }),
            fetch: UserIdentityReadStep::new(user_id, *provenance, expected),
        });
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
    Ok(PreparedRead::Remote(VerifiedRead::UserIdentity(
        UserIdentityReadStep::new(user_id, *provenance, expected),
    )))
}
