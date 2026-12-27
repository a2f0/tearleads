//! Online Continuity seeding stages for owner self-contact, Trash items,
//! roster groups/profiles, and top-level root/contact documents.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::container_metadata::ensure_trash_container_online;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::documents::{
    SeedDocument, continuity_groups, resolve_seed_document_for_account, trash_seed_documents,
};
use super::roster::{
    MemberRegistrar, RosterProvisioningContext, RosterSeedReport,
    provision_roster_groups_with_remat,
};
use super::roster_admins::{
    collect_roster_members, ensure_contact_registered_and_admitted, promote_admins_online,
};
use super::roster_profiles::seed_roster_profiles_online;
use super::roster_rematerialize::RosterRematContext;
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_trash_documents_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let trash_docs = trash_seed_documents(&assets.spec)?;
    if trash_docs.is_empty() {
        return Ok(());
    }
    on_progress("seed Trash container");
    let trash_id =
        ensure_trash_container_online(storage, sync_client, crypto, rng, held_citations, input)?;
    report.trash_container_id = Some(trash_id.clone());
    for (idx, doc_spec) in trash_docs.iter().enumerate() {
        on_progress(&format!(
            "seed Trash document {}/{}: {}",
            idx + 1,
            trash_docs.len(),
            doc_spec.key
        ));
        let local_id = seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc =
            resolve_seed_document_for_account(doc_spec, &doc_id, reference_date, resolve_assignee)?;
        seed_one_document_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            &local_id,
            &resolved_doc,
            &trash_id,
            input,
            timestamp_iso,
            report,
        )?;
    }
    Ok(())
}

/// Gives each group member an account, a roster entry, and a name on it, and
/// creates the groups.
#[allow(clippy::too_many_arguments)]
pub(super) fn seed_roster_online<S, B, H, HA, C, R, K, A, M>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    registrar: &mut M,
    assets: &LoadedContinuityAssets,
    roster_ctx: &mut RosterProvisioningContext<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
    merged_group_policies: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    timestamp_iso: &str,
    on_progress: &mut dyn FnMut(&str),
) -> Result<RosterSeedReport, SeedError>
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
    let groups = continuity_groups(&assets.spec)?;
    let roster_members = collect_roster_members(&assets.spec)?;
    on_progress(&format!(
        "seed roster: {} member(s) across {} group(s)",
        roster_members.len(),
        groups.len()
    ));
    let mut report = {
        let mut remat = RosterRematContext::new(
            storage,
            sync_client,
            held_citations,
            &input.mutation_ctx,
            merged_group_policies,
            &mut input.container_projections,
            &mut input.known_keks,
        );
        let mut report = provision_roster_groups_with_remat(
            admin_client,
            Some(&mut remat),
            crypto,
            rng,
            registrar,
            &groups,
            roster_ctx,
        )?;
        for member in &roster_members {
            let _ = ensure_contact_registered_and_admitted(
                admin_client,
                Some(&mut remat),
                crypto,
                rng,
                registrar,
                &member.contact_id,
                roster_ctx,
                &mut report,
            )?;
        }
        report.members = report.registered_members.len();
        report
    };
    seed_roster_profiles_online(
        storage,
        blob_store,
        sync_client,
        admin_client,
        crypto,
        rng,
        asset_source,
        held_citations,
        assets,
        &roster_members,
        roster_ctx,
        input,
        timestamp_iso,
        &mut report,
        on_progress,
    )?;
    if !assets.spec.admins.is_empty() {
        let refreshed_cids = {
            let mut remat = RosterRematContext::new(
                storage,
                sync_client,
                held_citations,
                &input.mutation_ctx,
                merged_group_policies,
                &mut input.container_projections,
                &mut input.known_keks,
            );
            promote_admins_online(
                admin_client,
                Some(&mut remat),
                crypto,
                rng,
                &assets.spec.admins,
                roster_ctx,
                &mut report,
                on_progress,
            )?
        };
        if report.admins_promoted > 0 {
            if let Some(updated_root) = input.container_projections.get(input.root_id).cloned() {
                input.root_projection = updated_root;
            }
            let root_id = input.root_id;
            input
                .container_projections
                .retain(|cid, _| cid == root_id || refreshed_cids.iter().any(|r| r == cid));
        }
    }
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn seed_root_documents_online<S, B, H, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    root_docs: &[SeedDocument],
    contacts_container_id: &str,
    reference_date: &str,
    resolve_assignee: &dyn Fn(&str) -> Option<String>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut SeedContinuityOnlineReport,
    on_progress: &mut dyn FnMut(&str),
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    B: BlobStorePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
    K: ClockPort + ?Sized,
    A: SeedAssetSource + ?Sized,
{
    let root_total = root_docs.len();
    for (idx, doc_spec) in root_docs.iter().enumerate() {
        on_progress(&format!(
            "seed root document {}/{root_total}: {}",
            idx + 1,
            doc_spec.key
        ));
        let container_id = if doc_spec.kind == "contact" {
            contacts_container_id
        } else {
            input.root_id
        };
        let local_id = seed_local_id(
            input.signing_private_key,
            input.root_id,
            &assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc =
            resolve_seed_document_for_account(doc_spec, &doc_id, reference_date, resolve_assignee)?;
        let purged_before = report.documents_skipped_purged;
        seed_one_document_online(
            storage,
            blob_store,
            sync_client,
            crypto,
            rng,
            asset_source,
            held_citations,
            assets,
            &local_id,
            &resolved_doc,
            container_id,
            input,
            timestamp_iso,
            report,
        )?;
        if report.documents_skipped_purged == purged_before
            && let Some(ref sym_id) = doc_spec.id
        {
            report
                .seeded_document_ids_by_symbolic_id
                .insert(sym_id.clone(), doc_id);
        }
    }
    Ok(())
}
