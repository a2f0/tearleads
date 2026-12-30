#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::org_ops::get_org_provisioning_attempt;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::admin::http::AdminHttpClient;
#[cfg(feature = "billing")]
use crate::admin::org_create::remove_native_restore_provisioning_attempt;
use crate::admin::org_create::{
    CreateOrganizationOutcome, CreateOrganizationResponse, CreateOrganizationSubmitRequest,
    finalize_organization_replacement, submit_organization_creation,
};
use crate::admin::org_replacement::{
    OrganizationReplacementAuthorization, sign_organization_replacement_authorization,
    verify_organization_replacement_response,
};
use crate::sync::http::SessionContext;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const USER_ID: &str = "22222222-2222-4222-8222-222222222222";
const OLD_ORG_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_ORG_ID: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROOT_CTR_ID: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ORG_META_CTR_ID: &str = "12121212-1212-4121-8121-121212121212";
const ADMIN_GRP_ID: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MEMBER_GRP_ID: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const META_DOC_ID: &str = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

fn admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> AdminHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = AdminHttpClient::new("https://api.tearleads.test", http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: USER_ID.to_owned(),
            token: "tok-org".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    client
}

fn h(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn create_req_body(org_id: &str, root_ctr_id: &str, auth: Option<&Value>) -> Value {
    let mut body = json!({
        "userId": USER_ID,
        "organizationId": org_id,
        "rootContainerId": root_ctr_id,
        "adminGroupId": ADMIN_GRP_ID,
        "memberGroupId": MEMBER_GRP_ID,
    });
    if let Some(a) = auth {
        body["replacementAuthorization"] = a.clone();
    }
    body
}

fn create_resp_body(org_id: &str, root_ctr_id: &str, auth: Option<&Value>) -> Value {
    json!({
        "organizationId": org_id,
        "rootContainerId": root_ctr_id,
        "userId": USER_ID,
        "rootMetadataDocumentId": META_DOC_ID,
        "rootMetadataAccessEpoch": 1,
        "rootMetadataAccessStateHash": h('4'),
        "rootBundleDigest": h('5'),
        "organizationMetadataContainerId": ORG_META_CTR_ID,
        "replacementAuthorization": auth.cloned().unwrap_or(Value::Null),
    })
}

#[test]
fn ordinary_org_creation_persists_retains_on_503_and_clears_on_terminal_outcomes() {
    let dir = TempTestDir::new("admin-org-create");
    let mut db = open_chacha_db(&dir, "create.db", 21);
    let clock = FixedClock(1_765_000_000_000);
    let req = CreateOrganizationSubmitRequest {
        user_id: USER_ID.to_owned(),
        organization_id: NEW_ORG_ID.to_owned(),
        root_container_id: ROOT_CTR_ID.to_owned(),
        replaces_organization_id: None,
        #[cfg(feature = "billing")]
        native_subscription_restore: false,
        creation_intent: Some("{\"name\":\"Acme\"}".to_owned()),
        request_body: create_req_body(NEW_ORG_ID, ROOT_CTR_ID, None),
        replacement_signer_public_key: None,
        now_iso: NOW_ISO.to_owned(),
    };

    // 1. Transient 503 fails AND retains durable attempt for safe replay.
    let mut http = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "db unavailable" })),
        json_resp(200, &create_resp_body(NEW_ORG_ID, ROOT_CTR_ID, None)),
    ]);
    let mut client = admin_client(&mut http, &clock);
    assert!(submit_organization_creation(&mut db, &mut client, &req).is_err());
    assert!(
        get_org_provisioning_attempt(&mut db, NEW_ORG_ID)
            .unwrap()
            .is_some()
    );

    // 2. Retry succeeds and releases ordinary durable attempt.
    let ok = submit_organization_creation(&mut db, &mut client, &req).unwrap();
    let CreateOrganizationOutcome::Created {
        response,
        adopted_replacement,
    } = ok
    else {
        panic!("expected Created");
    };
    assert_eq!(response.organization_id, NEW_ORG_ID);
    assert!(!adopted_replacement);
    assert!(
        get_org_provisioning_attempt(&mut db, NEW_ORG_ID)
            .unwrap()
            .is_none()
    );

    // 3. 409 user_key_epoch_stale clears attempt and returns StaleUserKeyEpoch.
    let mut http2 = ScriptedHttp::new(vec![
        json_resp(
            409,
            &json!({ "code": "user_key_epoch_stale", "error": "refresh device chain" }),
        ),
        json_resp(
            410,
            &json!({ "code": "organization_creation_purged", "error": "purged" }),
        ),
    ]);
    let mut client2 = admin_client(&mut http2, &clock);
    assert_eq!(
        submit_organization_creation(&mut db, &mut client2, &req).unwrap(),
        CreateOrganizationOutcome::StaleUserKeyEpoch
    );
    assert!(
        get_org_provisioning_attempt(&mut db, NEW_ORG_ID)
            .unwrap()
            .is_none()
    );

    // 4. 410 organization_creation_purged clears attempt and returns CreationPurged.
    assert_eq!(
        submit_organization_creation(&mut db, &mut client2, &req).unwrap(),
        CreateOrganizationOutcome::CreationPurged
    );
    assert!(
        get_org_provisioning_attempt(&mut db, NEW_ORG_ID)
            .unwrap()
            .is_none()
    );
}

