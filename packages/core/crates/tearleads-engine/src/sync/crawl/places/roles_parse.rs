//! Wire-boundary parsers for signed container roles, metadata-document name
//! bindings, and projection payload kind discrimination consumed by
//! `container_roles`.

use serde_json::Value;

use crate::sync::crawl::places::path_access_parse::VerifiedContainerPathSlice;
use crate::sync::crawl::places::places_parse::{SignedGrantRef, parse_state_direct_grants};

/// Wire payload kind returned by a container/document projection query.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) enum ParsedProjectionKind {
    /// Payload carries a `documentManifest` (document or metadata projection).
    Document,
    /// Payload carries a container path without `documentManifest`.
    Container,
}

/// Classifies whether `projection` is a document or container projection.
#[must_use]
pub(in crate::sync) fn projection_kind(projection: &Value) -> ParsedProjectionKind {
    if projection.get("documentManifest").is_some() {
        ParsedProjectionKind::Document
    } else {
        ParsedProjectionKind::Container
    }
}

/// Borrowed required/optional identity fields parsed from a verified container
/// manifest `state` object.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) struct SignedContainerStateRef<'a> {
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) parent_id: Option<&'a str>,
    pub(in crate::sync) metadata_document_id: &'a str,
    pub(in crate::sync) system_slot: Option<&'a str>,
}

/// Parsed signed container identity and direct grants from a verified bundle `state`.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(in crate::sync) struct ParsedSignedContainerState<'a> {
    pub(in crate::sync) identity: SignedContainerStateRef<'a>,
    pub(in crate::sync) direct_grants: Vec<SignedGrantRef<'a>>,
}

/// Parses a verified container manifest `state` into its signed identity fields
/// and direct grants, returning `None` if `containerId`, `organizationId`, or
/// `metadataDocumentId` is missing.
#[inline(never)]
pub(in crate::sync) fn parse_signed_container_state(
    state: &Value,
) -> Option<ParsedSignedContainerState<'_>> {
    let text = |field: &str| state.get(field).and_then(Value::as_str);
    let identity = SignedContainerStateRef {
        container_id: text("containerId")?,
        organization_id: text("organizationId")?,
        parent_id: text("parentContainerId"),
        metadata_document_id: text("metadataDocumentId")?,
        system_slot: text("systemSlot"),
    };
    Some(ParsedSignedContainerState {
        identity,
        direct_grants: parse_state_direct_grants(state),
    })
}

/// Outcome of checking whether a verified projection holds the signed metadata
/// document of `(container_id, document_id)` or a redirecting container head.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
#[derive(Clone, Copy)]
pub(in crate::sync) enum SignedNameStatus {
    /// Verified document projection whose authorizing path confirms `(container_id, document_id)`.
    MatchesDocument,
    /// Verified container projection whose leaf head for `container_id` names a different metadata doc.
    ContainerNamesOtherDocument,
    /// Neither confirms `(container_id, document_id)` nor names a replacement document.
    Unmatched,
}

fn signed_path_naming_raw<'a>(
    projection: &'a Value,
    container_id: &str,
    document_id: &str,
) -> Option<(&'a [Value], &'a Value)> {
    let paths = projection.get("authorizingContainerPaths")?.as_array()?;
    paths.iter().find_map(|entry| {
        let path = entry.get("path")?.as_array()?;
        let state = path.last()?.get("state")?;
        let is = |field: &str, id: &str| state.get(field).and_then(Value::as_str) == Some(id);
        (is("containerId", container_id) && is("metadataDocumentId", document_id))
            .then_some((path.as_slice(), state))
    })
}

/// Parses the signed container path and optional complete container state of
/// `container_id` inside a verified document projection naming `document_id`.
#[inline(never)]
pub(in crate::sync) fn parse_signed_path_naming<'a>(
    projection: &'a Value,
    container_id: &str,
    document_id: &str,
) -> Option<(
    VerifiedContainerPathSlice<'a>,
    Option<ParsedSignedContainerState<'a>>,
)> {
    let (path, state) = signed_path_naming_raw(projection, container_id, document_id)?;
    Some((
        VerifiedContainerPathSlice::from_verified(path),
        parse_signed_container_state(state),
    ))
}

/// Classifies a projection payload against expected `(container_id, document_id)`
/// metadata-document identity. Document projections (`documentManifest` present)
/// are checked solely via `authorizingContainerPaths`; container-only projections
/// (`documentManifest` absent) check whether the leaf head names another document.
#[inline(never)]
pub(in crate::sync) fn parse_signed_name_status(
    projection: &Value,
    container_id: &str,
    document_id: &str,
) -> SignedNameStatus {
    if projection.get("documentManifest").is_some() {
        return if signed_path_naming_raw(projection, container_id, document_id).is_some() {
            SignedNameStatus::MatchesDocument
        } else {
            SignedNameStatus::Unmatched
        };
    }
    if let Some(state) = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|path| path.last())
        .and_then(|leaf| leaf.get("state"))
    {
        let text = |field: &str| state.get(field).and_then(Value::as_str);
        if text("containerId") == Some(container_id)
            && text("metadataDocumentId").is_some_and(|signed| signed != document_id)
        {
            return SignedNameStatus::ContainerNamesOtherDocument;
        }
    }
    SignedNameStatus::Unmatched
}

/// The document that a folder's signed head names as the folder's name.
pub(in crate::sync) fn signed_metadata_document_id(container_proj: &Value) -> Option<&str> {
    let leaf = container_proj.get("path")?.as_array()?.last()?;
    leaf.pointer("/state/metadataDocumentId")?.as_str()
}
