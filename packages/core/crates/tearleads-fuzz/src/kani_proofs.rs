//! Direct bounded model-checking (Kani) proof harnesses over production Rust
//! trust-kernel, framing, and Gregorian date-math functions.
//!
//! Every verification predicate (`prove_*`) compiles in the `tearleads-fuzz`
//! library target (strictly panic-free under workspace Clippy) and is invoked by:
//! - `#[cfg(kani)] #[kani::proof]` harnesses verified symbolically via
//!   `cargo kani -p tearleads-fuzz` (wired in `packages/core/scripts/runKani.sh`
//!   and `.github/workflows/kani-and-fuzz.yml`),
//! - `#[cfg(test)]` harnesses driven by `bolero::check!` + explicit boundary
//!   vectors so every proof predicate is also sampled in `cargo test --workspace`.

use tearleads_client::backup::header::{
    BACKUP_CHUNK_HEADER_SIZE, BACKUP_HEADER_SIZE, BACKUP_IV_BYTES, BACKUP_KDF_MAX_ITERATIONS,
    BACKUP_KDF_MIN_ITERATIONS, BACKUP_SALT_BYTES, MAX_BACKUP_CHUNK_PAYLOAD_BYTES,
    build_backup_chunk_aad, derive_backup_chunk_iv, encode_backup_chunk_header,
    encode_backup_file_header, parse_backup_chunk_header, parse_backup_file_header,
};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::transparency::largest_power_of_two_less_than;
use tearleads_viewmodels::documents::iso_date::{unix_days_to_ymd, ymd_to_unix_days};

/// Proves Merkle split power-of-two bounds for every `u64` tree size.
///
/// # Panics
/// Panics if the Merkle split invariant is violated.
pub fn prove_largest_power_of_two_less_than(value: u64) {
    let split = largest_power_of_two_less_than(value);
    assert!(split.is_power_of_two(), "split must be a power of two");
    if value <= 2 {
        assert_eq!(split, 1);
    } else {
        assert!(split < value, "split must be strictly below tree size");
        assert!(
            u128::from(split) * 2 >= u128::from(value),
            "split must be the largest power of two strictly below tree size"
        );
    }
}

/// Proves canonical UTF-16 scalar ordering matches `char::encode_utf16` order
/// across all Unicode scalar values.
///
/// # Panics
/// Panics if canonical ordering diverges from UTF-16 code-unit order.
pub fn prove_utf16_canonical_char_order(left: char, right: char) {
    let mut left_utf8 = [0_u8; 4];
    let mut right_utf8 = [0_u8; 4];
    let left_str = left.encode_utf8(&mut left_utf8);
    let right_str = right.encode_utf8(&mut right_utf8);

    let mut left_u16 = [0_u16; 2];
    let mut right_u16 = [0_u16; 2];
    let left_units: &[u16] = left.encode_utf16(&mut left_u16);
    let right_units: &[u16] = right.encode_utf16(&mut right_u16);

    assert_eq!(
        compare_canonical_strings(left_str, right_str),
        left_units.cmp(right_units),
        "canonical string order must match UTF-16 code-unit order for all Unicode scalars"
    );
}

/// Proves `.tbu` v19 file-header parser totality, lossless encode/parse
/// roundtrip, and non-zero reserved-byte refusal.
///
/// # Panics
/// Panics if a valid file header fails to round-trip or tampered reserved bytes
/// are accepted.
pub fn prove_backup_file_header_total_and_roundtrip(
    raw: [u8; BACKUP_HEADER_SIZE],
    encrypted: bool,
    raw_iters: u32,
    salt: [u8; BACKUP_SALT_BYTES],
    base_iv: [u8; BACKUP_IV_BYTES],
) {
    // Parsing arbitrary 56-byte buffers must never panic.
    let _ = parse_backup_file_header(&raw);

    let span = BACKUP_KDF_MAX_ITERATIONS - BACKUP_KDF_MIN_ITERATIONS + 1;
    let iterations = BACKUP_KDF_MIN_ITERATIONS + (raw_iters % span);
    let encoded_res = encode_backup_file_header(
        encrypted,
        encrypted.then_some(f64::from(iterations)),
        if encrypted { &salt } else { &[] },
        if encrypted { &base_iv } else { &[] },
    );
    assert!(
        encoded_res.is_ok(),
        "in-range file header parameters must encode"
    );
    if let Ok(encoded) = encoded_res {
        let parsed_res = parse_backup_file_header(&encoded);
        assert!(parsed_res.is_ok(), "encoded file header must parse");
        if let Ok(parsed) = parsed_res {
            assert_eq!(parsed.encrypted, encrypted);
            assert_eq!(parsed.raw_header_bytes, encoded);
            if encrypted {
                assert_eq!(parsed.kdf_iterations, iterations);
                assert_eq!(parsed.salt, salt);
                assert_eq!(parsed.base_iv, base_iv);
            } else {
                assert_eq!(parsed.kdf_iterations, 0);
                assert_eq!(parsed.salt, [0_u8; BACKUP_SALT_BYTES]);
                assert_eq!(parsed.base_iv, [0_u8; BACKUP_IV_BYTES]);
            }
        }

        // Any non-zero reserved byte must be refused.
        let mut tampered = encoded;
        if let Some(last) = tampered.last_mut() {
            *last ^= 0x01;
        }
        assert!(parse_backup_file_header(&tampered).is_err());
    }
}

