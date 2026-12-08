//! The content-key target derivations and the sealed container KEK
//! artifacts held to the TypeScript they replace.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from
//! `keying/containerKek` before the core replaced it.

use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsString, JsValue, KeyingResult};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

fn texts<'t>(texts: &[JsString<'t>]) -> Draft<'t> {
    Draft::Array(texts.iter().map(|text| (*text).into()).collect())
}

/// The property `key` of the property `of` of a vector's `input`.
fn input<'t>(args: Arguments<'t>, of: &str, key: &str) -> JsValue<'t> {
    let value = args.record("input").get(of);
    value.as_record().unwrap().get(key)
}

/// What `deriveDocumentKekTargets` returns for a vector's scene.
fn derive_document(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let derived = derive_document_kek_targets(args.value("crossing"))?;
    let targets = &derived.targets;
    let state = input(args, "documentManifest", "state");
    Ok(Draft::object([
        (
            "documentId",
            state.as_record().unwrap().get("documentId").into(),
        ),
        (
            "linkSetManifestHash",
            input(args, "documentManifest", "manifestHash").into(),
        ),
        (
            "linkedContainerManifestHashes",
            Draft::Array(
                targets
                    .iter()
                    .map(|target| target.container_manifest_hash.into())
                    .collect(),
            ),
        ),
        (
            "linkedContainerKeyEpochIds",
            Draft::Array(
                targets
                    .iter()
                    .map(|target| target.container_key_epoch_id.into())
                    .collect(),
            ),
        ),
        (
            "targets",
            Draft::Array(targets.iter().map(ContainerKekTarget::draft).collect()),
        ),
        (
            "documentKeyTargetHash",
            hex(derived.document_key_target_hash),
        ),
    ]))
}

/// What `deriveBlobKekTargets` returns for a vector's scene.
fn derive_blob(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let derived = derive_blob_kek_targets(args.value("crossing"))?;
    let manifest = &derived.manifest;
    Ok(Draft::object([
        ("blobId", args.record("input").get("blobId").into()),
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
            Draft::Array(
                derived
                    .targets
                    .iter()
                    .map(BlobContentKeyTarget::draft)
                    .collect(),
            ),
        ),
        ("blobKeyTargetHash", hex(derived.blob_key_target_hash)),
        (
            "blobAccessManifestHash",
            hex(derived.blob_access_manifest_hash),
        ),
    ]))
}

#[test]
fn content_key_targets_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_kek_targets.jsonl"),
        |operation, args| match operation {
            "computeDocumentContentKeyTargetHash" => {
                document_content_key_target_hash(args.value("targets")).map(hex)
            }
            "computeBlobContentKeyTargetHash" => {
                blob_content_key_target_hash(args.value("targets")).map(hex)
            }
            "computeBlobAccessManifestHash" => {
                blob_access_manifest_hash(args.value("manifest")).map(hex)
            }
            "deriveDocumentKekTargets" => derive_document(args),
            "deriveBlobKekTargets" => derive_blob(args),
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 600, "{ran} vectors ran");
}

/// The measure of `text` read in parts of `length` characters.
fn in_parts(text: &str, length: usize) -> SealedMeasure {
    let characters: Vec<char> = text.chars().collect();
    characters
        .chunks(length)
        .map(|part| part.iter().collect::<String>())
        .fold(SealedMeasure::default(), |measure, part| {
            measure.then(&part)
        })
}

