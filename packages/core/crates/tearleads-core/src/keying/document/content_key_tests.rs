//! The document content-key port held to the TypeScript it replaced.

use super::js::number_or_nan;
use super::*;
use crate::encode_lower_hex;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{JsType, Obligations, refuse_error};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

fn accepted<'t>(answer: KeyingResult<()>) -> KeyingResult<Draft<'t>> {
    answer.map(|()| true.into())
}

fn bundle_answer<'t>(operation: &str, bundle: JsValue<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "normalizeUnsignedBundle" => {
            DocumentContentKeyBundle::normalize_unsigned(bundle).map(|bundle| bundle.draft())
        }
        "normalizeSignedBundle" => {
            DocumentContentKeyBundle::normalize_signed(bundle).map(|bundle| bundle.draft())
        }
        "bundleHash" => document_content_key_bundle_hash(bundle).map(hex),
        "bundleSigningFrame" => DocumentContentKeyBundle::normalize_unsigned(bundle)?
            .signing_bytes()
            .map(|frame| encode_lower_hex(&frame).into()),
        other => panic!("no operation {other}"),
    }
}

#[test]
fn the_bundle_normalizers_and_hashes_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/document/content_key_bundle.jsonl"),
        |operation, args| bundle_answer(operation, args.value("bundle")),
    );
    assert!(ran > 450, "{ran} vectors ran");
}

fn artifact_answer<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "normalizeKeyring" => {
            DocumentContentKeyKeyring::normalize(args.value("keyring"), SealedText::Whole)
                .map(|keyring| keyring.draft().expect("a keyring read whole"))
        }
        "keyringHash" => document_content_key_keyring_hash(args.value("keyring")).map(hex),
        "sealedKeyringLength" => accepted(assert_sealed_keyring_length(
            args.value("keyring"),
            number_or_nan(args.value("contentKeyEpoch")),
            SealedText::Whole,
        )),
        "expectedSealedKeyringBytes" => {
            expected_sealed_keyring_bytes(number_or_nan(args.value("contentKeyEpoch")))
                .map(|bytes| u32::try_from(bytes).unwrap().into())
        }
        "verifyKeyringEntry" => accepted(check_keyring_entry_commitment(
            args.value("contentKeyCommitment"),
            args.value("expectedCommitment"),
            args.value("epochText"),
        )),
        "normalizeBridge" => DocumentContentKeyPredecessorBridge::normalize(args.value("bridge"))
            .map(|bridge| bridge.draft()),
        "bridgeHash" => document_content_key_predecessor_bridge_hash(args.value("bridge")).map(hex),
        "createBridge" => accepted(check_bridge_binding(&BridgeBinding {
            document_id: args.value("documentId"),
            predecessor_epoch: args.value("predecessorEpoch"),
            predecessor_commitment: args.value("predecessorCommitment"),
            successor_epoch: args.value("successorEpoch"),
            successor_commitment: args.value("successorCommitment"),
        })),
        other => panic!("no operation {other}"),
    }
}

#[test]
fn the_keyring_and_bridge_verifiers_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/document/content_key_artifacts.jsonl"),
        artifact_answer,
    );
    assert!(ran > 550, "{ran} vectors ran");
}

/// What `verifyDocumentContentKeyBundle` answers for a vector: the verifier's
/// answer, unless the vector says the signature it reached does not hold.
fn verification_answer(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let signer_public_key = decode_canonical_base64(args.text("signerPublicKey")).unwrap();
    let JsType::Bool(signature_holds) = args.value("signatureHolds").classify() else {
        panic!("signatureHolds must be a flag");
    };
    let mut obligations = Obligations::new();
    let answer = verify_document_content_key_bundle(
        &DocumentContentKeyBundleInput {
            bundle: args.value("bundle"),
            signer_public_key: &signer_public_key,
            expected: args.value("expected"),
            expected_content_key_epoch: number_or_nan(
                args.record("expected").get("expectedContentKeyEpoch"),
            ),
            predecessor_bridge: args.value("predecessorBridge"),
            sealed_keyring: args.value("sealedKeyring"),
            require_sealed_keyring: args.value("requireSealedKeyring"),
            sealed_text: SealedText::Whole,
        },
        &mut obligations,
    );
    match obligations.as_slice() {
        [] => {}
        [obligation] => {
            assert_eq!(obligation.public_key, signer_public_key);
            assert_eq!(obligation.signature.len(), 4627);
            if !signature_holds {
                return Err(obligation.failure.clone());
            }
        }
        more => panic!("a bundle has one signature, not {}", more.len()),
    }
    let verified = answer?;
    assert!(verified.unhashed_sealed_keyring.is_none());
    Ok(Draft::object([
        ("bundle", verified.bundle.draft()),
        ("bundleHash", hex(verified.bundle_hash)),
    ]))
}

#[test]
fn the_bundle_verifier_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/document/content_key_bundle_verification.jsonl"),
        |operation, args| {
            assert_eq!(operation, "verifyBundle");
            verification_answer(args)
        },
    );
    assert!(ran > 65, "{ran} vectors ran");
}

#[test]
fn expectations_that_are_no_object_are_a_plain_error() {
    // The adapter always sends an object; this is what stands behind it.
    let refusal = refuse_error::<()>("document content-key bundle expectations must be an object")
        .unwrap_err();
    assert_eq!(refusal.verification_code(), None);
}
