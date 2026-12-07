//! The document content-key methods of `DocumentKeyingService`: bundles,
//! sealed keyrings, and predecessor bridges.
//!
//! Each reads its artifacts, runs the verifier in `keying::document`, and
//! writes what it returned. A normalizer's value crosses back as Protobuf
//! strings, which hold no lone surrogate, so each is guarded first as the
//! serializer guards it: `@tearleads/crypto` refused such a value no later
//! than where it hashed it.

use tearleads_proto::v1 as proto;

use crate::CoreError;
use crate::keying::document::{
    self, BridgeBinding, DocumentContentKeyBundle, DocumentContentKeyBundleInput,
    DocumentContentKeyKeyring, DocumentContentKeyPredecessorBridge, MAX_SEALED_KEYRING_PART_BYTES,
    SealedText,
};
use crate::keying::{
    JsValue, KeyingResult, KeyingVerificationCode, Obligations, read_artifact, read_artifacts,
    refuse,
};

fn text(text: impl AsRef<str>) -> String {
    text.as_ref().to_owned()
}

fn bundle_view(bundle: &DocumentContentKeyBundle<'_>) -> proto::DocumentContentKeyBundle {
    let hashes = |hashes: &[&str]| hashes.iter().map(text).collect();
    proto::DocumentContentKeyBundle {
        document_id: text(bundle.document_id.as_str()),
        organization_id: text(bundle.organization_id.as_str()),
        link_set_manifest_hash: text(bundle.link_set_manifest_hash),
        opening_container_manifest_hashes: hashes(&bundle.opening_container_manifest_hashes),
        authorizing_manifest_hashes: hashes(&bundle.authorizing_manifest_hashes),
        content_key_epoch: bundle.content_key_epoch,
        content_key_commitment: text(bundle.content_key_commitment),
        predecessor_bridge_hash: bundle.predecessor_bridge_hash.map(text),
        sealed_keyring_hash: bundle.sealed_keyring_hash.map(text),
        signer_user_id: text(bundle.signer_user_id.as_str()),
        signer_device_id: text(bundle.signer_device_id),
        signer_key_fingerprint: text(bundle.signer_key_fingerprint),
        signed_at: text(bundle.signed_at),
        signature: bundle.signature.map(|signature| text(signature.as_str())),
    }
}

fn keyring_view(keyring: &DocumentContentKeyKeyring<'_>) -> proto::DocumentContentKeyKeyring {
    proto::DocumentContentKeyKeyring {
        document_id: text(keyring.document_id.as_str()),
        content_key_epoch: keyring.content_key_epoch,
        content_key_commitment: text(keyring.content_key_commitment),
        iv: text(keyring.iv),
        sealed: keyring.sealed.map(text).unwrap_or_default(),
    }
}

fn bridge_view(
    bridge: &DocumentContentKeyPredecessorBridge<'_>,
) -> proto::DocumentContentKeyPredecessorBridge {
    proto::DocumentContentKeyPredecessorBridge {
        document_id: text(bridge.document_id.as_str()),
        predecessor_epoch: bridge.predecessor_epoch,
        predecessor_commitment: text(bridge.predecessor_commitment),
        successor_epoch: bridge.successor_epoch,
        successor_commitment: text(bridge.successor_commitment),
        iv: text(bridge.iv),
        wrapped_key: text(bridge.wrapped_key),
    }
}

/// How a request says its keyring's sealed text crossed. Only the bundle
/// verifier answers a request whose text is not measured yet.
fn sealed_text(
    in_parts: Option<&proto::SealedKeyringTextInParts>,
    may_be_pending: bool,
) -> Result<SealedText, CoreError> {
    match in_parts {
        None => Ok(SealedText::Whole),
        Some(parts) if !parts.pending => Ok(SealedText::InParts {
            canonical: parts.canonical,
            decoded_bytes: u64::from(parts.decoded_bytes),
        }),
        Some(_) if may_be_pending => Ok(SealedText::Unmeasured),
        Some(_) => Err(CoreError::InvalidArgument(
            "sealed_in_parts must be measured".to_owned(),
        )),
    }
}

