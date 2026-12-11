//! Remote API sync-refusal fixture seeders (`seedSyncRefusalsRemote.ts` and
//! `seedSyncRefusalsCollaborator.ts` parity).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerShareRecipient, UserEncryptionTarget, create_container,
    move_container, share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::deterministic::{
    SYNC_REFUSALS_NAMESPACE, TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME,
    derive_collaborator_recovery_key, derive_seed_local_id, derive_seed_uuid,
    derive_stable_document_id,
};
use super::document_builder::{
    SeedDocumentBuildInput, build_seeded_document_create_plan, build_seeded_loro_document,
};
use super::documents::SeedDocument;
use super::refusals::default_sync_refusals_guide_text;
use super::roster::MemberRegistrar;

/// Parameters for [`seed_sync_refusals_owner_remote`].
pub struct SeedSyncRefusalsRemoteInput<'a> {
    /// Owning personal organization ID.
    pub organization_id: &'a str,
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Verified writer projection of the personal root container.
    pub root_projection: Value,
    /// Verified writer projection of the personal Trash system container.
    pub trash_projection: Value,
    /// Root signing private key.
    pub signing_private_key: &'a [u8],
    /// Optional custom guide note body (defaults to [`default_sync_refusals_guide_text`]).
    pub guide_text: Option<&'a str>,
    /// Container mutation context.
    pub mutation_ctx: ContainerMutationContext<'a>,
    /// Known container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: BTreeMap<String, Zeroizing<[u8; 32]>>,
}

impl std::fmt::Debug for SeedSyncRefusalsRemoteInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedSyncRefusalsRemoteInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("mutation_ctx", &self.mutation_ctx)
            .finish_non_exhaustive()
    }
}

/// Result of [`seed_sync_refusals_owner_remote`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedSyncRefusalsOwnerRemoteResult {
    /// `"Sync Refusals"` folder ID.
    pub sync_refusals_folder_id: String,
    /// `"Sync Refusals Guide"` document ID.
    pub guide_document_id: String,
    /// Personal Trash container ID.
    pub trash_container_id: String,
    /// `"Trashed Refusal Note"` document ID.
    pub trashed_note_document_id: String,
    /// `"Trashed Refusal Folder"` container ID (moved to Trash).
    pub trashed_folder_id: String,
    /// `"Archived Trashed Note"` document ID.
    pub archived_trashed_note_document_id: String,
}

/// Idempotently populates the owner's remote refusal fixtures on the API:
/// `"Sync Refusals"` folder + `"Sync Refusals Guide"`, `"Trashed Refusal Note"`
/// in Trash, and `"Trashed Refusal Folder"` + `"Archived Trashed Note"` moved to
/// Trash via `sync::mutations::move_container`.
///
/// # Errors
/// Returns [`SeedError`] on missing Trash container, crypto, HTTP, or storage failure.
#[allow(clippy::too_many_arguments)]
pub fn seed_sync_refusals_owner_remote<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    mut input: SeedSyncRefusalsRemoteInput<'_>,
) -> Result<SeedSyncRefusalsOwnerRemoteResult, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let trash_id = find_trash_container_id(storage, input.root_id, input.organization_id)?;
    let ts = input.mutation_ctx.now_iso.to_owned();

    let sync_refusals_folder_id = derive_seed_uuid(
        input.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/sync-refusals", input.root_id),
    )?;
    let sync_refusals_proj = create_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        input.root_projection.clone(),
        Some(&sync_refusals_folder_id),
        None,
        None,
        &[],
        &input.mutation_ctx,
        &mut input.known_keks,
    )?
    .writer_projection;

    let guide_text = input
        .guide_text
        .map_or_else(default_sync_refusals_guide_text, str::to_owned);
    let guide_document_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        &sync_refusals_proj,
        "guide",
        &guide_text,
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        &ts,
    )?;

    let (trashed_note_document_id, trashed_folder_id, archived_trashed_note_document_id) =
        seed_owner_trash_fixtures(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &trash_id,
            &ts,
            &mut input,
        )?;

    Ok(SeedSyncRefusalsOwnerRemoteResult {
        sync_refusals_folder_id,
        guide_document_id,
        trash_container_id: trash_id,
        trashed_note_document_id,
        trashed_folder_id,
        archived_trashed_note_document_id,
    })
}

#[allow(clippy::too_many_arguments)]
fn seed_owner_trash_fixtures<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    trash_id: &str,
    ts: &str,
    input: &mut SeedSyncRefusalsRemoteInput<'_>,
) -> Result<(String, String, String), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let trashed_note_document_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        &input.trash_projection,
        "trashed-refusal-note",
        "Trashed Refusal Note\n\nThis note lives in Trash on the server. Open it in Explorer to verify\nthe \"In Trash — restore to edit.\" banner and read-only lock.",
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        ts,
    )?;

    let trashed_folder_id = derive_seed_uuid(
        input.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/trashed-refusal-folder", input.root_id),
    )?;
    let trashed_folder_proj = create_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        input.root_projection.clone(),
        Some(&trashed_folder_id),
        None,
        None,
        &[],
        &input.mutation_ctx,
        &mut input.known_keks,
    )?
    .writer_projection;

    let archived_trashed_note_document_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        &trashed_folder_proj,
        "archived-trashed-note",
        "Archived Trashed Note\n\nLives inside Trashed Refusal Folder to verify inherited Trash read-only\nbehavior on nested folder contents.",
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        ts,
    )?;

    let needs_move = get_container(storage, &trashed_folder_id)?
        .is_none_or(|c| c.parent_id.as_deref() != Some(trash_id));
    if needs_move {
        let _ = move_container(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
            &trashed_folder_proj,
            &input.trash_projection,
            false,
            &input.mutation_ctx,
            &mut input.known_keks,
        )?;
    }

    Ok((
        trashed_note_document_id,
        trashed_folder_id,
        archived_trashed_note_document_id,
    ))
}

