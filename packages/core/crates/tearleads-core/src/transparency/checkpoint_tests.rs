//! Independent RFC 8032 / C2SP KAT vectors and dual-signature / `map-root`
//! equivocation tests (`#3771` Gate 2 Slice 1b).

use super::kat_tests::hex64;
use super::lineage_tests::assert_refused;
use super::*;
use crate::encode_lower_hex;
use crate::keying::KeyingVerificationCode;
use crate::pqc::ml_dsa87_keygen;

pub(super) const KAT_LOG_NAME: &str = "transparency.tearleads.com/v1/prod";
pub(super) const KAT_WITNESS_NAME: &str = "witness-a.tearleads.com/v1";
pub(super) const KAT_TS: u64 = 1_767_000_000;

pub(super) fn ml_dsa_pair(seed_byte: u8) -> (Vec<u8>, Vec<u8>) {
    ml_dsa87_keygen(&[seed_byte; 32]).unwrap()
}

pub(super) struct ProdLogFixture {
    pub(super) log: TrustedTransparencyLog,
    pub(super) log_secret: Vec<u8>,
    pub(super) c2sp_seed: [u8; 32],
    pub(super) witness_seeds: [([u8; 32], String); 4],
}

pub(super) fn prod_log_fixture() -> ProdLogFixture {
    let (log_public, log_secret) = ml_dsa_pair(0x41);
    let c2sp_seed = [0x11u8; 32];
    let c2sp_pk = ed25519_public_key_from_seed(&c2sp_seed);
    let witness_seeds = [
        ([0x21u8; 32], "w1.tearleads.com/v1".to_owned()),
        ([0x22u8; 32], "w2.tearleads.com/v1".to_owned()),
        ([0x23u8; 32], "w3.tearleads.com/v1".to_owned()),
        ([0x24u8; 32], "w4.tearleads.com/v1".to_owned()),
    ];
    let witnesses: Vec<PinnedWitnessKey> = witness_seeds
        .iter()
        .map(|(seed, id)| PinnedWitnessKey {
            witness_id: id.clone(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(seed).to_vec(),
        })
        .collect();
    let log = TrustedTransparencyLog {
        log_id: KAT_LOG_NAME.to_owned(),
        log_ml_dsa87_public_key: log_public,
        c2sp_ed25519_public_key: Some(c2sp_pk),
        genesis_anchor: GenesisSnapshotAnchor::greenfield(),
        witnesses,
        required_witnesses: 3,
        max_colluding_faults: 1,
    };
    log.validate().unwrap();
    ProdLogFixture {
        log,
        log_secret,
        c2sp_seed,
        witness_seeds,
    }
}

#[test]
fn rfc8032_and_c2sp_vkey_note_and_cosignature_match_independent_kats() {
    let rfc_seed =
        digest_from_hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
            .unwrap();
    let rfc_pk = ed25519_public_key_from_seed(&rfc_seed);
    assert_eq!(
        encode_lower_hex(&rfc_pk),
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
    );
    let rfc_sig = ed25519_sign(&rfc_seed, b"");
    assert_eq!(
        encode_lower_hex(&rfc_sig),
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155\
         5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
    );
    assert!(ed25519_verify_strict(&rfc_pk, b"", &rfc_sig));
    assert!(!ed25519_verify_strict(&rfc_pk, b"x", &rfc_sig));
    assert!(!ed25519_is_valid_public_key(&[0u8; 32]));
    assert!(!ed25519_verify_strict(&[0u8; 32], b"", &rfc_sig));

    let log_pk = ed25519_public_key_from_seed(&[0x11u8; 32]);
    let wit_pk = ed25519_public_key_from_seed(&[0x22u8; 32]);
    assert_eq!(
        encode_lower_hex(&c2sp_key_id(KAT_LOG_NAME, C2SP_ED25519_SIG_TYPE, &log_pk)),
        "2cd3edbf"
    );
    let log_vkey = format_c2sp_vkey(KAT_LOG_NAME, C2SP_ED25519_SIG_TYPE, &log_pk).unwrap();
    assert_eq!(
        log_vkey,
        "transparency.tearleads.com/v1/prod+2cd3edbf+AdBKsjJ0K7SrOhNovUYV5ObQIkq3GgFrr4UgozLJd4c3"
    );
    assert_eq!(
        parse_c2sp_vkey(&log_vkey).unwrap(),
        (KAT_LOG_NAME.to_owned(), C2SP_ED25519_SIG_TYPE, log_pk)
    );

    let wit_vkey =
        format_c2sp_vkey(KAT_WITNESS_NAME, C2SP_COSIGNATURE_V1_SIG_TYPE, &wit_pk).unwrap();
    assert_eq!(
        wit_vkey,
        "witness-a.tearleads.com/v1+249f6169+BKCapfR6Z1mAL/lV+NwtKhSlyZ0jvpf4ZBJ/+Tg0VaTw"
    );
    assert_eq!(
        parse_c2sp_vkey(&wit_vkey).unwrap(),
        (
            KAT_WITNESS_NAME.to_owned(),
            C2SP_COSIGNATURE_V1_SIG_TYPE,
            wit_pk
        )
    );

    let note = C2spCheckpointNote {
        origin: KAT_LOG_NAME.to_owned(),
        tree_size: 1024,
        log_root: [0xabu8; 32],
        map_root: Some([0xcdu8; 32]),
    };
    let body = note.to_note_body().unwrap();
    assert_eq!(
        body,
        "transparency.tearleads.com/v1/prod\n\
         1024\n\
         q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=\n\
         map-root cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd\n"
    );
    assert_eq!(C2spCheckpointNote::parse(&body).unwrap(), note);

    let log_key_id = c2sp_key_id(KAT_LOG_NAME, C2SP_ED25519_SIG_TYPE, &log_pk);
    let note_sig = ed25519_sign(&[0x11u8; 32], body.as_bytes());
    assert_eq!(
        format_c2sp_note_signature_line(KAT_LOG_NAME, log_key_id, &note_sig).unwrap(),
        "\u{2014} transparency.tearleads.com/v1/prod \
         LNPtv9zUrjpqKaQzM4rJDY1GBdBd77WZmNfwF1fbC21xk4TT5l8E6zEbkX95JSEAMByC7rZ96iqXuFzVHZLPe3k7JQc=\n"
    );

    let cosig =
        sign_witness_cosignature_ed25519(KAT_WITNESS_NAME, &[0x22u8; 32], &body, KAT_TS).unwrap();
    assert_eq!(
        cosig.signature,
        "X31Dy4x5Cf3hqeWpoS5riWVebkdVfz0H1a7XrngIjYmDmG3/xxHAriWoq9ZvgchYp/KMRsf2M7C1Pr+fGmnXAA=="
    );
    let sig_arr: [u8; 64] = crate::keying::base64::decode_canonical_base64(&cosig.signature)
        .unwrap()
        .try_into()
        .unwrap();
    let key_id = c2sp_key_id(KAT_WITNESS_NAME, C2SP_COSIGNATURE_V1_SIG_TYPE, &wit_pk);
    let line = format_c2sp_cosignature_line(KAT_WITNESS_NAME, key_id, KAT_TS, &sig_arr).unwrap();
    assert_eq!(
        line,
        "\u{2014} witness-a.tearleads.com/v1 \
         JJ9haQAAAABpUkfAX31Dy4x5Cf3hqeWpoS5riWVebkdVfz0H1a7XrngIjYmDmG3/xxHAriWoq9ZvgchYp/KMRsf2M7C1Pr+fGmnXAA==\n"
    );
    assert_eq!(
        parse_c2sp_cosignature_line(&line).unwrap(),
        (KAT_WITNESS_NAME.to_owned(), key_id, KAT_TS, sig_arr)
    );
}

#[test]
fn checkpoint_requires_ml_dsa87_even_when_c2sp_ed25519_is_valid_and_detects_map_root_equivocation()
{
    let fixture = prod_log_fixture();
    let (log, log_secret, c2sp_seed) = (fixture.log, fixture.log_secret, fixture.c2sp_seed);
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: KAT_LOG_NAME.to_owned(),
        tree_size: 42,
        log_root: hex64('a'),
        map_root: Some(hex64('b')),
        issued_at: "2026-12-28T20:00:00.000Z".to_owned(),
        log_key_fingerprint: log.log_key_fingerprint(),
    };
    let signed =
        sign_transparency_checkpoint(unsigned, &log_secret, &[], true, Some(&c2sp_seed)).unwrap();

    let json = signed.to_canonical_json().unwrap();
    let reparsed = parse_signed_transparency_checkpoint(&json).unwrap();
    assert_eq!(reparsed, signed);
    let verified_note = log.verify_signed_checkpoint(&reparsed).unwrap();
    verify_checkpoint_c2sp_note_signature(&reparsed, &log.c2sp_ed25519_public_key.unwrap())
        .unwrap();

    // Tampered ML-DSA-87 fails even when auxiliary `c2sp_note_signature` is valid.
    let mut bad_ml_dsa = signed.clone();
    let mut sig_bytes =
        crate::keying::base64::decode_canonical_base64(&bad_ml_dsa.signature).unwrap();
    sig_bytes[0] ^= 0xff;
    bad_ml_dsa.signature = crate::keying::base64::encode_canonical_base64(&sig_bytes);
    verify_checkpoint_c2sp_note_signature(&bad_ml_dsa, &log.c2sp_ed25519_public_key.unwrap())
        .unwrap();
    assert_refused(
        log.verify_signed_checkpoint(&bad_ml_dsa),
        KeyingVerificationCode::SignatureMismatch,
    );

    let mut bad_issued_at = signed.clone();
    bad_issued_at.unsigned.issued_at = "2026-12-28T20:00:01.000Z".to_owned();
    assert_refused(
        log.verify_signed_checkpoint(&bad_issued_at),
        KeyingVerificationCode::SignatureMismatch,
    );

    let mut wrong_fp = signed;
    wrong_fp.unsigned.log_key_fingerprint = hex64('f');
    assert_refused(
        log.verify_signed_checkpoint(&wrong_fp),
        KeyingVerificationCode::SignerMismatch,
    );

    let mut other_map = verified_note.clone();
    other_map.map_root = Some([0xee; 32]);
    assert_refused(
        check_checkpoint_pair_equivocation(&verified_note, &other_map),
        KeyingVerificationCode::Equivocation,
    );
    let mut stripped_map = verified_note.clone();
    stripped_map.map_root = None;
    assert_refused(
        check_checkpoint_pair_equivocation(&verified_note, &stripped_map),
        KeyingVerificationCode::Equivocation,
    );

    assert_refused(
        C2spCheckpointNote {
            origin: KAT_LOG_NAME.to_owned(),
            tree_size: 0,
            log_root: [0x11; 32],
            map_root: None,
        }
        .validate(),
        KeyingVerificationCode::HashMismatch,
    );
}

