#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_policy_tests::{
    InitialOrgIds, TestIdentityKeys, founder_add_group_member, founder_initial_group_policy,
    founder_initial_org_policy, plain_group_update_ctx, snapshot_from_output,
};
use super::test_admin_client;
use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{
    PolicyHistoryRead, PolicyHistoryReadStep, PolicyHistorySource, PrincipalHistoryFetchRequest,
    VerifiedPolicyAuthority, VerifiedPrincipalHistorySummary,
    fetch_and_verify_principal_policy_history, load_verified_principal_history_entry,
    principal_history_scope_id,
};
use crate::admin::policy_history_org::{
    diff_organization_group_heads, diff_principal_projection_members,
    fetch_organization_policy_history_page,
};
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_types::{
    PrincipalGrantEntry, PrincipalHeadRef, SignedPrincipalPolicyOutput,
};
use crate::sync::SyncError;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::verified_read::run_verified_read;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const GROUP_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const MEMBER_GRP: &str = "33333333-3333-4333-8333-333333333333";
pub(crate) const ALICE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const BOB: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const SIGNED_AT: &str = "2026-04-01T12:00:00.000Z";
pub(crate) const NOW_EPOCH_MS: i64 = 1_765_000_000_000;
pub(crate) const NOW_CLOCK_MS: u64 = 1_765_000_000_000;

pub(crate) fn wire_state(out: &SignedPrincipalPolicyOutput) -> Value {
    let mut st = out.request_json["state"].clone();
    st.as_object_mut().unwrap().insert(
        "stateHash".to_owned(),
        Value::String(out.head.state_hash.clone()),
    );
    st
}

pub(crate) fn chain_entry(out: &SignedPrincipalPolicyOutput) -> Value {
    json!({
        "state": wire_state(out),
        "projection": out.request_json["projection"],
        "grants": out.request_json["grants"],
    })
}

pub(crate) fn history_page_json(
    head: &SignedPrincipalPolicyOutput,
    previous: &[Value],
    after_version: u64,
    next_after_version: Option<u64>,
) -> Value {
    json!({
        "currentState": wire_state(head),
        "currentProjection": head.request_json["projection"],
        "currentGrants": head.request_json["grants"],
        "previousStates": previous,
        "historyPage": {
            "afterVersion": after_version,
            "nextAfterVersion": next_after_version,
        },
    })
}

pub(crate) fn wire_principal_bundle(
    principal_type: &str,
    principal_id: &str,
    out: &SignedPrincipalPolicyOutput,
    previous: &[Value],
    after_version: u64,
    next_after_version: Option<u64>,
) -> Value {
    let mut page = history_page_json(out, previous, after_version, next_after_version);
    let obj = page.as_object_mut().unwrap();
    obj.insert(
        "currentPayload".to_owned(),
        json!({
            "principalType": principal_type,
            "principalId": principal_id,
            "stateHash": out.head.state_hash,
            "ciphertext": out.request_json["encryptedPayload"]["ciphertext"],
        }),
    );
    obj.insert(
        "currentMemberEnvelopes".to_owned(),
        json!({
            "principalType": principal_type,
            "principalId": principal_id,
            "epoch": out.head.key_epoch,
            "stateHash": out.head.state_hash,
            "envelopes": out.request_json["memberEnvelopes"],
        }),
    );
    page
}

#[derive(Clone, Copy)]
pub(crate) struct HistoryFetchTarget<'a> {
    pub(crate) principal_type: &'a str,
    pub(crate) principal_id: &'a str,
    pub(crate) pinned_state_hash: Option<&'a str>,
    pub(crate) signers: &'a [PrincipalPolicySignerKey],
    pub(crate) external_authority: Option<&'a VerifiedPolicyAuthority>,
    pub(crate) expected_references: &'a [PrincipalHeadRef],
    pub(crate) now_epoch_ms: i64,
    pub(crate) stage_id: Option<&'a str>,
}

impl<'a> HistoryFetchTarget<'a> {
    pub(crate) fn group(
        signers: &'a [PrincipalPolicySignerKey],
        pinned_state_hash: Option<&'a str>,
        now_epoch_ms: i64,
    ) -> Self {
        Self {
            principal_type: "group",
            principal_id: GROUP_ID,
            pinned_state_hash,
            signers,
            external_authority: None,
            expected_references: &[],
            now_epoch_ms,
            stage_id: None,
        }
    }

