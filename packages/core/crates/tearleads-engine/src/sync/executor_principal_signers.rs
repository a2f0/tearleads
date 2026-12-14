//! Per-state principal-policy signer resolution and device-chain monotonicity
//! enforcement (matching TypeScript `principalPolicySigners.ts`).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};

use super::document_sync_types::WriterKeyIdentity;
use super::executor_chains::TrustedUserChainHistory;
use super::http::SyncHttpClient;
use super::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, PrincipalPolicySyncOutcome,
    verify_principal_policy_bundle_json,
};
use super::{SyncError, is_sha256_hex, validate_path_segment};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ReferencedGroupTarget {
    pub(super) organization_id: String,
    pub(super) head: ExpectedPrincipalHead,
}

/// Collects every referenced `group` principal head cited anywhere inside a
/// served `ContainerWriterProjection` or `DocumentWriterProjection`, reading
/// top-level `bundle.state.*`, `bundle.manifest.organizationId`, and
/// `bundle.event.{event,body}.*`.
pub(super) fn collect_projection_group_refs(
    projection: &Value,
    out: &mut Vec<ReferencedGroupTarget>,
) {
    let mut visit_array = |arr: Option<&Vec<Value>>| {
        for bundle in arr.into_iter().flatten() {
            collect_bundle_group_refs(bundle, out);
        }
    };
    for field in [
        "path",
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        visit_array(projection.get(field).and_then(Value::as_array));
    }
    for level in projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(
            level
                .get("containerManifestHistory")
                .and_then(Value::as_array),
        );
    }
    for p in projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(p.get("path").and_then(Value::as_array));
    }
    for p in projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        visit_array(p.as_array());
    }
    if let Some(m) = projection.get("documentManifest") {
        collect_bundle_group_refs(m, out);
    }
    for p in projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        collect_projection_group_refs(p, out);
    }
}

