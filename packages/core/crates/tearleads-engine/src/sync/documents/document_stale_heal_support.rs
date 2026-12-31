//! Support helpers for stale document content-key bundle healing: verified wrap
//! target resolution, container KEK + keyring history collection, prior DEK
//! history recovery (`dek-log` fallback), and authorizing path ref builders.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet, compare_canonical_strings};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_seal::StaleDekLogSpec;
use crate::sync::folders::folder_key_currency::FolderPublicKey;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
    unwrap_document_dek_from_parsed_targets, unwrap_document_dek_from_targets,
};
use crate::sync::keys::crypto_dek_seal::DocumentDekKeyringEntryInput;
use crate::sync::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use crate::sync::projections::{
    DocumentDekRecoveryInput, fetch_document_dek_log, parse_document_dek_log_epochs,
    parse_optional_document_dek_keyring, recover_document_dek_epochs,
};
use crate::sync::transport::http::SyncHttpClient;

#[derive(Debug, Clone)]
pub(in crate::sync) struct VerifiedDocWrapTarget {
    pub(in crate::sync) id: String,
    pub(in crate::sync) manifest_hash: String,
    pub(in crate::sync) key_epoch_id: String,
    pub(in crate::sync) key_epoch: u32,
    pub(in crate::sync) public_key: FolderPublicKey,
}

pub(in crate::sync) type VerifiedHeadMap = StringMap<(String, String, u32, FolderPublicKey)>;

pub(in crate::sync) fn resolve_verified_wrap_targets(
    doc_projection: &Value,
    doc_state: &Value,
    kek_targets: &Value,
) -> Result<Vec<VerifiedDocWrapTarget>, SyncError> {
    let linked_ids: StringSet = tearleads_core::canonical::StringSet::from_iter(
        doc_state
            .get("linkedContainerIds")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned),
    );
    let head_by_container = collect_verified_container_heads(doc_projection)?;
    let server_targets = kek_targets
        .get("targets")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::protocol("documentKekTargets missing targets"))?;
    let mut out = Vec::with_capacity(server_targets.len());
    let mut seen_ids: StringSet = StringSet::new();
    for st in server_targets {
        let cid = req_field(st, "containerId", "documentKekTargets.target")?;
        if !linked_ids.contains(cid) {
            return Err(SyncError::Crypto(format!(
                "documentKekTargets names unlinked container {cid}"
            )));
        }
        if !seen_ids.insert(cid.to_owned()) {
            return Err(SyncError::Crypto(format!(
                "duplicate container {cid} in documentKekTargets"
            )));
        }
        let (mh, ep_id, ep, pk) = head_by_container.get(cid).ok_or_else(|| {
            SyncError::Protocol(format!("missing verified container head for linked {cid}"))
        })?;
        if st.get("containerManifestHash").and_then(Value::as_str) != Some(mh.as_str())
            || st.get("containerKeyEpochId").and_then(Value::as_str) != Some(ep_id.as_str())
            || st.get("containerKeyEpoch").and_then(Value::as_u64) != Some(u64::from(*ep))
        {
            return Err(SyncError::Crypto(format!(
                "documentKekTargets entry for {cid} disagrees with verified container head"
            )));
        }
        out.push(VerifiedDocWrapTarget {
            id: cid.to_owned(),
            manifest_hash: mh.clone(),
            key_epoch_id: ep_id.clone(),
            key_epoch: *ep,
            public_key: pk.clone(),
        });
    }
    if seen_ids != linked_ids {
        return Err(SyncError::crypto(
            "documentKekTargets container set disagrees with linkedContainerIds",
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut out, |a, b| {
        compare_canonical_strings(&a.id, &b.id)
    });
    Ok(out)
}

/// The document's linked folders, each at its verified head, as key targets.
pub(in crate::sync) fn verified_targets(doc_projection: &Value) -> Result<Vec<Value>, SyncError> {
    let heads = collect_verified_container_heads(doc_projection)?;
    let linked = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("documentManifest missing linkedContainerIds"))?;
    let mut targets = Vec::with_capacity(linked.len());
    for folder in linked {
        let folder = folder
            .as_str()
            .ok_or_else(|| SyncError::protocol("linkedContainerIds entry must be a string"))?;
        let (manifest_hash, key_epoch_id, key_epoch, _) = heads.get(folder).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing verified container head for linked {folder}"
            ))
        })?;
        targets.push(crate::json_obj! {
            "containerId": folder,
            "containerManifestHash": manifest_hash,
            "containerKeyEpochId": key_epoch_id,
            "containerKeyEpoch": key_epoch,
        });
    }
    Ok(targets)
}

