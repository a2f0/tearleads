use unicode_normalization::UnicodeNormalization as _;
use unicode_normalization::char::canonical_combining_class;

use super::classes::combining_class;
use super::{STEP_COUNT, STEPS, decompose_char, decompose_text};

/// Marks of several classes, two of one class, and one of class zero, which
/// ends a run of marks.
const MARKS: [char; 7] = [
    '\u{301}', '\u{300}', '\u{323}', '\u{31b}', '\u{345}', '\u{5b0}', '\u{34f}',
];

fn assert_matches_crate(text: &str) {
    let expected: Vec<char> = text.nfd().collect();
    assert_eq!(decompose_text(text), expected, "{text:?}");
}

/// Every character that has a decomposition or a combining class.
fn affected_characters() -> Vec<char> {
    ('\0'..=char::MAX)
        .filter(|&ch| canonical_combining_class(ch) != 0 || !core::iter::once(ch).nfd().eq([ch]))
        .collect()
}

/// Calls `visit` with every order of `items`.
fn for_each_order(items: &mut [char], fixed: usize, visit: &mut impl FnMut(&[char])) {
    if fixed == items.len() {
        return visit(items);
    }
    for next in fixed..items.len() {
        items.swap(fixed, next);
        for_each_order(items, fixed + 1, visit);
        items.swap(fixed, next);
    }
}

#[test]
fn the_tables_follow_the_unicode_version_of_the_crate() {
    assert_eq!(unicode_normalization::UNICODE_VERSION, (18, 0, 0));
}

#[test]
fn the_steps_are_sorted() {
    assert_eq!(STEPS.len(), STEP_COUNT);
    assert!(STEPS.is_sorted_by(|left, right| left.0 < right.0));
}

#[test]
fn every_scalar_value_decomposes_as_the_crate_does() {
    let mut parts = Vec::new();
    for ch in '\0'..=char::MAX {
        parts.clear();
        decompose_char(ch, |part| parts.push(part));
        assert!(
            core::iter::once(ch).nfd().eq(parts.iter().copied()),
            "{ch:?}"
        );
        assert_eq!(
            combining_class(ch),
            u32::from(canonical_combining_class(ch)),
            "{ch:?}"
        );
    }
}

#[test]
fn combining_marks_are_put_in_canonical_order() {
    // Dot below (220) sorts before acute (230), in every input order.
    assert_eq!(
        decompose_text("e\u{301}\u{323}"),
        ['e', '\u{323}', '\u{301}']
    );
    assert_matches_crate("\u{1e69}\u{307}\u{323} \u{301}\u{323}");
    // Marks of one class keep their order, and a starter ends a run.
    assert_matches_crate("a\u{301}\u{300}\u{323}\u{34f}\u{301}\u{323}b");
    // Spacing marks, which folding keeps, are ordered too.
    assert_matches_crate("\u{302e}\u{16ff0}\u{1d165}\u{1d16d}\u{1d166}");
}

#[test]
fn marks_in_every_order_match_the_crate() {
    // No letter, a plain one, one that decomposes twice, and a syllable.
    for letter in ["", "a", "\u{1ec7}", "\u{ac01}"] {
        for_each_order(&mut MARKS.clone(), 0, &mut |marks| {
            let marks: String = marks.iter().collect();
            assert_matches_crate(&format!("{letter}{marks}"));
        });
    }
}

#[test]
fn every_affected_character_matches_the_crate_between_marks() {
    let affected = affected_characters();
    assert!(affected.len() > 14_000, "{}", affected.len());
    for ch in affected {
        for [first, second] in [['\u{323}', '\u{301}'], ['\u{345}', '\u{5b0}']] {
            assert_matches_crate(&format!("{first}{ch}{second}{first}"));
            assert_matches_crate(&format!("{second}{ch}{first}{second}"));
        }
    }
}

#[test]
fn random_text_matches_the_crate() {
    let affected = affected_characters();
    let mut state = 0x2545_f491_4f6c_dd1d_u64;
    let mut below = |limit: usize| {
        // Xorshift: the same texts in every run.
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        usize::try_from(state >> 33).unwrap() % limit
    };
    for _ in 0..20_000 {
        let length = below(12);
        let text: String = (0..length)
            .map(|_| match below(4) {
                0 => MARKS[below(MARKS.len())],
                1 => char::from(b' ' + u8::try_from(below(95)).unwrap()),
                2 => char::from_u32(u32::try_from(below(0x11_0000)).unwrap()).unwrap_or('\u{1100}'),
                _ => affected[below(affected.len())],
            })
            .collect();
        assert_matches_crate(&text);
    }
}

#[test]
fn mixed_text_decomposes_as_the_crate_does() {
    for text in [
        "",
        "plain ascii",
        "Résumé Ångström",
        "한국어 각",
        "ệ\u{f900}🎉",
    ] {
        assert_matches_crate(text);
    }
}
