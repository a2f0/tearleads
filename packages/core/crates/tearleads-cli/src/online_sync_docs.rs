//! Verified document manifest/content-key checking, paginated document pulls,
//! and container metadata Loro extraction for [`crate::online_sync`].

use std::collections::BTreeMap;

use loro::{LoroDoc, LoroValue, PeerID, ValueOrContainer};
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};
use tearleads_engine::crdt::encode_version_vector;
use tearleads_engine::materializer::DocumentMaterializationInput;
use tearleads_engine::sync::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
    read_sendable_processed_cursor,
};
use tearleads_engine::sync::document_sync_wire::{
    DocumentPullFrontier, DocumentWriteAuthorizationEvidence,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::{
    DocumentBundleVerificationContext, fetch_document_dek_log, recover_document_dek_epochs,
    unwrap_document_dek_from_targets, verify_document_link_set_bundle,
    verify_signed_document_content_key_bundle,
};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_engine::sync::{SyncError, build_document_write_authorizations_for_updates};
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::online_sync_keys::{SyncKeyContext, req_str};
use crate::online_sync_wire::manifest_ref_obj;
use crate::sync_transfer_folders::group_policy_refs_from_sync;

const MAX_DOC_PULL_PAGES: usize = 1024;

/// Parameters for verifying and pulling one document (user doc or container metadata).
pub(crate) struct PullVerifiedDocumentInput<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) primary_container_id: &'a str,
    pub(crate) own_peer_id: PeerID,
    pub(crate) doc_manifest: &'a Value,
    pub(crate) doc_manifest_history: &'a [Value],
    pub(crate) doc_kek_targets: &'a Value,
    pub(crate) content_key_bundle: &'a Value,
    pub(crate) doc_projection: &'a Value,
    pub(crate) verified_paths: &'a [Vec<Value>],
    pub(crate) materialize: bool,
    pub(crate) now_iso: &'a str,
}

struct VerifiedDocumentKeys {
    manifest_hash: String,
    content_key_epoch: u32,
    content_key_commitment: String,
    current_dek: Zeroizing<[u8; 32]>,
    deks: tearleads_engine::sync::projections_logs::RecoveredDocumentDeks,
}

/// Verifies a document's link-set manifest and content-key bundle, unwraps
/// its DEK(s), and pulls all pages into SQLite (returning verified write-auth
/// evidence for optional attachment hydration).
pub(crate) fn verify_and_pull_document<S, H, K, C>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    input: &PullVerifiedDocumentInput<'_>,
) -> Result<DocumentWriteAuthorizationEvidence, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let keks_flat = keys.flat_container_keks();
    let mut mat =
        verify_document_manifest_and_deks(keys, storage, client, crypto, &keks_flat, input)?;
    let target_hash = input
        .content_key_bundle
        .get("targetHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map_or_else(
            || {
                req_str(
                    input.doc_kek_targets,
                    "documentKeyTargetHash",
                    "documentKekTargets",
                )
            },
            Ok,
        )?;
    let doc_auth = build_doc_auth_evidence(
        input.doc_manifest,
        input.doc_kek_targets,
        input.verified_paths,
        keys.principal_policies_value(),
    );
    let mut auths = BTreeMap::new();
    let _ = auths.insert(
        (mat.manifest_hash.clone(), target_hash.to_owned()),
        doc_auth.clone(),
    );
    pull_document_pages(
        keys,
        storage,
        client,
        crypto,
        &PullPagesContext {
            keks_flat: &keks_flat,
            auths: &auths,
            target_hash,
            input,
        },
        &mut mat,
    )?;
    Ok(doc_auth)
}

