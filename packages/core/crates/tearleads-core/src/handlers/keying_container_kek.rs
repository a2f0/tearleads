//! The container KEK methods of `ContainerKeyingService`: a container's key
//! epoch, who its key is wrapped to, and the verification of the two against
//! the container's manifests. The methods about content-key targets and
//! sealed artifacts are beside this file.

use tearleads_proto::v1::{
    ContainerKekPartHashRequest, ContainerKekPartHashResponse, VerifyContainerKekStateRequest,
    VerifyContainerKekStateResponse,
};

use super::grants::MAX_VERIFICATION_JSON_BYTES;
use crate::handlers::answer::respond;
use crate::handlers::request::{absent, invalid, within_bytes};
use crate::keying::container::kek::{self, ContainerKekStateInput, VerifiedContainerKekState};
use crate::keying::{Draft, JsValue, KeyingResult, canonical_text, read_artifact, read_artifacts};
use crate::{CoreError, encode_lower_hex};

/// The longest public key a request carries beside its evidence:
/// `MAX_PUBLIC_KEY_TEXT_LENGTH` of `@tearleads/crypto`, which is 4,096
/// UTF-16 code units, each at most three bytes here. An ML-KEM-1024 key is
/// 2,092 characters of base64.
const MAX_PUBLIC_KEY_TEXT_BYTES: usize = 4096 * 3;

/// A verified state as its answer carries it: the two hashes, who the key
/// is wrapped to, and where each wrap was in the list the core read, in the
/// canonical order of the wraps. The caller holds the rest: it is what the
/// core read, and the core accepted it as it is.
fn state_answer<'t>(verified: &VerifiedContainerKekState<'t>) -> Draft<'t> {
    Draft::object([
        (
            "keyEpochHash",
            encode_lower_hex(&verified.key_epoch_hash).into(),
        ),
        (
            "keyTargetHash",
            encode_lower_hex(&verified.key_target_hash).into(),
        ),
        (
            "recipientTargets",
            kek::targets_answer(&verified.recipient_targets),
        ),
        (
            "wraps",
            Draft::Array(
                verified
                    .wraps
                    .iter()
                    .map(|wrap| u32::try_from(wrap.index).unwrap_or(u32::MAX).into())
                    .collect(),
            ),
        ),
    ])
}

/// Verifies a container's key epoch against its manifests. An artifact the
/// request does not carry reads as `undefined`.
///
/// The artifacts are held together to the text one verification may carry:
/// two artifacts at their bound, as a container access verification is.
pub(super) fn verify_state(
    request: &VerifyContainerKekStateRequest,
) -> Result<VerifyContainerKekStateResponse, CoreError> {
    let public_key = request.container_key_public_key.as_deref();
    let beside_bytes = public_key.map_or(0, str::len);
    if beside_bytes > MAX_PUBLIC_KEY_TEXT_BYTES {
        return Err(invalid(
            "container_key_public_key is longer than a public key",
        ));
    }
    let artifacts = [
        (request.key_epoch.as_ref(), "key_epoch"),
        (request.wraps.as_ref(), "wraps"),
        (request.user_recipient_keys.as_ref(), "user_recipient_keys"),
        (request.evidence.as_ref(), "evidence"),
    ];
    within_bytes(
        MAX_VERIFICATION_JSON_BYTES,
        "container KEK verification",
        beside_bytes,
        &artifacts.map(|(artifact, _)| artifact),
    )?;
    let absent = absent();
    read_artifacts(
        artifacts.map(|(artifact, field)| (Some(artifact.unwrap_or(&absent)), field)),
        |[key_epoch, wraps, user_recipient_keys, evidence]| {
            let verified = kek::verify_container_kek_state(&ContainerKekStateInput {
                key_epoch,
                wraps,
                user_recipient_keys,
                evidence,
                container_key_public_key: public_key,
            })?;
            canonical_text(state_answer(&verified))
        },
    )
    .map(respond)
}

pub(super) fn part_hash(
    request: &ContainerKekPartHashRequest,
) -> Result<ContainerKekPartHashResponse, CoreError> {
    use tearleads_proto::v1::container_kek_part_hash_request::Part;
    type Hash = for<'t> fn(JsValue<'t>) -> KeyingResult<[u8; 32]>;
    let (artifact, field, hash): (_, _, Hash) = match request.part.as_ref() {
        Some(Part::KeyEpoch(key_epoch)) => (key_epoch, "key_epoch", kek::container_key_epoch_hash),
        Some(Part::RecipientTargets(targets)) => (
            targets,
            "recipient_targets",
            kek::container_kek_recipient_target_hash,
        ),
        Some(Part::PublicCommitment(commitment)) => (
            commitment,
            "public_commitment",
            kek::container_kek_public_commitment,
        ),
        Some(Part::DocumentContentKeyTargets(targets)) => (
            targets,
            "document_content_key_targets",
            kek::document_content_key_target_hash,
        ),
        Some(Part::BlobContentKeyTargets(targets)) => (
            targets,
            "blob_content_key_targets",
            kek::blob_content_key_target_hash,
        ),
        Some(Part::BlobAccessManifest(manifest)) => (
            manifest,
            "blob_access_manifest",
            kek::blob_access_manifest_hash,
        ),
        Some(Part::Keyring(keyring)) => (keyring, "keyring", kek::container_kek_keyring_hash),
        Some(Part::PredecessorBridge(bridge)) => (
            bridge,
            "predecessor_bridge",
            kek::container_kek_predecessor_bridge_hash,
        ),
        None => return Err(invalid("part is required")),
    };
    read_artifact(Some(artifact), field, hash).map(respond)
}
