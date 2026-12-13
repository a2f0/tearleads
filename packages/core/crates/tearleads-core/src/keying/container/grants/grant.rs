//! A container's direct grants and the heads they cite:
//! `normalizeContainerDirectGrant(s)`, `computeContainerDirectGrantRoot`,
//! `normalizeContainerGrantPrincipalHead(s)`, and the checks that hold a
//! container's cited heads to its grants.

use crate::canonical::KeyingHashDomain;
use crate::keying::container::access::{
    ReferencedPrincipalHead, normalize_referenced_principal_head,
    normalize_referenced_principal_heads,
};
use crate::keying::device::head::ReferencedUserDeviceHead;
use crate::keying::enums::{
    ContainerAccessLevel, ContainerGrantSubjectType, ManagedPrincipalKind,
    normalize_container_access_level, normalize_container_grant_subject_type,
};
use crate::keying::reader::{SortKey, assert_exact_keys, read_string};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
    refuse_error,
};

const GRANT: &str = "container direct grant";
/// What the serializer of `@tearleads/crypto` names a value by. The
/// TypeScript normalized referenced principal heads through the core, whose
/// answer is canonical JSON, so a head with an id that is not well-formed
/// Unicode was refused there, in the serializer's words.
const ANSWER: &str = "payload";
const GROUPS_ONLY: &str = "container grants may reference only group principal heads";

/// `containerAccessLevelRank`: how much a level allows, from 1 for `read` to
/// 3 for `admin`.
#[must_use]
pub const fn container_access_level_rank(level: ContainerAccessLevel) -> u8 {
    match level {
        ContainerAccessLevel::Admin => 3,
        ContainerAccessLevel::Write => 2,
        ContainerAccessLevel::Read => 1,
    }
}

/// What a container grants one user or group directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerDirectGrant<'t> {
    /// How much the grant allows.
    pub access_level: ContainerAccessLevel,
    /// The user or group.
    pub subject_id: JsString<'t>,
    /// Whether the subject is a user or a group.
    pub subject_type: ContainerGrantSubjectType,
}

/// `<subjectType>:<subjectId>`: what grants are ordered and held unique by,
/// and what a group grant's principal head is found by.
pub(super) fn subject_key(subject_type: &str, subject_id: JsString<'_>) -> SortKey {
    SortKey::from(subject_type).then(":").then(subject_id)
}

impl<'t> ContainerDirectGrant<'t> {
    /// `normalizeContainerDirectGrant`: the grant `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a grant requires, in
    /// the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(value, &["accessLevel", "subjectId", "subjectType"], GRANT)?;
        Ok(Self {
            access_level: normalize_container_access_level(record.get("accessLevel"), GRANT)?,
            subject_id: read_string(record, "subjectId", GRANT)?,
            subject_type: normalize_container_grant_subject_type(record.get("subjectType"), GRANT)?,
        })
    }

    /// `containerDirectGrantKey`.
    #[must_use]
    pub fn key(&self) -> SortKey {
        subject_key(self.subject_type.as_str(), self.subject_id)
    }

    /// The grant as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("accessLevel", self.access_level.as_str().into()),
            ("subjectId", self.subject_id.into()),
            ("subjectType", self.subject_type.as_str().into()),
        ])
    }
}

/// Puts values a reader returned in the canonical order of `keys`, which
/// holds the key of each.
///
/// # Errors
///
/// `duplicate_entry`, with `duplicate` as its message, if two share a key.
pub(in crate::keying::container) fn sort_unique<T>(
    values: Vec<T>,
    keys: Vec<SortKey>,
    duplicate: &str,
) -> KeyingResult<Vec<T>> {
    let mut order: Vec<(SortKey, usize)> = keys.into_iter().zip(0..).collect();
    crate::canonical::sort_stable(&mut order);
    let repeats = order
        .windows(2)
        .any(|pair| matches!(pair, [left, right] if left.0 == right.0));
    if repeats {
        return refuse(KeyingVerificationCode::DuplicateEntry, duplicate);
    }
    let mut values: Vec<Option<T>> = values.into_iter().map(Some).collect();
    Ok(order
        .into_iter()
        .filter_map(|(_, index)| values.get_mut(index).and_then(Option::take))
        .collect())
}

/// Puts normalized grants in the canonical order of their keys.
///
/// # Errors
///
/// `duplicate_entry` if two grants are to one subject.
pub(super) fn sort_grants(
    grants: Vec<ContainerDirectGrant<'_>>,
) -> KeyingResult<Vec<ContainerDirectGrant<'_>>> {
    let keys = grants.iter().map(ContainerDirectGrant::key).collect();
    sort_unique(grants, keys, "container direct grants contains a duplicate")
}

/// `normalizeContainerDirectGrants`: every grant of `values`, in the
/// canonical order of their keys.
///
/// # Errors
///
/// The first refusal a grant gets, in the order of `values`; then
/// `duplicate_entry` if two grants are to one subject.
pub fn normalize_container_direct_grants<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
) -> KeyingResult<Vec<ContainerDirectGrant<'t>>> {
    sort_grants(
        values
            .into_iter()
            .map(ContainerDirectGrant::normalize)
            .collect::<KeyingResult<_>>()?,
    )
}

