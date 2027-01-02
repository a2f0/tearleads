//! Founding organization bundle builder (policies, containers, metadata, and
//! profile documents) shared by user registration and organization creation.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;

use super::register_containers::{BuiltContainerPlan, FoundingContainer, build_container_plan};
use super::register_documents::{
    BuiltSeededDocument, SeededDocumentInput, build_container_metadata_loro_update,
    build_provisioned_document, build_structured_profile_loro_update,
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
    /// The founding policies, in the order in which they are stored.
    pub(super) const fn policies(&self) -> [&BuiltPrincipalPolicy; 3] {
        [&self.admin_policy, &self.member_policy, &self.org_policy]
    }

    /// Adds to `committed` the first updates of the custom containers that `answer` names.
    pub(super) fn add_committed_container_updates(
        &self,
        answer: &Value,
        committed: &mut StringSet,
    ) {
        let created = answer.get("systemContainers").and_then(Value::as_array);
        let created: StringSet = created
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.pointer("/container/containerId")?.as_str())
            .collect();
        for (plan, meta_doc, _) in &self.custom_containers {
            if created.contains(plan.container_id.as_str()) {
                let _ = committed.insert(meta_doc.seed_update_id.clone());
            }
        }
    }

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

struct ReservedRootSection {
    slot: String,
    container: BuiltContainerPlan,
    meta_doc: BuiltSeededDocument,
    profile_local_id: String,
    profile_doc: BuiltSeededDocument,
}

struct ReservedRootSpec<'a> {
    container_id: &'a str,
    slot_namespace: &'a str,
    display_name: &'a str,
    profile_local_id: String,
    profile_kind: &'a str,
    profile_fields: tearleads_core::canonical::StringMap<Option<String>>,
    commit_ts_secs: i64,
}

#[inline]
fn build_single_container_doc<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    document_id: &str,
    container: &BuiltContainerPlan,
    initial: (&[u8], &str),
) -> Result<BuiltSeededDocument, SyncError> {
    build_provisioned_document(
        crypto,
        rng,
        ctx,
        &SeededDocumentInput {
            document_id,
            target_container: container,
            target_path_containers: &[container],
            initial_update: initial.0,
            snapshot_end_version: initial.1,
        },
    )
}

fn build_reserved_root_section<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    policies: (&BuiltPrincipalPolicy, &BuiltPrincipalPolicy),
    spec: ReservedRootSpec<'_>,
) -> Result<ReservedRootSection, SyncError> {
    let (admin_policy, member_policy) = policies;
    let slot = derive_organization_system_slot(spec.slot_namespace, ctx.organization_id)?;
    let new = FoundingContainer {
        container_id: spec.container_id,
        metadata_document_id: spec.container_id,
        system_slot: Some(&slot),
        parent: None,
        readers: Some(member_policy),
    };
    let container = build_container_plan(rng, ctx, &new, admin_policy)?;
    let (meta_upd, meta_vv) =
        build_container_metadata_loro_update(rng, spec.display_name, None, spec.commit_ts_secs)?;
    let meta_doc = build_single_container_doc(
        crypto,
        rng,
        ctx,
        spec.container_id,
        &container,
        (&meta_upd, &meta_vv),
    )?;
    let profile_doc_id = derive_stable_document_id(&spec.profile_local_id);
    let (profile_upd, profile_vv) = build_structured_profile_loro_update(
        rng,
        spec.profile_kind,
        &spec.profile_fields,
        spec.commit_ts_secs,
    )?;
    let profile_doc = build_single_container_doc(
        crypto,
        rng,
        ctx,
        &profile_doc_id,
        &container,
        (&profile_upd, &profile_vv),
    )?;
    Ok(ReservedRootSection {
        slot,
        container,
        meta_doc,
        profile_local_id: spec.profile_local_id,
        profile_doc,
    })
}

fn build_custom_system_containers<'a, C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    root_container: &BuiltContainerPlan,
    admin_policy: &BuiltPrincipalPolicy,
    system_containers: &'a [ProvisionedSystemContainerSpec],
    commit_ts_secs: i64,
) -> Result<Vec<CustomSystemContainer<'a>>, SyncError> {
    let mut custom_containers = Vec::with_capacity(system_containers.len());
    for spec in system_containers {
        let slot = derive_organization_system_slot(&spec.slot_namespace, ctx.organization_id)?;
        let cid = derive_system_container_id(&root_container.container_id, &slot);
        let new = FoundingContainer {
            container_id: &cid,
            metadata_document_id: &cid,
            system_slot: Some(&slot),
            parent: Some(root_container),
            readers: None,
        };
        let plan = build_container_plan(rng, ctx, &new, admin_policy)?;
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
            &SeededDocumentInput {
                document_id: &cid,
                target_container: &plan,
                target_path_containers: &[root_container, &plan],
                initial_update: &upd,
                snapshot_end_version: &vv,
            },
        )?;
        custom_containers.push((plan, doc, spec));
    }
    Ok(custom_containers)
}

pub(super) struct FoundingOrgSpec<'a, 's> {
    pub(super) root_container_id: &'a str,
    pub(super) org_metadata_container_id: &'a str,
    pub(super) organization_profile_name: Option<&'a str>,
    pub(super) roster_profile_nickname: Option<&'a str>,
    pub(super) system_containers: &'s [ProvisionedSystemContainerSpec],
    pub(super) now_ms: u64,
    /// What this device has verified of the founder's own devices, if anything.
    pub(super) checkpoints: RecipientCheckpoints,
}

