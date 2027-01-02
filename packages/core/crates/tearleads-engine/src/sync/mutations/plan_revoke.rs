//! Container `revoke` rotation plan builder (`revokeManifest.ts` parity).

use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::super::SyncError;
use super::plan_helpers::{read_projection_leaf_wire, without_grants_of, without_group_head};
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, Rotation, RotationEvent, RotationPlace,
};

/// Builds a signed `container.revoke` rotation plan removing `(subject_type, subject_id)`.
///
/// # Errors
/// Returns [`SyncError`] if author lacks `Admin`, grant is absent, KEK is unreachable,
/// or signing/wrapping fails.
pub fn build_container_revoke_plan<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    input: &ContainerRotationPlanInput<'_>,
    subject_type: &str,
    subject_id: &str,
) -> Result<ContainerRotationPlan, SyncError> {
    let source = input.source();
    let leaf = read_projection_leaf_wire(source)?;
    input.assert_author_access(source, ContainerAccessLevel::Admin)?;
    let grants = leaf.direct_grants_json();
    let grants_before = grants.len();
    let direct_grants = without_grants_of(grants, subject_type, subject_id);
    if direct_grants.len() == grants_before {
        return Err(SyncError::Protocol(format!(
            "cannot revoke missing {subject_type} grant {subject_id} on container {}",
            leaf.container_id
        )));
    }
    let unwrapped = input.unwrap_path(crypto, source, input.known_keks)?;
    let mut principal_heads = leaf.referenced_principal_heads_json();
    if subject_type == "group" {
        principal_heads = without_group_head(principal_heads, subject_id);
    }
    Rotation {
        input,
        leaf: &leaf,
        event: RotationEvent::Revoke {
            subject_type,
            subject_id,
        },
        place: RotationPlace::unchanged(&leaf)?,
        unwrapped_keks: &unwrapped,
        direct_grants,
        principal_heads,
    }
    .plan(crypto, rng)
}