fn collect_bundle_group_refs(bundle: &Value, out: &mut Vec<ReferencedGroupTarget>) {
    // Only use organizationId carried inside the signed bundle itself (never
    // fall back to an unsigned outer projection wrapper field).
    let org_id = bundle
        .get("state")
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .or_else(|| {
            bundle
                .get("manifest")
                .and_then(|m| m.get("organizationId"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            bundle
                .get("event")
                .and_then(|e| e.get("event"))
                .and_then(|e| e.get("organizationId"))
                .and_then(Value::as_str)
        });
    let Some(org_id) = org_id else {
        return;
    };
    let sources = [
        bundle
            .get("state")
            .and_then(|s| s.get("referencedPrincipalHeads")),
        bundle
            .get("event")
            .and_then(|e| e.get("body"))
            .and_then(|b| b.get("referencedPrincipalHeads")),
    ];
    for arr in sources.into_iter().flatten().filter_map(Value::as_array) {
        for h in arr {
            push_group_target(org_id, h, out);
        }
    }
    if let Some(single) = bundle
        .get("event")
        .and_then(|e| e.get("body"))
        .and_then(|b| b.get("referencedPrincipalHead"))
    {
        push_group_target(org_id, single, out);
    }
}

fn push_group_target(org_id: &str, h: &Value, out: &mut Vec<ReferencedGroupTarget>) {
    if h.get("principalType").and_then(Value::as_str) != Some("group") {
        return;
    }
    let (Some(pid), Some(ver), Some(ep), Some(fp), Some(sh)) = (
        h.get("principalId").and_then(Value::as_str),
        h.get("version").and_then(Value::as_u64),
        h.get("keyEpoch").and_then(Value::as_u64),
        h.get("keyFingerprint").and_then(Value::as_str),
        h.get("stateHash").and_then(Value::as_str),
    ) else {
        return;
    };
    out.push(ReferencedGroupTarget {
        organization_id: org_id.to_owned(),
        head: ExpectedPrincipalHead {
            principal_type: "group".to_owned(),
            principal_id: pid.to_owned(),
            version: ver,
            key_epoch: ep,
            key_fingerprint: fp.to_owned(),
            state_hash: sh.to_owned(),
        },
    });
}

/// Resolves and validates the exact per-state [`PrincipalPolicySignerKey`] set
/// for every state in a fetched principal policy bundle (`previousStates` +
/// `currentState`), binding each state's `signerDeviceId` to the verified user
/// device chain and enforcing device-chain monotonicity across policy versions:
///
/// - `ArtifactSigner::Root` verifies ONLY against the user's root signing key
///   (a device key cannot pose as a root signer).
/// - `ArtifactSigner::Device { device_id, state_hash }` requires the device to
///   have been active at `state_hash` in the user's verified device chain.
/// - Ordered states (`version` ascending) enforce monotonicity: once an earlier
///   policy state cites a chain version `>= dev.removed_version`, no later
///   policy state may be signed by `dev`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on malformed policy state entries or
/// [`SyncError::Crypto`] when any signer lacks a verified chain, cites a device
/// inactive at that state, violates device-removal monotonicity, or spoofs a
/// root signer with a non-root key.
pub fn resolve_policy_signers_for_bundle(
    bundle: &Value,
    signer_public_keys: &super::WriterKeyMap,
    histories: &StringMap<TrustedUserChainHistory>,
) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
    let mut ordered_states: Vec<(u64, &Value)> = Vec::new();
    if let Some(prev_arr) = bundle.get("previousStates").and_then(Value::as_array) {
        for entry in prev_arr {
            let state = entry
                .get("state")
                .ok_or_else(|| SyncError::protocol("policy previousStates entry missing state"))?;
            let ver = req_state_version(state)?;
            ordered_states.push((ver, state));
        }
    }
    let cur_state = bundle
        .get("currentState")
        .ok_or_else(|| SyncError::protocol("policy bundle missing currentState"))?;
    let cur_ver = req_state_version(cur_state)?;
    ordered_states.push((cur_ver, cur_state));
    tearleads_core::canonical::sort_stable_by_key(&mut ordered_states, |(ver, _)| *ver);

    let mut high_water_by_user: StringMap<u64> = StringMap::new();
    let mut resolved: StringMap<PrincipalPolicySignerKey> = StringMap::new();

    for (_ver, state) in ordered_states {
        let uid = req_state_str(state, "signerUserId")?;
        let device_id = req_state_str(state, "signerDeviceId")?;
        let fp = req_state_str(state, "signerUserKeyFingerprint")?;

        let pk = match parse_artifact_signer(device_id) {
            ArtifactSigner::Root => {
                // Root-signed states carry `signerDeviceId = "root"` with no
                // device-chain state hash, so they do not advance
                // `high_water_by_user` (matching TS `principalSignerKey.ts`).
                resolve_root_policy_signer(uid, device_id, fp, signer_public_keys, histories)?
            }
            ArtifactSigner::Device {
                device_id: dev_id,
                state_hash,
            } => {
                let hist = histories.get(uid).ok_or_else(|| {
                    SyncError::Crypto(format!(
                        "policy state device signer {uid}/{device_id} lacks verified device chain"
                    ))
                })?;
                let (cited_ver, removed_ver, dev_pk) = hist
                    .resolve_device_citation(dev_id, state_hash, fp)
                    .ok_or_else(|| {
                        SyncError::Crypto(format!(
                            "policy state signer {uid}/{device_id} ({fp}) is not active at cited chain state"
                        ))
                    })?;
                if let Some(rem_ver) = removed_ver
                    && high_water_by_user.get(uid).is_some_and(|&hw| hw >= rem_ver)
                {
                    return Err(SyncError::Crypto(format!(
                        "policy state signer device {uid}/{dev_id} was already removed in an earlier policy state"
                    )));
                }
                if let Some(entry) = high_water_by_user.get_or_insert_with(uid, || 0) {
                    *entry = (*entry).max(cited_ver);
                }
                dev_pk.to_vec()
            }
        };

        let key = format!("{uid}\0{fp}");
        if !resolved.contains_key(&key) {
            let _ = resolved.insert(
                key,
                PrincipalPolicySignerKey {
                    user_id: uid.to_owned(),
                    signing_key_fingerprint: fp.to_owned(),
                    signing_public_key: pk,
                },
            );
        }
    }

    Ok(resolved.into_values_vec())
}

fn resolve_root_policy_signer(
    uid: &str,
    device_id: &str,
    fp: &str,
    signer_public_keys: &super::WriterKeyMap,
    histories: &StringMap<TrustedUserChainHistory>,
) -> Result<Vec<u8>, SyncError> {
    if let Some(hist) = histories.get(uid) {
        let (root_fp, root_pk) = hist.root_signer();
        if root_fp != fp {
            return Err(SyncError::Crypto(format!(
                "policy state root signer {uid}/{device_id} fingerprint {fp} disagrees with root key {root_fp}"
            )));
        }
        return Ok(root_pk.to_vec());
    }
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, device_id, fp)) {
        return Ok(pk.clone());
    }
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, "root", fp)) {
        return Ok(pk.clone());
    }
    let root_label = format!("signing-key:{fp}");
    if let Some(pk) = signer_public_keys.get(&WriterKeyIdentity::new(uid, &root_label, fp)) {
        return Ok(pk.clone());
    }
    if parse_artifact_signer(device_id) == ArtifactSigner::Root
        && let Some((_, pk)) = signer_public_keys.iter().find(|(id, _)| {
            id.writer_user_id == uid
                && id.writer_key_fingerprint == fp
                && parse_artifact_signer(&id.writer_device_id) == ArtifactSigner::Root
        })
    {
        return Ok(pk.clone());
    }
    Err(SyncError::Crypto(format!(
        "missing trusted root policy signer key for {uid}/{device_id} ({fp})"
    )))
}

fn req_state_version(state: &Value) -> Result<u64, SyncError> {
    state
        .get("version")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .ok_or_else(|| SyncError::protocol("policy state missing positive version"))
}