fn refusal_of(answer: KeyingResult<()>) -> Option<proto::KeyingRefusal> {
    answer.err().map(Into::into)
}

pub(super) fn normalize_bundle(
    request: &proto::NormalizeDocumentContentKeyBundleRequest,
) -> Result<proto::NormalizeDocumentContentKeyBundleResponse, CoreError> {
    use proto::normalize_document_content_key_bundle_response::Outcome;
    let answer = read_artifact(request.bundle.as_ref(), "bundle", |bundle| {
        let bundle = if request.signed {
            DocumentContentKeyBundle::normalize_signed(bundle)?
        } else {
            DocumentContentKeyBundle::normalize_unsigned(bundle)?
        };
        bundle.guard()?;
        Ok(bundle_view(&bundle))
    })?;
    Ok(proto::NormalizeDocumentContentKeyBundleResponse {
        outcome: Some(match answer {
            Ok(bundle) => Outcome::Value(bundle),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn bundle_hash(
    request: &proto::DocumentContentKeyBundleHashRequest,
) -> Result<proto::DocumentContentKeyBundleHashResponse, CoreError> {
    use proto::document_content_key_bundle_hash_response::Outcome;
    let answer = read_artifact(
        request.bundle.as_ref(),
        "bundle",
        document::document_content_key_bundle_hash,
    )?;
    Ok(proto::DocumentContentKeyBundleHashResponse {
        outcome: Some(match answer {
            Ok(digest) => Outcome::Digest(digest.to_vec()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn bundle_signing_input(
    request: &proto::DocumentContentKeyBundleSigningInputRequest,
) -> Result<proto::DocumentContentKeyBundleSigningInputResponse, CoreError> {
    use proto::document_content_key_bundle_signing_input_response::Outcome;
    let answer = read_artifact(request.bundle.as_ref(), "bundle", |bundle| {
        let bundle = DocumentContentKeyBundle::normalize_unsigned(bundle)?;
        // The frame's guard refuses what the bundle's would, in the words
        // the signer met.
        let signing_bytes = bundle.signing_bytes()?;
        Ok(proto::DocumentContentKeyBundleSigningInput {
            bundle: Some(bundle_view(&bundle)),
            signing_bytes,
        })
    })?;
    Ok(proto::DocumentContentKeyBundleSigningInputResponse {
        outcome: Some(match answer {
            Ok(input) => Outcome::Value(input),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn verify_bundle(
    request: &proto::VerifyDocumentContentKeyBundleRequest,
) -> Result<proto::VerifyDocumentContentKeyBundleResponse, CoreError> {
    use proto::verify_document_content_key_bundle_response::Outcome;
    let sealed_text = sealed_text(request.sealed_in_parts.as_ref(), true)?;
    let mut obligations = Obligations::new();
    let answer = read_artifacts(
        [
            (request.bundle.as_ref(), "bundle"),
            (request.expected.as_ref(), "expected"),
            (request.predecessor_bridge.as_ref(), "predecessor_bridge"),
            (request.sealed_keyring.as_ref(), "sealed_keyring"),
        ],
        |[bundle, expected, predecessor_bridge, sealed_keyring]| {
            let verified = document::verify_document_content_key_bundle(
                &DocumentContentKeyBundleInput {
                    bundle,
                    signer_public_key: &request.signer_public_key,
                    expected,
                    expected_content_key_epoch: request.expected_content_key_epoch,
                    predecessor_bridge,
                    sealed_keyring,
                    // Expectations that are no object are refused before
                    // this is read.
                    require_sealed_keyring: expected
                        .as_record()
                        .map_or(expected, |expected| expected.get("requireSealedKeyring")),
                    sealed_text,
                },
                &mut obligations,
            )?;
            // With the sealed text unmeasured nothing is accepted: the
            // answer names the signature, and holds no bundle to build on.
            if sealed_text == SealedText::Unmeasured {
                return Ok(proto::DocumentContentKeyBundleVerified::default());
            }
            let unhashed = verified.unhashed_sealed_keyring.as_ref();
            Ok(proto::DocumentContentKeyBundleVerified {
                bundle: Some(bundle_view(&verified.bundle)),
                bundle_hash: verified.bundle_hash.to_vec(),
                sealed_keyring: unhashed.map(keyring_view),
                sealed_keyring_hash_mismatch: unhashed
                    .map(|_| document::sealed_keyring_hash_mismatch().into()),
            })
        },
    )?;
    Ok(proto::VerifyDocumentContentKeyBundleResponse {
        obligations: obligations.into_wire(),
        outcome: Some(match answer {
            Ok(verified) => Outcome::Value(verified),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn normalize_keyring(
    request: &proto::NormalizeDocumentContentKeyKeyringRequest,
) -> Result<proto::NormalizeDocumentContentKeyKeyringResponse, CoreError> {
    use proto::normalize_document_content_key_keyring_response::Outcome;
    let sealed_text = sealed_text(request.sealed_in_parts.as_ref(), false)?;
    let answer = read_artifact(request.keyring.as_ref(), "keyring", |keyring| {
        let keyring = DocumentContentKeyKeyring::normalize(keyring, sealed_text)?;
        keyring.guard()?;
        Ok(keyring_view(&keyring))
    })?;
    Ok(proto::NormalizeDocumentContentKeyKeyringResponse {
        outcome: Some(match answer {
            Ok(keyring) => Outcome::Value(keyring),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn keyring_hash(
    request: &proto::DocumentContentKeyKeyringHashRequest,
) -> Result<proto::DocumentContentKeyKeyringHashResponse, CoreError> {
    use proto::document_content_key_keyring_hash_response::Outcome;
    let answer = read_artifact(
        request.keyring.as_ref(),
        "keyring",
        document::document_content_key_keyring_hash,
    )?;
    Ok(proto::DocumentContentKeyKeyringHashResponse {
        outcome: Some(match answer {
            Ok(digest) => Outcome::Digest(digest.to_vec()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn check_sealed_keyring_length(
    request: &proto::CheckSealedDocumentContentKeyKeyringLengthRequest,
) -> Result<proto::CheckSealedDocumentContentKeyKeyringLengthResponse, CoreError> {
    let sealed_text = sealed_text(request.sealed_in_parts.as_ref(), false)?;
    let answer = read_artifact(request.keyring.as_ref(), "keyring", |keyring| {
        document::assert_sealed_keyring_length(keyring, request.content_key_epoch, sealed_text)
    })?;
    Ok(proto::CheckSealedDocumentContentKeyKeyringLengthResponse {
        refusal: refusal_of(answer),
    })
}

pub(super) fn expected_sealed_keyring_bytes(
    content_key_epoch: f64,
) -> proto::ExpectedSealedDocumentContentKeyKeyringBytesResponse {
    use proto::expected_sealed_document_content_key_keyring_bytes_response::Outcome;
    let answer = document::expected_sealed_keyring_bytes(content_key_epoch)
        .map(|bytes| u32::try_from(bytes).unwrap_or(u32::MAX));
    proto::ExpectedSealedDocumentContentKeyKeyringBytesResponse {
        outcome: Some(match answer {
            Ok(byte_length) => Outcome::ByteLength(byte_length),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    }
}

pub(super) fn measure_sealed_keyring_part(
    request: &proto::MeasureSealedDocumentContentKeyKeyringPartRequest,
) -> Result<proto::MeasureSealedDocumentContentKeyKeyringPartResponse, CoreError> {
    if request.text.len() > MAX_SEALED_KEYRING_PART_BYTES {
        return Err(CoreError::InvalidArgument(
            "text is larger than one part of a sealed keyring may be".to_owned(),
        ));
    }
    Ok(proto::MeasureSealedDocumentContentKeyKeyringPartResponse {
        decoded_bytes: document::sealed_keyring_part_bytes(&request.text, request.last),
    })
}

/// The refusal of an argument object the adapter did not send as one.
fn not_an_object<T>(what: &str) -> KeyingResult<T> {
    refuse(
        KeyingVerificationCode::InvalidShape,
        [what, " must be a plain object"].concat(),
    )
}

pub(super) fn check_keyring_entry(
    request: &proto::CheckDocumentContentKeyKeyringEntryRequest,
) -> Result<proto::CheckDocumentContentKeyKeyringEntryResponse, CoreError> {
    let answer = read_artifact(request.entry.as_ref(), "entry", |entry: JsValue<'_>| {
        let Some(entry) = entry.as_record() else {
            return not_an_object("document content-key keyring entry");
        };
        document::check_keyring_entry_commitment(
            entry.get("contentKeyCommitment"),
            entry.get("expectedCommitment"),
            entry.get("epochText"),
        )
    })?;
    Ok(proto::CheckDocumentContentKeyKeyringEntryResponse {
        refusal: refusal_of(answer),
    })
}

pub(super) fn normalize_bridge(
    request: &proto::NormalizeDocumentContentKeyPredecessorBridgeRequest,
) -> Result<proto::NormalizeDocumentContentKeyPredecessorBridgeResponse, CoreError> {
    use proto::normalize_document_content_key_predecessor_bridge_response::Outcome;
    let answer = read_artifact(request.bridge.as_ref(), "bridge", |bridge| {
        let bridge = DocumentContentKeyPredecessorBridge::normalize(bridge)?;
        bridge.guard()?;
        Ok(bridge_view(&bridge))
    })?;
    Ok(
        proto::NormalizeDocumentContentKeyPredecessorBridgeResponse {
            outcome: Some(match answer {
                Ok(bridge) => Outcome::Value(bridge),
                Err(refusal) => Outcome::Refusal(refusal.into()),
            }),
        },
    )
}

pub(super) fn bridge_hash(
    request: &proto::DocumentContentKeyPredecessorBridgeHashRequest,
) -> Result<proto::DocumentContentKeyPredecessorBridgeHashResponse, CoreError> {
    use proto::document_content_key_predecessor_bridge_hash_response::Outcome;
    let answer = read_artifact(
        request.bridge.as_ref(),
        "bridge",
        document::document_content_key_predecessor_bridge_hash,
    )?;
    Ok(proto::DocumentContentKeyPredecessorBridgeHashResponse {
        outcome: Some(match answer {
            Ok(digest) => Outcome::Digest(digest.to_vec()),
            Err(refusal) => Outcome::Refusal(refusal.into()),
        }),
    })
}

pub(super) fn check_bridge_binding(
    request: &proto::CheckDocumentContentKeyPredecessorBridgeBindingRequest,
) -> Result<proto::CheckDocumentContentKeyPredecessorBridgeBindingResponse, CoreError> {
    let answer = read_artifact(request.binding.as_ref(), "binding", |binding| {
        let Some(binding) = binding.as_record() else {
            return not_an_object("document content-key predecessor bridge");
        };
        document::check_bridge_binding(&BridgeBinding {
            document_id: binding.get("documentId"),
            predecessor_epoch: binding.get("predecessorEpoch"),
            predecessor_commitment: binding.get("predecessorCommitment"),
            successor_epoch: binding.get("successorEpoch"),
            successor_commitment: binding.get("successorCommitment"),
        })
    })?;
    Ok(
        proto::CheckDocumentContentKeyPredecessorBridgeBindingResponse {
            refusal: refusal_of(answer),
        },
    )
}
