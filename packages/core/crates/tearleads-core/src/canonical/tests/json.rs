//! Canonical JSON against the bytes the TypeScript serializer produced.

use super::{refusal_message, vector_rows};
use crate::canonical::{
    CanonicalJson, CanonicalNumber, CanonicalObject, canonicalize_json, parse_canonical_json,
};

const CANONICAL_JSON_VECTORS: &str = include_str!("../vectors/canonical_json.tsv");
/// One file per kind of number, 1,247 spellings in all.
const NUMBER_VECTORS: [&str; 5] = [
    include_str!("../vectors/numbers_boundaries.tsv"),
    include_str!("../vectors/numbers_decimals_long.tsv"),
    include_str!("../vectors/numbers_decimals_shortest.tsv"),
    include_str!("../vectors/numbers_random_long.tsv"),
    include_str!("../vectors/numbers_random_shortest.tsv"),
];

fn canonical(text: &str) -> String {
    canonicalize_json(text).expect(text)
}

#[test]
fn canonical_json_matches_every_typescript_vector() {
    let rows = vector_rows(CANONICAL_JSON_VECTORS);
    assert_eq!(rows.len(), 57);
    let mut refused = 0;
    for row in &rows {
        let [input, expected] = row.as_slice() else {
            panic!("malformed vector row {row:?}");
        };
        if expected == "!invalid_shape" {
            refusal_message(input);
            refused += 1;
        } else {
            assert_eq!(&canonical(input), expected, "{input}");
            // Canonical JSON is its own canonical form.
            assert_eq!(&canonical(expected), expected, "{expected}");
        }
    }
    assert_eq!(refused, 11);
}

#[test]
fn numbers_are_spelled_as_ecmascript_number_to_string_spells_them() {
    let rows: Vec<Vec<String>> = NUMBER_VECTORS
        .iter()
        .flat_map(|file| vector_rows(file))
        .collect();
    assert_eq!(rows.len(), 1247);
    for row in &rows {
        let [input, expected] = row.as_slice() else {
            panic!("malformed vector row {row:?}");
        };
        assert_eq!(&canonical(input), expected, "{input}");
    }
}

#[test]
fn number_spelling_switches_to_exponents_at_the_ecmascript_thresholds() {
    for (input, expected) in [
        ("999999999999999900000", "999999999999999900000"),
        ("1000000000000000000000", "1e+21"),
        ("1.5e21", "1.5e+21"),
        ("0.000001", "0.000001"),
        ("0.0000001", "1e-7"),
        ("1.5E-7", "1.5e-7"),
        ("9007199254740993", "9007199254740992"),
        ("12345678901234567890", "12345678901234567000"),
        ("5e-324", "5e-324"),
        ("2.2250738585072014e-308", "2.2250738585072014e-308"),
        ("1.7976931348623157e308", "1.7976931348623157e+308"),
        ("1.0", "1"),
        ("-1.50", "-1.5"),
        ("1E2", "100"),
        ("0e0", "0"),
        ("0.0", "0"),
        ("1e-400", "0"),
        // Either side of where an integer stops being its own digits.
        ("4503599627370495.5", "4503599627370495.5"),
        ("4503599627370496", "4503599627370496"),
        ("4503599627370497", "4503599627370497"),
        ("9007199254740991", "9007199254740991"),
        ("-9007199254740991", "-9007199254740991"),
        ("9007199254740992", "9007199254740992"),
        ("9007199254740994", "9007199254740994"),
        ("1e15", "1000000000000000"),
        ("1e20", "100000000000000000000"),
        ("-1e20", "-100000000000000000000"),
        ("0.5", "0.5"),
        ("-0.5", "-0.5"),
        ("1.5", "1.5"),
        ("3e0", "3"),
        ("-7.0", "-7"),
    ] {
        assert_eq!(canonical(input), expected, "{input}");
    }
}

