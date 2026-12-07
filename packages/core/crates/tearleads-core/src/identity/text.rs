//! Seed phrase text handling.
//!
//! A phrase is read the way it was before the core owned it, so every phrase
//! that derived an identity still derives the same one: the text is
//! lowercased with the default Unicode mapping, split on ECMAScript
//! whitespace, and each word is compared with the wordlist after NFKD. A
//! phrase typed with fullwidth letters therefore still matches.

use zeroize::Zeroizing;

use super::compat::ascii_lowercase_letters;
use super::wordlist::{MAX_WORD_BYTES, position_of};

/// ECMAScript `WhiteSpace` and `LineTerminator`: what `\s` matches and
/// `String.prototype.trim` removes.
const fn is_ecmascript_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// Lowercases `seed_phrase` as ECMAScript `toLowerCase` does.
pub(super) fn lowercase(seed_phrase: &str) -> Zeroizing<String> {
    Zeroizing::new(seed_phrase.to_lowercase())
}

/// The whitespace-separated words of an already lowercased phrase.
pub(super) fn words(lowercased: &str) -> impl Iterator<Item = &str> {
    lowercased
        .split(is_ecmascript_whitespace)
        .filter(|word| !word.is_empty())
}

/// Joins the words of an already lowercased phrase with single spaces.
pub(super) fn join_words(lowercased: &str) -> Zeroizing<String> {
    let mut joined = Zeroizing::new(String::with_capacity(lowercased.len()));
    for word in words(lowercased) {
        if !joined.is_empty() {
            joined.push(' ');
        }
        joined.push_str(word);
    }
    joined
}

/// The wordlist position of a lowercased word, compared after NFKD.
pub(super) fn word_index(word: &str) -> Option<u16> {
    let mut folded = Zeroizing::new([0u8; MAX_WORD_BYTES]);
    let mut length = 0usize;
    for c in word.chars() {
        for &letter in ascii_lowercase_letters(c)? {
            *folded.get_mut(length)? = letter;
            length += 1;
        }
    }
    position_of(folded.get(..length)?)
}
