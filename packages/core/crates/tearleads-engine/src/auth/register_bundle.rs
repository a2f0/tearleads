//! Founding organization bundle builder (policies, containers, metadata, and
//! profile documents) shared by user registration and organization creation.

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::base64::encode_canonical_base64;

use super::register_containers::{
    BuiltContainerPlan, build_child_system_container_plan, build_root_container_plan,
};
use super::register_documents::{
    BuiltSeededDocument, build_container_metadata_loro_update, build_provisioned_document,
    build_structured_profile_loro_update,
};
use super::register_persist::{SeededContainerPersistence, SeededProfileDocPersistence};
use super::register_policies::{
    BuiltPrincipalPolicy, RegistrationAuthorContext, build_founding_principal_policies,
};
use super::register_types::ProvisionedSystemContainerSpec;
use super::{
    derive_organization_system_slot, derive_stable_document_id, derive_system_container_id,
};
use crate::sync::SyncError;
use crate::sync::document_write::random_uuid_v4;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

const ORG_METADATA_SLOT_NAMESPACE: &str = "tearleads.organization-metadata";
const ORG_ROSTER_PROFILES_SLOT_NAMESPACE: &str = "tearleads.organization-roster-profiles";

type CustomSystemContainer<'a> = (
    BuiltContainerPlan,
    BuiltSeededDocument,
    &'a ProvisionedSystemContainerSpec,
);

pub(super) struct FoundingOrgBundle<'a> {
    pub(super) admin_policy: BuiltPrincipalPolicy,
    pub(super) member_policy: BuiltPrincipalPolicy,
    pub(super) org_policy: BuiltPrincipalPolicy,
    pub(super) root_container: BuiltContainerPlan,
    pub(super) root_meta_doc: BuiltSeededDocument,
    pub(super) org_meta_slot: String,
    pub(super) org_meta_container: BuiltContainerPlan,
    pub(super) org_meta_doc: BuiltSeededDocument,
    pub(super) org_profile_local_id: String,
    pub(super) org_profile_doc: BuiltSeededDocument,
    pub(super) roster_slot: String,
    pub(super) roster_container_id: String,
    pub(super) roster_container: BuiltContainerPlan,
    pub(super) roster_meta_doc: BuiltSeededDocument,
    pub(super) roster_profile_local_id: String,
    pub(super) roster_profile_doc: BuiltSeededDocument,
    pub(super) custom_containers: Vec<CustomSystemContainer<'a>>,
}

impl FoundingOrgBundle<'_> {
    pub(super) fn containers_to_persist(&self) -> Vec<SeededContainerPersistence<'_>> {
        let mut out = vec![
            SeededContainerPersistence {
                plan: &self.root_container,
                display_name: "/",
                icon: None,
                metadata_doc: &self.root_meta_doc,
            },
            SeededContainerPersistence {
                plan: &self.org_meta_container,
                display_name: "Organization Metadata",
                icon: None,
                metadata_doc: &self.org_meta_doc,
            },
            SeededContainerPersistence {
                plan: &self.roster_container,
                display_name: "Roster Profiles",
                icon: None,
                metadata_doc: &self.roster_meta_doc,
            },
        ];
        for (plan, doc, spec) in &self.custom_containers {
            out.push(SeededContainerPersistence {
                plan,
                display_name: &spec.name,
                icon: spec.icon.as_deref(),
                metadata_doc: doc,
            });
        }
        out
    }

    pub(super) fn profile_docs_to_persist(&self) -> [SeededProfileDocPersistence<'_>; 2] {
        [
            SeededProfileDocPersistence {
                local_id: &self.org_profile_local_id,
                doc: &self.org_profile_doc,
            },
            SeededProfileDocPersistence {
                local_id: &self.roster_profile_local_id,
                doc: &self.roster_profile_doc,
            },
        ]
    }
}

struct OrgMetaBundleSection {
    slot: String,
    container: BuiltContainerPlan,
    meta_doc: BuiltSeededDocument,
    profile_local_id: String,
    profile_doc: BuiltSeededDocument,
}

struct RosterBundleSection {
    slot: String,
    container_id: String,
    container: BuiltContainerPlan,
    meta_doc: BuiltSeededDocument,
    profile_local_id: String,
    profile_doc: BuiltSeededDocument,
}

