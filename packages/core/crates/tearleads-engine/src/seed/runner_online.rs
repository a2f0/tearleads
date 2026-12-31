//! Online API Continuity seeding orchestrator (contacts container, folder
//! hierarchy, optional `--roster` provisioning + folder group grants, and
//! document/attachment uploads).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::org_read_model::OrgContainerGrantRow;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::WriterKeyMap;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::calendar_resolve::format_utc_iso_date;
use super::container_metadata::{
    ensure_contacts_container_online, validate_online_epoch1_contacts_key,
};
use super::documents::{continuity_documents, continuity_folders};
use super::roster::{MemberRegistrar, RosterProvisioningContext, RosterSeedReport};
use super::roster_admins::merge_user_targets;
use super::roster_rematerialize::{merge_group_policies_for_ctx, pin_roster_group_owners};
use super::runner_online_folders::{FolderTreeScope, OnlineFolderGrantState, seed_folders_online};
use super::runner_online_owner::seed_owner_contact_online;
use super::runner_online_steps::{
    seed_root_documents_online, seed_roster_online, seed_trash_documents_online,
};
use super::spec::{LoadedContinuityAssets, SeedAssetSource, load_continuity_assets};

/// Shared sync/blob ports, mutable seeding input, and run timestamp threaded
/// through online document, owner-merge, and attachment helpers.
pub(super) struct OnlineDocExec<'a, 'c, 'in_a, S, B, H, C, R, K>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
{
    pub(super) lane: SyncLanePorts<'a, 'c, S, H, C, K, R>,
    pub(super) blob_store: &'a mut B,
    pub(super) input: &'a mut SeedContinuityOnlineInput<'in_a>,
    pub(super) timestamp_iso: &'a str,
    pub(super) warmed_signers: Option<WriterKeyMap>,
}

/// Shared execution ports plus Continuity asset access threaded through online
/// seeding stages.
pub(super) struct OnlineSeedCtx<'a, 'c, 'in_a, S, B, H, C, R, K, A>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    pub(super) exec: OnlineDocExec<'a, 'c, 'in_a, S, B, H, C, R, K>,
    pub(super) asset_source: &'a mut A,
    pub(super) assets: &'a LoadedContinuityAssets,
}

/// Relative-date anchor and assignee lookup used when resolving Continuity
/// documents for an online account.
pub(super) struct OnlineAccountResolver<'a> {
    pub(super) reference_date: &'a str,
    pub(super) resolve_assignee: &'a dyn Fn(&str) -> Option<String>,
}

/// Configuration for [`seed_continuity_online_with_progress`] and
/// [`super::runner::seed_continuity_online`].
pub struct SeedContinuityOnlineInput<'a> {
    /// Owning personal organization ID.
    pub organization_id: &'a str,
    /// Personal root container ID.
    pub root_id: &'a str,
    /// Verified writer projection of the personal root container.
    pub root_projection: Value,
    /// Root ML-DSA-87 signing private key.
    pub signing_private_key: &'a [u8],
    /// Required enrolled epoch-1 ML-KEM-1024 user encryption secret key (3,168 bytes)
    /// so online seeding only writes Contacts on the current v2 slot.
    pub epoch1_user_encryption_secret_key: &'a [u8],
    /// Container mutation context (author, caller keys, user/group targets, `now_iso`).
    pub mutation_ctx: ContainerMutationContext<'a>,
    /// Existing container projections indexed by `container_id` (populated as folders are created).
    pub container_projections: BTreeMap<String, Value>,
    /// Existing unwrapped container KEKs indexed by `containerKeyEpochId`.
    pub known_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    /// Existing container grants for idempotent group-grant skipping.
    pub existing_grants: Vec<OrgContainerGrantRow>,
    /// Optional explicit `YYYY-MM-DD` anchor date for relative calendar events.
    pub reference_date: Option<&'a str>,
    /// Optional canonical self-contact local ID (`self_contact_v1_<signing_fingerprint>`) for `spec.owner`.
    pub owner_self_contact_local_id: Option<&'a str>,
    /// Optional base64 ML-KEM-1024 root encapsulation public key stamped on `spec.owner`.
    pub owner_encapsulation_public_key_b64: Option<&'a str>,
}

impl SeedContinuityOnlineInput<'_> {
    /// Synchronizes `self.root_projection` from `self.container_projections[root_id]`
    /// when the map holds a newer copy, returning a mutable reference to it.
    pub(super) fn latest_root_projection_mut(&mut self) -> &mut Value {
        if let Some(latest) = self.container_projections.get(self.root_id) {
            self.root_projection = latest.clone();
        }
        &mut self.root_projection
    }

    /// Records `projection` for `container_id` in `self.container_projections`
    /// and keeps `self.root_projection` synchronized when `container_id == root_id`.
    pub(super) fn record_container_projection(&mut self, container_id: &str, projection: Value) {
        if container_id == self.root_id {
            self.root_projection = projection.clone();
        }
        let _ = self
            .container_projections
            .insert(container_id.to_owned(), projection);
    }
}

