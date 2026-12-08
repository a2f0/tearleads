//! The container KEK methods of `ContainerKeyingService` about what a
//! content key is wrapped to, and about the sealed keyring and predecessor
//! bridges that carry a container's earlier keys.

use tearleads_proto::v1::{
    CheckContainerKekSealedArtifactRequest, CheckContainerKekSealedArtifactResponse,
    DeriveContentKeyKekTargetsRequest, DeriveContentKeyKekTargetsResponse,
    MeasureSealedContainerKekKeyringPartRequest, MeasureSealedContainerKekKeyringPartResponse,
    SealedContainerKekKeyringText,
};

use super::invalid;
use crate::keying::container::kek::{
    self, BlobContentKeyTarget, BlobKekTargets, ContainerKekKeyring, ContainerKekPredecessorBridge,
    ContainerKekTarget, DocumentKekTargets, SealedMeasure, SealedText,
};
use crate::keying::document::MAX_SEALED_KEYRING_PART_BYTES;
use crate::keying::{Draft, JsString, KeyingResult, canonical_text, read_artifact};
use crate::{CoreError, encode_lower_hex};

fn hex<'t>(digest: &[u8; 32]) -> Draft<'t> {
    encode_lower_hex(digest).into()
}

/// A target as an answer carries it: its container, that container's
/// manifest hash, its key epoch's id, and that epoch's number.
fn target_answer<'t>(target: &ContainerKekTarget<'t>) -> Vec<Draft<'t>> {
    vec![
        target.container_id.into(),
        target.container_manifest_hash.into(),
        target.container_key_epoch_id.into(),
        target.container_key_epoch.into(),
    ]
}

fn document_answer<'t>(derived: &DocumentKekTargets<'t>) -> Draft<'t> {
    Draft::object([
        (
            "documentKeyTargetHash",
            hex(&derived.document_key_target_hash),
        ),
        (
            "targets",
            Draft::Array(
                derived
                    .targets
                    .iter()
                    .map(|target| Draft::Array(target_answer(target)))
                    .collect(),
            ),
        ),
    ])
}

fn blob_target_answer<'t>(target: &BlobContentKeyTarget<'t>) -> Draft<'t> {
    let mut answer = target_answer(&target.target);
    answer.extend([target.binding_id.into(), target.document_id.into()]);
    Draft::Array(answer)
}

fn texts<'t>(texts: &[JsString<'t>]) -> Draft<'t> {
    Draft::Array(texts.iter().map(|text| (*text).into()).collect())
}

fn blob_answer<'t>(derived: &BlobKekTargets<'t>) -> Draft<'t> {
    let manifest = &derived.manifest;
    Draft::object([
        ("blobKeyTargetHash", hex(&derived.blob_key_target_hash)),
        (
            "blobAccessManifestHash",
            hex(&derived.blob_access_manifest_hash),
        ),
        ("organizationId", manifest.organization_id.into()),
        ("activeBindingIds", texts(&manifest.active_binding_ids)),
        (
            "documentManifestHashes",
            texts(&manifest.document_manifest_hashes),
        ),
        (
            "linkedContainerManifestHashes",
            texts(&manifest.linked_container_manifest_hashes),
        ),
        (
            "linkedContainerKeyEpochIds",
            texts(&manifest.linked_container_key_epoch_ids),
        ),
        (
            "targets",
            Draft::Array(derived.targets.iter().map(blob_target_answer).collect()),
        ),
    ])
}

