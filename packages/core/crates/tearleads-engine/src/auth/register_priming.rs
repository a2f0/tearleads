//! Self-authored writer-projection priming for freshly provisioned organizations
//! (`POST /auth/register` and `POST /organizations`), matching the TS
//! `primeContainerWriterProjection` / `primeDocumentWriterProjection` fast path
//! so initial reads and writes reuse locally authored projections without cold
//! `POST /containers/writer-projections/query` or
//! `POST /documents/writer-projections/query` round trips.

use serde_json::Value;
use zeroize::Zeroizing;

use super::register::FoundingOrgBundle;
use super::register_containers::{BuiltContainerPlan, first_container_state};
use super::register_documents::BuiltSeededDocument;
use super::register_policies::BuiltPrincipalPolicy;
use crate::sync::SyncError;
use crate::sync::crypto_kek_wrap::derive_principal_recipient_key_epoch_id;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
};
use crate::sync::mutations::author::{
    GroupPrincipalPolicyRef, derive_container_manifest_from_state,
    derive_document_link_set_manifest_from_state,
};
use crate::sync::mutations::plan_helpers::{SpeculativeKekLevelInput, build_speculative_kek_level};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::{json_arr, json_obj};

/// Primed container/document writer projections and KEKs authored locally during
/// `POST /auth/register` or `POST /organizations`.
#[derive(Clone, Default)]
pub struct PrimedBootstrapProjections {
    /// `(containerId, ContainerWriterProjection)` entries.
    pub container_projections: Vec<(String, Value)>,
    /// `(documentId, DocumentWriterProjection)` entries.
    pub document_projections: Vec<(String, Value)>,
    /// `(containerKeyEpochId, containerKek)` entries (zeroized on drop).
    pub known_keks: Vec<(String, Zeroizing<[u8; 32]>)>,
    /// Verified founding group principal policies (`Admins`, `Members`).
    pub group_policies: Vec<GroupPrincipalPolicyRef>,
    /// `(groupKeyEpochId, mlKemSecretKey)` entries (zeroized on drop).
    pub group_secret_keys: Vec<(String, Zeroizing<Vec<u8>>)>,
}

tearleads_core::debug_fields! { |it| PrimedBootstrapProjections {
    container_projections = it.container_projections.len(),
    document_projections = it.document_projections.len(), known_keks = it.known_keks.len(),
    group_policies = it.group_policies.len(), group_secret_keys = it.group_secret_keys.len()
} }

impl PrimedBootstrapProjections {
    /// Installs all primed container/document projections, group policies, and KEKs into `exec`.
    pub fn apply_to_executor(&self, exec: &mut DefaultSyncLaneExecutor) {
        for policy in &self.group_policies {
            exec.register_group_policy(policy.clone());
        }
        for (epoch_id, sk) in &self.group_secret_keys {
            let _ = exec
                .caller_keys_mut()
                .group_secret_keys_by_epoch_id
                .insert(epoch_id.clone(), sk.clone());
        }
        for (epoch_id, kek) in &self.known_keks {
            let _ = exec
                .known_container_keks_mut()
                .insert(epoch_id.clone(), kek.clone());
        }
        for (cid, proj) in &self.container_projections {
            exec.prime_verified_container_projection(cid.clone(), proj.clone());
        }
        for (did, proj) in &self.document_projections {
            exec.prime_verified_doc_projection(did.clone(), proj.clone());
        }
    }

    /// Seeds `held` with all locally authored manifest bundles and KEK levels
    /// from the primed bootstrap projections so later projection queries send
    /// compact `knownCitations`.
    pub fn apply_to_held_citations(&self, held: &mut HeldProjectionCitations) {
        for (_, proj) in &self.container_projections {
            cache_verified_container_projection(
                held,
                crate::sync::executor::VerifiedContainerProjectionRef::from_verified(proj),
            );
        }
        for (_, proj) in &self.document_projections {
            cache_verified_document_projection(
                held,
                crate::sync::executor::VerifiedDocumentHeadRef::from_verified(proj),
            );
        }
    }
}

