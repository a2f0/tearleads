//! Canonical decomposition (Unicode NFD) for search folding.
//!
//! [`UnicodeNormalization::nfd`] gives the same characters, and the tests hold
//! this module to it. It is not used because its iterator stores which form it
//! produces and checks that at run time, so linking it links the NFKD tables
//! too: 30 KB of gzipped WebAssembly that NFD never reads.
//!
//! [`UnicodeNormalization::nfd`]: unicode_normalization::UnicodeNormalization::nfd

use tearleads_core::canonical::sort_stable_by_key;
use unicode_normalization::char::{canonical_combining_class, decompose_canonical};

/// Calls `emit` with each character of the NFD form of `ch`.
pub(super) fn decompose_char(ch: char, emit: impl FnMut(char)) {
    decompose_canonical(ch, emit);
}

/// Returns the characters of the NFD form of `text`.
pub(super) fn decompose_text(text: &str) -> Vec<char> {
    let mut parts = Vec::with_capacity(text.len());
    for ch in text.chars() {
        decompose_char(ch, |part| {
            parts.push((canonical_combining_class(part), part));
        });
    }
    // Canonical ordering: a run of combining marks is sorted by class, and a
    // character of class zero ends the run.
    for marks in parts.chunk_by_mut(|left, right| left.0 != 0 && right.0 != 0) {
        sort_stable_by_key(marks, |part| part.0);
    }
    parts.into_iter().map(|part| part.1).collect()
}

#[cfg(test)]
mod tests {
    use unicode_normalization::UnicodeNormalization as _;

    use super::{decompose_char, decompose_text};

    fn assert_matches_crate(text: &str) {
        let expected: Vec<char> = text.nfd().collect();
        assert_eq!(decompose_text(text), expected, "{text:?}");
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
}