    pub(crate) fn org(
        signers: &'a [PrincipalPolicySignerKey],
        pinned_state_hash: Option<&'a str>,
        now_epoch_ms: i64,
    ) -> Self {
        Self {
            principal_type: "organization",
            principal_id: ORG_ID,
            ..Self::group(signers, pinned_state_hash, now_epoch_ms)
        }
    }

    pub(crate) fn with_principal(mut self, principal_type: &'a str, principal_id: &'a str) -> Self {
        self.principal_type = principal_type;
        self.principal_id = principal_id;
        self
    }

    pub(crate) fn with_stage_id(mut self, stage_id: &'a str) -> Self {
        self.stage_id = Some(stage_id);
        self
    }

    pub(crate) fn with_expected_references(mut self, refs: &'a [PrincipalHeadRef]) -> Self {
        self.expected_references = refs;
        self
    }

    pub(crate) fn with_external_authority(mut self, auth: &'a VerifiedPolicyAuthority) -> Self {
        self.external_authority = Some(auth);
        self
    }
}

pub(crate) fn fetch_principal_history(
    db: &mut impl StoragePort,
    client: &mut AdminHttpClient<'_, ScriptedHttp, FixedClock>,
    target: &HistoryFetchTarget<'_>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    let HistoryFetchTarget {
        principal_type,
        principal_id,
        pinned_state_hash,
        signers,
        external_authority,
        expected_references,
        now_epoch_ms,
        stage_id,
    } = *target;
    fetch_and_verify_principal_policy_history(
        db,
        client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type,
            principal_id,
            pinned_state_hash,
            signers,
            external_authority,
            expected_references,
            now_iso: SIGNED_AT,
            now_epoch_ms,
            stage_id,
        },
    )
}

pub(crate) fn fetch_principal_history_scripted(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    responses: Vec<HttpResponse>,
    target: &HistoryFetchTarget<'_>,
) -> (
    Result<VerifiedPrincipalHistorySummary, SyncError>,
    Vec<String>,
) {
    let mut http = ScriptedHttp::new(responses);
    let mut client = test_admin_client(&mut http, clock, ALICE, "tok-hist");
    let res = fetch_principal_history(db, &mut client, target);
    drop(client);
    let urls = http.seen.into_iter().map(|r| r.url).collect();
    (res, urls)
}

pub(crate) struct AdminHistoryFixture {
    pub(crate) db: NativeSqliteConnection,
    pub(crate) clock: FixedClock,
    pub(crate) rng: TestRng,
    pub(crate) alice: TestIdentityKeys,
    pub(crate) bob: TestIdentityKeys,
    pub(crate) g1: SignedPrincipalPolicyOutput,
    pub(crate) g2: SignedPrincipalPolicyOutput,
    pub(crate) g3: SignedPrincipalPolicyOutput,
    pub(crate) signers: [PrincipalPolicySignerKey; 1],
    // Keep last so `db` drops and closes SQLite before `TempTestDir` cleans up.
    dir: TempTestDir,
}

impl AdminHistoryFixture {
    pub(crate) fn new(dir_prefix: &str, db_name: &str, db_seed: u8, rng_seed: u8) -> Self {
        let dir = TempTestDir::new(dir_prefix);
        let db = open_chacha_db(&dir, db_name, db_seed);
        let clock = FixedClock(NOW_CLOCK_MS);
        let mut rng = TestRng(rng_seed);
        let alice = TestIdentityKeys::generate(&mut rng, ALICE);
        let bob = TestIdentityKeys::generate(&mut rng, BOB);
        let (g1, g2, g3) = build_three_version_group_chain(&mut rng, &alice, &bob);
        let signers = [alice.signer_key()];
        Self {
            db,
            clock,
            rng,
            alice,
            bob,
            g1,
            g2,
            g3,
            signers,
            dir,
        }
    }

    pub(crate) fn open_db(&self, db_name: &str, db_seed: u8) -> NativeSqliteConnection {
        open_chacha_db(&self.dir, db_name, db_seed)
    }
}