pub(super) fn derive_content_key_targets(
    request: &DeriveContentKeyKekTargetsRequest,
) -> Result<DeriveContentKeyKekTargetsResponse, CoreError> {
    use tearleads_proto::v1::derive_content_key_kek_targets_request::Evidence;
    use tearleads_proto::v1::derive_content_key_kek_targets_response::Outcome;
    let (evidence, field, of_blob) = match request.evidence.as_ref() {
        Some(Evidence::Document(evidence)) => (evidence, "document", false),
        Some(Evidence::Blob(evidence)) => (evidence, "blob", true),
        None => return Err(invalid("evidence is required")),
    };
    let answer = read_artifact(Some(evidence), field, |read| {
        canonical_text(if of_blob {
            blob_answer(&kek::derive_blob_kek_targets(read)?)
        } else {
            document_answer(&kek::derive_document_kek_targets(read)?)
        })
    })?;
    Ok(DeriveContentKeyKekTargetsResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

fn measure_of(text: &SealedContainerKekKeyringText) -> SealedMeasure {
    SealedMeasure {
        invalid: text.invalid,
        loose: text.loose,
        characters: text.characters,
        padding: text.padding,
    }
}

pub(super) fn measure_sealed_keyring_part(
    request: &MeasureSealedContainerKekKeyringPartRequest,
) -> Result<MeasureSealedContainerKekKeyringPartResponse, CoreError> {
    if request.text.len() > MAX_SEALED_KEYRING_PART_BYTES {
        return Err(invalid(
            "text is larger than one part of a sealed keyring may be",
        ));
    }
    let before = request.before.as_ref().map(measure_of).unwrap_or_default();
    let measure = before.then(&request.text);
    Ok(MeasureSealedContainerKekKeyringPartResponse {
        measure: Some(SealedContainerKekKeyringText {
            invalid: measure.invalid,
            loose: measure.loose,
            characters: measure.characters,
            padding: measure.padding,
        }),
        decoded_bytes: measure.decoded_bytes(),
    })
}

/// Which sealed artifact a request holds as an artifact.
#[derive(Clone, Copy)]
enum Sealed {
    Keyring,
    Bridge,
    Length,
}

pub(super) fn check_sealed_artifact(
    request: &CheckContainerKekSealedArtifactRequest,
) -> Result<CheckContainerKekSealedArtifactResponse, CoreError> {
    use tearleads_proto::v1::check_container_kek_sealed_artifact_request::Artifact;
    let text = request
        .sealed_in_parts
        .as_ref()
        .map_or(SealedText::Whole, |parts| {
            SealedText::InParts(measure_of(parts))
        });
    let takes_parts = matches!(
        request.artifact,
        Some(Artifact::Keyring(_) | Artifact::SealedLength(_))
    );
    if text != SealedText::Whole && !takes_parts {
        return Err(invalid(
            "sealed_in_parts is of a keyring or a sealed length",
        ));
    }
    let (artifact, field, kind) = match request.artifact.as_ref() {
        Some(Artifact::Keyring(keyring)) => (keyring, "keyring", Sealed::Keyring),
        Some(Artifact::PredecessorBridge(bridge)) => (bridge, "predecessor_bridge", Sealed::Bridge),
        Some(Artifact::SealedLength(sealed)) => (sealed, "sealed_length", Sealed::Length),
        Some(Artifact::KeyringKeyEpoch(key_epoch)) => {
            return Ok(answer_of(kek::expected_sealed_container_kek_keyring_bytes(
                *key_epoch,
            )));
        }
        None => return Err(invalid("artifact is required")),
    };
    let answer = read_artifact(Some(artifact), field, |read| match kind {
        Sealed::Keyring => {
            let keyring = ContainerKekKeyring::normalize(read, text)?;
            keyring.guard()?;
            Ok(keyring.sealed_bytes)
        }
        Sealed::Bridge => {
            let bridge = ContainerKekPredecessorBridge::normalize(read)?;
            bridge.guard()?;
            Ok(kek::WRAPPED_CONTAINER_KEK_BYTES)
        }
        Sealed::Length => {
            // A value that is no object holds neither a sealed text nor a
            // key epoch.
            let record = read.as_record();
            kek::assert_sealed_container_kek_keyring_length(
                record.map(|record| record.get("sealed")),
                record
                    .and_then(|record| record.get("keyEpoch").as_number())
                    .unwrap_or(f64::NAN),
                text,
            )
        }
    })?;
    Ok(answer_of(answer))
}

fn answer_of(answer: KeyingResult<u32>) -> CheckContainerKekSealedArtifactResponse {
    use tearleads_proto::v1::check_container_kek_sealed_artifact_response::Outcome;
    CheckContainerKekSealedArtifactResponse {
        outcome: Some(match answer {
            Ok(byte_length) => Outcome::ByteLength(byte_length),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    }
}
