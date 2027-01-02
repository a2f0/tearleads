//! Unit and adversarial security tests for detached chain transitions
//! (`projection_diff`, `grants_diff`), detached `signer_keys`, and required
//! user queries in `PolicyChainWalk`.

use super::stream_fixture::{
    FINGERPRINT, FIRST_STATE, GroupSpec, GroupState, entry, json_str, read, step_ok, step_refuses,
    stream_list, stream_steps,
};
use crate::keying::principal::policy::{
    ExternalAuthority, PolicyChainEntryInput, PolicyChainPrincipal, PolicyChainWalk,
    PolicySignerKeys, normalize_policy_chain_entry,
};
use crate::keying::{KeyingRefusal, KeyingVerificationCode};
use crate::{encode_lower_hex, hash::sha256_bytes};

const ADMINS: &[(&str, &str, &str)] = &[
    ("alice", "admin", FINGERPRINT),
    ("bob", "admin", FINGERPRINT),
];
const GRANTS: &[(&str, &str)] = &[("c-1", "read"), ("c-2", "admin")];

/// The group's first state: two admins and two grants.
fn first_state() -> GroupState {
    GroupSpec {
        members: ADMINS,
        grants: GRANTS,
        ..FIRST_STATE
    }
    .build()
}

/// A second state with the same lists and key, for a test to change.
fn after(first: &GroupState) -> GroupSpec<'_> {
    GroupSpec {
        version: 2,
        prev_hash: Some(&first.hash),
        members: ADMINS,
        grants: GRANTS,
        ..FIRST_STATE
    }
}

fn stream_diff(kind: &str, chunks: &[(&str, &str)]) -> String {
    stream_steps(chunks, |(prev, curr), carry, more| {
        format!(r#"{{"kind":"{kind}","prev":[{prev}],"curr":[{curr}]{carry},"more":{more}}}"#)
    })
}

/// [`stream_diff`] with one item of each list in a step. `curr` may be shorter.
fn diff_each(kind: &str, prev: &[String], curr: &[String]) -> String {
    let now = |place| curr.get(place).map_or("", String::as_str);
    let before = prev.iter().enumerate();
    let pairs: Vec<(&str, &str)> = before.map(|(i, item)| (item.as_str(), now(i))).collect();
    stream_diff(kind, &pairs)
}

/// The handles of what changed since the state before.
#[derive(Default)]
struct Diffs<'a> {
    projection: Option<&'a str>,
    grants: Option<&'a str>,
}