/// Whether the targets of `bundle` are the document's linked folders, each at
/// its verified head.
pub(in crate::sync) fn is_wrapped_to_verified_heads(
    bundle: &Value,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    let folders = verified_targets(doc_projection)?;
    let targets = bundle
        .get("targets")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing targets"))?;
    let same = |folder: &Value, target: &Value| {
        [
            "containerId",
            "containerManifestHash",
            "containerKeyEpochId",
            "containerKeyEpoch",
        ]
        .iter()
        .all(|field| target.get(field) == folder.get(field))
    };
    Ok(targets.len() == folders.len()
        && folders
            .iter()
            .all(|folder| targets.iter().any(|target| same(folder, target))))
}

pub(in crate::sync) fn collect_verified_container_heads(
    doc_projection: &Value,
) -> Result<VerifiedHeadMap, SyncError> {
    let mut head_by_container: VerifiedHeadMap = StringMap::new();
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            let (Some(path_arr), Some(keks_arr)) = (
                p.get("path").and_then(Value::as_array),
                p.get("containerKeks").and_then(Value::as_array),
            ) else {
                continue;
            };
            let (Some(leaf_m), Some(leaf_k)) = (path_arr.last(), keks_arr.last()) else {
                continue;
            };
            let st = leaf_m.get("state");
            if let (Some(cid), Some(mh), Some(ep_id), Some(ep_u64)) = (
                st.and_then(|s| s.get("containerId"))
                    .and_then(Value::as_str),
                leaf_m.get("manifestHash").and_then(Value::as_str),
                leaf_k.get("containerKeyEpochId").and_then(Value::as_str),
                leaf_k.get("containerKeyEpoch").and_then(Value::as_u64),
            ) && let Ok(ep) = u32::try_from(ep_u64)
            {
                let public_key = FolderPublicKey::of_path(path_arr, keks_arr)?;
                let entry = (mh.to_owned(), ep_id.to_owned(), ep, public_key);
                if let Some(prev) = head_by_container.get(cid) {
                    if *prev != entry {
                        return Err(SyncError::Crypto(format!(
                            "conflicting authorizingContainerPaths heads for {cid}"
                        )));
                    }
                } else {
                    let _ = head_by_container.insert(cid.to_owned(), entry);
                }
            }
        }
    }
    if let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    {
        for p in public_paths {
            let cid = req_field(p, "containerId", "linkedContainerPublicPaths entry")?;
            let ep_u64 = p
                .get("containerKeyEpoch")
                .and_then(Value::as_u64)
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    SyncError::protocol(
                        "linkedContainerPublicPaths missing positive containerKeyEpoch",
                    )
                })?;
            let ep = u32::try_from(ep_u64)
                .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
            let path = p
                .get("path")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            let leaf_m = path.last().ok_or_else(|| {
                SyncError::protocol("linkedContainerPublicPaths missing path leaf")
            })?;
            let st = leaf_m
                .get("state")
                .ok_or_else(|| SyncError::protocol("public path leaf missing state"))?;
            let mh = req_field(leaf_m, "manifestHash", "public path leaf")?;
            let ep_id = req_field(st, "containerKeyEpochId", "public path leaf")?;
            let public_key = FolderPublicKey::of_public_path(path, doc_projection)?;
            if head_by_container.contains_key(cid) {
                return Err(SyncError::Crypto(format!(
                    "linkedContainerPublicPaths duplicates container {cid}"
                )));
            }
            let _ = head_by_container.insert(
                cid.to_owned(),
                (mh.to_owned(), ep_id.to_owned(), ep, public_key),
            );
        }
    }
    Ok(head_by_container)
}

