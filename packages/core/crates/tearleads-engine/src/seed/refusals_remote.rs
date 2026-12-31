//! Remote API sync-refusal fixture seeders (`seedSyncRefusalsRemote.ts` and
//! `seedSyncRefusalsCollaborator.ts` parity).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use zeroize::Zeroizing;

use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, ContainerShareRecipient, UserEncryptionTarget, move_container,
    share_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::deterministic::{
    SYNC_REFUSALS_NAMESPACE, derive_collaborator_recovery_key, derive_seed_uuid,
};
use super::refusals::{
    READ_ONLY_SHARED_FOLDER_NAME, SYNC_REFUSALS_FOLDER_NAME, TRASHED_FOLDER_NAME,
    default_sync_refusals_guide_text,
};
use super::refusals_remote_helpers::{
    ensure_remote_refusal_folder, ensure_remote_refusal_note, find_trash_container_id,
    has_direct_user_read_grant, projection_leaf_parent_id,
};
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
    pub known_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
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
    let sync_refusals_proj = ensure_remote_refusal_folder(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &input.root_projection,
        &sync_refusals_folder_id,
        SYNC_REFUSALS_FOLDER_NAME,
        false,
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let guide_text = input
        .guide_text
        .map_or_else(default_sync_refusals_guide_text, str::to_owned);
    let guide_document_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &sync_refusals_proj,
        "guide",
        &guide_text,
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        &mut input.known_keks,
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
        held_citations,
        &input.trash_projection,
        "trashed-refusal-note",
        "Trashed Refusal Note\n\nThis note lives in Trash on the server. Open it in Explorer to verify\nthe \"In Trash — restore to edit.\" banner and read-only lock.",
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        &mut input.known_keks,
        ts,
    )?;

    let trashed_folder_id = derive_seed_uuid(
        input.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/trashed-refusal-folder", input.root_id),
    )?;
    let trashed_folder_proj = ensure_remote_refusal_folder(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &input.root_projection,
        &trashed_folder_id,
        TRASHED_FOLDER_NAME,
        true,
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let archived_trashed_note_document_id = ensure_remote_refusal_note(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &trashed_folder_proj,
        "archived-trashed-note",
        "Archived Trashed Note\n\nLives inside Trashed Refusal Folder to verify inherited Trash read-only\nbehavior on nested folder contents.",
        input.root_id,
        input.signing_private_key,
        &input.mutation_ctx,
        &mut input.known_keks,
        ts,
    )?;

    let already_in_trash = projection_leaf_parent_id(&trashed_folder_proj) == Some(trash_id)
        || get_container(storage, &trashed_folder_id)?
            .is_some_and(|c| c.parent_id.as_deref() == Some(trash_id));
    if !already_in_trash {
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            storage,
            sync_client,
            crypto,
            rng,
            held_citations,
        );
        let _ = move_container(
            &mut lane,
            crate::sync::mutations::ContainerProjectionWire::from_wire(&trashed_folder_proj),
            crate::sync::mutations::ContainerProjectionWire::from_wire(&input.trash_projection),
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

/// Idempotently provisions the derived read-only collaborator account via
/// `registrar` and shares `"Read-Only Shared Refusals"` (holding `"Read-Only
/// Shared Spec"`) read-only with `owner_target` via `sync::mutations::share_container`.
///
/// **Account isolation requirement:** `collab_storage`, `collab_sync_client`,
/// and `collab_held_citations` MUST belong exclusively to the derived
/// collaborator account (never the owner's local database, authenticated
/// session, or citation cache), matching the separate collaborator host in
/// `browserSyncRefusalsSeed.ts`. `collab_storage` must already hold
/// `collab_root_id` under `collab_mutation_ctx.author.organization_id`, and
/// `owner_target.user_id` must differ from
/// `collab_mutation_ctx.author.signer_user_id`; otherwise this function refuses
/// before writing any rows.
///
/// # Errors
/// Returns [`SeedError`] on owner/collaborator database isolation violations,
/// registration, container create, note create, or share failure.
#[allow(clippy::too_many_arguments)]
pub fn seed_read_only_collaborator_refusal_share<S, H, K, C, R, M>(
    collab_storage: &mut S,
    collab_sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    registrar: &mut M,
    collab_held_citations: &mut HeldProjectionCitations,
    owner_signing_private_key: &[u8],
    owner_target: &UserEncryptionTarget,
    collab_root_id: &str,
    collab_root_projection: &Value,
    collab_signing_private_key: &[u8],
    collab_mutation_ctx: &ContainerMutationContext<'_>,
    collab_known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<SeedReadOnlyCollaboratorResult, SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    if owner_target.user_id == collab_mutation_ctx.author.signer_user_id {
        return Err(SeedError::InvalidSpec(
            "read-only collaborator author must differ from owner_target.user_id".to_owned(),
        ));
    }
    let collab_root = get_container(collab_storage, collab_root_id)?.ok_or_else(|| {
        SeedError::InvalidSpec(format!(
            "collab_storage must be a collaborator-scoped database containing root container {collab_root_id}"
        ))
    })?;
    if collab_root.organization_id != collab_mutation_ctx.author.organization_id
        || collab_root.parent_id.is_some()
    {
        return Err(SeedError::InvalidSpec(format!(
            "collab_storage root {collab_root_id} does not match collaborator organization {}",
            collab_mutation_ctx.author.organization_id
        )));
    }
    let collab_recovery_key = derive_collaborator_recovery_key(owner_signing_private_key)?;
    let registered = registrar.register_member(&collab_recovery_key)?;
    if registered.user_id != collab_mutation_ctx.author.signer_user_id
        || registered.organization_id != collab_mutation_ctx.author.organization_id
    {
        return Err(SeedError::InvalidSpec(format!(
            "collaborator registrar returned user={} org={}, but mutation_ctx author is user={} org={}",
            registered.user_id,
            registered.organization_id,
            collab_mutation_ctx.author.signer_user_id,
            collab_mutation_ctx.author.organization_id,
        )));
    }
    let ts = collab_mutation_ctx.now_iso;
    let folder_id = derive_seed_uuid(
        collab_signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{collab_root_id}/folder/readonly-shared"),
    )?;
    let folder_proj = ensure_remote_refusal_folder(
        collab_storage,
        collab_sync_client,
        crypto,
        rng,
        collab_held_citations,
        collab_root_projection,
        &folder_id,
        READ_ONLY_SHARED_FOLDER_NAME,
        false,
        collab_mutation_ctx,
        collab_known_keks,
    )?;

    let doc_id = ensure_remote_refusal_note(
        collab_storage,
        collab_sync_client,
        crypto,
        rng,
        collab_held_citations,
        &folder_proj,
        "readonly-shared-spec",
        "Read-Only Shared Spec\n\nThis folder is owned by a derived collaborator account and shared\nread-only with your account. Open it in Explorer to verify read-only\nbadges, disabled edits, and the \"Save a copy to...\" escape hatch.",
        collab_root_id,
        collab_signing_private_key,
        collab_mutation_ctx,
        collab_known_keks,
        ts,
    )?;

    if !has_direct_user_read_grant(&folder_proj, &owner_target.user_id) {
        let mut lane = crate::sync::mutations::SyncLanePorts::new(
            collab_storage,
            collab_sync_client,
            crypto,
            rng,
            collab_held_citations,
        );
        let _ = share_container(
            &mut lane,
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
    }

    Ok(SeedReadOnlyCollaboratorResult {
        collaborator_user_id: registered.user_id,
        collaborator_organization_id: registered.organization_id,
        read_only_shared_folder_id: folder_id,
        read_only_shared_document_id: doc_id,
    })
}
