//! The `UserDeviceStateService` methods that read what a state commits to:
//! its key envelopes, its sealed keyring, and a bundle of a link with both.

use tearleads_proto::v1::{
    self as proto, NormalizeSealedUserKeyringRequest, NormalizeSealedUserKeyringResponse,
    NormalizeUserDeviceStateBundleRequest, NormalizeUserDeviceStateBundleResponse,
    NormalizeUserKeyEnvelopesRequest, NormalizeUserKeyEnvelopesResponse,
    VerifyUserDeviceHeadArtifactsRequest, VerifyUserDeviceHeadArtifactsResponse,
    VerifyUserDeviceStateBundleRequest, VerifyUserDeviceStateBundleResponse,
    normalize_sealed_user_keyring_response, normalize_user_device_state_bundle_response,
    normalize_user_key_envelopes_response, verify_user_device_head_artifacts_response,
    verify_user_device_state_bundle_response,
};

use super::wire::{chain_advance, state_value, trusted_chain, trusted_state};
use crate::CoreError;
use crate::keying::device::bundle::{
    HeadArtifacts, assert_bundle_shape, head_artifacts, normalize_bundle,
};
use crate::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use crate::keying::device::envelopes::{
    UserKeyEnvelope, normalize_user_key_envelopes, user_key_envelopes_hash,
    user_key_envelopes_matching_state,
};
use crate::keying::device::keyring::SealedUserKeyring;
use crate::keying::{JsValue, KeyingRefusal, Obligations, read_artifact, read_artifacts};

/// A key epoch of a keyring the core read: an integer from 2 to its limit.
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a reader accepted the number as an integer within its limit"
)]
fn key_epoch(number: f64) -> u32 {
    number as u32
}

fn envelope_values(envelopes: Vec<UserKeyEnvelope>) -> Vec<proto::UserKeyEnvelopeValue> {
    envelopes
        .into_iter()
        .map(|envelope| proto::UserKeyEnvelopeValue {
            device_id: envelope.device_id,
            recipient_key_fingerprint: envelope.recipient_key_fingerprint,
            kem_cipher_text: envelope.kem_cipher_text,
            wrapped_key: envelope.wrapped_key,
        })
        .collect()
}

fn keyring_value(keyring: SealedUserKeyring) -> proto::SealedUserKeyringValue {
    proto::SealedUserKeyringValue {
        user_id: keyring.user_id,
        key_epoch: key_epoch(keyring.key_epoch),
        user_encryption_key_fingerprint: keyring.user_encryption_key_fingerprint,
        iv: keyring.iv,
        sealed: keyring.sealed,
    }
}

fn artifacts_value(artifacts: HeadArtifacts) -> proto::UserDeviceHeadArtifacts {
    proto::UserDeviceHeadArtifacts {
        key_envelopes: envelope_values(artifacts.key_envelopes),
        sealed_user_keyring: artifacts.sealed_user_keyring.map(keyring_value),
    }
}