pub(in crate::sync) fn collect_document_container_keks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    doc_projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>, SyncError> {
    let mut collected = known_keks.clone();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    for auth_path in paths {
        match unwrap_container_kek_path_for_mutation(crypto, auth_path, caller_keys, &collected) {
            Ok(unwrapped) => {
                for (k, v) in unwrapped {
                    let _ = collected.insert(k, v);
                }
            }
            Err(SyncError::ContainerKekTargetUnreachable { .. }) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(collected)
}

pub(in crate::sync) fn recover_prior_document_deks<S, H, K, C>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    (document_id, stale_epoch, stale_commitment): (&str, u32, &str),
    stale_bundle: &Value,
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<DocumentDekKeyringEntryInput>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let direct_prior = unwrap_document_dek_from_targets(
        document_id,
        stale_epoch,
        stale_commitment,
        stale_bundle.get("targets").and_then(Value::as_array),
        collected_keks,
    )?;
    if let Some(prior_dek) = direct_prior.as_ref()
        && let Some(inline) = try_recover_inline_dek_history(
            crypto,
            document_id,
            stale_epoch,
            stale_commitment,
            stale_bundle,
            prior_dek,
        )?
    {
        return Ok(inline);
    }

    let log_epochs = fetch_document_dek_log(storage, client, document_id, None, Some(stale_epoch))?;
    recover_prior_document_deks_from_log(
        crypto,
        StaleDekLogSpec {
            document_id: DocumentId::new(document_id),
            stale_epoch,
            stale_commitment,
        },
        stale_bundle,
        direct_prior,
        &log_epochs,
        collected_keks,
    )
}

pub(in crate::sync) fn recover_prior_document_deks_from_log<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    spec: StaleDekLogSpec<'_>,
    stale_bundle: &Value,
    direct_prior: Option<Zeroizing<[u8; 32]>>,
    log_epochs: &[Value],
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<DocumentDekKeyringEntryInput>, SyncError> {
    let parsed_epochs = parse_document_dek_log_epochs(log_epochs)?;
    let (doc_id, stale_epoch, stale_commitment) =
        (spec.document_id, spec.stale_epoch, spec.stale_commitment);
    let document_id = doc_id.as_str();
    let current_dek = if let Some(dek) = direct_prior {
        dek
    } else {
        let targets = parsed_epochs
            .iter()
            .find(|e| e.content_key_epoch == stale_epoch)
            .ok_or_else(|| SyncError::crypto("DEK log missing stale epoch"))?
            .targets
            .as_deref()
            .unwrap_or(&[]);
        unwrap_document_dek_from_parsed_targets(
            doc_id,
            stale_epoch,
            stale_commitment,
            targets,
            collected_keks,
        )?
        .ok_or_else(|| SyncError::crypto("unable to recover current document DEK from log"))?
    };
    let (no_backstops, keyring) = (
        StringMap::new(),
        parse_optional_document_dek_keyring(stale_bundle.get("sealedKeyring")),
    );
    let recovered = recover_document_dek_epochs(
        crypto,
        &DocumentDekRecoveryInput {
            document_id: doc_id,
            current_epoch: stale_epoch,
            current_dek: &current_dek,
            current_commitment: stale_commitment,
            current_keyring: keyring.as_ref(),
            log_epochs: &parsed_epochs,
            container_keks_by_epoch_id: &no_backstops,
        },
    )?;
    let mut entries = Vec::with_capacity(usize::try_from(stale_epoch).unwrap_or(0));
    for ep in 1..=stale_epoch {
        let km = recovered.by_epoch.get(&ep).cloned().ok_or_else(|| {
            SyncError::Crypto(format!(
                "incomplete document DEK history: missing epoch {ep}"
            ))
        })?;
        let comm = derive_document_content_key_commitment(document_id, ep, &km)?;
        entries.push(DocumentDekKeyringEntryInput {
            content_key_epoch: ep,
            content_key_commitment: comm,
            key_material: km,
        });
    }
    Ok(entries)
}

pub(in crate::sync) fn try_recover_inline_dek_history<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    stale_epoch: u32,
    stale_commitment: &str,
    stale_bundle: &Value,
    prior_dek: &Zeroizing<[u8; 32]>,
) -> Result<Option<Vec<DocumentDekKeyringEntryInput>>, SyncError> {
    if stale_epoch == 1 {
        return Ok(Some(vec![DocumentDekKeyringEntryInput {
            content_key_epoch: 1,
            content_key_commitment: stale_commitment.to_owned(),
            key_material: prior_dek.clone(),
        }]));
    }
    let Some(kr) = stale_bundle.get("sealedKeyring").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let iv = kr
        .get("iv")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::crypto("signed contentKeyBundle sealedKeyring missing iv"))?;
    let sealed = kr
        .get("sealed")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::crypto("signed contentKeyBundle sealedKeyring missing sealed"))?;
    let Ok(opened) = open_document_dek_keyring(
        crypto,
        document_id,
        stale_epoch,
        stale_commitment,
        iv,
        sealed,
        prior_dek,
    ) else {
        // Poisoned or unreadable `sealedKeyring`: fall back to `/dek-log`
        // WrapBackstop recovery so an honest writer can self-heal the keyring.
        return Ok(None);
    };
    let Some(br) = stale_bundle
        .get("predecessorBridge")
        .filter(|v| !v.is_null())
    else {
        return Ok(None);
    };
    let (Some(pc), Some(biv), Some(bwk)) = (
        br.get("predecessorCommitment")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        br.get("iv")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
        br.get("wrappedKey")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    ) else {
        return Ok(None);
    };
    let Ok(br_dek) = open_document_dek_predecessor_bridge(
        crypto,
        &DocumentDekPredecessorBridgeInput {
            document_id,
            predecessor_epoch: stale_epoch - 1,
            predecessor_commitment: pc,
            successor_epoch: stale_epoch,
            successor_commitment: stale_commitment,
            iv_b64: biv,
            wrapped_key_b64: bwk,
        },
        prior_dek,
    ) else {
        return Ok(None);
    };
    if opened
        .last()
        .is_none_or(|last| *last.key_material != *br_dek)
    {
        return Ok(None);
    }
    let mut entries: Vec<DocumentDekKeyringEntryInput> = opened
        .into_iter()
        .map(|e| DocumentDekKeyringEntryInput {
            content_key_epoch: e.content_key_epoch,
            content_key_commitment: e.content_key_commitment,
            key_material: e.key_material,
        })
        .collect();
    entries.push(DocumentDekKeyringEntryInput {
        content_key_epoch: stale_epoch,
        content_key_commitment: stale_commitment.to_owned(),
        key_material: prior_dek.clone(),
    });
    Ok(Some(entries))
}

pub(in crate::sync) fn verified_link_set_manifest_hash<'a>(
    doc_projection: &'a Value,
    kek_targets: &'a Value,
) -> Result<&'a str, SyncError> {
    let verified_doc_mh = req_field(
        doc_projection
            .get("documentManifest")
            .ok_or_else(|| SyncError::protocol("doc projection missing documentManifest"))?,
        "manifestHash",
        "documentManifest",
    )?;
    let cited_mh = req_field(kek_targets, "linkSetManifestHash", "documentKekTargets")?;
    if cited_mh != verified_doc_mh {
        return Err(SyncError::Crypto(
            "documentKekTargets linkSetManifestHash disagrees with verified documentManifest"
                .to_owned(),
        ));
    }
    Ok(cited_mh)
}

pub(in crate::sync) use crate::sync::proj::projections_bundle_parse::req_non_empty_str as req_field;