impl std::fmt::Debug for SeedContinuityOnlineInput<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeedContinuityOnlineInput")
            .field("organization_id", &self.organization_id)
            .field("root_id", &self.root_id)
            .field("mutation_ctx", &self.mutation_ctx)
            .field("reference_date", &self.reference_date)
            .finish_non_exhaustive()
    }
}

/// Summary returned by [`seed_continuity_online_with_progress`] and
/// [`super::runner::seed_continuity_online`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SeedContinuityOnlineReport {
    /// Verified `datasetSha256`.
    pub dataset_sha256: String,
    /// Contacts system container ID.
    pub contacts_container_id: String,
    /// Optional Trash system container ID when `spec.trash` was seeded.
    pub trash_container_id: Option<String>,
    /// Map of Continuity symbolic document/contact ID -> server `document_id`.
    pub seeded_document_ids_by_symbolic_id: StringMap<String>,
    /// Map of positional folder path (e.g. `"folder/0/folder/0/folder/0"`) -> server `container_id`.
    pub seeded_folder_ids_by_path: StringMap<String>,
    /// Newly created documents on the API.
    pub documents_created: usize,
    /// Existing documents skipped.
    pub documents_skipped_existing: usize,
    /// Purged documents skipped.
    pub documents_skipped_purged: usize,
    /// Root/contact documents skipped because they were already purged.
    pub root_documents_skipped_purged: usize,
    /// Attachments uploaded & bound via multipart staging.
    pub attachments_uploaded: usize,
    /// Newly created folders on the API.
    pub folders_created: usize,
    /// Existing folders reused.
    pub folders_existing: usize,
    /// Seeded folders moved out of their expected parent and left unchanged.
    pub folders_left: usize,
    /// Folder notes seeded (excluding skipped/left-alone subtrees).
    pub folder_notes_seeded: usize,
    /// Folder files seeded (excluding skipped/left-alone subtrees).
    pub folder_files_seeded: usize,
    /// Folder calendars seeded (excluding skipped/left-alone subtrees).
    pub folder_calendars_seeded: usize,
    /// Group grants created via `share_container` / group policy commit.
    pub grants_created: usize,
    /// Direct individual-user grants created via `share_container`.
    pub user_grants_created: usize,
    /// Optional roster provisioning report when `--roster` was enabled.
    pub roster: Option<RosterSeedReport>,
}

/// Seeds the Continuity dataset online against the Tearleads API over
/// `StoragePort`, `BlobStorePort`, `HttpPort`, `BulkCryptoPort`, `RngPort`,
/// `ClockPort`, and `SeedAssetSource`, with optional `--roster` provisioning
/// via `admin::policy_mutations_ops` and `sync::mutations::share_container`,
/// reporting milestone progress strings via `on_progress`.
///
/// Offline demo seeding ([`super::runner::seed_continuity_local`]) and online
/// API seeding must use separate SQLite databases.
///
/// # Errors
/// Returns [`SeedError`] on asset validation, HTTP/protocol, crypto, or storage error.
#[allow(clippy::too_many_arguments)]
pub fn seed_continuity_online_with_progress<S, B, H, HA, C, R, K, A, M>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    clock: &K,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    mut input: SeedContinuityOnlineInput<'_>,
    mut roster_opt: Option<(
        &mut AdminHttpClient<'_, HA, K>,
        &mut M,
        &mut RosterProvisioningContext<'_>,
    )>,
    on_progress: &mut dyn FnMut(&str),
) -> Result<SeedContinuityOnlineReport, SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
    M: MemberRegistrar + ?Sized,
{
    validate_online_epoch1_contacts_key(input.epoch1_user_encryption_secret_key)?;
    let assets = load_continuity_assets(asset_source)?;
    let now_ms = clock.now_ms();
    let timestamp_iso = input.mutation_ctx.now_iso.to_owned();
    let reference_date = match input.reference_date {
        Some(d) => d.to_owned(),
        None => format_utc_iso_date(now_ms),
    };
    input
        .container_projections
        .entry(input.root_id.to_owned())
        .or_insert_with(|| input.root_projection.clone());

    let mut group_policies_by_name: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef> =
        tearleads_core::canonical::StringMap::new();
    let mut merged_group_policies = input.mutation_ctx.group_policies.clone();
    let mut merged_user_targets = input.mutation_ctx.user_targets.clone();
    let mut warmed_signers = None;
    let roster_report = if let Some((admin_client, registrar, roster_ctx)) = roster_opt.as_mut() {
        let r = {
            let mut ctx = OnlineSeedCtx {
                exec: OnlineDocExec {
                    lane: SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations),
                    blob_store,
                    input: &mut input,
                    timestamp_iso: &timestamp_iso,
                    warmed_signers: warmed_signers.take(),
                },
                asset_source,
                assets: &assets,
            };
            let res = seed_roster_online(
                &mut ctx,
                admin_client,
                *registrar,
                roster_ctx,
                &mut merged_group_policies,
                on_progress,
            );
            warmed_signers = ctx.exec.warmed_signers;
            res?
        };
        pin_roster_group_owners(storage, roster_ctx)?;
        group_policies_by_name = r.group_policies_by_name.clone();
        merged_group_policies = merge_group_policies_for_ctx(&merged_group_policies, roster_ctx);
        merged_user_targets = merge_user_targets(
            input.mutation_ctx.user_targets,
            &roster_ctx.known_member_targets,
        )?;
        Some(r)
    } else {
        None
    };

    let mut effective_input =
        rebind_online_input(input, &merged_group_policies, &merged_user_targets);

    on_progress("seed Contacts container");
    let contacts_container_id = ensure_contacts_container_online(
        storage,
        sync_client,
        crypto,
        rng,
        held_citations,
        &mut effective_input,
    )?;

    let mut report = SeedContinuityOnlineReport {
        dataset_sha256: assets.dataset_sha256.clone(),
        contacts_container_id: contacts_container_id.clone(),
        roster: roster_report,
        ..SeedContinuityOnlineReport::default()
    };

    let mut ctx = OnlineSeedCtx {
        exec: OnlineDocExec {
            lane: SyncLanePorts::new(storage, sync_client, crypto, rng, held_citations),
            blob_store,
            input: &mut effective_input,
            timestamp_iso: &timestamp_iso,
            warmed_signers,
        },
        asset_source,
        assets: &assets,
    };
    let mut folder_grants = OnlineFolderGrantState {
        group_policies_by_name: &mut group_policies_by_name,
        roster_opt: roster_opt
            .as_mut()
            .map(|(admin_client, _, roster_ctx)| (&mut **admin_client, &mut **roster_ctx)),
    };
    seed_owner_root_and_trash_online(
        &mut ctx,
        &contacts_container_id,
        &reference_date,
        &mut folder_grants,
        &mut report,
        on_progress,
    )?;

    Ok(report)
}

