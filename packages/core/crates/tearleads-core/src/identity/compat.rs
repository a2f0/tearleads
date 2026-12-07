//! The compatibility forms of the ASCII lowercase letters.
//!
//! BIP-39 compares a mnemonic's words after Unicode NFKD, and phrases were
//! read that way before the core owned them: `U+FF41` (fullwidth `a`) is `a`,
//! and `U+FB01` (the `fi` ligature) is `fi`. English words are spelled in
//! ASCII lowercase letters only, so the one fact a reader needs from NFKD is
//! which code points decompose to nothing but those letters. The tables below
//! hold all of them, which costs far less WebAssembly than full normalization
//! data. They follow Unicode 18.0, and a test checks every Unicode scalar
//! value against the `unicode-normalization` crate.
//!
//! Decompositions of assigned code points never change, so a later Unicode
//! version can only add entries: a word that matched keeps matching.

const ALPHABET: &[u8; 26] = b"abcdefghijklmnopqrstuvwxyz";

/// Runs of consecutive code points whose NFKD forms are consecutive single
/// letters: the first and last code point, and the first one's letter.
#[rustfmt::skip]
const LETTER_RUNS: &[(u32, u32, u8)] = &[
    (0x00AA, 0x00AA, b'a'),
    (0x00BA, 0x00BA, b'o'),
    (0x017F, 0x017F, b's'),
    (0x02B0, 0x02B0, b'h'),
    (0x02B2, 0x02B2, b'j'),
    (0x02B3, 0x02B3, b'r'),
    (0x02B7, 0x02B7, b'w'),
    (0x02B8, 0x02B8, b'y'),
    (0x02E1, 0x02E1, b'l'),
    (0x02E2, 0x02E2, b's'),
    (0x02E3, 0x02E3, b'x'),
    (0x1D43, 0x1D43, b'a'),
    (0x1D47, 0x1D47, b'b'),
    (0x1D48, 0x1D49, b'd'),
    (0x1D4D, 0x1D4D, b'g'),
    (0x1D4F, 0x1D4F, b'k'),
    (0x1D50, 0x1D50, b'm'),
    (0x1D52, 0x1D52, b'o'),
    (0x1D56, 0x1D56, b'p'),
    (0x1D57, 0x1D58, b't'),
    (0x1D5B, 0x1D5B, b'v'),
    (0x1D62, 0x1D62, b'i'),
    (0x1D63, 0x1D63, b'r'),
    (0x1D64, 0x1D65, b'u'),
    (0x1D9C, 0x1D9C, b'c'),
    (0x1DA0, 0x1DA0, b'f'),
    (0x1DBB, 0x1DBB, b'z'),
    (0x2071, 0x2071, b'i'),
    (0x207F, 0x207F, b'n'),
    (0x2090, 0x2090, b'a'),
    (0x2091, 0x2091, b'e'),
    (0x2092, 0x2092, b'o'),
    (0x2093, 0x2093, b'x'),
    (0x2095, 0x2095, b'h'),
    (0x2096, 0x2099, b'k'),
    (0x209A, 0x209A, b'p'),
    (0x209B, 0x209C, b's'),
    (0x209D, 0x209D, b'w'),
    (0x209E, 0x209F, b'y'),
    (0x210A, 0x210A, b'g'),
    (0x210E, 0x210E, b'h'),
    (0x2113, 0x2113, b'l'),
    (0x212F, 0x212F, b'e'),
    (0x2134, 0x2134, b'o'),
    (0x2139, 0x2139, b'i'),
    (0x2146, 0x2147, b'd'),
    (0x2148, 0x2149, b'i'),
    (0x2170, 0x2170, b'i'),
    (0x2174, 0x2174, b'v'),
    (0x2179, 0x2179, b'x'),
    (0x217C, 0x217C, b'l'),
    (0x217D, 0x217E, b'c'),
    (0x217F, 0x217F, b'm'),
    (0x24D0, 0x24E9, b'a'),
    (0x2C7C, 0x2C7C, b'j'),
    (0xFF41, 0xFF5A, b'a'),
    (0x107A5, 0x107A5, b'q'),
    (0x1D41A, 0x1D433, b'a'),
    (0x1D44E, 0x1D454, b'a'),
    (0x1D456, 0x1D467, b'i'),
    (0x1D482, 0x1D49B, b'a'),
    (0x1D4B6, 0x1D4B9, b'a'),
    (0x1D4BB, 0x1D4BB, b'f'),
    (0x1D4BD, 0x1D4C3, b'h'),
    (0x1D4C5, 0x1D4CF, b'p'),
    (0x1D4EA, 0x1D503, b'a'),
    (0x1D51E, 0x1D537, b'a'),
    (0x1D552, 0x1D56B, b'a'),
    (0x1D586, 0x1D59F, b'a'),
    (0x1D5BA, 0x1D5D3, b'a'),
    (0x1D5EE, 0x1D607, b'a'),
    (0x1D622, 0x1D63B, b'a'),
    (0x1D656, 0x1D66F, b'a'),
    (0x1D68A, 0x1D6A3, b'a'),
];