#[test]
fn c2sp_note_vkey_and_cosignature_line_parsers_reject_malformed_inputs() {
    let valid_b64 = "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=";
    for (bad_note, code) in [
        // Missing trailing newline.
        (
            format!("{KAT_LOG_NAME}\n1\n{valid_b64}"),
            KeyingVerificationCode::InvalidShape,
        ),
        // CRLF line endings.
        (
            format!("{KAT_LOG_NAME}\r\n1\r\n{valid_b64}\r\n"),
            KeyingVerificationCode::InvalidShape,
        ),
        // Leading zero in treeSize.
        (
            format!("{KAT_LOG_NAME}\n01\n{valid_b64}\n"),
            KeyingVerificationCode::InvalidShape,
        ),
        // Blank line in body.
        (
            format!("{KAT_LOG_NAME}\n\n1\n{valid_b64}\n"),
            KeyingVerificationCode::InvalidShape,
        ),
        // Non-canonical base64 (missing padding).
        (
            format!("{KAT_LOG_NAME}\n1\nq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s\n"),
            KeyingVerificationCode::HashMismatch,
        ),
        // Unknown extension line.
        (
            format!("{KAT_LOG_NAME}\n1\n{valid_b64}\nextra-line foo\n"),
            KeyingVerificationCode::InvalidShape,
        ),
        // Uppercase map-root hex.
        (
            format!(
                "{KAT_LOG_NAME}\n1\n{valid_b64}\nmap-root {}\n",
                "AB".repeat(32)
            ),
            KeyingVerificationCode::HashMismatch,
        ),
    ] {
        assert_refused(C2spCheckpointNote::parse(&bad_note), code);
    }

    let valid_vkey = format_c2sp_vkey(
        KAT_LOG_NAME,
        C2SP_ED25519_SIG_TYPE,
        &ed25519_public_key_from_seed(&[0x11u8; 32]),
    )
    .unwrap();
    let bad_id_vkey = valid_vkey.replacen("2cd3edbf", "00000000", 1);
    let mut bad_type_bytes = vec![0x02u8];
    bad_type_bytes.extend_from_slice(&ed25519_public_key_from_seed(&[0x11u8; 32]));
    let bad_type_vkey = format!(
        "{KAT_LOG_NAME}+00000000+{}",
        crate::keying::base64::encode_canonical_base64(&bad_type_bytes)
    );
    for (bad_vkey, code) in [
        ("no-plus-separator", KeyingVerificationCode::InvalidShape),
        (
            "bad name+00000000+AAAA",
            KeyingVerificationCode::InvalidShape,
        ),
        (bad_id_vkey.as_str(), KeyingVerificationCode::HashMismatch),
        (
            bad_type_vkey.as_str(),
            KeyingVerificationCode::InvalidDomain,
        ),
    ] {
        assert_refused(parse_c2sp_vkey(bad_vkey), code);
    }

    for bad_line in [
        "missing-em-dash payload\n",
        "\u{2014} no-space-payload\n",
        "\u{2014} bad+name AAAA\n",
        "\u{2014} witness.example/v1 not_base64!!!\n",
        "\u{2014} witness.example/v1 AAAA\n",
    ] {
        assert_refused(
            parse_c2sp_cosignature_line(bad_line),
            KeyingVerificationCode::InvalidShape,
        );
    }
}