/// Result of [`seed_read_only_collaborator_refusal_share`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedReadOnlyCollaboratorResult {
    /// Derived collaborator user ID.
    pub collaborator_user_id: String,
    /// Derived collaborator personal organization ID.
    pub collaborator_organization_id: String,
    /// `"Read-Only Shared Refusals"` folder ID.
    pub read_only_shared_folder_id: String,
    /// `"Read-Only Shared Spec"` document ID.
    pub read_only_shared_document_id: String,
}

/// Provisions the derived read-only collaborator account via `registrar` and
/// shares `"Read-Only Shared Refusals"` (holding `"Read-Only Shared Spec"`)
/// read-only with `owner_target` via `sync::mutations::share_container`.
///
/// # Errors
/// Returns [`SeedError`] on registration, container create, note create, or share failure.
#[allow(clippy::too_many_arguments)]
pub fn seed_read_only_collaborator_refusal_share<S, H, K, C, R, M>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    held_citations: &mut HeldProjectionCitations,
    owner_signing_private_key: &[u8],
    owner_target: &UserEncryptionTarget,
    collab_root_id: &str,
    collab_root_projection: &Value,
    collab_signing_private_key: &[u8],
    collab_mutation_ctx: &ContainerMutationContext<'_>,
    collab_known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<SeedReadOnlyCollaboratorResult, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    let collab_recovery_key = derive_collaborator_recovery_key(owner_signing_private_key)?;
    let registered = registrar.register_member(&collab_recovery_key)?;
    let ts = collab_mutation_ctx.now_iso;
    let folder_id = derive_seed_uuid(
        collab_signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{collab_root_id}/folder/readonly-shared"),
    )?;
    let folder_proj = create_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        collab_root_projection.clone(),
        Some(&folder_id),
        None,
        None,
        &[],
        collab_mutation_ctx,
        collab_known_keks,
    )?
    .writer_projection;

    let doc_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        &folder_proj,
        "readonly-shared-spec",
        "Read-Only Shared Spec\n\nThis folder is owned by a derived collaborator account and shared\nread-only with your account. Open it in Explorer to verify read-only\nbadges, disabled edits, and the \"Save a copy to...\" escape hatch.",
        collab_root_id,
        collab_signing_private_key,
        collab_mutation_ctx,
        ts,
    )?;

    let _ = share_container(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &folder_id,
        folder_proj,
        &ContainerShareRecipient::User {
            target: owner_target,
            access_level: "read",
        },
        None,
        collab_mutation_ctx,
        collab_known_keks,
    )?;

    Ok(SeedReadOnlyCollaboratorResult {
        collaborator_user_id: registered.user_id,
        collaborator_organization_id: registered.organization_id,
        read_only_shared_folder_id: folder_id,
        read_only_shared_document_id: doc_id,
    })
}

fn find_trash_container_id<S: StoragePort + ?Sized>(
    storage: &mut S,
    root_id: &str,
    organization_id: &str,
) -> Result<String, SeedError> {
    let children = list_child_containers(storage, root_id)?;
    children
        .iter()
        .find(|c| {
            c.organization_id == organization_id
                && c.system_slot.is_some()
                && c.display_name.as_deref() == Some(TRASH_CONTAINER_NAME)
                && c.icon.as_deref().is_none_or(|i| i == TRASH_CONTAINER_ICON)
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| {
            SeedError::InvalidSpec(
                "Could not find the personal organization's Trash folder.".to_owned(),
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn ensure_remote_refusal_note<S, H, K, C, R>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    container_projection: &Value,
    key: &str,
    text: &str,
    root_id: &str,
    signing_private_key: &[u8],
    mutation_ctx: &ContainerMutationContext<'_>,
    ts: &str,
) -> Result<String, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let local_id = derive_seed_local_id(
        signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{root_id}/note/{key}"),
    )?;
    let document_id = derive_stable_document_id(&local_id);
    let doc_spec = SeedDocument {
        key: format!("refusal-note/{key}"),
        kind: "note".to_owned(),
        text: Some(text.to_owned()),
        fields: None,
        rows: None,
        attachments: Vec::new(),
        relative_dates: None,
    };
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id: &local_id,
        document: &doc_spec,
        attachments: &[],
        seed_tag: None,
        signing_private_key,
        writer_user_id: &mutation_ctx.author.signer_user_id,
        timestamp_iso: ts,
        strict_validation: true,
    })?;
    let plan = build_seeded_document_create_plan(
        crypto,
        rng,
        container_projection,
        &document_id,
        &built,
        mutation_ctx.author,
        ts,
    )?;
    match create_document_on_server(
        storage,
        sync_client,
        &plan.request,
        &DocumentCreatePlanExpectation {
            expected_document_id: &plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: plan.seed_update_id.as_deref(),
        },
        Some(("documents", &local_id, &built.version_vector)),
    ) {
        Ok(_)
        | Err(SyncError::HttpStatus {
            status: 409 | 410, ..
        }) => Ok(document_id),
        Err(err) => Err(SeedError::Sync(err)),
    }
}
