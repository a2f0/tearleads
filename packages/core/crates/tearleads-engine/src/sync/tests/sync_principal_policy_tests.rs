#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign};

use super::sync_container_test_helpers::UserActor;
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::admin::policy_types::{PrincipalHeadRef, SignedPrincipalPolicyOutput};
use crate::sync::SyncError;
use crate::sync::principal_sync::{
    MemberEnvelopesResponseWire, PrincipalPolicySignerKey, PrincipalPolicySyncOutcome,
    PrincipalPolicySyncRequest, sync_principal_policy, verify_principal_member_envelopes_response,
};
use crate::sync::trust::signed_policy_fixture::{PolicyDraft, member_envelopes, served_policy};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const ORG: &str = "org-policy-1";
const NOW: &str = "2026-06-02T00:00:00.000Z";

/// Two policies of an organization, and the key of the admin who signed them.
struct PolicySyncFixture {
    first: SignedPrincipalPolicyOutput,
    second: SignedPrincipalPolicyOutput,
    signers: [PrincipalPolicySignerKey; 1],
}

impl PolicySyncFixture {
    fn new() -> Self {
        let admin = UserActor::new(&mut TestRng(0x31), ORG, "user-admin-1", "dev-1");
        let first = PolicyDraft::first("organization", ORG);
        let first = first.sign(0x33, &admin.author, &admin.target);
        let second = PolicyDraft::after(&first.head).sign(0x34, &admin.author, &admin.target);
        Self {
            first,
            second,
            signers: [PrincipalPolicySignerKey {
                user_id: admin.author.signer_user_id.clone(),
                signing_key_fingerprint: admin.author.signer_key_fingerprint(),
                signing_public_key: admin.author.signer_public_key,
            }],
        }
    }

    fn served(&self) -> Value {
        served_policy(&self.second, &[&self.first])
    }

    /// The answer that the second policy is still the current one.
    fn unchanged(&self) -> Value {
        let head = json!({ "version": 2, "stateHash": self.second.head.state_hash });
        json!({ "unchanged": true, "head": head })
    }

    fn request<'a>(
        &'a self,
        expected_reference: Option<&'a PrincipalHeadRef>,
    ) -> PrincipalPolicySyncRequest<'a> {
        PrincipalPolicySyncRequest {
            organization_id: ORG,
            principal_type: "organization",
            principal_id: ORG,
            signers: &self.signers,
            expected_reference,
            now_iso: NOW,
        }
    }
}

#[test]
fn principal_policy_sync_verifies_signatures_handles_unchanged_and_refuses_tampering_or_rollback() {
    let fx = PolicySyncFixture::new();
    let dir = TempTestDir::new("sync-principal-policy");
    let mut conn = open_chacha_db(&dir, "pp.db", 0x19);
    let (_, other_key) = ml_dsa87_keygen(&[0x32_u8; 32]).unwrap();
    let bad_sig = ml_dsa87_sign(b"forged", &other_key, &[], &[], true).unwrap();
    let mut forged = fx.served();
    forged["currentState"]["signature"] = json!(encode_canonical_base64(&bad_sig));
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fx.served()),
        json_resp(200, &fx.unchanged()),
        json_resp(200, &forged),
        json_resp(200, &served_policy(&fx.first, &[])),
    ]);
    let clock = FixedClock(100_000);
    let mut client = authed_client(&mut http, &clock);
    let request = fx.request(None);

    let updated = sync_principal_policy(&mut conn, &mut client, &request).unwrap();
    let PrincipalPolicySyncOutcome::Updated {
        head, checkpoint, ..
    } = updated
    else {
        panic!("expected Updated outcome");
    };
    assert_eq!(head.version, 2);
    assert_eq!(head.state_hash, fx.second.head.state_hash);
    assert_eq!(
        checkpoint.pin,
        PrincipalPolicyPin::Pinned {
            version: 2,
            state_hash: fx.second.head.state_hash.clone(),
            updated_at: NOW.to_owned(),
        }
    );

    let out2 = sync_principal_policy(&mut conn, &mut client, &request).unwrap();
    assert!(matches!(out2, PrincipalPolicySyncOutcome::Unchanged { .. }));

    for code in [
        KeyingVerificationCode::SignatureMismatch,
        KeyingVerificationCode::Rollback,
    ] {
        let refused = sync_principal_policy(&mut conn, &mut client, &request).unwrap_err();
        assert!(
            matches!(&refused, SyncError::Keying(r) if r.kind == KeyingRefusalKind::Verification(code)),
            "{refused:?}"
        );
    }

    let other_owner = PrincipalPolicySyncRequest {
        organization_id: "other-org",
        ..request
    };
    let own_err = sync_principal_policy(&mut conn, &mut client, &other_owner).unwrap_err();
    assert!(matches!(
        own_err,
        SyncError::Repo(RepoError::OwnershipMismatch(_))
    ));
    assert!(client.http().seen[1].url.contains("ifVersion=2"));
}

