//! Verified remote pull and Loro display-name/icon extraction for container
//! metadata documents during `409` and unnamed-container recovery.

use std::collections::BTreeMap;

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, get_history_checkpoint, list_history_tail_updates,
};
use zeroize::Zeroizing;

use crate::crdt::{
    create_document, decode_base64, derive_peer_id, import_snapshot, import_updates,
};
use crate::sync::SyncError;
use crate::sync::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
};
use crate::sync::document_sync_wire::{DocumentPullFrontier, DocumentWriteAuthorizationEvidence};
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, unwrap_container_kek_path_for_mutation};
use crate::sync::projections::fetch_document_dek_log;
use crate::sync::projections_logs::recover_document_dek_epochs;

use super::SeedError;
use super::container_metadata::CONTAINER_METADATA_APP_KIND;

const MAX_METADATA_PULL_PAGES: usize = 64;

#[allow(clippy::too_many_arguments)]
pub(super) fn pull_remote_container_metadata<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    container_id: &str,
    metadata_doc_id: &str,
    writer_projection: &Value,
    doc_projection: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<(Option<String>, Option<String>), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let unwrapped_keks = unwrap_container_kek_path_for_mutation(
        crypto,
        writer_projection,
        mutation_ctx.caller_keys,
        known_keks,
    )?;
    for (ep, kek) in &unwrapped_keks {
        known_keks.entry(ep.clone()).or_insert_with(|| kek.clone());
    }
    let unwrapped = unwrap_metadata_doc_dek(metadata_doc_id, doc_projection, &unwrapped_keks)?;
    let mut deks = recover_document_dek_epochs(
        crypto,
        metadata_doc_id,
        unwrapped.epoch,
        &unwrapped.current_dek,
        unwrapped.commitment,
        unwrapped.sealed_keyring,
        &[],
        &unwrapped_keks,
    )?;
    let auth = build_metadata_auth_map(metadata_doc_id, doc_projection)?;
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|err| SeedError::Sync(err.into()))?;
    let own_peer_id = derive_peer_id(&peer_seed);
    let mut pull_cursor: Option<String> = None;
    let mut fetched_dek_log = false;

    for page_idx in 0..MAX_METADATA_PULL_PAGES {
        let frontier = DocumentPullFrontier {
            document_id: metadata_doc_id.to_owned(),
            content_key_epoch: unwrapped.epoch,
            expected_link_set_manifest_hash: auth.link_set_hash.clone(),
            expected_target_hash: auth.target_hash.clone(),
            local_version_vector: None,
            max_page_updates: None,
            min_lsn: None,
            processed_through_update_id: None,
            pull_cursor: pull_cursor.clone(),
        };
        let response = pull_document_page(sync_client, &frontier)?;
        let missing_epoch = response
            .updates
            .iter()
            .any(|u| !deks.by_epoch.contains_key(&u.access_epoch));
        if missing_epoch && !fetched_dek_log {
            fetched_dek_log = true;
            let log_epochs =
                fetch_document_dek_log(sync_client, metadata_doc_id, None, Some(unwrapped.epoch))?;
            deks = recover_document_dek_epochs(
                crypto,
                metadata_doc_id,
                unwrapped.epoch,
                &unwrapped.current_dek,
                unwrapped.commitment,
                unwrapped.sealed_keyring,
                &log_epochs,
                &unwrapped_keks,
            )?;
        }
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind: CONTAINER_METADATA_APP_KIND,
                local_id: container_id,
                organization_id: &mutation_ctx.author.organization_id,
                own_peer_id,
                deks: &deks,
                writer_public_keys: mutation_ctx.signer_public_keys,
                document_authorizations: &auth.auth_map,
                is_first_page: page_idx == 0,
                sent_processed_cursor: None,
                rebuild_budget_bytes: None,
                projection_metadata: None,
                now_iso: mutation_ctx.now_iso,
            },
        )?;
        if !applied.has_more {
            return read_display_from_storage(storage, container_id);
        }
        pull_cursor = response.pull_page.next_cursor;
    }
    Err(SeedError::Sync(SyncError::Protocol(format!(
        "metadata pull exceeded {MAX_METADATA_PULL_PAGES} pages for {metadata_doc_id}"
    ))))
}

struct MetadataDocDek<'a> {
    epoch: u32,
    commitment: &'a str,
    current_dek: Zeroizing<[u8; 32]>,
    sealed_keyring: Option<&'a Value>,
}

fn unwrap_metadata_doc_dek<'a>(
    metadata_doc_id: &str,
    doc_projection: &'a Value,
    unwrapped_keks: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<MetadataDocDek<'a>, SeedError> {
    let bundle = doc_projection.get("contentKeyBundle").ok_or_else(|| {
        SeedError::Sync(SyncError::Protocol(
            "metadata doc projection missing contentKeyBundle".to_owned(),
        ))
    })?;
    let epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| {
                SeedError::Sync(SyncError::Protocol(
                    "metadata doc bundle missing contentKeyEpoch".to_owned(),
                ))
            })?,
    )
    .map_err(|_| {
        SeedError::Sync(SyncError::Protocol(
            "contentKeyEpoch exceeds u32".to_owned(),
        ))
    })?;
    let commitment = bundle
        .get("contentKeyCommitment")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "metadata doc bundle missing contentKeyCommitment".to_owned(),
            ))
        })?;
    let current_dek = unwrap_document_dek_from_targets(
        metadata_doc_id,
        epoch,
        commitment,
        bundle.get("targets").and_then(Value::as_array),
        unwrapped_keks,
    )?
    .ok_or_else(|| {
        SeedError::Sync(SyncError::Crypto(
            "unable to unwrap metadata document DEK".to_owned(),
        ))
    })?;
    Ok(MetadataDocDek {
        epoch,
        commitment,
        current_dek,
        sealed_keyring: bundle.get("sealedKeyring"),
    })
}

