//! Support helpers for stale document content-key bundle healing: verified wrap
//! target resolution, container KEK + keyring history collection, prior DEK
//! history recovery (`dek-log` fallback), and authorizing path ref builders.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort};
use tearleads_core::canonical::compare_canonical_strings;
use zeroize::Zeroizing;

use super::SyncError;
use super::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
    unwrap_document_dek_from_targets,
};
use super::crypto_dek_seal::DocumentDekKeyringEntryInput;
use super::crypto_kek::{
    ContainerKekKeyringWire, compute_container_kek_material_id, open_container_kek_keyring,
};
use super::http::SyncHttpClient;
use super::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use super::projections::{
    fetch_document_dek_log, query_document_writer_projections, recover_document_dek_epochs,
};
use super::projections_wire::{DecodedDocumentProjectionItem, HeldProjectionCitations};

pub(super) struct VerifiedDocWrapTarget {
    pub(super) id: String,
    pub(super) manifest_hash: String,
    pub(super) key_epoch_id: String,
    pub(super) key_epoch: u32,
    pub(super) key_public_key: String,
}

pub(super) fn resolve_verified_wrap_targets(
    doc_projection: &Value,
    doc_state: &Value,
    kek_targets: &Value,
) -> Result<Vec<VerifiedDocWrapTarget>, SyncError> {
    let linked_ids: BTreeSet<&str> = doc_state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("documentManifest missing linkedContainerIds".to_owned())
        })?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let mut head_by_container: BTreeMap<String, (String, String, u32, String)> = BTreeMap::new();
    for field in ["authorizingContainerPaths", "linkedContainerPublicPaths"] {
        if let Some(paths) = doc_projection.get(field).and_then(Value::as_array) {
            for p in paths {
                if let (Some(path_arr), Some(keks_arr)) = (
                    p.get("path").and_then(Value::as_array),
                    p.get("containerKeks").and_then(Value::as_array),
                ) && let (Some(leaf_m), Some(leaf_k)) = (path_arr.last(), keks_arr.last())
                {
                    let st = leaf_m.get("state");
                    if let (Some(cid), Some(mh), Some(ep_id), Some(ep_u64), Some(pk)) = (
                        st.and_then(|s| s.get("containerId"))
                            .and_then(Value::as_str),
                        leaf_m.get("manifestHash").and_then(Value::as_str),
                        leaf_k.get("containerKeyEpochId").and_then(Value::as_str),
                        leaf_k.get("containerKeyEpoch").and_then(Value::as_u64),
                        st.and_then(|s| s.get("containerKeyPublicKey"))
                            .and_then(Value::as_str),
                    ) && let Ok(ep) = u32::try_from(ep_u64)
                    {
                        let _ = head_by_container.insert(
                            cid.to_owned(),
                            (mh.to_owned(), ep_id.to_owned(), ep, pk.to_owned()),
                        );
                    }
                }
            }
        }
    }
    let server_targets = kek_targets
        .get("targets")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::Protocol("documentKekTargets missing targets".to_owned()))?;
    let mut out = Vec::with_capacity(server_targets.len());
    for st in server_targets {
        let cid = req_field(st, "containerId", "documentKekTargets.target")?;
        if !linked_ids.contains(cid) {
            return Err(SyncError::Crypto(format!(
                "documentKekTargets names unlinked container {cid}"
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
            key_public_key: pk.clone(),
        });
    }
    if out.len() != linked_ids.len() {
        return Err(SyncError::Crypto(
            "documentKekTargets count disagrees with linkedContainerIds".to_owned(),
        ));
    }
    out.sort_by(|a, b| compare_canonical_strings(&a.id, &b.id));
    Ok(out)
}

pub(super) fn collect_document_container_keks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    doc_projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<BTreeMap<String, Zeroizing<[u8; 32]>>, SyncError> {
    let mut collected = known_keks.clone();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("doc projection missing authorizingContainerPaths".to_owned())
        })?;
    for auth_path in paths {
        if let Ok(unwrapped) =
            unwrap_container_kek_path_for_mutation(auth_path, caller_keys, &collected)
        {
            for (k, v) in unwrapped {
                let _ = collected.insert(k, v);
            }
        }
        if let Some(keks) = auth_path.get("containerKeks").and_then(Value::as_array) {
            for level in keks {
                if let (Some(cid), Some(ep_id), Some(ep_u64), Some(kr)) = (
                    level.get("containerId").and_then(Value::as_str),
                    level.get("containerKeyEpochId").and_then(Value::as_str),
                    level.get("containerKeyEpoch").and_then(Value::as_u64),
                    level.get("keyring").filter(|v| !v.is_null()),
                ) && let Ok(ep) = u32::try_from(ep_u64)
                    && ep >= 2
                    && let Some(cur_kek) = collected.get(ep_id).cloned()
                    && let Some(wire) = parse_kek_keyring_wire_opt(kr)
                    && let Ok(hist) = open_container_kek_keyring(crypto, &wire, ep, &cur_kek)
                {
                    for entry in hist {
                        if compute_container_kek_material_id(
                            cid,
                            entry.key_epoch,
                            &entry.key_material,
                        )? == entry.container_key_epoch_id
                        {
                            let _ =
                                collected.insert(entry.container_key_epoch_id, entry.key_material);
                        }
                    }
                }
            }
        }
    }
    Ok(collected)
}

