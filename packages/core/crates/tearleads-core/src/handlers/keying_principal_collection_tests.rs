//! The RPCs the collections of a principal state are normalized and hashed
//! through.

use tearleads_proto::v1::{
    ErrorResponse, JsValueKind, KeyingErrorKind, NormalizePrincipalCollectionRequest,
    NormalizePrincipalCollectionResponse, PrincipalCollectionKind, PrincipalCollectionRootRequest,
    PrincipalCollectionRootResponse, PrincipalPolicyValidationCode,
    normalize_principal_collection_response, principal_collection_root_response,
};

use crate::handlers::testing::{artifact, assert_malformed, noted_artifact, rpc_call};
use crate::hash::sha256_bytes;

fn method(name: &str) -> String {
    format!("tearleads.core.v1.PrincipalKeyingService/{name}")
}

fn root(request: &PrincipalCollectionRootRequest) -> PrincipalCollectionRootResponse {
    rpc_call(&method("PrincipalCollectionRoot"), request).unwrap()
}

#[test]
fn a_collection_is_answered_with_its_root_whole_or_in_runs() {
    use principal_collection_root_response::Outcome;
    let kind = i32::from(PrincipalCollectionKind::Members);
    let whole = root(&PrincipalCollectionRootRequest {
        kind,
        items: Some(artifact(
            r#"[{"userId":"b"},{"userId":"a"},{"userId":"c"}]"#,
        )),
        carry: None,
        more: false,
    });
    let expected = sha256_bytes(br#"[{"userId":"a"},{"userId":"b"},{"userId":"c"}]"#);
    assert_eq!(whole.outcome, Some(Outcome::Digest(expected.to_vec())));

    let first = root(&PrincipalCollectionRootRequest {
        kind,
        items: Some(artifact(r#"[{"userId":"b"},{"userId":"a"}]"#)),
        carry: None,
        more: true,
    });
    let Some(Outcome::Carry(carry)) = first.outcome else {
        panic!("expected a carry");
    };
    assert_eq!(carry.last_key, "b");
    let last = root(&PrincipalCollectionRootRequest {
        kind,
        items: Some(artifact(r#"[{"userId":"c"}]"#)),
        carry: Some(carry.clone()),
        more: false,
    });
    assert_eq!(last.outcome, Some(Outcome::Digest(expected.to_vec())));

    let duplicate = root(&PrincipalCollectionRootRequest {
        kind,
        items: Some(artifact(r#"[{"userId":"b"}]"#)),
        carry: Some(carry.clone()),
        more: false,
    });
    let Some(Outcome::Refusal(refusal)) = duplicate.outcome else {
        panic!("expected a refusal");
    };
    assert_eq!(refusal.kind, i32::from(KeyingErrorKind::Error));
    assert_eq!(
        refusal.message,
        "Principal state cannot contain duplicate members"
    );

    let out_of_order: Result<PrincipalCollectionRootResponse, ErrorResponse> = rpc_call(
        &method("PrincipalCollectionRoot"),
        &PrincipalCollectionRootRequest {
            kind,
            items: Some(artifact(r#"[{"userId":"a"}]"#)),
            carry: Some(carry),
            more: false,
        },
    );
    assert_malformed(
        &out_of_order.unwrap_err(),
        "a run of a principal collection must follow the run before it",
    );
    let unnamed: Result<PrincipalCollectionRootResponse, ErrorResponse> = rpc_call(
        &method("PrincipalCollectionRoot"),
        &PrincipalCollectionRootRequest {
            kind: 0,
            items: Some(artifact("[]")),
            carry: None,
            more: false,
        },
    );
    assert_malformed(
        &unnamed.unwrap_err(),
        "kind must name a principal collection",
    );
}

#[test]
fn a_collection_is_normalized_whole_or_in_runs() {
    use normalize_principal_collection_response::Outcome;
    let call = |kind: PrincipalCollectionKind, items: &str, after_key: Option<&str>| {
        rpc_call::<_, NormalizePrincipalCollectionResponse>(
            &method("NormalizePrincipalCollection"),
            &NormalizePrincipalCollectionRequest {
                kind: kind.into(),
                items: Some(artifact(items)),
                after_key: after_key.map(str::to_owned),
            },
        )
    };
    let grants = r#"[{"containerId":"b","accessLevel":"read","note":1},{"accessLevel":"admin","containerId":"a"}]"#;
    let Some(Outcome::Order(order)) = call(PrincipalCollectionKind::Grants, grants, None)
        .unwrap()
        .outcome
    else {
        panic!("expected an order");
    };
    assert_eq!(order.positions, [1, 0]);
    let Some(Outcome::Refusal(refusal)) = call(PrincipalCollectionKind::Grants, grants, Some("a"))
        .unwrap()
        .outcome
    else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refusal.message,
        "Principal cannot contain duplicate container grants"
    );
    assert_malformed(
        &call(PrincipalCollectionKind::Grants, grants, Some("c")).unwrap_err(),
        "a run of a principal collection must follow the run before it",
    );
    let Some(Outcome::Refusal(envelope)) = call(
        PrincipalCollectionKind::MemberEnvelopes,
        r#"[{"userId":""}]"#,
        None,
    )
    .unwrap()
    .outcome
    else {
        panic!("expected a refusal");
    };
    assert_eq!(
        envelope.policy_code,
        i32::from(PrincipalPolicyValidationCode::InvalidArtifact)
    );
    assert_eq!(
        envelope.message,
        "Principal member envelope identity is invalid"
    );
}

#[test]
fn a_refused_item_is_answered_with_its_own_refusal_whatever_it_held() {
    use principal_collection_root_response::Outcome;
    // A key epoch of negative zero is read as the number it was and refused
    // as no key epoch, not as a value the text cannot say.
    let hash = "ab".repeat(32);
    let envelope = format!(
        r#"[{{"userId":"a","userDeviceStateHash":"{hash}","userKeyEpoch":0,"memberKeyFingerprint":"{hash}","kemCipherText":"AAAA","wrappedKey":"AAAA"}}]"#
    );
    let response = root(&PrincipalCollectionRootRequest {
        kind: PrincipalCollectionKind::MemberEnvelopes.into(),
        items: Some(noted_artifact(
            &envelope,
            &["0", "userKeyEpoch"],
            JsValueKind::NegativeZero,
            &[],
        )),
        carry: None,
        more: false,
    });
    let Some(Outcome::Refusal(refusal)) = response.outcome else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refusal.kind,
        i32::from(KeyingErrorKind::PrincipalPolicyValidation)
    );
    assert_eq!(
        refusal.message,
        "Principal member envelope identity is invalid"
    );
}
