//! The container access methods of `ContainerKeyingService`: event bodies,
//! container states and the manifests they derive, and the verification of a
//! container access event's manifest.

use tearleads_proto::v1::{
    ArtifactJson, ContainerAccessPartHashRequest, ContainerAccessPartHashResponse,
    ContainerParentEdgeHeld, ContainerPathAccess, DeriveContainerAccessManifestRequest,
    DeriveContainerAccessManifestResponse, JsValueKind, JsValueNote,
    NormalizeContainerAccessEventBodyRequest, NormalizeContainerAccessEventBodyResponse,
    ResolveContainerPathAccessRequest, ResolveContainerPathAccessResponse,
    VerifyContainerAccessManifestRequest, VerifyContainerAccessManifestResponse,
    VerifyContainerParentEdgeRequest, VerifyContainerParentEdgeResponse,
};

use super::{ANSWER, invalid, whole_checkpoint_path};
use crate::CoreError;
use crate::keying::container::access::{ReferencedPrincipalKey, wire as access_wire};
use crate::keying::container::grants::{
    self, ContainerAccessEventBody, ContainerAccessKeyState, ContainerAccessManifestInput,
    ContainerAccessManifestState, ParentEdgeStanding, ParentHistoryPart, wire,
};
use crate::keying::enums::ContainerAccessLevel;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;
use crate::keying::principal::policy::PrincipalPolicyDirectory;
use crate::keying::{Draft, JsValue, KeyingResult, canonical_text, read_artifact, read_artifacts};

/// The most JSON text the artifacts of one `VerifyContainerAccessManifest`
/// request hold together: two artifacts at their bound. An event reads the
/// state before it and writes the one after, so two states' worth of text is
/// what a verification needs; the paths and the event cross in what is left.
pub(super) const MAX_VERIFICATION_JSON_BYTES: usize = 2 * MAX_KEYING_ARTIFACT_JSON_BYTES;

/// The most principals `body_member_principals` names: a body that fits a
/// request cites fewer heads than this, and each is named at most once.
const MAX_BODY_MEMBER_PRINCIPALS: usize = 4096;

/// An artifact a request does not carry, read as `undefined`.
pub(super) fn absent() -> ArtifactJson {
    ArtifactJson {
        json: "null".to_owned(),
        notes: vec![JsValueNote {
            path: Vec::new(),
            kind: JsValueKind::Undefined.into(),
            utf16: Vec::new(),
        }],
    }
}

/// What an artifact counts toward a bound: its text and what its notes
/// carry, as the reader of one artifact counts them.
pub(super) fn carried_bytes(artifact: &ArtifactJson) -> usize {
    artifact
        .notes
        .iter()
        .fold(artifact.json.len(), |bytes, note| {
            let path = note
                .path
                .iter()
                .fold(0_usize, |sum, segment| sum.saturating_add(segment.len()));
            bytes.saturating_add(path).saturating_add(note.utf16.len())
        })
}

