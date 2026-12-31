//! Explicit wire-JSON parsing boundary for served organization identity,
//! root-folder founder lineage, and group-owner citation checks in
//! `sync/trust/{served_organization,root_founders,group_owners}`.

use serde_json::Value;
use tearleads_client::repos::principal_policy::PrincipalPolicyBundle;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::local_root_reconcile::{
    parse_container_lineage_bundle, parse_lineage_bundle_ref_map, trace_create_manifest_bundle,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::steps::policy::step_projection_checkpoints::linked_folder_paths;

/// Borrowed wire-JSON view over a served container or document writer projection
/// checked for organization binding, root-folder founder authority, or group ownership.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct ServedProjectionRef<'a>(&'a Value);

impl<'a> ServedProjectionRef<'a> {
    /// Wraps a decoded container or document projection JSON object.
    #[must_use]
    pub const fn from_wire(projection: &'a Value) -> Self {
        Self(projection)
    }

    /// Returns the underlying projection JSON object.
    #[must_use]
    pub(in crate::sync) const fn as_value(self) -> &'a Value {
        self.0
    }
}

/// Parsed signed path entry extracted from a served container or linked-folder path.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ServedPathEntry<'a> {
    pub(in crate::sync) container_id: &'a str,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) manifest_hash: Option<&'a str>,
    pub(in crate::sync) parent_id: Option<&'a str>,
    pub(in crate::sync) metadata_document_id: Option<&'a str>,
    pub(in crate::sync) system_slot: Option<&'a str>,
}

/// Parsed document and container path identities extracted from one [`ServedProjectionRef`].
#[derive(Debug)]
pub(in crate::sync) struct ServedProjectionIdentities<'a> {
    pub(in crate::sync) document: Option<(&'a str, &'a str)>,
    pub(in crate::sync) paths: Vec<Vec<ServedPathEntry<'a>>>,
}

fn parse_served_manifest_identity<'p>(
    bundle: &'p Value,
    id_field: &str,
) -> Result<(&'p Value, &'p str, &'p str), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("served manifest missing state"))?;
    Ok((
        state,
        req_field(state, id_field, "served manifest state")?,
        req_field(state, "organizationId", "served manifest state")?,
    ))
}

fn parse_container_path_entries(container: &Value) -> Result<Vec<ServedPathEntry<'_>>, SyncError> {
    let path = container.get("path").and_then(Value::as_array);
    let mut entries = Vec::with_capacity(path.map_or(0, Vec::len));
    for bundle in path.into_iter().flatten() {
        let (state, container_id, organization_id) =
            parse_served_manifest_identity(bundle, "containerId")?;
        entries.push(ServedPathEntry {
            container_id,
            organization_id,
            manifest_hash: bundle.get("manifestHash").and_then(Value::as_str),
            parent_id: state.get("parentContainerId").and_then(Value::as_str),
            metadata_document_id: state.get("metadataDocumentId").and_then(Value::as_str),
            system_slot: state.get("systemSlot").and_then(Value::as_str),
        });
    }
    Ok(entries)
}

/// Extracts document and container-path signed identities from a served projection.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any served manifest lacks `state`, its ID field, or
/// `organizationId`.
pub(in crate::sync) fn parse_served_projection_identities(
    projection: ServedProjectionRef<'_>,
) -> Result<ServedProjectionIdentities<'_>, SyncError> {
    if let Some(manifest) = projection.0.get("documentManifest") {
        let (_, doc_id, org_id) = parse_served_manifest_identity(manifest, "documentId")?;
        let mut paths = Vec::new();
        for folder in linked_folder_paths(projection.0) {
            paths.push(parse_container_path_entries(folder)?);
        }
        Ok(ServedProjectionIdentities {
            document: Some((doc_id, org_id)),
            paths,
        })
    } else {
        Ok(ServedProjectionIdentities {
            document: None,
            paths: vec![parse_container_path_entries(projection.0)?],
        })
    }
}

/// Unique `(organization_id, root_id, folder_id)` root-folder candidate extracted
/// from a served container or document projection.
#[derive(Debug, Clone, Copy)]
pub(in crate::sync) struct ProjectionRootCandidate<'a> {
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) root_id: &'a str,
    pub(in crate::sync) folder_id: &'a str,
    root_bundle: &'a Value,
}

/// Traced `container.create` signer metadata for a root folder without a local checkpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) struct TracedRootCreator<'a> {
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) root_id: &'a str,
    pub(in crate::sync) folder_id: &'a str,
    pub(in crate::sync) signer_user_id: &'a str,
    pub(in crate::sync) signer_key_fingerprint: Option<&'a str>,
}

fn list_of<'p>(value: &'p Value, name: &str) -> &'p [Value] {
    let list = value.get(name).and_then(Value::as_array);
    list.map_or(&[][..], Vec::as_slice)
}

fn identity_of(bundle: &Value) -> Result<(&str, &str), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("container path bundle missing state"))?;
    Ok((
        req_field(state, "containerId", "container path bundle.state")?,
        req_field(state, "organizationId", "container path bundle.state")?,
    ))
}

