//! The container access verifiers held to the TypeScript they replace.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from
//! `keying/containerAccess` before these verifiers replaced it.

use super::*;
use crate::encode_lower_hex;
use crate::keying::container::access::{
    AccessManifestCheckpointPath, Cited, ReferencedPrincipalHead, ReferencedPrincipalKey,
};
use crate::keying::device::head::ReferencedUserDeviceHead;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// The manifest a state derives, as `deriveContainerAccessManifest` returns
/// it.
fn manifest_draft<'t>(derived: &DerivedContainerAccessManifest<'t>) -> Draft<'t> {
    let state = &derived.state;
    Draft::object([
        ("version", 1_u32.into()),
        ("objectKind", "container".into()),
        ("objectId", state.container_id.into()),
        ("organizationId", state.organization_id.into()),
        ("epoch", state.epoch.into()),
        ("previousManifestHash", state.previous_manifest_hash.into()),
        ("eventHash", state.event_hash.into()),
        ("structuralHash", derived.structural_hash.clone().into()),
        ("grantRoot", derived.grant_root.clone().into()),
        (
            "referencedPrincipalHeads",
            Draft::Array(
                state
                    .referenced_principal_heads
                    .iter()
                    .map(ReferencedPrincipalHead::draft)
                    .collect(),
            ),
        ),
        (
            "referencedUserDeviceHeads",
            Draft::Array(
                state
                    .referenced_user_device_heads
                    .iter()
                    .map(ReferencedUserDeviceHead::draft)
                    .collect(),
            ),
        ),
        ("keyTargetHash", derived.key_target_hash.clone().into()),
    ])
}

#[test]
fn event_bodies_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_access_body.jsonl"),
        |operation, args| {
            assert_eq!(operation, "normalizeContainerAccessEventBody");
            Ok(ContainerAccessEventBody::normalize(args.value("body"))?.draft())
        },
    );
    assert!(ran > 1600, "{ran} vectors ran");
}

#[test]
fn states_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_access_state.jsonl"),
        |operation, args| match operation {
            "deriveContainerAccessManifest" => {
                let state = ContainerAccessManifestState::normalize(args.value("state"))?;
                Ok(manifest_draft(&state.derive()?))
            }
            "containerDirectGrantRoot" => {
                container_direct_grant_root(args.value("grants")).map(hex)
            }
            "containerAccessKeyTargetHash" => {
                ContainerAccessKeyState::normalize(args.value("keyState"))?
                    .target_hash()
                    .map(hex)
            }
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 500, "{ran} vectors ran");
}

/// The principals `@tearleads/crypto` says a body's signer is a member of.
fn members(value: JsValue<'_>) -> Vec<ReferencedPrincipalKey<'_>> {
    let members = value.as_array().expect("bodyMembers must be an array");
    members
        .iter()
        .map(|member| {
            let member = member.as_record().expect("a member must be an object");
            let kind = member.get("principalType").well_formed_str().unwrap();
            ReferencedPrincipalKey {
                principal_type: ManagedPrincipalKind::parse(kind).unwrap(),
                principal_id: member.get("principalId").as_string().unwrap(),
            }
        })
        .collect()
}

/// What `verifyContainerAccessManifest` answers for a vector's `crossing`.
fn verify(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let crossing = args.record("crossing");
    let body_members = members(crossing.get("bodyMembers"));
    let expected = crossing.get("expectedManifestHash");
    let checkpoint = AccessManifestCheckpointPath {
        local_checkpoint: crossing.get("localCheckpoint"),
        predecessors: &[],
        resume: None,
        more: false,
    };
    let verified = verify_container_access_manifest(&ContainerAccessManifestInput {
        body: crossing.get("body"),
        event: crossing.get("event"),
        previous_manifest: crossing.get("previousManifest"),
        previous_container_path: crossing.get("previousContainerPath"),
        parent_container_path: crossing.get("parentContainerPath"),
        destination_parent_container_path: crossing.get("destinationParentContainerPath"),
        body_members: &body_members,
        organization_metadata_slot: crossing.get("organizationMetadataSlot").well_formed_str(),
        expected_manifest_hash: expected.well_formed_str().map_or(Cited::Other, Cited::Text),
        manifest: crossing.get("manifest"),
        checkpoint: Some(&checkpoint),
    })?;
    let state = &verified.derived.state;
    Ok(Draft::object([
        ("manifest", manifest_draft(&verified.derived)),
        ("manifestHash", hex(verified.manifest_hash)),
        ("state", state.draft()),
        (
            "checkpoint",
            Draft::object([
                ("objectKind", "container".into()),
                ("objectId", state.container_id.into()),
                ("organizationId", state.organization_id.into()),
                ("epoch", state.epoch.into()),
                ("manifestHash", hex(verified.manifest_hash)),
            ]),
        ),
    ]))
}

#[test]
fn manifests_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_access_manifest.jsonl"),
        |operation, args| {
            assert_eq!(operation, "verifyContainerAccessManifest");
            verify(args)
        },
    );
    assert!(ran > 130, "{ran} vectors ran");
}

/// A level as the TypeScript returns one: the value the grant holds, or
/// `null`.
fn level(level: Option<JsValue<'_>>) -> Draft<'_> {
    level.map_or_else(Draft::null, Draft::from)
}

fn path_answer<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    if operation == "verifyContainerParentEdge" {
        let crossing = args.record("crossing");
        assert_eq!(
            verify_container_parent_edge(args.value("crossing"), ParentHistoryPart::WHOLE)?,
            ParentEdgeStanding::Held
        );
        let child = crossing.get("child").as_record().unwrap();
        return Ok(Draft::object([
            ("childContainerId", child.get("containerId").into()),
            ("childManifestHash", child.get("manifestHash").into()),
            ("parentContainerId", child.get("parentContainerId").into()),
            ("parentManifestHash", child.get("parentManifestHash").into()),
        ]));
    }
    let path = ContainerPath::read(args.value("crossing"))?;
    let path = path.entries();
    if operation == "assertContainerPathIntegrity" {
        assert_container_path_integrity(path, args.text("label"))?;
        return Ok(Draft::null());
    }
    let input = args.record("input");
    let user_id = input.get("userId");
    match operation {
        "requireContainerPathUserAccess" => {
            let minimum = input.get("minimumAccessLevel").well_formed_str().unwrap();
            require_container_path_user_access(
                path,
                input.get("label").well_formed_str().unwrap(),
                crate::keying::enums::ContainerAccessLevel::parse(minimum).unwrap(),
                user_id,
            )?;
            return Ok(Draft::null());
        }
        "resolveContainerPathUserAccessLevel" => {
            assert_container_path_integrity(path, "container authorization")?;
        }
        "resolveHistoricalContainerPathUserAccessLevel" => {
            assert_container_path_integrity(path, "historical container authorization")?;
        }
        "resolveContainerStatePathUserAccessLevel" => {}
        other => panic!("unknown operation {other}"),
    }
    let resolved = resolve_container_path_user_access_level(path, user_id)?;
    // What each container allows by its own grants adds up to the same.
    let by_container = container_path_entry_access_levels(path, user_id)?
        .into_iter()
        .flatten()
        .map(container_access_level_value_rank)
        .max();
    assert_eq!(
        resolved.map(container_access_level_value_rank),
        by_container
    );
    Ok(level(resolved))
}

#[test]
fn paths_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_path_access.jsonl"),
        path_answer,
    );
    assert!(ran > 600, "{ran} vectors ran");
}
