//! Remote organization policy history verification (`loadPolicyHistory`) and
//! verified user identity import/pinning (`importVerifiedUser`) handlers.

use serde_json::{Value, json};
use tearleads_client::repos::identity_pins::{
    TrustedUserIdentityPin, get_trusted_user_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_history::{
    PrincipalHistoryFetchRequest, ProjectionHistoryFetchRequest,
    fetch_and_verify_principal_policy_history, fetch_and_verify_projection_policy_history,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::auth::{
    ExpectedUserIdentityFingerprints, fetch_and_pin_verified_user_identity,
    verify_expected_identity_fingerprints,
};
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::commands_remote_org_local::OrgWorkflowSpec;
use crate::commands_remote_org_rewrap::warm_executor_from_verified_group_history;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::sync_effects::StepHttpPort;

#[inline(never)]
pub(crate) fn exec_load_policy_history<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let OrgWorkflowSpec::LoadPolicyHistory {
        organization_id,
        principal_type,
        principal_id,
        pinned_state_hash,
        grant,
        known_current_state,
        signers,
        external_authority,
        expected_references,
        stage_id,
    } = spec
    else {
        return Err(SyncError::Protocol(
            "expected LoadPolicyHistory spec".to_owned(),
        ));
    };
    let now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let mut merged_signers = signers.clone();
    if let Some(exec) = executor.as_deref() {
        for (id, pk) in exec.signer_public_keys() {
            if !merged_signers.iter().any(|s| {
                s.user_id == id.writer_user_id
                    && s.signing_key_fingerprint == id.writer_key_fingerprint
            }) {
                merged_signers.push(
                    tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey {
                        user_id: id.writer_user_id.clone(),
                        signing_key_fingerprint: id.writer_key_fingerprint.clone(),
                        signing_public_key: pk.clone(),
                    },
                );
            }
        }
    }
    let summary = if let Some(grant_token) = grant.as_deref() {
        fetch_and_verify_projection_policy_history(
            storage,
            client,
            &ProjectionHistoryFetchRequest {
                organization_id,
                principal_type,
                principal_id,
                grant: grant_token,
                known_current_state: known_current_state.as_ref(),
                signers: &merged_signers,
                external_authority: external_authority.as_ref(),
                expected_references,
                now_iso,
                now_epoch_ms,
            },
        )?
    } else {
        fetch_and_verify_principal_policy_history(
            storage,
            client,
            &PrincipalHistoryFetchRequest {
                organization_id,
                principal_type,
                principal_id,
                pinned_state_hash: pinned_state_hash.as_deref(),
                signers: &merged_signers,
                external_authority: external_authority.as_ref(),
                expected_references,
                now_iso,
                now_epoch_ms,
                stage_id: stage_id.as_deref(),
            },
        )?
    };
    if principal_type == "group"
        && let Some(exec) = executor
    {
        warm_executor_from_verified_group_history(exec, principal_id, &summary);
    }
    let raw_head_json = summary.head.to_json();
    let mut head_json = raw_head_json.clone();
    if let Some(obj) = head_json.as_object_mut() {
        obj.insert(
            "encapsulationPublicKey".to_owned(),
            Value::String(summary.encapsulation_public_key),
        );
        obj.insert("memberUserIds".to_owned(), json!(summary.member_user_ids));
    }
    Ok((
        json!({
            "scopeId": summary.scope_id,
            "head": head_json,
            "currentBundle": summary.current_bundle,
            "externalAuthority": {
                "currentHead": raw_head_json,
                "states": summary.authority_states,
            },
            "indexRootHash": summary.index_root_hash,
            "treeSize": summary.tree_size,
            "pagesFetched": summary.pages_fetched,
        }),
        vec!["org-manager", "system-monitor"],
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

pub(crate) fn encode_user_identity_pin(pin: &TrustedUserIdentityPin, include_found: bool) -> Value {
    let mut val = json!({
        "identityTrustDomain": pin.identity_trust_domain,
        "userId": pin.user_id,
        "signingPublicKey": pin.signing_public_key,
        "signingKeyFingerprint": pin.signing_key_fingerprint,
        "encapsulationPublicKey": pin.encapsulation_public_key,
        "encapsulationKeyFingerprint": pin.encapsulation_key_fingerprint,
        "provenance": pin.provenance.as_str(),
        "firstSeenAt": pin.first_seen_at,
    });
    if include_found && let Some(obj) = val.as_object_mut() {
        obj.insert("found".to_owned(), Value::Bool(true));
    }
    val
}

#[inline(never)]
pub(crate) fn exec_import_verified_user<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &OrgWorkflowSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let OrgWorkflowSpec::ImportVerifiedUser {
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
    };
    let api_origin = client.as_sync_client().api_origin().to_owned();
    if *pin_only {
        let Some(cached) = get_trusted_user_identity_pin(storage, &api_origin, user_id)?
            .filter(|pin| pin.provenance >= *provenance)
        else {
            return Ok((json!({ "found": false }), Vec::new()));
        };
        verify_cached_user_identity_pin(&api_origin, user_id, &cached, expected)?;
        return Ok((encode_user_identity_pin(&cached, true), Vec::new()));
    }
    let pin = if *use_cached_pin
        && let Some(cached) = get_trusted_user_identity_pin(storage, &api_origin, user_id)?
    {
        verify_cached_user_identity_pin(&api_origin, user_id, &cached, expected)?;
        if cached.provenance < *provenance {
            upsert_trusted_user_identity_pin(
                storage,
                &TrustedUserIdentityPin {
                    provenance: *provenance,
                    ..cached
                },
            )?
        } else {
            cached
        }
    } else {
        fetch_and_pin_verified_user_identity(
            storage,
            client.as_sync_client_mut(),
            user_id,
            *provenance,
            now_iso,
            expected,
        )?
    };
    Ok((
        encode_user_identity_pin(&pin, false),
        vec!["contacts", "org-manager"],
    ))
}
