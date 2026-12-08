//! What the vectors cannot hold of the content-key target and sealed
//! artifact methods: how an answer is written, how a sealed text that
//! crosses in parts is measured and held to, and what a request must hold.

use tearleads_proto::v1::{
    CheckContainerKekSealedArtifactRequest, CheckContainerKekSealedArtifactResponse,
    ContainerKekPartHashRequest, ContainerKekPartHashResponse, DeriveContentKeyKekTargetsRequest,
    DeriveContentKeyKekTargetsResponse, ErrorResponse, KeyingErrorKind, KeyingVerificationCode,
    MeasureSealedContainerKekKeyringPartRequest, MeasureSealedContainerKekKeyringPartResponse,
    SealedContainerKekKeyringText, check_container_kek_sealed_artifact_request::Artifact,
    check_container_kek_sealed_artifact_response::Outcome, container_kek_part_hash_request::Part,
    container_kek_part_hash_response, derive_content_key_kek_targets_request::Evidence,
    derive_content_key_kek_targets_response,
};

use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;

const SERVICE: &str = "tearleads.core.v1.ContainerKeyingService";
const TARGETS: &str = include_str!("../keying/vectors/container/container_kek_targets.jsonl");
const SEALED: &str = include_str!("../keying/vectors/container/container_kek_sealed.jsonl");

