#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, PortError, RngPort};
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::error::HttpStatusError;
use crate::sync::mutations::carried_rekey_stages::{
    CarriedRekeyStageConflict, CarriedRekeyStageTarget, build_create_carried_rekey_stage_body,
    chunk_staged_carried_rekeys_with_limits, parse_carried_rekey_stage_conflict,
    parse_carried_rekey_stage_status, should_stage_carried_rekeys_with_limits,
};
use crate::sync::mutations::{
    CODE_CARRIED_REKEY_STAGE_EXPIRED, CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
    CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED, CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
    CODE_CARRIED_REKEY_STAGE_STALE, CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
    CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED, ChildContainerCreateInput,
    MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
    build_child_container_create_plan, match_acknowledged_mutations_by_container_id,
    rekey_container,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

fn conflict_err(code: &str, body: Value) -> SyncError {
    SyncError::HttpStatus(Box::new(HttpStatusError {
        status: 409,
        code: Some(code.to_owned()),
        message: "conflict".to_owned(),
        retry_after_ms: None,
        body: Some(body),
    }))
}

#[test]
fn stage_threshold_and_bounded_chunking() {
    let small: Vec<Value> = (0..4).map(|i| json!({ "idx": i })).collect();
    assert!(!should_stage_carried_rekeys_with_limits(&small, 4, 1024));
    assert!(should_stage_carried_rekeys_with_limits(&small, 3, 1024));
    assert!(should_stage_carried_rekeys_with_limits(&small, 4, 16));

    // Count-bounded chunking: 130 entries split into [64, 64, 2].
    let entries_130: Vec<(String, Value)> = (0..130)
        .map(|i| (format!("ctr-{i}"), json!({ "n": i })))
        .collect();
    let chunks = chunk_staged_carried_rekeys_with_limits(
        &entries_130,
        MAX_STAGED_CARRIED_REKEYS_CHUNK,
        16 * 1024 * 1024,
    );
    let sizes: Vec<usize> = chunks
        .iter()
        .map(|c| c["entries"].as_array().unwrap().len())
        .collect();
    assert_eq!(sizes, vec![64, 64, 2]);

    // Byte-bounded chunking flushes early when entries exceed byte cap and
    // still makes forward progress for a single entry larger than max_bytes.
    let big_payload = "x".repeat(200);
    let entries_big: Vec<(String, Value)> = (0..5)
        .map(|i| (format!("ctr-big-{i}"), json!({ "pad": big_payload })))
        .collect();
    let byte_chunks = chunk_staged_carried_rekeys_with_limits(&entries_big, 64, 520);
    assert!(byte_chunks.len() >= 3);
    assert_eq!(
        byte_chunks
            .iter()
            .map(|c| c["entries"].as_array().unwrap().len())
            .sum::<usize>(),
        5
    );
    let single_oversized =
        chunk_staged_carried_rekeys_with_limits(&[entries_big[0].clone()], 64, 64);
    assert_eq!(single_oversized.len(), 1);
    assert_eq!(single_oversized[0]["entries"].as_array().unwrap().len(), 1);
}

#[test]
fn stage_status_conflict_parsers_and_interleaved_ack_matching() {
    let create_rot = build_create_carried_rekey_stage_body(
        "org-1",
        CarriedRekeyStageTarget::ContainerRotation {
            target_container_id: "ctr-root",
        },
        &["ctr-a".to_owned()],
    );
    assert_eq!(create_rot["targetKind"], "container_rotation");
    assert_eq!(create_rot["targetContainerId"], "ctr-root");

    let create_pol = build_create_carried_rekey_stage_body(
        "org-1",
        CarriedRekeyStageTarget::PrincipalPolicy {
            target_principal_id: "grp-1",
        },
        &["ctr-a".to_owned()],
    );
    assert_eq!(create_pol["targetKind"], "principal_policy");
    assert_eq!(create_pol["targetPrincipalId"], "grp-1");

    let status = parse_carried_rekey_stage_status(&json!({
        "stageId": "stage-1",
        "expectedContainerIds": ["ctr-a", "ctr-b"],
        "stagedContainerIds": ["ctr-a"],
        "missingContainerIds": ["ctr-b"],
        "staleContainerIds": [],
        "expiresAt": "2026-12-28T20:00:00.000Z"
    }))
    .unwrap();
    assert_eq!(status.stage_id, "stage-1");
    assert_eq!(status.missing_container_ids, vec!["ctr-b"]);
}

#[test]
fn stage_conflict_parsers_handle_all_codes_and_cap() {
    for (code, expected) in [
        (
            CODE_CARRIED_REKEY_STAGE_EXPIRED,
            CarriedRekeyStageConflict::Expired,
        ),
        (
            CODE_CARRIED_REKEY_STAGE_LIMIT_REACHED,
            CarriedRekeyStageConflict::LimitReached,
        ),
        (
            CODE_CARRIED_REKEY_STAGE_NOT_FOUND,
            CarriedRekeyStageConflict::NotFound,
        ),
        (
            CODE_CARRIED_REKEY_STAGE_TARGET_MISMATCH,
            CarriedRekeyStageConflict::TargetMismatch,
        ),
    ] {
        assert_eq!(
            parse_carried_rekey_stage_conflict(&conflict_err(
                code,
                json!({ "code": code, "error": "err" })
            ))
            .unwrap(),
            Some(expected)
        );
    }
    assert_eq!(
        parse_carried_rekey_stage_conflict(&conflict_err(
            CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
            json!({
                "code": CODE_CARRIED_REKEY_STAGE_INCOMPLETE,
                "error": "incomplete",
                "missingContainerIds": ["ctr-b"]
            })
        ))
        .unwrap(),
        Some(CarriedRekeyStageConflict::Incomplete {
            missing_container_ids: vec!["ctr-b".to_owned()]
        })
    );
    assert_eq!(
        parse_carried_rekey_stage_conflict(&conflict_err(
            CODE_CARRIED_REKEY_STAGE_STALE,
            json!({
                "code": CODE_CARRIED_REKEY_STAGE_STALE,
                "error": "stale",
                "staleContainerIds": ["ctr-a", "ctr-b"]
            })
        ))
        .unwrap(),
        Some(CarriedRekeyStageConflict::Stale {
            stale_container_ids: vec!["ctr-a".to_owned(), "ctr-b".to_owned()]
        })
    );

    let over_cap: Vec<String> = (0..=MAX_STAGED_CARRIED_REKEYS)
        .map(|i| format!("ctr-{i}"))
        .collect();
    let over_err = parse_carried_rekey_stage_conflict(&conflict_err(
        CODE_CARRIED_REKEY_STAGE_STALE,
        json!({
            "code": CODE_CARRIED_REKEY_STAGE_STALE,
            "error": "stale",
            "staleContainerIds": over_cap
        }),
    ))
    .unwrap_err();
    assert!(matches!(over_err, SyncError::ContainerCarriedRekeyLimit));
}

#[test]
fn interleaved_ack_matching_verifies_and_rejects_duplicates() {
    // Interleaved ack correlation: planned [top, grandchild, intermediate] vs
    // server topological order [top, intermediate, grandchild].
    let mut rng = TestRng(71);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let top = make_root_plan(&mut rng, "org-1", "ctr-top", &alice);
    let mid = make_root_plan(&mut rng, "org-1", "ctr-mid", &alice);
    let grandchild = make_root_plan(&mut rng, "org-1", "ctr-grandchild", &alice);
    let heads = vec![top.head.clone(), grandchild.head.clone(), mid.head.clone()];
    let top_ack = ack_from_mutation_request(&top.request, None, None, None, None);
    let mid_ack = ack_from_mutation_request(&mid.request, None, None, None, None);
    let gc_ack = ack_from_mutation_request(&grandchild.request, None, None, None, None);

    let matched = match_acknowledged_mutations_by_container_id(
        &heads,
        &[top_ack.clone(), mid_ack, gc_ack.clone()],
        "interleaved test",
    )
    .unwrap();
    assert_eq!(matched[0].container_id, "ctr-top");
    assert_eq!(matched[1].container_id, "ctr-grandchild");
    assert_eq!(matched[2].container_id, "ctr-mid");

    let dup_err = match_acknowledged_mutations_by_container_id(
        &heads,
        &[top_ack.clone(), top_ack, gc_ack],
        "dup test",
    )
    .unwrap_err();
    assert!(dup_err.to_string().contains("duplicate ack containerId"));
}

pub(crate) struct SplitMixRng(pub(crate) u64);

impl RngPort for SplitMixRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for chunk in dest.chunks_mut(8) {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            let bytes = (z ^ (z >> 31)).to_le_bytes();
            for (slot, byte) in chunk.iter_mut().zip(bytes) {
                *slot = byte;
            }
        }
        Ok(())
    }
}

