//! Unit and security tests for `StepPrincipalPolicy` core-owned streaming
//! handles and detached entry/envelope/payload verification in `entry.rs` and
//! `current.rs`.

use super::stream_fixture::{
    FINGERPRINT, FIRST_STATE, GroupSpec, GroupState, entry, json_field, json_str, read, step,
    step_ok, step_refuses, stream_list, stream_steps,
};
use crate::keying::principal::policy::{
    ExpectedCurrent, ExternalAuthority, PolicyChainEntry, PolicyChainEntryInput,
    PolicyChainPrincipal, PolicyChainWalk, PolicyCurrentArtifacts, PolicyCurrentInput,
    normalize_policy_chain_entry, verify_policy_current,
};
use crate::keying::{JsRecord, KeyingRefusal, KeyingResult, KeyingVerificationCode};

fn stream_payload(chunks: &[&str]) -> String {
    stream_steps(chunks, |chunk, carry, more| {
        format!(r#"{{"kind":"payload","text":"{chunk}"{carry},"more":{more}}}"#)
    })
}

fn stream_projection(state: &GroupState) -> String {
    stream_list("projection", &[&state.members.join(",")], "")
}

fn stream_grants(state: &GroupState) -> String {
    stream_list("grants", &[&state.grants.join(",")], "")
}

fn stream_envelopes(state: &GroupState) -> String {
    stream_list("member_envelopes", &[&state.envelopes.join(",")], "")
}

fn entry_err(entry: &str) -> KeyingRefusal {
    read(entry, |entry| {
        normalize_policy_chain_entry(PolicyChainEntryInput::of(entry).unwrap()).unwrap_err()
    })
}

/// A current policy in parts: a state with the handles of its lists, its envelopes and its
/// payload.
struct Current<'a> {
    state: &'a GroupState,
    projection: &'a str,
    grants: &'a str,
    envelopes: &'a str,
    /// The principal that the envelopes say they are of.
    envelopes_of: &'a str,
    payload: &'a str,
}

impl Current<'_> {
    fn json(&self) -> String {
        let entry = entry(&self.state.state, self.projection, self.grants, "");
        format!(
            r#"{{"entry":{entry},"memberEnvelopes":{{"principalType":"group","principalId":"{}","stateHash":"{}","epoch":1,"detachedEnvelopes":"{}"}},"detachedPayloadHash":"{}"}}"#,
            self.envelopes_of, self.state.hash, self.envelopes, self.payload
        )
    }
}

/// Verifies the current policy that `current` holds in parts, against a
/// history that holds the same state.
fn verify_current<'t>(
    current: JsRecord<'t>,
    inline_payload: Option<&[u8]>,
) -> KeyingResult<PolicyChainEntry<'t>> {
    let entry = PolicyChainEntryInput::of(current.get("entry")).unwrap();
    verify_policy_current(&PolicyCurrentInput {
        entry,
        expected: ExpectedCurrent {
            head: entry.state,
            signature: entry.state.as_record().unwrap().get("signature"),
        },
        artifacts: PolicyCurrentArtifacts {
            payload_ciphertext: inline_payload,
            detached_payload_hash: Some(current.get("detachedPayloadHash")),
            member_envelopes: current.get("memberEnvelopes"),
        },
    })
    .unwrap()
}

/// The refusal of `state` with these envelopes and this payload. Its lists are streamed.
fn current_err(
    state: &GroupState,
    envelopes: &str,
    payload: &str,
    envelopes_of: &str,
    inline_payload: Option<&[u8]>,
) -> KeyingRefusal {
    let current = Current {
        state,
        projection: &stream_projection(state),
        grants: &stream_grants(state),
        envelopes,
        envelopes_of,
        payload,
    };
    read(&current.json(), |current| {
        verify_current(current.as_record().unwrap(), inline_payload).err()
    })
    .unwrap()
}