/// Parameters for [`sync_principal_policy_with_resolver`].
#[derive(Debug, Clone, Copy)]
pub struct PrincipalPolicyResolveSyncRequest<'a> {
    /// Owning organization ID pinned to `(principal_type, principal_id)`.
    pub organization_id: &'a str,
    /// `"organization"` or `"group"`.
    pub principal_type: &'a str,
    /// Principal identifier.
    pub principal_id: &'a str,
    /// Optional external-authority anchor JSON.
    pub external_authority: Option<&'a Value>,
    /// Optional expected head reference that the fetched policy chain must satisfy.
    pub expected_reference: Option<&'a ExpectedPrincipalHead>,
    /// Current ISO-8601 timestamp for checkpoint persistence.
    pub now_iso: &'a str,
}

/// Synchronizes a principal policy bundle via `GET /principals/{type}/{id}/policy`,
/// invoking `resolve_signers` on the fetched bundle BEFORE verifying ML-DSA-87
/// signatures and advancing `principal_policy_checkpoints`.
///
/// Enables single-pass peer device-chain warming plus strict per-state
/// [`resolve_policy_signers_for_bundle`] enforcement without checkpointing any
/// unverified policy bundle.
///
/// # Errors
/// Returns [`SyncError`] (or the caller error `E` via `From<SyncError>`) on HTTP
/// failure, signer resolution/binding refusal, keying/signature refusal,
/// ownership conflict, rollback, or equivocation.
pub fn sync_principal_policy_with_resolver<S, H, K, E, F>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    mut resolve_signers: F,
) -> Result<PrincipalPolicySyncOutcome, E>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    E: From<SyncError>,
    F: FnMut(
        &mut S,
        &mut SyncHttpClient<'_, H, K>,
        &Value,
    ) -> Result<Vec<PrincipalPolicySignerKey>, E>,
{
    if req.principal_type != "organization" && req.principal_type != "group" {
        return Err(SyncError::Protocol(format!(
            "unsupported principal_type: {}",
            req.principal_type
        ))
        .into());
    }
    validate_path_segment(req.principal_id, "principalId")?;
    let existing_cp = pin_principal_policy_owner(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
    )
    .map_err(SyncError::from)?;
    let (path, sent_conditional) = build_policy_fetch_path(req, &existing_cp.pin)?;
    let bundle = client.get_json(&path, true)?;
    if bundle.get("unchanged").and_then(Value::as_bool) == Some(true) {
        verify_unchanged_policy_response(&bundle, &existing_cp.pin, sent_conditional)?;
        return Ok(PrincipalPolicySyncOutcome::Unchanged {
            checkpoint: existing_cp,
        });
    }
    let signers = resolve_signers(storage, client, &bundle)?;
    let head = verify_principal_policy_bundle_json(
        &bundle,
        &signers,
        req.external_authority,
        req.expected_reference,
        &existing_cp,
    )?;
    let ver_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?;
    let checkpoint = advance_principal_policy_checkpoint(
        storage,
        req.principal_type,
        req.principal_id,
        req.organization_id,
        ver_i64,
        &head.state_hash,
        req.now_iso,
    )
    .map_err(SyncError::from)?;
    Ok(PrincipalPolicySyncOutcome::Updated {
        head,
        checkpoint,
        bundle,
    })
}

fn build_policy_fetch_path(
    req: &PrincipalPolicyResolveSyncRequest<'_>,
    pin: &PrincipalPolicyPin,
) -> Result<(String, bool), SyncError> {
    if let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = pin
        && req.expected_reference.is_none()
    {
        if !is_sha256_hex(state_hash) {
            return Err(SyncError::protocol(
                "stored principal policy checkpoint state_hash is invalid hex",
            ));
        }
        return Ok((
            format!(
                "/principals/{}/{}/policy?ifVersion={version}&ifStateHash={state_hash}",
                req.principal_type, req.principal_id
            ),
            true,
        ));
    }
    Ok((
        format!(
            "/principals/{}/{}/policy",
            req.principal_type, req.principal_id
        ),
        false,
    ))
}

fn verify_unchanged_policy_response(
    bundle: &Value,
    pin: &PrincipalPolicyPin,
    sent_conditional: bool,
) -> Result<(), SyncError> {
    if !sent_conditional {
        return Err(SyncError::protocol(
            "server returned unchanged: true for an unconditional policy request",
        ));
    }
    let PrincipalPolicyPin::Pinned {
        version,
        state_hash,
        ..
    } = pin
    else {
        return Err(SyncError::protocol(
            "server returned unchanged: true without an existing local policy pin",
        ));
    };
    let head = bundle
        .get("head")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("unchanged policy response missing head"))?;
    let srv_ver = head.get("version").and_then(Value::as_u64);
    let srv_hash = head.get("stateHash").and_then(Value::as_str);
    if srv_ver != u64::try_from(*version).ok() || srv_hash != Some(state_hash.as_str()) {
        return Err(SyncError::protocol(
            "unchanged policy response head disagreed with local checkpoint",
        ));
    }
    Ok(())
}

fn req_state_str<'a>(state: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    state
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("policy state missing {field}")))
}