/// The entry of a state whose lists are streamed, asking about the users of `query`.
fn streamed(state: &GroupState, query: &str, diffs: &Diffs<'_>) -> String {
    let asked = format!(r#","queryUserIds":[{query}]"#);
    let projection = stream_list("projection", &[&state.members.join(",")], &asked);
    let grants = stream_list("grants", &[&state.grants.join(",")], "");
    let diff = |field: &str, handle: Option<&str>| {
        handle.map_or_else(String::new, |handle| format!(r#","{field}":"{handle}""#))
    };
    let diffs = [
        diff("detachedProjectionDiff", diffs.projection),
        diff("detachedGrantsDiff", diffs.grants),
    ];
    entry(&state.state, &projection, &grants, &diffs.concat())
}

/// Admits the first entry, and returns what the walk says to the second.
fn walk_two(first: &str, second: &str, authority: &str) -> Result<(), KeyingRefusal> {
    let bundle = format!(r#"{{"e1":{first},"e2":{second},"auth":{authority}}}"#);
    read(&bundle, |bundle| {
        let bundle = bundle.as_record().unwrap();
        let authority = ExternalAuthority::read(bundle.get("auth")).unwrap();
        let [first, second] = ["e1", "e2"].map(|name| {
            let input = PolicyChainEntryInput::of(bundle.get(name)).unwrap();
            normalize_policy_chain_entry(input).unwrap()
        });
        let group = PolicyChainPrincipal {
            principal_type: Some("group"),
            principal_id: Some("g-1"),
        };
        let mut walk = PolicyChainWalk::from_genesis(group, &authority);
        walk.admit(&first, None).unwrap();
        walk.admit(&second, Some(&first))
    })
}

/// [`walk_two`] for two states that alice signed.
fn walk_alice(
    first: &GroupState,
    second: &GroupState,
    diffs: &Diffs<'_>,
) -> Result<(), KeyingRefusal> {
    let first = streamed(first, r#""alice""#, &Diffs::default());
    let second = streamed(second, r#""alice""#, diffs);
    walk_two(&first, &second, "null")
}

#[test]
fn multi_chunk_projection_diffs_enforce_add_demotion_and_identity() {
    let first = first_state();
    let with_diff = |second: &GroupState, diff: &str| {
        let diffs = Diffs {
            projection: Some(diff),
            grants: None,
        };
        walk_alice(&first, second, &diffs)
    };

    let [alice, bob] = [ADMINS[0], ADMINS[1]];
    let added = GroupSpec {
        members: &[alice, bob, ("carol", "member", FINGERPRINT)],
        ..after(&first)
    }
    .build();
    let (before, now) = (first.members.join(","), added.members[..2].join(","));
    let diff = stream_diff(
        "projection_diff",
        &[(&before, &now), ("", &added.members[2])],
    );
    assert_eq!(with_diff(&added, &diff), Ok(()));

    let demoted = GroupSpec {
        members: &[alice, ("bob", "member", FINGERPRINT)],
        ..after(&first)
    };
    let other_identity = "2".repeat(64);
    let replaced = GroupSpec {
        key_epoch: 2,
        members: &[alice, ("bob", "admin", &other_identity)],
        grants: &GRANTS[..1],
        ..after(&first)
    };
    for (second, code) in [
        (demoted, KeyingVerificationCode::KeyEpochReuse),
        (replaced, KeyingVerificationCode::HashMismatch),
    ] {
        let second = second.build();
        let diff = diff_each("projection_diff", &first.members, &second.members);
        let refused = with_diff(&second, &diff).unwrap_err();
        assert_eq!(refused.verification_code(), Some(code));
    }
}

#[test]
fn multi_chunk_grants_diff_enforces_grant_removal_without_rotation() {
    let first = first_state();
    let dropped = GroupSpec {
        grants: &GRANTS[..1],
        ..after(&first)
    }
    .build();
    let diff = diff_each("grants_diff", &first.grants, &dropped.grants);
    let diffs = Diffs {
        projection: None,
        grants: Some(&diff),
    };
    let refused = walk_alice(&first, &dropped, &diffs).unwrap_err();
    assert_eq!(
        refused.verification_code(),
        Some(KeyingVerificationCode::KeyEpochReuse)
    );
}

#[test]
fn what_one_step_of_a_diff_finds_still_counts_after_the_next() {
    let alice = ADMINS[0];
    let first = GroupSpec {
        members: &[("aaron", "member", FINGERPRINT), alice],
        grants: GRANTS,
        ..FIRST_STATE
    }
    .build();
    let other_identity = "2".repeat(64);
    let removed = GroupSpec {
        members: &[alice],
        ..after(&first)
    };
    let replaced = GroupSpec {
        key_epoch: 2,
        members: &[("aaron", "member", &other_identity), alice],
        ..after(&first)
    };
    for (second, code) in [
        (removed, KeyingVerificationCode::KeyEpochReuse),
        (replaced, KeyingVerificationCode::HashMismatch),
    ] {
        let second = second.build();
        let (alice, aaron) = second.members.split_last().unwrap();
        let aaron = aaron.join(",");
        let steps = [
            (&*first.members[0], &*aaron),
            (&*first.members[1], &**alice),
        ];
        let diff = stream_diff("projection_diff", &steps);
        let diffs = Diffs {
            projection: Some(&diff),
            grants: None,
        };
        let refused = walk_alice(&first, &second, &diffs).unwrap_err();
        assert_eq!(refused.verification_code(), Some(code));
    }
}

#[test]
fn forged_mismatched_missing_and_cross_kind_diffs_fail_closed() {
    let first = first_state();
    let second = GroupSpec {
        members: &ADMINS[..1],
        grants: &GRANTS[..1],
        ..after(&first)
    }
    .build();
    let alice = first.members[0].as_str();

    let of_another = stream_diff("projection_diff", &[(alice, alice)]);
    let both = first.members.join(",");
    let to_another = stream_diff("projection_diff", &[(&both, &both)]);
    let of_grants = stream_diff("grants_diff", &[(&first.grants[0], &second.grants[0])]);
    let begun = step_ok(&format!(
        r#"{{"kind":"projection_diff","prev":[{alice}],"curr":[],"more":true}}"#
    ));
    let carry = json_str(&begun, "carry");
    let twice = step_ok(&format!(
        r#"{{"kind":"projection_diff","prev":[],"curr":[{alice}],"carry":"{carry}","more":false}}"#
    ));
    let twice = json_str(&twice, "summary");
    for (projection, why) in [
        (None, "requires diff handle"),
        (Some(of_another.as_str()), "roots do not match"),
        (Some(to_another.as_str()), "roots do not match"),
        (Some(of_grants.as_str()), "unknown or consumed"),
        (Some(twice.as_str()), "duplicate"),
    ] {
        let diffs = Diffs {
            projection,
            grants: None,
        };
        let refused = walk_alice(&first, &second, &diffs).unwrap_err();
        assert!(refused.message.contains(why), "{}", refused.message);
    }
}

#[test]
fn unqueried_direct_admin_citing_external_authority_fails_closed() {
    let first = first_state();
    let head = format!(
        r#"{{"principalType":"group","principalId":"admins","version":1,"keyEpoch":1,"stateHash":"{FINGERPRINT}","keyFingerprint":"{FINGERPRINT}"}}"#
    );
    let authority = format!(
        r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":[{{"userId":"bob","role":"admin"}}]}}]}}"#
    );
    let cited = GroupSpec {
        external_authority: &head,
        signer: "bob",
        ..after(&first)
    }
    .build();
    let walk = |query| {
        let first = streamed(&first, query, &Diffs::default());
        let cited = streamed(&cited, r#""bob""#, &Diffs::default());
        walk_two(&first, &cited, &authority).unwrap_err()
    };
    let unqueried = walk(r#""alice""#);
    assert!(unqueried.message.contains("did not query required user"));
    let queried = walk(r#""alice","bob""#);
    assert_eq!(
        queried.verification_code(),
        Some(KeyingVerificationCode::InvalidShape)
    );
    assert!(queried.message.contains("cannot cite external authority"));
}

#[test]
fn detached_signer_keys_validate_and_enforce_mutual_exclusivity() {
    let keys = [vec![7_u8; 32], vec![8_u8; 32]];
    let fingerprints = keys
        .each_ref()
        .map(|key| encode_lower_hex(&sha256_bytes(key)));
    let signer = |user: &str, fingerprint: &str, key: &str| {
        format!(
            r#"{{"userId":"{user}","signingKeyFingerprint":"{fingerprint}","publicKeyBase64":"{key}"}}"#
        )
    };
    let first = signer(
        "u1",
        &fingerprints[0],
        "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
    );
    let second = signer(
        "u2",
        &fingerprints[1],
        "CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg=",
    );
    let handle = stream_list("signer_keys", &[&first, &second], "");
    read(&format!(r#"{{"h":"{handle}"}}"#), |signers| {
        let handle = Some(signers.as_record().unwrap().get("h"));
        let read = |keys| PolicySignerKeys::read_or_detached(signers, keys, handle);
        let both = read(&keys[..1]).unwrap_err();
        assert!(both.message.contains("mutually exclusive"));
        let loaded = read(&[]).unwrap();
        for ((user, fingerprint), key) in ["u1", "u2"].iter().zip(&fingerprints).zip(&keys) {
            assert_eq!(loaded.key_for(user, fingerprint), Some(key.as_slice()));
        }
        assert_eq!(loaded.key_for("u2", &fingerprints[0]), None);
        let again = read(&[]).unwrap_err();
        assert!(again.message.contains("unknown or consumed"));
    });

    let begun = step_ok(&format!(
        r#"{{"kind":"signer_keys","items":[{first}],"more":true}}"#
    ));
    let carry = json_str(&begun, "carry");
    assert!(step_refuses(&format!(
        r#"{{"kind":"signer_keys","items":[{first}],"carry":"{carry}","more":false}}"#
    )));
}
