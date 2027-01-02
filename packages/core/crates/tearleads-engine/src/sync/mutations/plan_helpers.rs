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

/// Sorts `values` canonically by the named string fields, joined with `:`.
pub(super) fn sorted_by_fields(mut values: Vec<Value>, fields: &[&str]) -> Vec<Value> {
    let key = |value: &Value| {
        let parts = fields.iter().map(|field| value.get(field)?.as_str());
        let parts: Vec<&str> = parts.map(Option::unwrap_or_default).collect();
        parts.join(":")
    };
    tearleads_core::canonical::sort_stable_by(&mut values, |a, b| {
        compare_canonical_strings(&key(a), &key(b))
    });
    values
}

pub(super) fn sort_grants_and_heads(
    grants: Vec<Value>,
    principal_heads: Vec<Value>,
    user_heads: Vec<Value>,
) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
    (
        sorted_by_fields(grants, &["subjectType", "subjectId"]),
        sorted_by_fields(principal_heads, &["principalType", "principalId"]),
        sorted_by_fields(user_heads, &["userId"]),
    )
}

/// `grants` without those of one user or group.
pub(super) fn without_grants_of(
    mut grants: Vec<Value>,
    subject_type: &str,
    subject_id: &str,
) -> Vec<Value> {
    grants.retain(|grant| {
        grant.get("subjectType").and_then(Value::as_str) != Some(subject_type)
            || grant.get("subjectId").and_then(Value::as_str) != Some(subject_id)
    });
    grants
}

/// `heads` without that of the group `group_id`.
pub(super) fn without_group_head(mut heads: Vec<Value>, group_id: &str) -> Vec<Value> {
    heads.retain(|head| {
        head.get("principalType").and_then(Value::as_str) != Some("group")
            || head.get("principalId").and_then(Value::as_str) != Some(group_id)
    });
    heads
}

/// The object `base` with the fields of the object `more`.
pub(super) fn with_fields(mut base: Value, more: Value) -> Value {
    if let (Value::Object(base), Value::Object(more)) = (&mut base, more) {
        base.extend(more);
    }
    base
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
