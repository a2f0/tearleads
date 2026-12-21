//! Container paths: the verified manifests from a root down to a container,
//! and what they grant a user. This is `containerParentAuthority.ts` and
//! `containerPathAccess.ts` of `@tearleads/crypto`.
//!
//! A path reaches the core as evidence `@tearleads/crypto` wrote
//! (`containerPathEvidence`): an array, root first, of
//! `{ manifestHash, state, principals }`. `state` holds the fields of each
//! verified state that are read here, as that state holds them, and
//! `principals` one `[principalType, principalId, member]` for each principal
//! head the state cites, in the state's order. `member` says whether the user
//! the path is read for is a member of that principal, by the principal
//! policies the caller holds; those are not in the core yet.

use crate::canonical::StringSet;

use super::grant::container_access_level_rank;
use super::js::{Operand, is_text, property};
use crate::keying::enums::ContainerAccessLevel;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::reader::SortKey;
use crate::keying::{JsType, JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error};

/// One verified container manifest of a path, as its evidence holds it.
#[derive(Debug, Clone, Copy)]
pub struct ContainerPathEntry<'t> {
    /// The manifest's hash.
    pub manifest_hash: JsValue<'t>,
    /// The container.
    pub container_id: JsValue<'t>,
    /// The organization the container belongs to.
    pub organization_id: JsValue<'t>,
    /// The container's parent, or `null` for a root.
    pub parent_container_id: JsValue<'t>,
    /// The parent's manifest the container cites, or `null` for a root.
    pub parent_manifest_hash: JsValue<'t>,
    /// The system slot the container fills, or `null`.
    pub system_slot: JsValue<'t>,
    /// The container's direct grants.
    pub direct_grants: JsValue<'t>,
    /// For each principal head the container cites, its type, its id, and
    /// whether the user is a member of it.
    pub principals: JsValue<'t>,
    /// The most the container's own grants allow the user, where the core
    /// answered that for this container in a call of its own
    /// ([`container_path_entry_access_levels`]) and the evidence holds the
    /// answer in place of the grants: a level, or `null` for none. It is
    /// `undefined` for a container whose grants crossed.
    pub level: JsValue<'t>,
}

/// A container path, root first.
#[derive(Debug, Clone, Default)]
pub struct ContainerPath<'t> {
    entries: Vec<ContainerPathEntry<'t>>,
}

impl<'t> ContainerPath<'t> {
    /// Reads a path's evidence. A path its caller does not have, `undefined`
    /// or `null`, is the empty path.
    ///
    /// # Errors
    ///
    /// A plain error for evidence that is not a path: `@tearleads/crypto`
    /// writes one from verified manifests, so this is its fault and not an
    /// artifact's.
    pub fn read(value: JsValue<'t>) -> KeyingResult<Self> {
        if value.is_null() || value.is_undefined() {
            return Ok(Self::default());
        }
        let Some(entries) = value.as_array() else {
            return refuse_error("container path is not a list");
        };
        let entries = entries
            .iter()
            .map(|entry| {
                const ENTRY: &str = "container path entry";
                let state = property(entry, "state", ENTRY)?;
                let of = |key| property(state, key, "container path state");
                Ok(ContainerPathEntry {
                    manifest_hash: property(entry, "manifestHash", ENTRY)?,
                    container_id: of("containerId")?,
                    organization_id: of("organizationId")?,
                    parent_container_id: of("parentContainerId")?,
                    parent_manifest_hash: of("parentManifestHash")?,
                    system_slot: of("systemSlot")?,
                    direct_grants: of("directGrants")?,
                    principals: property(entry, "principals", ENTRY)?,
                    level: property(entry, "level", ENTRY)?,
                })
            })
            .collect::<KeyingResult<Vec<_>>>()?;
        Ok(Self { entries })
    }

    /// The path's manifests, root first.
    #[must_use]
    pub fn entries(&self) -> &[ContainerPathEntry<'t>] {
        &self.entries
    }
}

fn missing<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::MissingDependency, message)
}

/// The containers a path has passed, held as a `Set` holds them.
#[derive(Default)]
struct Seen<'t> {
    ids: StringSet,
    others: Vec<JsValue<'t>>,
}

impl<'t> Seen<'t> {
    /// Adds `id`; false if the set held it.
    fn insert(&mut self, id: JsValue<'t>) -> bool {
        if let JsType::String(text) = id.classify() {
            return self.ids.insert(SortKey::from(text).to_set_key());
        }
        if self.others.iter().any(|seen| Operand::from(*seen).is(id)) {
            return false;
        }
        self.others.push(id);
        true
    }
}

