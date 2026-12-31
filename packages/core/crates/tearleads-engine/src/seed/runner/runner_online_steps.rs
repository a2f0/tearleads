//! Online Continuity seeding stages for owner self-contact, Trash items,
//! roster groups/profiles, and top-level root/contact documents.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::admin::http::AdminHttpClient;
use crate::blobs::BlobStorePort;
use crate::sync::mutations::GroupPrincipalPolicyRef;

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
    RosterSeedState, collect_roster_members, ensure_contact_registered_and_admitted,
    promote_admins_online,
};
use super::roster_profiles::seed_roster_profiles_online;
use super::roster_rematerialize::RosterRematContext;
use super::runner_online::{OnlineAccountResolver, OnlineSeedCtx, SeedContinuityOnlineReport};
use super::runner_online_docs::seed_one_document_online;
use super::spec::SeedAssetSource;

pub(super) fn seed_trash_documents_online<S, B, H, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    resolver: &OnlineAccountResolver<'_>,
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
    let trash_docs = trash_seed_documents(&ctx.assets.spec)?;
    if trash_docs.is_empty() {
        return Ok(());
    }
    on_progress("seed Trash container");
    let trash_id = ensure_trash_container_online(
        ctx.exec.lane.storage,
        ctx.exec.lane.client,
        ctx.exec.lane.crypto,
        ctx.exec.lane.rng,
        ctx.exec.lane.held_citations,
        ctx.exec.input,
    )?;
    report.trash_container_id = Some(trash_id.clone());
    for (idx, doc_spec) in trash_docs.iter().enumerate() {
        on_progress(&format!(
            "seed Trash document {}/{}: {}",
            idx + 1,
            trash_docs.len(),
            doc_spec.key
        ));
        let local_id = seed_local_id(
            ctx.exec.input.signing_private_key,
            ctx.exec.input.root_id,
            &ctx.assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc = resolve_seed_document_for_account(
            doc_spec,
            &doc_id,
            resolver.reference_date,
            resolver.resolve_assignee,
        )?;
        seed_one_document_online(ctx, &local_id, &resolved_doc, &trash_id, report)?;
    }
    Ok(())
}

/// Gives each group member an account, a roster entry, and a name on it, and
/// creates the groups.
pub(super) fn seed_roster_online<S, B, H, HA, C, R, K, A, M>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    registrar: &mut M,
    roster_ctx: &mut RosterProvisioningContext<'_>,
    merged_group_policies: &mut tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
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
    let groups = continuity_groups(&ctx.assets.spec)?;
    let roster_members = collect_roster_members(&ctx.assets.spec)?;
    on_progress(&format!(
        "seed roster: {} member(s) across {} group(s)",
        roster_members.len(),
        groups.len()
    ));
    let mut report = {
        let mut remat = RosterRematContext::new(
            ctx.exec.lane.storage,
            ctx.exec.lane.client,
            ctx.exec.lane.held_citations,
            &ctx.exec.input.mutation_ctx,
            merged_group_policies,
            &mut ctx.exec.input.container_projections,
            &mut ctx.exec.input.known_keks,
        );
        let mut report = provision_roster_groups_with_remat(
            admin_client,
            Some(&mut remat),
            ctx.exec.lane.crypto,
            ctx.exec.lane.rng,
            registrar,
            &groups,
            roster_ctx,
        )?;
        for member in &roster_members {
            let mut seed_state = RosterSeedState {
                ctx: roster_ctx,
                report: &mut report,
            };
            let _ = ensure_contact_registered_and_admitted(
                admin_client,
                Some(&mut remat),
                ctx.exec.lane.crypto,
                ctx.exec.lane.rng,
                registrar,
                &member.contact_id,
                &mut seed_state,
            )?;
        }
        report.members = report.registered_members.len();
        report
    };
    seed_roster_profiles_online(
        ctx,
        admin_client,
        &roster_members,
        roster_ctx,
        &mut report,
        on_progress,
    )?;
    if !ctx.assets.spec.admins.is_empty() {
        let refreshed_cids = {
            let mut remat = RosterRematContext::new(
                ctx.exec.lane.storage,
                ctx.exec.lane.client,
                ctx.exec.lane.held_citations,
                &ctx.exec.input.mutation_ctx,
                merged_group_policies,
                &mut ctx.exec.input.container_projections,
                &mut ctx.exec.input.known_keks,
            );
            let mut seed_state = RosterSeedState {
                ctx: roster_ctx,
                report: &mut report,
            };
            promote_admins_online(
                admin_client,
                Some(&mut remat),
                ctx.exec.lane.crypto,
                ctx.exec.lane.rng,
                &ctx.assets.spec.admins,
                &mut seed_state,
                on_progress,
            )?
        };
        if report.admins_promoted > 0 {
            if let Some(updated_root) = ctx
                .exec
                .input
                .container_projections
                .get(ctx.exec.input.root_id)
                .cloned()
            {
                ctx.exec.input.root_projection = updated_root;
            }
            let root_id = ctx.exec.input.root_id;
            ctx.exec
                .input
                .container_projections
                .retain(|cid, _| cid == root_id || refreshed_cids.iter().any(|r| r == cid));
        }
    }
    Ok(report)
}

pub(super) fn seed_root_documents_online<S, B, H, C, R, K, A>(
    ctx: &mut OnlineSeedCtx<'_, '_, '_, S, B, H, C, R, K, A>,
    root_docs: &[SeedDocument],
    contacts_container_id: &str,
    resolver: &OnlineAccountResolver<'_>,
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
            ctx.exec.input.root_id
        };
        let local_id = seed_local_id(
            ctx.exec.input.signing_private_key,
            ctx.exec.input.root_id,
            &ctx.assets.dataset_sha256,
            &doc_spec.key,
        )?;
        let doc_id = derive_stable_document_id(&local_id);
        let resolved_doc = resolve_seed_document_for_account(
            doc_spec,
            &doc_id,
            resolver.reference_date,
            resolver.resolve_assignee,
        )?;
        let purged_before = report.documents_skipped_purged;
        seed_one_document_online(ctx, &local_id, &resolved_doc, container_id, report)?;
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
