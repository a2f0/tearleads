//! Wire JSON parsing helpers for cached and fetched principal policy snapshots
//! used by [`crate::online_sync_orgs`] and `tearleads seed --roster`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, OrganizationAuthorityDescriptor, PrincipalGrantEntry,
    PrincipalHeadRef, PrincipalMemberEnvelope, PrincipalProjectionEntry,
    parse_organization_authority_descriptor,
};
use tearleads_engine::sync::{OrganizationAdmins, VerifiedPolicyBundleRef};

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;

pub(crate) fn extract_member_envelopes_array(val: Option<&Value>) -> Option<&Vec<Value>> {
    val.and_then(|v| {
        v.as_array()
            .or_else(|| v.get("envelopes").and_then(Value::as_array))
    })
}

pub(crate) fn json_field_str(obj: &Value, field: &str) -> String {
    obj.get(field)
        .map_or_else(|| "null".to_owned(), Value::to_string)
}

pub(crate) fn json_array_field_str(obj: &Value, field: &str) -> String {
    obj.get(field)
        .filter(|v| v.is_array())
        .map_or_else(|| "[]".to_owned(), Value::to_string)
}

pub(crate) fn json_member_envelopes_str(obj: &Value) -> String {
    extract_member_envelopes_array(obj.get("currentMemberEnvelopes")).map_or_else(
        || "[]".to_owned(),
        |arr| Value::Array(arr.clone()).to_string(),
    )
}

