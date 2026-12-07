//! The identity-link v1 commitment to a user's identity bundle.

use crate::encode_lower_hex;
use crate::hash::sha256_bytes;

const DOMAIN: &str = "tearleads.identity-link.v1";
const SIGNING_ALGORITHM: &str = "ML-DSA-87";
const ENCAPSULATION_ALGORITHM: &str = "ML-KEM-1024";

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

fn push_sextet(out: &mut Vec<u8>, sextet: u32) {
    let digit = usize::try_from(sextet & 0x3f)
        .ok()
        .and_then(|index| BASE64_ALPHABET.get(index));
    if let Some(&digit) = digit {
        out.push(digit);
    }
}

/// Appends `bytes` as a JSON string of RFC 4648 base64 with padding, whose
/// alphabet needs no JSON escaping.
fn push_base64_json_string(out: &mut Vec<u8>, bytes: &[u8]) {
    out.push(b'"');
    for chunk in bytes.chunks(3) {
        let mut group: u32 = 0;
        for index in 0..3 {
            group = (group << 8) | chunk.get(index).copied().map_or(0, u32::from);
        }
        push_sextet(out, group >> 18);
        push_sextet(out, group >> 12);
        if chunk.len() > 1 {
            push_sextet(out, group >> 6);
        } else {
            out.push(b'=');
        }
        if chunk.len() > 2 {
            push_sextet(out, group);
        } else {
            out.push(b'=');
        }
    }
    out.push(b'"');
}

fn push_hex_digit(out: &mut Vec<u8>, nibble: u8) {
    if let Some(&digit) = HEX_DIGITS.get(usize::from(nibble & 0x0f)) {
        out.push(digit);
    }
}

/// Appends `text` as a JSON string exactly as ECMAScript `JSON.stringify`
/// writes one: `"` and `\` escaped, the control characters below U+0020 as
/// their short escape or lowercase `\u00xx`, and everything else as UTF-8.
fn push_json_string(out: &mut Vec<u8>, text: &str) {
    out.push(b'"');
    for byte in text.bytes() {
        match byte {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x09 => out.extend_from_slice(b"\\t"),
            0x0a => out.extend_from_slice(b"\\n"),
            0x0c => out.extend_from_slice(b"\\f"),
            0x0d => out.extend_from_slice(b"\\r"),
            0x00..=0x1f => {
                out.extend_from_slice(b"\\u00");
                push_hex_digit(out, byte >> 4);
                push_hex_digit(out, byte);
            }
            _ => out.push(byte),
        }
    }
    out.push(b'"');
}

/// The canonical bytes the identity bundle fingerprint commits to: the compact
/// UTF-8 JSON array of the domain, the trust domain, the user, and each
/// algorithm name followed by its base64 public key.
fn user_identity_bundle_frame(
    identity_trust_domain: &str,
    user_id: &str,
    signing_public_key: &[u8],
    encapsulation_public_key: &[u8],
) -> Vec<u8> {
    let mut frame = Vec::new();
    frame.push(b'[');
    push_json_string(&mut frame, DOMAIN);
    frame.push(b',');
    push_json_string(&mut frame, identity_trust_domain);
    frame.push(b',');
    push_json_string(&mut frame, user_id);
    frame.push(b',');
    push_json_string(&mut frame, SIGNING_ALGORITHM);
    frame.push(b',');
    push_base64_json_string(&mut frame, signing_public_key);
    frame.push(b',');
    push_json_string(&mut frame, ENCAPSULATION_ALGORITHM);
    frame.push(b',');
    push_base64_json_string(&mut frame, encapsulation_public_key);
    frame.push(b']');
    frame
}

