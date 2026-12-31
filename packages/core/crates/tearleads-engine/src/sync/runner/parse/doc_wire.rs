//! Wire request payload builders for document creation in [`super::super::executor_doc_ops`].

use serde_json::Value;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::mutations::author::{DerivedAccessManifestResult, SignedAccessEventResult};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::runner::executor_doc_ops::SignedDocumentCreatePlan;

/// Inputs for assembling a `POST /documents` create request wire payload.
pub(crate) struct CreatePlanAssemblyInput<'a> {
    pub(crate) document_id: String,
    pub(crate) document_dek: Zeroizing<[u8; 32]>,
    pub(crate) commitment: &'a str,
    pub(crate) target_hash: String,
    pub(crate) envelope_json: &'a Value,
    pub(crate) body: &'a Value,
    pub(crate) signed: &'a SignedAccessEventResult,
    pub(crate) derived: &'a DerivedAccessManifestResult,
    pub(crate) signed_bundle: &'a Value,
    pub(crate) target_path_refs: &'a [Value],
}

/// Builds the wire JSON for an initial epoch-1 document `contentKeyBundle`.
#[must_use]
pub(crate) fn build_initial_content_key_bundle_json(
    commitment: &str,
    manifest_hash: &str,
    signed_bundle: &Value,
    target_hash: &str,
    envelope_json: &Value,
) -> Value {
    crate::json_obj! {
        "contentKeyCommitment": commitment,
        "contentKeyEpoch": 1,
        "linkSetManifestHash": manifest_hash,
        "predecessorBridge": Value::Null,
        "sealedKeyring": Value::Null,
        "signedBundle": signed_bundle,
        "targetHash": target_hash,
        "targets": crate::json_arr![envelope_json],
    }
}

/// Assembles the served manifest bundle and `POST /documents` request JSON from
/// signed create artifacts.
pub(crate) fn assemble_create_plan_request(
    input: CreatePlanAssemblyInput<'_>,
) -> Result<SignedDocumentCreatePlan, SyncError> {
    let manifest_bundle = crate::json_obj! {
        "event": crate::json_obj! {
            "body": input.body,
            "event": &input.signed.event,
            "eventHash": &input.signed.event_hash,
        },
        "manifest": &input.derived.manifest,
        "manifestHash": &input.derived.manifest_hash,
        "state": &input.derived.state,
    };
    let served_bundle = to_served_access_manifest_bundle(&manifest_bundle)?;
    let bundle_digest = compute_access_manifest_bundle_digest(&served_bundle)?;
    let content_key_bundle = build_initial_content_key_bundle_json(
        input.commitment,
        &input.derived.manifest_hash,
        input.signed_bundle,
        &input.target_hash,
        input.envelope_json,
    );
    let request = crate::json_obj! {
        "body": input.body,
        "event": &input.signed.event,
        "expectedManifestHash": &input.derived.manifest_hash,
        "targetContainerPathRefs": input.target_path_refs,
        "contentKeyBundle": content_key_bundle,
    };
    Ok(SignedDocumentCreatePlan {
        document_id: input.document_id,
        document_dek: input.document_dek,
        event_hash: input.signed.event_hash.clone(),
        manifest_hash: input.derived.manifest_hash.clone(),
        target_hash: input.target_hash,
        bundle_digest,
        served_bundle,
        request,
    })
}
