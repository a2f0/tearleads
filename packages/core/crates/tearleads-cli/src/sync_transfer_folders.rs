//! Parent-first online folder creation (`POST /containers/with-metadata-document`)
//! and display-name metadata document push shared by `restore-matrix-secrets`
//! and `restore-keepass`.

use cipher::KeyInit as _;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha1::{Digest as _, Sha1};
use sha2::Sha256;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::{
    create_document_with_peer_id, derive_peer_id, encode_base64, export_all_updates,
    get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use tearleads_engine::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    CallerUnwrapKeys, ContainerMutationAuthor, ContainerMutationContext, CreatedContainerResult,
    GroupPrincipalPolicyRef, HistoricalGroupPrincipalHead, UserEncryptionTarget, create_container,
};
use tearleads_host::account_store::NativeAccountStore;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::online_sync_keys::SyncKeyContext;
use crate::sync_transfer::{PersonalAccountContext, extract_path_refs_and_hashes};
use crate::trace::Tracer;

const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";
const ML_KEM1024_PUBLIC_KEY_OFFSET: usize = 1536;
const ML_KEM1024_PUBLIC_KEY_BYTES: usize = 1568;

type HmacSha256 = Hmac<Sha256>;

/// Matches `STABLE_DOCUMENT_ID_NAMESPACE_BYTES` in
/// `packages/client-sdk/src/data/documents/shared/stableDocumentId.ts`.
const STABLE_DOCUMENT_ID_NAMESPACE: [u8; 16] = [
    0x7A, 0x1C, 0x94, 0xE0, 0x5B, 0x63, 0x4E, 0x11, 0x9F, 0x2D, 0xA8, 0x74, 0x36, 0xC1, 0x0E, 0x52,
];

/// Derives the deterministic v4-shaped UUID compatible with
/// `deriveStableDocumentId` in `@tearleads/client-sdk`.
pub(crate) fn derive_restore_document_id(
    signing_secret_key: &[u8],
    scope: &str,
    restore_folder_id: &str,
    ordinal: usize,
    source_id: &str,
) -> Result<String, CliError> {
    let mut mac = HmacSha256::new_from_slice(signing_secret_key)
        .map_err(|e| CliError::Runtime(format!("HMAC init failed: {e}")))?;
    let input = format!("{scope}/{restore_folder_id}/{ordinal}/{source_id}");
    mac.update(input.as_bytes());
    let local_id = hex_lower(&mac.finalize().into_bytes());
    Ok(derive_stable_document_id(&local_id))
}

/// Derives a stable v4-shaped UUID from `local_id` via SHA-1 with
/// [`STABLE_DOCUMENT_ID_NAMESPACE`], matching `deriveStableDocumentId`.
#[must_use]
pub(crate) fn derive_stable_document_id(local_id: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(STABLE_DOCUMENT_ID_NAMESPACE);
    hasher.update(local_id.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0_u8; 16];
    if let Some(prefix) = digest.get(..16) {
        bytes.copy_from_slice(prefix);
    }
    bytes[6] = (bytes[6] & 0x0F) | 0x40;
    bytes[8] = (bytes[8] & 0x3F) | 0x80;
    let hex = hex_lower(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        hex.get(0..8).unwrap_or_default(),
        hex.get(8..12).unwrap_or_default(),
        hex.get(12..16).unwrap_or_default(),
        hex.get(16..20).unwrap_or_default(),
        hex.get(20..32).unwrap_or_default(),
    )
}

/// Created folder mapped back to its source tree node.
#[derive(Debug, Clone)]
pub(crate) struct CreatedFolderEntry<T> {
    /// Committed server container ID.
    pub(crate) folder_id: String,
    /// Source node metadata.
    pub(crate) source: T,
}

/// Builds a [`CallerUnwrapKeys`] map from the user's ML-KEM-1024 secret keys
/// and every unwrapped group principal key from `keys.principal_policy_snapshots`.
#[must_use]
pub(crate) fn caller_unwrap_keys_from_sync(keys: &SyncKeyContext) -> CallerUnwrapKeys {
    let mut user_map = tearleads_core::canonical::StringMap::new();
    for sk in &keys.user_unwrap_keys {
        if let Some(pk) = sk
            .get(ML_KEM1024_PUBLIC_KEY_OFFSET..)
            .and_then(|tail| tail.get(..ML_KEM1024_PUBLIC_KEY_BYTES))
        {
            let fp = hex_lower(&sha256_bytes(pk));
            let _ = user_map.insert(fp, sk.clone());
        }
    }
    let mut group_map = tearleads_core::canonical::StringMap::new();
    for ((ptype, _), snap) in &keys.principal_policy_snapshots {
        if ptype != "group" {
            continue;
        }
        if let Some(sk) = keys.principal_unwrap_keys.get(&snap.head.key_fingerprint) {
            let epoch_id = derive_principal_recipient_key_epoch_id(
                "group",
                &snap.head.principal_id,
                snap.head.key_epoch,
                &snap.head.state_hash,
            );
            let _ = group_map.insert(epoch_id, sk.clone());
        }
    }
    CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: user_map,
        group_secret_keys_by_epoch_id: group_map,
    }
}