#[test]
fn strings_are_quoted_as_json_stringify_quotes_them() {
    // Every character below U+0020, spelled with its escape.
    let controls: String = (0..0x20_u8).map(char::from).collect();
    let escaped = (0..0x20_u8)
        .map(|unit| format!("\\u{unit:04X}"))
        .collect::<Vec<_>>()
        .concat();
    assert_eq!(
        canonical(&format!("\"{escaped}\"")),
        concat!(
            "\"\\u0000\\u0001\\u0002\\u0003\\u0004\\u0005\\u0006\\u0007",
            "\\b\\t\\n\\u000b\\f\\r\\u000e\\u000f",
            "\\u0010\\u0011\\u0012\\u0013\\u0014\\u0015\\u0016\\u0017",
            "\\u0018\\u0019\\u001a\\u001b\\u001c\\u001d\\u001e\\u001f\""
        )
    );
    assert_eq!(
        parse_canonical_json(&format!("\"{escaped}\"")).unwrap(),
        CanonicalJson::from(controls)
    );
    // Everything else is itself: the solidus, DEL, the C1 controls, the line
    // separators JSON.stringify leaves alone, and supplementary characters.
    let literal = "\"/\u{7f}\u{80}\u{9f}\u{2028}\u{2029}\u{1f600}\u{ffff}\"";
    assert_eq!(canonical(literal), literal);
    assert_eq!(
        canonical("\"\\/\\u007f\\u0080\\u009F\\u2028\\u2029\\uD83D\\uDE00\\uffff\""),
        literal
    );
    assert_eq!(canonical("\"\\\"\\\\\""), "\"\\\"\\\\\"");
}

#[test]
fn object_keys_sort_by_utf16_code_unit_not_by_utf8_byte() {
    // U+1F600 is the surrogate pair D83D DE00, which sorts below U+E000 and
    // U+FFFF by code unit and above them by UTF-8 byte or scalar value.
    assert_eq!(
        canonical("{\"\u{ffff}\":1,\"\u{1f600}\":2,\"\u{e000}\":3,\"\u{d7ff}\":4,\"z\":5}"),
        "{\"z\":5,\"\u{d7ff}\":4,\"\u{1f600}\":2,\"\u{e000}\":3,\"\u{ffff}\":1}"
    );
    // Not numeric order, which is how ECMAScript enumerates integer keys.
    assert_eq!(
        canonical("{\"1\":0,\"9\":0,\"10\":0,\"\":0}"),
        "{\"\":0,\"1\":0,\"10\":0,\"9\":0}"
    );
}

#[test]
fn whitespace_between_tokens_is_dropped_and_none_is_written() {
    assert_eq!(
        canonical(" \t\r\n{ \"b\" :\n[ 1 ,\t2 ] , \"a\" : { } } \n"),
        "{\"a\":{},\"b\":[1,2]}"
    );
    assert_eq!(canonical("\n[\n]\n"), "[]");
    // Whitespace inside a string is the string's own.
    assert_eq!(canonical("\" a  b \""), "\" a  b \"");
}

#[test]
fn a_proto_key_is_an_ordinary_key() {
    assert_eq!(
        canonical("{\"constructor\":1,\"__proto__\":{\"__proto__\":null},\"a\":2}"),
        "{\"__proto__\":{\"__proto__\":null},\"a\":2,\"constructor\":1}"
    );
    let parsed = parse_canonical_json("{\"__proto__\":7}").unwrap();
    let number = parsed
        .as_object()
        .and_then(|object| object.get("__proto__"))
        .and_then(CanonicalJson::as_number)
        .unwrap();
    assert!((number.get() - 7.0).abs() < f64::EPSILON);
}