impl FoundingOrgSpec<'_, '_> {
    /// When the founding documents say that they were written.
    fn commit_ts_secs(&self) -> i64 {
        i64::try_from(self.now_ms / 1_000).unwrap_or(0)
    }
}

pub(super) fn build_founding_organization_bundle<'s, C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    spec: &FoundingOrgSpec<'_, 's>,
) -> Result<FoundingOrgBundle<'s>, SyncError> {
    spec.checkpoints
        .check_user(ctx.user_id, ctx.user_device_state_hash)?;
    let mut roster_container_id = random_uuid_v4(rng)?;
    while roster_container_id == spec.root_container_id
        || roster_container_id == spec.org_metadata_container_id
    {
        roster_container_id = random_uuid_v4(rng)?;
    }
    let (admin_policy, member_policy, org_policy) = build_founding_principal_policies(
        rng,
        ctx,
        spec.root_container_id,
        spec.org_metadata_container_id,
        &roster_container_id,
    )?;

    let new = FoundingContainer {
        container_id: spec.root_container_id,
        metadata_document_id: spec.root_container_id,
        system_slot: None,
        parent: None,
        readers: None,
    };
    let root_container = build_container_plan(rng, ctx, &new, &admin_policy)?;
    let (root_upd, root_vv) =
        build_container_metadata_loro_update(rng, "/", None, spec.commit_ts_secs())?;
    let root_meta_doc = build_single_container_doc(
        crypto,
        rng,
        ctx,
        spec.root_container_id,
        &root_container,
        (&root_upd, &root_vv),
    )?;

    let policies = (&admin_policy, &member_policy);
    let org_meta =
        build_reserved_root_section(crypto, rng, ctx, policies, org_meta_section_spec(ctx, spec))?;
    let roster = build_reserved_root_section(
        crypto,
        rng,
        ctx,
        policies,
        roster_section_spec(ctx, &roster_container_id, spec),
    )?;
    let custom_containers = build_custom_system_containers(
        crypto,
        rng,
        ctx,
        &root_container,
        &admin_policy,
        spec.system_containers,
        spec.commit_ts_secs(),
    )?;

    let ReservedRootSection {
        slot: org_meta_slot,
        container: org_meta_container,
        meta_doc: org_meta_doc,
        profile_local_id: org_profile_local_id,
        profile_doc: org_profile_doc,
    } = org_meta;
    let ReservedRootSection {
        slot: roster_slot,
        container: roster_container,
        meta_doc: roster_meta_doc,
        profile_local_id: roster_profile_local_id,
        profile_doc: roster_profile_doc,
    } = roster;

    Ok(FoundingOrgBundle {
        admin_policy,
        member_policy,
        org_policy,
        root_container,
        root_meta_doc,
        org_meta_slot,
        org_meta_container,
        org_meta_doc,
        org_profile_local_id,
        org_profile_doc,
        roster_slot,
        roster_container_id,
        roster_container,
        roster_meta_doc,
        roster_profile_local_id,
        roster_profile_doc,
        custom_containers,
    })
}

fn org_meta_section_spec<'a>(
    ctx: &RegistrationAuthorContext<'_>,
    spec: &FoundingOrgSpec<'a, '_>,
) -> ReservedRootSpec<'a> {
    let mut profile_fields = tearleads_core::canonical::StringMap::new();
    let _ = profile_fields.insert(
        "name".to_owned(),
        Some(
            spec.organization_profile_name
                .unwrap_or("Personal Org")
                .to_owned(),
        ),
    );
    ReservedRootSpec {
        container_id: spec.org_metadata_container_id,
        slot_namespace: ORG_METADATA_SLOT_NAMESPACE,
        display_name: "Organization Metadata",
        profile_local_id: format!("org-profile:{}", ctx.organization_id),
        profile_kind: "organization_profile",
        profile_fields,
        commit_ts_secs: spec.commit_ts_secs(),
    }
}

fn roster_section_spec<'a>(
    ctx: &RegistrationAuthorContext<'_>,
    roster_container_id: &'a str,
    spec: &FoundingOrgSpec<'_, '_>,
) -> ReservedRootSpec<'a> {
    let mut profile_fields = tearleads_core::canonical::StringMap::new();
    let _ = profile_fields.insert(
        "encapsulationPublicKey".to_owned(),
        Some(encode_canonical_base64(ctx.root_recovery_public_key)),
    );
    let _ = profile_fields.insert("isSelf".to_owned(), Some("1".to_owned()));
    let _ = profile_fields.insert("userId".to_owned(), Some(ctx.user_id.to_owned()));
    if let Some(name) = spec
        .roster_profile_nickname
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = profile_fields.insert("nickname".to_owned(), Some(name.to_owned()));
    }
    ReservedRootSpec {
        container_id: roster_container_id,
        slot_namespace: ORG_ROSTER_PROFILES_SLOT_NAMESPACE,
        display_name: "Roster Profiles",
        profile_local_id: format!("org-profile:{}:{}", ctx.organization_id, ctx.user_id),
        profile_kind: "contact",
        profile_fields,
        commit_ts_secs: spec.commit_ts_secs(),
    }
}
