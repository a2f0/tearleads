use tearleads_proto::v1 as proto;
use tearleads_proto::v1::KeyingVerificationCode;

use super::content_key_fixtures::{
    MANIFEST, SERVICE, SIGNER_PUBLIC_KEY, bridge, bundle, call, keyring, keyring_hash,
    one_manifest, sealed_bytes, verify, verify_request, zeros,
};
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};

use proto::verify_document_content_key_bundle_response::Outcome as Verified;

#[test]
fn an_accepted_bundle_is_answered_with_its_signature_left_to_check() {
    let keyring = keyring(2, &zeros(sealed_bytes(2)));
    let bundle = bundle(&keyring_hash(&keyring), &one_manifest());
    let response = verify(&verify_request(&bundle, &keyring));

    let [obligation] = response.obligations.as_slice() else {
        panic!("expected one obligation, got {:?}", response.obligations);
    };
    assert_eq!(obligation.signature, vec![0; 4627]);
    assert_eq!(obligation.public_key, SIGNER_PUBLIC_KEY);
    assert!(obligation.message.starts_with(
        br#"{"domain":"tearleads.keying.document-content-key-bundle-signing","payload":{"#
    ));
    assert_verification_refusal(
        obligation.failure.as_ref().unwrap(),
        KeyingVerificationCode::SignatureMismatch,
        "document content-key bundle signature verification failed",
    );
    let Some(Verified::Value(verified)) = response.outcome else {
        panic!("expected a value, got {:?}", response.outcome);
    };
    let view = verified.bundle.unwrap();
    assert_eq!(view.document_id, "document-1");
    assert_eq!(view.content_key_epoch, 2);
    assert_eq!(view.signature, Some(zeros(4627)));
    assert_eq!(verified.bundle_hash.len(), 32);
    assert_eq!(verified.sealed_keyring, None);
    assert_eq!(verified.sealed_keyring_hash_mismatch, None);
}

#[test]
fn a_refusal_before_the_signature_has_no_obligation_and_one_after_it_has() {
    let keyring = keyring(2, &zeros(sealed_bytes(2)));
    let bundle = bundle(&keyring_hash(&keyring), &one_manifest());

    let mut later_epoch = verify_request(&bundle, &keyring);
    later_epoch.expected_content_key_epoch = f64::INFINITY;
    let response = verify(&later_epoch);
    assert_eq!(response.obligations.len(), 0);
    let Some(Verified::Refusal(refusal)) = response.outcome else {
        panic!("expected a refusal, got {:?}", response.outcome);
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::Rollback,
        "document content-key bundle contentKeyEpoch regresses behind expected epoch",
    );

    let mut no_bridge = verify_request(&bundle, &keyring);
    no_bridge.predecessor_bridge = Some(artifact("null"));
    let response = verify(&no_bridge);
    assert_eq!(response.obligations.len(), 1);
    let Some(Verified::Refusal(refusal)) = response.outcome else {
        panic!("expected a refusal, got {:?}", response.outcome);
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::MissingDependency,
        "document content-key bundle requires its committed predecessor bridge",
    );
}

#[test]
fn expectations_that_are_no_object_are_refused_as_a_plain_error() {
    let keyring = keyring(2, &zeros(sealed_bytes(2)));
    let bundle = bundle(&keyring_hash(&keyring), &one_manifest());
    let mut request = verify_request(&bundle, &keyring);
    request.expected = Some(artifact("1"));
    let response = verify(&request);
    assert_eq!(response.obligations.len(), 0);
    let Some(Verified::Refusal(refusal)) = response.outcome else {
        panic!("expected a refusal, got {:?}", response.outcome);
    };
    assert_eq!(refusal.kind, i32::from(proto::KeyingErrorKind::Error));
    assert_eq!(
        refusal.message,
        "document content-key bundle expectations must be an object"
    );
}