fn verify_document_manifest_and_deks<S, H, K, C>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    keks_flat: &BTreeMap<String, Zeroizing<[u8; 32]>>,
    input: &PullVerifiedDocumentInput<'_>,
) -> Result<VerifiedDocumentKeys, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let principal_policies = keys.principal_policies_value();
    let mut prev_doc: Option<Value> = None;
    for hist in input.doc_manifest_history {
        let signer_pk = keys.resolve_event_signer(storage, client, hist, input.now_iso)?;
        let target_path = pick_target_path(hist, input.verified_paths)?;
        let _ = verify_document_link_set_bundle(
            storage,
            &DocumentBundleVerificationContext {
                bundle: hist,
                signer_public_key: &signer_pk,
                target_container_path: &target_path,
                previous_manifest: prev_doc.as_ref(),
                authorizing_paths: None,
                principal_policies: principal_policies.as_ref(),
                historical: true,
                persist_checkpoint: false,
                now_iso: input.now_iso,
            },
        )?;
        prev_doc = Some(manifest_ref_obj(hist));
    }
    let doc_signer_pk =
        keys.resolve_event_signer(storage, client, input.doc_manifest, input.now_iso)?;
    let target_path = pick_target_path(input.doc_manifest, input.verified_paths)?;
    let verified_doc = verify_document_link_set_bundle(
        storage,
        &DocumentBundleVerificationContext {
            bundle: input.doc_manifest,
            signer_public_key: &doc_signer_pk,
            target_container_path: &target_path,
            previous_manifest: prev_doc.as_ref(),
            authorizing_paths: None,
            principal_policies: principal_policies.as_ref(),
            historical: false,
            persist_checkpoint: true,
            now_iso: input.now_iso,
        },
    )?;
    if verified_doc.document_id != input.document_id {
        return Err(SyncError::Protocol(
            "verified document manifest documentId mismatch".to_owned(),
        )
        .into());
    }
    let ckb_signer_pk = keys.resolve_signed_bundle_signer(
        storage,
        client,
        input.content_key_bundle,
        input.now_iso,
    )?;
    let verified_ckb = verify_signed_document_content_key_bundle(
        input.content_key_bundle,
        &ckb_signer_pk,
        input.organization_id,
        false,
    )?;
    if verified_ckb.document_id != input.document_id
        || verified_ckb.link_set_manifest_hash != verified_doc.manifest_hash
    {
        return Err(SyncError::Crypto(
            "contentKeyBundle disagreed with verified document manifest".to_owned(),
        )
        .into());
    }
    let targets_arr = input
        .content_key_bundle
        .get("targets")
        .and_then(Value::as_array);
    let current_dek = unwrap_document_dek_from_targets(
        input.document_id,
        verified_ckb.content_key_epoch,
        &verified_ckb.content_key_commitment,
        targets_arr,
        keks_flat,
    )?
    .ok_or_else(|| {
        SyncError::Crypto(format!(
            "could not unwrap document DEK for {}",
            input.document_id
        ))
    })?;
    let deks = recover_document_dek_epochs(
        crypto,
        input.document_id,
        verified_ckb.content_key_epoch,
        &current_dek,
        &verified_ckb.content_key_commitment,
        input.content_key_bundle.get("sealedKeyring"),
        &[],
        keks_flat,
    )?;
    Ok(VerifiedDocumentKeys {
        manifest_hash: verified_doc.manifest_hash,
        content_key_epoch: verified_ckb.content_key_epoch,
        content_key_commitment: verified_ckb.content_key_commitment,
        current_dek,
        deks,
    })
}

struct PullPagesContext<'a> {
    keks_flat: &'a BTreeMap<String, Zeroizing<[u8; 32]>>,
    auths: &'a BTreeMap<(String, String), DocumentWriteAuthorizationEvidence>,
    target_hash: &'a str,
    input: &'a PullVerifiedDocumentInput<'a>,
}

fn pull_document_pages<S, H, K, C>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    ctx: &PullPagesContext<'_>,
    mat: &mut VerifiedDocumentKeys,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let input = ctx.input;
    let proj_meta = DocumentMaterializationInput {
        local_id: input.local_id,
        document_id: Some(input.document_id),
        container_id: Some(input.primary_container_id),
        organization_id: Some(input.organization_id),
        icon: None,
        updated_at: input.now_iso,
    };
    let mut pull_cursor: Option<String> = None;
    let mut fetched_dek_log = false;
    let mut historical_bundles: Vec<Value> = Vec::new();
    let group_policies = group_policy_refs_from_sync(keys);
    for page_idx in 0..MAX_DOC_PULL_PAGES {
        let is_first_page = page_idx == 0;
        let recon_vv = reconstruct_document_from_storage(
            storage,
            input.app_kind,
            input.local_id,
            input.own_peer_id,
        )
        .map(|r| encode_version_vector(&r.doc))
        .unwrap_or_default();
        let sent_cursor = if is_first_page && !recon_vv.is_empty() {
            read_sendable_processed_cursor(
                storage,
                input.app_kind,
                input.local_id,
                input.document_id,
                &recon_vv,
            )?
        } else {
            None
        };
        let frontier = DocumentPullFrontier {
            document_id: input.document_id.to_owned(),
            content_key_epoch: mat.content_key_epoch,
            expected_link_set_manifest_hash: mat.manifest_hash.clone(),
            expected_target_hash: ctx.target_hash.to_owned(),
            local_version_vector: (!recon_vv.is_empty()).then_some(recon_vv),
            max_page_updates: None,
            min_lsn: None,
            processed_through_update_id: sent_cursor.clone(),
            pull_cursor: pull_cursor.clone(),
        };
        let response = pull_document_page(client, &frontier)?;
        let page_auths = resolve_page_signers_deks_and_auths(
            keys,
            storage,
            client,
            crypto,
            ctx,
            mat,
            &response,
            &group_policies,
            &mut fetched_dek_log,
            &mut historical_bundles,
        )?;
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind: input.app_kind,
                local_id: input.local_id,
                organization_id: input.organization_id,
                own_peer_id: input.own_peer_id,
                deks: &mat.deks,
                writer_public_keys: &keys.writer_public_keys,
                document_authorizations: &page_auths,
                is_first_page,
                sent_processed_cursor: sent_cursor.as_deref(),
                rebuild_budget_bytes: None,
                projection_metadata: input.materialize.then_some(&proj_meta),
                now_iso: input.now_iso,
            },
        )?;
        if !applied.has_more {
            return Ok(());
        }
        pull_cursor = response.pull_page.next_cursor;
    }
    Err(SyncError::Protocol(format!(
        "document pull exceeded {MAX_DOC_PULL_PAGES} pages for {}",
        input.document_id
    ))
    .into())
}

