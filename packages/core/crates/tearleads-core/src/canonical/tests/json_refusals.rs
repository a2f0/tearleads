//! What canonical JSON refuses, each decided on purpose.

use super::refusal_message;
use crate::canonical::{
    CanonicalJson, CanonicalNumber, CanonicalObject, MAX_CANONICAL_JSON_DEPTH, canonicalize_json,
};
use crate::verification::KeyingVerificationCode;

#[test]
fn text_that_is_not_one_json_value_is_refused() {
    for text in [
        "",
        " ",
        "{",
        "}",
        "[",
        "]",
        "[1,]",
        "[,1]",
        "[1 2]",
        "{\"a\":}",
        "{\"a\"}",
        "{\"a\":1,}",
        "{,}",
        "{a:1}",
        "{1:1}",
        "'a'",
        "\"a",
        "\"a\\\"",
        "tru",
        "True",
        "nul",
        "undefined",
        "NaN",
        "Infinity",
        "-Infinity",
        "-",
        "+1",
        "1.",
        ".5",
        "1.e2",
        "1e",
        "1e+",
        "\"\\x41\"",
        "\"\\u12\"",
        "\"\\u12g4\"",
        "\"\\u+123\"",
        "\"\\a\"",
        "\"\\\"",
        // An unescaped control character inside a string.
        "\"a\nb\"",
        "\"a\tb\"",
        "\"\u{0}\"",
        "\"\u{1f}\"",
        // Whitespace JSON does not have, a byte order mark, and a comment.
        "\u{c}1",
        "\u{b}1",
        "\u{a0}1",
        "\u{2028}1",
        "\u{feff}1",
        "/* one */ 1",
    ] {
        let message = refusal_message(text);
        assert!(
            message.starts_with("canonical JSON is malformed at byte "),
            "{text:?}: {message}"
        );
    }
}

#[test]
fn input_after_the_value_is_refused() {
    for (text, at) in [
        ("1 2", 2),
        ("{} x", 3),
        ("[],", 2),
        ("nullx", 4),
        ("\"a\"\"b\"", 3),
        ("{}{}", 2),
        ("1\u{0}", 1),
        ("true false", 5),
        // A leading zero ends the number, as does anything JSON has no
        // spelling for.
        ("01", 1),
        ("0x10", 1),
        ("1_000", 1),
        ("1\u{feff}", 1),
        ("1 // one", 2),
    ] {
        assert_eq!(
            refusal_message(text),
            format!("canonical JSON has trailing input at byte {at}"),
            "{text:?}"
        );
    }
}

#[test]
fn a_repeated_key_is_refused_however_it_is_spelled() {
    for text in [
        "{\"a\":1,\"a\":1}",
        "{\"a\":1,\"b\":2,\"a\":3}",
        "{\"a\":1,\"\\u0061\":2}",
        "{\"\u{1f600}\":1,\"\\ud83d\\ude00\":2}",
        "{\"__proto__\":1,\"__proto__\":2}",
        "[{\"x\":{\"k\":1,\"k\":2}}]",
        "{\"\":1,\"\":2}",
    ] {
        assert_eq!(
            refusal_message(text),
            "canonical JSON repeats a property name",
            "{text}"
        );
    }
    // The same key in different objects is not a repeat.
    assert!(canonicalize_json("[{\"a\":1},{\"a\":1}]").is_ok());
    assert_eq!(
        CanonicalObject::from_entries(vec![
            ("k".into(), CanonicalJson::Null),
            ("k".into(), CanonicalJson::Bool(true)),
        ])
        .unwrap_err()
        .code,
        KeyingVerificationCode::InvalidShape
    );
}

#[test]
fn a_lone_surrogate_escape_is_refused() {
    for text in [
        "\"\\ud800\"",
        "\"\\udbff\"",
        "\"\\udc00\"",
        "\"\\udfff\"",
        "\"\\ude00\\ud83d\"",
        "\"\\ud83d\\u0041\"",
        "\"\\ud83dx\"",
        "\"\\ud83d\\n\"",
        "\"\\ud83d\\ud83d\\ude00\"",
        "{\"\\ud800\":1}",
        "[[\"a\\udc00b\"]]",
    ] {
        assert_eq!(
            refusal_message(text),
            "canonical JSON must be well-formed Unicode",
            "{text}"
        );
    }
}

#[test]
fn negative_zero_and_numbers_that_are_not_finite_are_refused() {
    for text in [
        "-0",
        "-0.0",
        "-0e0",
        "-0E-5",
        "[-0]",
        "{\"a\":-0.000}",
        "-1e-400",
    ] {
        assert_eq!(
            refusal_message(text),
            "canonical JSON contains negative zero",
            "{text}"
        );
    }
    for text in ["1e309", "-1e309", "1e999999999999999999999", "[1.8e308]"] {
        assert_eq!(
            refusal_message(text),
            "canonical JSON contains a non-finite number",
            "{text}"
        );
    }
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.0] {
        assert_eq!(
            CanonicalNumber::new(value).unwrap_err().code,
            KeyingVerificationCode::InvalidShape
        );
    }
    assert!(CanonicalNumber::new(0.0).is_ok());
    assert!(CanonicalNumber::new(f64::MIN_POSITIVE).is_ok());
}

#[test]
fn nesting_is_bounded_at_the_depth_limit() {
    assert_eq!(MAX_CANONICAL_JSON_DEPTH, 128);
    let too_deep = "canonical JSON nests more than 128 levels deep";
    for (open, close) in [("[", "]"), ("{\"a\":", "}"), ("[{\"a\":", "}]")] {
        // The innermost value of the object forms is a scalar, at depth 0.
        let scalar = if open == "[" { "" } else { "1" };
        let levels = if open.starts_with("[{") { 2 } else { 1 };
        let at_limit = MAX_CANONICAL_JSON_DEPTH / levels;
        let build = |count: usize| format!("{}{scalar}{}", open.repeat(count), close.repeat(count));
        assert!(canonicalize_json(&build(at_limit)).is_ok(), "{open}");
        assert_eq!(refusal_message(&build(at_limit + 1)), too_deep, "{open}");
    }
    // Far past the limit the reader still refuses instead of recursing.
    let balanced = format!("{}{}", "[".repeat(200_000), "]".repeat(200_000));
    assert_eq!(refusal_message(&balanced), too_deep);
    assert_eq!(refusal_message(&"[".repeat(200_000)), too_deep);
    assert_eq!(refusal_message(&"{\"a\":".repeat(200_000)), too_deep);
    // Width is not depth.
    let wide = format!("[{}1]", "[[]],".repeat(10_000));
    assert!(canonicalize_json(&wide).is_ok());
}