fn rebind_online_input<'a>(
    input: SeedContinuityOnlineInput<'a>,
    group_policies: &'a StringMap<GroupPrincipalPolicyRef>,
    user_targets: &'a StringMap<crate::sync::mutations::UserEncryptionTarget>,
) -> SeedContinuityOnlineInput<'a> {
    SeedContinuityOnlineInput {
        organization_id: input.organization_id,
        root_id: input.root_id,
        root_projection: input.root_projection,
        signing_private_key: input.signing_private_key,
        epoch1_user_encryption_secret_key: input.epoch1_user_encryption_secret_key,
        mutation_ctx: ContainerMutationContext {
            user_targets,
            group_policies,
            ..input.mutation_ctx
        },
        container_projections: input.container_projections,
        known_keks: input.known_keks,
        existing_grants: input.existing_grants,
        reference_date: input.reference_date,
        owner_self_contact_local_id: input.owner_self_contact_local_id,
        owner_encapsulation_public_key_b64: input.owner_encapsulation_public_key_b64,
    }
}

fn seed_owner_root_and_trash_online<S, B, H, HA, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    contacts_container_id: &str,
    reference_date: &str,
    folder_grants: &mut OnlineFolderGrantState<'_, '_, '_, HA, K>,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    HA: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let owner_contact_id = ctx.assets.spec.owner.as_ref().map(|o| o.id.as_str());
    let owner_user_id = ctx.exec.input.mutation_ctx.author.signer_user_id.clone();
    let registered_member_uids: StringMap<String> = report
        .roster
        .as_ref()
        .map(|r| {
            StringMap::from_pairs(
                r.registered_members
                    .iter()
                    .map(|(cid, m)| (cid.clone(), m.user_id.clone())),
            )
        })
        .unwrap_or_default();
    let resolve_assignee = |contact_id: &str| -> Option<String> {
        if owner_contact_id == Some(contact_id) {
            Some(owner_user_id.clone())
        } else {
            registered_member_uids.get(contact_id).cloned()
        }
    };
    let resolver = OnlineAccountResolver {
        reference_date,
        resolve_assignee: &resolve_assignee,
    };

    seed_owner_contact_online(
        ctx,
        &owner_user_id,
        contacts_container_id,
        report,
        on_progress,
    )?;

    let root_docs = continuity_documents(&ctx.assets.spec)?;
    seed_root_documents_online(
        ctx,
        &root_docs,
        contacts_container_id,
        &resolver,
        report,
        on_progress,
    )?;
    seed_trash_documents_online(ctx, &resolver, report, on_progress)?;
    report.root_documents_skipped_purged = report.documents_skipped_purged;

    let folders = continuity_folders(&ctx.assets.spec, reference_date)?;
    let root_id = ctx.exec.input.root_id;
    seed_folders_online(
        ctx,
        &folders,
        FolderTreeScope {
            prefix: "",
            parent_id: root_id,
        },
        &resolver,
        folder_grants,
        report,
        on_progress,
    )
}