pub(crate) fn build_three_version_group_chain(
    rng: &mut TestRng,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
) -> (
    SignedPrincipalPolicyOutput,
    SignedPrincipalPolicyOutput,
    SignedPrincipalPolicyOutput,
) {
    let g1 = founder_initial_group_policy(rng, alice, GROUP_ID, "ct-grp", SIGNED_AT);
    let s1 = snapshot_from_output(&g1, vec![alice.projection("admin")], vec![]);
    let g2 = founder_add_group_member(rng, alice, &s1, bob, "member", SIGNED_AT);
    let s2 = snapshot_from_output(
        &g2,
        vec![alice.projection("admin"), bob.projection("member")],
        vec![],
    );
    let g3 = build_set_group_container_grant_policy(
        rng,
        &alice.signer(),
        &plain_group_update_ctx(&s2, SIGNED_AT),
        "ctr-shared",
        "read",
    )
    .unwrap();
    let _ = PrincipalGrantEntry {
        container_id: "ctr-shared".to_owned(),
        access_level: "read".to_owned(),
    };
    (g1, g2, g3)
}

#[test]
fn paged_principal_history_verifies_merkle_proofs_and_rejects_tampering() {
    let mut fx = AdminHistoryFixture::new("admin-hist", "hist.db", 41, 51);
    let page1 = history_page_json(
        &fx.g3,
        &[chain_entry(&fx.g1), chain_entry(&fx.g2)],
        0,
        Some(2),
    );
    let page2 = history_page_json(&fx.g3, &[], 2, None);

    let target = HistoryFetchTarget::group(&fx.signers, Some(&fx.g3.head.state_hash), NOW_EPOCH_MS)
        .with_expected_references(std::slice::from_ref(&fx.g2.head))
        .with_stage_id("stage-1");
    let (summary, _) = fetch_principal_history_scripted(
        &mut fx.db,
        &fx.clock,
        vec![json_resp(200, &page1), json_resp(200, &page2)],
        &target,
    );
    let summary = summary.unwrap();
    assert_eq!(summary.pages_fetched, 2);
    assert_eq!(summary.tree_size, 3);
    assert_eq!(summary.head, fx.g3.head);

    // Checkpoint advanced to v3.
    let cp = get_principal_policy_checkpoint(&mut fx.db, "group", GROUP_ID)
        .unwrap()
        .unwrap();
    assert!(matches!(
        cp.pin,
        PrincipalPolicyPin::Pinned { version: 3, .. }
    ));

    // Merkle inclusion proof succeeds for EVERY version (v1, v2, v3).
    for head in [&fx.g1.head, &fx.g2.head, &fx.g3.head] {
        let verified = load_verified_principal_history_entry(&mut fx.db, head, None, None).unwrap();
        assert_eq!(verified["state"]["version"].as_u64(), Some(head.version));
    }
    assert_merkle_tamper_and_rollback_refusals(
        &mut fx.db,
        &fx.clock,
        &fx.signers,
        &fx.g1,
        &fx.g2,
        &summary.index_root_hash,
    );
}

fn assert_merkle_tamper_and_rollback_refusals(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    signers: &[PrincipalPolicySignerKey],
    g1: &SignedPrincipalPolicyOutput,
    g2: &SignedPrincipalPolicyOutput,
    index_root_hash: &str,
) {
    let scope_id = principal_history_scope_id("group", GROUP_ID);
    let mut bad_entry = chain_entry(g2);
    bad_entry["projection"] = json!([]);
    db.exec(&SqlQuery {
        sql: "UPDATE principal_history_entries SET entry_json = ?1 WHERE scope_id = ?2 AND entry_json LIKE '%\"version\":2%'".to_owned(),
        bindings: vec![
            SqlValue::Text(serde_json::to_string(&bad_entry).unwrap()),
            SqlValue::Text(scope_id.clone()),
        ],
    })
    .unwrap();
    assert!(load_verified_principal_history_entry(db, &g2.head, None, None).is_err());

    db.exec(&SqlQuery {
        sql: "UPDATE principal_history_nodes SET left_hash = ?1 WHERE scope_id = ?2 AND hash = ?3"
            .to_owned(),
        bindings: vec![
            SqlValue::Text("0".repeat(64)),
            SqlValue::Text(scope_id),
            SqlValue::Text(index_root_hash.to_owned()),
        ],
    })
    .unwrap();
    assert!(matches!(
        load_verified_principal_history_entry(db, &g1.head, None, None),
        Err(SyncError::Keying(_))
    ));

    let rollback_page = history_page_json(g2, &[chain_entry(g1)], 0, None);
    let target = HistoryFetchTarget::group(signers, Some(&g2.head.state_hash), NOW_EPOCH_MS);
    assert!(
        fetch_principal_history_scripted(db, clock, vec![json_resp(200, &rollback_page)], &target)
            .0
            .is_err()
    );
}