fn build_reserved_root_plan_and_meta<C, R>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    container_id: &str,
    slot_and_name: (&str, &str),
    policies: (&BuiltPrincipalPolicy, &BuiltPrincipalPolicy),
    commit_ts_secs: i64,
) -> Result<(String, BuiltContainerPlan, BuiltSeededDocument), SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (slot_namespace, display_name) = slot_and_name;
    let (admin_policy, member_policy) = policies;
    let slot = derive_organization_system_slot(slot_namespace, ctx.organization_id)?;
    let container = build_root_container_plan(
        rng,
        ctx,
        container_id,
        container_id,
        Some(&slot),
        admin_policy,
        Some(member_policy),
    )?;
    let (meta_upd, meta_vv) =
        build_container_metadata_loro_update(rng, display_name, None, commit_ts_secs)?;
    let meta_doc = build_provisioned_document(
        crypto,
        rng,
        ctx,
        container_id,
        &container,
        &[&container],
        &meta_upd,
        meta_vv,
    )?;
    Ok((slot, container, meta_doc))
}

fn build_org_meta_section<C, R>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    org_metadata_container_id: &str,
    policies: (&BuiltPrincipalPolicy, &BuiltPrincipalPolicy),
    organization_profile_name: Option<&str>,
    commit_ts_secs: i64,
) -> Result<OrgMetaBundleSection, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (slot, container, meta_doc) = build_reserved_root_plan_and_meta(
        crypto,
        rng,
        ctx,
        org_metadata_container_id,
        (ORG_METADATA_SLOT_NAMESPACE, "Organization Metadata"),
        policies,
        commit_ts_secs,
    )?;
    let profile_local_id = format!("org-profile:{}", ctx.organization_id);
    let profile_doc = build_org_profile_doc(
        crypto,
        rng,
        ctx,
        &container,
        &profile_local_id,
        organization_profile_name,
        commit_ts_secs,
    )?;
    Ok(OrgMetaBundleSection {
        slot,
        container,
        meta_doc,
        profile_local_id,
        profile_doc,
    })
}

fn build_roster_section<C, R>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    roster_container_id: &str,
    policies: (&BuiltPrincipalPolicy, &BuiltPrincipalPolicy),
    roster_profile_nickname: Option<&str>,
    commit_ts_secs: i64,
) -> Result<RosterBundleSection, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (slot, container, meta_doc) = build_reserved_root_plan_and_meta(
        crypto,
        rng,
        ctx,
        roster_container_id,
        (ORG_ROSTER_PROFILES_SLOT_NAMESPACE, "Roster Profiles"),
        policies,
        commit_ts_secs,
    )?;
    let profile_local_id = format!("org-profile:{}:{}", ctx.organization_id, ctx.user_id);
    let profile_doc = build_roster_profile_doc(
        crypto,
        rng,
        ctx,
        &container,
        &profile_local_id,
        roster_profile_nickname,
        commit_ts_secs,
    )?;
    Ok(RosterBundleSection {
        slot,
        container_id: roster_container_id.to_owned(),
        container,
        meta_doc,
        profile_local_id,
        profile_doc,
    })
}

