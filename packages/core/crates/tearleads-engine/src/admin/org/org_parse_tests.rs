use serde_json::json;
use tearleads_client::repos::org_ops::OrganizationProvisioningAttempt;

use super::{
    CreateOrgResponseWire, ProvisioningAttemptBodyWire, parse_membership,
    parse_organization_data_usage, parse_pending_blob_deletions_page, parse_roster_user,
};
use crate::admin::org_leave::OrganizationLeaveRequest;
use crate::admin::org_replacement::OrganizationReplacementAuthorization;

fn hex64(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

#[test]
fn create_org_response_wire_validates_digest_and_parses_fields() {
    let body = json!({
        "organizationId": "org-1",
        "userId": "user-1",
        "rootContainerId": "ctr-root",
        "rootMetadataDocumentId": "doc-root",
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": hex64('a'),
        "rootBundleDigest": hex64('b'),
        "organizationMetadataContainerId": "ctr-meta",
    });
    let parsed = CreateOrgResponseWire::from_wire(&body)
        .parse_response()
        .expect("valid create org response");
    assert_eq!(parsed.organization_id, "org-1");
    assert_eq!(parsed.root_bundle_digest, hex64('b'));

    let mut bad = body;
    bad["rootBundleDigest"] = json!("short");
    let err = CreateOrgResponseWire::from_wire(&bad)
        .parse_response()
        .expect_err("short digest");
    assert!(err.to_string().contains("64-char hex"));
}

#[test]
fn provisioning_attempt_body_wire_checks_founder_key_and_consistency() {
    let body = json!({
        "organizationId": "org-1",
        "rootContainerId": "ctr-1",
        "userId": "user-1",
        "initialAdminGroup": {
            "initialGroupPolicy": {
                "memberEnvelopes": [{ "memberKeyFingerprint": "fp-1" }]
            }
        }
    });
    let wire = ProvisioningAttemptBodyWire::from_body(&body);
    assert_eq!(wire.founder_key(), Some("fp-1"));

    let mut attempt = OrganizationProvisioningAttempt {
        replaced_organization_id: "org-1".to_owned(),
        user_id: "user-1".to_owned(),
        organization_id: "org-1".to_owned(),
        root_container_id: "ctr-1".to_owned(),
        identity_bundle_format: 1,
        serialized_artifacts: "{}".to_owned(),
        creation_intent: None,
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
    };
    wire.validate_matches(&attempt).expect("matching attempt");
    attempt.root_container_id = "ctr-other".to_owned();
    assert!(
        wire.validate_matches(&attempt)
            .expect_err("mismatched attempt")
            .to_string()
            .contains("inconsistent")
    );
}

#[test]
fn leave_request_and_replacement_auth_reject_invalid_fields() {
    let leave = json!({
        "organizationId": "org-1",
        "userId": "user-1",
        "requestedAt": "2026-01-01T00:00:00.000Z",
        "membersHead": {
            "principalId": "grp-members",
            "version": 1,
            "keyEpoch": 1,
            "stateHash": hex64('a'),
            "keyFingerprint": hex64('b'),
        },
        "signerDeviceId": "root",
        "signerKeyFingerprint": hex64('c'),
        "signature": "AAAA",
    });
    assert_eq!(
        OrganizationLeaveRequest::from_json(&leave)
            .expect("valid leave request")
            .members_head
            .version,
        1
    );

    let mut bad_leave = leave;
    bad_leave["membersHead"]["version"] = json!(0);
    assert!(
        OrganizationLeaveRequest::from_json(&bad_leave)
            .expect_err("zero version")
            .to_string()
            .contains(">= 1")
    );

    let err =
        OrganizationReplacementAuthorization::from_json(&json!({})).expect_err("missing fields");
    assert!(err.to_string().contains("replacesOrganizationId"));
}

#[test]
fn usage_pending_blobs_and_roster_parsers_validate_wire_invariants() {
    assert!(
        parse_organization_data_usage(&json!({
            "organizationId": "org-1",
            "blobs": { "blobCount": 0, "byteLength": 0 },
            "documents": { "breakdown": [], "byteLength": 0, "documentCount": 0, "updateCount": 0 },
            "totalByteLength": 0
        }))
        .expect_err("short breakdown")
        .to_string()
        .contains("4 entries")
    );
    assert!(
        parse_pending_blob_deletions_page(&json!({
            "blobs": [{ "status": "bogus" }]
        }))
        .expect_err("bad status")
        .to_string()
        .contains("bogus")
    );
    assert!(
        parse_roster_user(&json!({ "status": "unknown" }))
            .expect_err("bad roster status")
            .to_string()
            .contains("unknown")
    );
    let m = parse_membership(&json!({
        "organizationId": "org-1",
        "isPersonalOrganizationOwner": true,
        "syncPaused": false,
        "leaveRequestedAt": null,
    }))
    .expect("valid membership");
    assert!(m.is_personal_organization_owner);
}