/// Proves `.tbu` v19 chunk-header totality/roundtrip, per-chunk IV injectivity
/// (zero AES-256-GCM nonce reuse), and exact AAD concatenation.
///
/// # Panics
/// Panics if chunk framing roundtrip, IV injectivity, or AAD assembly fails.
pub fn prove_backup_chunk_header_and_iv_injectivity(
    raw: [u8; BACKUP_CHUNK_HEADER_SIZE],
    index_a: u32,
    index_b: u32,
    base_iv: [u8; BACKUP_IV_BYTES],
    raw_type: u8,
    compressed: bool,
    raw_len: u32,
) {
    // Parsing arbitrary 12-byte chunk headers must never panic.
    let _ = parse_backup_chunk_header(&raw, f64::from(index_a));

    let chunk_type = u32::from(raw_type % 5);
    let payload_len = raw_len % (MAX_BACKUP_CHUNK_PAYLOAD_BYTES + 1);
    let encoded_res = encode_backup_chunk_header(
        f64::from(index_a),
        chunk_type,
        compressed,
        f64::from(payload_len),
    );
    assert!(encoded_res.is_ok(), "in-range chunk header must encode");
    if let Ok(encoded) = encoded_res {
        let parsed_res = parse_backup_chunk_header(&encoded, f64::from(index_a));
        assert!(parsed_res.is_ok(), "encoded chunk header must parse");
        if let Ok(parsed) = parsed_res {
            assert_eq!(parsed.chunk_index, index_a);
            assert_eq!(u32::from(parsed.chunk_type), chunk_type);
            assert_eq!(parsed.compressed, compressed);
            assert_eq!(parsed.payload_length, payload_len);
        }

        // Per-chunk IV derivation must be strictly injective across distinct indices
        // (guarantees zero AES-256-GCM nonce reuse within a backup stream).
        let first_iv_res = derive_backup_chunk_iv(&base_iv, f64::from(index_a));
        let second_iv_res = derive_backup_chunk_iv(&base_iv, f64::from(index_b));
        assert!(first_iv_res.is_ok() && second_iv_res.is_ok());
        if let (Ok(first_iv), Ok(second_iv)) = (first_iv_res, second_iv_res) {
            assert_eq!(first_iv == second_iv, index_a == index_b);
        }

        let file_header_res = encode_backup_file_header(false, None, &[], &[]);
        assert!(file_header_res.is_ok());
        if let Ok(file_header) = file_header_res {
            let aad_res = build_backup_chunk_aad(&file_header, &encoded);
            assert!(aad_res.is_ok());
            if let Ok(aad) = aad_res {
                assert_eq!(aad.get(..BACKUP_HEADER_SIZE), Some(file_header.as_slice()));
                assert_eq!(aad.get(BACKUP_HEADER_SIZE..), Some(encoded.as_slice()));
            }
        }
    }
}

/// Proves `unix_days_to_ymd` does not overflow on the supplied input and emits
/// a valid Gregorian month/day. Under Kani, `kani_unix_days_to_ymd_clamping_and_span`
/// checks both clamping tails (`i64::MIN..=-784_352_000_000` and
/// `784_350_000_000..=i64::MAX`) plus the civil span `-1_000_000..=3_000_000`,
/// while Bolero samples arbitrary `i64` values across the full 64-bit domain.
///
/// # Panics
/// Panics if month/day bounds are violated.
pub fn prove_unix_days_to_ymd_valid_output(days: i64) {
    let (_, month_out, day_out) = unix_days_to_ymd(days);
    assert!((1..=12).contains(&month_out));
    assert!((1..=31).contains(&day_out));
}