/// What a text spells, whole and in parts: the two must agree. A string
/// with a lone surrogate is no text a part can hold, and is no base64.
fn spells(text: JsValue<'_>) -> Draft<'_> {
    let whole = text.well_formed_str().map(|text| {
        let whole = SealedMeasure::of(text.into());
        for length in [4, 8, 12, 64] {
            let parts = in_parts(text, length);
            assert_eq!(parts.decoded_bytes(), whole.decoded_bytes(), "{text:?}");
            assert_eq!(parts.canonical_bytes(), whole.canonical_bytes(), "{text:?}");
        }
        whole
    });
    let decoded = whole.and_then(SealedMeasure::decoded_bytes);
    let canonical = whole.and_then(SealedMeasure::canonical_bytes);
    Draft::object([
        ("base64", decoded.is_some().into()),
        ("canonical", canonical.is_some().into()),
        ("decodedBytes", decoded.into()),
    ])
}

#[test]
fn sealed_artifacts_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/container_kek_sealed.jsonl"),
        |operation, args| match operation {
            "normalizeContainerKekKeyring" => {
                ContainerKekKeyring::normalize(args.value("keyring"), SealedText::Whole)
                    .map(|keyring| keyring.draft())
            }
            "computeContainerKekKeyringHash" => {
                container_kek_keyring_hash(args.value("keyring")).map(hex)
            }
            "assertSealedContainerKekKeyringLength" => {
                let input = args.record("input");
                let keyring = input.get("keyring").as_record().unwrap();
                assert_sealed_container_kek_keyring_length(
                    Some(keyring.get("sealed")),
                    input.get("keyEpoch").as_number().unwrap_or(f64::NAN),
                    SealedText::Whole,
                )
                .map(|_| true.into())
            }
            "expectedSealedContainerKekKeyringBytes" => {
                let key_epoch = args.value("keyEpoch").as_number().unwrap_or(f64::NAN);
                expected_sealed_container_kek_keyring_bytes(key_epoch).map(Into::into)
            }
            "normalizeContainerKekPredecessorBridge" => {
                ContainerKekPredecessorBridge::normalize(args.value("bridge"))
                    .map(|bridge| bridge.draft())
            }
            "computeContainerKekPredecessorBridgeHash" => {
                container_kek_predecessor_bridge_hash(args.value("bridge")).map(hex)
            }
            "sealedTextSpells" => Ok(spells(args.value("text"))),
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 700, "{ran} vectors ran");
}

/// A keyring whose sealed text crossed in parts is held to what its parts
/// came to, and its stand-in is not read.
#[test]
fn a_keyring_in_parts_is_held_to_its_measure() {
    let line = include_str!("../../vectors/container/container_kek_sealed.jsonl")
        .lines()
        .find(|line| line.contains("normalizeContainerKekKeyring of a keyring of one entry"))
        .unwrap();
    let ran = replay(line, |_, args| {
        let keyring = args.value("keyring");
        let whole = ContainerKekKeyring::normalize(keyring, SealedText::Whole)?;
        let measure = SealedMeasure::default().then(whole.sealed);
        let measured = |measure| {
            ContainerKekKeyring::normalize(keyring, SealedText::InParts(measure))
                .map(|keyring| keyring.sealed_bytes)
                .map_err(|refusal| refusal.message)
        };
        assert_eq!(measured(measure), Ok(88));
        // Sixty-five thousand five hundred thirty-five entries are the most.
        let longest = SealedMeasure::default().then(&"A".repeat(8));
        // The measure of canonical text that spells `bytes` bytes.
        let of_bytes = |bytes: u32| {
            let padding = (3 - bytes % 3) % 3;
            SealedMeasure {
                characters: bytes.div_ceil(3) * 4,
                padding,
                ..longest
            }
        };
        assert_eq!(
            of_bytes(24 + 64 * 65_536).canonical_bytes(),
            Some(4_194_328)
        );
        assert_eq!(measured(of_bytes(24 + 64 * 65_535)), Ok(4_194_264));
        for (measure, message) in [
            (
                SealedMeasure {
                    invalid: true,
                    ..measure
                },
                "container KEK keyring.sealed must be base64",
            ),
            (
                SealedMeasure {
                    loose: true,
                    ..measure
                },
                "container KEK keyring.sealed must use canonical base64",
            ),
            (
                of_bytes(24),
                "container KEK keyring sealed length is not a whole entry count",
            ),
            (
                of_bytes(24 + 63),
                "container KEK keyring sealed length is not a whole entry count",
            ),
            (
                of_bytes(24 + 64 * 65_536),
                "container KEK keyring sealed length is not a whole entry count",
            ),
        ] {
            assert_eq!(measured(measure), Err(message.to_owned()));
        }
        let sealed_at = |measure, key_epoch| {
            assert_sealed_container_kek_keyring_length(
                Some(keyring),
                key_epoch,
                SealedText::InParts(measure),
            )
            .map_err(|refusal| refusal.message)
        };
        assert_eq!(sealed_at(measure, 2.0), Ok(88));
        assert_eq!(
            sealed_at(
                SealedMeasure {
                    loose: true,
                    ..measure
                },
                2.0
            ),
            Ok(88)
        );
        assert_eq!(
            sealed_at(measure, 3.0),
            Err("container KEK keyring sealed length does not match its key epoch".to_owned())
        );
        assert_eq!(
            sealed_at(
                SealedMeasure {
                    invalid: true,
                    ..measure
                },
                2.0
            ),
            Err("The string contains invalid characters.".to_owned())
        );
        Ok(whole.draft())
    });
    assert_eq!(ran, 1);
}
