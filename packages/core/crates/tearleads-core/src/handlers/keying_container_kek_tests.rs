//! What the vectors cannot hold of the container KEK methods: how a request
//! is bounded, how an answer is written, and the public key that crosses
//! beside its evidence.

use tearleads_proto::v1::{
    ArtifactJson, ContainerKekPartHashRequest, ContainerKekPartHashResponse,
    DeriveContainerKekRecipientTargetsRequest, DeriveContainerKekRecipientTargetsResponse,
    KeyingVerificationCode, VerifyContainerKekStateRequest, VerifyContainerKekStateResponse,
    container_kek_part_hash_request::Part, container_kek_part_hash_response,
    derive_container_kek_recipient_targets_response, verify_container_kek_state_response::Outcome,
};

use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;

const SERVICE: &str = "tearleads.core.v1.ContainerKeyingService";

/// The vector the TypeScript recorded whose name ends with `name`.
fn vector(name: &str) -> String {
    include_str!("../keying/vectors/container/container_kek_state.jsonl")
        .lines()
        .find(|line| line.starts_with(&format!(r#"{{"name":"verifyContainerKekState of {name}","#)))
        .unwrap()
        .to_owned()
}

/// A root that `alice` holds.
fn root() -> String {
    vector("a root")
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
fn recorded(line: &str, key: &str) -> String {
    let answer = at(line, &["ok"]);
    let answer = parse_canonical_json(&answer).unwrap();
    at(answer.as_str().unwrap(), &[key])
}

/// The root's current manifest as evidence holds it, and its public key.
fn manifest_and_key(line: &str) -> (String, String) {
    let manifest = at(line, &["args", "crossing", "containerManifest"]);
    let key = at(
        line,
        &[
            "args",
            "crossing",
            "containerManifest",
            "containerKeyPublicKey",
        ],
    );
    (manifest, key.trim_matches('"').to_owned())
}

fn evidence(manifest: &str) -> ArtifactJson {
    artifact(&format!(
        r#"{{"allowHistoricalParentEpoch":false,"containerManifest":{manifest},"parentKekState":null}}"#
    ))
}

/// The root's key state as a request carries it, its public key in its
/// evidence.
fn request(line: &str) -> VerifyContainerKekStateRequest {
    let (manifest, _) = manifest_and_key(line);
    VerifyContainerKekStateRequest {
        key_epoch: Some(artifact(&at(line, &["args", "input", "keyEpoch"]))),
        wraps: Some(artifact(&at(line, &["args", "input", "wraps"]))),
        user_recipient_keys: Some(artifact(&at(line, &["args", "input", "userRecipientKeys"]))),
        evidence: Some(evidence(&manifest)),
        container_key_public_key: None,
    }
}

/// The same request with the public key beside the evidence.
fn request_with_key_apart(line: &str, public_key: &str) -> VerifyContainerKekStateRequest {
    let (manifest, key) = manifest_and_key(line);
    let without_key = manifest.replace(&format!(r#""containerKeyPublicKey":"{key}","#), "");
    assert_ne!(without_key, manifest);
    VerifyContainerKekStateRequest {
        evidence: Some(evidence(&without_key)),
        container_key_public_key: Some(public_key.to_owned()),
        ..request(line)
    }
}

fn verify(
    request: &VerifyContainerKekStateRequest,
) -> Result<VerifyContainerKekStateResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyContainerKekState"), request)
}

fn accepted(request: &VerifyContainerKekStateRequest) -> String {
    match verify(request).unwrap().outcome {
        Some(Outcome::Value(value)) => value,
        other => panic!("expected a value, got {other:?}"),
    }
}

fn refused(request: &VerifyContainerKekStateRequest, code: KeyingVerificationCode, message: &str) {
    match verify(request).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(&refusal, code, message),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_verified_state_is_answered_with_its_hashes_targets_and_wrap_order() {
    let line = root();
    let answer = accepted(&request(&line));
    assert_eq!(
        at(&answer, &["keyEpochHash"]),
        recorded(&line, "keyEpochHash")
    );
    assert_eq!(
        at(&answer, &["keyTargetHash"]),
        recorded(&line, "keyTargetHash")
    );
    assert_eq!(at(&answer, &["wraps"]), "[0]");
    // A target is its kind, its recipient, the key epoch, and the fingerprint.
    assert_eq!(
        at(&answer, &["recipientTargets"]),
        r#"[["user","alice","user:alice:1:efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","1212121212121212121212121212121212121212121212121212121212121212"]]"#
    );
}

#[test]
fn a_public_key_beside_the_evidence_is_the_key_the_epoch_is_held_to() {
    let line = root();
    let (_, key) = manifest_and_key(&line);
    assert_eq!(
        accepted(&request_with_key_apart(&line, &key)),
        accepted(&request(&line))
    );
    // Another key's bytes, in canonical base64, are another commitment.
    let mut other = key.clone().into_bytes();
    other.swap(0, 1);
    let other = String::from_utf8(other).unwrap();
    assert_ne!(other, key);
    refused(
        &request_with_key_apart(&line, &other),
        KeyingVerificationCode::HashMismatch,
        "container KEK public key does not match its epoch commitment",
    );
    refused(
        &request_with_key_apart(&line, "QUJD"),
        KeyingVerificationCode::InvalidShape,
        "Container KEK public key must be canonical ML-KEM-1024",
    );
    refused(
        &request_with_key_apart(&line, "not base64!"),
        KeyingVerificationCode::InvalidShape,
        "Container KEK public key must be base64",
    );
    // Text longer than any public key is not carried beside the evidence.
    assert_malformed(
        &verify(&request_with_key_apart(&line, &"A".repeat(4096 * 3 + 1))).unwrap_err(),
        "container_key_public_key is longer than a public key",
    );
    // Without a key in either place the evidence's is `undefined`.
    let neither = VerifyContainerKekStateRequest {
        container_key_public_key: None,
        ..request_with_key_apart(&line, &key)
    };
    refused(
        &neither,
        KeyingVerificationCode::InvalidShape,
        "Container KEK public key must be base64",
    );
}

#[test]
fn a_wrap_whose_two_texts_cross_as_stand_ins_is_the_wrap_it_stands_for() {
    let line = root();
    let wraps = at(&line, &["args", "input", "wraps"])
        .replace(r#""kem:alice""#, r#""-""#)
        .replace(r#""wrapped:alice""#, r#""-""#);
    let lean = VerifyContainerKekStateRequest {
        wraps: Some(artifact(&wraps)),
        ..request(&line)
    };
    assert_eq!(accepted(&lean), accepted(&request(&line)));
    let empty = VerifyContainerKekStateRequest {
        wraps: Some(artifact(&wraps.replacen(r#""-""#, r#""""#, 1))),
        ..request(&line)
    };
    refused(
        &empty,
        KeyingVerificationCode::InvalidShape,
        "container key wrap.kemCipherText must be a string",
    );
}

#[test]
fn an_artifact_a_request_lacks_reads_as_undefined() {
    let line = root();
    refused(
        &VerifyContainerKekStateRequest::default(),
        KeyingVerificationCode::InvalidShape,
        "container key epoch must be a plain object",
    );
    // A plain error of the TypeScript is `invalid_shape`, as its caller
    // made it.
    refused(
        &VerifyContainerKekStateRequest {
            evidence: None,
            ..request(&line)
        },
        KeyingVerificationCode::InvalidShape,
        "container KEK evidence is no object",
    );
    refused(
        &VerifyContainerKekStateRequest {
            wraps: None,
            ..request(&line)
        },
        KeyingVerificationCode::InvalidShape,
        "container KEK evidence is beside wraps that are no list",
    );
    // No user keys is no key for alice.
    refused(
        &VerifyContainerKekStateRequest {
            user_recipient_keys: None,
            ..request(&line)
        },
        KeyingVerificationCode::MissingDependency,
        "container KEK target derivation requires a user recipient key",
    );
}

/// A list of one string of `bytes` bytes in all: three-byte characters, and
/// up to two of one byte. An artifact's text is bounded by its UTF-16 code
/// units, of which such a string has a third as many as bytes.
fn padding(bytes: usize) -> ArtifactJson {
    let text = bytes - 4;
    artifact(&format!(
        r#"["{}{}"]"#,
        "\u{20ac}".repeat(text / 3),
        "a".repeat(text % 3)
    ))
}

#[test]
fn a_request_is_held_to_two_artifacts_of_text_in_all() {
    let line = root();
    let base = request(&line);
    let carried = [&base.key_epoch, &base.evidence]
        .iter()
        .map(|artifact| artifact.as_ref().unwrap().json.len())
        .sum::<usize>();
    let wraps = MAX_KEYING_ARTIFACT_JSON_BYTES - 1_000;
    let room = 2 * MAX_KEYING_ARTIFACT_JSON_BYTES - carried - wraps;
    assert!(room < MAX_KEYING_ARTIFACT_JSON_BYTES);
    let with_user_keys = |bytes: usize| VerifyContainerKekStateRequest {
        wraps: Some(padding(wraps)),
        user_recipient_keys: Some(padding(bytes)),
        ..request(&line)
    };
    // Exactly at the bound the request is read, and answered that a text is
    // no user key; one byte more and it is not read at all.
    refused(
        &with_user_keys(room),
        KeyingVerificationCode::InvalidShape,
        "container user recipient key must be a plain object",
    );
    assert_malformed(
        &verify(&with_user_keys(room + 1)).unwrap_err(),
        "container KEK verification is larger than a keying request carries",
    );
}

#[test]
fn recipient_targets_are_derived_from_evidence_and_user_keys() {
    use derive_container_kek_recipient_targets_response::Outcome as Derived;
    let line = root();
    let (manifest, _) = manifest_and_key(&line);
    let derive = |user_recipient_keys: Option<ArtifactJson>| {
        let response: DeriveContainerKekRecipientTargetsResponse = rpc_call(
            &format!("{SERVICE}/DeriveContainerKekRecipientTargets"),
            &DeriveContainerKekRecipientTargetsRequest {
                user_recipient_keys,
                evidence: Some(artifact(&format!(
                    r#"{{"containerManifest":{manifest},"parentKekState":null}}"#
                ))),
            },
        )
        .unwrap();
        response.outcome
    };
    let keys = artifact(&at(&line, &["args", "input", "userRecipientKeys"]));
    match derive(Some(keys)) {
        Some(Derived::Value(targets)) => assert_eq!(
            targets,
            at(&accepted(&request(&line)), &["recipientTargets"])
        ),
        other => panic!("expected targets, got {other:?}"),
    }
    match derive(None) {
        Some(Derived::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::MissingDependency,
            "container KEK target derivation requires a user recipient key",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn part_hash(
    part: Option<Part>,
) -> Result<ContainerKekPartHashResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(
        &format!("{SERVICE}/ContainerKekPartHash"),
        &ContainerKekPartHashRequest { part },
    )
}

fn digest(part: Part) -> String {
    match part_hash(Some(part)).unwrap().outcome {
        Some(container_kek_part_hash_response::Outcome::Digest(digest)) => {
            format!("\"{}\"", encode_lower_hex(&digest))
        }
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn each_part_of_a_state_has_its_hash() {
    let line = root();
    let (_, key) = manifest_and_key(&line);
    let key_epoch = at(&line, &["args", "input", "keyEpoch"]);
    assert_eq!(
        digest(Part::KeyEpoch(artifact(&key_epoch))),
        recorded(&line, "keyEpochHash")
    );
    assert_eq!(
        digest(Part::RecipientTargets(artifact(&recorded(
            &line,
            "recipientTargets"
        )))),
        recorded(&line, "keyTargetHash")
    );
    // The commitment is the hash the key epoch's id ends with.
    let commitment = format!(
        r#"{{"containerId":"container-root","containerKeyPublicKey":"{key}","keyEpoch":1}}"#
    );
    let id = at(&key_epoch, &["id"]);
    assert_eq!(
        id.trim_matches('"')
            .strip_prefix("tearleads.container-kek.v2.sha256:"),
        Some(digest(Part::PublicCommitment(artifact(&commitment))).trim_matches('"'))
    );
    match part_hash(Some(Part::PublicCommitment(artifact("{}"))))
        .unwrap()
        .outcome
    {
        Some(container_kek_part_hash_response::Outcome::Refusal(refusal)) => {
            // A plain error stays one where the TypeScript throws it bare.
            assert_eq!(
                refusal.kind,
                i32::from(tearleads_proto::v1::KeyingErrorKind::Error)
            );
            assert_eq!(
                refusal.message,
                "Container KEK commitment requires an ID and positive epoch"
            );
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert_malformed(&part_hash(None).unwrap_err(), "part is required");
}

#[test]
fn a_cited_parent_manifest_is_held_to_the_hash_the_child_signed() {
    let line = vector("a child a user, a group, and its parent hold");
    // The vector notes a history the caller did not give as `undefined`.
    let crossing =
        at(&line, &["args", "crossing"]).replace(r#""containerManifestHistory":null,"#, "");
    let child = |evidence: &str| VerifyContainerKekStateRequest {
        key_epoch: Some(artifact(&at(&line, &["args", "input", "keyEpoch"]))),
        wraps: Some(artifact(&at(&line, &["args", "input", "wraps"]))),
        user_recipient_keys: Some(artifact(&at(
            &line,
            &["args", "input", "userRecipientKeys"],
        ))),
        evidence: Some(artifact(evidence)),
        container_key_public_key: None,
    };
    accepted(&child(&crossing));
    // The manifest `@tearleads/crypto` found for the citation is another's.
    let cited = at(
        &crossing,
        &[
            "containerManifest",
            "creation",
            "parentCitation",
            "manifestHash",
        ],
    );
    let other = cited.replace("a1", "a7");
    let citation = at(
        &crossing,
        &["containerManifest", "creation", "parentCitation"],
    );
    let forged = crossing.replace(&citation, &citation.replace(&cited, &other));
    assert_ne!(forged, crossing);
    refused(
        &child(&forged),
        KeyingVerificationCode::MissingDependency,
        "container KEK creation requires its signed parent citation",
    );
}

/// The request of a vector, with `rewrite` applied to its evidence.
fn rewritten(name: &str, rewrite: impl Fn(&str) -> String) -> VerifyContainerKekStateRequest {
    let line = vector(name);
    let crossing = at(&line, &["args", "crossing"]);
    let evidence = rewrite(&crossing);
    assert_ne!(evidence, crossing, "{crossing}");
    VerifyContainerKekStateRequest {
        key_epoch: Some(artifact(&at(&line, &["args", "input", "keyEpoch"]))),
        wraps: Some(artifact(&at(&line, &["args", "input", "wraps"]))),
        user_recipient_keys: Some(artifact(&at(
            &line,
            &["args", "input", "userRecipientKeys"],
        ))),
        evidence: Some(artifact(&evidence)),
        container_key_public_key: None,
    }
}

#[test]
fn a_position_in_evidence_is_an_integer_the_evidence_holds() {
    let granted = "a root that granted bob after its epoch began";
    for position in ["0.5", "-1", "1", "1e300", "\"0\"", "null"] {
        refused(
            &rewritten(granted, |crossing| {
                crossing.replace(
                    r#""manifests":[[0,"#,
                    &format!(r#""manifests":[[{position},"#),
                )
            }),
            KeyingVerificationCode::InvalidShape,
            "container KEK evidence names an id it does not hold",
        );
    }
    let pinned = "a child pinned to an epoch its parent has left";
    let epochs = |epochs: &'static str| {
        rewritten(pinned, move |crossing| {
            crossing.replace(r#""epochs":[2]"#, &format!(r#""epochs":{epochs}"#))
        })
    };
    for count in ["[1.5]", "[0]", "[-2]", "[\"2\"]"] {
        refused(
            &epochs(count),
            KeyingVerificationCode::InvalidShape,
            "container KEK evidence holds a lineage that is none",
        );
    }
    for returned in ["[2,[2]]", "[2,[0.5]]", "[[0],2]", "[2,[]]"] {
        refused(
            &epochs(returned),
            KeyingVerificationCode::InvalidShape,
            "container KEK evidence names a key epoch its lineage was not at",
        );
    }
    // An epoch the lineage was at before the one it is at now has returned.
    refused(
        &epochs("[2,[0]]"),
        KeyingVerificationCode::KeyEpochReuse,
        "parent lineage reuses a KEK epoch",
    );
}
