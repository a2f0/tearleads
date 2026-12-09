//! Direct bounded model-checking (Kani) proof harnesses over production Rust
//! trust-kernel, framing, date-math, and sync-state-machine functions.
//!
//! Every verification predicate (`prove_*`) is compiled under `#[cfg(test)]`
//! and invoked by:
//! - `#[cfg(kani)] #[kani::proof]` harnesses for optional local symbolic
//!   verification via `cargo kani -p tearleads-fuzz --tests` (not yet run in
//!   CI),
//! - `#[test]` harnesses driven by `bolero::check!` + explicit boundary vectors
//!   so every proof predicate is continuously compiled, Clippy-checked, and
//!   sampled in `cargo test --workspace`.

use std::collections::BTreeMap;

use tearleads_client::backup::header::{
    BACKUP_CHUNK_HEADER_SIZE, BACKUP_HEADER_SIZE, BACKUP_IV_BYTES, BACKUP_KDF_MAX_ITERATIONS,
    BACKUP_KDF_MIN_ITERATIONS, BACKUP_SALT_BYTES, MAX_BACKUP_CHUNK_PAYLOAD_BYTES,
    build_backup_chunk_aad, derive_backup_chunk_iv, encode_backup_chunk_header,
    encode_backup_file_header, parse_backup_chunk_header, parse_backup_file_header,
};
use tearleads_client::sync::catchup::{CatchUpEvent, CatchUpState, transition_catch_up};
use tearleads_core::canonical::compare_canonical_strings;
use tearleads_core::transparency::largest_power_of_two_less_than;
use tearleads_viewmodels::documents::iso_date::{
    format_ymd_iso, parse_iso_ymd, unix_days_to_ymd, ymd_to_unix_days,
};