fn split_projection_containers(projection: &Value) -> (&[Value], &[Value], &[Value]) {
    if projection.get("documentManifest").is_some() {
        (
            list_of(projection, "authorizingContainerPaths"),
            // Folders that this user cannot open are served without their keys.
            list_of(projection, "linkedContainerPublicPaths"),
            list_of(projection, "documentContainerManifestHistory"),
        )
    } else {
        (std::slice::from_ref(projection), &[][..], &[][..])
    }
}

/// Collects deduplicated root-folder candidates across all paths in `projection`.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if a root or leaf path bundle lacks `state`,
/// `containerId`, or `organizationId`.
pub(in crate::sync) fn extract_projection_root_candidates(
    projection: ServedProjectionRef<'_>,
) -> Result<Vec<ProjectionRootCandidate<'_>>, SyncError> {
    let (opened, closed, _) = split_projection_containers(projection.0);
    let mut seen: StringMap<StringSet> = StringMap::new();
    let mut candidates = Vec::new();
    for container in opened.iter().chain(closed) {
        let path = list_of(container, "path");
        let Some((root, folder)) = path.first().zip(path.last()) else {
            continue;
        };
        let (root_id, organization_id) = identity_of(root)?;
        if seen
            .get_or_insert_default(organization_id)
            .is_some_and(|roots| roots.insert_str(root_id))
        {
            let (folder_id, _) = identity_of(folder)?;
            candidates.push(ProjectionRootCandidate {
                organization_id,
                root_id,
                folder_id,
                root_bundle: root,
            });
        }
    }
    Ok(candidates)
}

/// Traces the verified `container.create` birth event signer for each root candidate
/// in `candidates`, refusing any conflicting duplicate manifest bundle bytes by hash.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on conflicting manifest bundle bytes or lineage failure,
/// or [`SyncError::Protocol`] if the birth event lacks `signerUserId`.
pub(in crate::sync) fn trace_projection_root_creators<'p>(
    projection: ServedProjectionRef<'p>,
    candidates: &[ProjectionRootCandidate<'p>],
) -> Result<Vec<TracedRootCreator<'p>>, SyncError> {
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let (opened, closed, history) = split_projection_containers(projection.0);
    let states = verified_states(opened, closed, history)?;
    let parsed_states = parse_lineage_bundle_ref_map(&states);
    let mut traced = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let first = trace_create_manifest_bundle(
            parse_container_lineage_bundle(candidate.root_bundle),
            &parsed_states,
            candidate.root_id,
        )?;
        let event = first
            .raw()
            .get("event")
            .map_or(&Value::Null, |it| it.get("event").unwrap_or(it));
        let signer_user_id = req_field(event, "signerUserId", "container.create")?;
        let signer_key_fingerprint = event.get("signerKeyFingerprint").and_then(Value::as_str);
        traced.push(TracedRootCreator {
            organization_id: candidate.organization_id,
            root_id: candidate.root_id,
            folder_id: candidate.folder_id,
            signer_user_id,
            signer_key_fingerprint,
        });
    }
    Ok(traced)
}

/// The states that the folders of a projection were verified with, by hash.
///
/// The server can add fields that nothing verifies, and put a copy of a state there
/// which names someone else. So this reads only what the verification reads:
/// the paths, the key levels of `opened` folders and `history`. Two different copies
/// of a state under the same `manifestHash` are refused because only one of them was
/// verified.
fn verified_states<'p>(
    opened: &'p [Value],
    closed: &'p [Value],
    history: &'p [Value],
) -> Result<StringMap<&'p Value>, SyncError> {
    let paths = opened.iter().chain(closed).map(|it| list_of(it, "path"));
    let levels = opened.iter().flat_map(|it| list_of(it, "containerKeks"));
    let levels = levels.map(|level| list_of(level, "containerManifestHistory"));
    let mut states = StringMap::new();
    for state in paths.chain(levels).chain([history]).flatten() {
        let Some(hash) = state.get("manifestHash").and_then(Value::as_str) else {
            continue;
        };
        if states
            .insert(hash.to_owned(), state)
            .is_some_and(|other| other != state)
        {
            return Err(SyncError::Crypto(format!(
                "conflicting container manifest bundle bytes for {hash}"
            )));
        }
    }
    Ok(states)
}

/// Parses the version-1 `signerUserId` from a locally stored organization [`PrincipalPolicyBundle`].
#[must_use]
pub(in crate::sync) fn parse_stored_org_founder(stored: &PrincipalPolicyBundle) -> Option<String> {
    let parse = |json: &str| serde_json::from_str::<Value>(json).unwrap_or_default();
    let previous = parse(&stored.previous_states_json);
    let first = match previous.pointer("/0/state") {
        Some(first) => first.clone(),
        None => parse(&stored.current_state_json),
    };
    let is_first = first.get("version").and_then(Value::as_u64) == Some(1);
    let signer = first.get("signerUserId").and_then(Value::as_str);
    signer.filter(|_| is_first).map(str::to_owned)
}

#[cfg(test)]
#[path = "served_org_parse_tests.rs"]
mod tests;