/// Computes the identity-link v1 commitment shared by identity links and
/// signed policy members: the lowercase hex SHA-256 of the bundle's canonical
/// frame.
///
/// The inputs are committed to as given. Callers supply a validated user
/// identity and its canonical deployment trust domain.
#[must_use]
pub fn user_identity_bundle_fingerprint(
    identity_trust_domain: &str,
    user_id: &str,
    signing_public_key: &[u8],
    encapsulation_public_key: &[u8],
) -> String {
    let frame = user_identity_bundle_frame(
        identity_trust_domain,
        user_id,
        signing_public_key,
        encapsulation_public_key,
    );
    encode_lower_hex(&sha256_bytes(&frame))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base64(bytes: &[u8]) -> String {
        let mut out = Vec::new();
        push_base64_json_string(&mut out, bytes);
        String::from_utf8(out).unwrap()
    }

    fn json(text: &str) -> String {
        let mut out = Vec::new();
        push_json_string(&mut out, text);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn base64_matches_rfc_4648_vectors() {
        for (input, expected) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
            ("fooba", "Zm9vYmE="),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(input.as_bytes()), format!("\"{expected}\""));
        }
        assert_eq!(base64(&[0xfb, 0xff, 0xbe]), "\"+/++\"");
    }

    #[test]
    fn json_strings_escape_as_json_stringify_does() {
        assert_eq!(json("plain"), "\"plain\"");
        assert_eq!(json("a\"b\\c/d"), "\"a\\\"b\\\\c/d\"");
        assert_eq!(
            json("\u{8}\t\n\u{c}\r\u{0}\u{b}\u{1f}"),
            "\"\\b\\t\\n\\f\\r\\u0000\\u000b\\u001f\""
        );
        // DEL, the line separators, and non-ASCII text are written as UTF-8.
        assert_eq!(
            json("\u{7f}\u{2028}\u{2029}é\u{1f600}"),
            "\"\u{7f}\u{2028}\u{2029}é\u{1f600}\""
        );
    }

    #[test]
    fn frame_is_the_compact_json_tuple() {
        let frame = user_identity_bundle_frame("https://a.test", "user", b"foo", b"fo");
        assert_eq!(
            String::from_utf8(frame).unwrap(),
            "[\"tearleads.identity-link.v1\",\"https://a.test\",\"user\",\"ML-DSA-87\",\"Zm9v\",\"ML-KEM-1024\",\"Zm8=\"]"
        );
    }

    #[test]
    fn fingerprint_preserves_the_identity_link_v1_vector() {
        // The vector `userIdentityBundle.test.ts` pins, computed independently
        // with Python `hashlib.sha256` over the documented JSON tuple.
        assert_eq!(
            user_identity_bundle_fingerprint(
                "https://api.example.test/v1",
                "11111111-1111-4111-8111-111111111111",
                &[1u8; 2592],
                &[2u8; 1568],
            ),
            "8d33d788d5c4f3d595c29426201bbf2975331be28c1ada9c29f80be24f21a578"
        );
    }

    #[test]
    fn fingerprint_binds_every_field_and_their_boundaries() {
        let base = user_identity_bundle_fingerprint("https://a.test", "user", b"sign", b"kem");
        for changed in [
            user_identity_bundle_fingerprint("https://b.test", "user", b"sign", b"kem"),
            user_identity_bundle_fingerprint("https://a.test", "other", b"sign", b"kem"),
            user_identity_bundle_fingerprint("https://a.test", "user", b"sigm", b"kem"),
            user_identity_bundle_fingerprint("https://a.test", "user", b"sign", b"kex"),
            user_identity_bundle_fingerprint("https://a.test", "user", b"signk", b"em"),
        ] {
            assert_ne!(changed, base);
        }
    }

    #[test]
    fn fingerprint_keeps_text_that_imitates_a_field_boundary_apart() {
        // Without escaping, both would frame as `"a","b","c"`.
        assert_ne!(
            user_identity_bundle_fingerprint("a\",\"b", "c", b"sign", b"kem"),
            user_identity_bundle_fingerprint("a", "b\",\"c", b"sign", b"kem"),
        );
    }
}
