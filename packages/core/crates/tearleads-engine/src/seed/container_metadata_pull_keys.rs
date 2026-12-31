//! Container KEK unwrapping, document DEK recovery, frontier hash extraction,
//! and local Loro history reconstruction helpers for remote document pulls.

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use zeroize::Zeroizing;

use crate::crdt::{create_document, decode_base64, import_snapshot, import_updates};
use crate::sync::SyncError;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::http::SyncHttpClient;
use crate::sync::ids::DocumentId;
use crate::sync::mutations::{ContainerMutationContext, unwrap_container_kek_path_for_mutation};
use crate::sync::projections::{
    DocumentDekRecoveryInput, RecoveredDocumentDeks, fetch_document_dek_log,
    parse_document_dek_log_epochs, parse_optional_document_dek_keyring,
    recover_document_dek_epochs,
};

use super::SeedError;

pub(super) struct UnwrappedDocDek<'a> {
    pub(super) epoch: u32,
    pub(super) commitment: &'a str,
    pub(super) current_dek: Zeroizing<[u8; 32]>,
    pub(super) sealed_keyring: Option<&'a Value>,
}

pub(super) fn recover_unwrapped_doc_deks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    unwrapped: &UnwrappedDocDek<'_>,
    log_epochs: &[Value],
    unwrapped_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<RecoveredDocumentDeks, SeedError> {
    let parsed_epochs = parse_document_dek_log_epochs(log_epochs)?;
    let keyring = parse_optional_document_dek_keyring(unwrapped.sealed_keyring);
    Ok(recover_document_dek_epochs(
        crypto,
        &DocumentDekRecoveryInput {
            document_id: DocumentId::new(document_id),
            current_epoch: unwrapped.epoch,
            current_dek: &unwrapped.current_dek,
            current_commitment: unwrapped.commitment,
            current_keyring: keyring.as_ref(),
            log_epochs: &parsed_epochs,
            container_keks_by_epoch_id: unwrapped_keks,
        },
    )?)
}

pub(super) fn fetch_and_recover_dek_log<S, H, K, C>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    document_id: &str,
    unwrapped: &UnwrappedDocDek<'_>,
    unwrapped_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(Vec<Value>, RecoveredDocumentDeks), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let log_epochs = fetch_document_dek_log(
        storage,
        sync_client,
        document_id,
        None,
        Some(unwrapped.epoch),
    )?;
    let recovered =
        recover_unwrapped_doc_deks(crypto, document_id, unwrapped, &log_epochs, unwrapped_keks)?;
    Ok((log_epochs, recovered))
}

pub(super) fn unwrap_pull_keks<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    extra_container_projection: Option<&Value>,
    doc_projection: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>, SeedError> {
    let mut unwrapped_keks = known_keks.clone();
    if let Some(ctr_proj) = extra_container_projection {
        let keks = unwrap_container_kek_path_for_mutation(
            crypto,
            crate::sync::mutations::ContainerProjectionWire::from_wire(ctr_proj),
            mutation_ctx.caller_keys,
            &unwrapped_keks,
        )?;
        for (ep, kek) in keks {
            if !unwrapped_keks.contains_key(&ep) {
                let _ = unwrapped_keks.insert(ep, kek);
            }
        }
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for auth in paths {
            if let Ok(keks) = unwrap_container_kek_path_for_mutation(
                crypto,
                crate::sync::mutations::ContainerProjectionWire::from_wire(auth),
                mutation_ctx.caller_keys,
                &unwrapped_keks,
            ) {
                for (ep, kek) in keks {
                    if !unwrapped_keks.contains_key(&ep) {
                        let _ = unwrapped_keks.insert(ep, kek);
                    }
                }
            }
        }
    }
    for (ep, kek) in &unwrapped_keks {
        if !known_keks.contains_key(ep) {
            let _ = known_keks.insert(ep.clone(), kek.clone());
        }
    }
    Ok(unwrapped_keks)
}

/// Reconstructs a `LoroDoc` from the persisted history checkpoint + tail updates
/// for `(app_kind, local_id)`.
pub(super) fn reconstruct_loro_from_history<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    peer_label: &[u8],
) -> Result<LoroDoc, SeedError> {
    let doc = create_document(peer_label)?;
    if let Some(cp) = get_history_checkpoint(storage, app_kind, local_id)? {
        let bytes = decode_base64(&cp.snapshot)?;
        import_snapshot(&doc, &bytes)?;
    }
    let updates = list_history_tail_updates(storage, app_kind, local_id)?;
    let decoded: Vec<Vec<u8>> = updates
        .iter()
        .map(|row| decode_base64(&row.update_data))
        .collect::<Result<Vec<_>, _>>()?;
    if !decoded.is_empty() {
        import_updates(&doc, &decoded)?;
    }
    Ok(doc)
}

pub(super) fn unwrap_doc_projection_dek<'a>(
    document_id: &str,
    doc_projection: &'a Value,
    unwrapped_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<UnwrappedDocDek<'a>, SeedError> {
    let bundle = doc_projection.get("contentKeyBundle").ok_or_else(|| {
        SeedError::Sync(SyncError::protocol(
            "doc projection missing contentKeyBundle",
        ))
    })?;
    let epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SeedError::Sync(SyncError::protocol("doc bundle missing contentKeyEpoch"))
            })?,
    )
    .map_err(|_| SeedError::Sync(SyncError::protocol("contentKeyEpoch exceeds u32")))?;
    let commitment = bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "doc bundle missing contentKeyCommitment",
            ))
        })?;
    let current_dek = unwrap_document_dek_from_targets(
        document_id,
        epoch,
        commitment,
        bundle.get("targets").and_then(Value::as_array),
        unwrapped_keks,
    )?
    .ok_or_else(|| SeedError::Sync(SyncError::crypto("unable to unwrap document DEK")))?;
    Ok(UnwrappedDocDek {
        epoch,
        commitment,
        current_dek,
        sealed_keyring: bundle.get("sealedKeyring"),
    })
}

pub(super) fn extract_frontier_hashes(
    doc_projection: &Value,
) -> Result<(String, String), SeedError> {
    let link_set_hash = doc_projection
        .pointer("/documentManifest/manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SeedError::Sync(SyncError::protocol("doc manifest missing manifestHash")))?
        .to_owned();
    let target_hash = doc_projection
        .pointer("/contentKeyBundle/targetHash")
        .or_else(|| doc_projection.pointer("/documentKekTargets/documentKeyTargetHash"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::protocol(
                "documentKekTargets missing documentKeyTargetHash",
            ))
        })?
        .to_owned();
    Ok((link_set_hash, target_hash))
}