fn build_custom_system_containers<'a, C, R>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    root_container: &BuiltContainerPlan,
    admin_policy: &BuiltPrincipalPolicy,
    system_containers: &'a [ProvisionedSystemContainerSpec],
    commit_ts_secs: i64,
) -> Result<Vec<CustomSystemContainer<'a>>, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut custom_containers = Vec::with_capacity(system_containers.len());
    for spec in system_containers {
        let slot = derive_organization_system_slot(&spec.slot_namespace, ctx.organization_id)?;
        let cid = derive_system_container_id(&root_container.container_id, &slot);
        let plan =
            build_child_system_container_plan(rng, ctx, &cid, &slot, root_container, admin_policy)?;
        let (upd, vv) = build_container_metadata_loro_update(
            rng,
            &spec.name,
            spec.icon.as_deref(),
            commit_ts_secs,
        )?;
        let doc = build_provisioned_document(
            crypto,
            rng,
            ctx,
            &cid,
            &plan,
            &[root_container, &plan],
            &upd,
            vv,
        )?;
        custom_containers.push((plan, doc, spec));
    }
    Ok(custom_containers)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_founding_organization_bundle<'a, C, R>(
    crypto: &C,
    rng: &mut R,
    checkpoints: &RecipientCheckpoints,
    ctx: &RegistrationAuthorContext<'_>,
    root_container_id: &str,
    org_metadata_container_id: &str,
    organization_profile_name: Option<&str>,
    roster_profile_nickname: Option<&str>,
    system_containers: &'a [ProvisionedSystemContainerSpec],
    commit_ts_secs: i64,
) -> Result<FoundingOrgBundle<'a>, SyncError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    checkpoints.check_user(ctx.user_id, ctx.user_device_state_hash)?;
    let mut roster_container_id = random_uuid_v4(rng)?;
    while roster_container_id == root_container_id
        || roster_container_id == org_metadata_container_id
    {
        roster_container_id = random_uuid_v4(rng)?;
    }
    let (admin_policy, member_policy, org_policy) = build_founding_principal_policies(
        rng,
        ctx,
        root_container_id,
        org_metadata_container_id,
        &roster_container_id,
    )?;

    let root_container = build_root_container_plan(
        rng,
        ctx,
        root_container_id,
        root_container_id,
        None,
        &admin_policy,
        None,
    )?;
    let (root_meta_upd, root_meta_vv) =
        build_container_metadata_loro_update(rng, "/", None, commit_ts_secs)?;
    let root_meta_doc = build_provisioned_document(
        crypto,
        rng,
        ctx,
        root_container_id,
        &root_container,
        &[&root_container],
        &root_meta_upd,
        root_meta_vv,
    )?;

    let org_meta = build_org_meta_section(
        crypto,
        rng,
        ctx,
        org_metadata_container_id,
        (&admin_policy, &member_policy),
        organization_profile_name,
        commit_ts_secs,
    )?;
    let roster = build_roster_section(
        crypto,
        rng,
        ctx,
        &roster_container_id,
        (&admin_policy, &member_policy),
        roster_profile_nickname,
        commit_ts_secs,
    )?;
    let custom_containers = build_custom_system_containers(
        crypto,
        rng,
        ctx,
        &root_container,
        &admin_policy,
        system_containers,
        commit_ts_secs,
    )?;

    Ok(FoundingOrgBundle {
        admin_policy,
        member_policy,
        org_policy,
        root_container,
        root_meta_doc,
        org_meta_slot: org_meta.slot,
        org_meta_container: org_meta.container,
        org_meta_doc: org_meta.meta_doc,
        org_profile_local_id: org_meta.profile_local_id,
        org_profile_doc: org_meta.profile_doc,
        roster_slot: roster.slot,
        roster_container_id: roster.container_id,
        roster_container: roster.container,
        roster_meta_doc: roster.meta_doc,
        roster_profile_local_id: roster.profile_local_id,
        roster_profile_doc: roster.profile_doc,
        custom_containers,
    })
}

fn build_org_profile_doc<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    org_meta_container: &BuiltContainerPlan,
    local_id: &str,
    org_profile_name: Option<&str>,
    commit_ts_secs: i64,
) -> Result<BuiltSeededDocument, SyncError> {
    let doc_id = derive_stable_document_id(local_id);
    let mut fields = tearleads_core::canonical::StringMap::new();
    let _ = fields.insert(
        "name".to_owned(),
        Some(org_profile_name.unwrap_or("Personal Org").to_owned()),
    );
    let (upd, vv) =
        build_structured_profile_loro_update(rng, "organization_profile", &fields, commit_ts_secs)?;
    build_provisioned_document(
        crypto,
        rng,
        ctx,
        &doc_id,
        org_meta_container,
        &[org_meta_container],
        &upd,
        vv,
    )
}

fn build_roster_profile_doc<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    ctx: &RegistrationAuthorContext<'_>,
    roster_container: &BuiltContainerPlan,
    local_id: &str,
    nickname: Option<&str>,
    commit_ts_secs: i64,
) -> Result<BuiltSeededDocument, SyncError> {
    let doc_id = derive_stable_document_id(local_id);
    let mut fields = tearleads_core::canonical::StringMap::new();
    let _ = fields.insert(
        "encapsulationPublicKey".to_owned(),
        Some(encode_canonical_base64(ctx.root_recovery_public_key)),
    );
    let _ = fields.insert("isSelf".to_owned(), Some("1".to_owned()));
    let _ = fields.insert("userId".to_owned(), Some(ctx.user_id.to_owned()));
    if let Some(name) = nickname.map(str::trim).filter(|s| !s.is_empty()) {
        let _ = fields.insert("nickname".to_owned(), Some(name.to_owned()));
    }
    let (upd, vv) = build_structured_profile_loro_update(rng, "contact", &fields, commit_ts_secs)?;
    build_provisioned_document(
        crypto,
        rng,
        ctx,
        &doc_id,
        roster_container,
        &[roster_container],
        &upd,
        vv,
    )
}