pub(super) fn recover_prior_document_deks<H, K, C>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    stale_epoch: u32,
    stale_commitment: &str,
    stale_bundle: &Value,
    collected_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<Vec<DocumentDekKeyringEntryInput>, SyncError>
where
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

    let log_epochs = fetch_document_dek_log(client, document_id, None, Some(stale_epoch))?;
    let current_dek = if let Some(dek) = direct_prior {
        dek
    } else {
        let log_entry = log_epochs
            .iter()
            .find(|e| {
                e.get("contentKeyEpoch").and_then(Value::as_u64) == Some(u64::from(stale_epoch))
            })
            .ok_or_else(|| SyncError::Crypto("DEK log missing stale epoch".to_owned()))?;
        unwrap_document_dek_from_targets(
            document_id,
            stale_epoch,
            stale_commitment,
            log_entry.get("targets").and_then(Value::as_array),
            collected_keks,
        )?
        .ok_or_else(|| {
            SyncError::Crypto("unable to recover current document DEK from log".to_owned())
        })?
    };
    let recovered = recover_document_dek_epochs(
        crypto,
        document_id,
        stale_epoch,
        &current_dek,
        stale_commitment,
        stale_bundle.get("sealedKeyring"),
        &log_epochs,
        collected_keks,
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

fn try_recover_inline_dek_history<C: BulkCryptoPort + ?Sized>(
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
    let (Some(iv), Some(sealed)) = (
        kr.get("iv").and_then(Value::as_str),
        kr.get("sealed").and_then(Value::as_str),
    ) else {
        return Ok(None);
    };
    let Ok(opened) = open_document_dek_keyring(
        crypto,
        document_id,
        stale_epoch,
        stale_commitment,
        iv,
        sealed,
        prior_dek,
    ) else {
        return Ok(None);
    };
    if let Some(br) = stale_bundle
        .get("predecessorBridge")
        .filter(|v| !v.is_null())
        && let (Some(pc), Some(biv), Some(bwk)) = (
            br.get("predecessorCommitment").and_then(Value::as_str),
            br.get("iv").and_then(Value::as_str),
            br.get("wrappedKey").and_then(Value::as_str),
        )
    {
        let br_dek = open_document_dek_predecessor_bridge(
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
        )?;
        if opened
            .last()
            .is_none_or(|last| *last.key_material != *br_dek)
        {
            return Err(SyncError::Crypto(
                "document DEK keyring disagrees with predecessorBridge".to_owned(),
            ));
        }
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

pub(super) fn fetch_single_document_projection<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
) -> Result<Value, SyncError> {
    let ids = vec![document_id.to_owned()];
    let batch = query_document_writer_projections(client, &ids, held)?;
    for item in batch.results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id: did,
                projection,
            } if did == document_id => return Ok(projection),
            DecodedDocumentProjectionItem::Failure {
                document_id: did,
                failure,
            } if did == document_id => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "document projection query omitted {document_id}"
    )))
}

pub(super) fn build_authorizing_path_refs(doc_projection: &Value) -> Result<Value, SyncError> {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("doc projection missing authorizingContainerPaths".to_owned())
        })?;
    let mut all_refs = Vec::with_capacity(paths.len());
    for auth in paths {
        let arr = auth
            .get("path")
            .and_then(Value::as_array)
            .ok_or_else(|| SyncError::Protocol("authorizing path missing path".to_owned()))?;
        let mut refs = Vec::with_capacity(arr.len());
        for b in arr {
            let cid = b
                .get("state")
                .and_then(|s| s.get("containerId"))
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    SyncError::Protocol("auth path bundle missing containerId".to_owned())
                })?;
            let mh = req_field(b, "manifestHash", "auth path bundle")?;
            refs.push(json!({ "containerId": cid, "manifestHash": mh }));
        }
        all_refs.push(Value::Array(refs));
    }
    Ok(Value::Array(all_refs))
}

pub(super) fn collect_authorizing_manifest_hashes(
    doc_projection: &Value,
) -> Result<Vec<String>, SyncError> {
    let mut set = BTreeSet::new();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::Protocol("doc projection missing authorizingContainerPaths".to_owned())
        })?;
    for auth in paths {
        if let Some(arr) = auth.get("path").and_then(Value::as_array) {
            for b in arr {
                let mh = req_field(b, "manifestHash", "auth path bundle")?;
                let _ = set.insert(mh.to_owned());
            }
        }
    }
    Ok(set.into_iter().collect())
}

fn parse_kek_keyring_wire_opt(val: &Value) -> Option<ContainerKekKeyringWire> {
    Some(ContainerKekKeyringWire {
        version: u32::try_from(val.get("version")?.as_u64()?).ok()?,
        sealing_suite: val.get("sealingSuite")?.as_str()?.to_owned(),
        container_id: val.get("containerId")?.as_str()?.to_owned(),
        container_key_epoch_id: val.get("containerKeyEpochId")?.as_str()?.to_owned(),
        iv: val.get("iv")?.as_str()?.to_owned(),
        sealed: val.get("sealed")?.as_str()?.to_owned(),
    })
}

pub(super) fn req_field<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))
}