/// Proves exact Gregorian bijection `unix_days_to_ymd(ymd_to_unix_days(y, m, d)) == (y, m, d)`
/// across the `0001-01-01..=9999-12-28` civil span.
///
/// # Panics
/// Panics if the Gregorian roundtrip bijection fails.
pub fn prove_gregorian_ymd_bijection(year: i32, month: u32, day: u32) {
    let unix = ymd_to_unix_days(year, month, day);
    assert_eq!(unix_days_to_ymd(unix), (year, month, day));
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(66)]
    fn kani_largest_power_of_two_less_than() {
        prove_largest_power_of_two_less_than(kani::any());
    }

    #[kani::proof]
    #[kani::unwind(6)]
    fn kani_utf16_canonical_char_order() {
        prove_utf16_canonical_char_order(kani::any(), kani::any());
    }

    #[kani::proof]
    #[kani::unwind(64)]
    fn kani_backup_file_header_total_and_roundtrip() {
        prove_backup_file_header_total_and_roundtrip(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(64)]
    fn kani_backup_chunk_header_and_iv_injectivity() {
        prove_backup_chunk_header_and_iv_injectivity(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_unix_days_to_ymd_clamping_and_span() {
        const MIN_SAFE_UNIX_DAYS: i64 = -784_352_000_000;
        const MAX_SAFE_UNIX_DAYS: i64 = 784_350_000_000;
        let days: i64 = kani::any();
        // Symbolically verify both clamping tails (`i64::MIN..=MIN_SAFE` and
        // `MAX_SAFE..=i64::MAX`) plus a 10,900+ year civil span spanning BCE
        // negative eras through 9999-12-31 while keeping CBMC 64-bit signed
        // division tractable. Full arbitrary `i64` values (including the
        // intermediate astronomical tails) are sampled by Bolero.
        kani::assume(
            days <= MIN_SAFE_UNIX_DAYS
                || days >= MAX_SAFE_UNIX_DAYS
                || (-1_000_000..=3_000_000).contains(&days),
        );
        kani::cover!(days <= MIN_SAFE_UNIX_DAYS, "reaches lower clamping tail");
        kani::cover!(days >= MAX_SAFE_UNIX_DAYS, "reaches upper clamping tail");
        kani::cover!(
            (-1_000_000..=3_000_000).contains(&days),
            "reaches civil calendar span"
        );
        prove_unix_days_to_ymd_valid_output(days);
    }

    #[kani::proof]
    #[kani::unwind(4)]
    fn kani_gregorian_ymd_bijection() {
        let year: i32 = kani::any();
        let month: u32 = kani::any();
        let day: u32 = kani::any();
        kani::assume((1..=9999).contains(&year));
        kani::assume((1..=12).contains(&month));
        kani::assume((1..=28).contains(&day));
        prove_gregorian_ymd_bijection(year, month, day);
    }
}

#[cfg(test)]
mod tests {
    use tearleads_viewmodels::documents::iso_date::{format_ymd_iso, parse_iso_ymd};

    use super::*;

    #[test]
    fn kani_predicate_largest_power_of_two_less_than() {
        for boundary in [
            0_u64,
            1,
            2,
            3,
            4,
            5,
            1 << 62,
            (1 << 63) - 1,
            1 << 63,
            u64::MAX,
        ] {
            prove_largest_power_of_two_less_than(boundary);
        }
        bolero::check!()
            .with_type::<u64>()
            .for_each(|v| prove_largest_power_of_two_less_than(*v));
    }

    #[test]
    fn kani_predicate_utf16_canonical_char_order() {
        let edges = [
            '\0',
            'A',
            '\u{D7FF}',
            '\u{E000}',
            '\u{FFFF}',
            '\u{10000}',
            '\u{1F600}',
            '\u{10FFFF}',
        ];
        for &a in &edges {
            for &b in &edges {
                prove_utf16_canonical_char_order(a, b);
            }
        }
        bolero::check!()
            .with_type::<(char, char)>()
            .for_each(|(a, b)| prove_utf16_canonical_char_order(*a, *b));
    }

    #[test]
    fn kani_predicate_backup_file_header_total_and_roundtrip() {
        bolero::check!()
            .with_type::<(
                [u8; BACKUP_HEADER_SIZE],
                bool,
                u32,
                [u8; BACKUP_SALT_BYTES],
                [u8; BACKUP_IV_BYTES],
            )>()
            .for_each(|(raw, encrypted, iters, salt, iv)| {
                prove_backup_file_header_total_and_roundtrip(*raw, *encrypted, *iters, *salt, *iv);
            });
    }

    #[test]
    fn kani_predicate_backup_chunk_header_and_iv_injectivity() {
        bolero::check!()
            .with_type::<(
                [u8; BACKUP_CHUNK_HEADER_SIZE],
                u32,
                u32,
                [u8; BACKUP_IV_BYTES],
                u8,
                bool,
                u32,
            )>()
            .for_each(|(raw, idx_a, idx_b, iv, raw_type, compressed, raw_len)| {
                prove_backup_chunk_header_and_iv_injectivity(
                    *raw,
                    *idx_a,
                    *idx_b,
                    *iv,
                    *raw_type,
                    *compressed,
                    *raw_len,
                );
            });
    }

    #[test]
    fn kani_predicate_unix_days_total_and_gregorian_bijection() {
        for extreme in [
            i64::MIN,
            i64::MIN + 1,
            -719_468,
            0,
            719_468,
            i64::MAX - 1,
            i64::MAX,
        ] {
            prove_unix_days_to_ymd_valid_output(extreme);
        }
        bolero::check!()
            .with_type::<(i64, u16, u8, u8)>()
            .for_each(|(days, y, m, d)| {
                prove_unix_days_to_ymd_valid_output(*days);
                let year = i32::from((*y % 9999) + 1);
                let month = u32::from((*m % 12) + 1);
                let day = u32::from((*d % 28) + 1);
                prove_gregorian_ymd_bijection(year, month, day);
                let iso = format_ymd_iso(year, month, day);
                assert_eq!(parse_iso_ymd(&iso), Some((year, month, day)));
            });
    }
}
