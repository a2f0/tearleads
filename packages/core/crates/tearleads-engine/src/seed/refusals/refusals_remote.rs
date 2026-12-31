//! Remote API sync-refusal fixture seeders (`seedSyncRefusalsRemote.ts` and
//! `seedSyncRefusalsCollaborator.ts` parity).

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use zeroize::Zeroizing;

use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    ContainerMutationContext, SyncLanePorts, UserEncryptionTarget, move_container,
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
    RemoteRefusalFolderTarget, RemoteRefusalNoteTarget, ensure_remote_refusal_folder,
    ensure_remote_refusal_note, find_trash_container_id, projection_leaf_parent_id,
};
use super::roster::MemberRegistrar;
use super::roster_commit::share_container_user_with_recovery;
use super::spec::SeedFolderAccess;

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
    let mut lane = SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations);

    let sync_refusals_folder_id = derive_seed_uuid(
        input.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/sync-refusals", input.root_id),
    )?;
    let sync_refusals_proj = ensure_remote_refusal_folder(
        &mut lane,
        &mut RemoteRefusalFolderTarget {
            parent_projection: &mut input.root_projection,
            folder_id: &sync_refusals_folder_id,
            desired_name: SYNC_REFUSALS_FOLDER_NAME,
            allow_moved_on_409: false,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let guide_text = input
        .guide_text
        .map_or_else(default_sync_refusals_guide_text, str::to_owned);
    let guide_document_id = ensure_remote_refusal_note(
        &mut lane,
        &RemoteRefusalNoteTarget {
            container_projection: &sync_refusals_proj,
            key: "guide",
            text: &guide_text,
            root_id: input.root_id,
            signing_private_key: input.signing_private_key,
            ts: &ts,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let (trashed_note_document_id, trashed_folder_id, archived_trashed_note_document_id) =
        seed_owner_trash_fixtures(&mut lane, &trash_id, &ts, &mut input)?;

    Ok(SeedSyncRefusalsOwnerRemoteResult {
        sync_refusals_folder_id,
        guide_document_id,
        trash_container_id: trash_id,
        trashed_note_document_id,
        trashed_folder_id,
        archived_trashed_note_document_id,
    })
}

fn seed_owner_trash_fixtures<S, H, K, C, R>(
    lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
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
        lane,
        &RemoteRefusalNoteTarget {
            container_projection: &input.trash_projection,
            key: "trashed-refusal-note",
            text: "Trashed Refusal Note\n\nThis note lives in Trash on the server. Open it in Explorer to verify\nthe \"In Trash — restore to edit.\" banner and read-only lock.",
            root_id: input.root_id,
            signing_private_key: input.signing_private_key,
            ts,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let trashed_folder_id = derive_seed_uuid(
        input.signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/trashed-refusal-folder", input.root_id),
    )?;
    let trashed_folder_proj = ensure_remote_refusal_folder(
        lane,
        &mut RemoteRefusalFolderTarget {
            parent_projection: &mut input.root_projection,
            folder_id: &trashed_folder_id,
            desired_name: TRASHED_FOLDER_NAME,
            allow_moved_on_409: true,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let archived_trashed_note_document_id = ensure_remote_refusal_note(
        lane,
        &RemoteRefusalNoteTarget {
            container_projection: &trashed_folder_proj,
            key: "archived-trashed-note",
            text: "Archived Trashed Note\n\nLives inside Trashed Refusal Folder to verify inherited Trash read-only\nbehavior on nested folder contents.",
            root_id: input.root_id,
            signing_private_key: input.signing_private_key,
            ts,
        },
        &input.mutation_ctx,
        &mut input.known_keks,
    )?;

    let already_in_trash = projection_leaf_parent_id(&trashed_folder_proj) == Some(trash_id)
        || get_container(lane.storage, &trashed_folder_id)?
            .is_some_and(|c| c.parent_id.as_deref() == Some(trash_id));
    if !already_in_trash {
        let _ = move_container(
            lane,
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

/// Account credentials, root projection, and target owner for
/// [`seed_read_only_collaborator_refusal_share`].
pub struct SeedReadOnlyCollaboratorInput<'a> {
    /// Owner root ML-DSA-87 signing private key (derives collaborator recovery key).
    pub owner_signing_private_key: &'a [u8],
    /// Primary owner encryption target receiving the read-only folder grant.
    pub owner_target: &'a UserEncryptionTarget,
    /// Collaborator personal root container ID.
    pub collab_root_id: &'a str,
    /// Verified writer projection of the collaborator's personal root container.
    pub collab_root_projection: &'a Value,
    /// Collaborator root ML-DSA-87 signing private key.
    pub collab_signing_private_key: &'a [u8],
    /// Collaborator container mutation context.
    pub collab_mutation_ctx: &'a ContainerMutationContext<'a>,
}

impl std::fmt::Debug for SeedReadOnlyCollaboratorInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedReadOnlyCollaboratorInput")
            .field("owner_user_id", &self.owner_target.user_id)
            .field("collab_root_id", &self.collab_root_id)
            .field("collab_mutation_ctx", &self.collab_mutation_ctx)
            .finish_non_exhaustive()
    }
}

/// Idempotently provisions the derived read-only collaborator account via
/// `registrar` and shares `"Read-Only Shared Refusals"` (holding `"Read-Only
/// Shared Spec"`) read-only with `input.owner_target` via
/// `sync::mutations::share_container`.
///
/// **Account isolation requirement:** `collab_lane` (`storage`, `client`, and
/// `held_citations`) MUST belong exclusively to the derived collaborator
/// account (never the owner's local database, authenticated session, or
/// citation cache), matching the separate collaborator host in
/// `browserSyncRefusalsSeed.ts`. `collab_lane.storage` must already hold
/// `input.collab_root_id` under
/// `input.collab_mutation_ctx.author.organization_id`, and
/// `input.owner_target.user_id` must differ from
/// `input.collab_mutation_ctx.author.signer_user_id`; otherwise this function
/// refuses before writing any rows.
///
/// # Errors
/// Returns [`SeedError`] on owner/collaborator database isolation violations,
/// registration, container create, note create, or share failure.
pub fn seed_read_only_collaborator_refusal_share<S, H, K, C, R, M>(
    collab_lane: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    registrar: &mut M,
    input: &SeedReadOnlyCollaboratorInput<'_>,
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
    if input.owner_target.user_id == input.collab_mutation_ctx.author.signer_user_id {
        return Err(SeedError::InvalidSpec(
            "read-only collaborator author must differ from owner_target.user_id".to_owned(),
        ));
    }
    let collab_root = get_container(collab_lane.storage, input.collab_root_id)?.ok_or_else(|| {
        SeedError::InvalidSpec(format!(
            "collab_storage must be a collaborator-scoped database containing root container {}",
            input.collab_root_id
        ))
    })?;
    if collab_root.organization_id != input.collab_mutation_ctx.author.organization_id
        || collab_root.parent_id.is_some()
    {
        return Err(SeedError::InvalidSpec(format!(
            "collab_storage root {} does not match collaborator organization {}",
            input.collab_root_id, input.collab_mutation_ctx.author.organization_id
        )));
    }
    let collab_recovery_key = derive_collaborator_recovery_key(input.owner_signing_private_key)?;
    let registered = registrar.register_member(&collab_recovery_key)?;
    if registered.user_id != input.collab_mutation_ctx.author.signer_user_id
        || registered.organization_id != input.collab_mutation_ctx.author.organization_id
    {
        return Err(SeedError::InvalidSpec(format!(
            "collaborator registrar returned user={} org={}, but mutation_ctx author is user={} org={}",
            registered.user_id,
            registered.organization_id,
            input.collab_mutation_ctx.author.signer_user_id,
            input.collab_mutation_ctx.author.organization_id,
        )));
    }
    let ts = input.collab_mutation_ctx.now_iso;
    let folder_id = derive_seed_uuid(
        input.collab_signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("{}/folder/readonly-shared", input.collab_root_id),
    )?;
    let mut collab_root_proj = input.collab_root_projection.clone();
    let mut folder_proj = ensure_remote_refusal_folder(
        collab_lane,
        &mut RemoteRefusalFolderTarget {
            parent_projection: &mut collab_root_proj,
            folder_id: &folder_id,
            desired_name: READ_ONLY_SHARED_FOLDER_NAME,
            allow_moved_on_409: false,
        },
        input.collab_mutation_ctx,
        collab_known_keks,
    )?;

    let doc_id = ensure_remote_refusal_note(
        collab_lane,
        &RemoteRefusalNoteTarget {
            container_projection: &folder_proj,
            key: "readonly-shared-spec",
            text: "Read-Only Shared Spec\n\nThis folder is owned by a derived collaborator account and shared\nread-only with your account. Open it in Explorer to verify read-only\nbadges, disabled edits, and the \"Save a copy to...\" escape hatch.",
            root_id: input.collab_root_id,
            signing_private_key: input.collab_signing_private_key,
            ts,
        },
        input.collab_mutation_ctx,
        collab_known_keks,
    )?;

    let _ = share_container_user_with_recovery(
        collab_lane,
        &folder_id,
        &mut folder_proj,
        input.owner_target,
        SeedFolderAccess::Read,
        input.collab_mutation_ctx,
        collab_known_keks,
    )?;

    Ok(SeedReadOnlyCollaboratorResult {
        collaborator_user_id: registered.user_id,
        collaborator_organization_id: registered.organization_id,
        read_only_shared_folder_id: folder_id,
        read_only_shared_document_id: doc_id,
    })
}
