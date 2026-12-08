//! Whether a writer can write a document's or a blob's content through the
//! containers its content key is wrapped for:
//! `documentContentWriteAuthority.ts` of `@tearleads/crypto`.

use super::evidence::{AuthorizingPaths, list, property, refuse_of};
use super::scope::{CitationScope, PathReader, assert_document_citation_scope};
use crate::keying::document::js::{Held, ValueSet, strictly_equal};
use crate::keying::enums::ContainerAccessLevel;
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode};

/// One container a content key is wrapped for, as the evidence of verified
/// key targets holds it: `{ containerId, containerManifestHash }`.
#[derive(Debug, Clone, Copy)]
pub struct CommittedTarget<'t> {
    /// The container.
    pub container_id: JsValue<'t>,
    /// The container's manifest the key was wrapped under.
    pub container_manifest_hash: JsValue<'t>,
}

impl<'t> CommittedTarget<'t> {
    /// Reads the targets of verified key targets.
    ///
    /// # Errors
    ///
    /// A plain error for evidence that is not a list of targets.
    pub fn read_all(targets: JsValue<'t>) -> KeyingResult<Vec<Self>> {
        list(targets)?
            .iter()
            .map(|target| {
                Ok(Self {
                    container_id: property(target, "containerId")?,
                    container_manifest_hash: property(target, "containerManifestHash")?,
                })
            })
            .collect()
    }
}

/// How a path's last manifest must stand to the committed targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Commitment {
    /// The last target of the path's container is at the path's manifest: a
    /// document has one target for each container.
    Latest,
    /// Some target of the path's container is at the path's manifest: a
    /// blob has one for each document it is attached to.
    Any,
}

/// The paths that may authorize a write, and what they are held to.
struct Authority<'a, 't> {
    label: &'a str,
    targets: &'a [CommittedTarget<'t>],
    linked_container_ids: &'a ValueSet<'t>,
    organization_id: Held<'t>,
    paths: &'a AuthorizingPaths<'t>,
    reader: PathReader<'t>,
}

impl Authority<'_, '_> {
    fn require(&self, commitment: Commitment, through: &str) -> KeyingResult<()> {
        let leaf_manifest_hashes = ValueSet::of(
            self.targets
                .iter()
                .map(|target| target.container_manifest_hash.into()),
        );
        assert_document_citation_scope(&CitationScope {
            label: self.label,
            dependency_manifest_hashes: None,
            additional_dependency_hash: None,
            linked_container_ids: self.linked_container_ids,
            leaf_manifest_hashes: Some(&leaf_manifest_hashes),
            organization_id: self.organization_id,
            paths: self.paths,
            target_path: &[],
        })?;
        for path in self.paths.iter() {
            let Some(leaf) = path.entries.last() else {
                continue;
            };
            let mut of_container = self
                .targets
                .iter()
                .filter(|target| strictly_equal(target.container_id, leaf.container_id));
            let at_manifest = |target: &CommittedTarget<'_>| {
                strictly_equal(target.container_manifest_hash, leaf.manifest_hash)
            };
            let committed = match commitment {
                Commitment::Latest => of_container.next_back().is_some_and(at_manifest),
                Commitment::Any => of_container.any(at_manifest),
            };
            if self.linked_container_ids.has(leaf.container_id)
                && self.organization_id.is(leaf.organization_id)
                && committed
                && self.reader.allows(path, ContainerAccessLevel::Write)?
            {
                return Ok(());
            }
        }
        refuse_of(KeyingVerificationCode::Unauthorized, self.label, through)
    }
}

/// `requireWriteAccessThroughCommittedDocumentTarget`: one of `paths` leads
/// to a container the document is linked into, at the manifest its content
/// key was wrapped under, and allows the writer to write there.
///
/// # Errors
///
/// The refusals of [`assert_document_citation_scope`], where only a path
/// that ends at a committed manifest is in scope; then `unauthorized`.
pub fn require_write_access_through_committed_document_target<'t>(
    label: &str,
    targets: &[CommittedTarget<'t>],
    linked_container_ids: &ValueSet<'t>,
    organization_id: Held<'t>,
    paths: &AuthorizingPaths<'t>,
    reader: PathReader<'t>,
) -> KeyingResult<()> {
    Authority {
        label,
        targets,
        linked_container_ids,
        organization_id,
        paths,
        reader,
    }
    .require(
        Commitment::Latest,
        " signer lacks write access through a committed linked container target",
    )
}

/// `requireWriteAccessThroughCommittedBlobTarget`: one of `paths` leads to a
/// container the blob's content key is wrapped for, at a manifest it was
/// wrapped under, and allows the writer to write there.
///
/// # Errors
///
/// As [`require_write_access_through_committed_document_target`].
pub fn require_write_access_through_committed_blob_target<'t>(
    label: &str,
    targets: &[CommittedTarget<'t>],
    organization_id: Held<'t>,
    paths: &AuthorizingPaths<'t>,
    reader: PathReader<'t>,
) -> KeyingResult<()> {
    let linked_container_ids =
        ValueSet::of(targets.iter().map(|target| target.container_id.into()));
    Authority {
        label,
        targets,
        linked_container_ids: &linked_container_ids,
        organization_id,
        paths,
        reader,
    }
    .require(
        Commitment::Any,
        " signer lacks write access through a committed blob target",
    )
}