#[test]
fn purged_org_replacement_signs_verifies_pins_checkpoints_and_rejects_tamper() {
    let dir = TempTestDir::new("admin-org-replace");
    let mut db = open_chacha_db(&dir, "replace.db", 22);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(7);
    let mut seed = [0_u8; 32];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, sk) = ml_dsa87_keygen(&seed).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));

    let unsigned = OrganizationReplacementAuthorization {
        signer_key_fingerprint: fp,
        ..unsigned_replacement()
    };
    let signed =
        sign_organization_replacement_authorization(&mut rng, &unsigned, &pk, &sk).unwrap();
    let signed_json = signed.to_json();

    // Tampered authorization (mutated root_manifest_hash) must fail verification.
    let mut tampered = signed.clone();
    tampered.root_manifest_hash = h('9');
    let bad_resp = CreateOrganizationResponse {
        organization_id: NEW_ORG_ID.to_owned(),
        root_container_id: ROOT_CTR_ID.to_owned(),
        user_id: USER_ID.to_owned(),
        root_metadata_document_id: META_DOC_ID.to_owned(),
        root_metadata_access_epoch: 1,
        root_metadata_access_state_hash: h('9'),
        root_bundle_digest: h('5'),
        organization_metadata_container_id: ORG_META_CTR_ID.to_owned(),
        replacement_authorization: Some(tampered),
        raw: json!({}),
    };
    assert!(matches!(
        verify_organization_replacement_response(&bad_resp, OLD_ORG_ID, USER_ID, &pk),
        Err(SyncError::Keying(_))
    ));

    // Self-replacement must be refused at signing time.
    let mut self_rep = unsigned.clone();
    self_rep.organization_id = OLD_ORG_ID.to_owned();
    assert!(sign_organization_replacement_authorization(&mut rng, &self_rep, &pk, &sk).is_err());

    // Valid replacement submit pins founder + 3 genesis policy checkpoints and retains attempt until finalize.
    let req = replacement_request(
        NEW_ORG_ID,
        create_req_body(NEW_ORG_ID, ROOT_CTR_ID, Some(&signed_json)),
        &pk,
    );
    let resp_json = create_resp_body(NEW_ORG_ID, ROOT_CTR_ID, Some(&signed_json));
    let mut http = ScriptedHttp::new(vec![json_resp(200, &resp_json), json_resp(200, &resp_json)]);
    let mut client = admin_client(&mut http, &clock);
    assert_replacement_submit_and_finalize(&mut db, &mut client, &req, &pk);
    drop(client);
    let sent: Value = serde_json::from_slice(&http.seen[1].body).unwrap();
    assert_eq!(sent["finalizeReplacement"], true);

    #[cfg(feature = "billing")]
    {
        // Native restore attempt release helper works cleanly.
        let native_req = CreateOrganizationSubmitRequest {
            user_id: USER_ID.to_owned(),
            organization_id: NEW_ORG_ID.to_owned(),
            root_container_id: ROOT_CTR_ID.to_owned(),
            replaces_organization_id: None,
            native_subscription_restore: true,
            creation_intent: None,
            request_body: create_req_body(NEW_ORG_ID, ROOT_CTR_ID, None),
            replacement_signer_public_key: None,
            now_iso: NOW_ISO.to_owned(),
        };
        let mut http2 = ScriptedHttp::new(vec![json_resp(
            200,
            &create_resp_body(NEW_ORG_ID, ROOT_CTR_ID, None),
        )]);
        let mut client2 = admin_client(&mut http2, &clock);
        submit_organization_creation(&mut db, &mut client2, &native_req).unwrap();
        assert!(remove_native_restore_provisioning_attempt(&mut db, USER_ID, NEW_ORG_ID).unwrap());
    }
}

