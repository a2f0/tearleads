//! The BIP-39 English wordlist: 2048 lowercase ASCII words in sorted order.
//!
//! A word's position is its 11-bit value. The words are stored as fixed-width
//! records, so the table needs no pointers and its order is the words' order.
//! Written one word per line, the list is byte-identical to the reference
//! `english.txt` (SHA-256
//! `2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda`), which
//! a test pins.

mod english;

use zeroize::Zeroizing;

use self::english::{RECORD_BYTES, RECORDS};

/// Number of words in a BIP-39 wordlist.
#[cfg(test)]
pub(super) const WORDLIST_WORDS: usize = RECORDS.len() / RECORD_BYTES;
/// Longest word in the English wordlist, in bytes.
pub(super) const MAX_WORD_BYTES: usize = RECORD_BYTES - 1;

const PADDING: u8 = b' ';

fn records() -> &'static [[u8; RECORD_BYTES]] {
    let (records, _) = RECORDS.as_chunks::<RECORD_BYTES>();
    records
}

/// The word at `index`, or `None` past the end of the list.
pub(super) fn word_at(index: usize) -> Option<&'static str> {
    let record = records().get(index)?;
    let length = record.iter().position(|&byte| byte == PADDING)?;
    core::str::from_utf8(record.get(..length)?).ok()
}

/// The position of `word`, which must be spelled in ASCII lowercase letters.
pub(super) fn position_of(word: &[u8]) -> Option<u16> {
    if word.len() > MAX_WORD_BYTES || !word.iter().all(u8::is_ascii_lowercase) {
        return None;
    }
    let mut record = Zeroizing::new([PADDING; RECORD_BYTES]);
    for (slot, &byte) in record.iter_mut().zip(word) {
        *slot = byte;
    }
    let index = records().binary_search(&*record).ok()?;
    u16::try_from(index).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encode_lower_hex;
    use crate::hash::sha256_bytes;

    #[test]
    fn english_wordlist_is_the_bip39_reference_list() {
        assert_eq!(WORDLIST_WORDS, 2048);
        assert_eq!(records().len(), WORDLIST_WORDS);
        let mut text = String::new();
        for index in 0..WORDLIST_WORDS {
            text.push_str(word_at(index).unwrap());
            text.push('\n');
        }
        assert_eq!(
            encode_lower_hex(&sha256_bytes(text.as_bytes())),
            "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda"
        );
        assert!(word_at(WORDLIST_WORDS).is_none());
    }

    #[test]
    fn every_record_is_a_word_then_padding() {
        for record in records() {
            let length = record.iter().position(|&byte| byte == PADDING).unwrap();
            assert!((3..=MAX_WORD_BYTES).contains(&length));
            assert!(record[..length].iter().all(u8::is_ascii_lowercase));
            assert!(record[length..].iter().all(|&byte| byte == PADDING));
        }
    }

    #[test]
    fn every_word_has_one_position_and_nothing_else_does() {
        assert!(records().windows(2).all(|pair| pair[0] < pair[1]));
        for index in 0..WORDLIST_WORDS {
            let word = word_at(index).unwrap();
            assert_eq!(position_of(word.as_bytes()), u16::try_from(index).ok());
        }

        for missing in [
            &b""[..],
            b"a",
            b"abando",
            b"abandonn",
            b"abandonab",
            b"zooo",
            b"Zoo",
            b"zo-",
            // Padding is not part of a word.
            b"able ",
            b"able    ",
            b"able     ",
            b"         ",
            b"able\0",
        ] {
            assert_eq!(position_of(missing), None, "{missing:?}");
        }
    }
}
