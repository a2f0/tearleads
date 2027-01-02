use serde_json::json;

use super::{
    OrgHistoryPageWire, PolicyPageWire, StoredHistoryEntryRef, WireHistoryEntriesRef,
    extract_state_hash, parse_head_from_state,
};

fn valid_state_hash() -> String {
    "a".repeat(64)
}

fn sample_state(version: u64, state_hash: &str) -> serde_json::Value {
    json!({
        "principalType": "organization",
        "principalId": "org-1",
        "version": version,
        "keyEpoch": 1,
        "stateHash": state_hash,
        "keyFingerprint": "b".repeat(64),
    })
}

#[test]
fn policy_page_wire_parses_final_page_and_cursor_mismatch() {
    let hash = valid_state_hash();
    let final_body = json!({
        "currentState": sample_state(2, &hash),
        "currentProjection": [{ "userId": "u1" }],
        "currentGrants": [],
        "previousStates": [{ "state": sample_state(1, &"c".repeat(64)), "projection": [], "grants": [] }],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    });
    let wire = PolicyPageWire::from_wire(&final_body);
    let slice = wire.parse_page(0).expect("valid final page");
    assert_eq!(slice.entries.len(), 2);
    assert_eq!(slice.next_after_version, None);
    assert_eq!(slice.state_hash().expect("state hash"), hash);

    let err = wire.parse_page(1).err().expect("afterVersion mismatch");
    assert!(err.to_string().contains("afterVersion 0 != requested 1"));

    let no_cursor_body = json!({
        "currentState": sample_state(1, &hash),
        "currentProjection": [],
        "currentGrants": [],
        "previousStates": [],
    });
    let missing_err = PolicyPageWire::from_wire(&no_cursor_body)
        .parse_page(0)
        .err()
        .expect("missing historyPage must be rejected");
    assert!(missing_err.to_string().contains("historyPage"));
}

#[test]
fn policy_page_wire_names_a_part_that_is_missing_or_of_another_kind() {
    let page = json!({
        "currentState": sample_state(1, &valid_state_hash()),
        "currentProjection": [],
        "currentGrants": [],
        "currentPayload": "text",
        "currentMemberEnvelopes": [],
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    });
    let slice = PolicyPageWire::from_wire(&page).parse_page(0).unwrap();
    assert_eq!(slice.current_payload, None);
    assert_eq!(slice.current_member_envelopes, None);

    for name in ["currentState", "currentProjection", "currentGrants"] {
        for other in [None, Some(json!("text"))] {
            let mut page = page.clone();
            let parts = page.as_object_mut().unwrap();
            let _ = parts.remove(name);
            parts.extend(other.map(|other| (name.to_owned(), other)));
            let refused = PolicyPageWire::from_wire(&page).parse_page(0);
            let text = refused.err().unwrap().to_string();
            assert!(
                text.contains(&format!("principal_policy_page missing {name}")),
                "{text}"
            );
        }
    }
}

#[test]
fn policy_page_wire_omits_head_when_more_pages_remain() {
    let hash = valid_state_hash();
    let paged_body = json!({
        "currentState": sample_state(3, &hash),
        "currentProjection": [],
        "currentGrants": [],
        "previousStates": [{ "state": sample_state(1, &"c".repeat(64)), "projection": [], "grants": [] }],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": 1 },
    });
    let slice = PolicyPageWire::from_wire(&paged_body)
        .parse_page(0)
        .expect("paged slice");
    assert_eq!(slice.entries.len(), 1);
    assert_eq!(slice.next_after_version, Some(1));
}

