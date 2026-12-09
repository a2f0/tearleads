//! Canonical base64, the one spelling keying artifacts accept for bytes.

fn sextet(byte: u8) -> Option<u32> {
    let value = match byte {
        b'A'..=b'Z' => byte - b'A',
        b'a'..=b'z' => byte - b'a' + 26,
        b'0'..=b'9' => byte - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    };
    Some(u32::from(value))
}

/// The bytes `text` spells in canonical base64: the RFC 4648 alphabet, padded
/// to a multiple of four characters, with the unused bits of the last
/// character zero. Every byte string has exactly one such spelling, so a
/// signed artifact cannot carry the same bytes two ways. `None` for any other
/// text, including one with whitespace.
///
/// This is the test `bytesToBase64(base64ToBytes(text)) === text` of
/// `@tearleads/crypto` passes.
#[must_use]
pub fn decode_canonical_base64(text: &str) -> Option<Vec<u8>> {
    let (groups, rest) = text.as_bytes().as_chunks::<4>();
    if !rest.is_empty() {
        return None;
    }
    let mut bytes = Vec::with_capacity(groups.len() * 3);
    let (last, whole) = match groups.split_last() {
        Some((last, whole)) => (Some(last), whole),
        None => (None, groups),
    };
    for [a, b, c, d] in whole {
        let word = (sextet(*a)? << 18) | (sextet(*b)? << 12) | (sextet(*c)? << 6) | sextet(*d)?;
        bytes.extend_from_slice(word.to_be_bytes().get(1..)?);
    }
    if let Some([a, b, c, d]) = last {
        let high = (sextet(*a)? << 18) | (sextet(*b)? << 12);
        let (word, length) = match (c, d) {
            (b'=', b'=') => (high, 1),
            (c, b'=') => (high | (sextet(*c)? << 6), 2),
            (c, d) => (high | (sextet(*c)? << 6) | sextet(*d)?, 3),
        };
        let decoded = word.to_be_bytes();
        let kept = decoded.get(1..=length)?;
        // The bits past the last byte are zero in the canonical spelling.
        if decoded.get(length + 1..)?.iter().any(|byte| *byte != 0) {
            return None;
        }
        bytes.extend_from_slice(kept);
    }
    Some(bytes)
}

/// Encodes `bytes` as canonical padded RFC 4648 base64 matching
/// `bytesToBase64` in `@tearleads/encoding`.
///
/// Every byte slice has a unique output string that round-trips through
/// [`decode_canonical_base64`].
#[must_use]
pub fn encode_canonical_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(*chunk.first().unwrap_or(&0));
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        let idx = |shift: u32| -> char {
            let pos = usize::try_from((triple >> shift) & 0x3f).unwrap_or(0);
            char::from(*TABLE.get(pos).unwrap_or(&b'A'))
        };
        out.push(idx(18));
        out.push(idx(12));
        out.push(if chunk.len() > 1 { idx(6) } else { '=' });
        out.push(if chunk.len() > 2 { idx(0) } else { '=' });
    }
    out
}

/// The bytes `text` spells in canonical base64, if there are exactly
/// `byte_length` of them. A text of the wrong length is refused before it is
/// read, so an oversized one costs nothing.
#[must_use]
pub fn decode_canonical_base64_of_length(text: &str, byte_length: usize) -> Option<Vec<u8>> {
    if text.len() != byte_length.div_ceil(3) * 4 {
        return None;
    }
    decode_canonical_base64(text).filter(|bytes| bytes.len() == byte_length)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_the_rfc_4648_vectors() {
        for (text, bytes) in [
            ("", ""),
            ("Zg==", "f"),
            ("Zm8=", "fo"),
            ("Zm9v", "foo"),
            ("Zm9vYg==", "foob"),
            ("Zm9vYmE=", "fooba"),
            ("Zm9vYmFy", "foobar"),
        ] {
            assert_eq!(
                decode_canonical_base64(text).as_deref(),
                Some(bytes.as_bytes())
            );
        }
        assert_eq!(
            decode_canonical_base64("+/++"),
            Some(vec![0xfb, 0xff, 0xbe])
        );
    }

    #[test]
    fn encodes_the_rfc_4648_vectors_canonically() {
        for (text, bytes) in [
            ("", ""),
            ("Zg==", "f"),
            ("Zm8=", "fo"),
            ("Zm9v", "foo"),
            ("Zm9vYg==", "foob"),
            ("Zm9vYmE=", "fooba"),
            ("Zm9vYmFy", "foobar"),
        ] {
            assert_eq!(encode_canonical_base64(bytes.as_bytes()), text);
            assert_eq!(
                decode_canonical_base64(&encode_canonical_base64(bytes.as_bytes())).as_deref(),
                Some(bytes.as_bytes())
            );
        }
        assert_eq!(encode_canonical_base64(&[0xfb, 0xff, 0xbe]), "+/++");
    }

    #[test]
    fn refuses_every_spelling_but_the_canonical_one() {
        for text in [
            "Zg",        // unpadded
            "Zg=",       // short padding
            "Zh==",      // nonzero bits past the last byte
            "Zm9=",      // nonzero bits past the last byte
            "Zm 9v",     // whitespace
            "Zm9v\n",    // trailing newline
            "Zm9v====",  // a group of padding
            "=m9v",      // padding first
            "Zm=v",      // padding inside
            "Zm9v-_8=",  // the URL alphabet
            "Zg==Zg==",  // padding before the end
            "Zm9\u{e9}", // not ASCII
        ] {
            assert_eq!(decode_canonical_base64(text), None, "{text:?}");
        }
    }

    #[test]
    fn holds_a_text_to_its_byte_length() {
        assert_eq!(
            decode_canonical_base64_of_length("Zm9v", 3),
            Some(b"foo".to_vec())
        );
        assert_eq!(
            decode_canonical_base64_of_length("Zm8=", 2),
            Some(b"fo".to_vec())
        );
        assert_eq!(decode_canonical_base64_of_length("Zm9v", 2), None);
        assert_eq!(decode_canonical_base64_of_length("Zm8=", 3), None);
        assert_eq!(decode_canonical_base64_of_length("", 0), Some(Vec::new()));
    }
}
