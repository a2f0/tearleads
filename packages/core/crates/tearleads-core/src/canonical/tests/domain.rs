//! Keying hash domains and frames against the TypeScript digests.

use super::vector_rows;
use crate::canonical::{
    CanonicalJson, CanonicalObject, KeyingHashDomain, MAX_CANONICAL_JSON_DEPTH,
    encode_domain_payload, keying_domain_hash, parse_canonical_json,
};
use crate::encode_lower_hex;

const DOMAIN_HASH_VECTORS: &str = include_str!("../vectors/domain_hashes.tsv");

#[test]
fn every_domain_frames_and_hashes_as_typescript_did() {
    let rows = vector_rows(DOMAIN_HASH_VECTORS);
    // The vectors list the TypeScript union, so the two lists are equal.
    let listed: Vec<&str> = rows
        .iter()
        .filter_map(|row| row.first().map(String::as_str))
        .collect();
    let declared: Vec<&str> = KeyingHashDomain::ALL
        .iter()
        .map(|domain| domain.as_str())
        .collect();
    assert_eq!(declared, listed);
    assert_eq!(declared.len(), 38);

    for row in &rows {
        let [name, payload, frame, digest] = row.as_slice() else {
            panic!("malformed vector row {row:?}");
        };
        let domain = KeyingHashDomain::parse(name).unwrap();
        assert_eq!(domain.as_str(), name);
        let payload = parse_canonical_json(payload).unwrap();
        assert_eq!(
            String::from_utf8(encode_domain_payload(domain, &payload)).unwrap(),
            *frame
        );
        assert_eq!(
            encode_lower_hex(&keying_domain_hash(domain, &payload)),
            *digest
        );
    }
}

#[test]
fn the_frame_is_canonical_json_of_the_domain_and_payload_object() {
    let payload = parse_canonical_json("{\"b\":[1,2],\"a\":\"\u{1f600}\"}").unwrap();
    for &domain in KeyingHashDomain::ALL {
        let object = CanonicalObject::from_entries(vec![
            ("payload".into(), payload.clone()),
            ("domain".into(), CanonicalJson::from(domain.as_str())),
        ])
        .unwrap();
        assert_eq!(
            encode_domain_payload(domain, &payload),
            CanonicalJson::Object(object)
                .to_canonical_string()
                .into_bytes()
        );
    }
}

#[test]
fn a_domain_separates_its_digest_from_every_other_domain() {
    let payload = parse_canonical_json("{\"fixture\":1}").unwrap();
    let mut digests: Vec<[u8; 32]> = KeyingHashDomain::ALL
        .iter()
        .map(|&domain| keying_domain_hash(domain, &payload))
        .collect();
    digests.sort_unstable();
    digests.dedup();
    assert_eq!(digests.len(), KeyingHashDomain::ALL.len());
}

#[test]
fn only_a_listed_domain_parses() {
    for text in [
        "",
        "tearleads.keying.access-event ",
        " tearleads.keying.access-event",
        "tearleads.keying.access-even",
        "Tearleads.keying.access-event",
        "tearleads.keying.access-event\n",
        "tearleads.keying",
        "tearleads.document.content-record-plaintext",
        "tearleads.keying.made-up",
    ] {
        assert_eq!(KeyingHashDomain::parse(text), None, "{text:?}");
    }
}

#[test]
fn the_depth_limit_bounds_the_payload_and_not_the_frame_around_it() {
    let at_limit = format!(
        "{}{}",
        "[".repeat(MAX_CANONICAL_JSON_DEPTH),
        "]".repeat(MAX_CANONICAL_JSON_DEPTH)
    );
    let payload = parse_canonical_json(&at_limit).unwrap();
    let frame = String::from_utf8(encode_domain_payload(
        KeyingHashDomain::AccessEvent,
        &payload,
    ))
    .unwrap();
    assert_eq!(
        frame,
        format!("{{\"domain\":\"tearleads.keying.access-event\",\"payload\":{at_limit}}}")
    );
    // The frame is one level deeper, so it is written and never read back.
    assert!(parse_canonical_json(&frame).is_err());
}
