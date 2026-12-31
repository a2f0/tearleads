//! Verifies the signed event that deleted a folder, with the path that it names.

use serde_json::Value;
use tearleads_core::keying::container::access::{AccessEventBody, verify_signed_access_event};
use tearleads_core::keying::container::grants::verify_container_delete_event;
use tearleads_core::keying::{Obligations, read_artifacts};

use super::super::{SyncError, artifact_from_json, hex_lower, verify_obligations};
use super::projection_replay::VerificationMemo;
use super::projection_verify::parse::{
    DeletionProjectionWire, ManifestBundleSliceWire, ProjectionVerifyTrust,
};
use super::projection_verify::{resolve_signer_pk, verify_served_path};
use crate::sync::runner::executor_authz::{
    build_optional_policies, extract_verified_container_path_json,
};

/// Verifies the folders on the path of `projection`, and that an admin of the last one
/// signed its deletion there. Returns the ID of that admin.
///
/// # Errors
/// Returns [`SyncError`] if a state, the event or a signature is not valid.
pub(super) fn verify_container_deletion(
    projection: DeletionProjectionWire<'_>,
    trust: ProjectionVerifyTrust<'_>,
    memo: &mut VerificationMemo,
) -> Result<String, SyncError> {
    let _ = verify_served_path(
        projection.as_container_projection(),
        ManifestBundleSliceWire::empty(),
        trust,
        memo,
    )?;
    let parts = projection.parse_deletion_parts()?;
    let signer_key = resolve_signer_pk(parts.event, trust.signer_public_keys)?;
    let event_art = artifact_from_json(parts.event.as_raw())?;
    let body_art = artifact_from_json(parts.body.as_raw())?;
    let mut obligations = Obligations::new();
    let event_hash = read_artifacts(
        [(Some(&body_art), "body"), (Some(&event_art), "event")],
        |[body, event]| {
            let body = AccessEventBody::Value(body);
            verify_signed_access_event(body, event, signer_key, &mut obligations)
                .map(|verified| hex_lower(&verified.event_hash))
        },
    )??;
    verify_obligations(&obligations)?;
    let evidence = artifact_from_json(&crate::json_obj! {
        "event": crate::json_obj! { "eventHash": event_hash, "event": parts.event.as_raw() },
        "authorizingContainerPath": extract_verified_container_path_json(
            crate::sync::runner::parse::VerifiedPathProjectionRef::from_verified(
                projection.as_raw(),
            ),
        )?,
        "expectedContainerId": parts.container_id,
        "principalPolicies": build_optional_policies(trust.group_policies).unwrap_or(Value::Null),
    })?;
    read_artifacts(
        [(Some(&body_art), "body"), (Some(&evidence), "evidence")],
        |[body, evidence]| verify_container_delete_event(body, evidence),
    )??;
    parts
        .event
        .signer_user_id("container deletion event")
        .map(str::to_owned)
}