pub(super) fn sign_prod_checkpoint(
    fixture: &ProdLogFixture,
    tree_size: u64,
    log_root: String,
    with_c2sp: bool,
) -> SignedTransparencyCheckpoint {
    sign_transparency_checkpoint(
        UnsignedTransparencyCheckpoint {
            log_id: KAT_LOG_NAME.to_owned(),
            tree_size,
            log_root,
            map_root: None,
            issued_at: "2026-12-28T20:00:00.000Z".to_owned(),
            log_key_fingerprint: fixture.log.log_key_fingerprint(),
        },
        &fixture.log_secret,
        &[],
        true,
        with_c2sp.then_some(&fixture.c2sp_seed),
    )
    .unwrap()
}

fn test_note_body() -> String {
    C2spCheckpointNote {
        origin: KAT_LOG_NAME.to_owned(),
        tree_size: 5,
        log_root: [0x55u8; 32],
        map_root: None,
    }
    .to_note_body()
    .unwrap()
}

#[test]
fn duplicate_witness_public_key_and_cosignature_cap_are_refused() {
    let fixture = prod_log_fixture();
    let note_body = test_note_body();
    let shared_seed = [0x61u8; 32];
    let shared_pk = ed25519_public_key_from_seed(&shared_seed).to_vec();
    let dup_key_witnesses = vec![
        PinnedWitnessKey {
            witness_id: "w-alias-1.tearleads.com/v1".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: shared_pk.clone(),
        },
        PinnedWitnessKey {
            witness_id: "w-alias-2.tearleads.com/v1".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: shared_pk,
        },
    ];
    let sig_a = sign_witness_cosignature_ed25519(
        "w-alias-1.tearleads.com/v1",
        &shared_seed,
        &note_body,
        KAT_TS,
    )
    .unwrap();
    let mut sig_b = sig_a.clone();
    sig_b.witness_id = "w-alias-2.tearleads.com/v1".to_owned();

    assert_refused(
        verify_witness_quorum(
            &note_body,
            &[sig_a.clone(), sig_b],
            &dup_key_witnesses,
            2,
            KAT_TS,
        ),
        KeyingVerificationCode::DuplicateEntry,
    );
    let mut dup_key_log = fixture.log.clone();
    dup_key_log.witnesses = dup_key_witnesses;
    dup_key_log.required_witnesses = 2;
    dup_key_log.max_colluding_faults = 0;
    assert_refused(
        dup_key_log.validate(),
        KeyingVerificationCode::DuplicateEntry,
    );

    let too_many: Vec<WitnessCosignature> = (0..=MAX_WITNESS_COSIGNATURES)
        .map(|_| sig_a.clone())
        .collect();
    assert_refused(
        verify_witness_quorum(&note_body, &too_many, &fixture.log.witnesses, 3, KAT_TS),
        KeyingVerificationCode::InvalidShape,
    );
    let mut over_cap_cp = sign_prod_checkpoint(&fixture, 5, hex64('5'), false);
    over_cap_cp.witness_cosignatures = vec![sig_a.clone()];
    let one_json = over_cap_cp.to_canonical_json().unwrap();
    let cosig_entry = format!(
        r#"{{"algorithm":"ed25519-cosignature-v1","signature":"{}","timestampUnixSeconds":{},"witnessId":"{}"}}"#,
        sig_a.signature, sig_a.timestamp_unix_seconds, sig_a.witness_id
    );
    let many_json = one_json.replace(
        &format!("[{cosig_entry}]"),
        &format!(
            "[{}]",
            vec![cosig_entry; MAX_WITNESS_COSIGNATURES + 1].join(",")
        ),
    );
    assert_refused(
        parse_signed_transparency_checkpoint(&many_json),
        KeyingVerificationCode::InvalidShape,
    );
}