#[test]
fn projection_history_needs_its_state_and_org_policy_history_diffs() {
    let mut fx = AdminHistoryFixture::new("admin-proj-hist", "proj.db", 42, 61);

    // A page without its state is refused, although its entries are fine.
    let mut read_page = |state: Value| {
        let mut page =
            history_page_json(&fx.g3, &[chain_entry(&fx.g1), chain_entry(&fx.g2)], 0, None);
        page["currentState"] = state;
        let mut http = ScriptedHttp::new(vec![json_resp(200, &page)]);
        let mut client = test_admin_client(&mut http, &fx.clock, ALICE, "tok-hist");
        let mut step = PolicyHistoryReadStep::new(PolicyHistoryRead {
            organization_id: ORG_ID.to_owned(),
            principal_type: "group".to_owned(),
            principal_id: GROUP_ID.to_owned(),
            source: PolicyHistorySource::Projection {
                grant: "opaque-grant-token".to_owned(),
            },
            signers: fx.signers.to_vec(),
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: NOW_EPOCH_MS,
        });
        let read = run_verified_read(
            &mut step,
            &mut fx.db,
            client.as_sync_client_mut(),
            SIGNED_AT,
        );
        drop(client);
        assert!(http.seen[0].url.contains("grant=opaque-grant-token"));
        read
    };
    let refused = read_page(Value::Null).unwrap_err();
    assert!(refused.to_string().contains("missing currentState"));
    assert_eq!(read_page(wire_state(&fx.g3)).unwrap().tree_size, 3);
    assert_org_policy_history_and_diffs(&mut fx.rng, &fx.clock, &fx.alice, &fx.bob, &fx.g1, &fx.g3);
}

fn assert_org_policy_history_and_diffs(
    rng: &mut TestRng,
    clock: &FixedClock,
    alice: &TestIdentityKeys,
    bob: &TestIdentityKeys,
    g1: &SignedPrincipalPolicyOutput,
    g3: &SignedPrincipalPolicyOutput,
) {
    let mem1 = founder_initial_group_policy(rng, alice, MEMBER_GRP, "ct-mem", SIGNED_AT);
    let org1 = founder_initial_org_policy(
        rng,
        alice,
        InitialOrgIds {
            organization: ORG_ID,
            admin_group: GROUP_ID,
            member_group: MEMBER_GRP,
        },
        &[g1.head.clone(), mem1.head],
        SIGNED_AT,
    );
    let org_hist_resp = json!({
        "organizationId": ORG_ID,
        "stateHash": org1.head.state_hash,
        "beforeVersion": 2,
        "nextBeforeVersion": Value::Null,
        "evidence": {
            "organization": { "head": org1.head.to_json(), "grant": "grant-org" },
            "organizationPayloads": [{
                "reference": org1.head.to_json(),
                "payload": {
                    "ciphertext": org1.request_json["encryptedPayload"]["ciphertext"],
                },
            }],
            "groups": [{ "head": g1.head.to_json(), "grant": "grant-grp" }],
        },
    });
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &org_hist_resp)]);
    let mut client2 = test_admin_client(&mut http2, clock, ALICE, "tok-hist");
    let page = fetch_organization_policy_history_page(
        &mut db,
        &mut client2,
        ORG_ID,
        &org1.head.state_hash,
        Some(2),
    )
    .unwrap();
    assert_eq!(page.organization_payloads.len(), 1);
    assert_eq!(
        page.organization_payloads[0].descriptor.group_heads.len(),
        2
    );

    let mdiff = diff_principal_projection_members(
        &[alice.projection("admin")],
        &[alice.projection("member"), bob.projection("member")],
    );
    assert_eq!(mdiff.added.len(), 1);
    assert_eq!(
        mdiff.role_changed,
        vec![(ALICE.to_owned(), "admin".to_owned(), "member".to_owned())]
    );

    let gdiff = diff_organization_group_heads(
        std::slice::from_ref(&g1.head),
        std::slice::from_ref(&g3.head),
    );
    assert_eq!(gdiff.updated.len(), 1);
    let _ = PrincipalHeadRef::to_json;
}
