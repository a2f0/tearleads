//! What the vectors cannot hold of the container access methods: how a
//! request is bounded and what makes one malformed.

use tearleads_proto::v1::{
    AccessManifestCheckpointPath, ArtifactJson, CitedText, DeriveContainerAccessManifestRequest,
    KeyingVerificationCode, NormalizeContainerAccessEventBodyRequest, ReferencedPrincipalKey,
    VerifyContainerAccessManifestRequest, VerifyContainerAccessManifestResponse, cited_text,
    derive_container_access_manifest_response, normalize_container_access_event_body_response,
    verify_container_access_manifest_response::Outcome,
};

use crate::handlers::testing::{artifact, assert_malformed, assert_refused, rpc_call};
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;

const SERVICE: &str = "tearleads.core.v1.ContainerKeyingService";
const HASH: &str = "e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9e9";

/// A root's `container.create`, which grants its signer admin access.
const BODY: &str = r#"{"eventType":"container.create","parentContainerId":null,"parentManifestHash":null,"metadataDocumentId":"document-1","systemSlot":null,"containerKeyEpochId":null,"containerKeyPublicKey":null,"directGrants":[{"accessLevel":"admin","subjectId":"alice","subjectType":"user"}],"referencedPrincipalHeads":[],"referencedUserDeviceHeads":[{"userId":"alice","userDeviceStateHash":"efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","userKeyEpoch":1,"keyFingerprint":"1212121212121212121212121212121212121212121212121212121212121212"}]}"#;

fn event() -> String {
    format!(
        r#"{{"eventHash":"{HASH}","event":{{"objectKind":"container","eventType":"container.create","objectId":"container-1","organizationId":"organization-1","previousManifestHash":null,"signerUserId":"alice","dependencyManifestHashes":[]}}}}"#
    )
}

fn cited(text: &str) -> CitedText {
    CitedText {
        value: Some(cited_text::Value::Text(text.to_owned())),
    }
}

fn request(expected_manifest_hash: &str) -> VerifyContainerAccessManifestRequest {
    VerifyContainerAccessManifestRequest {
        body: Some(artifact(BODY)),
        event: Some(artifact(&event())),
        previous_manifest: Some(artifact("null")),
        expected_manifest_hash: Some(cited(expected_manifest_hash)),
        ..VerifyContainerAccessManifestRequest::default()
    }
}

fn verify(
    request: &VerifyContainerAccessManifestRequest,
) -> Result<VerifyContainerAccessManifestResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyContainerAccessManifest"), request)
}