#[test]
fn a_bundle_is_held_to_its_limit_of_authorizing_manifests() {
    use proto::normalize_document_content_key_bundle_response::Outcome;
    let hashes = |count: usize| {
        (0..count)
            .map(|index| format!(r#""{index:064x}""#))
            .collect::<Vec<_>>()
            .join(",")
    };
    let normalize = |authorizing: &str| -> proto::NormalizeDocumentContentKeyBundleResponse {
        call(
            "NormalizeDocumentContentKeyBundle",
            &proto::NormalizeDocumentContentKeyBundleRequest {
                bundle: Some(artifact(&bundle(MANIFEST, authorizing))),
                signed: true,
            },
        )
    };
    match normalize(&hashes(6400)).outcome {
        Some(Outcome::Value(view)) => assert_eq!(view.authorizing_manifest_hashes.len(), 6400),
        other => panic!("expected a bundle, got {other:?}"),
    }
    match normalize(&hashes(6401)).outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "document content-key bundle.authorizingManifestHashes exceeds MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn measure(text: &str, last: bool) -> Option<u32> {
    let response: proto::MeasureSealedDocumentContentKeyKeyringPartResponse = call(
        "MeasureSealedDocumentContentKeyKeyringPart",
        &proto::MeasureSealedDocumentContentKeyKeyringPartRequest {
            text: text.to_owned(),
            last,
        },
    );
    response.decoded_bytes
}

#[test]
fn a_part_of_a_sealed_text_is_measured_only_if_the_text_can_be_canonical() {
    assert_eq!(measure("Zm9vYmFy", false), Some(6));
    assert_eq!(measure("Zm9vYmFy", true), Some(6));
    assert_eq!(measure("Zm9vYg==", true), Some(4));
    assert_eq!(measure("", true), Some(0));
    // Padding ends a text, so a padded part is the last or none.
    assert_eq!(measure("Zm9vYg==", false), None);
    assert_eq!(measure("Zm9vYmE=", false), None);
    assert_eq!(measure("Zm9vYh==", true), None);
    assert_eq!(measure("Zm9vY", true), None);
    assert_eq!(measure("Zm9v\n", true), None);
    assert_eq!(measure("Zm9\u{fffd}", true), None);

    let oversized = rpc_call::<_, proto::MeasureSealedDocumentContentKeyKeyringPartResponse>(
        &format!("{SERVICE}/MeasureSealedDocumentContentKeyKeyringPart"),
        &proto::MeasureSealedDocumentContentKeyKeyringPartRequest {
            text: "A".repeat(196_612),
            last: true,
        },
    )
    .unwrap_err();
    assert_malformed(
        &oversized,
        "text is larger than one part of a sealed keyring may be",
    );
}

fn in_parts(canonical: bool, decoded_bytes: usize) -> proto::SealedKeyringTextInParts {
    proto::SealedKeyringTextInParts {
        canonical,
        decoded_bytes: u32::try_from(decoded_bytes).unwrap(),
        pending: false,
    }
}

#[test]
fn a_keyring_whose_sealed_text_crossed_in_parts_is_held_to_what_the_parts_came_to() {
    use proto::normalize_document_content_key_keyring_response::Outcome;
    let normalize = |parts| -> proto::NormalizeDocumentContentKeyKeyringResponse {
        call(
            "NormalizeDocumentContentKeyKeyring",
            &proto::NormalizeDocumentContentKeyKeyringRequest {
                keyring: Some(artifact(&keyring(7000, "sealed-in-parts"))),
                sealed_in_parts: parts,
            },
        )
    };
    match normalize(Some(in_parts(true, sealed_bytes(7000)))).outcome {
        Some(Outcome::Value(view)) => {
            assert_eq!(view.content_key_epoch, 7000);
            assert_eq!(view.sealed, "");
        }
        other => panic!("expected a keyring, got {other:?}"),
    }
    let refused = |parts, message: &str| match normalize(parts).outcome {
        Some(Outcome::Refusal(refusal)) => {
            assert_verification_refusal(&refusal, KeyingVerificationCode::InvalidShape, message);
        }
        other => panic!("expected a refusal, got {other:?}"),
    };
    refused(
        Some(in_parts(false, sealed_bytes(7000))),
        "document content-key keyring.sealed must use canonical base64",
    );
    refused(
        Some(in_parts(true, sealed_bytes(7000) + 1)),
        "document content-key keyring sealed length does not match its contentKeyEpoch",
    );
    // Without the parts, the stand-in is the sealed text, and is no base64.
    refused(
        None,
        "document content-key keyring.sealed must use canonical base64",
    );
}

#[test]
fn a_bundle_whose_keyring_crossed_in_parts_leaves_the_keyring_hash_to_its_caller() {
    let stand_in = keyring(2, "sealed-in-parts");
    let bundle = bundle(MANIFEST, &one_manifest());
    let mut request = verify_request(&bundle, &stand_in);
    request.sealed_in_parts = Some(in_parts(true, sealed_bytes(2)));
    let response = verify(&request);
    assert_eq!(response.obligations.len(), 1);
    let Some(Verified::Value(verified)) = response.outcome else {
        panic!("expected a value, got {:?}", response.outcome);
    };
    let keyring = verified.sealed_keyring.unwrap();
    assert_eq!(keyring.document_id, "document-1");
    assert_eq!(keyring.content_key_epoch, 2);
    assert_eq!(keyring.sealed, "");
    assert_verification_refusal(
        &verified.sealed_keyring_hash_mismatch.unwrap(),
        KeyingVerificationCode::HashMismatch,
        "document content-key bundle sealedKeyringHash does not match sealed keyring",
    );

    // With the text not measured yet, the answer names the signature to
    // check first and holds nothing to accept.
    let pending = proto::SealedKeyringTextInParts {
        pending: true,
        ..proto::SealedKeyringTextInParts::default()
    };
    request.sealed_in_parts = Some(pending);
    let response = verify(&request);
    assert_eq!(response.obligations.len(), 1);
    assert_eq!(
        response.outcome,
        Some(Verified::Value(
            proto::DocumentContentKeyBundleVerified::default()
        ))
    );
    let unmeasured = rpc_call::<_, proto::NormalizeDocumentContentKeyKeyringResponse>(
        &format!("{SERVICE}/NormalizeDocumentContentKeyKeyring"),
        &proto::NormalizeDocumentContentKeyKeyringRequest {
            keyring: Some(artifact(&stand_in)),
            sealed_in_parts: Some(pending),
        },
    )
    .unwrap_err();
    assert_malformed(&unmeasured, "sealed_in_parts must be measured");

    // All else of the keyring is still checked before its hash is left over.
    request.sealed_in_parts = Some(in_parts(true, sealed_bytes(3)));
    let Some(Verified::Refusal(refusal)) = verify(&request).outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "document content-key keyring sealed length does not match its contentKeyEpoch",
    );
}

#[test]
fn the_checks_answer_with_a_refusal_or_with_none() {
    let length = |keyring: &str, content_key_epoch: f64, parts| {
        let response: proto::CheckSealedDocumentContentKeyKeyringLengthResponse = call(
            "CheckSealedDocumentContentKeyKeyringLength",
            &proto::CheckSealedDocumentContentKeyKeyringLengthRequest {
                keyring: Some(artifact(keyring)),
                content_key_epoch,
                sealed_in_parts: parts,
            },
        );
        response.refusal.map(|refusal| refusal.message)
    };
    let sealed = format!(r#"{{"sealed":"{}","contentKeyEpoch":2}}"#, zeros(88));
    assert_eq!(length(&sealed, 2.0, None), None);
    assert_eq!(
        length(&sealed, 3.0, None).as_deref(),
        Some("document content-key keyring sealed length does not match its contentKeyEpoch")
    );
    let stand_in = r#"{"sealed":"sealed-in-parts","contentKeyEpoch":2}"#;
    assert_eq!(length(stand_in, 2.0, Some(in_parts(true, 88))), None);
    assert_eq!(
        length(stand_in, 2.0, Some(in_parts(false, 88))).as_deref(),
        Some("document content-key keyring.sealed must use canonical base64")
    );

    let bytes = |content_key_epoch: f64| {
        use proto::expected_sealed_document_content_key_keyring_bytes_response::Outcome;
        let response: proto::ExpectedSealedDocumentContentKeyKeyringBytesResponse = call(
            "ExpectedSealedDocumentContentKeyKeyringBytes",
            &proto::ExpectedSealedDocumentContentKeyKeyringBytesRequest { content_key_epoch },
        );
        match response.outcome {
            Some(Outcome::ByteLength(bytes)) => Ok(bytes),
            Some(Outcome::Refusal(refusal)) => Err(refusal.message),
            None => panic!("expected an outcome"),
        }
    };
    assert_eq!(bytes(2.0), Ok(88));
    assert_eq!(bytes(65536.0), Ok(4_194_264));
    assert!(bytes(65537.0).is_err());
    assert!(bytes(f64::NAN).is_err());

    let entry = |entry: &str| {
        let response: proto::CheckDocumentContentKeyKeyringEntryResponse = call(
            "CheckDocumentContentKeyKeyringEntry",
            &proto::CheckDocumentContentKeyKeyringEntryRequest {
                entry: Some(artifact(entry)),
            },
        );
        response.refusal.map(|refusal| refusal.message)
    };
    assert_eq!(
        entry(r#"{"contentKeyCommitment":"a","expectedCommitment":"a","epochText":"3"}"#),
        None
    );
    assert_eq!(
        entry(r#"{"contentKeyCommitment":"a","expectedCommitment":"b","epochText":"3"}"#)
            .as_deref(),
        Some(
            "document content-key keyring entry for epoch 3 does not match expected epoch commitment"
        )
    );
    assert_eq!(
        entry("[]").as_deref(),
        Some("document content-key keyring entry must be a plain object")
    );

    let binding = |binding: &str| {
        let response: proto::CheckDocumentContentKeyPredecessorBridgeBindingResponse = call(
            "CheckDocumentContentKeyPredecessorBridgeBinding",
            &proto::CheckDocumentContentKeyPredecessorBridgeBindingRequest {
                binding: Some(artifact(binding)),
            },
        );
        response.refusal.map(|refusal| refusal.message)
    };
    assert_eq!(
        binding(
            r#"{"documentId":"d","predecessorEpoch":1,"predecessorCommitment":"a","successorEpoch":2,"successorCommitment":"b"}"#
        ),
        None
    );
    assert_eq!(
        binding(
            r#"{"documentId":"d","predecessorEpoch":1,"predecessorCommitment":"a","successorEpoch":2,"successorCommitment":"a"}"#
        )
        .as_deref(),
        Some("document content-key predecessor bridge must connect distinct epoch commitments")
    );
    assert_eq!(
        binding("null").as_deref(),
        Some("document content-key predecessor bridge must be a plain object")
    );
}

#[test]
fn the_normalizers_answer_with_what_they_read_or_with_their_refusal() {
    use proto::document_content_key_bundle_signing_input_response::Outcome as SigningInput;
    use proto::normalize_document_content_key_predecessor_bridge_response::Outcome as Bridge;

    let response: proto::NormalizeDocumentContentKeyPredecessorBridgeResponse = call(
        "NormalizeDocumentContentKeyPredecessorBridge",
        &proto::NormalizeDocumentContentKeyPredecessorBridgeRequest {
            bridge: Some(artifact(&bridge())),
        },
    );
    match response.outcome {
        Some(Bridge::Value(view)) => {
            assert_eq!((view.predecessor_epoch, view.successor_epoch), (1, 2));
            assert_eq!(view.wrapped_key, zeros(48));
        }
        other => panic!("expected a bridge, got {other:?}"),
    }

    // An unsigned bundle is one without a signature: a signed one has a key
    // too many.
    let signed = bundle(MANIFEST, &one_manifest());
    let unsigned = signed.replace(&format!(r#","signature":"{}""#, zeros(4627)), "");
    let signing_input = |bundle: &str| -> proto::DocumentContentKeyBundleSigningInputResponse {
        call(
            "DocumentContentKeyBundleSigningInput",
            &proto::DocumentContentKeyBundleSigningInputRequest {
                bundle: Some(artifact(bundle)),
            },
        )
    };
    match signing_input(&unsigned).outcome {
        Some(SigningInput::Value(input)) => {
            assert_eq!(input.bundle.unwrap().signature, None);
            assert!(input.signing_bytes.starts_with(br#"{"domain":"#));
        }
        other => panic!("expected a signing input, got {other:?}"),
    }
    match signing_input(&signed).outcome {
        Some(SigningInput::Refusal(refusal)) => {
            assert!(
                refusal
                    .message
                    .starts_with("document content-key bundle has unexpected keys: ")
            );
        }
        other => panic!("expected a refusal, got {other:?}"),
    }

    let absent = rpc_call::<_, proto::NormalizeDocumentContentKeyKeyringResponse>(
        &format!("{SERVICE}/NormalizeDocumentContentKeyKeyring"),
        &proto::NormalizeDocumentContentKeyKeyringRequest {
            keyring: None,
            sealed_in_parts: None,
        },
    )
    .unwrap_err();
    assert_malformed(&absent, "keyring is required");
}
