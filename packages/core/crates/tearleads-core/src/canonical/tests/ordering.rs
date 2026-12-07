//! Canonical string order against the order ECMAScript sorted the same strings.

use core::cmp::Ordering;

use super::vector_rows;
use crate::canonical::{CanonicalJson, compare_canonical_strings, parse_canonical_json};

const ORDERING_VECTORS: &str = include_str!("../vectors/ordering.tsv");

/// The vector strings, ascending as the TypeScript comparator sorted them.
fn ascending() -> Vec<String> {
    vector_rows(ORDERING_VECTORS)
        .iter()
        .map(|row| match row.as_slice() {
            [literal] => match parse_canonical_json(literal).unwrap() {
                CanonicalJson::String(text) => text.into_owned(),
                other => panic!("expected a string literal, got {other:?}"),
            },
            _ => panic!("malformed vector row {row:?}"),
        })
        .collect()
}

#[test]
fn strings_compare_as_the_typescript_comparator_ordered_them() {
    let ascending = ascending();
    assert_eq!(ascending.len(), 50);
    for (left_index, left) in ascending.iter().enumerate() {
        for (right_index, right) in ascending.iter().enumerate() {
            assert_eq!(
                compare_canonical_strings(left, right),
                left_index.cmp(&right_index),
                "{left:?} against {right:?}"
            );
        }
    }
}

#[test]
fn the_order_is_utf16_code_unit_order() {
    let ascending = ascending();
    let mut differs_from_str_order = 0;
    for left in &ascending {
        for right in &ascending {
            let by_code_unit = left.encode_utf16().cmp(right.encode_utf16());
            assert_eq!(compare_canonical_strings(left, right), by_code_unit);
            if by_code_unit != left.cmp(right) {
                differs_from_str_order += 1;
            }
        }
    }
    // The vectors exercise the pairs UTF-8 byte order gets wrong.
    assert!(differs_from_str_order > 0);
}

#[test]
fn supplementary_characters_sort_below_the_top_of_the_basic_plane() {
    for (left, right) in [
        ("\u{10000}", "\u{e000}"),
        ("\u{10ffff}", "\u{e000}"),
        ("\u{10ffff}", "\u{ffff}"),
        ("\u{1f600}", "\u{ff5e}"),
        ("a\u{1f600}", "a\u{e000}"),
        ("\u{d7ff}", "\u{10000}"),
        ("\u{10000}", "\u{10001}"),
        ("\u{10000}", "\u{10000}\u{0}"),
        ("", "\u{0}"),
        ("a", "aa"),
    ] {
        assert_eq!(compare_canonical_strings(left, right), Ordering::Less);
        assert_eq!(compare_canonical_strings(right, left), Ordering::Greater);
        assert_eq!(compare_canonical_strings(left, left), Ordering::Equal);
    }
    // UTF-8 byte order, which `str` uses, has the first pairs the other way.
    assert!("\u{10000}" > "\u{e000}");
}

#[test]
fn sorting_with_the_comparator_restores_the_typescript_order() {
    let ascending = ascending();
    let mut shuffled: Vec<String> = ascending.iter().rev().cloned().collect();
    shuffled.rotate_left(17);
    shuffled.sort_by(|left, right| compare_canonical_strings(left, right));
    assert_eq!(shuffled, ascending);
}