pub(super) fn normalize_body(
    request: &NormalizeContainerAccessEventBodyRequest,
) -> Result<NormalizeContainerAccessEventBodyResponse, CoreError> {
    use tearleads_proto::v1::normalize_container_access_event_body_response::Outcome;
    let answer = read_artifact(request.body.as_ref(), "body", |body| {
        let body = ContainerAccessEventBody::normalize(body)?;
        body.draft().guard(ANSWER)?;
        Ok((&body).into())
    })?;
    Ok(NormalizeContainerAccessEventBodyResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn derive_manifest(
    request: &DeriveContainerAccessManifestRequest,
) -> Result<DeriveContainerAccessManifestResponse, CoreError> {
    use tearleads_proto::v1::derive_container_access_manifest_response::Outcome;
    let answer = read_artifact(request.state.as_ref(), "state", |state| {
        let derived = ContainerAccessManifestState::normalize(state)?.derive()?;
        // The manifest is the answer: one canonical JSON cannot say is
        // refused in the serializer's words.
        derived.manifest().draft().guard(ANSWER)?;
        Ok(wire::derived(&derived, None))
    })?;
    Ok(DeriveContainerAccessManifestResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn part_hash(
    request: &ContainerAccessPartHashRequest,
) -> Result<ContainerAccessPartHashResponse, CoreError> {
    use tearleads_proto::v1::container_access_part_hash_request::Part;
    use tearleads_proto::v1::container_access_part_hash_response::Outcome;
    let answer = match request.part.as_ref() {
        Some(Part::DirectGrants(grants)) => read_artifact(
            Some(grants),
            "direct_grants",
            grants::container_direct_grant_root,
        )?,
        Some(Part::KeyState(key_state)) => read_artifact(Some(key_state), "key_state", |state| {
            ContainerAccessKeyState::normalize(state)?.target_hash()
        })?,
        None => return Err(invalid("part is required")),
    };
    Ok(ContainerAccessPartHashResponse {
        outcome: Some(match answer {
            Ok(digest) => Outcome::Digest(digest.to_vec()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

/// The principals a request says its body's signer is a member of.
fn body_members(
    request: &VerifyContainerAccessManifestRequest,
) -> Result<Vec<ReferencedPrincipalKey<'_>>, CoreError> {
    if request.body_member_principals.len() > MAX_BODY_MEMBER_PRINCIPALS {
        return Err(invalid(
            "body_member_principals names more principals than a body cites",
        ));
    }
    request
        .body_member_principals
        .iter()
        .map(|member| {
            Ok(ReferencedPrincipalKey {
                principal_type: ManagedPrincipalKind::parse(&member.principal_type)
                    .ok_or_else(|| invalid("body_member_principals names no principal type"))?,
                principal_id: member.principal_id.as_str().into(),
            })
        })
        .collect()
}

/// Holds a request to the text one verification may carry.
fn within_bound(request: &VerifyContainerAccessManifestRequest) -> Result<(), CoreError> {
    let checkpoint = request.checkpoint.as_ref();
    // What the request carries counts; an artifact it does not carry, read
    // as `undefined`, is none of its text.
    let carried = [
        request.body.as_ref(),
        request.event.as_ref(),
        request.previous_manifest.as_ref(),
        request.previous_container_path.as_ref(),
        request.parent_container_path.as_ref(),
        request.destination_parent_container_path.as_ref(),
        request.manifest.as_ref(),
        checkpoint.and_then(|path| path.local_checkpoint.as_ref()),
        request.principal_policies.as_ref(),
    ];
    let json_bytes = carried
        .into_iter()
        .flatten()
        .fold(0_usize, |bytes, artifact| {
            bytes.saturating_add(carried_bytes(artifact))
        });
    if json_bytes > MAX_VERIFICATION_JSON_BYTES {
        return Err(invalid(
            "container access verification is larger than a keying request carries",
        ));
    }
    Ok(())
}

pub(super) fn verify_manifest(
    request: &VerifyContainerAccessManifestRequest,
) -> Result<VerifyContainerAccessManifestResponse, CoreError> {
    use tearleads_proto::v1::verify_container_access_manifest_response::Outcome;
    let checkpoint = request.checkpoint.as_ref();
    whole_checkpoint_path(checkpoint)?;
    let predecessors = access_wire::links(checkpoint);
    let body_members = body_members(request)?;
    within_bound(request)?;
    let absent = absent();
    let artifacts = [
        (request.body.as_ref(), "body"),
        (request.event.as_ref(), "event"),
        (request.previous_manifest.as_ref(), "previous_manifest"),
        (
            Some(request.previous_container_path.as_ref().unwrap_or(&absent)),
            "previous_container_path",
        ),
        (
            Some(request.parent_container_path.as_ref().unwrap_or(&absent)),
            "parent_container_path",
        ),
        (
            Some(
                request
                    .destination_parent_container_path
                    .as_ref()
                    .unwrap_or(&absent),
            ),
            "destination_parent_container_path",
        ),
        (
            Some(request.manifest.as_ref().unwrap_or(&absent)),
            "manifest",
        ),
        (
            Some(
                checkpoint
                    .and_then(|path| path.local_checkpoint.as_ref())
                    .unwrap_or(&absent),
            ),
            "local_checkpoint",
        ),
        (
            Some(request.principal_policies.as_ref().unwrap_or(&absent)),
            "principal_policies",
        ),
    ];
    let answer = read_artifacts(
        artifacts,
        |[
            body,
            event,
            previous_manifest,
            previous_container_path,
            parent_container_path,
            destination_parent_container_path,
            manifest,
            local_checkpoint,
            principal_policies,
        ]| {
            let path = checkpoint
                .map(|path| access_wire::checkpoint_path(path, local_checkpoint, &predecessors));
            let verified =
                grants::verify_container_access_manifest(&ContainerAccessManifestInput {
                    body,
                    event,
                    previous_manifest,
                    previous_container_path,
                    parent_container_path,
                    destination_parent_container_path,
                    body_members: &body_members,
                    expected_manifest_hash: access_wire::cited(
                        request.expected_manifest_hash.as_ref(),
                    ),
                    manifest,
                    checkpoint: path.as_ref(),
                    principal_policies,
                })?;
            Ok(wire::derived(
                &verified.derived,
                Some(verified.manifest_hash),
            ))
        },
    )?;
    Ok(VerifyContainerAccessManifestResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

/// A level as an answer carries it: the JSON of the value the grant holds,
/// or `null` for none.
fn level_json(level: Option<JsValue<'_>>) -> KeyingResult<String> {
    canonical_text(level.map_or_else(Draft::null, Draft::from))
}

pub(super) fn resolve_path_access(
    request: &ResolveContainerPathAccessRequest,
) -> Result<ResolveContainerPathAccessResponse, CoreError> {
    use tearleads_proto::v1::resolve_container_path_access_response::Outcome;
    let label = request.label.as_deref();
    let minimum = request
        .minimum_access_level
        .as_deref()
        .map(|level| {
            ContainerAccessLevel::parse(level)
                .ok_or_else(|| invalid("minimum_access_level names no access level"))
        })
        .transpose()?;
    if minimum.is_some() && label.is_none() {
        return Err(invalid("minimum_access_level needs a label"));
    }
    let absent = absent();
    if let Some(policies) = request.principal_policies.as_ref() {
        let carried = [
            request.path.as_ref(),
            request.user_id.as_ref(),
            Some(policies),
        ]
        .into_iter()
        .flatten()
        .fold(0_usize, |bytes, artifact| {
            bytes.saturating_add(carried_bytes(artifact))
        });
        if carried > MAX_VERIFICATION_JSON_BYTES {
            return Err(invalid(
                "container path access request is larger than a keying request carries",
            ));
        }
    }
    let answer = read_artifacts(
        [
            (request.path.as_ref(), "path"),
            (request.user_id.as_ref(), "user_id"),
            (
                Some(request.principal_policies.as_ref().unwrap_or(&absent)),
                "principal_policies",
            ),
        ],
        |[path, user_id, principal_policies]| {
            let path = grants::ContainerPath::read(path)?;
            let policies = PrincipalPolicyDirectory::read(principal_policies)?;
            let access = grants::container_path_access(
                path.entries(),
                user_id,
                label,
                minimum,
                policies.as_ref(),
            )?;
            Ok(ContainerPathAccess {
                level: level_json(access.level)?,
                container_levels: access
                    .container_levels
                    .into_iter()
                    .map(level_json)
                    .collect::<KeyingResult<_>>()?,
            })
        },
    )?;
    Ok(ResolveContainerPathAccessResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_parent_edge(
    request: &VerifyContainerParentEdgeRequest,
) -> Result<VerifyContainerParentEdgeResponse, CoreError> {
    use tearleads_proto::v1::verify_container_parent_edge_response::Outcome;
    let part = ParentHistoryPart {
        cited_before: request.cited_before,
        more: request.more,
    };
    let answer = read_artifact(request.edge.as_ref(), "edge", |edge| {
        grants::verify_container_parent_edge(edge, part)
    })?;
    Ok(VerifyContainerParentEdgeResponse {
        outcome: Some(match answer {
            Ok(ParentEdgeStanding::Held) => Outcome::Value(ContainerParentEdgeHeld {}),
            Ok(ParentEdgeStanding::Pending { cited }) => Outcome::CitedPending(cited),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}
