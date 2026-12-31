//! Shared KEK minting and canonical grant/head sorters for container mutation
//! planners, re-exporting typed wire readers from [`super::codec`].

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use super::author::{ContainerDirectGrantInput, GroupPrincipalPolicyRef};
pub(super) use super::codec::plan_parse::{ParentTarget, read_projection_leaf_wire};
pub(crate) use super::codec::plan_parse::{ProjectionLeaf, read_projection_leaf};
pub(super) use super::codec::plan_wire::sort_container_wraps_canonically;
pub(crate) use super::codec::plan_wire::{SpeculativeKekLevelInput, build_speculative_kek_level};

pub(super) fn sort_grants_and_heads(
    mut grants: Vec<Value>,
    mut principal_heads: Vec<Value>,
    mut user_heads: Vec<Value>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    tearleads_core::canonical::sort_stable_by(&mut grants, |a, b| {
        let ka = format!(
            "{}:{}",
            a.get("subjectType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            a.get("subjectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        let kb = format!(
            "{}:{}",
            b.get("subjectType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            b.get("subjectId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        compare_canonical_strings(&ka, &kb)
    });
    tearleads_core::canonical::sort_stable_by(&mut principal_heads, |a, b| {
        let ka = format!(
            "{}:{}",
            a.get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            a.get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        let kb = format!(
            "{}:{}",
            b.get("principalType")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            b.get("principalId")
                .and_then(Value::as_str)
                .unwrap_or_default()
        );
        compare_canonical_strings(&ka, &kb)
    });
    tearleads_core::canonical::sort_stable_by(&mut user_heads, |a, b| {
        compare_canonical_strings(
            a.get("userId").and_then(Value::as_str).unwrap_or_default(),
            b.get("userId").and_then(Value::as_str).unwrap_or_default(),
        )
    });
    (grants, principal_heads, user_heads)
}

pub(super) fn mint_epoch_one_kek<R: RngPort + ?Sized>(
    rng: &mut R,
    container_id: &str,
) -> Result<(Zeroizing<[u8; 32]>, String, String), SyncError> {
    let mut kek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *kek)?;
    let pair = derive_container_kek_wrapping_key_pair(container_id, &kek)?;
    let pk_b64 = encode_canonical_base64(&pair.public_key);
    let epoch_id = compute_container_kek_material_id(container_id, 1, &kek)?;
    Ok((kek, epoch_id, pk_b64))
}

#[allow(clippy::type_complexity)]
pub(super) fn initial_group_grant_lists<'a>(
    grants: &[(&'a GroupPrincipalPolicyRef, &'a str)],
) -> (
    Vec<Value>,
    Vec<Value>,
    Vec<Value>,
    Vec<&'a GroupPrincipalPolicyRef>,
) {
    let mut grants_raw = Vec::new();
    let mut principal_heads_raw = Vec::new();
    let mut extra_policies = Vec::new();
    for &(pol, level) in grants {
        grants_raw.push(
            ContainerDirectGrantInput {
                subject_type: "group".to_owned(),
                subject_id: pol.principal_id.clone(),
                access_level: level.to_owned(),
            }
            .to_json(),
        );
        principal_heads_raw.push(pol.referenced_principal_head_json());
        extra_policies.push(pol);
    }
    let (direct_grants, principal_heads, user_heads) =
        sort_grants_and_heads(grants_raw, principal_heads_raw, Vec::new());
    (direct_grants, principal_heads, user_heads, extra_policies)
}
