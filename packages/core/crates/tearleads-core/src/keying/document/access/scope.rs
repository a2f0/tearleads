//! Which containers may authorize a change to a document, and whether its
//! signer can write through one: `documentCitationScope.ts` and
//! `documentAccessAuthorization.ts` of `@tearleads/crypto`.

use super::evidence::{AuthorizingPath, AuthorizingPaths, list, refuse_of};
use crate::keying::container::grants::{
    ContainerPathEntry, assert_container_path_integrity, container_access_level_rank,
    container_access_level_value_rank, container_path_access, require_container_path_last,
    require_container_path_user_access,
};
use crate::keying::document::js::{Held, ValueSet};
use crate::keying::enums::ContainerAccessLevel;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode};

/// `requireEventDependency`: a verified event signs `manifest_hash` as one of
/// the manifests it depends on. `dependency_manifest_hashes` is that list as
/// the event's evidence holds it, and `label` names the manifest.
///
/// # Errors
///
/// `missing_dependency` if the event does not cite the manifest; a plain
/// error for evidence that is no list.
pub fn require_event_dependency<'t>(
    dependency_manifest_hashes: JsValue<'t>,
    manifest_hash: impl Into<Held<'t>>,
    label: &str,
) -> KeyingResult<()> {
    let manifest_hash = manifest_hash.into();
    let cited = list(dependency_manifest_hashes)?
        .iter()
        .any(|hash| manifest_hash.is(hash));
    if cited {
        return Ok(());
    }
    refuse_of(
        KeyingVerificationCode::MissingDependency,
        label,
        " manifest hash is not signed as an event dependency",
    )
}

/// What `assertDocumentCitationScope` holds a set of authorizing paths to.
#[derive(Debug, Clone, Copy)]
pub struct CitationScope<'a, 't> {
    /// Names the change in a refusal.
    pub label: &'a str,
    /// The manifests the change's event cites, each of which must be on a
    /// path in scope; `None` for a change that has no event.
    pub dependency_manifest_hashes: Option<JsValue<'t>>,
    /// A manifest the event may cite beside the paths': the document's own.
    pub additional_dependency_hash: Option<JsValue<'t>>,
    /// The containers a path in scope leads to.
    pub linked_container_ids: &'a ValueSet<'t>,
    /// The manifests a path in scope ends at, where only those count.
    pub leaf_manifest_hashes: Option<&'a ValueSet<'t>>,
    /// The organization every path in scope stays in.
    pub organization_id: Held<'t>,
    /// The authorizing paths.
    pub paths: &'a AuthorizingPaths<'t>,
    /// The path to the container the change names, which is in scope.
    pub target_path: &'a [ContainerPathEntry<'t>],
}

/// `assertDocumentCitationScope`: every authorizing path is sound and in
/// scope, and the event cites nothing outside those paths.
///
/// Historical readers reconstruct a path for every cited ancestor. Those
/// ancestor heads are evidence only when a scoped leaf's path contains them:
/// a writable path alone cannot license the rest of the citation set.
///
/// # Errors
///
/// The refusal of [`assert_container_path_integrity`] for the first path
/// that is not sound; `object_mismatch` for a path in scope that leaves the
/// organization, or a path that is empty or holds a manifest no path in
/// scope does; `missing_dependency` for a citation no path in scope holds.
pub fn assert_document_citation_scope(scope: &CitationScope<'_, '_>) -> KeyingResult<()> {
    let label = scope.label;
    for path in scope.paths.iter() {
        // A path the core answered for before was held sound there, or
        // refused: that refusal is given here, where a path is held sound.
        if let Some(refusal) = path.refused {
            return Err(refusal.clone());
        }
        if !path.answered {
            assert_container_path_integrity(path.entries, label)?;
        }
    }
    assert_container_path_integrity(scope.target_path, label)?;
    let in_scope = |path: &AuthorizingPath<'_, '_>| {
        path.entries.last().is_some_and(|leaf| {
            scope.linked_container_ids.has(leaf.container_id)
                && scope
                    .leaf_manifest_hashes
                    .is_none_or(|hashes| hashes.has(leaf.manifest_hash))
        })
    };
    let allowed_heads = || {
        scope
            .paths
            .iter()
            .filter(in_scope)
            .flat_map(|path| path.entries)
            .chain(scope.target_path)
    };
    if allowed_heads().any(|head| !scope.organization_id.is(head.organization_id)) {
        return refuse_of(
            KeyingVerificationCode::ObjectMismatch,
            label,
            " authorizing path crosses organizations",
        );
    }
    let allowed = ValueSet::of(allowed_heads().map(|head| head.manifest_hash.into()));
    let outside = |path: AuthorizingPath<'_, '_>| {
        path.entries.is_empty()
            || path
                .entries
                .iter()
                .any(|head| !allowed.has(head.manifest_hash))
    };
    if scope.paths.iter().any(outside) {
        return refuse_of(
            KeyingVerificationCode::ObjectMismatch,
            label,
            " authorizing path is outside the signed target scope",
        );
    }
    let Some(dependencies) = scope.dependency_manifest_hashes else {
        return Ok(());
    };
    let uncited = |hash: JsValue<'_>| {
        !allowed.has(hash)
            && !scope
                .additional_dependency_hash
                .is_some_and(|additional| Held::from(additional).is(hash))
    };
    if list(dependencies)?.iter().any(uncited) {
        return refuse_of(
            KeyingVerificationCode::MissingDependency,
            label,
            " authorizing citation lacks a supplied path",
        );
    }
    Ok(())
}