fn push_primed_group_policy(
    out: &mut PrimedBootstrapProjections,
    policy: &BuiltPrincipalPolicy,
) -> Result<(), SyncError> {
    let user_id = policy
        .part("state")?
        .get("signerUserId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("built principal policy missing signerUserId"))?;
    out.group_policies.push(GroupPrincipalPolicyRef {
        principal_id: policy.head.principal_id.clone(),
        version: policy.head.version,
        key_epoch: policy.head.key_epoch,
        state_hash: policy.head.state_hash.clone(),
        key_fingerprint: policy.head.key_fingerprint.clone(),
        encapsulation_public_key_b64: policy.encapsulation_public_key_b64.clone(),
        member_user_ids: vec![user_id.to_owned()],
        // The only member is the own user, whom nobody has to name.
        member_identities: tearleads_core::canonical::StringMap::new(),
        historical_heads: Vec::new(),
    });
    let epoch_id = derive_principal_recipient_key_epoch_id(
        "group",
        &policy.head.principal_id,
        policy.head.key_epoch,
        &policy.head.state_hash,
    );
    out.group_secret_keys
        .push((epoch_id, policy.secret_key.clone()));
    Ok(())
}

fn empty_policy_evidence() -> Value {
    json_obj! {
        "organization": Value::Null,
        "organizationPayloads": json_arr![],
        "groups": json_arr![],
    }
}

/// The field `name` of a request that this install has just built.
fn part<'a>(request: &'a Value, name: &str) -> Result<&'a Value, SyncError> {
    request
        .get(name)
        .ok_or_else(|| SyncError::Protocol(format!("built create request has no {name}")))
}

fn text_part<'a>(request: &'a Value, name: &str) -> Result<&'a str, SyncError> {
    part(request, name)?
        .as_str()
        .ok_or_else(|| SyncError::Protocol(format!("built create request has no text {name}")))
}