/// `assertContainerPathIntegrity`: the path starts at a root, stays in one
/// organization, and each container is the child of the one before it. An
/// empty path carries no authority and passes; a caller that needs one
/// refuses it.
///
/// # Errors
///
/// `missing_dependency` for a path that does not start at a root or is not
/// contiguous, and `object_mismatch` for one that crosses organizations.
pub fn assert_container_path_integrity(
    path: &[ContainerPathEntry<'_>],
    label: &str,
) -> KeyingResult<()> {
    let Some(root) = path.first() else {
        return Ok(());
    };
    if !root.parent_container_id.is_null() || !root.parent_manifest_hash.is_null() {
        return missing(format!("{label} path must start at a root"));
    }
    let mut seen = Seen::default();
    let mut parent: Option<&ContainerPathEntry<'_>> = None;
    for manifest in path {
        if !Operand::from(manifest.organization_id).is(root.organization_id) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                format!("{label} path crosses organizations"),
            );
        }
        let follows = parent.is_none_or(|parent| {
            Operand::from(manifest.parent_container_id).is(parent.container_id)
        });
        if !seen.insert(manifest.container_id) || !follows {
            return missing(format!("{label} path is not contiguous"));
        }
        parent = Some(manifest);
    }
    Ok(())
}

/// `requireContainerPathLast`: the container a path leads to.
///
/// # Errors
///
/// `missing_dependency` for an empty path.
pub fn require_container_path_last<'p, 't>(
    path: &'p [ContainerPathEntry<'t>],
    label: &str,
) -> KeyingResult<&'p ContainerPathEntry<'t>> {
    path.last()
        .map_or_else(|| missing(format!("{label} path is required")), Ok)
}

/// `requireContainerPathCurrentParent`: the path leads to the parent a
/// container cites, at the manifest it cites, inside `organization_id`.
pub(super) fn require_container_path_current_parent<'t>(
    path: &[ContainerPathEntry<'t>],
    organization_id: JsValue<'t>,
    parent_container_id: Operand<'t>,
    parent_manifest_hash: Operand<'t>,
    label: &str,
) -> KeyingResult<()> {
    if !parent_container_id.is_truthy() || !parent_manifest_hash.is_truthy() {
        return missing(format!("{label} parent manifest is required"));
    }
    let parent = require_container_path_last(path, label)?;
    if path
        .iter()
        .any(|head| !Operand::from(head.organization_id).is(organization_id))
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            format!("{label} parent path belongs to another organization"),
        );
    }
    if !parent_container_id.is(parent.container_id)
        || !parent_manifest_hash.is(parent.manifest_hash)
    {
        return missing(format!("{label} parent manifest hash mismatch"));
    }
    Ok(())
}

/// `containerAccessLevelRank` of a level as evidence holds it: `read`'s for
/// any value that is neither `admin` nor `write`, as the TypeScript ranks one.
#[must_use]
pub fn container_access_level_value_rank(level: JsValue<'_>) -> u8 {
    if is_text(level, ContainerAccessLevel::Admin.as_str()) {
        container_access_level_rank(ContainerAccessLevel::Admin)
    } else if is_text(level, ContainerAccessLevel::Write.as_str()) {
        container_access_level_rank(ContainerAccessLevel::Write)
    } else {
        container_access_level_rank(ContainerAccessLevel::Read)
    }
}

/// The higher of two levels, the first winning a tie as the first grant does.
fn higher<'t>(current: Option<JsValue<'t>>, incoming: JsValue<'t>) -> JsValue<'t> {
    match current {
        Some(current)
            if container_access_level_value_rank(incoming)
                <= container_access_level_value_rank(current) =>
        {
            current
        }
        _ => incoming,
    }
}

/// Whether the user is a member of the principal a group grant names: either
/// evaluated directly against `principal_policies` when the path carries raw
/// `ReferencedPrincipalHead` records, or read from pre-resolved
/// `[principalType, principalId, member]` tuples.
fn is_member<'t>(
    principals: JsValue<'t>,
    subject_type: JsValue<'t>,
    subject_id: JsValue<'t>,
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<bool> {
    let Some(principals) = principals.as_array() else {
        return refuse_error("container path principals is not a list");
    };
    for principal in principals.iter() {
        if let Some(record) = principal.as_record() {
            if Operand::from(record.get("principalType")).is(subject_type)
                && Operand::from(record.get("principalId")).is(subject_id)
            {
                return Ok(principal_policies
                    .is_some_and(|dir| dir.is_referenced_member(principal, user_id)));
            }
            continue;
        }
        let mut fields = principal
            .as_array()
            .into_iter()
            .flat_map(crate::keying::JsArray::iter);
        let (Some(principal_type), Some(principal_id), Some(member)) =
            (fields.next(), fields.next(), fields.next())
        else {
            return refuse_error("container path principal is not a head");
        };
        if Operand::from(principal_type).is(subject_type)
            && Operand::from(principal_id).is(subject_id)
        {
            return Ok(matches!(member.classify(), JsType::Bool(true)));
        }
    }
    Ok(false)
}