#[test]
fn values_built_in_code_serialize_like_parsed_ones() {
    let object = CanonicalObject::from_entries(vec![
        ("z".into(), CanonicalJson::Null),
        (
            "\u{e000}".into(),
            CanonicalJson::Array(vec![CanonicalJson::from(true)]),
        ),
        ("\u{1f600}".into(), CanonicalJson::from(7)),
        ("a".into(), CanonicalJson::from("text")),
        ("b".into(), CanonicalJson::from("owned".to_owned())),
    ])
    .unwrap();
    let keys: Vec<&str> = object.entries().iter().map(|entry| &*entry.0).collect();
    assert_eq!(keys, ["a", "b", "z", "\u{1f600}", "\u{e000}"]);
    assert!(object.get("missing").is_none());
    let value = CanonicalJson::Object(object);
    let text = value.to_canonical_string();
    assert_eq!(
        text,
        "{\"a\":\"text\",\"b\":\"owned\",\"z\":null,\"\u{1f600}\":7,\"\u{e000}\":[true]}"
    );
    assert_eq!(parse_canonical_json(&text).unwrap(), value);

    let object = value.as_object().unwrap();
    assert_eq!(
        object.get("a").and_then(CanonicalJson::as_str),
        Some("text")
    );
    assert!(object.get("z").is_some_and(CanonicalJson::is_null));
    let seven = object.get("\u{1f600}").and_then(CanonicalJson::as_number);
    assert_eq!(seven, Some(CanonicalNumber::from(7)));
    let items = object.get("\u{e000}").and_then(CanonicalJson::as_array);
    assert_eq!(
        items
            .and_then(<[_]>::first)
            .and_then(CanonicalJson::as_bool),
        Some(true)
    );
    assert!(value.as_str().is_none() && value.as_array().is_none());
    assert!(value.as_bool().is_none() && value.as_number().is_none());
    assert!(CanonicalJson::Null.as_object().is_none());
}

#[test]
fn a_string_without_an_escape_is_borrowed_from_the_text() {
    use std::borrow::Cow;

    let text = "{\"plain\":\"\u{1f600} text\",\"esc\\u0061ped\":\"line\\nbreak\"}";
    let parsed = parse_canonical_json(text).unwrap();
    let entries = parsed.as_object().unwrap().entries();
    let borrowed = |cow: &Cow<'_, str>| matches!(cow, Cow::Borrowed(_));
    for (key, value) in entries {
        let CanonicalJson::String(value) = value else {
            panic!("expected a string");
        };
        // The escaped key and its escaped value are decoded copies.
        assert_eq!(borrowed(key), &**key == "plain");
        assert_eq!(borrowed(value), &**key == "plain");
    }
    assert_eq!(
        parsed.to_canonical_string(),
        "{\"escaped\":\"line\\nbreak\",\"plain\":\"\u{1f600} text\"}"
    );
}

#[test]
fn a_short_integer_reads_as_the_general_reader_reads_it() {
    for digits in [
        "0",
        "1",
        "7",
        "10",
        "999999999",
        "1000000000",
        "4294967295",
        "4294967296",
        "123456789012345",
        "999999999999999",
        "1000000000000000",
        "9007199254740993",
    ] {
        for sign in ["", "-"] {
            let text = format!("{sign}{digits}");
            let expected = text.parse::<f64>().unwrap();
            match parse_canonical_json(&text) {
                Ok(parsed) => {
                    let number = parsed.as_number().unwrap().get();
                    assert_eq!(number.to_bits(), expected.to_bits(), "{text}");
                }
                // Only negative zero is refused.
                Err(_) => assert_eq!(text, "-0"),
            }
        }
    }
}

#[test]
fn a_value_without_escapes_is_written_into_a_buffer_sized_once() {
    // Strings, literals, and containers are each counted to within a byte, so
    // the buffer is sized once and never regrows.
    let text = "{\"a\":[\"text\",null,true,false],\"b\":{\"\u{1f600}\":\"\u{e4}\"},\"c\":[]}";
    let value = parse_canonical_json(text).unwrap();
    let written = value.to_canonical_string();
    assert_eq!(written, text);
    assert!(written.capacity() >= written.len());
    assert!(written.capacity() <= written.len() + 16);
}