/// Builds verified [`GroupPrincipalPolicyRef`] entries for every synced group policy.
#[must_use]
pub(crate) fn group_policy_refs_from_sync(
    keys: &SyncKeyContext,
) -> tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> {
    let mut out = tearleads_core::canonical::StringMap::new();
    for ((ptype, _), snap) in &keys.principal_policy_snapshots {
        if ptype != "group" {
            continue;
        }
        let historical_heads = keys
            .principal_policy_entries
            .get(&("group".to_owned(), snap.head.principal_id.clone()))
            .and_then(|entry| entry.get("history"))
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let head = item.get("head")?;
                        let members = item
                            .get("members")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        Some(HistoricalGroupPrincipalHead {
                            version: head.get("version")?.as_u64()?,
                            key_epoch: head.get("keyEpoch")?.as_u64()?,
                            state_hash: head.get("stateHash")?.as_str()?.to_owned(),
                            key_fingerprint: head.get("keyFingerprint")?.as_str()?.to_owned(),
                            member_user_ids: members,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let _ = out.insert(
            snap.head.principal_id.clone(),
            GroupPrincipalPolicyRef {
                principal_id: snap.head.principal_id.clone(),
                version: snap.head.version,
                key_epoch: snap.head.key_epoch,
                state_hash: snap.head.state_hash.clone(),
                key_fingerprint: snap.head.key_fingerprint.clone(),
                encapsulation_public_key_b64: snap.encapsulation_public_key.clone(),
                member_user_ids: snap.projection.iter().map(|p| p.user_id.clone()).collect(),
                historical_heads,
            },
        );
    }
    out
}

/// Converts verified [`MemberEncryptionTarget`]s from `keys` into [`UserEncryptionTarget`]s.
#[must_use]
pub(crate) fn user_encryption_targets_from_sync(
    keys: &SyncKeyContext,
) -> tearleads_core::canonical::StringMap<UserEncryptionTarget> {
    let mut out = tearleads_core::canonical::StringMap::new();
    for (uid, target) in &keys.user_encryption_targets {
        if let Ok(key_epoch) = u32::try_from(target.user_key_epoch) {
            let key_fingerprint = hex_lower(&sha256_bytes(&target.public_key));
            let _ = out.insert(
                uid.clone(),
                UserEncryptionTarget {
                    user_id: target.user_id.clone(),
                    user_device_state_hash: target.user_device_state_hash.clone(),
                    user_key_epoch: key_epoch,
                    key_fingerprint,
                    public_key: target.public_key.clone(),
                },
            );
        }
    }
    out
}

/// Creates a parent-first hierarchy of child folders on the API (with each
/// folder's display name pushed to its metadata document).
#[allow(clippy::too_many_arguments)]
pub(crate) fn create_restore_folders<'a, T, H, K, R, ChildrenFn, NameFn>(
    account: &mut PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    root_name: &str,
    root_source: &'a T,
    children_of: &ChildrenFn,
    child_name_of: &NameFn,
    now_iso: &str,
    tracer: &Tracer,
) -> Result<Vec<CreatedFolderEntry<&'a T>>, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    ChildrenFn: Fn(&'a T) -> &'a [T],
    NameFn: Fn(&T) -> String,
{
    let root_projection = account
        .container_projections
        .get(&account.root_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime("Missing verified writer projection for root container.".to_owned())
        })?;
    let mut known_keks = account.keys.flat_container_keks();
    let mut created_keks: Vec<(String, String, Zeroizing<[u8; 32]>)> = Vec::new();
    let caller_keys = caller_unwrap_keys_from_sync(&account.keys);
    let user_targets = user_encryption_targets_from_sync(&account.keys);
    let group_policies = group_policy_refs_from_sync(&account.keys);
    let mut created = Vec::new();
    tracer.span("create folders", || {
        create_folder_recursive(
            &mut CreateFolderEnv {
                account,
                store,
                client,
                rng,
                caller_keys: &caller_keys,
                user_targets: &user_targets,
                group_policies: &group_policies,
                known_keks: &mut known_keks,
                created_keks: &mut created_keks,
                now_iso,
            },
            root_projection,
            root_name,
            root_source,
            children_of,
            child_name_of,
            &mut created,
        )
    })?;
    for (child_id, ep_id, kek) in created_keks {
        let _ = account
            .keys
            .container_keks_by_epoch_id
            .insert(ep_id, (child_id, kek));
    }
    Ok(created)
}

struct CreateFolderEnv<'a, 'c, H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized> {
    account: &'a mut PersonalAccountContext,
    store: &'a mut NativeAccountStore,
    client: &'a mut SyncHttpClient<'c, H, K>,
    rng: &'a mut R,
    caller_keys: &'a CallerUnwrapKeys,
    user_targets: &'a tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    group_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    known_keks: &'a mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    created_keks: &'a mut Vec<(String, String, Zeroizing<[u8; 32]>)>,
    now_iso: &'a str,
}

