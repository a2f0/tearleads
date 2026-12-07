//! The container KEK verifiers held to the TypeScript they replace.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from
//! `keying/containerKek` before these verifiers replaced it.

use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, KeyingResult};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// What `verifyContainerKekState` returns for a vector's scene.
fn verify(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let input = args.record("input");
    let crossing = args.record("crossing");
    let verified = verify_container_kek_state(&ContainerKekStateInput {
        key_epoch: input.get("keyEpoch"),
        wraps: input.get("wraps"),
        user_recipient_keys: input.get("userRecipientKeys"),
        evidence: args.value("crossing"),
        container_key_public_key: None,
    })?;
    let manifest = crossing.get("containerManifest").as_record().unwrap();
    let epoch = &verified.key_epoch;
    Ok(Draft::object([
        ("containerId", manifest.get("containerId").into()),
        ("accessManifestHash", manifest.get("manifestHash").into()),
        ("containerKeyEpochId", epoch.id.into()),
        ("containerKeyEpoch", epoch.key_epoch.into()),
        ("keyEpoch", epoch.draft()),
        ("keyEpochHash", hex(verified.key_epoch_hash)),
        (
            "parentContainerKeyEpochId",
            epoch.parent_container_key_epoch_id.into(),
        ),
        ("keyTargetHash", hex(verified.key_target_hash)),
        (
            "recipientTargets",
            targets_draft(&verified.recipient_targets),
        ),
        (
            "wraps",
            Draft::Array(verified.wraps.iter().map(ContainerKeyWrap::draft).collect()),
        ),
    ]))
}

#[test]
fn states_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_kek_state.jsonl"),
        |operation, args| match operation {
            "verifyContainerKekState" => verify(args),
            "deriveContainerKekRecipientTargets" => {
                let input = args.record("input");
                derive_container_kek_recipient_targets(
                    input.get("userRecipientKeys"),
                    args.value("crossing"),
                )
                .map(|targets| targets_draft(&targets))
            }
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 430, "{ran} vectors ran");
}

#[test]
fn parts_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_kek_parts.jsonl"),
        |operation, args| match operation {
            "computeContainerKeyEpochHash" => ContainerKeyEpoch::normalize(args.value("keyEpoch"))?
                .hash()
                .map(hex),
            "computeContainerKekRecipientTargetHash" => {
                container_kek_recipient_target_hash(args.value("targets")).map(hex)
            }
            "computeContainerKekPublicCommitment" => {
                let digest = container_kek_public_commitment(args.value("input"))?;
                Ok([
                    CONTAINER_KEK_MATERIAL_ID_PREFIX,
                    encode_lower_hex(&digest).as_str(),
                ]
                .concat()
                .into())
            }
            "isContainerKekMaterialId" => Ok(args
                .value("value")
                .well_formed_str()
                .is_some_and(is_container_kek_material_id)
                .into()),
            "derivePrincipalRecipientKeyEpochId" => {
                derive_principal_recipient_key_epoch_id(args.value("head")).map(|(_, id)| id.into())
            }
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 350, "{ran} vectors ran");
}
