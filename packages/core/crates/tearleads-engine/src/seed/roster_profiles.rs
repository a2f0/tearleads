//! Roster profile seeding: the contact document, held in the organization's
//! Roster Profiles container, that gives a roster entry its name. A roster entry
//! without one shows its user ID.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::admin::http::AdminHttpClient;
use crate::admin::org_grants::update_organization_roster_profile;
use crate::blobs::BlobStorePort;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;

use super::SeedError;
use super::deterministic::derive_stable_document_id;
use super::documents::{ContinuityGroup, ContinuityGroupMember, SeedDocument};
use super::ordered_json::OrderedFields;
use super::roster::{RegisteredSeedMember, RosterProvisioningContext, RosterSeedReport};
use super::runner_online::{SeedContinuityOnlineInput, SeedContinuityOnlineReport};
use super::runner_online_docs::seed_one_document_online;
use super::spec::{LoadedContinuityAssets, SeedAssetSource};

/// Local ID of a member's roster profile (`getRosterProfileDocumentLocalId`).
/// The document ID derives from it, so every client finds the same document.
fn roster_profile_local_id(organization_id: &str, user_id: &str) -> String {
    format!("org-profile:{organization_id}:{user_id}")
}

/// The profile the app's Import user action writes for a named member
/// (`buildRosterProfileDocumentPatch`).
fn roster_profile_document(
    member: &ContinuityGroupMember,
    registered: &RegisteredSeedMember,
) -> SeedDocument {
    let fields = [
        ("firstName", member.first_name.clone()),
        ("lastName", member.last_name.clone()),
        ("userId", registered.user_id.clone()),
        (
            "encapsulationPublicKey",
            encode_canonical_base64(&registered.encapsulation_public_key),
        ),
        ("isSelf", "0".to_owned()),
    ];
    SeedDocument {
        id: None,
        key: format!("roster-profile/{}", member.contact_id),
        kind: "contact".to_owned(),
        text: None,
        fields: Some(OrderedFields(
            fields.map(|(key, value)| (key.to_owned(), value)).to_vec(),
        )),
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    }
}

/// Names each provisioned member on the roster: creates their profile document
/// and binds it to their roster entry. A member whose entry already has a
/// profile keeps it, so a rerun never undoes a rename, and one whose profile was
/// permanently deleted stays unnamed.
#[allow(clippy::too_many_arguments)]
pub(super) fn seed_roster_profiles_online<S, B, H, HA, C, R, K, A>(
    storage: &mut S,
    blob_store: &mut B,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    admin_client: &mut AdminHttpClient<'_, HA, K>,
    crypto: &C,
    rng: &mut R,
    asset_source: &mut A,
    held_citations: &mut HeldProjectionCitations,
    assets: &LoadedContinuityAssets,
    groups: &[ContinuityGroup],
    ctx: &RosterProvisioningContext<'_>,
    input: &mut SeedContinuityOnlineInput<'_>,
    timestamp_iso: &str,
    report: &mut RosterSeedReport,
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
    let mut visited = StringSet::new();
    for member in groups.iter().flat_map(|group| &group.members) {
        if !visited.insert_str(member.contact_id.as_str()) {
            continue;
        }
        let registered = report
            .registered_members
            .get(&member.contact_id)
            .ok_or_else(|| {
                SeedError::InvalidSpec(format!(
                    "Group member {} was not provisioned.",
                    member.contact_id
                ))
            })?;
        let already_named = ctx
            .directory_users
            .iter()
            .any(|u| u.user_id == registered.user_id && u.profile_document_id.is_some());
        if already_named {
            continue;
        }
        on_progress(&format!("seed roster profile: {}", member.contact_id));
        let preferred_local_id = roster_profile_local_id(ctx.organization_id, &registered.user_id);
        let document_id = derive_stable_document_id(&preferred_local_id);
        // Sync files a profile another device created under a different local
        // ID. Reuse that row: a second one would duplicate the document.
        let local_id = find_document_by_server_id(storage, "documents", &document_id)?
            .map_or(preferred_local_id, |doc| doc.local_id);
        // The profile is not one of the dataset's documents, so it is counted
        // on the roster report instead.
        let mut outcome = SeedContinuityOnlineReport::default();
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
            &roster_profile_document(member, registered),
            ctx.roster_profile_container_id,
            input,
            timestamp_iso,
            &mut outcome,
        )?;
        if outcome.documents_skipped_purged > 0 {
            continue;
        }
        update_organization_roster_profile(
            admin_client,
            ctx.organization_id,
            &registered.user_id,
            Some(&document_id),
        )?;
        report.roster_profiles_bound += 1;
    }
    Ok(())
}