fn prove_largest_power_of_two_less_than(value: u64) {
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

fn prove_utf16_canonical_char_order(left: char, right: char) {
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

fn prove_backup_file_header_total_and_roundtrip(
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
    let encoded = encode_backup_file_header(
        encrypted,
        encrypted.then_some(f64::from(iterations)),
        if encrypted { &salt } else { &[] },
        if encrypted { &base_iv } else { &[] },
    )
    .expect("in-range file header parameters must encode");

    let parsed = parse_backup_file_header(&encoded).expect("encoded file header must parse");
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

    // Any non-zero reserved byte must be refused.
    let mut tampered = encoded;
    tampered[BACKUP_HEADER_SIZE - 1] ^= 0x01;
    assert!(parse_backup_file_header(&tampered).is_err());
}

fn prove_backup_chunk_header_and_iv_injectivity(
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
    let encoded = encode_backup_chunk_header(
        f64::from(index_a),
        chunk_type,
        compressed,
        f64::from(payload_len),
    )
    .expect("in-range chunk header must encode");
    let parsed = parse_backup_chunk_header(&encoded, f64::from(index_a))
        .expect("encoded chunk header must parse");
    assert_eq!(parsed.chunk_index, index_a);
    assert_eq!(u32::from(parsed.chunk_type), chunk_type);
    assert_eq!(parsed.compressed, compressed);
    assert_eq!(parsed.payload_length, payload_len);

    // Per-chunk IV derivation must be strictly injective across distinct indices
    // (guarantees zero AES-256-GCM nonce reuse within a backup stream).
    let iv_a = derive_backup_chunk_iv(&base_iv, f64::from(index_a)).unwrap();
    let iv_b = derive_backup_chunk_iv(&base_iv, f64::from(index_b)).unwrap();
    assert_eq!(iv_a == iv_b, index_a == index_b);

    let file_header = encode_backup_file_header(false, None, &[], &[]).unwrap();
    let aad = build_backup_chunk_aad(&file_header, &encoded).unwrap();
    assert_eq!(&aad[..BACKUP_HEADER_SIZE], &file_header);
    assert_eq!(&aad[BACKUP_HEADER_SIZE..], &encoded);
}

fn prove_unix_days_total_and_gregorian_bijection(
    days: i64,
    raw_year: u16,
    raw_month: u8,
    raw_day: u8,
) {
    // Total over all i64: never overflows and always emits a valid month/day.
    let (_, month_out, day_out) = unix_days_to_ymd(days);
    assert!((1..=12).contains(&month_out));
    assert!((1..=31).contains(&day_out));

    // Pure integer bijection across the 0001-01-01..=9999-12-31 Gregorian span
    // (free of `format!`/heap allocation so CBMC stays tractable under Kani).
    let year = i32::from((raw_year % 9999) + 1);
    let month = u32::from((raw_month % 12) + 1);
    let day = u32::from((raw_day % 28) + 1);
    let unix = ymd_to_unix_days(year, month, day);
    assert_eq!(unix_days_to_ymd(unix), (year, month, day));
}

fn prove_catchup_generation_and_wait_guards(
    wait_id: u64,
    probe_wait: u64,
    probe_ack: u64,
    probe_gen: u64,
) {
    let (s1, changed1) =
        transition_catch_up(&CatchUpState::Idle, &CatchUpEvent::Acknowledged { wait_id });
    assert!(changed1);
    let (s2, changed2) = transition_catch_up(
        &s1,
        &CatchUpEvent::PendingDiscovery {
            container_id: "c1".to_owned(),
        },
    );
    assert!(changed2);

    // After Acknowledged(wait_id) + PendingDiscovery("c1"), wait_id is `wait_id`,
    // acknowledgements == 1, and pending_generations["c1"] == 1.
    let mut gens = BTreeMap::new();
    if probe_gen > 0 {
        gens.insert("c1".to_owned(), probe_gen);
    }
    let (s3, changed3) = transition_catch_up(
        &s2,
        &CatchUpEvent::Listed {
            wait_id: probe_wait,
            acknowledgements: probe_ack,
            container_ids: vec!["c1".to_owned()],
            pending_generations: gens,
        },
    );
    let exact_match = probe_wait == wait_id && probe_ack == 1 && probe_gen == 1;
    assert_eq!(changed3, exact_match);
    match s3 {
        CatchUpState::AwaitingCrawl(p) => {
            assert_eq!(
                p.listings.listed_since_container_ids.contains("c1"),
                exact_match
            );
        }
        other => panic!("expected AwaitingCrawl, got {other:?}"),
    }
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
    fn kani_unix_days_total_and_gregorian_bijection() {
        prove_unix_days_total_and_gregorian_bijection(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(16)]
    fn kani_catchup_generation_and_wait_guards() {
        prove_catchup_generation_and_wait_guards(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }
}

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
        prove_unix_days_total_and_gregorian_bijection(extreme, 2026, 2, 28);
    }
    bolero::check!()
        .with_type::<(i64, u16, u8, u8)>()
        .for_each(|(days, y, m, d)| {
            prove_unix_days_total_and_gregorian_bijection(*days, *y, *m, *d);
            let year = i32::from((*y % 9999) + 1);
            let month = u32::from((*m % 12) + 1);
            let day = u32::from((*d % 28) + 1);
            let iso = format_ymd_iso(year, month, day);
            assert_eq!(parse_iso_ymd(&iso), Some((year, month, day)));
        });
}

#[test]
fn kani_predicate_catchup_generation_and_wait_guards() {
    prove_catchup_generation_and_wait_guards(7, 7, 1, 1);
    prove_catchup_generation_and_wait_guards(7, 7, 1, 0);
    prove_catchup_generation_and_wait_guards(u64::MAX, u64::MAX, 1, 1);
    bolero::check!()
        .with_type::<(u64, u64, u64, u64)>()
        .for_each(|(w, pw, pa, pg)| prove_catchup_generation_and_wait_guards(*w, *pw, *pa, *pg));
}