#[test]
fn multi_chunk_streaming_verifies_current_and_rejects_replay_and_out_of_order() {
    let state = GroupSpec {
        members: &[
            ("alice", "admin", FINGERPRINT),
            ("bob", "member", FINGERPRINT),
        ],
        grants: &[("c-1", "read"), ("c-2", "admin")],
        envelopes: &["alice", "bob"],
        payload: "cipher-part1-part2",
        ..FIRST_STATE
    }
    .build();
    let [alice, bob] = [&state.members[0], &state.members[1]];
    let begun = step_ok(&format!(
        r#"{{"kind":"projection","items":[{alice}],"queryUserIds":["alice","bob"],"more":true}}"#
    ));
    let carry = json_str(&begun, "carry");
    let projection = step_ok(&format!(
        r#"{{"kind":"projection","items":[{bob}],"carry":"{carry}","queryUserIds":["alice","bob"],"more":false}}"#
    ));
    let projection = json_str(&projection, "summary");
    let last_step = |item: &str, carry: &str| {
        step(&format!(
            r#"{{"kind":"projection","items":[{item}],"carry":"{carry}","more":false}}"#
        ))
    };
    assert!(last_step(bob, &carry).is_err());
    let begun_with_bob = step_ok(&format!(
        r#"{{"kind":"projection","items":[{bob}],"more":true}}"#
    ));
    assert!(last_step(alice, &json_str(&begun_with_bob, "carry")).is_err());

    let grants = stream_list("grants", &[&state.grants[0], &state.grants[1]], "");
    let envelopes = [state.envelopes[0].as_str(), &state.envelopes[1]];
    let current = Current {
        state: &state,
        projection: &projection,
        grants: &grants,
        envelopes: &stream_list("member_envelopes", &envelopes, ""),
        envelopes_of: "g-1",
        payload: &stream_payload(&["cipher-part1-", "part2"]),
    };
    read(&current.json(), |current| {
        let verified = verify_current(current.as_record().unwrap(), None).unwrap();
        assert_eq!(verified.member_count(), 2);
        assert_eq!(verified.is_admin("alice"), Ok(true));
        assert_eq!(verified.is_admin("bob"), Ok(false));
        assert_eq!(verified.bundle_for("alice"), Ok(Some(FINGERPRINT)));
        assert!(verified.is_admin("unqueried").is_err());
    });
    let again = entry_err(&entry(&state.state, &projection, &grants, ""));
    assert!(again.message.contains("unknown or consumed"));
}

#[test]
fn forged_cross_kind_and_mutually_exclusive_detached_inputs_are_refused() {
    let state = FIRST_STATE.build();
    let forged = entry_err(&format!(
        r#"{{"state":{},"detachedProjection":{{"projectionRoot":"0","membershipRoot":"0","memberCount":1,"duplicateSeen":false,"matchedAdmins":["attacker"]}},"detachedGrants":"999999"}}"#,
        state.state
    ));
    let of_grants = entry_err(&entry(&state.state, &stream_grants(&state), "999999", ""));
    let raw_hash = crate::encode_lower_hex(&crate::hash::sha256_bytes(b"cipher-1"));
    let envelopes = stream_envelopes(&state);
    let raw_payload = current_err(&state, &envelopes, &raw_hash, "g-1", None);
    let payload = stream_payload(&["cipher-1"]);
    let both_payloads = current_err(&state, &envelopes, &payload, "g-1", Some(b"cipher-1"));
    for (refused, why) in [
        (forged, "detached projection handle is invalid"),
        (of_grants, "unknown or consumed detached projection"),
        (raw_payload, "detached payload hash handle is invalid"),
        (both_payloads, "mutually exclusive"),
    ] {
        assert!(refused.message.contains(why), "{}", refused.message);
    }
}

fn assert_code(err: &KeyingRefusal, code: KeyingVerificationCode, substr: &str) {
    assert_eq!(err.verification_code(), Some(code));
    assert!(err.message.contains(substr), "got: {}", err.message);
}

#[test]
fn detached_payload_envelope_and_count_mismatches_are_refused() {
    use KeyingVerificationCode::{HashMismatch, InvalidShape};

    let state = FIRST_STATE.build();
    let for_bob = GroupSpec {
        envelopes: &["bob"],
        ..FIRST_STATE
    }
    .build();
    for (state, envelopes, payload, why) in [
        (&state, &state, "wrong-cipher", "payload hash"),
        (&state, &for_bob, "cipher-1", "member envelope root"),
        (
            &for_bob,
            &for_bob,
            "cipher-1",
            "do not match current projection",
        ),
    ] {
        let envelopes = stream_envelopes(envelopes);
        let refused = current_err(state, &envelopes, &stream_payload(&[payload]), "g-1", None);
        assert_code(&refused, HashMismatch, why);
    }

    for (member_count, grant_count, why) in [
        (Some(2), None, "projection count"),
        (None, Some(2), "grant count"),
    ] {
        let state = GroupSpec {
            member_count,
            grant_count,
            ..FIRST_STATE
        }
        .build();
        let (projection, grants) = (stream_projection(&state), stream_grants(&state));
        let refused = entry_err(&entry(&state.state, &projection, &grants, ""));
        assert_code(&refused, InvalidShape, why);
    }
}