struct MetadataPullAuth {
    link_set_hash: String,
    target_hash: String,
    auth_map: BTreeMap<(String, String), DocumentWriteAuthorizationEvidence>,
}

fn build_metadata_auth_map(
    metadata_doc_id: &str,
    doc_projection: &Value,
) -> Result<MetadataPullAuth, SeedError> {
    let doc_manifest = doc_projection.get("documentManifest").ok_or_else(|| {
        SeedError::Sync(SyncError::Protocol(
            "metadata doc projection missing documentManifest".to_owned(),
        ))
    })?;
    let link_set_hash = doc_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "metadata doc manifest missing manifestHash".to_owned(),
            ))
        })?
        .to_owned();
    let mut kek_targets = doc_projection
        .get("documentKekTargets")
        .cloned()
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "metadata doc projection missing documentKekTargets".to_owned(),
            ))
        })?;
    if let Some(obj) = kek_targets.as_object_mut() {
        obj.entry("documentId".to_owned())
            .or_insert_with(|| Value::String(metadata_doc_id.to_owned()));
    }
    let target_hash = kek_targets
        .get("documentKeyTargetHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "metadata documentKekTargets missing documentKeyTargetHash".to_owned(),
            ))
        })?
        .to_owned();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "metadata doc projection missing authorizingContainerPaths".to_owned(),
            ))
        })?;
    let (containers, chains, auth_paths) = collect_auth_chains(paths)?;
    let evidence = DocumentWriteAuthorizationEvidence {
        document_manifest: json!({
            "manifestHash": link_set_hash,
            "state": doc_manifest.get("state").cloned().unwrap_or(Value::Null),
        }),
        document_kek_targets: kek_targets,
        containers,
        chains,
        authorizing_container_paths: auth_paths,
        principal_policies: None,
        historical: false,
    };
    let mut auth_map = BTreeMap::new();
    auth_map.insert((link_set_hash.clone(), target_hash.clone()), evidence);
    Ok(MetadataPullAuth {
        link_set_hash,
        target_hash,
        auth_map,
    })
}

type AuthChainsTuple = (Vec<Value>, Vec<Vec<usize>>, Vec<usize>);

fn collect_auth_chains(paths: &[Value]) -> Result<AuthChainsTuple, SeedError> {
    let mut containers = Vec::new();
    let mut idx_by_hash = BTreeMap::new();
    let mut chains = Vec::with_capacity(paths.len());
    let mut auth_paths = Vec::with_capacity(paths.len().saturating_mul(2));
    for auth in paths {
        let arr = auth.get("path").and_then(Value::as_array).ok_or_else(|| {
            SeedError::Sync(SyncError::Protocol(
                "authorizingContainerPaths entry missing path".to_owned(),
            ))
        })?;
        let mut chain = Vec::with_capacity(arr.len());
        for entry in arr {
            let hash = entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let pos = if let Some(&existing) = idx_by_hash.get(hash) {
                existing
            } else {
                let next = containers.len();
                containers.push(entry.clone());
                let _ = idx_by_hash.insert(hash.to_owned(), next);
                next
            };
            chain.push(pos);
        }
        let chain_idx = chains.len();
        let chain_len = chain.len();
        chains.push(chain);
        auth_paths.push(chain_idx);
        auth_paths.push(chain_len);
    }
    Ok((containers, chains, auth_paths))
}

fn read_display_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(Option<String>, Option<String>), SeedError> {
    let doc = create_document(b"container-metadata-read")?;
    if let Some(cp) = get_history_checkpoint(storage, CONTAINER_METADATA_APP_KIND, container_id)? {
        let bytes = decode_base64(&cp.snapshot)?;
        import_snapshot(&doc, &bytes)?;
    }
    let updates = list_history_tail_updates(storage, CONTAINER_METADATA_APP_KIND, container_id)?;
    let decoded: Vec<Vec<u8>> = updates
        .iter()
        .map(|row| decode_base64(&row.update_data))
        .collect::<Result<Vec<_>, _>>()?;
    if !decoded.is_empty() {
        import_updates(&doc, &decoded)?;
    }
    Ok(read_container_map_display(&doc))
}

pub(super) fn read_display_from_updates(
    updates: &[DocumentHistoryUpdate],
) -> Result<(Option<String>, Option<String>), SeedError> {
    let doc = create_document(b"container-metadata-queued")?;
    let decoded: Vec<Vec<u8>> = updates
        .iter()
        .map(|row| decode_base64(&row.update_data))
        .collect::<Result<Vec<_>, _>>()?;
    if !decoded.is_empty() {
        import_updates(&doc, &decoded)?;
    }
    Ok(read_container_map_display(&doc))
}

fn read_container_map_display(doc: &LoroDoc) -> (Option<String>, Option<String>) {
    let map = doc.get_map("container");
    let read_str = |key: &str| match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    };
    (read_str("name"), read_str("icon"))
}
