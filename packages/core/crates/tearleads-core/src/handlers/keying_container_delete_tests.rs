//! The container deletion methods: which answer each request gets. What the
//! verifier decides is held by its vectors.

use tearleads_proto::v1::{
    ErrorResponse, KeyingVerificationCode, NormalizeContainerDeleteBodyRequest,
    NormalizeContainerDeleteBodyResponse, VerifyContainerDeleteEventRequest,
    VerifyContainerDeleteEventResponse, normalize_container_delete_body_response,
    verify_container_delete_event_response::Outcome,
};

use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};

const SERVICE: &str = "tearleads.core.v1.ContainerKeyingService";
const ROOT: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const CHILD: &str = "0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b";

fn body() -> String {
    format!(
        r#"{{"eventType":"container.delete","authorizingContainerManifestHashes":["{ROOT}","{CHILD}"]}}"#
    )
}

fn evidence(expected: &str) -> String {
    format!(
        r#"{{"event":{{"eventHash":"{ROOT}","event":{{"objectKind":"container","eventType":"container.delete","objectId":"container-child","organizationId":"organization-1","previousManifestHash":"{CHILD}","signerUserId":"alice","dependencyManifestHashes":["{CHILD}","{ROOT}"]}}}},"authorizingContainerPath":[{{"manifestHash":"{ROOT}","state":{{"containerId":"container-root","organizationId":"organization-1","parentContainerId":null,"parentManifestHash":null,"systemSlot":null,"directGrants":[{{"accessLevel":"admin","subjectId":"alice","subjectType":"user"}}]}},"principals":[]}},{{"manifestHash":"{CHILD}","state":{{"containerId":"container-child","organizationId":"organization-1","parentContainerId":"container-root","parentManifestHash":"{ROOT}","systemSlot":null,"directGrants":[]}},"principals":[]}}],"expectedContainerId":"{expected}"}}"#
    )
}

fn verify(expected: &str) -> Outcome {
    let answer: VerifyContainerDeleteEventResponse = rpc_call(
        &format!("{SERVICE}/VerifyContainerDeleteEvent"),
        &VerifyContainerDeleteEventRequest {
            body: Some(artifact(&body())),
            evidence: Some(artifact(&evidence(expected))),
        },
    )
    .unwrap();
    answer.outcome.unwrap()
}

#[test]
fn a_deletion_is_held_or_refused() {
    assert_eq!(verify("container-child"), Outcome::Held(true));
    match verify("container-root") {
        Outcome::Held(_) => panic!("a deletion of another container was held"),
        Outcome::Refusal(refusal) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::ObjectMismatch,
            "container delete event targets the wrong container",
        ),
    }
}

#[test]
fn a_body_is_answered_with_its_path_in_order() {
    use normalize_container_delete_body_response::Outcome;
    let call = |body: Option<&str>| -> Result<NormalizeContainerDeleteBodyResponse, ErrorResponse> {
        rpc_call(
            &format!("{SERVICE}/NormalizeContainerDeleteBody"),
            &NormalizeContainerDeleteBodyRequest {
                body: body.map(artifact),
            },
        )
    };
    let Some(Outcome::Value(value)) = call(Some(&body())).unwrap().outcome else {
        panic!("the body was refused");
    };
    assert_eq!(value.authorizing_container_manifest_hashes, [ROOT, CHILD]);
    let other = body().replace("container.delete", "container.revoke");
    let Some(Outcome::Refusal(refusal)) = call(Some(&other)).unwrap().outcome else {
        panic!("another event's body was normalized");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidDomain,
        "container delete event body must use container.delete",
    );
    assert_malformed(&call(None).unwrap_err(), "body is required");
}