fn create_folder_recursive<'a, T, H, K, R, ChildrenFn, NameFn>(
    env: &mut CreateFolderEnv<'_, '_, H, K, R>,
    parent_projection: Value,
    folder_name: &str,
    source: &'a T,
    children_of: &ChildrenFn,
    child_name_of: &NameFn,
    out: &mut Vec<CreatedFolderEntry<&'a T>>,
) -> Result<(), CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    ChildrenFn: Fn(&'a T) -> &'a [T],
    NameFn: Fn(&T) -> String,
{
    let crypto = PureRustBulkCrypto;
    let mutation_ctx = ContainerMutationContext {
        author: &env.account.author,
        caller_keys: env.caller_keys,
        user_targets: env.user_targets,
        group_policies: env.group_policies,
        signer_public_keys: &env.account.keys.writer_public_keys,
        now_iso: env.now_iso,
    };
    let created = create_container(
        env.store.db_mut(),
        env.client,
        &crypto,
        env.rng,
        &mut env.account.keys.held_citations,
        parent_projection,
        None,
        None,
        None,
        &[],
        &mutation_ctx,
        env.known_keks,
    )?;

    push_container_display_name(
        env.store.db_mut(),
        env.client,
        crypto,
        env.rng,
        &env.account.author,
        &created,
        folder_name,
        env.now_iso,
    )?;

    let child_id = created.ack.container.container_id.clone();
    env.created_keks.push((
        child_id.clone(),
        created.container_key_epoch_id,
        created.container_kek,
    ));
    let child_proj = created.writer_projection;
    let _ = env
        .account
        .container_projections
        .insert(child_id.clone(), child_proj.clone());
    out.push(CreatedFolderEntry {
        folder_id: child_id,
        source,
    });

    for child in children_of(source) {
        let name = child_name_of(child);
        create_folder_recursive(
            env,
            child_proj.clone(),
            &name,
            child,
            children_of,
            child_name_of,
            out,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn push_container_display_name<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    created: &CreatedContainerResult,
    folder_name: &str,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let peer_id = derive_peer_id(&peer_seed);
    let doc =
        create_document_with_peer_id(peer_id).map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.get_map("container")
        .insert("name", folder_name)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.commit();
    let update_bytes = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    let meta =
        get_import_blob_metadata(&update_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
    let update_id = random_uuid_v4(rng)?;

    let container_id = &created.ack.container.container_id;
    let history_row = DocumentHistoryUpdate {
        id: format!("local:{update_id}"),
        app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
        local_id: container_id.clone(),
        update_data: encode_base64(&update_bytes),
        created_at: now_iso.to_owned(),
        state: HistoryUpdateState::QueuedLocal {
            update_id,
            partial: Some(PartialVersionRange {
                start_version_vector: meta.partial_start_version_vector,
                end_version_vector: meta.partial_end_version_vector.clone(),
            }),
            rekey_count: 0,
        },
    };
    append_history_updates(storage, &[history_row])?;

    let (path_refs, dep_hashes) = extract_path_refs_and_hashes(&created.writer_projection)?;
    let frontier = DocumentPullFrontier {
        document_id: created.ack.metadata_document.id.clone(),
        content_key_epoch: created.ack.metadata_document.content_key_epoch,
        expected_link_set_manifest_hash: created.ack.metadata_document.manifest_hash.clone(),
        expected_target_hash: created.ack.metadata_document.target_hash.clone(),
        local_version_vector: Some(meta.partial_end_version_vector),
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let auth_path_refs = Value::Array(vec![Value::Array(path_refs)]);
    let outcome = push_queued_document_updates(
        storage,
        client,
        &crypto,
        rng,
        &DocumentPushRequest {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: container_id,
            organization_id: &author.organization_id,
            frontier: &frontier,
            current_dek: created.metadata_document_dek.clone(),
            authorizing_container_path_refs: &auth_path_refs,
            dependency_manifest_hashes: &dep_hashes,
            writer_user_id: &author.signer_user_id,
            writer_device_id: &author.signer_device_id,
            writer_public_key: &author.signer_public_key,
            writer_secret_key: author.signer_secret_key.clone(),
            content_key_bundle: None,
            rekey_only_pass_count: 0,
            now_iso,
        },
    )?;
    match outcome {
        DocumentPushOutcome::Synced { settled_count, .. } if settled_count >= 1 => {
            if let Some(mut ctr) = get_container(storage, container_id)? {
                ctr.display_name = Some(folder_name.to_owned());
                now_iso.clone_into(&mut ctr.local_updated_at);
                upsert_container(storage, &ctr)?;
            }
            Ok(())
        }
        other => Err(CliError::Runtime(format!(
            "failed to commit folder name metadata for {container_id}: {other:?}"
        ))),
    }
}
