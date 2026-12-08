//! What the vectors cannot hold of the document access methods: how a
//! request is bounded, what makes one malformed, and which answer each kind
//! of request gets.

use tearleads_proto::v1::{
    AccessManifestCheckpointPath, AccessManifestSource, ArtifactJson, CitedText,
    DeriveDocumentLinkSetManifestRequest, DeriveDocumentLinkSetManifestResponse, ErrorResponse,
    KeyingVerificationCode, NormalizeDocumentAccessBodyRequest,
    NormalizeDocumentAccessBodyResponse, VerifyAttachmentEventRequest,
    VerifyAttachmentEventResponse, VerifyDocumentLinkSetManifestRequest,
    VerifyDocumentLinkSetManifestResponse, VerifyDocumentLinkSetSnapshotRequest,
    VerifyDocumentLinkSetSnapshotResponse, VerifyDocumentPurgeEventRequest,
    VerifyDocumentPurgeEventResponse, access_manifest_source::UserDeviceHeadsSource, cited_text,
    derive_document_link_set_manifest_request::Source, derive_document_link_set_manifest_response,
    normalize_document_access_body_request::Body, normalize_document_access_body_response,
    verify_attachment_event_response, verify_document_link_set_manifest_response::Outcome,
    verify_document_link_set_snapshot_response, verify_document_purge_event_response,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::hash::sha256_bytes;
use crate::keying::container::access::{access_event_body_hash, hash_access_manifest};
use crate::keying::document::access::DocumentLinkSetManifestState;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;
use crate::keying::{normalize_canonical_json_value, read_artifact};

const SERVICE: &str = "tearleads.core.v1.DocumentKeyingService";
const EVENT_HASH: &str = "e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9";
const CONTAINER: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";

/// A document's first link, into a root its signer administers.
const BODY: &str = r#"{"eventType":"document.link","blobRewraps":[],"containerId":"container-1","containerManifestHash":"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"}"#;

/// The path to that root, as `containerPathEvidence` writes one.
fn path() -> String {
    format!(
        r#"[{{"manifestHash":"{CONTAINER}","state":{{"containerId":"container-1","organizationId":"organization-1","parentContainerId":null,"parentManifestHash":null,"systemSlot":null,"directGrants":[{{"accessLevel":"admin","subjectId":"alice","subjectType":"user"}}]}},"principals":[]}}]"#
    )
}

fn event(event_type: &str, previous: &str, dependencies: &str) -> String {
    format!(
        r#"{{"eventHash":"{EVENT_HASH}","event":{{"objectKind":"document","eventType":"{event_type}","objectId":"document-1","organizationId":"organization-1","previousManifestHash":{previous},"signerUserId":"alice","dependencyManifestHashes":{dependencies}}}}}"#
    )
}

fn evidence() -> String {
    format!(
        r#"{{"event":{},"previousManifest":null,"historical":false,"targetContainerPath":{}}}"#,
        event("document.link", "null", &format!(r#"["{CONTAINER}"]"#)),
        path()
    )
}

/// The state that link leaves the document's link set in.
fn state() -> String {
    format!(
        r#"{{"version":1,"documentId":"document-1","organizationId":"organization-1","epoch":1,"previousManifestHash":null,"eventHash":"{EVENT_HASH}","linkedContainerIds":["container-1"]}}"#
    )
}

fn cited(text: &str) -> CitedText {
    CitedText {
        value: Some(cited_text::Value::Text(text.to_owned())),
    }
}

/// The hash of the manifest `state` derives.
fn manifest_hash(state: &str) -> String {
    read_artifact(Some(&artifact(state)), "state", |state| {
        let derived = DocumentLinkSetManifestState::normalize(state)?.derive()?;
        Ok(encode_lower_hex(
            &hash_access_manifest(derived.manifest(), None)?.manifest_hash,
        ))
    })
    .unwrap()
    .unwrap()
}

fn derive(source: Option<Source>) -> DeriveDocumentLinkSetManifestResponse {
    rpc_call(
        &format!("{SERVICE}/DeriveDocumentLinkSetManifest"),
        &DeriveDocumentLinkSetManifestRequest { source },
    )
    .unwrap()
}

/// The manifest `state` derives, as the JSON a caller holds it in.
fn manifest(state: &str) -> String {
    let Some(derive_document_link_set_manifest_response::Outcome::Value(derived)) =
        derive(Some(Source::State(artifact(state)))).outcome
    else {
        panic!("the state did not derive");
    };
    format!(
        r#"{{"version":1,"objectKind":"document","objectId":"document-1","organizationId":"organization-1","epoch":1,"previousManifestHash":null,"eventHash":"{EVENT_HASH}","structuralHash":"{}","grantRoot":"{}","referencedPrincipalHeads":[],"referencedUserDeviceHeads":[],"keyTargetHash":"{}"}}"#,
        derived.structural_hash, derived.grant_root, derived.key_target_hash
    )
}

fn request() -> VerifyDocumentLinkSetManifestRequest {
    VerifyDocumentLinkSetManifestRequest {
        body: Some(artifact(BODY)),
        evidence: Some(artifact(&evidence())),
        expected_manifest_hash: Some(cited(&manifest_hash(&state()))),
        ..VerifyDocumentLinkSetManifestRequest::default()
    }
}

fn verify(
    request: &VerifyDocumentLinkSetManifestRequest,
) -> Result<VerifyDocumentLinkSetManifestResponse, ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyDocumentLinkSetManifest"), request)
}

fn whole_checkpoint(local_checkpoint: &str) -> AccessManifestCheckpointPath {
    AccessManifestCheckpointPath {
        local_checkpoint: Some(artifact(local_checkpoint)),
        ..AccessManifestCheckpointPath::default()
    }
}

#[test]
fn a_link_set_derives_its_state_and_hashes_by_what_it_is_asked() {
    let Some(derive_document_link_set_manifest_response::Outcome::Value(whole)) =
        derive(Some(Source::State(artifact(&state())))).outcome
    else {
        panic!("the state did not derive");
    };
    assert_eq!(whole.state, state_canonical());
    assert_eq!(whole.manifest_hash, "");
    let Some(derive_document_link_set_manifest_response::Outcome::Value(structural)) =
        derive(Some(Source::Structural(artifact(
            r#"{"linkedContainerIds":["container-1"]}"#,
        ))))
        .outcome
    else {
        panic!("the structural state did not hash");
    };
    assert_eq!(structural.structural_hash, whole.structural_hash);
    assert_eq!(structural.grant_root, "");
    let Some(derive_document_link_set_manifest_response::Outcome::Value(constant)) =
        derive(None).outcome
    else {
        panic!("the constant hashes were not answered");
    };
    assert_eq!(constant.grant_root, whole.grant_root);
    assert_eq!(constant.key_target_hash, whole.key_target_hash);
    assert_eq!(constant.structural_hash, "");
    let Some(derive_document_link_set_manifest_response::Outcome::Refusal(refusal)) =
        derive(Some(Source::State(artifact("null")))).outcome
    else {
        panic!("a state that is null derived");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "document link-set manifest state must be a plain object",
    );
}

/// The state as the core's canonical JSON spells it.
fn state_canonical() -> String {
    format!(
        r#"{{"documentId":"document-1","epoch":1,"eventHash":"{EVENT_HASH}","linkedContainerIds":["container-1"],"organizationId":"organization-1","previousManifestHash":null,"version":1}}"#
    )
}

#[test]
fn a_link_set_event_is_accepted_only_as_a_value() {
    let expected = manifest_hash(&state());
    let Some(Outcome::Value(derived)) = verify(&request()).unwrap().outcome else {
        panic!("the link was refused");
    };
    assert_eq!(derived.manifest_hash, expected);
    assert_eq!(derived.state, state_canonical());

    // With the manifest as it was received, and a checkpoint it is at.
    let mut held = request();
    held.manifest = Some(artifact(&manifest(&state())));
    held.checkpoint = Some(whole_checkpoint(&format!(
        r#"{{"objectKind":"document","objectId":"document-1","organizationId":"organization-1","epoch":1,"manifestHash":"{expected}"}}"#
    )));
    assert!(matches!(
        verify(&held).unwrap().outcome,
        Some(Outcome::Value(_))
    ));

    // A manifest that is not the derived one is refused where it crosses.
    let mut other = request();
    other.manifest = Some(artifact(
        &manifest(&state()).replace("\"epoch\":1", "\"epoch\":2"),
    ));
    let Some(Outcome::Refusal(refusal)) = verify(&other).unwrap().outcome else {
        panic!("another manifest was accepted");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::HashMismatch,
        "access manifest hash does not match expected hash",
    );
}

#[test]
fn a_manifest_received_apart_is_derived_and_never_accepted() {
    let mut apart = request();
    apart.received_apart = true;
    let Some(Outcome::DerivedApart(derived)) = verify(&apart).unwrap().outcome else {
        panic!("a manifest received apart was answered as held or refused");
    };
    assert_eq!(derived.manifest_hash, manifest_hash(&state()));

    // The event is still judged: one that derives another state is refused.
    apart.expected_manifest_hash = Some(cited(EVENT_HASH));
    let Some(Outcome::Refusal(refusal)) = verify(&apart).unwrap().outcome else {
        panic!("another hash was answered as derived");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::HashMismatch,
        "document link-set manifest hash does not match derived state",
    );

    let apart_message =
        "a manifest received apart crosses with neither a manifest nor a checkpoint";
    let mut with_manifest = request();
    with_manifest.received_apart = true;
    with_manifest.manifest = Some(artifact(&manifest(&state())));
    assert_malformed(&verify(&with_manifest).unwrap_err(), apart_message);
    let mut with_checkpoint = request();
    with_checkpoint.received_apart = true;
    with_checkpoint.checkpoint = Some(whole_checkpoint("null"));
    assert_malformed(&verify(&with_checkpoint).unwrap_err(), apart_message);
}

#[test]
fn a_link_set_verification_is_bounded_and_takes_a_whole_checkpoint() {
    let mut part = request();
    part.checkpoint = Some(AccessManifestCheckpointPath {
        more: true,
        ..whole_checkpoint("null")
    });
    assert_malformed(
        &verify(&part).unwrap_err(),
        "checkpoint must be a whole path",
    );
    let mut unnamed = request();
    unnamed.checkpoint = Some(AccessManifestCheckpointPath::default());
    assert_malformed(
        &verify(&unnamed).unwrap_err(),
        "local_checkpoint is required",
    );

    // Five artifacts, each within its own bound, are together too long.
    let long = |key: &str| -> ArtifactJson {
        let padding = "x".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES * 3 / 4);
        artifact(&format!(r#"{{"{key}":"{padding}"}}"#))
    };
    let mut over = request();
    over.body = Some(long("body"));
    over.evidence = Some(long("evidence"));
    over.manifest = Some(long("manifest"));
    over.paths = Some(long("paths"));
    over.path_hashes = Some(long("hashes"));
    assert_malformed(
        &verify(&over).unwrap_err(),
        "document access verification is larger than a keying request carries",
    );
    over.path_hashes = None;
    over.paths = None;
    let Some(Outcome::Refusal(_)) = verify(&over).unwrap().outcome else {
        panic!("three long artifacts did not cross");
    };
}

fn snapshot(
    request: &VerifyDocumentLinkSetSnapshotRequest,
) -> Result<VerifyDocumentLinkSetSnapshotResponse, ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyDocumentLinkSetSnapshot"), request)
}

fn source(manifest: &str) -> AccessManifestSource {
    AccessManifestSource {
        manifest: Some(artifact(manifest)),
        user_device_heads_source: Some(UserDeviceHeadsSource::UserDeviceHeads(artifact("[]"))),
        detached_manifest_hash: None,
    }
}

#[test]
fn a_snapshot_is_held_only_with_its_manifest() {
    use verify_document_link_set_snapshot_response::Outcome;
    let expected = manifest_hash(&state());
    let alone = VerifyDocumentLinkSetSnapshotRequest {
        state: Some(artifact(&state())),
        expected_manifest_hash: Some(cited(&expected)),
        ..VerifyDocumentLinkSetSnapshotRequest::default()
    };
    let answer = snapshot(&alone).unwrap();
    assert_eq!(answer.outcome, Some(Outcome::StateHeld(true)));
    assert_eq!(answer.state, "");

    let mut with_checkpoint = alone.clone();
    with_checkpoint.checkpoint = Some(whole_checkpoint("null"));
    assert_malformed(
        &snapshot(&with_checkpoint).unwrap_err(),
        "a checkpoint crosses with the manifest it holds",
    );

    let mut whole = alone.clone();
    whole.source = Some(source(&manifest(&state())));
    whole.checkpoint = Some(whole_checkpoint("null"));
    let answer = snapshot(&whole).unwrap();
    let Some(Outcome::Value(read)) = answer.outcome else {
        panic!("the snapshot was refused");
    };
    assert_eq!(encode_lower_hex(&read.manifest_hash), expected);
    assert_eq!(answer.state, state_canonical());

    // The state is judged before the manifest, and a refusal names no state.
    let mut both_bad = whole.clone();
    both_bad.state = Some(artifact("null"));
    both_bad.source = Some(source("null"));
    let answer = snapshot(&both_bad).unwrap();
    let Some(Outcome::Refusal(refusal)) = answer.outcome else {
        panic!("a state that is null was held");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "document link-set manifest state must be a plain object",
    );
    let mut bad_manifest = whole;
    bad_manifest.source = Some(source("null"));
    let answer = snapshot(&bad_manifest).unwrap();
    assert!(matches!(answer.outcome, Some(Outcome::Refusal(_))));
    assert_eq!(answer.state, "");
}

// The tests of the event methods, in a file of their own.
#[path = "keying_document_access_event_tests.rs"]
mod events;
