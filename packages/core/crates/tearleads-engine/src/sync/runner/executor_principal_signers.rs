//! Per-state principal-policy signer resolution and device-chain monotonicity
//! enforcement (matching TypeScript `principalPolicySigners.ts`).

use tearleads_core::canonical::{ArtifactSigner, StringMap, parse_artifact_signer};

use crate::admin::policy_types::PrincipalHeadRef;
use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::runner::executor_chains::TrustedUserChainHistory;
use crate::sync::runner::parse::policy_parse::parse_ordered_policy_signers;
pub(in crate::sync) use crate::sync::runner::parse::trust_parse::collect_bundle_group_refs;
pub(crate) use crate::sync::runner::parse::trust_parse::collect_projection_group_refs;
use crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire;
use crate::sync::trust::principal_sync::PrincipalPolicySignerKey;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ReferencedGroupTarget {
    pub(crate) organization_id: String,
    pub(crate) head: PrincipalHeadRef,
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
pub(crate) fn resolve_policy_signers_for_bundle(
    bundle: PolicyBundleWire<'_>,
    signer_public_keys: &crate::sync::WriterKeyMap,
    histories: &StringMap<TrustedUserChainHistory>,
) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
    let ordered_signers = parse_ordered_policy_signers(bundle)?;

    let mut high_water_by_user: StringMap<u64> = StringMap::new();
    let mut resolved: StringMap<PrincipalPolicySignerKey> = StringMap::new();

    for (_ver, signer) in ordered_signers {
        let (uid, device_id, fp) = (signer.user_id, signer.device_id, signer.key_fingerprint);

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
    signer_public_keys: &crate::sync::WriterKeyMap,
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