/// The most one container's own grants allow `user_id`: the highest level
/// among the grants made to the user, or to a principal the evidence says the
/// user is a member of. A level is returned as the grant holds it.
fn entry_access_level<'t>(
    manifest: &ContainerPathEntry<'t>,
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<Option<JsValue<'t>>> {
    if !manifest.level.is_undefined() {
        // Answered for this container before: a level, or `null` for none.
        return Ok(manifest.level.is_truthy().then_some(manifest.level));
    }
    let Some(grants) = manifest.direct_grants.as_array() else {
        return refuse_error("container path directGrants is not a list");
    };
    let mut highest = None;
    for grant in grants.iter() {
        // A grant that is no object names no subject, so it reaches no one.
        let Some(grant) = grant.as_record() else {
            continue;
        };
        let level = grant.get("accessLevel");
        let (subject_type, subject_id) = (grant.get("subjectType"), grant.get("subjectId"));
        let reaches = if is_text(subject_type, "user") {
            Operand::from(subject_id).is(user_id)
        } else {
            is_member(
                manifest.principals,
                subject_type,
                subject_id,
                user_id,
                principal_policies,
            )?
        };
        if reaches && level.is_truthy() {
            highest = Some(higher(highest, level));
        }
    }
    Ok(highest)
}

/// What each container of a path allows `user_id` by its own grants, in the
/// path's order. `@tearleads/crypto` asks this for the containers of a path
/// too long to cross with a verification, and hands the answers back in
/// place of their grants ([`ContainerPathEntry::level`]).
///
/// # Errors
///
/// A plain error for evidence that is not a path's.
pub fn container_path_entry_access_levels<'t>(
    path: &[ContainerPathEntry<'t>],
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<Vec<Option<JsValue<'t>>>> {
    path.iter()
        .map(|manifest| entry_access_level(manifest, user_id, principal_policies))
        .collect()
}

/// The most the grants of a path allow `user_id`, as the grant that allows it
/// holds the level. `None` if no grant reaches the user.
///
/// This is the lookup behind `resolveContainerPathUserAccessLevel`,
/// `resolveHistoricalContainerPathUserAccessLevel`, and
/// `resolveContainerStatePathUserAccessLevel`; which membership it reads is
/// decided where the evidence is written. It does not check the path: see
/// [`assert_container_path_integrity`].
///
/// # Errors
///
/// A plain error for evidence that is not a path's.
pub fn resolve_container_path_user_access_level<'t>(
    path: &[ContainerPathEntry<'t>],
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<Option<JsValue<'t>>> {
    container_path_access(path, user_id, None, None, principal_policies).map(|access| access.level)
}

/// What a path allows a user.
#[derive(Debug, Clone)]
pub struct ContainerPathAccess<'t> {
    /// The most the path allows the user, as the grant that allows it holds
    /// the level; `None` if no grant reaches the user.
    pub level: Option<JsValue<'t>>,
    /// The same for each container, by its own grants, in the path's order.
    pub container_levels: Vec<Option<JsValue<'t>>>,
}

/// Reads what `path` allows `user_id` once, under the checks its caller
/// names: with `label`, [`assert_container_path_integrity`]; with `minimum`
/// too, `requireContainerPathUserAccess`.
///
/// # Errors
///
/// With `minimum`, `missing_dependency` for an empty path; with `label`, the
/// refusal of [`assert_container_path_integrity`]; then, with `minimum`,
/// `unauthorized` if the path allows the user less. A plain error for
/// evidence that is not a path's.
pub fn container_path_access<'t>(
    path: &[ContainerPathEntry<'t>],
    user_id: JsValue<'t>,
    label: Option<&str>,
    minimum: Option<ContainerAccessLevel>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<ContainerPathAccess<'t>> {
    let named = label.unwrap_or("container");
    if minimum.is_some() && path.is_empty() {
        return missing(format!("{named} path is required"));
    }
    if let Some(label) = label {
        assert_container_path_integrity(path, label)?;
    }
    let container_levels = container_path_entry_access_levels(path, user_id, principal_policies)?;
    let level = container_levels
        .iter()
        .flatten()
        .fold(None, |highest, level| Some(higher(highest, *level)));
    let allowed = minimum.is_none_or(|minimum| {
        level.is_some_and(|level| {
            container_access_level_value_rank(level) >= container_access_level_rank(minimum)
        })
    });
    if let (false, Some(minimum)) = (allowed, minimum) {
        return refuse(
            KeyingVerificationCode::Unauthorized,
            format!("{named} signer lacks {} access", minimum.as_str()),
        );
    }
    Ok(ContainerPathAccess {
        level,
        container_levels,
    })
}

/// `requireContainerPathUserAccess`: the path is sound and allows `user_id`
/// at least `minimum`.
///
/// # Errors
///
/// `missing_dependency` for an empty path, the refusal of
/// [`assert_container_path_integrity`], then `unauthorized` if the path
/// allows the user less than `minimum`.
pub fn require_container_path_user_access<'t>(
    path: &[ContainerPathEntry<'t>],
    label: &str,
    minimum: ContainerAccessLevel,
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<()> {
    container_path_access(
        path,
        user_id,
        Some(label),
        Some(minimum),
        principal_policies,
    )
    .map(|_| ())
}