#[allow(clippy::too_many_arguments)]
fn resolve_page_signers_deks_and_auths<S, H, K, C>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    ctx: &PullPagesContext<'_>,
    mat: &mut VerifiedDocumentKeys,
    response: &tearleads_engine::sync::document_sync_wire::DocumentSyncResponseWire,
    group_policies: &BTreeMap<String, tearleads_engine::sync::mutations::GroupPrincipalPolicyRef>,
    fetched_dek_log: &mut bool,
    historical_bundles: &mut Vec<Value>,
) -> Result<BTreeMap<(String, String), DocumentWriteAuthorizationEvidence>, CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
{
    let input = ctx.input;
    let mut missing_epoch = false;
    for upd in &response.updates {
        keys.resolve_write_header_signer(storage, client, &upd.write_header, input.now_iso)?;
        missing_epoch |= !mat.deks.by_epoch.contains_key(&upd.access_epoch);
    }
    if missing_epoch && !*fetched_dek_log {
        *fetched_dek_log = true;
        *historical_bundles =
            fetch_document_dek_log(client, input.document_id, None, Some(mat.content_key_epoch))?;
        mat.deks = recover_document_dek_epochs(
            crypto,
            input.document_id,
            mat.content_key_epoch,
            &mat.current_dek,
            &mat.content_key_commitment,
            input.content_key_bundle.get("sealedKeyring"),
            historical_bundles,
            ctx.keks_flat,
        )?;
    }
    if input
        .doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        Ok(build_document_write_authorizations_for_updates(
            input.doc_projection,
            historical_bundles,
            &response.updates,
            group_policies,
        )?)
    } else {
        Ok(ctx.auths.clone())
    }
}

/// Reads `(display_name, icon)` from a decrypted container metadata `LoroDoc`
/// (`doc.get_map("container")`), matching `containerMetadataDocument.ts`.
#[must_use]
pub(crate) fn read_container_metadata_from_doc(doc: &LoroDoc) -> (Option<String>, Option<String>) {
    let map = doc.get_map("container");
    let read_str = |key: &str| match map.get(key) {
        Some(ValueOrContainer::Value(LoroValue::String(s))) if !s.trim().is_empty() => {
            Some((*s).clone())
        }
        _ => None,
    };
    (read_str("name"), read_str("icon"))
}

fn pick_target_path(bundle: &Value, verified_paths: &[Vec<Value>]) -> Result<Value, CliError> {
    let target_cid = bundle
        .pointer("/event/body/containerId")
        .and_then(Value::as_str);
    let target_hash = bundle
        .pointer("/event/body/containerManifestHash")
        .and_then(Value::as_str);
    if let Some(cid) = target_cid {
        if let Some(mh) = target_hash {
            for path in verified_paths {
                if let Some(leaf) = path.last()
                    && leaf.pointer("/state/containerId").and_then(Value::as_str) == Some(cid)
                    && leaf.get("manifestHash").and_then(Value::as_str) == Some(mh)
                {
                    return Ok(Value::Array(path.clone()));
                }
            }
        }
        for path in verified_paths {
            if path
                .last()
                .and_then(|leaf| leaf.pointer("/state/containerId"))
                .and_then(Value::as_str)
                == Some(cid)
            {
                return Ok(Value::Array(path.clone()));
            }
        }
        return Err(SyncError::Protocol(format!(
            "document projection references container {cid} with no verified authorizing path"
        ))
        .into());
    }
    verified_paths
        .first()
        .map(|p| Value::Array(p.clone()))
        .ok_or_else(|| {
            SyncError::Protocol("document projection has no verified authorizing path".to_owned())
                .into()
        })
}

fn build_doc_auth_evidence(
    doc_manifest: &Value,
    doc_kek_targets: &Value,
    verified_paths: &[Vec<Value>],
    principal_policies: Option<Value>,
) -> DocumentWriteAuthorizationEvidence {
    let mut containers = Vec::new();
    let mut idx_by_hash = BTreeMap::new();
    let mut chains = Vec::with_capacity(verified_paths.len());
    let mut auth_paths = Vec::with_capacity(verified_paths.len() * 2);
    for path in verified_paths {
        let mut chain = Vec::with_capacity(path.len());
        for entry in path {
            let hash = entry
                .get("manifestHash")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let pos = *idx_by_hash.entry(hash.to_owned()).or_insert_with(|| {
                let next = containers.len();
                containers.push(entry.clone());
                next
            });
            chain.push(pos);
        }
        let chain_idx = chains.len();
        let chain_len = chain.len();
        chains.push(chain);
        auth_paths.push(chain_idx);
        auth_paths.push(chain_len);
    }
    DocumentWriteAuthorizationEvidence {
        document_manifest: manifest_ref_obj(doc_manifest),
        document_kek_targets: doc_kek_targets.clone(),
        containers,
        chains,
        authorizing_container_paths: auth_paths,
        principal_policies,
        historical: false,
    }
}