struct ChildTreeFixture {
    ids: Vec<String>,
    projections: BTreeMap<String, Value>,
    states: BTreeMap<String, Value>,
}

fn build_children_under_root(
    rng: &mut SplitMixRng,
    root_proj: &Value,
    alice: &UserActor,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    count: usize,
) -> ChildTreeFixture {
    let crypto = PureRustBulkCrypto;
    let empty_keks = StringMap::new();
    let mut ids = Vec::with_capacity(count);
    let mut projections = BTreeMap::new();
    let mut states = BTreeMap::new();
    for i in 0..count {
        let cid = format!("ctr-c-{i:03}");
        let mid_doc = format!("meta-c-{i:03}");
        let child = build_child_container_create_plan(
            &crypto,
            rng,
            &ChildContainerCreateInput {
                container_id: Some(&cid),
                metadata_document_id: Some(&mid_doc),
                system_slot: None,
                parent_projection: root_proj,
                initial_group_grants: &[],
                author: &alice.author,
                caller_keys: ctx.caller_keys,
                group_policies: ctx.group_policies,
                known_keks: &empty_keks,
                signed_at: ctx.now_iso,
                checkpoints: &RecipientCheckpoints::none(),
            },
        )
        .unwrap();
        let _ = projections.insert(cid.clone(), child.writer_projection);
        let _ = states.insert(cid.clone(), child.head.state);
        ids.push(cid);
    }
    ChildTreeFixture {
        ids,
        projections,
        states,
    }
}