/// The hash of the manifest the create derives, as the core answers a
/// derivation of the state it leaves.
fn derived_manifest_hash() -> String {
    // The verifier names the hash only when it accepts, so the state's
    // manifest is hashed through the access manifest reader.
    use tearleads_proto::v1::{
        AccessManifestSource, ReadAccessManifestRequest, ReadAccessManifestResponse,
        read_access_manifest_response,
    };
    let state = format!(
        r#"{{"version":1,"containerId":"container-1","organizationId":"organization-1","epoch":1,"previousManifestHash":null,"eventHash":"{HASH}",{}"#,
        BODY.strip_prefix(r#"{"eventType":"container.create","#)
            .unwrap()
    );
    let derived: tearleads_proto::v1::DeriveContainerAccessManifestResponse = rpc_call(
        &format!("{SERVICE}/DeriveContainerAccessManifest"),
        &DeriveContainerAccessManifestRequest {
            state: Some(artifact(&state)),
        },
    )
    .unwrap();
    let Some(derive_container_access_manifest_response::Outcome::Value(derived)) = derived.outcome
    else {
        panic!("the state did not derive: {derived:?}");
    };
    assert_eq!(derived.manifest_hash, "");
    let heads = r#"[{"userId":"alice","userDeviceStateHash":"efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef","userKeyEpoch":1,"keyFingerprint":"1212121212121212121212121212121212121212121212121212121212121212"}]"#;
    let manifest = format!(
        r#"{{"version":1,"objectKind":"container","objectId":"container-1","organizationId":"organization-1","epoch":1,"previousManifestHash":null,"eventHash":"{HASH}","structuralHash":"{}","grantRoot":"{}","referencedPrincipalHeads":[],"referencedUserDeviceHeads":{heads},"keyTargetHash":"{}"}}"#,
        derived.structural_hash, derived.grant_root, derived.key_target_hash
    );
    let read: ReadAccessManifestResponse = rpc_call(
        &format!("{SERVICE}/ReadAccessManifest"),
        &ReadAccessManifestRequest {
            source: Some(AccessManifestSource {
                manifest: Some(artifact(&manifest)),
                detached_manifest_hash: None,
            }),
            expected_manifest_hash: None,
        },
    )
    .unwrap();
    match read.outcome {
        Some(read_access_manifest_response::Outcome::Value(read)) => {
            crate::encode_lower_hex(&read.manifest_hash)
        }
        other => panic!("the manifest did not read: {other:?}"),
    }
}

#[test]
fn a_verified_event_is_answered_with_its_state_and_its_manifest_hash() {
    let expected = derived_manifest_hash();
    match verify(&request(&expected)).unwrap().outcome {
        Some(Outcome::Value(derived)) => {
            assert_eq!(derived.manifest_hash, expected);
            let state = derived.state.unwrap();
            assert_eq!(state.container_id, "container-1");
            assert_eq!(state.epoch, 1.0);
            assert_eq!(state.direct_grants.len(), 1);
            assert_eq!(state.referenced_user_device_heads.len(), 1);
        }
        other => panic!("expected a value, got {other:?}"),
    }
}

#[test]
fn a_manifest_of_another_hash_is_refused_and_names_no_hash() {
    for expected in [
        Some(cited(&"0".repeat(64))),
        None,
        Some(CitedText { value: None }),
    ] {
        let unexpected = VerifyContainerAccessManifestRequest {
            expected_manifest_hash: expected,
            ..request("")
        };
        assert_refused!(
            verify(&unexpected).unwrap().outcome,
            Outcome::Refusal,
            KeyingVerificationCode::HashMismatch,
            "container access manifest hash does not match derived state"
        );
    }
}

#[test]
fn a_request_without_its_event_or_with_a_part_of_a_path_is_an_rpc_error() {
    let expected = derived_manifest_hash();
    let without = |clear: fn(&mut VerifyContainerAccessManifestRequest)| {
        let mut request = request(&expected);
        clear(&mut request);
        verify(&request).unwrap_err()
    };
    assert_malformed(&without(|request| request.body = None), "body is required");
    assert_malformed(
        &without(|request| request.event = None),
        "event is required",
    );
    assert_malformed(
        &without(|request| request.previous_manifest = None),
        "previous_manifest is required",
    );
    assert_malformed(
        &without(|request| {
            request.checkpoint = Some(AccessManifestCheckpointPath {
                local_checkpoint: Some(artifact("null")),
                more: true,
                ..AccessManifestCheckpointPath::default()
            });
        }),
        "checkpoint must be a whole path",
    );
    assert_malformed(
        &without(|request| request.checkpoint = Some(AccessManifestCheckpointPath::default())),
        "local_checkpoint is required",
    );
    assert_malformed(
        &without(|request| {
            request.body_member_principals = vec![ReferencedPrincipalKey {
                principal_type: "user".to_owned(),
                principal_id: "alice".to_owned(),
            }];
        }),
        "body_member_principals names no principal type",
    );
    assert_malformed(
        &without(|request| {
            request.body_member_principals = vec![
                ReferencedPrincipalKey {
                    principal_type: "group".to_owned(),
                    principal_id: "group-1".to_owned(),
                };
                4097
            ];
        }),
        "body_member_principals names more principals than a body cites",
    );
}

/// A path of `length` characters of JSON text, which nothing reads for a
/// root's create but its bound.
fn padding(length: usize) -> ArtifactJson {
    artifact(&format!(r#"["{}"]"#, "a".repeat(length - 4)))
}

#[test]
fn a_request_is_held_to_two_artifacts_of_text_in_all() {
    let expected = derived_manifest_hash();
    let room = 2 * MAX_KEYING_ARTIFACT_JSON_BYTES - BODY.len() - event().len() - "null".len();
    let with_paths = |last: usize| VerifyContainerAccessManifestRequest {
        // The checkpoint's `null` is four bytes of the request's text; the
        // manifest it does not carry is none.
        previous_container_path: Some(padding(room - room / 2)),
        parent_container_path: Some(padding(room / 2 - 12)),
        destination_parent_container_path: Some(padding(last)),
        checkpoint: Some(AccessManifestCheckpointPath {
            local_checkpoint: Some(artifact("null")),
            ..AccessManifestCheckpointPath::default()
        }),
        ..request(&expected)
    };
    // Exactly at the bound the request is read, and answered that a path of
    // text is no path; one byte more and it is not read at all.
    assert!(matches!(
        verify(&with_paths(8)).unwrap().outcome,
        Some(Outcome::Refusal(_))
    ));
    assert_malformed(
        &verify(&with_paths(9)).unwrap_err(),
        "container access verification is larger than a keying request carries",
    );
}

#[test]
fn a_body_and_a_state_are_answered_as_values_or_refusals() {
    use derive_container_access_manifest_response::Outcome as Derived;
    use normalize_container_access_event_body_response::Outcome as Body;
    let normalize = |body: &str| {
        rpc_call::<_, tearleads_proto::v1::NormalizeContainerAccessEventBodyResponse>(
            &format!("{SERVICE}/NormalizeContainerAccessEventBody"),
            &NormalizeContainerAccessEventBodyRequest {
                body: Some(artifact(body)),
            },
        )
        .unwrap()
        .outcome
    };
    match normalize(BODY) {
        Some(Body::Value(body)) => {
            assert_eq!(body.event_type, "container.create");
            assert_eq!(body.metadata_document_id, "document-1");
            assert_eq!(body.parent_container_id, None);
        }
        other => panic!("expected a body, got {other:?}"),
    }
    assert_refused!(
        normalize(r#"{"eventType":"container.destroy"}"#),
        Body::Refusal,
        KeyingVerificationCode::InvalidDomain,
        "container access event body eventType is unsupported"
    );
    let derived: tearleads_proto::v1::DeriveContainerAccessManifestResponse = rpc_call(
        &format!("{SERVICE}/DeriveContainerAccessManifest"),
        &DeriveContainerAccessManifestRequest {
            state: Some(artifact("{}")),
        },
    )
    .unwrap();
    assert!(matches!(derived.outcome, Some(Derived::Refusal(_))));
}

#[test]
fn a_path_is_answered_for_as_a_whole_and_for_each_container() {
    use tearleads_proto::v1::{
        ResolveContainerPathAccessRequest, ResolveContainerPathAccessResponse,
        resolve_container_path_access_response::Outcome as Access,
    };
    const PATH: &str = r#"[{"manifestHash":"a1","state":{"containerId":"root","organizationId":"o","parentContainerId":null,"parentManifestHash":null,"systemSlot":null,"directGrants":[{"accessLevel":"write","subjectId":"alice","subjectType":"user"}]},"principals":[]},{"manifestHash":"a2","state":{"containerId":"child","organizationId":"o","parentContainerId":"root","parentManifestHash":"a1","systemSlot":null},"level":"admin"},{"manifestHash":"a3","state":{"containerId":"leaf","organizationId":"o","parentContainerId":"child","parentManifestHash":"a2","systemSlot":null},"level":null}]"#;
    let resolve = |label: Option<&str>, minimum: Option<&str>, user: &str| {
        rpc_call::<_, ResolveContainerPathAccessResponse>(
            &format!("{SERVICE}/ResolveContainerPathAccess"),
            &ResolveContainerPathAccessRequest {
                path: Some(artifact(PATH)),
                user_id: Some(artifact(user)),
                label: label.map(str::to_owned),
                minimum_access_level: minimum.map(str::to_owned),
                principal_policies: None,
            },
        )
    };
    // A container whose grants were answered before is read by that answer.
    match resolve(Some("a path"), Some("admin"), r#""alice""#)
        .unwrap()
        .outcome
    {
        Some(Access::Value(access)) => {
            assert_eq!(access.level, r#""admin""#);
            assert_eq!(
                access.container_levels,
                [r#""write""#, r#""admin""#, "null"]
            );
        }
        other => panic!("expected an answer, got {other:?}"),
    }
    assert_malformed(
        &resolve(None, Some("admin"), r#""alice""#).unwrap_err(),
        "minimum_access_level needs a label",
    );
    assert_malformed(
        &resolve(Some("a path"), Some("owner"), r#""alice""#).unwrap_err(),
        "minimum_access_level names no access level",
    );
}

#[test]
fn a_path_request_with_policies_is_held_to_two_artifacts_of_text_in_all() {
    use tearleads_proto::v1::{
        ResolveContainerPathAccessRequest, ResolveContainerPathAccessResponse,
        resolve_container_path_access_response::Outcome as Access,
    };
    const USER: &str = r#""alice""#;
    let resolve = |policies: usize| {
        rpc_call::<_, ResolveContainerPathAccessResponse>(
            &format!("{SERVICE}/ResolveContainerPathAccess"),
            &ResolveContainerPathAccessRequest {
                path: Some(padding(MAX_KEYING_ARTIFACT_JSON_BYTES)),
                user_id: Some(artifact(USER)),
                principal_policies: Some(padding(policies)),
                ..ResolveContainerPathAccessRequest::default()
            },
        )
    };
    let room = MAX_KEYING_ARTIFACT_JSON_BYTES - USER.len();
    // Exactly at the bound the request is read, and answered that a path of
    // text is no path; one byte more and it is not read at all.
    match resolve(room).unwrap().outcome {
        Some(Access::Refusal(refusal)) => {
            assert_eq!(refusal.message, "container path entry is not an object");
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert_malformed(
        &resolve(room + 1).unwrap_err(),
        "container path access request is larger than a keying request carries",
    );
}

#[test]
fn a_path_request_without_its_path_or_user_is_an_rpc_error() {
    use tearleads_proto::v1::{
        ResolveContainerPathAccessRequest, ResolveContainerPathAccessResponse,
        resolve_container_path_access_response::Outcome as Access,
    };
    let resolve = |request: &ResolveContainerPathAccessRequest| {
        rpc_call::<_, ResolveContainerPathAccessResponse>(
            &format!("{SERVICE}/ResolveContainerPathAccess"),
            request,
        )
    };
    let whole = ResolveContainerPathAccessRequest {
        path: Some(artifact("[]")),
        user_id: Some(artifact(r#""alice""#)),
        label: Some("a move".to_owned()),
        minimum_access_level: Some("read".to_owned()),
        principal_policies: None,
    };
    assert_refused!(
        resolve(&whole).unwrap().outcome,
        Access::Refusal,
        KeyingVerificationCode::MissingDependency,
        "a move path is required"
    );
    let without_path = ResolveContainerPathAccessRequest {
        path: None,
        ..whole.clone()
    };
    assert_malformed(&resolve(&without_path).unwrap_err(), "path is required");
    let without_user = ResolveContainerPathAccessRequest {
        user_id: None,
        ..whole
    };
    assert_malformed(&resolve(&without_user).unwrap_err(), "user_id is required");
}