pub(crate) fn parse_policy_snapshot(
    state: &Value,
    state_hash: &str,
    payload: Option<&Value>,
    projection: Option<&Value>,
    grants: Option<&Value>,
    member_envelopes: Option<&Value>,
) -> Option<CurrentPrincipalPolicySnapshot> {
    let head = PrincipalHeadRef::from_json(&json!({
        "principalType": state.get("principalType").cloned().unwrap_or(Value::Null),
        "principalId": state.get("principalId").cloned().unwrap_or(Value::Null),
        "version": state.get("version").cloned().unwrap_or(Value::Null),
        "keyEpoch": state.get("keyEpoch").cloned().unwrap_or(Value::Null),
        "stateHash": state_hash,
        "keyFingerprint": state.get("keyFingerprint").cloned().unwrap_or(Value::Null),
    }))
    .ok()?;
    let encapsulation_public_key = state
        .get("encapsulationPublicKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_owned();
    let payload_ciphertext = payload
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let projection_entries = projection
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|m| {
                    Some(PrincipalProjectionEntry {
                        user_id: m.get("userId")?.as_str()?.to_owned(),
                        role: m.get("role")?.as_str()?.to_owned(),
                        identity_bundle_fingerprint: m
                            .get("identityBundleFingerprint")?
                            .as_str()?
                            .to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let grant_entries = grants
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|g| {
                    Some(PrincipalGrantEntry {
                        container_id: g.get("containerId")?.as_str()?.to_owned(),
                        access_level: g.get("accessLevel")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let env_entries = extract_member_envelopes_array(member_envelopes)
        .map(|items| {
            items
                .iter()
                .filter_map(|e| {
                    Some(PrincipalMemberEnvelope {
                        user_id: e.get("userId")?.as_str()?.to_owned(),
                        user_device_state_hash: e.get("userDeviceStateHash")?.as_str()?.to_owned(),
                        user_key_epoch: e.get("userKeyEpoch")?.as_u64()?,
                        member_key_fingerprint: e.get("memberKeyFingerprint")?.as_str()?.to_owned(),
                        kem_cipher_text: e.get("kemCipherText")?.as_str()?.to_owned(),
                        wrapped_key: e.get("wrappedKey")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(CurrentPrincipalPolicySnapshot {
        head,
        encapsulation_public_key,
        payload_ciphertext,
        projection: projection_entries,
        grants: grant_entries,
        member_envelopes: env_entries,
    })
}

/// Collects `(signerUserId, signerDeviceId)` pairs referenced by a policy
/// bundle's `currentState` and `previousStates`.
#[must_use]
pub(crate) fn collect_policy_bundle_signer_refs(bundle: &Value) -> BTreeSet<(String, String)> {
    let mut signer_refs = BTreeSet::new();
    let mut collect_state = |state: &Value| {
        if let Some(uid) = state
            .get("signerUserId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let did = state
                .get("signerDeviceId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = signer_refs.insert((uid.to_owned(), did.to_owned()));
        }
    };
    if let Some(cur) = bundle.get("currentState") {
        collect_state(cur);
    }
    if let Some(prevs) = bundle.get("previousStates").and_then(Value::as_array) {
        for prev in prevs {
            if let Some(st) = prev.get("state") {
                collect_state(st);
            }
        }
    }
    signer_refs
}

/// Orders an organization descriptor's group heads so its reserved `Admins`
/// group is always verified first before any group that may cite `Admins` as
/// `externalAuthority`.
#[must_use]
pub(crate) fn ordered_org_group_ids(desc: &OrganizationAuthorityDescriptor) -> Vec<String> {
    let mut ids = Vec::with_capacity(desc.group_heads.len());
    if desc
        .group_heads
        .iter()
        .any(|h| h.principal_id == desc.admin_group_id)
    {
        ids.push(desc.admin_group_id.clone());
    }
    for head in &desc.group_heads {
        if head.principal_id != desc.admin_group_id {
            ids.push(head.principal_id.clone());
        }
    }
    ids
}

/// Builds verified [`OrganizationAdmins`] authority for verifying a non-admin
/// group policy bundle inside `organization_id` when the session has already
/// verified both the organization policy and its `Admins` group policy.
pub(crate) fn verified_org_admins_for_group(
    session: &CliSyncSession,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
) -> Result<Option<OrganizationAdmins>, CliError> {
    if principal_type != "group" {
        return Ok(None);
    }
    let Some(org_bundle) = session
        .verified_policy_bundles
        .get(&("organization".to_owned(), organization_id.to_owned()))
    else {
        return Ok(None);
    };
    let Some(payload_ct) = org_bundle
        .pointer("/currentPayload/ciphertext")
        .and_then(Value::as_str)
    else {
        return Ok(None);
    };
    let Ok(descriptor) = parse_organization_authority_descriptor(payload_ct) else {
        return Ok(None);
    };
    if principal_id == descriptor.admin_group_id {
        return Ok(None);
    }
    let Some(admins_bundle) = session
        .verified_policy_bundles
        .get(&("group".to_owned(), descriptor.admin_group_id))
    else {
        return Ok(None);
    };
    Ok(Some(OrganizationAdmins::from_verified_bundles(
        organization_id,
        VerifiedPolicyBundleRef::from_verified_json(org_bundle),
        VerifiedPolicyBundleRef::from_verified_json(admins_bundle),
    )?))
}

/// Rebuilds a verified wire-shaped policy bundle JSON object from a cached
/// [`tearleads_client::repos::principal_policy::PrincipalPolicyBundle`] row.
#[must_use]
pub(crate) fn cached_bundle_to_json(
    cached: &tearleads_client::repos::principal_policy::PrincipalPolicyBundle,
) -> Option<Value> {
    let mut state_val = serde_json::from_str::<Value>(&cached.current_state_json).ok()?;
    if let Some(obj) = state_val.as_object_mut()
        && !obj.contains_key("stateHash")
    {
        let _ = obj.insert(
            "stateHash".to_owned(),
            Value::String(cached.state_hash.clone()),
        );
    }
    Some(json!({
        "currentState": state_val,
        "currentPayload": serde_json::from_str::<Value>(&cached.current_payload_json).unwrap_or(Value::Null),
        "currentProjection": serde_json::from_str::<Value>(&cached.current_projection_json).unwrap_or_else(|_| json!([])),
        "currentGrants": serde_json::from_str::<Value>(&cached.current_grants_json).unwrap_or_else(|_| json!([])),
        "currentMemberEnvelopes": serde_json::from_str::<Value>(&cached.current_member_envelopes_json).unwrap_or_else(|_| json!([])),
        "previousStates": serde_json::from_str::<Value>(&cached.previous_states_json).unwrap_or_else(|_| json!([])),
    }))
}

/// Pins a user's known authentic root identity (`SelfPin`) so subsequent
/// device-chain verification binds strictly to `derived.keys` rather than
/// trusting an unverified server-served identity bundle.
pub(crate) fn pin_self_identity<S: tearleads_client::ports::StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    user_id: &str,
    derived: &crate::io_ctx::DerivedIdentity,
    now_iso: &str,
) -> Result<String, CliError> {
    use tearleads_client::repos::identity_pins::{
        IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
    };
    use tearleads_core::hash::sha256_bytes;
    use tearleads_core::keying::base64::encode_canonical_base64;
    use tearleads_engine::sync::hex_lower;

    let root_enc_fp = hex_lower(&sha256_bytes(&derived.keys.encapsulation_public_key));
    let _ = upsert_trusted_user_identity_pin(
        storage,
        &TrustedUserIdentityPin {
            identity_trust_domain: api_origin.to_owned(),
            user_id: user_id.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&derived.keys.signing_public_key),
            signing_key_fingerprint: derived.signing_fingerprint.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(
                &derived.keys.encapsulation_public_key,
            ),
            encapsulation_key_fingerprint: root_enc_fp.clone(),
            first_seen_at: now_iso.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )?;
    Ok(root_enc_fp)
}

/// Fetches and cryptographically verifies `user_id`'s device state chain
/// pinned against their locally derived root identity (`derived`).
pub(crate) fn sync_own_device_chain<S, H, K>(
    storage: &mut S,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<'_, H, K>,
    derived: &crate::io_ctx::DerivedIdentity,
    user_id: &str,
    now_iso: &str,
) -> Result<tearleads_engine::sync::device_chain::SyncedUserDeviceChain, CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: tearleads_client::ports::ClockPort + ?Sized,
{
    use tearleads_engine::sync::device_chain::{SyncUserDeviceChainParams, sync_user_device_chain};
    Ok(sync_user_device_chain(
        storage,
        client,
        SyncUserDeviceChainParams {
            user_id,
            root_signing_public_key: &derived.keys.signing_public_key,
            root_recovery_public_key: &derived.keys.encapsulation_public_key,
            starting_chain: None,
            now_iso,
        },
    )?)
}

/// Opened user encryption keys and latest target decoded from the owner's own
/// verified device chain.
pub(crate) struct OpenedOwnDeviceKeys {
    pub(crate) epoch1_secret_key: Option<zeroize::Zeroizing<Vec<u8>>>,
    pub(crate) latest_secret_key: Option<zeroize::Zeroizing<Vec<u8>>>,
    pub(crate) latest_target: Option<tearleads_engine::sync::mutations::UserEncryptionTarget>,
}

/// Fetches and opens the owner's enrolled user encryption key epochs using the
/// root recovery key, updating `user_sk_map` and returning [`OpenedOwnDeviceKeys`].
pub(crate) fn open_own_device_keys<S, H, K, C>(
    storage: &mut S,
    client: &mut tearleads_engine::sync::http::SyncHttpClient<'_, H, K>,
    crypto: &C,
    derived: &crate::io_ctx::DerivedIdentity,
    own_user_id: &str,
    synced: &tearleads_engine::sync::device_chain::SyncedUserDeviceChain,
    user_sk_map: &mut tearleads_core::canonical::StringMap<zeroize::Zeroizing<Vec<u8>>>,
) -> Result<OpenedOwnDeviceKeys, CliError>
where
    S: tearleads_client::ports::StoragePort + ?Sized,
    H: tearleads_client::ports::HttpPort + ?Sized,
    K: tearleads_client::ports::ClockPort + ?Sized,
    C: tearleads_client::ports::BulkCryptoPort + ?Sized,
{
    use tearleads_core::hash::sha256_bytes;
    use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
    use tearleads_engine::sync::device_chain::fetch_and_open_user_device_keys;
    use tearleads_engine::sync::hex_lower;
    use tearleads_engine::sync::mutations::UserEncryptionTarget;

    let mut epoch1_secret_key = None;
    let mut latest_secret_key = None;
    let mut latest_target = None;
    if let Some(head_state) = synced.advance.head.as_ref() {
        let epochs = fetch_and_open_user_device_keys(
            storage,
            client,
            crypto,
            &synced.chain,
            head_state,
            &derived.keys.encapsulation_secret_key,
        )?;
        let mut latest: Option<(u32, Vec<u8>, zeroize::Zeroizing<Vec<u8>>)> = None;
        for (&epoch, secret) in &epochs.secrets_by_epoch {
            let pair = derive_user_encryption_key_pair(secret)?;
            let fp = hex_lower(&sha256_bytes(&pair.public_key));
            if epoch == 1 {
                epoch1_secret_key = Some(pair.secret_key.clone());
            }
            let _ = user_sk_map.insert(fp, pair.secret_key.clone());
            if latest.as_ref().is_none_or(|(e, _, _)| epoch >= *e) {
                latest = Some((epoch, pair.public_key, pair.secret_key));
            }
        }
        if let Some((epoch, pk, sk)) = latest {
            latest_secret_key = Some(sk);
            let key_fingerprint = hex_lower(&sha256_bytes(&pk));
            latest_target = Some(UserEncryptionTarget {
                user_id: own_user_id.to_owned(),
                user_device_state_hash: synced.checkpoint.state_hash.clone(),
                user_key_epoch: epoch,
                key_fingerprint,
                public_key: pk,
            });
        }
    }
    Ok(OpenedOwnDeviceKeys {
        epoch1_secret_key,
        latest_secret_key,
        latest_target,
    })
}

pub(crate) fn new_seed_admin_client_with_manifest<
    'a,
    H: tearleads_client::ports::HttpPort + ?Sized,
>(
    api_origin: &'a str,
    admin_http: &'a mut H,
    admin_clock: &'a tearleads_host::clock_rng::NativeClock,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    tracer: &crate::trace::Tracer,
    manifest: Option<tearleads_core::transparency::TransparencyTrustManifest>,
) -> Result<
    tearleads_engine::admin::http::AdminHttpClient<'a, H, tearleads_host::clock_rng::NativeClock>,
    CliError,
> {
    let mut admin_client =
        tearleads_engine::admin::http::AdminHttpClient::new(api_origin, admin_http, admin_clock)?;
    admin_client.set_transparency_manifest(manifest);
    let wait_tracer = tracer.clone();
    admin_client.set_preparation_wait_hook(move |delay_ms| {
        wait_tracer.event(&format!("waiting {delay_ms}ms for server preparation"));
        std::thread::sleep(std::time::Duration::from_millis(delay_ms.min(5_000)));
    });
    admin_client.set_session(auth_session.clone())?;
    Ok(admin_client)
}

pub(crate) fn with_seed_admin_client<F, T, W>(
    http_factory: &F,
    api_origin: &str,
    auth_session: &tearleads_engine::sync::http::SessionContext,
    tracer: &crate::trace::Tracer,
    work: W,
) -> Result<T, CliError>
where
    F: crate::io_ctx::HttpPortFactory,
    W: FnOnce(
        &mut tearleads_engine::admin::http::AdminHttpClient<
            '_,
            crate::trace::TracingHttpPort<F::Port>,
            tearleads_host::clock_rng::NativeClock,
        >,
    ) -> Result<T, CliError>,
{
    let admin_clock = tearleads_host::clock_rng::NativeClock;
    let raw_admin_http = http_factory.create(api_origin)?;
    let mut admin_http =
        crate::trace::TracingHttpPort::new(raw_admin_http, api_origin, tracer.clone());
    let mut admin_client = new_seed_admin_client_with_manifest(
        api_origin,
        &mut admin_http,
        &admin_clock,
        auth_session,
        tracer,
        crate::io_ctx::load_env_transparency_manifest()?,
    )?;
    work(&mut admin_client)
}

/// Retries `step` up to [`crate::sync_transfer::MAX_STALE_USER_RETRIES`] times
/// when it fails with `RecipientBehind(User(uid))`, invoking `on_stale` to
/// refresh the stale user's verified device chain before the next attempt.
pub(crate) fn retry_on_stale_user<Ctx, T>(
    ctx: &mut Ctx,
    mut step: impl FnMut(&mut Ctx) -> Result<T, CliError>,
    mut on_stale: impl FnMut(&mut Ctx, &str, usize) -> Result<(), CliError>,
) -> Result<T, CliError> {
    for attempt in 0..=crate::sync_transfer::MAX_STALE_USER_RETRIES {
        match step(ctx) {
            Ok(out) => return Ok(out),
            Err(err) if attempt < crate::sync_transfer::MAX_STALE_USER_RETRIES => {
                let stale_uid = crate::sync_transfer::stale_recipient_user_id(&err).ok_or(err)?;
                on_stale(ctx, &stale_uid, attempt + 1)?;
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!("loop always returns on the final attempt")
}

impl crate::sync_transfer::PersonalAccountContext {
    pub(crate) fn require_online_seed_keys(
        &self,
    ) -> Result<(Value, zeroize::Zeroizing<Vec<u8>>), CliError> {
        let root_projection = self
            .container_projections
            .get(&self.root_id)
            .cloned()
            .ok_or_else(|| {
                CliError::Runtime("Missing verified personal root projection.".to_owned())
            })?;
        let epoch1 = self
            .sync
            .own_epoch1_encryption_secret_key
            .clone()
            .ok_or_else(|| {
                CliError::Seed(tearleads_engine::seed::SeedError::InvalidSpec(
                    "online seeding requires the enrolled epoch-1 ML-KEM-1024 user encryption secret key for Contacts"
                        .to_owned(),
                ))
            })?;
        Ok((root_projection, epoch1))
    }
}