pub(super) fn normalize_user_key_envelopes_rpc(
    request: &NormalizeUserKeyEnvelopesRequest,
) -> Result<NormalizeUserKeyEnvelopesResponse, CoreError> {
    use normalize_user_key_envelopes_response::Outcome;
    let answer = read_artifact(request.key_envelopes.as_ref(), "key_envelopes", |value| {
        let envelopes = normalize_user_key_envelopes(value)?;
        Ok(proto::UserKeyEnvelopesNormalized {
            hash: user_key_envelopes_hash(&envelopes)?.to_vec(),
            key_envelopes: envelope_values(envelopes),
        })
    })?;
    Ok(NormalizeUserKeyEnvelopesResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn normalize_sealed_user_keyring_rpc(
    request: &NormalizeSealedUserKeyringRequest,
) -> Result<NormalizeSealedUserKeyringResponse, CoreError> {
    use normalize_sealed_user_keyring_response::Outcome;
    let answer = read_artifact(
        request.sealed_user_keyring.as_ref(),
        "sealed_user_keyring",
        |value| {
            let keyring = SealedUserKeyring::normalize(value)?;
            Ok(proto::SealedUserKeyringNormalized {
                hash: keyring.hash()?.to_vec(),
                sealed_user_keyring: Some(keyring_value(keyring)),
            })
        },
    )?;
    Ok(NormalizeSealedUserKeyringResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_user_device_head_artifacts_rpc(
    request: VerifyUserDeviceHeadArtifactsRequest,
) -> Result<VerifyUserDeviceHeadArtifactsResponse, CoreError> {
    use verify_user_device_head_artifacts_response::Outcome;
    let head = trusted_state(request.head, "head")?;
    let envelopes = request.key_envelopes.as_ref();
    let keyring = request.sealed_user_keyring.as_ref();
    let answer = match (envelopes, keyring) {
        (Some(_), Some(_)) => read_artifacts(
            [
                (envelopes, "key_envelopes"),
                (keyring, "sealed_user_keyring"),
            ],
            |[envelopes, keyring]| head_artifacts(&head, envelopes, keyring),
        )?,
        (Some(_), None) => read_artifact(envelopes, "key_envelopes", |envelopes| {
            Ok(HeadArtifacts {
                key_envelopes: user_key_envelopes_matching_state(&head, envelopes)?,
                sealed_user_keyring: None,
            })
        })?,
        (None, Some(_)) => read_artifact(keyring, "sealed_user_keyring", |keyring| {
            Ok(HeadArtifacts {
                key_envelopes: Vec::new(),
                sealed_user_keyring: SealedUserKeyring::matching_state(&head, keyring)?,
            })
        })?,
        (None, None) => {
            return Err(CoreError::InvalidArgument(
                "key_envelopes or sealed_user_keyring is required".to_owned(),
            ));
        }
    };
    Ok(VerifyUserDeviceHeadArtifactsResponse {
        outcome: Some(match answer {
            Ok(artifacts) => Outcome::Value(artifacts_value(artifacts)),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_user_device_state_bundle_rpc(
    request: VerifyUserDeviceStateBundleRequest,
) -> Result<VerifyUserDeviceStateBundleResponse, CoreError> {
    use verify_user_device_state_bundle_response::Outcome;
    let identity = RootIdentity::new(
        &request.user_id,
        &request.root_signing_public_key,
        &request.root_recovery_public_key,
    );
    let progress = request.progress.map(trusted_chain);
    let mut obligations = Obligations::new();
    let answer = read_artifacts(
        [
            (request.bundle.as_ref(), "bundle"),
            (request.link.as_ref(), "link"),
            (request.key_envelopes.as_ref(), "key_envelopes"),
            (request.sealed_user_keyring.as_ref(), "sealed_user_keyring"),
        ],
        |[bundle, link, envelopes, keyring]| {
            assert_bundle_shape(bundle)?;
            let mut run = ChainRun::start(&identity, progress, ChainMode::Link)?;
            run.advance(link, &mut obligations)?;
            let advance = run.finish()?;
            // The signature is an obligation by now: what follows is refused
            // behind it.
            let artifacts = match &advance.head {
                Some(head) => head_artifacts(head, envelopes, keyring)?,
                None => return Err(KeyingRefusal::error("a bundle's link was not read")),
            };
            Ok(proto::UserDeviceStateBundleVerified {
                advance: Some(chain_advance(advance)),
                artifacts: Some(artifacts_value(artifacts)),
            })
        },
    )?;
    Ok(VerifyUserDeviceStateBundleResponse {
        obligations: obligations.into_wire(),
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn normalize_user_device_state_bundle_rpc(
    request: &NormalizeUserDeviceStateBundleRequest,
) -> Result<NormalizeUserDeviceStateBundleResponse, CoreError> {
    use normalize_user_device_state_bundle_response::Outcome;
    let answer = read_artifacts(
        [
            (request.bundle.as_ref(), "bundle"),
            (request.link.as_ref(), "link"),
            (request.key_envelopes.as_ref(), "key_envelopes"),
            (request.sealed_user_keyring.as_ref(), "sealed_user_keyring"),
        ],
        |[bundle, link, envelopes, keyring]| {
            let (link, artifacts) = normalize_bundle(bundle, link, envelopes, keyring)?;
            Ok(proto::UserDeviceStateBundleNormalized {
                state: Some(state_value(link.state)),
                signature: JsValue::well_formed_str(link.signature).map(str::to_owned),
                added_device_keys: link
                    .added_device_keys
                    .iter()
                    .map(|keys| proto::UserDeviceAddedKeysPosition {
                        device_id: keys.device_id.to_owned(),
                        listed_at: u32::try_from(keys.listed_at).unwrap_or(u32::MAX),
                    })
                    .collect(),
                artifacts: Some(artifacts_value(artifacts)),
            })
        },
    )?;
    Ok(NormalizeUserDeviceStateBundleResponse {
        outcome: Some(match answer {
            Ok(value) => Outcome::Value(value),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}