#[test]
fn streamed_lists_that_a_state_does_not_commit_to_are_refused() {
    let state = FIRST_STATE.build();
    let other = GroupSpec {
        members: &[("alice", "member", FINGERPRINT)],
        grants: &[("c-2", "read")],
        ..FIRST_STATE
    }
    .build();
    let of_bob = GroupSpec {
        users: Some(&["bob"]),
        ..FIRST_STATE
    }
    .build();
    for (state, members_of, grants_of, why) in [
        (&state, &other, &state, "projection root"),
        (&state, &state, &other, "grant root"),
        (&of_bob, &state, &state, "membership root"),
    ] {
        let (projection, grants) = (stream_projection(members_of), stream_grants(grants_of));
        let refused = entry_err(&entry(&state.state, &projection, &grants, ""));
        assert_code(&refused, KeyingVerificationCode::HashMismatch, why);
    }
}

#[test]
fn only_the_first_step_says_which_users_to_look_for() {
    let state = GroupSpec {
        members: &[
            ("alice", "admin", FINGERPRINT),
            ("bob", "member", FINGERPRINT),
        ],
        ..FIRST_STATE
    }
    .build();
    let chunks = [
        (&state.members[0], r#""bob""#),
        (&state.members[1], r#""alice","bob""#),
    ];
    let projection = stream_steps(&chunks, |(item, asked), carry, more| {
        format!(
            r#"{{"kind":"projection","items":[{item}],"queryUserIds":[{asked}]{carry},"more":{more}}}"#
        )
    });
    let entry = entry(&state.state, &projection, &stream_grants(&state), "");
    read(&entry, |entry| {
        let entry = PolicyChainEntryInput::of(entry).unwrap();
        let entry = normalize_policy_chain_entry(entry).unwrap();
        assert_eq!(entry.is_admin("bob"), Ok(false));
        assert!(entry.is_admin("alice").is_err());
    });
}

#[test]
fn cross_chunk_duplicates_precedence_and_fail_closed_chain_walk() {
    let state = FIRST_STATE.build();
    let twice = |kind: &str, items: &[String]| stream_list(kind, &[&items[0], &items[0]], "");
    let grants_twice = twice("grants", &state.grants);
    assert_code(
        &entry_err(&entry(
            &state.state,
            &stream_projection(&state),
            &grants_twice,
            "",
        )),
        KeyingVerificationCode::InvalidShape,
        "duplicate",
    );

    let envelopes_twice = |envelopes_of| {
        let envelopes = twice("member_envelopes", &state.envelopes);
        let payload = stream_payload(&["cipher-1"]);
        current_err(&state, &envelopes, &payload, envelopes_of, None)
    };
    assert_code(
        &envelopes_twice("other"),
        KeyingVerificationCode::ObjectMismatch,
        "member envelopes",
    );
    assert!(envelopes_twice("g-1").message.contains("duplicate"));

    let false_hash = state.state.replace(&state.hash, &"0".repeat(64));
    let projection_twice = twice("projection", &state.members);
    let refused = entry_err(&entry(
        &state.state,
        &projection_twice,
        &stream_grants(&state),
        "",
    ));
    assert!(refused.message.contains("duplicate"));
    let projection_twice = twice("projection", &state.members);
    let no_folder = [r#"{"containerId":"","accessLevel":"read"}"#];
    let no_folder = stream_list("grants", &no_folder, "");
    assert_code(
        &entry_err(&entry(&false_hash, &projection_twice, &no_folder, "")),
        KeyingVerificationCode::HashMismatch,
        "state hash",
    );

    let ok = step_ok(
        r#"{"kind":"external_authority","projection":[{"userId":"alice","role":"admin"},{"userId":"bob","role":"member"}],"querySigners":["alice","bob"]}"#,
    );
    assert_eq!(json_field(&ok, "matchedAdmins"), r#"["alice"]"#);
    assert!(step_refuses(
        r#"{"kind":"external_authority","projection":[{"userId":"alice","role":123}],"querySigners":["alice"]}"#
    ));

    // Detached initial entry without querying signer fails closed; with query succeeds.
    let (projection, grants) = (stream_projection(&state), stream_grants(&state));
    let unqueried = entry(&state.state, &projection, &grants, "");
    read(&unqueried, |entry| {
        let entry =
            normalize_policy_chain_entry(PolicyChainEntryInput::of(entry).unwrap()).unwrap();
        let authority = ExternalAuthority::default();
        let group = PolicyChainPrincipal {
            principal_type: Some("group"),
            principal_id: Some("g-1"),
        };
        let mut walk = PolicyChainWalk::from_genesis(group, &authority);
        assert_eq!(
            walk.admit(&entry, None).unwrap_err().message,
            "detached projection did not query required user"
        );
    });
}