#[test]
fn freshness_boundaries_and_persisted_unwitnessed_queue_from_entries_validate() {
    let empty = UnwitnessedCheckpointQueue::new();
    let now = KAT_TS + 100_000;
    assert!(matches!(
        evaluate_transparency_freshness(MAX_WITNESS_LAG_SECONDS, &empty, now),
        TransparencyFreshnessStatus::Fresh {
            effective_lag_seconds: MAX_WITNESS_LAG_SECONDS,
            ..
        }
    ));
    assert!(matches!(
        evaluate_transparency_freshness(MAX_WITNESS_LAG_SECONDS + 1, &empty, now),
        TransparencyFreshnessStatus::Degraded { .. }
    ));
    assert!(matches!(
        evaluate_transparency_freshness(MAX_CHECKPOINT_AGE_SECONDS, &empty, now),
        TransparencyFreshnessStatus::Degraded { .. }
    ));
    assert!(matches!(
        evaluate_transparency_freshness(MAX_CHECKPOINT_AGE_SECONDS + 1, &empty, now),
        TransparencyFreshnessStatus::Expired { .. }
    ));

    let entry = |tree_size: u64, first_seen_unix_seconds: u64| UnwitnessedCheckpointEntry {
        tree_size,
        first_seen_unix_seconds,
    };
    let too_long: Vec<UnwitnessedCheckpointEntry> = (1..=65).map(|s| entry(s, KAT_TS)).collect();
    assert_refused(
        UnwitnessedCheckpointQueue::from_entries(too_long),
        KeyingVerificationCode::InvalidShape,
    );
    for bad in [
        vec![entry(5, KAT_TS), entry(5, KAT_TS + 1)],
        vec![entry(6, KAT_TS), entry(5, KAT_TS + 1)],
    ] {
        assert_refused(
            UnwitnessedCheckpointQueue::from_entries(bad),
            KeyingVerificationCode::InvalidShape,
        );
    }
    let valid = vec![entry(5, KAT_TS), entry(9, KAT_TS + 30)];
    assert_eq!(
        UnwitnessedCheckpointQueue::from_entries(valid.clone())
            .unwrap()
            .entries(),
        valid.as_slice()
    );
}

#[test]
fn verify_witness_quorum_sorts_verified_witnesses_canonically() {
    let fixture = prod_log_fixture();
    let note_body = test_note_body();
    let cosig = |idx: usize, ts: u64| {
        let (seed, id) = &fixture.witness_seeds[idx];
        sign_witness_cosignature_ed25519(id, seed, &note_body, ts).unwrap()
    };

    let quorum = verify_witness_quorum(
        &note_body,
        &[
            cosig(2, KAT_TS - 20),
            cosig(0, KAT_TS - 10),
            cosig(3, KAT_TS - 30),
        ],
        &fixture.log.witnesses,
        fixture.log.required_witnesses,
        KAT_TS,
    )
    .unwrap();
    let ids: Vec<&str> = quorum
        .verified_witnesses
        .iter()
        .map(|w| w.witness_id.as_str())
        .collect();
    assert_eq!(
        ids,
        vec![
            "w1.tearleads.com/v1",
            "w3.tearleads.com/v1",
            "w4.tearleads.com/v1",
        ]
    );
}
