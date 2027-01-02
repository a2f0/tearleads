//! The collections a principal state commits to: their ports held to what
//! the TypeScript answered, what the ports answer where the TypeScript had no
//! answer of its own, and how a collection crosses as runs.

use tearleads_proto::v1 as proto;

use super::super::collection::{RunError, normalize_run, run_text};
use super::super::*;
use super::port_tests::{note, plain_error, read, read_noted};
use super::vector_tests::{hex, json};
use crate::CoreError;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, KeyingRefusal, KeyingRefusalKind, KeyingResult, read_artifact};

fn normalized(kind: PrincipalCollectionKind, args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let items = args.value("items");
    let text = match normalize_run(kind, items, None, kind.normalizer_refuses_duplicates()) {
        Ok(run) => run_text(&run.items),
        Err(RunError::Refused(refusal)) => return Err(refusal),
        Err(RunError::OutOfOrder) => panic!("a whole collection follows nothing"),
    };
    // The order the service answers with names the same items.
    let order = kind.normalized_order(items, None).unwrap()?;
    assert_eq!(
        order.len(),
        items.as_array().map_or(0, crate::keying::JsArray::len)
    );
    Ok(Draft::Json(json(text)))
}

#[test]
fn principal_collections_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/principal/collections.jsonl"),
        |operation, args| {
            let items = args.value("items");
            match operation {
                "normalizePrincipalStateMembers" => {
                    normalized(PrincipalCollectionKind::Members, args)
                }
                "computePrincipalMembershipRoot" => principal_membership_root(items).map(hex),
                "normalizePrincipalProjectionMembers" => {
                    normalized(PrincipalCollectionKind::Projection, args)
                }
                "computePrincipalProjectionRoot" => principal_projection_root(items).map(hex),
                "normalizePrincipalContainerGrants" => {
                    normalized(PrincipalCollectionKind::Grants, args)
                }
                "computePrincipalContainerGrantRoot" => {
                    principal_container_grant_root(items).map(hex)
                }
                "normalizePrincipalStateMemberEnvelopes" => {
                    normalized(PrincipalCollectionKind::MemberEnvelopes, args)
                }
                "computePrincipalMemberEnvelopesRoot" => {
                    principal_member_envelopes_root(items).map(hex)
                }
                other => panic!("no operation {other}"),
            }
        },
    );
    assert!(ran > 300, "{ran} vectors ran");
}

#[test]
fn a_collection_item_of_another_type_is_refused() {
    let invalid_envelope = |message: &str| {
        KeyingRefusal::principal_policy(
            crate::keying::PrincipalPolicyValidationCode::InvalidArtifact,
            message,
        )
    };
    for (kind, items, refusal) in [
        (
            PrincipalCollectionKind::Members,
            r#"{"userId":"a"}"#,
            plain_error("Principal state members must be an array"),
        ),
        (
            PrincipalCollectionKind::Members,
            r#"[{"userId":"a"},{"userId":7}]"#,
            plain_error("Principal state member userId must be a string"),
        ),
        (
            PrincipalCollectionKind::Members,
            "[null]",
            plain_error("Principal state member userId must be a string"),
        ),
        (
            PrincipalCollectionKind::Projection,
            "null",
            plain_error("Principal projection must be an array"),
        ),
        (
            PrincipalCollectionKind::Projection,
            r#"[{"userId":7,"role":"member","identityBundleFingerprint":"abababababababababababababababababababababababababababababababab"}]"#,
            plain_error("Principal projection member userId must be a string"),
        ),
        (
            PrincipalCollectionKind::Projection,
            r#"[{"userId":"a","identityBundleFingerprint":"abababababababababababababababababababababababababababababababab"}]"#,
            plain_error("Principal projection member role must be a string"),
        ),
        (
            PrincipalCollectionKind::Grants,
            "7",
            plain_error("Principal container grants must be an array"),
        ),
        (
            PrincipalCollectionKind::Grants,
            "[null]",
            plain_error("Principal container grant is invalid"),
        ),
        (
            PrincipalCollectionKind::MemberEnvelopes,
            "{}",
            invalid_envelope("Principal member envelopes must be an array"),
        ),
        (
            PrincipalCollectionKind::MemberEnvelopes,
            "[null]",
            invalid_envelope("Principal member envelope identity is invalid"),
        ),
        (
            PrincipalCollectionKind::MemberEnvelopes,
            r#"[{"userId":7}]"#,
            invalid_envelope("Principal member envelope identity is invalid"),
        ),
    ] {
        let answer = read(items, |value| kind.root_run(value, None, false).unwrap());
        assert_eq!(answer.unwrap_err(), refusal, "{items}");
    }
    let lone_surrogate = read_noted(
        r#"[{"containerId":"a�","accessLevel":"read"}]"#,
        vec![note(
            &["0", "containerId"],
            proto::JsValueKind::IllFormedString,
            &[u16::from(b'a'), 0xdc00],
        )],
        principal_container_grant_root,
    );
    assert_eq!(
        lone_surrogate.unwrap_err(),
        plain_error("Principal container grant is invalid")
    );
}

/// One step of a root over runs: the root, the carry, or a refusal.
fn step(
    kind: PrincipalCollectionKind,
    items: &str,
    carry: Option<&CollectionCarry>,
    more: bool,
) -> Result<KeyingResult<RootStep>, CoreError> {
    let artifact = proto::ArtifactJson {
        json: items.to_owned(),
        notes: Vec::new(),
    };
    let mut malformed = None;
    let answer = read_artifact(Some(&artifact), "items", |value| {
        kind.root_run(value, carry, more).unwrap_or_else(|error| {
            malformed = Some(error);
            Ok(RootStep::Root([0; 32]))
        })
    })
    .unwrap();
    malformed.map_or(Ok(answer), Err)
}