/// The hash of normalized grants, in their canonical order.
///
/// # Errors
///
/// The serializer's refusal of a subject that is not well-formed Unicode.
pub fn direct_grant_root(grants: &[ContainerDirectGrant<'_>]) -> KeyingResult<[u8; 32]> {
    domain_hash(
        KeyingHashDomain::ContainerAccessDirectGrants,
        Draft::Array(grants.iter().map(ContainerDirectGrant::draft).collect()),
    )
}

/// `computeContainerDirectGrantRoot`: the hash a container access manifest
/// commits to as its `grantRoot`.
///
/// # Errors
///
/// As [`normalize_container_direct_grants`] and [`direct_grant_root`]. A
/// value that is no array is a plain error, as it was a `TypeError`.
pub fn container_direct_grant_root(grants: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let Some(grants) = grants.as_array() else {
        return refuse_error("container direct grants must be an array");
    };
    direct_grant_root(&normalize_container_direct_grants(grants.iter())?)
}

fn group_only(head: &ReferencedPrincipalHead<'_>) -> KeyingResult<()> {
    if head.principal_type != ManagedPrincipalKind::Group {
        return refuse(KeyingVerificationCode::InvalidShape, GROUPS_ONLY);
    }
    Ok(())
}

/// `normalizeContainerGrantPrincipalHead`: a referenced principal head of a
/// group.
///
/// # Errors
///
/// As [`normalize_referenced_principal_head`], then `invalid_shape` for the
/// head of an organization.
pub fn normalize_container_grant_principal_head(
    value: JsValue<'_>,
) -> KeyingResult<ReferencedPrincipalHead<'_>> {
    let head = normalize_referenced_principal_head(value)?;
    head.draft().guard(ANSWER)?;
    group_only(&head)?;
    Ok(head)
}

/// Holds normalized heads to groups, as a container cites no other principal.
///
/// # Errors
///
/// The serializer's refusal of an id that is not well-formed Unicode, then
/// `invalid_shape` if a head is an organization's.
pub(super) fn groups_only(
    heads: Vec<ReferencedPrincipalHead<'_>>,
) -> KeyingResult<Vec<ReferencedPrincipalHead<'_>>> {
    Draft::Array(heads.iter().map(ReferencedPrincipalHead::draft).collect()).guard(ANSWER)?;
    heads.iter().try_for_each(group_only)?;
    Ok(heads)
}

/// `normalizeContainerGrantPrincipalHeads`: referenced principal heads, all
/// of groups, in canonical order.
///
/// # Errors
///
/// As [`normalize_referenced_principal_heads`], then `invalid_shape` if a
/// head is an organization's.
pub fn normalize_container_grant_principal_heads<'t>(
    values: impl IntoIterator<Item = JsValue<'t>>,
) -> KeyingResult<Vec<ReferencedPrincipalHead<'t>>> {
    groups_only(normalize_referenced_principal_heads(values)?)
}

fn missing<T>(message: &str) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

/// Whether every key of `wanted` is one of `held`, which is sorted.
fn all_held(wanted: &[SortKey], held: &[SortKey]) -> bool {
    wanted.iter().all(|key| held.binary_search(key).is_ok())
}

/// `assertReferencedPrincipalHeadsMatchDirectGrants` and
/// `assertReferencedUserDeviceHeadsMatchDirectGrants`: a container cites the
/// head of exactly the groups and the users it grants to. All three lists are
/// normalized, so each is in the order of its keys.
///
/// # Errors
///
/// `missing_dependency` for a group grant without its head, a principal head
/// without its grant, a user grant without its head, and a user head without
/// its grant, in that order.
pub fn assert_heads_match_direct_grants(
    grants: &[ContainerDirectGrant<'_>],
    principal_heads: &[ReferencedPrincipalHead<'_>],
    user_heads: &[ReferencedUserDeviceHead<'_>],
) -> KeyingResult<()> {
    let of = |subject: ContainerGrantSubjectType| {
        grants
            .iter()
            .filter(move |grant| grant.subject_type == subject)
    };
    let managed: Vec<SortKey> = of(ContainerGrantSubjectType::Group)
        .map(ContainerDirectGrant::key)
        .collect();
    let referenced: Vec<SortKey> = principal_heads
        .iter()
        .map(|head| head.key().sort_key())
        .collect();
    if !all_held(&managed, &referenced) {
        return missing("container access manifest is missing a referenced principal head");
    }
    if !all_held(&referenced, &managed) {
        return missing("container access manifest references a principal without a direct grant");
    }
    let granted: Vec<SortKey> = of(ContainerGrantSubjectType::User)
        .map(|grant| SortKey::from(grant.subject_id))
        .collect();
    let cited: Vec<SortKey> = user_heads
        .iter()
        .map(|head| SortKey::from(head.user_id))
        .collect();
    if !all_held(&granted, &cited) {
        return missing("container access manifest is missing a referenced user device head");
    }
    if !all_held(&cited, &granted) {
        return missing("container access manifest references a user without a direct grant");
    }
    Ok(())
}