/// The vector of `file` named `name`.
fn vector<'f>(file: &'f str, name: &str) -> &'f str {
    file.lines()
        .find(|line| line.starts_with(&format!(r#"{{"name":"{name}","#)))
        .unwrap()
}

/// The JSON of the value at `path` of a vector's line.
fn at(line: &str, path: &[&str]) -> String {
    let parsed = parse_canonical_json(line).unwrap();
    let mut value: &CanonicalJson<'_> = &parsed;
    for key in path {
        value = value.as_object().unwrap().get(key).unwrap();
    }
    value.to_canonical_string()
}

/// A vector's answer, which it records as a string of canonical JSON.
fn recorded(line: &str) -> String {
    let answer = at(line, &["ok"]);
    let answer = parse_canonical_json(&answer).unwrap();
    answer.as_str().unwrap().to_owned()
}

fn derive(evidence: Option<Evidence>) -> Result<DeriveContentKeyKekTargetsResponse, ErrorResponse> {
    rpc_call(
        &format!("{SERVICE}/DeriveContentKeyKekTargets"),
        &DeriveContentKeyKekTargetsRequest { evidence },
    )
}

fn derived(evidence: Evidence) -> String {
    match derive(Some(evidence)).unwrap().outcome {
        Some(derive_content_key_kek_targets_response::Outcome::Value(value)) => value,
        other => panic!("expected a value, got {other:?}"),
    }
}

#[test]
fn a_documents_targets_are_answered_as_lists_with_their_hash() {
    let line = vector(
        TARGETS,
        "deriveDocumentKekTargets of a document linked to two containers",
    );
    let answer = derived(Evidence::Document(artifact(&at(
        line,
        &["args", "crossing"],
    ))));
    let recorded = recorded(line);
    assert_eq!(
        at(&answer, &["documentKeyTargetHash"]),
        at(&recorded, &["documentKeyTargetHash"])
    );
    let first = at(&recorded, &["targets"]);
    let first = parse_canonical_json(&first).unwrap();
    let first = first
        .as_array()
        .unwrap()
        .first()
        .unwrap()
        .as_object()
        .unwrap();
    let field = |key| first.get(key).unwrap().to_canonical_string();
    // A target is its container, manifest hash, key epoch id, and key epoch.
    assert!(at(&answer, &["targets"]).starts_with(&format!(
        "[[{},{},{},{}],[",
        field("containerId"),
        field("containerManifestHash"),
        field("containerKeyEpochId"),
        field("containerKeyEpoch"),
    )));
}

#[test]
fn a_blobs_targets_are_answered_with_its_access_manifest() {
    let line = vector(
        TARGETS,
        "deriveBlobKekTargets of a blob bound to one document",
    );
    let answer = derived(Evidence::Blob(artifact(&at(line, &["args", "crossing"]))));
    let recorded = recorded(line);
    for key in [
        "blobKeyTargetHash",
        "blobAccessManifestHash",
        "organizationId",
        "activeBindingIds",
        "documentManifestHashes",
        "linkedContainerManifestHashes",
        "linkedContainerKeyEpochIds",
    ] {
        assert_eq!(at(&answer, &[key]), at(&recorded, &[key]), "{key}");
    }
    // A blob's target ends with its binding and its document.
    assert!(at(&answer, &["targets"]).ends_with(r#","binding-1","document-1"]]"#));
}

#[test]
fn a_derivation_needs_evidence_that_fits_one_artifact() {
    assert_malformed(&derive(None).unwrap_err(), "evidence is required");
    let long = format!(
        r#"{{"blobId":"{}"}}"#,
        "a".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES)
    );
    assert!(derive(Some(Evidence::Blob(artifact(&long)))).is_err());
    // Evidence that is not what `@tearleads/crypto` writes is refused.
    for evidence in [
        Evidence::Document(artifact("null")),
        Evidence::Document(artifact("{}")),
        Evidence::Blob(artifact(r#"{"bindings":[[]],"blobId":"blob-1"}"#)),
    ] {
        match derive(Some(evidence)).unwrap().outcome {
            Some(derive_content_key_kek_targets_response::Outcome::Refusal(refusal)) => {
                assert_eq!(refusal.kind(), KeyingErrorKind::Verification);
                assert_eq!(refusal.code(), KeyingVerificationCode::InvalidShape);
                assert!(refusal.message.starts_with("container KEK evidence "));
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }
}

fn part_hash(part: Part) -> String {
    let response: ContainerKekPartHashResponse = rpc_call(
        &format!("{SERVICE}/ContainerKekPartHash"),
        &ContainerKekPartHashRequest { part: Some(part) },
    )
    .unwrap();
    match response.outcome {
        Some(container_kek_part_hash_response::Outcome::Digest(digest)) => {
            format!(r#""{}""#, encode_lower_hex(&digest))
        }
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn each_part_is_hashed_under_its_own_domain() {
    let argument = |file, name, argument| {
        let line = vector(file, name);
        (artifact(&at(line, &["args", argument])), recorded(line))
    };
    let (targets, hash) = argument(
        TARGETS,
        "computeDocumentContentKeyTargetHash of one target",
        "targets",
    );
    assert_eq!(part_hash(Part::DocumentContentKeyTargets(targets)), hash);
    let (targets, hash) = argument(
        TARGETS,
        "computeBlobContentKeyTargetHash of one target",
        "targets",
    );
    assert_eq!(part_hash(Part::BlobContentKeyTargets(targets)), hash);
    let (manifest, hash) = argument(
        TARGETS,
        "computeBlobAccessManifestHash of a manifest",
        "manifest",
    );
    assert_eq!(part_hash(Part::BlobAccessManifest(manifest)), hash);
    let (keyring, hash) = argument(
        SEALED,
        "computeContainerKekKeyringHash of a keyring of one entry",
        "keyring",
    );
    assert_eq!(part_hash(Part::Keyring(keyring)), hash);
    let (bridge, hash) = argument(
        SEALED,
        "computeContainerKekPredecessorBridgeHash of a bridge",
        "bridge",
    );
    assert_eq!(part_hash(Part::PredecessorBridge(bridge)), hash);
}

fn measure(
    text: &str,
    before: Option<SealedContainerKekKeyringText>,
) -> MeasureSealedContainerKekKeyringPartResponse {
    rpc_call(
        &format!("{SERVICE}/MeasureSealedContainerKekKeyringPart"),
        &MeasureSealedContainerKekKeyringPartRequest {
            text: text.to_owned(),
            before,
        },
    )
    .unwrap()
}

fn check(
    artifact: Option<Artifact>,
    sealed_in_parts: Option<SealedContainerKekKeyringText>,
) -> Result<CheckContainerKekSealedArtifactResponse, ErrorResponse> {
    rpc_call(
        &format!("{SERVICE}/CheckContainerKekSealedArtifact"),
        &CheckContainerKekSealedArtifactRequest {
            artifact,
            sealed_in_parts,
        },
    )
}

fn accepted(artifact: Artifact, sealed_in_parts: Option<SealedContainerKekKeyringText>) -> u32 {
    match check(Some(artifact), sealed_in_parts).unwrap().outcome {
        Some(Outcome::ByteLength(byte_length)) => byte_length,
        other => panic!("expected a byte length, got {other:?}"),
    }
}

fn refused(
    artifact: Artifact,
    sealed_in_parts: Option<SealedContainerKekKeyringText>,
    message: &str,
) {
    match check(Some(artifact), sealed_in_parts).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => {
            assert_verification_refusal(&refusal, KeyingVerificationCode::InvalidShape, message);
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
}

/// The keyring of one entry, and its `sealed` text.
fn keyring() -> (String, String) {
    let line = vector(
        SEALED,
        "normalizeContainerKekKeyring of a keyring of one entry",
    );
    let keyring = at(line, &["args", "keyring"]);
    let sealed = at(&keyring, &["sealed"]).trim_matches('"').to_owned();
    (keyring, sealed)
}

#[test]
fn a_sealed_text_is_measured_part_by_part() {
    let (_, sealed) = keyring();
    let (first, rest) = sealed.split_at(60);
    let after_first = measure(first, None);
    assert_eq!(after_first.decoded_bytes, Some(45));
    let after_rest = measure(rest, after_first.measure);
    let measured = after_rest.measure.unwrap();
    assert_eq!(after_rest.decoded_bytes, Some(88));
    assert!(!measured.loose && !measured.invalid);
    assert_eq!((measured.characters, measured.padding), (120, 2));
    // A part after a padded one is no base64; one cut inside a group of
    // four is not canonical.
    let after_padding = measure("AAAA", Some(measured));
    assert_eq!(after_padding.decoded_bytes, None);
    assert!(after_padding.measure.unwrap().invalid);
    let (odd, end) = sealed.split_at(61);
    let cut = measure(end, measure(odd, None).measure);
    assert_eq!(cut.decoded_bytes, Some(88));
    assert!(cut.measure.unwrap().loose);
    // No text is the measure of none.
    let empty = measure("", None);
    assert_eq!(empty.decoded_bytes, Some(0));
    assert_eq!(
        empty.measure,
        Some(SealedContainerKekKeyringText::default())
    );
    let response: Result<MeasureSealedContainerKekKeyringPartResponse, _> = rpc_call(
        &format!("{SERVICE}/MeasureSealedContainerKekKeyringPart"),
        &MeasureSealedContainerKekKeyringPartRequest {
            text: "A".repeat(196_609),
            before: None,
        },
    );
    assert_malformed(
        &response.unwrap_err(),
        "text is larger than one part of a sealed keyring may be",
    );
}

#[test]
fn a_keyring_in_parts_is_held_to_what_its_parts_came_to() {
    let (keyring, sealed) = keyring();
    let stand_in = || artifact(&keyring.replace(&sealed, "sealed-in-parts"));
    let measured = measure(&sealed, None).measure;
    assert_eq!(accepted(Artifact::Keyring(artifact(&keyring)), None), 88);
    assert_eq!(accepted(Artifact::Keyring(stand_in()), measured), 88);
    // Without its measure the stand-in is the sealed text, and is none.
    refused(
        Artifact::Keyring(stand_in()),
        None,
        "container KEK keyring.sealed must be base64",
    );
    refused(
        Artifact::Keyring(stand_in()),
        measure(&format!("{sealed}\n"), None).measure,
        "container KEK keyring.sealed must use canonical base64",
    );
    refused(
        Artifact::Keyring(stand_in()),
        measure("!!!!", None).measure,
        "container KEK keyring.sealed must be base64",
    );
    refused(
        Artifact::Keyring(stand_in()),
        measure("AAAA", None).measure,
        "container KEK keyring sealed length is not a whole entry count",
    );
    let length = |key_epoch: &str| {
        Artifact::SealedLength(artifact(&format!(
            r#"{{"keyEpoch":{key_epoch},"sealed":"sealed-in-parts"}}"#
        )))
    };
    assert_eq!(accepted(length("2"), measured), 88);
    refused(
        length("3"),
        measured,
        "container KEK keyring sealed length does not match its key epoch",
    );
    refused(
        length("1"),
        measured,
        "container KEK keyring key epoch must be an integer in [2, MAX_CONTAINER_KEY_EPOCH]",
    );
    assert_eq!(
        accepted(Artifact::KeyringKeyEpoch(65_536.0), None),
        4_194_264
    );
    refused(
        Artifact::KeyringKeyEpoch(f64::NAN),
        None,
        "container KEK keyring key epoch must be an integer in [2, MAX_CONTAINER_KEY_EPOCH]",
    );
}

#[test]
fn a_sealed_length_that_is_no_object_holds_no_text() {
    for value in ["null", "7", r#""AAAA""#, "[]"] {
        match check(Some(Artifact::SealedLength(artifact(value))), None)
            .unwrap()
            .outcome
        {
            Some(Outcome::Refusal(refusal)) => {
                assert_eq!(refusal.kind(), KeyingErrorKind::Error);
                assert_eq!(refusal.message, "The string contains invalid characters.");
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }
}

#[test]
fn a_check_takes_one_artifact_and_parts_only_of_a_sealed_text() {
    assert_malformed(&check(None, None).unwrap_err(), "artifact is required");
    let measured = measure("AAAA", None).measure;
    let bridge = at(
        vector(SEALED, "normalizeContainerKekPredecessorBridge of a bridge"),
        &["args", "bridge"],
    );
    assert_eq!(
        accepted(Artifact::PredecessorBridge(artifact(&bridge)), None),
        48
    );
    for artifact in [
        Artifact::PredecessorBridge(artifact(&bridge)),
        Artifact::KeyringKeyEpoch(2.0),
    ] {
        assert_malformed(
            &check(Some(artifact), measured).unwrap_err(),
            "sealed_in_parts is of a keyring or a sealed length",
        );
    }
}
