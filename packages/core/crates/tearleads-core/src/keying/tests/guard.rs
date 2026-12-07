use super::hex;
use crate::canonical::KeyingHashDomain;
use crate::keying::vectors::replay;
use crate::keying::{Draft, domain_frame, domain_hash, normalize_canonical_json_value};

#[test]
fn the_guard_answers_as_the_typescript_serializer_does() {
    let ran = replay(
        include_str!("../vectors/foundation/guard.jsonl"),
        |operation, args| {
            let domain = || KeyingHashDomain::parse(args.text("domain")).unwrap();
            match operation {
                "copy" => Ok(args.value("value").into()),
                "normalizeCanonicalJsonValue" => {
                    normalize_canonical_json_value(args.value("value"), args.text("label"))
                        .map(Into::into)
                }
                "domainHash" => domain_hash(domain(), args.value("payload").into()).map(hex),
                "domainFrame" => domain_frame(domain(), args.value("payload").into())
                    .map(|frame| String::from_utf8(frame).unwrap().into()),
                // As the TypeScript writes the object: `second` first.
                "rebuild" => Ok(Draft::object([
                    ("second", args.value("second").into()),
                    ("first", args.value("first").into()),
                    ("list", Draft::Array(vec![args.value("first").into()])),
                ])),
                other => panic!("no guard operation {other}"),
            }
        },
    );
    assert!(ran > 150, "{ran} guard vectors ran");
}