#[test]
fn org_history_page_wire_validates_window_and_rejects_bad_cursor() {
    let hash = valid_state_hash();
    let body = json!({
        "organizationId": "org-1",
        "stateHash": hash,
        "beforeVersion": 5,
        "nextBeforeVersion": 3,
        "evidence": {
            "organization": {
                "head": sample_state(5, &hash),
                "grant": "grant-org-1"
            },
            "organizationPayloads": [],
            "groups": [{
                "head": {
                    "principalType": "group",
                    "principalId": "grp-1",
                    "version": 2,
                    "keyEpoch": 1,
                    "stateHash": "d".repeat(64),
                    "keyFingerprint": "e".repeat(64),
                },
                "grant": "grant-grp-1"
            }]
        }
    });
    let page = OrgHistoryPageWire::from_wire(&body)
        .parse_page("org-1", &hash, Some(5), None)
        .expect("valid org history page");
    assert_eq!(page.before_version, 5);
    assert_eq!(page.next_before_version, Some(3));
    assert_eq!(page.group_sources.len(), 1);
    assert!(page.organization_source.is_some());

    let wrong_org = OrgHistoryPageWire::from_wire(&body)
        .parse_page("org-other", &hash, Some(5), None)
        .expect_err("org mismatch");
    assert!(wrong_org.to_string().contains("organizationId"));

    let mut bad_next = body.clone();
    bad_next["nextBeforeVersion"] = json!(5);
    let err = OrgHistoryPageWire::from_wire(&bad_next)
        .parse_page("org-1", &hash, Some(5), None)
        .expect_err("non-decreasing cursor");
    assert!(err.to_string().contains("nextBeforeVersion"));

    let wrong_pin = OrgHistoryPageWire::from_wire(&body)
        .parse_page("org-1", &"f".repeat(64), Some(5), None)
        .expect_err("mismatched stateHash pin");
    assert!(wrong_pin.to_string().contains("stateHash"));

    let make_payload_page = |org_id: &str, version: u64| {
        let mut p = body.clone();
        p["evidence"]["organizationPayloads"] = json!([{
            "reference": {
                "principalType": "organization",
                "principalId": org_id,
                "version": version,
                "keyEpoch": 1,
                "stateHash": "c".repeat(64),
                "keyFingerprint": "b".repeat(64),
            },
            "payload": { "ciphertext": "{}" }
        }]);
        p
    };
    for (org_id, version, expected_after) in [
        ("org-1", 5, None),
        ("org-1", 2, Some(2)),
        ("org-other", 4, None),
    ] {
        let payload_page = make_payload_page(org_id, version);
        let err = OrgHistoryPageWire::from_wire(&payload_page)
            .parse_page("org-1", &hash, Some(5), expected_after)
            .expect_err("out-of-window or wrong-org payload");
        assert!(err.to_string().contains("outside target organization"));
    }
}

#[test]
fn state_hash_and_head_parsers_reject_non_hex_and_missing_fields() {
    let hash = valid_state_hash();
    let state = sample_state(4, &hash);
    assert_eq!(extract_state_hash(&state).expect("hash"), hash);
    let head = parse_head_from_state(&state).expect("head");
    assert_eq!(head.version, 4);
    assert_eq!(head.principal_id, "org-1");

    let bad_state = sample_state(4, "not-64-hex");
    assert!(
        extract_state_hash(&bad_state)
            .expect_err("bad hex")
            .to_string()
            .contains("64-hex")
    );

    for missing in ["stateHash", "keyFingerprint"] {
        let mut stripped = state.clone();
        stripped.as_object_mut().expect("obj").remove(missing);
        let err = parse_head_from_state(&stripped).expect_err("missing field");
        assert!(err.to_string().contains(missing), "{missing}: {err}");
    }
}

#[test]
fn wire_and_stored_entry_refs_expose_expected_views() {
    let hash = valid_state_hash();
    let entry = json!({ "state": sample_state(1, &hash), "projection": [], "grants": [] });
    let slice = [entry.clone()];
    let wire_entries = WireHistoryEntriesRef::from_wire(&slice);
    assert_eq!(wire_entries.len(), 1);
    assert_eq!(wire_entries.get(0).expect("entry").as_value(), &entry);
    assert!(wire_entries.get(1).is_none());
    assert_eq!(
        StoredHistoryEntryRef::from_resumed(&entry).state_hash(),
        Some(hash.as_str())
    );
}
