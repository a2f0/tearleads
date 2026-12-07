use tearleads_proto::v1::{
    ContainerAccessStructuralHashRequest, ContainerAccessStructuralHashResponse, JsValueKind,
    KeyingVerificationCode, container_access_structural_hash_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.ContainerKeyingService/ContainerAccessStructuralHash";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"parentContainerId":"container-parent","parentManifestHash":"abababababababababababababababababababababababababababababababab","systemSlot":"sys_v1_A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0abc","metadataDocumentId":"document-metadata"}"#;
const DIGEST: &str = "14cd9098e943def7c4817d7ff9d896668fb4c46146f68cc8d3f5f5dc3394150c";

fn call(
    structural: Option<tearleads_proto::v1::ArtifactJson>,
) -> Result<ContainerAccessStructuralHashResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(METHOD, &ContainerAccessStructuralHashRequest { structural })
}

#[test]
fn an_accepted_artifact_is_answered_with_its_digest() {
    match call(Some(artifact(ACCEPTED))).unwrap().outcome {
        Some(Outcome::Digest(digest)) => assert_eq!(encode_lower_hex(&digest), DIGEST),
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn a_refused_artifact_is_answered_with_its_refusal_and_not_an_rpc_error() {
    let refused = ACCEPTED.replace(r#""sys_v1_A"#, r#""sys_v2_A"#);
    match call(Some(artifact(&refused))).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "container system slot is invalid",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""document-metadata""#, "null");
    let noted = noted_artifact(
        &stand_in,
        &["metadataDocumentId"],
        JsValueKind::Undefined,
        &[],
    );
    match call(Some(noted)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "container access metadata state.metadataDocumentId must be a string",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_malformed(&call(None).unwrap_err(), "structural is required");
    let unread = call(Some(artifact("{"))).unwrap_err();
    assert!(unread.message.contains("structural is not canonical JSON"));
    let misfit = noted_artifact(ACCEPTED, &["nowhere"], JsValueKind::Undefined, &[]);
    assert_malformed(
        &call(Some(misfit)).unwrap_err(),
        "structural has a note that does not fit its JSON text",
    );
}

mod access {
    use tearleads_proto::v1::{
        AccessManifestCheckpointPath, AccessManifestLink, AccessManifestSource,
        CheckAccessManifestLocalCheckpointRequest, CheckAccessManifestLocalCheckpointResponse,
        CitedText, ErrorResponse, JsValueKind, KeyingErrorKind, KeyingRefusal,
        KeyingVerificationCode, NormalizeReferencedPrincipalHeadRequest,
        NormalizeReferencedPrincipalHeadResponse, NormalizeReferencedPrincipalHeadsRequest,
        NormalizeReferencedPrincipalHeadsResponse, ReadAccessManifestRequest,
        ReadAccessManifestResponse, ReferencedPrincipalKey, VerifyAccessEventRequest,
        VerifyAccessEventResponse, access_manifest_source::UserDeviceHeadsSource, cited_text,
        verify_access_event_request::BodySource,
    };

    use crate::encode_lower_hex;
    use crate::handlers::testing::{
        artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
    };
    use crate::hash::sha256_bytes;

    const SERVICE: &str = "tearleads.core.v1.ContainerKeyingService";
    const HASH: &str = "abababababababababababababababababababababababababababababababab";
    /// `computeAccessEventBodyHash({"action":"grant"})`.
    const BODY: &str = r#"{"action":"grant"}"#;
    const KEY: [u8; 3] = [1, 2, 3];

    fn call<Request: tearleads_proto::Message, Response: tearleads_proto::Message + Default>(
        method: &str,
        request: &Request,
    ) -> Result<Response, ErrorResponse> {
        rpc_call(&format!("{SERVICE}/{method}"), request)
    }

    fn event_json(body_hash: &str) -> String {
        let fingerprint = encode_lower_hex(&sha256_bytes(&KEY));
        let signature = format!("{}AA==", "A".repeat(6168));
        format!(
            r#"{{"version":1,"eventId":"event-1","eventType":"container.grant","objectKind":"container","objectId":"container-1","organizationId":"organization-1","previousManifestHash":null,"dependencyManifestHashes":[],"bodyHash":"{body_hash}","signerUserId":"user-1","signerDeviceId":"device-1","signerKeyFingerprint":"{fingerprint}","signedAt":"2026-04-25T12:00:00.000Z","signature":"{signature}"}}"#
        )
    }

    fn body_hash() -> [u8; 32] {
        crate::keying::container::access::access_event_body_hash(
            &crate::canonical::parse_canonical_json(BODY).unwrap(),
        )
    }

    fn verify_event(
        event: &str,
        body_source: Option<BodySource>,
    ) -> Result<VerifyAccessEventResponse, ErrorResponse> {
        call(
            "VerifyAccessEvent",
            &VerifyAccessEventRequest {
                event: Some(artifact(event)),
                body_source,
                signer_public_key: KEY.to_vec(),
            },
        )
    }

    #[test]
    fn an_event_that_reaches_its_signature_is_answered_with_it_as_an_obligation() {
        use tearleads_proto::v1::verify_access_event_response::Outcome;
        let event = event_json(&encode_lower_hex(&body_hash()));
        for body in [
            BodySource::Body(artifact(BODY)),
            BodySource::BodyHash(body_hash().to_vec()),
        ] {
            let response = verify_event(&event, Some(body)).unwrap();
            let [obligation] = response.obligations.as_slice() else {
                panic!("expected one obligation, got {:?}", response.obligations);
            };
            assert_eq!(obligation.public_key, KEY);
            assert_eq!(obligation.signature, vec![0; 4627]);
            assert_verification_refusal(
                obligation.failure.as_ref().unwrap(),
                KeyingVerificationCode::SignatureMismatch,
                "access event signature verification failed",
            );
            let Some(Outcome::Value(value)) = response.outcome else {
                panic!("expected a value");
            };
            assert_eq!(value.event_hash.len(), 32);
            let normalized = value.event.unwrap();
            assert_eq!(normalized.event_type, "container.grant");
            assert_eq!(normalized.previous_manifest_hash, None);
            assert_eq!(normalized.signature.len(), 6172);
        }
    }

    #[test]
    fn an_event_refused_before_its_signature_leaves_nothing_to_check() {
        use tearleads_proto::v1::verify_access_event_response::Outcome;
        let response =
            verify_event(&event_json(HASH), Some(BodySource::Body(artifact(BODY)))).unwrap();
        assert_eq!(response.obligations, []);
        let Some(Outcome::Refusal(refusal)) = response.outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "access event body hash does not match body",
        );
    }

    #[test]
    fn an_event_request_that_is_not_well_formed_is_an_rpc_error() {
        let event = event_json(HASH);
        assert_malformed(&verify_event(&event, None).unwrap_err(), "body is required");
        assert_malformed(
            &verify_event(&event, Some(BodySource::BodyHash(vec![0; 31]))).unwrap_err(),
            "body_hash must be a SHA-256 digest",
        );
        let unread = call::<_, VerifyAccessEventResponse>(
            "VerifyAccessEvent",
            &VerifyAccessEventRequest {
                event: None,
                body_source: Some(BodySource::Body(artifact(BODY))),
                signer_public_key: KEY.to_vec(),
            },
        );
        assert_malformed(&unread.unwrap_err(), "event is required");
    }

    fn manifest_json(key_target_hash: &str) -> String {
        format!(
            r#"{{"version":1,"objectKind":"container","objectId":"container-1","organizationId":"organization-1","epoch":1,"previousManifestHash":null,"eventHash":"{HASH}","structuralHash":"{HASH}","grantRoot":"{HASH}","referencedPrincipalHeads":[],"referencedUserDeviceHeads":[{{}}],"keyTargetHash":"{key_target_hash}"}}"#
        )
    }

    fn read_manifest(
        source: Option<AccessManifestSource>,
        expected: Option<&str>,
    ) -> Result<ReadAccessManifestResponse, ErrorResponse> {
        call(
            "ReadAccessManifest",
            &ReadAccessManifestRequest {
                source,
                expected_manifest_hash: expected.map(|text| CitedText {
                    value: Some(cited_text::Value::Text(text.to_owned())),
                }),
            },
        )
    }

    fn source(manifest: &str, heads: Option<UserDeviceHeadsSource>) -> AccessManifestSource {
        AccessManifestSource {
            manifest: Some(artifact(manifest)),
            user_device_heads_source: heads,
            detached_manifest_hash: None,
        }
    }

    #[test]
    fn a_refusal_of_the_user_device_heads_is_answered_where_they_are_read() {
        use tearleads_proto::v1::read_access_manifest_response::Outcome;
        let refused = || {
            Some(UserDeviceHeadsSource::UserDeviceHeadsRefusal(
                KeyingRefusal {
                    code: KeyingVerificationCode::InvalidShape.into(),
                    message: "referenced user device head has unexpected keys: ".to_owned(),
                    kind: KeyingErrorKind::Verification.into(),
                    policy_code: 0,
                },
            ))
        };
        // After everything before the heads, and before the key target hash.
        let response = read_manifest(Some(source(&manifest_json("nope"), refused())), None);
        let Some(Outcome::Refusal(refusal)) = response.unwrap().outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "referenced user device head has unexpected keys: ",
        );
        let earlier = manifest_json(HASH).replace(r#""epoch":1"#, r#""epoch":0"#);
        let response = read_manifest(Some(source(&earlier, refused())), None);
        let Some(Outcome::Refusal(refusal)) = response.unwrap().outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "access manifest.epoch must be a positive integer",
        );
    }

    #[test]
    fn a_manifest_is_read_and_held_to_the_hash_its_caller_expects() {
        use tearleads_proto::v1::read_access_manifest_response::Outcome;
        let heads = || Some(UserDeviceHeadsSource::UserDeviceHeads(artifact("[]")));
        let manifest = manifest_json(HASH);
        let Some(Outcome::Value(read)) = read_manifest(Some(source(&manifest, heads())), None)
            .unwrap()
            .outcome
        else {
            panic!("expected a value");
        };
        let hash = encode_lower_hex(&read.manifest_hash);
        assert_eq!(read.manifest.unwrap().epoch, 1.0);
        let held = read_manifest(Some(source(&manifest, heads())), Some(&hash)).unwrap();
        assert!(matches!(held.outcome, Some(Outcome::Value(_))));
        let Some(Outcome::Refusal(refusal)) =
            read_manifest(Some(source(&manifest, heads())), Some(HASH))
                .unwrap()
                .outcome
        else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "access manifest snapshot hash does not match expected hash",
        );

        // A detached hash is the manifest's, whatever its own would be.
        let mut detached = source(&manifest, heads());
        detached.detached_manifest_hash = Some(vec![7; 32]);
        let Some(Outcome::Value(read)) = read_manifest(Some(detached), None).unwrap().outcome
        else {
            panic!("expected a value");
        };
        assert_eq!(read.manifest_hash, vec![7; 32]);
    }

    #[test]
    fn a_manifest_request_that_is_not_well_formed_is_an_rpc_error() {
        assert_malformed(
            &read_manifest(None, None).unwrap_err(),
            "source is required",
        );
        let manifest = manifest_json(HASH);
        assert_malformed(
            &read_manifest(Some(source(&manifest, None)), None).unwrap_err(),
            "user_device_heads is required",
        );
        let mut short = source(
            &manifest,
            Some(UserDeviceHeadsSource::UserDeviceHeads(artifact("[]"))),
        );
        short.detached_manifest_hash = Some(vec![7; 31]);
        assert_malformed(
            &read_manifest(Some(short), None).unwrap_err(),
            "detached_manifest_hash must be a SHA-256 digest",
        );
        let unnamed = Some(UserDeviceHeadsSource::UserDeviceHeadsRefusal(
            KeyingRefusal::default(),
        ));
        assert_malformed(
            &read_manifest(Some(source(&manifest, unnamed)), None).unwrap_err(),
            "user_device_heads_refusal names no error",
        );
    }

    fn head_json(principal_id: &str) -> String {
        format!(
            r#"{{"principalType":"group","principalId":"{principal_id}","version":1,"keyEpoch":1,"stateHash":"{HASH}","keyFingerprint":"{HASH}"}}"#
        )
    }

    #[test]
    fn a_normalizers_answer_is_refused_where_canonical_json_cannot_say_it() {
        use tearleads_proto::v1::normalize_referenced_principal_head_response::Outcome;
        let noted = noted_artifact(
            &head_json("p\u{fffd}"),
            &["principalId"],
            JsValueKind::IllFormedString,
            &[0x70, 0xd800],
        );
        let response: NormalizeReferencedPrincipalHeadResponse = call(
            "NormalizeReferencedPrincipalHead",
            &NormalizeReferencedPrincipalHeadRequest { head: Some(noted) },
        )
        .unwrap();
        let Some(Outcome::Refusal(refusal)) = response.outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.principalId must be well-formed Unicode",
        );
    }

    #[test]
    fn a_list_of_heads_is_normalized_in_order_and_held_to_the_head_before_it() {
        use tearleads_proto::v1::normalize_referenced_principal_heads_response::Outcome;
        let normalize = |heads: &str, after: Option<(&str, &str)>| {
            call::<_, NormalizeReferencedPrincipalHeadsResponse>(
                "NormalizeReferencedPrincipalHeads",
                &NormalizeReferencedPrincipalHeadsRequest {
                    heads: Some(artifact(heads)),
                    after: after.map(|(principal_type, principal_id)| ReferencedPrincipalKey {
                        principal_type: principal_type.to_owned(),
                        principal_id: principal_id.to_owned(),
                    }),
                },
            )
        };
        let heads = format!("[{},{}]", head_json("c"), head_json("b"));
        let Some(Outcome::Value(list)) = normalize(&heads, Some(("group", "a"))).unwrap().outcome
        else {
            panic!("expected a value");
        };
        let ids: Vec<&str> = list
            .heads
            .iter()
            .map(|head| head.principal_id.as_str())
            .collect();
        assert_eq!(ids, ["b", "c"]);

        let Some(Outcome::Refusal(refusal)) =
            normalize(&heads, Some(("group", "b"))).unwrap().outcome
        else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::DuplicateEntry,
            "access manifest referencedPrincipalHeads contains a duplicate",
        );
        let Some(Outcome::Refusal(refusal)) = normalize("{}", None).unwrap().outcome else {
            panic!("expected a refusal");
        };
        assert_eq!(refusal.kind, i32::from(KeyingErrorKind::Error));
        assert_malformed(
            &normalize(&heads, Some(("user", "a"))).unwrap_err(),
            "after names no principal type",
        );
    }

    #[test]
    fn a_checkpoint_request_without_its_manifest_is_an_rpc_error() {
        let check = |current: Option<AccessManifestLink>, checkpoint| {
            call::<_, CheckAccessManifestLocalCheckpointResponse>(
                "CheckAccessManifestLocalCheckpoint",
                &CheckAccessManifestLocalCheckpointRequest {
                    current,
                    checkpoint,
                },
            )
        };
        let path = AccessManifestCheckpointPath {
            local_checkpoint: Some(artifact("null")),
            ..AccessManifestCheckpointPath::default()
        };
        assert_malformed(
            &check(None, Some(path.clone())).unwrap_err(),
            "current is required",
        );
        assert_malformed(
            &check(Some(AccessManifestLink::default()), None).unwrap_err(),
            "checkpoint is required",
        );
        // No checkpoint: nothing to hold the manifest to.
        let accepted = check(Some(AccessManifestLink::default()), Some(path)).unwrap();
        assert!(accepted.outcome.is_some());
    }

    #[test]
    fn a_manifest_is_verified_against_a_whole_checkpoint_path_or_none() {
        use tearleads_proto::v1::{
            AccessManifestChainResume, VerifyAccessManifestRequest, VerifyAccessManifestResponse,
        };
        let verify = |checkpoint: AccessManifestCheckpointPath| {
            call::<_, VerifyAccessManifestResponse>(
                "VerifyAccessManifest",
                &VerifyAccessManifestRequest {
                    source: Some(source(
                        &manifest_json(HASH),
                        Some(UserDeviceHeadsSource::UserDeviceHeads(artifact("[]"))),
                    )),
                    checkpoint: Some(checkpoint),
                    ..VerifyAccessManifestRequest::default()
                },
            )
        };
        let whole = AccessManifestCheckpointPath {
            local_checkpoint: Some(artifact("null")),
            ..AccessManifestCheckpointPath::default()
        };
        // Held to nothing else, the manifest is refused for its hash.
        assert!(verify(whole.clone()).unwrap().outcome.is_some());
        let part = AccessManifestCheckpointPath {
            more: true,
            ..whole.clone()
        };
        assert_malformed(
            &verify(part).unwrap_err(),
            "checkpoint must be a whole path",
        );
        let resumed = AccessManifestCheckpointPath {
            resume: Some(AccessManifestChainResume::default()),
            ..whole.clone()
        };
        assert_malformed(
            &verify(resumed).unwrap_err(),
            "checkpoint must be a whole path",
        );
        let long = AccessManifestCheckpointPath {
            predecessors: vec![AccessManifestLink::default(); 2049],
            ..whole
        };
        assert_malformed(
            &verify(long).unwrap_err(),
            "checkpoint path part is longer than a request carries",
        );
    }
}