fn stage_257_status(expected: &[String], staged: &[String], missing: &[String]) -> Value {
    json!({
        "stageId": "stage-257",
        "expectedContainerIds": expected,
        "stagedContainerIds": staged,
        "missingContainerIds": missing,
        "staleContainerIds": [],
        "expiresAt": "2026-12-28T20:15:00.000Z"
    })
}

fn make_257_stage_http(
    fixture: ChildTreeFixture,
    root_s: Value,
    query_batch_sizes: Arc<Mutex<Vec<usize>>>,
    chunk_sizes: Arc<Mutex<Vec<usize>>>,
) -> impl HttpPort {
    let count = fixture.ids.len();
    let staged_reqs: Arc<Mutex<BTreeMap<String, Value>>> = Arc::new(Mutex::new(BTreeMap::new()));
    let first_rekey = Arc::new(Mutex::new(true));
    DynamicMockHttp::new(move |req| {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/writer-projections/query") {
            let ids: Vec<String> = body["containerIds"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            query_batch_sizes.lock().unwrap().push(ids.len());
            let projs: Vec<&Value> = ids.iter().map(|id| &fixture.projections[id]).collect();
            return encode_container_query_response(&projs);
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/containers/carried-rekey-stages") {
            assert_eq!(
                body["expectedContainerIds"].as_array().unwrap().len(),
                count
            );
            return json_resp(201, &stage_257_status(&fixture.ids, &[], &fixture.ids));
        }
        if req.method == HttpMethod::Put
            && req
                .url
                .ends_with("/containers/carried-rekey-stages/stage-257/chunks")
        {
            let entries = body["entries"].as_array().unwrap();
            chunk_sizes.lock().unwrap().push(entries.len());
            let mut store = staged_reqs.lock().unwrap();
            for entry in entries {
                let cid = entry["containerId"].as_str().unwrap().to_owned();
                let _ = store.insert(cid, entry["request"].clone());
            }
            let staged_ids: Vec<String> = store.keys().cloned().collect();
            let missing: Vec<String> = fixture
                .ids
                .iter()
                .filter(|id| !store.contains_key(*id))
                .cloned()
                .collect();
            return json_resp(200, &stage_257_status(&fixture.ids, &staged_ids, &missing));
        }
        assert!(req.url.ends_with("/containers/ctr-root/rekey"));
        let mut is_first = first_rekey.lock().unwrap();
        if *is_first {
            *is_first = false;
            return status_resp(
                409,
                &json!({
                    "code": CODE_CONTAINER_DESCENDANT_REKEYS_REQUIRED,
                    "error": "257 descendants required",
                    "requiredContainerIds": fixture.ids
                }),
            );
        }
        assert_eq!(body["carriedRekeyStageId"], "stage-257");
        assert!(body.get("containerRekeys").is_none());
        let store = staged_reqs.lock().unwrap();
        let mut ack = ack_from_mutation_request(&body, Some(&root_s), None, None, None);
        let carried_acks: Vec<Value> = fixture
            .ids
            .iter()
            .map(|cid| {
                ack_from_mutation_request(
                    &store[cid],
                    Some(&fixture.states[cid]),
                    None,
                    Some("ctr-root"),
                    None,
                )
            })
            .collect();
        ack["containerRekeys"] = Value::Array(carried_acks);
        json_resp(200, &ack)
    })
}

#[test]
fn rekey_container_auto_stages_257_carried_descendants_across_5_chunks() {
    let dir = TempTestDir::new("ctr-stage-257");
    let mut db = open_chacha_db(&dir, "client.db", 5);
    let crypto = PureRustBulkCrypto;
    let mut actor_rng = TestRng(89);
    let mut rng = SplitMixRng(0x5e71_0257_c0de_cafe);
    let alice = UserActor::new(&mut actor_rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut actor_rng, "org-1", "ctr-root", &alice);
    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("alice".to_owned(), alice.target.clone());
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let mut known_keks = StringMap::new();
    let mut held = HeldProjectionCitations::default();
    let clock = FixedClock(9_000);
    let count = MAX_ROTATION_CONTAINER_REKEYS + 1;
    let fixture = build_children_under_root(&mut rng, &root.writer_projection, &alice, &ctx, count);
    let query_batch_sizes = Arc::new(Mutex::new(Vec::new()));
    let chunk_sizes = Arc::new(Mutex::new(Vec::new()));
    let mut http = make_257_stage_http(
        fixture,
        root.head.state.clone(),
        Arc::clone(&query_batch_sizes),
        Arc::clone(&chunk_sizes),
    );
    let mut client = authed_mock_client(&mut http, &clock);

    let rotated = rekey_container(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        &root.writer_projection,
        None,
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(rotated.ack.carried_rekeys.len(), count);
    assert_eq!(
        *query_batch_sizes.lock().unwrap(),
        vec![32, 32, 32, 32, 32, 32, 32, 32, 1]
    );
    assert_eq!(*chunk_sizes.lock().unwrap(), vec![64, 64, 64, 64, 1]);
}