/// The server committed a replacement and its answer was lost. Then the user's key
/// changed. The server answers the new request with the organization it has linked.
#[test]
fn a_replacement_stored_for_an_older_key_is_dropped_and_the_linked_one_adopted() {
    const LOST_ORG_ID: &str = "99999999-9999-4999-8999-999999999999";
    let dir = TempTestDir::new("admin-org-replace-key-change");
    let mut db = open_chacha_db(&dir, "replace.db", 23);
    let clock = FixedClock(1_765_000_000_000);
    let mut rng = TestRng(9);
    let mut seed = [0_u8; 32];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, sk) = ml_dsa87_keygen(&seed).unwrap();
    let mut replacement = |organization_id: &str, key: char| {
        let unsigned = OrganizationReplacementAuthorization {
            organization_id: organization_id.to_owned(),
            signer_key_fingerprint: hex_lower(&sha256_bytes(&pk)),
            ..unsigned_replacement()
        };
        let signed =
            sign_organization_replacement_authorization(&mut rng, &unsigned, &pk, &sk).unwrap();
        let signed = signed.to_json();
        let mut body = create_req_body(organization_id, ROOT_CTR_ID, Some(&signed));
        body["initialAdminGroup"] = json!({ "initialGroupPolicy": {
            "memberEnvelopes": [{ "memberKeyFingerprint": h(key) }],
        }});
        let request = replacement_request(organization_id, body, &pk);
        (
            request,
            create_resp_body(organization_id, ROOT_CTR_ID, Some(&signed)),
        )
    };
    let (first, linked) = replacement(LOST_ORG_ID, '6');
    let (second, _) = replacement(NEW_ORG_ID, '7');

    let mut http = ScriptedHttp::new(vec![
        json_resp(503, &json!({ "error": "answer lost" })),
        json_resp(200, &linked),
        json_resp(200, &linked),
    ]);
    let mut client = admin_client(&mut http, &clock);
    assert!(submit_organization_creation(&mut db, &mut client, &first).is_err());
    let outcome = submit_organization_creation(&mut db, &mut client, &second).unwrap();
    let CreateOrganizationOutcome::Created {
        response,
        adopted_replacement: true,
    } = outcome
    else {
        panic!("expected the linked organization, got {outcome:?}");
    };
    assert_eq!(response.organization_id, LOST_ORG_ID);
    let finalized =
        finalize_organization_replacement(&mut db, &mut client, OLD_ORG_ID, USER_ID, &pk, NOW_ISO)
            .unwrap();
    assert_eq!(finalized.organization_id, LOST_ORG_ID);
    let stored = get_org_provisioning_attempt(&mut db, OLD_ORG_ID).unwrap();
    assert!(stored.is_none());

    drop(client);
    let sent: Vec<Value> = http
        .seen
        .iter()
        .map(|request| serde_json::from_slice(&request.body).unwrap())
        .collect();
    let ids: Vec<_> = sent.iter().map(|body| &body["organizationId"]).collect();
    assert_eq!(ids, [LOST_ORG_ID, NEW_ORG_ID, NEW_ORG_ID]);
}

/// Authorization to replace the old organization, before it is signed.
fn unsigned_replacement() -> OrganizationReplacementAuthorization {
    OrganizationReplacementAuthorization {
        replaces_organization_id: OLD_ORG_ID.to_owned(),
        organization_id: NEW_ORG_ID.to_owned(),
        root_container_id: ROOT_CTR_ID.to_owned(),
        user_id: USER_ID.to_owned(),
        organization_state_hash: h('1'),
        admin_group_id: ADMIN_GRP_ID.to_owned(),
        admin_group_state_hash: h('2'),
        member_group_id: MEMBER_GRP_ID.to_owned(),
        member_group_state_hash: h('3'),
        root_manifest_hash: h('4'),
        root_metadata_document_id: META_DOC_ID.to_owned(),
        signer_device_id: "root".to_owned(),
        signer_key_fingerprint: String::new(),
        signature: String::new(),
    }
}

fn replacement_request(
    organization_id: &str,
    request_body: Value,
    signer_public_key: &[u8],
) -> CreateOrganizationSubmitRequest {
    CreateOrganizationSubmitRequest {
        user_id: USER_ID.to_owned(),
        organization_id: organization_id.to_owned(),
        root_container_id: ROOT_CTR_ID.to_owned(),
        replaces_organization_id: Some(OLD_ORG_ID.to_owned()),
        #[cfg(feature = "billing")]
        native_subscription_restore: false,
        creation_intent: None,
        request_body,
        replacement_signer_public_key: Some(signer_public_key.to_vec()),
        now_iso: NOW_ISO.to_owned(),
    }
}

fn assert_replacement_submit_and_finalize(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    client: &mut AdminHttpClient<'_, ScriptedHttp, FixedClock>,
    req: &CreateOrganizationSubmitRequest,
    pk: &[u8],
) {
    let outcome = submit_organization_creation(db, client, req).unwrap();
    assert!(matches!(
        outcome,
        CreateOrganizationOutcome::Created {
            adopted_replacement: false,
            ..
        }
    ));
    for (kind, id, expected_hash) in [
        ("organization", NEW_ORG_ID, h('1')),
        ("group", ADMIN_GRP_ID, h('2')),
        ("group", MEMBER_GRP_ID, h('3')),
    ] {
        let cp = get_principal_policy_checkpoint(db, kind, id)
            .unwrap()
            .expect("genesis checkpoint must exist");
        assert_eq!(
            cp.pin,
            PrincipalPolicyPin::Pinned {
                version: 1,
                state_hash: expected_hash,
                updated_at: NOW_ISO.to_owned(),
            }
        );
    }
    assert!(
        get_org_provisioning_attempt(db, OLD_ORG_ID)
            .unwrap()
            .is_some()
    );
    let finalized =
        finalize_organization_replacement(db, client, OLD_ORG_ID, USER_ID, pk, NOW_ISO).unwrap();
    assert_eq!(finalized.organization_id, NEW_ORG_ID);
    assert!(
        get_org_provisioning_attempt(db, OLD_ORG_ID)
            .unwrap()
            .is_none()
    );
}