#[test]
fn principal_policy_expected_reference_enforces_head_and_refuses_unconditional_unchanged() {
    let fx = PolicySyncFixture::new();
    let dir = TempTestDir::new("sync-principal-expected-ref");
    let mut conn = open_chacha_db(&dir, "pp-ref.db", 0x1a);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fx.served()),
        json_resp(200, &fx.unchanged()),
        json_resp(200, &fx.served()),
        json_resp(200, &fx.served()),
    ]);
    let clock = FixedClock(100_000);
    let mut client = authed_client(&mut http, &clock);
    let _ = sync_principal_policy(&mut conn, &mut client, &fx.request(None)).unwrap();

    // Unconditional fetch with expected_reference MUST refuse { unchanged: true }.
    let expected_v2 = fx.request(Some(&fx.second.head));
    let shortcut_err = sync_principal_policy(&mut conn, &mut client, &expected_v2).unwrap_err();
    assert!(matches!(shortcut_err, SyncError::Protocol(_)));
    assert!(!client.http().seen[1].url.contains("ifVersion="));

    // Full bundle matching expected_reference succeeds.
    let ok = sync_principal_policy(&mut conn, &mut client, &expected_v2).unwrap();
    assert!(matches!(ok, PrincipalPolicySyncOutcome::Updated { .. }));

    // Bundle disagreeing with expected_reference refuses with HashMismatch.
    let mismatched_ref = PrincipalHeadRef {
        state_hash: "f".repeat(64),
        ..fx.second.head.clone()
    };
    let request = fx.request(Some(&mismatched_ref));
    let mismatch_err = sync_principal_policy(&mut conn, &mut client, &request).unwrap_err();
    assert!(matches!(
        mismatch_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));

    // Path traversal / invalid hex validation refuses before hitting network.
    let bad_path = PrincipalPolicySyncRequest {
        principal_id: "../evil",
        ..fx.request(None)
    };
    let bad_path = sync_principal_policy(&mut conn, &mut client, &bad_path).unwrap_err();
    assert!(matches!(bad_path, SyncError::Protocol(_)));
}

#[test]
fn member_envelopes_are_held_to_the_signed_root() {
    let fx = PolicySyncFixture::new();
    let root = &fx.second.request_json["state"]["memberEnvelopesRoot"];
    let verify = |served: &Value| {
        verify_principal_member_envelopes_response(
            MemberEnvelopesResponseWire::from_wire(served),
            "organization",
            ORG,
            2,
            &fx.second.head.state_hash,
            root.as_str().unwrap(),
        )
    };
    let honest = &member_envelopes(&fx.second);
    assert_eq!(honest["envelopes"].as_array().unwrap().len(), 1);
    verify(honest).unwrap();

    let mut wrong_epoch = honest.clone();
    wrong_epoch["epoch"] = json!(99);
    assert!(matches!(verify(&wrong_epoch), Err(SyncError::Protocol(_))));

    let mut nobody = honest.clone();
    nobody["envelopes"] = json!([]);
    assert!(matches!(verify(&nobody), Err(SyncError::Crypto(_))));
}