/// Code points whose NFKD form is two or more letters.
#[rustfmt::skip]
const LETTER_SEQUENCES: &[(u32, &str)] = &[
    (0x0133, "ij"),
    (0x01C9, "lj"),
    (0x01CC, "nj"),
    (0x01F3, "dz"),
    (0x2171, "ii"),
    (0x2172, "iii"),
    (0x2173, "iv"),
    (0x2175, "vi"),
    (0x2176, "vii"),
    (0x2177, "viii"),
    (0x2178, "ix"),
    (0x217A, "xi"),
    (0x217B, "xii"),
    (0x32CD, "erg"),
    (0x3372, "da"),
    (0x3374, "bar"),
    (0x3376, "pc"),
    (0x3377, "dm"),
    (0x3388, "cal"),
    (0x3389, "kcal"),
    (0x338E, "mg"),
    (0x338F, "kg"),
    (0x3396, "ml"),
    (0x3397, "dl"),
    (0x3398, "kl"),
    (0x3399, "fm"),
    (0x339A, "nm"),
    (0x339C, "mm"),
    (0x339D, "cm"),
    (0x339E, "km"),
    (0x33AD, "rad"),
    (0x33B0, "ps"),
    (0x33B1, "ns"),
    (0x33B3, "ms"),
    (0x33C4, "cc"),
    (0x33C5, "cd"),
    (0x33CA, "ha"),
    (0x33CC, "in"),
    (0x33CF, "kt"),
    (0x33D0, "lm"),
    (0x33D1, "ln"),
    (0x33D2, "log"),
    (0x33D3, "lx"),
    (0x33D4, "mb"),
    (0x33D5, "mil"),
    (0x33D6, "mol"),
    (0x33DB, "sr"),
    (0x33FF, "gal"),
    (0xFB00, "ff"),
    (0xFB01, "fi"),
    (0xFB02, "fl"),
    (0xFB03, "ffi"),
    (0xFB04, "ffl"),
    (0xFB05, "st"),
    (0xFB06, "st"),
];

/// The letter `offset` places after `first_letter`, as a one-byte slice.
fn letter_after(first_letter: u8, offset: u32) -> Option<&'static [u8]> {
    let index = u32::from(first_letter.checked_sub(b'a')?).checked_add(offset)?;
    let index = usize::try_from(index).ok()?;
    ALPHABET.get(index..=index)
}

/// The ASCII lowercase letters that are the whole NFKD form of `c`, or `None`
/// when its form holds anything else.
pub(super) fn ascii_lowercase_letters(c: char) -> Option<&'static [u8]> {
    if c.is_ascii() {
        let byte = u8::try_from(c).ok()?;
        return letter_after(byte, 0);
    }

    let code = u32::from(c);
    let run = LETTER_RUNS.partition_point(|&(_, last, _)| last < code);
    if let Some(&(first, _, first_letter)) = LETTER_RUNS.get(run)
        && let Some(offset) = code.checked_sub(first)
    {
        return letter_after(first_letter, offset);
    }

    let sequence = LETTER_SEQUENCES
        .binary_search_by_key(&code, |&(code_point, _)| code_point)
        .ok()?;
    LETTER_SEQUENCES
        .get(sequence)
        .map(|&(_, letters)| letters.as_bytes())
}

#[cfg(test)]
mod tests {
    use unicode_normalization::UnicodeNormalization as _;

    use super::*;

    #[test]
    fn tables_are_sorted_and_hold_only_letters() {
        assert!(LETTER_RUNS.windows(2).all(|pair| pair[0].1 < pair[1].0));
        for &(first, last, first_letter) in LETTER_RUNS {
            assert!(first <= last && first > 0x7f);
            assert!(first_letter.is_ascii_lowercase());
            assert!(u32::from(first_letter) + (last - first) <= u32::from(b'z'));
        }
        assert!(
            LETTER_SEQUENCES
                .windows(2)
                .all(|pair| pair[0].0 < pair[1].0)
        );
        for &(code_point, letters) in LETTER_SEQUENCES {
            assert!(code_point > 0x7f);
            assert!(letters.len() > 1 && letters.bytes().all(|byte| byte.is_ascii_lowercase()));
        }
    }

    #[test]
    fn every_scalar_value_folds_exactly_as_nfkd_does() {
        let mut matched = 0;
        for c in '\0'..=char::MAX {
            let nfkd: String = core::iter::once(c).nfkd().collect();
            let expected = (!nfkd.is_empty() && nfkd.bytes().all(|byte| byte.is_ascii_lowercase()))
                .then_some(nfkd);
            let folded = ascii_lowercase_letters(c)
                .map(|letters| String::from_utf8(letters.to_vec()).unwrap());
            assert_eq!(folded, expected, "U+{:04X}", u32::from(c));
            matched += usize::from(expected.is_some());
        }
        // The 26 letters themselves and their compatibility forms.
        assert_eq!(matched, 26 + 507);
    }
}
