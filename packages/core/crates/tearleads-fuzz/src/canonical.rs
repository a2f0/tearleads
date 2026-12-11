//! Property and fuzz harnesses for canonical JSON parsing/serialization,
//! UTF-16 canonical string ordering, JS number formatting, and domain framing.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt::Write as _;

use tearleads_core::canonical::{
    ArtifactSigner, CanonicalJson, KeyingHashDomain, canonical_envelope_hash, canonicalize_json,
    check_signed_name, compare_canonical_strings, device_signer_name, encode_domain_payload,
    format_js_number, keying_domain_hash, parse_artifact_signer, parse_canonical_json,
    same_artifact_signer_device,
};

pub(crate) fn check_parse_and_canonicalize_json(input: &str) {
    let parsed = parse_canonical_json(input);
    let canonical = canonicalize_json(input);
    assert_eq!(parsed.is_ok(), canonical.is_ok());

    if let Ok(first) = canonical {
        let second =
            canonicalize_json(&first).expect("canonicalized JSON must always re-parse cleanly");
        assert_eq!(first, second, "canonicalize_json must be idempotent");

        let reparsed = parse_canonical_json(&first)
            .expect("canonicalized JSON must parse via parse_canonical_json");
        assert_eq!(reparsed.to_canonical_string(), first);
    }
}

#[test]
fn fuzz_parse_and_canonicalize_json_idempotent() {
    bolero::check!()
        .with_type::<String>()
        .for_each(|input| check_parse_and_canonicalize_json(input));
}

#[test]
fn fuzz_compare_canonical_strings_total_order_and_utf16_parity() {
    bolero::check!()
        .with_type::<(String, String, String)>()
        .for_each(|(a, b, c)| {
            // Differential parity against UTF-16 code unit order.
            assert_eq!(
                compare_canonical_strings(a, b),
                a.encode_utf16().cmp(b.encode_utf16())
            );
            // Reflexivity.
            assert_eq!(compare_canonical_strings(a, a), Ordering::Equal);
            // Antisymmetry.
            let ab = compare_canonical_strings(a, b);
            let ba = compare_canonical_strings(b, a);
            assert_eq!(ab, ba.reverse());
            // Transitivity.
            let bc = compare_canonical_strings(b, c);
            let ac = compare_canonical_strings(a, c);
            if ab != Ordering::Greater && bc != Ordering::Greater {
                assert_ne!(ac, Ordering::Greater, "transitivity violated");
            }
            if ab != Ordering::Less && bc != Ordering::Less {
                assert_ne!(ac, Ordering::Less, "reverse transitivity violated");
            }
        });
}

#[test]
fn fuzz_format_js_number_roundtrip_and_specials() {
    bolero::check!().with_type::<u64>().for_each(|bits| {
        let value = f64::from_bits(*bits);
        let text = format_js_number(value);
        if value.is_nan() {
            assert_eq!(text, "NaN");
            return;
        }
        if value.is_infinite() {
            assert_eq!(
                text,
                if value.is_sign_negative() {
                    "-Infinity"
                } else {
                    "Infinity"
                }
            );
            return;
        }
        if value == 0.0 {
            assert_eq!(text, "0");
            return;
        }
        let reparsed: f64 = text
            .parse()
            .expect("formatted finite JS number must parse back to f64");
        assert_eq!(reparsed.to_bits(), value.to_bits());
    });
}

#[test]
fn fuzz_canonical_envelope_and_signed_name_framing() {
    bolero::check!()
        .with_type::<(String, u32, Vec<u8>)>()
        .for_each(|(domain, version, payload)| {
            let result = canonical_envelope_hash(domain, *version, payload);
            if domain.is_empty() || *version == 0 {
                assert!(result.is_err());
            } else {
                let h1 = result.expect("non-empty domain and version >= 1 must hash");
                let h2 = canonical_envelope_hash(domain, *version, payload).unwrap();
                assert_eq!(h1, h2);
                // Length-prefixed framing must separate shifted boundary splits.
                let shifted_domain = format!("{domain}x");
                let h_shifted =
                    canonical_envelope_hash(&shifted_domain, *version, payload).unwrap();
                assert_ne!(h1, h_shifted);
            }

            let _ = check_signed_name(domain, 64, "signer");
            let _ = parse_artifact_signer(domain);

            let json_payload = CanonicalJson::String(Cow::Borrowed(domain.as_str()));
            for &hash_domain in KeyingHashDomain::ALL {
                let framed = encode_domain_payload(hash_domain, &json_payload);
                assert_ne!(framed.len(), 0);
                let digest = keying_domain_hash(hash_domain, &json_payload);
                assert_eq!(digest.len(), 32);
            }
        });
}

#[test]
fn fuzz_device_signer_name_roundtrip() {
    bolero::check!()
        .with_type::<([u8; 16], [u8; 32])>()
        .for_each(|(uuid_bytes, hash_bytes)| {
            let device_id = format!(
                "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                uuid_bytes[0],
                uuid_bytes[1],
                uuid_bytes[2],
                uuid_bytes[3],
                uuid_bytes[4],
                uuid_bytes[5],
                uuid_bytes[6],
                uuid_bytes[7],
                uuid_bytes[8],
                uuid_bytes[9],
                uuid_bytes[10],
                uuid_bytes[11],
                uuid_bytes[12],
                uuid_bytes[13],
                uuid_bytes[14],
                uuid_bytes[15],
            );
            let mut state_hash = String::with_capacity(64);
            for &b in hash_bytes {
                let _ = write!(state_hash, "{b:02x}");
            }
            let name = device_signer_name(&device_id, &state_hash)
                .expect("valid lowercase UUID and 64-hex state hash must form a device signer");
            assert_eq!(
                parse_artifact_signer(&name),
                ArtifactSigner::Device {
                    device_id: &device_id,
                    state_hash: &state_hash,
                }
            );
            assert!(same_artifact_signer_device(&name, &name));
            assert!(!same_artifact_signer_device(&name, "root"));
        });
}