fn carried(step: Result<KeyingResult<RootStep>, CoreError>) -> CollectionCarry {
    match step.unwrap().unwrap() {
        RootStep::Carry(carry) => carry,
        RootStep::Root(_) => panic!("expected a carry"),
    }
}

const GRANT_RUNS: [&str; 3] = [
    r#"[{"containerId":"b","accessLevel":"read"},{"containerId":"a","accessLevel":"admin"}]"#,
    r#"[{"containerId":"c","accessLevel":"write"}]"#,
    r#"[{"containerId":"e","accessLevel":"read"},{"containerId":"d","accessLevel":"read"}]"#,
];

#[test]
fn a_collection_given_as_runs_has_the_root_it_has_whole() {
    let kind = PrincipalCollectionKind::Grants;
    let whole = GRANT_RUNS
        .iter()
        .map(|run| run.trim_matches(['[', ']']))
        .collect::<Vec<_>>()
        .join(",");
    let expected = read(&format!("[{whole}]"), principal_container_grant_root).unwrap();

    let first = carried(step(kind, GRANT_RUNS[0], None, true));
    assert_eq!(first.last_key, "b");
    let second = carried(step(kind, GRANT_RUNS[1], Some(&first), true));
    assert_eq!(second.last_key, "c");
    let last = step(kind, GRANT_RUNS[2], Some(&second), false);
    assert_eq!(last.unwrap().unwrap(), RootStep::Root(expected));

    // A last run with nothing in it closes the collection.
    let third = carried(step(kind, GRANT_RUNS[2], Some(&second), true));
    let closed = step(kind, "[]", Some(&third), false);
    assert_eq!(closed.unwrap().unwrap(), RootStep::Root(expected));
}

#[test]
fn a_run_that_does_not_follow_the_one_before_it_is_not_read() {
    let kind = PrincipalCollectionKind::Grants;
    let first = carried(step(kind, GRANT_RUNS[1], None, true));
    // An item of the same key in a later run is the duplicate it is whole.
    let duplicate = step(
        kind,
        r#"[{"containerId":"c","accessLevel":"read"}]"#,
        Some(&first),
        false,
    );
    assert_eq!(
        duplicate.unwrap().unwrap_err(),
        plain_error("Principal cannot contain duplicate container grants")
    );
    // A run ordered ahead of the one before it is a malformed request.
    let out_of_order = step(kind, GRANT_RUNS[0], Some(&first), false).unwrap_err();
    assert!(
        matches!(&out_of_order, CoreError::InvalidArgument(message)
            if message == "a run of a principal collection must follow the run before it"),
        "{out_of_order:?}"
    );
    let empty = step(kind, "[]", None, true).unwrap_err();
    assert!(
        matches!(&empty, CoreError::InvalidArgument(message) if message.contains("must hold an item")),
        "{empty:?}"
    );
    // A carry that holds no stream is not a run's answer. An empty state
    // would start the hash over.
    for hash_state in [Vec::new(), vec![1, 2, 3]] {
        let forged = CollectionCarry {
            hash_state,
            last_key: "a".to_owned(),
        };
        for more in [false, true] {
            assert!(
                matches!(
                    step(kind, GRANT_RUNS[1], Some(&forged), more),
                    Err(CoreError::InvalidArgument(_))
                ),
                "{} bytes of state",
                forged.hash_state.len()
            );
        }
    }
}

#[test]
fn a_normalizer_keeps_a_duplicate_its_root_refuses_across_runs() {
    let kind = PrincipalCollectionKind::Members;
    let run = r#"[{"userId":"b"},{"userId":"a"}]"#;
    let ordered =
        |after: Option<&str>| read(run, |value| kind.normalized_order(value, after).unwrap());
    assert_eq!(ordered(None).unwrap(), [1, 0]);
    // Members are kept twice by their normalizer, in one run and across two.
    assert_eq!(ordered(Some("a")).unwrap(), [1, 0]);
    let twice = read(
        r#"[{"userId":"b"},{"userId":"a"},{"userId":"b"}]"#,
        |value| kind.normalized_order(value, None).unwrap(),
    );
    assert_eq!(twice.unwrap(), [1, 0, 2]);
    let after_a = carried(step(kind, r#"[{"userId":"a"}]"#, None, true));
    let refusal = step(kind, run, Some(&after_a), false).unwrap().unwrap_err();
    assert_eq!(
        refusal,
        plain_error("Principal state cannot contain duplicate members")
    );
    assert!(matches!(refusal.kind, KeyingRefusalKind::Error));
    let artifact = proto::ArtifactJson {
        json: run.to_owned(),
        notes: Vec::new(),
    };
    let mut malformed = false;
    read_artifact(Some(&artifact), "items", |value| {
        malformed = kind.normalized_order(value, Some("b")).is_err();
        Ok(())
    })
    .unwrap()
    .unwrap();
    assert!(malformed, "a run ordered ahead of the one before it");
}

#[test]
fn a_payload_ciphertext_hash_is_the_sha256_of_its_text() {
    assert_eq!(
        crate::encode_lower_hex(&principal_state_payload_ciphertext_hash("abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}