#[inline(never)]
fn build_container_bundle_and_kek(
    organization_id: &str,
    plan: &BuiltContainerPlan,
    parent_key_epoch_id: Option<&str>,
) -> Result<(Value, Value), SyncError> {
    let request = &plan.request_json;
    let (body, key_epoch) = (part(request, "body")?, part(request, "keyEpoch")?);
    let wraps = part(request, "wraps")?
        .as_array()
        .ok_or_else(|| SyncError::protocol("built create request has no list of wraps"))?;
    let event_hash = text_part(key_epoch, "createdByEventHash")?;
    let first_state = first_container_state(organization_id, &plan.container_id, event_hash, body);
    let derived = derive_container_manifest_from_state(&first_state)?;
    let manifest_bundle = json_obj! {
        "event": json_obj! {
            "body": body,
            "event": part(request, "event")?,
            "eventHash": event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": &derived.manifest_hash,
        "state": derived.state,
    };
    let kek_level = build_speculative_kek_level(&SpeculativeKekLevelInput {
        container_id: &plan.container_id,
        manifest_hash: &derived.manifest_hash,
        key_epoch,
        key_epoch_num: 1,
        key_epoch_id: &plan.container_key_epoch_id,
        parent_key_epoch_id,
        keyring: None,
        wraps,
        history: &[],
    })?;
    Ok((manifest_bundle, kek_level))
}

#[inline(never)]
fn build_container_projection(
    organization_id: &str,
    plan: &BuiltContainerPlan,
    path: &[Value],
    keks: &[Value],
) -> Value {
    let metadata_doc_id = plan
        .request_json
        .get("body")
        .and_then(|b| b.get("metadataDocumentId"))
        .and_then(Value::as_str)
        .unwrap_or(&plan.container_id);
    json_obj! {
        "containerId": &plan.container_id,
        "organizationId": organization_id,
        "parentContainerId": &plan.parent_container_id,
        "metadataDocumentId": metadata_doc_id,
        "path": path,
        "containerKeks": keks,
        "policyEvidence": empty_policy_evidence(),
    }
}

#[inline(never)]
fn build_document_projection(
    organization_id: &str,
    doc: &BuiltSeededDocument,
    target_plan: &BuiltContainerPlan,
    target_container_projection: &Value,
) -> Result<Value, SyncError> {
    let request = &doc.base_create_json;
    let (body, event) = (part(request, "body")?, part(request, "event")?);
    let mut key_bundle = part(request, "contentKeyBundle")?.clone();
    let target_hash = text_part(&key_bundle, "targetHash")?.to_owned();
    if let Some(fields) = key_bundle.as_object_mut() {
        let _ = fields.insert(
            "documentId".to_owned(),
            Value::String(doc.document_id.clone()),
        );
    }
    let link_state = json_obj! {
        "version": 1,
        "documentId": &doc.document_id,
        "organizationId": organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &doc.event_hash,
        "linkedContainerIds": json_arr![&target_plan.container_id],
    };
    let derived = derive_document_link_set_manifest_from_state(&link_state)?;
    let doc_manifest = json_obj! {
        "event": json_obj! {
            "body": body,
            "event": event,
            "eventHash": &doc.event_hash,
        },
        "manifest": derived.manifest,
        "manifestHash": &derived.manifest_hash,
        "state": derived.state,
    };
    let target_path = target_container_projection
        .get("path")
        .cloned()
        .unwrap_or_else(|| json_arr![]);
    let document_kek_targets = json_obj! {
        "documentId": &doc.document_id,
        "documentKeyTargetHash": target_hash,
        "linkSetManifestHash": derived.manifest_hash,
        "linkedContainerKeyEpochIds": json_arr![&target_plan.container_key_epoch_id],
        "linkedContainerManifestHashes": json_arr![&target_plan.manifest_hash],
        "targets": json_arr![json_obj! {
            "containerId": &target_plan.container_id,
            "containerManifestHash": &target_plan.manifest_hash,
            "containerKeyEpochId": &target_plan.container_key_epoch_id,
            "containerKeyEpoch": 1,
        }],
    };
    Ok(json_obj! {
        "documentId": &doc.document_id,
        "documentManifest": doc_manifest,
        "documentManifestHistory": json_arr![],
        "documentContainerManifestHistory": json_arr![],
        "documentManifestContainerPaths": json_arr![target_path],
        "authorizingContainerPaths": json_arr![target_container_projection],
        "linkedContainerPublicPaths": json_arr![],
        "contentKeyBundle": key_bundle,
        "documentKekTargets": document_kek_targets,
        "policyEvidence": empty_policy_evidence(),
    })
}

fn prime_container_with_docs(
    out: &mut PrimedBootstrapProjections,
    organization_id: &str,
    plan: &BuiltContainerPlan,
    path: &[Value],
    keks: &[Value],
    docs: &[&BuiltSeededDocument],
) -> Result<(), SyncError> {
    let proj = build_container_projection(organization_id, plan, path, keks);
    out.known_keks.push((
        plan.container_key_epoch_id.clone(),
        plan.container_kek.clone(),
    ));
    out.container_projections
        .push((plan.container_id.clone(), proj.clone()));
    for doc in docs {
        out.document_projections.push((
            doc.document_id.clone(),
            build_document_projection(organization_id, doc, plan, &proj)?,
        ));
    }
    Ok(())
}

/// Builds primed container/document writer projections and KEKs for every
/// container and seeded document in a freshly provisioned [`FoundingOrgBundle`].
pub(super) fn build_primed_bootstrap_projections(
    organization_id: &str,
    bundle: &FoundingOrgBundle<'_>,
) -> Result<PrimedBootstrapProjections, SyncError> {
    let mut out = PrimedBootstrapProjections::default();
    push_primed_group_policy(&mut out, &bundle.admin_policy)?;
    push_primed_group_policy(&mut out, &bundle.member_policy)?;

    let root = &bundle.root_container;
    let (root_bundle, root_kek) = build_container_bundle_and_kek(organization_id, root, None)?;
    let system = [
        (
            &bundle.org_meta_container,
            [&bundle.org_meta_doc, &bundle.org_profile_doc],
        ),
        (
            &bundle.roster_container,
            [&bundle.roster_meta_doc, &bundle.roster_profile_doc],
        ),
    ];
    let (path, keks) = (
        std::slice::from_ref(&root_bundle),
        std::slice::from_ref(&root_kek),
    );
    prime_container_with_docs(
        &mut out,
        organization_id,
        root,
        path,
        keks,
        &[&bundle.root_meta_doc],
    )?;
    for (plan, docs) in system {
        let (manifest, kek) = build_container_bundle_and_kek(organization_id, plan, None)?;
        prime_container_with_docs(&mut out, organization_id, plan, &[manifest], &[kek], &docs)?;
    }

    for (plan, meta_doc, _) in &bundle.custom_containers {
        let (child_bundle, child_kek) = build_container_bundle_and_kek(
            organization_id,
            plan,
            Some(&root.container_key_epoch_id),
        )?;
        prime_container_with_docs(
            &mut out,
            organization_id,
            plan,
            &[root_bundle.clone(), child_bundle],
            &[root_kek.clone(), child_kek],
            &[meta_doc],
        )?;
    }

    Ok(out)
}
