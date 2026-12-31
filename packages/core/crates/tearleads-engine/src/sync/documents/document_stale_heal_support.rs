//! Support helpers for stale document content-key bundle healing: verified
//! container KEK collection, bundle target matching, and prior DEK history
//! recovery (`dek-log` fallback and inline keyring recovery).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::sync::SyncError;
pub(in crate::sync) use crate::sync::documents::document_stale_heal_parse::{
    BundleTargetKey, ParsedInlineDekHistory, ParsedStaleContentKeyBundle, VerifiedDocWrapTarget,
    VerifiedHeadMap, VerifiedTargetEntry, collect_verified_container_heads, req_field,
    resolve_verified_wrap_targets, verified_link_set_manifest_hash,
};
use crate::sync::documents::document_stale_heal_seal::StaleDekLogSpec;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
    unwrap_document_dek_from_parsed_targets,
};
use crate::sync::keys::crypto_dek_seal::DocumentDekKeyringEntryInput;
use crate::sync::mutations::wraps::{CallerUnwrapKeys, unwrap_container_kek_path_for_mutation};
use crate::sync::proj::projections_logs_parse::{
    DocumentDekLogEpochWire, SealedDocumentDekKeyringWire,
};
use crate::sync::projections::{
    DocumentDekRecoveryInput, fetch_document_dek_log, parse_document_dek_log_epochs,
    recover_document_dek_epochs,
};
use crate::sync::transport::http::SyncHttpClient;

/// Whether `bundle_targets` covers the exact set of `verified_targets` (each at
/// its verified manifest hash, key epoch ID, and key epoch).
pub(in crate::sync) fn targets_match_verified_heads(
    verified_targets: &[VerifiedTargetEntry<'_>],
    bundle_targets: &[BundleTargetKey<'_>],
) -> bool {
    let same = |folder: &VerifiedTargetEntry<'_>, target: &BundleTargetKey<'_>| {
        target.id == Some(folder.id)
            && target.manifest_hash == Some(folder.manifest_hash.as_str())
            && target.key_epoch_id == Some(folder.key_epoch_id.as_str())
            && target.key_epoch == Some(u64::from(folder.key_epoch))
    };
    bundle_targets.len() == verified_targets.len()
        && verified_targets
            .iter()
            .all(|folder| bundle_targets.iter().any(|target| same(folder, target)))
}

pub(in crate::sync) fn collect_document_container_keks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    doc_projection: &Value,
    caller_keys: &CallerUnwrapKeys,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<StringMap<Zeroizing<[u8; 32]>>, SyncError> {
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
    stale_bundle: &ParsedStaleContentKeyBundle<'_>,
    collected_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<DocumentDekKeyringEntryInput>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let doc_id = DocumentId::new(document_id);
    let direct_prior = unwrap_document_dek_from_parsed_targets(
        doc_id,
        stale_epoch,
        stale_commitment,
        &stale_bundle.targets,
        collected_keks,
    )?;
    if let Some(prior_dek) = direct_prior.as_ref()
        && let Some(inline) = try_recover_inline_dek_history(
            crypto,
            document_id,
            stale_epoch,
            stale_commitment,
            stale_bundle.inline_history,
            prior_dek,
        )?
    {
        return Ok(inline);
    }

    let log_epochs = fetch_document_dek_log(storage, client, document_id, None, Some(stale_epoch))?;
    let parsed_epochs = parse_document_dek_log_epochs(&log_epochs)?;
    recover_prior_document_deks_from_log(
        crypto,
        StaleDekLogSpec::new(doc_id, stale_epoch, stale_commitment),
        stale_bundle.sealed_keyring_wire.as_ref(),
        direct_prior,
        &parsed_epochs,
        collected_keks,
    )
}

pub(in crate::sync) fn recover_prior_document_deks_from_log<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    spec: StaleDekLogSpec<'_>,
    sealed_keyring: Option<&SealedDocumentDekKeyringWire>,
    direct_prior: Option<Zeroizing<[u8; 32]>>,
    parsed_epochs: &[DocumentDekLogEpochWire],
    collected_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<DocumentDekKeyringEntryInput>, SyncError> {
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
    let no_backstops = StringMap::new();
    let recovered = recover_document_dek_epochs(
        crypto,
        &DocumentDekRecoveryInput {
            document_id: doc_id,
            current_epoch: stale_epoch,
            current_dek: &current_dek,
            current_commitment: stale_commitment,
            current_keyring: sealed_keyring,
            log_epochs: parsed_epochs,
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
    inline: ParsedInlineDekHistory<'_>,
    prior_dek: &Zeroizing<[u8; 32]>,
) -> Result<Option<Vec<DocumentDekKeyringEntryInput>>, SyncError> {
    if stale_epoch == 1 {
        return Ok(Some(vec![DocumentDekKeyringEntryInput {
            content_key_epoch: 1,
            content_key_commitment: stale_commitment.to_owned(),
            key_material: prior_dek.clone(),
        }]));
    }
    if !inline.has_sealed_keyring {
        return Ok(None);
    }
    let iv = inline
        .keyring_iv
        .ok_or_else(|| SyncError::crypto("signed contentKeyBundle sealedKeyring missing iv"))?;
    let sealed = inline
        .keyring_sealed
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
    let Some(br) = inline.predecessor_bridge else {
        return Ok(None);
    };
    let Ok(br_dek) = open_document_dek_predecessor_bridge(
        crypto,
        &DocumentDekPredecessorBridgeInput {
            document_id,
            predecessor_epoch: stale_epoch - 1,
            predecessor_commitment: br.predecessor_commitment,
            successor_epoch: stale_epoch,
            successor_commitment: stale_commitment,
            iv_b64: br.iv,
            wrapped_key_b64: br.wrapped_key,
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