/// Whose access a path is read for, and how.
#[derive(Debug, Clone, Copy)]
pub struct PathReader<'t> {
    /// The user: the signer of the event the path authorizes.
    pub user_id: JsValue<'t>,
    /// Whether the path's group grants are read as of the states the path
    /// cites. It names the path in a refusal; which membership the path's
    /// evidence holds is decided where that is written.
    pub historical: bool,
}

impl<'t> PathReader<'t> {
    /// Whether `path` is sound and allows the user at least `minimum`:
    /// `resolveContainerPathUserAccessLevel`, or its historical twin, held
    /// to a level.
    ///
    /// # Errors
    ///
    /// The refusal of [`assert_container_path_integrity`]; a plain error for
    /// evidence that is not a path's.
    pub fn allows(
        self,
        path: AuthorizingPath<'_, 't>,
        minimum: ContainerAccessLevel,
    ) -> KeyingResult<bool> {
        let label = if self.historical {
            "historical container authorization"
        } else {
            "container authorization"
        };
        // A path the core answered for before was held sound then, and its
        // containers hold what their grants allow the user.
        let label = (!path.answered).then_some(label);
        let level = container_path_access(
            path.entries,
            self.user_id,
            label,
            None,
            path.principal_policies,
        )?
        .level;
        Ok(level.is_some_and(|level| {
            container_access_level_value_rank(level) >= container_access_level_rank(minimum)
        }))
    }
}

/// The container a change names: where it is, and the manifest the change's
/// body says it is at.
#[derive(Debug, Clone, Copy)]
pub struct SignedContainer<'a, 't> {
    /// The container.
    pub container_id: Held<'t>,
    /// The container's manifest, as the body cites it.
    pub manifest_hash: &'a str,
    /// The organization the container must belong to.
    pub organization_id: Held<'t>,
}

/// `requireDocumentContainerPathWriteAccess`: `path` leads to the container
/// a change names, at the manifest it names, which the event cites, and
/// allows the event's signer to write there.
///
/// # Errors
///
/// `missing_dependency` for an empty path, one that ends elsewhere, or a
/// manifest the event does not cite; `object_mismatch` for a container of
/// another organization; then the refusals of
/// [`require_container_path_user_access`].
pub fn require_document_container_path_write_access<'t>(
    path: &[ContainerPathEntry<'t>],
    label: &str,
    container: &SignedContainer<'_, 't>,
    dependency_manifest_hashes: JsValue<'t>,
    user_id: JsValue<'t>,
    principal_policies: Option<&PrincipalPolicyDirectory<'t>>,
) -> KeyingResult<()> {
    let manifest = require_container_path_last(path, label)?;
    if !container.container_id.is(manifest.container_id)
        || !Held::from(container.manifest_hash).is(manifest.manifest_hash)
    {
        return refuse_of(
            KeyingVerificationCode::MissingDependency,
            label,
            " path does not end at the signed container manifest",
        );
    }
    if !container.organization_id.is(manifest.organization_id) {
        return refuse_of(
            KeyingVerificationCode::ObjectMismatch,
            label,
            " container belongs to the wrong organization",
        );
    }
    require_event_dependency(dependency_manifest_hashes, container.manifest_hash, label)?;
    require_container_path_user_access(
        path,
        label,
        ContainerAccessLevel::Write,
        user_id,
        principal_policies,
    )
}

/// `requireAnyDocumentLinkedContainerWriteAccess`: one of `paths` leads to a
/// linked container of the organization, at a manifest the event cites, and
/// allows the event's signer to write there.
///
/// # Errors
///
/// `unauthorized` if none does; the refusal of
/// [`assert_container_path_integrity`] for a candidate path that is not
/// sound; a plain error for evidence that is not what it should be.
pub fn require_any_document_linked_container_write_access<'t>(
    label: &str,
    linked_container_ids: &ValueSet<'t>,
    organization_id: Held<'t>,
    paths: &AuthorizingPaths<'t>,
    dependency_manifest_hashes: JsValue<'t>,
    reader: PathReader<'t>,
) -> KeyingResult<()> {
    let cited = ValueSet::of_array(list(dependency_manifest_hashes)?);
    for path in paths.iter() {
        let Some(leaf) = path.entries.last() else {
            continue;
        };
        if linked_container_ids.has(leaf.container_id)
            && organization_id.is(leaf.organization_id)
            && cited.has(leaf.manifest_hash)
            && reader.allows(path, ContainerAccessLevel::Write)?
        {
            return Ok(());
        }
    }
    refuse_of(
        KeyingVerificationCode::Unauthorized,
        label,
        " signer lacks write access through a signed linked container dependency",
    )
}
