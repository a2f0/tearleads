//! The attachment, purge, and body methods of document access: which
//! answer each kind of request gets.

use super::*;

/// A signed `attachment.bind` of `blob_id` whose body is of `blob-1`, its
/// body, and the key it names.
fn attachment(blob_id: &str, linked: &str) -> VerifyAttachmentEventRequest {
    let key = vec![7_u8; 2592];
    let body = format!(
        r#"{{"eventType":"attachment.bind","bindingId":"binding-1","blobId":"blob-1","documentId":"document-1","slotId":"slot-1","expectedBindingId":null,"documentManifestHash":"{linked}"}}"#
    );
    let body_hash = read_artifact(Some(&artifact(&body)), "body", |body| {
        Ok(encode_lower_hex(&access_event_body_hash(
            &normalize_canonical_json_value(body, "access event body")?,
        )))
    })
    .unwrap()
    .unwrap();
    let event = format!(
        r#"{{"version":1,"eventId":"event-1","eventType":"attachment.bind","objectKind":"blob","objectId":"{blob_id}","organizationId":"organization-1","previousManifestHash":null,"dependencyManifestHashes":["{CONTAINER}","{linked}"],"bodyHash":"{body_hash}","signerUserId":"alice","signerDeviceId":"device-1","signerKeyFingerprint":"{}","signedAt":"2026-04-25T12:00:00.000Z","signature":"{}AA=="}}"#,
        encode_lower_hex(&sha256_bytes(&key)),
        "A".repeat(6168)
    );
    let evidence = format!(
        r#"{{"kind":"attachment.bind","historical":false,"documentManifest":{{"manifestHash":"{linked}","state":{{"documentId":"document-1","organizationId":"organization-1","epoch":1,"linkedContainerIds":["container-1"]}}}},"expected":{{}}}}"#
    );
    let paths = format!(
        r#"{{"containers":{},"chains":[[0]],"authorizingContainerPaths":[0,1]}}"#,
        path()
    );
    VerifyAttachmentEventRequest {
        event: Some(artifact(&event)),
        body: Some(artifact(&body)),
        signer_public_key: key,
        evidence: Some(artifact(&evidence)),
        paths: Some(artifact(&paths)),
        path_hashes: None,
    }
}

#[test]
fn an_attachment_event_is_answered_beside_its_signature() {
    use verify_attachment_event_response::Outcome;
    let linked = "d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1";
    let call = |request: &VerifyAttachmentEventRequest| -> VerifyAttachmentEventResponse {
        rpc_call(&format!("{SERVICE}/VerifyAttachmentEvent"), request).unwrap()
    };
    let accepted = call(&attachment("blob-1", linked));
    assert_eq!(accepted.obligations.len(), 1);
    assert_eq!(accepted.obligations[0].public_key, vec![7_u8; 2592]);
    let Some(Outcome::Value(value)) = accepted.outcome else {
        panic!("the binding was refused");
    };
    assert!(value.body.contains(r#""slotId":"slot-1""#));
    assert_eq!(value.event.unwrap().event_hash.len(), 32);

    // A refusal reached after the signature travels with the obligation.
    let after = call(&attachment("blob-2", linked));
    assert_eq!(after.obligations.len(), 1);
    let Some(Outcome::Refusal(refusal)) = after.outcome else {
        panic!("an event on another blob was accepted");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::ObjectMismatch,
        "attachment access event blob id does not match body",
    );

    // The three artifacts are bounded together, as a link set's are.
    let padding = "x".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES * 3 / 4);
    let long = |key: &str| artifact(&format!(r#"{{"{key}":"{padding}"}}"#));
    let over = VerifyAttachmentEventRequest {
        event: Some(long("event")),
        body: Some(long("body")),
        signer_public_key: Vec::new(),
        evidence: Some(long("evidence")),
        paths: Some(long("paths")),
        path_hashes: Some(long("hashes")),
    };
    let error = rpc_call::<_, VerifyAttachmentEventResponse>(
        &format!("{SERVICE}/VerifyAttachmentEvent"),
        &over,
    )
    .unwrap_err();
    assert_malformed(
        &error,
        "document access verification is larger than a keying request carries",
    );

    // One reached before it travels alone.
    let mut before = attachment("blob-1", linked);
    before.body = Some(artifact("null"));
    let before = call(&before);
    assert_eq!(before.obligations.len(), 0);
    assert!(matches!(before.outcome, Some(Outcome::Refusal(_))));
}

#[test]
fn a_purge_is_held_or_refused() {
    use verify_document_purge_event_response::Outcome;
    let linked = "d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1";
    let body = format!(
        r#"{{"eventType":"document.purge","authorizingContainerManifestHashes":["{CONTAINER}"],"containerId":"container-1","containerManifestHash":"{CONTAINER}","documentManifestHash":"{linked}"}}"#
    );
    let evidence = |expected: &str| {
        format!(
            r#"{{"event":{},"documentManifest":{{"manifestHash":"{linked}","state":{{"documentId":"document-1","organizationId":"organization-1","epoch":1,"linkedContainerIds":["container-1"]}}}},"authorizingContainerPath":{},"expectedDocumentId":"{expected}"}}"#,
            event(
                "document.purge",
                &format!(r#""{linked}""#),
                &format!(r#"["{CONTAINER}"]"#)
            ),
            path()
        )
    };
    let call = |expected: &str| -> VerifyDocumentPurgeEventResponse {
        rpc_call(
            &format!("{SERVICE}/VerifyDocumentPurgeEvent"),
            &VerifyDocumentPurgeEventRequest {
                body: Some(artifact(&body)),
                evidence: Some(artifact(&evidence(expected))),
            },
        )
        .unwrap()
    };
    assert_eq!(call("document-1").outcome, Some(Outcome::Held(true)));
    let Some(Outcome::Refusal(refusal)) = call("document-2").outcome else {
        panic!("a purge of another document was held");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::ObjectMismatch,
        "document purge event targets the wrong document",
    );
}

#[test]
fn a_body_is_normalized_as_the_events_it_is_named_of() {
    use normalize_document_access_body_response::Outcome;
    let call = |body: Option<Body>| -> Result<NormalizeDocumentAccessBodyResponse, ErrorResponse> {
        rpc_call(
            &format!("{SERVICE}/NormalizeDocumentAccessBody"),
            &NormalizeDocumentAccessBodyRequest { body },
        )
    };
    let Some(Outcome::Json(json)) = call(Some(Body::LinkSet(artifact(BODY)))).unwrap().outcome
    else {
        panic!("the link body was refused");
    };
    assert!(json.starts_with(r#"{"blobRewraps":[],"containerId":"container-1""#));
    // The same body is no attachment's and no purge's.
    for body in [
        Body::Attachment(artifact(BODY)),
        Body::Purge(artifact(BODY)),
    ] {
        assert!(matches!(
            call(Some(body)).unwrap().outcome,
            Some(Outcome::Refusal(_))
        ));
    }
    assert_malformed(&call(None).unwrap_err(), "body is required");
}
