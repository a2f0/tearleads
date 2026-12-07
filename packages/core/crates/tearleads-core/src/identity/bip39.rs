//! BIP-39 framing of 256 bits of entropy as 24 words of 11 bits each.
//!
//! The 264 framed bits are the entropy followed by its checksum: the first
//! `ENT / 32 = 8` bits of `SHA-256(entropy)`.

use zeroize::{Zeroize as _, Zeroizing};

use super::wordlist::{MAX_WORD_BYTES, word_at};
use crate::hash::sha256_bytes;

/// Entropy bytes behind a 24-word phrase.
pub(super) const ENTROPY_BYTES: usize = 32;
/// Words in a phrase over [`ENTROPY_BYTES`] of entropy.
pub(super) const WORD_COUNT: usize = 24;

const WORD_BITS: u32 = 11;
const WORD_MASK: u32 = (1 << WORD_BITS) - 1;
/// The entropy followed by its one-byte checksum.
const FRAMED_BYTES: usize = ENTROPY_BYTES + 1;

fn checksum(entropy: &[u8; ENTROPY_BYTES]) -> u8 {
    let digest = Zeroizing::new(sha256_bytes(entropy));
    let [first, ..] = *digest;
    first
}

/// Encodes `entropy` as 24 English words joined by single spaces, or `None`
/// if a word index falls outside the wordlist, which no entropy can cause.
pub(super) fn encode(entropy: &[u8; ENTROPY_BYTES]) -> Option<Zeroizing<String>> {
    let mut phrase = Zeroizing::new(String::with_capacity(
        WORD_COUNT.saturating_mul(MAX_WORD_BYTES + 1),
    ));
    let framed = entropy
        .iter()
        .copied()
        .chain(core::iter::once(checksum(entropy)));
    // Holds at most 18 bits: up to 10 left over plus the next byte.
    let mut carry: u32 = 0;
    let mut bits: u32 = 0;
    for byte in framed {
        carry = (carry << 8) | u32::from(byte);
        bits += 8;
        if bits >= WORD_BITS {
            bits -= WORD_BITS;
            let word = usize::try_from((carry >> bits) & WORD_MASK)
                .ok()
                .and_then(word_at);
            carry &= (1 << bits) - 1;
            let Some(word) = word else {
                carry.zeroize();
                return None;
            };
            if !phrase.is_empty() {
                phrase.push(' ');
            }
            phrase.push_str(word);
        }
    }
    carry.zeroize();
    Some(phrase)
}

/// Decodes 24 wordlist positions into their entropy, or `None` when a
/// position is not below 2048 or the checksum does not match.
pub(super) fn decode(indices: &[u16; WORD_COUNT]) -> Option<Zeroizing<[u8; ENTROPY_BYTES]>> {
    let mut framed = Zeroizing::new([0u8; FRAMED_BYTES]);
    let mut slots = framed.iter_mut();
    // Holds at most 18 bits: up to 7 left over plus the next word.
    let mut carry: u32 = 0;
    let mut bits: u32 = 0;
    for &index in indices {
        let index = u32::from(index);
        if index > WORD_MASK {
            carry.zeroize();
            return None;
        }
        carry = (carry << WORD_BITS) | index;
        bits += WORD_BITS;
        while bits >= 8 {
            bits -= 8;
            let [.., low] = (carry >> bits).to_be_bytes();
            if let Some(slot) = slots.next() {
                *slot = low;
            }
        }
        carry &= (1 << bits) - 1;
    }
    carry.zeroize();

    let (entropy, rest) = framed.split_first_chunk::<ENTROPY_BYTES>()?;
    if rest.first().copied() != Some(checksum(entropy)) {
        return None;
    }
    Some(Zeroizing::new(*entropy))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::wordlist::{WORDLIST_WORDS, position_of};

    #[test]
    fn every_word_position_round_trips() {
        // 24 positions per phrase cover the wordlist in 86 phrases; the
        // checksum is skipped by decoding into a frame and re-encoding it.
        for start in (0..WORDLIST_WORDS).step_by(WORD_COUNT) {
            let mut entropy = [0u8; ENTROPY_BYTES];
            let mut bit = 0usize;
            for offset in 0..WORD_COUNT {
                let index = (start + offset) % WORDLIST_WORDS;
                for shift in (0..WORD_BITS).rev() {
                    if bit < ENTROPY_BYTES * 8 && (index >> shift) & 1 == 1 {
                        entropy[bit / 8] |= 0x80 >> (bit % 8);
                    }
                    bit += 1;
                }
            }
            let phrase = encode(&entropy).unwrap();
            let words: Vec<&str> = phrase.split(' ').collect();
            assert_eq!(words.len(), WORD_COUNT);
            let mut indices = [0u16; WORD_COUNT];
            for (slot, word) in indices.iter_mut().zip(&words) {
                *slot = position_of(word.as_bytes()).unwrap();
            }
            // The first 23 words hold entropy bits only.
            for (offset, &index) in indices.iter().enumerate().take(WORD_COUNT - 1) {
                assert_eq!(usize::from(index), (start + offset) % WORDLIST_WORDS);
            }
            assert_eq!(*decode(&indices).unwrap(), entropy);
        }
    }

    #[test]
    fn decode_refuses_a_position_outside_the_wordlist() {
        // Masked to 11 bits, 2048 would read as `abandon` and pass.
        let phrase = encode(&[0u8; ENTROPY_BYTES]).unwrap();
        let mut indices = [0u16; WORD_COUNT];
        for (slot, word) in indices.iter_mut().zip(phrase.split(' ')) {
            *slot = position_of(word.as_bytes()).unwrap();
        }
        assert_eq!(*decode(&indices).unwrap(), [0u8; ENTROPY_BYTES]);

        for position in 0..WORD_COUNT - 1 {
            for outside in [2048u16, 4096, u16::MAX - 2047] {
                let mut changed = indices;
                changed[position] = outside;
                assert!(decode(&changed).is_none(), "position {position}");
            }
        }
    }

    #[test]
    fn decode_refuses_every_single_bit_change_the_checksum_catches() {
        let entropy = [0x5au8; ENTROPY_BYTES];
        let phrase = encode(&entropy).unwrap();
        let mut indices = [0u16; WORD_COUNT];
        for (slot, word) in indices.iter_mut().zip(phrase.split(' ')) {
            *slot = position_of(word.as_bytes()).unwrap();
        }
        assert_eq!(*decode(&indices).unwrap(), entropy);
        let original_checksum = sha256_bytes(&entropy)[0];

        let mut refused = 0;
        for bit in 0..FRAMED_BYTES * 8 {
            let mut changed = indices;
            changed[bit / 11] ^= 1 << (10 - bit % 11);
            let decoded = decode(&changed).map(|decoded| *decoded);

            if bit >= ENTROPY_BYTES * 8 {
                // A changed checksum bit never matches the unchanged entropy.
                assert_eq!(decoded, None, "checksum bit {bit}");
                refused += 1;
                continue;
            }
            // A changed entropy bit passes only if the new entropy happens to
            // share the original checksum byte, computed here independently.
            let mut expected = entropy;
            expected[bit / 8] ^= 0x80 >> (bit % 8);
            if sha256_bytes(&expected)[0] == original_checksum {
                assert_eq!(decoded, Some(expected), "entropy bit {bit}");
            } else {
                assert_eq!(decoded, None, "entropy bit {bit}");
                refused += 1;
            }
        }
        assert!(refused > 250, "refused only {refused} of 264 changes");
    }
}
